import type { AgentEvent } from "@terminalx/portable/events";
import { connectionProblem } from "../transport/connection-errors";
import { RelayOuterError } from "../transport/relay-client";
import { mergeEvents, type HostApi } from "./host-api";
import { cacheEpoch, emptyTranscript, readCache, writeCache, type TranscriptCache } from "./transcript-cache";

type TransportPath = "direct" | "relay";

/** Connection losses in a row, with the same read in flight, before that read stops being sent on its own. */
const LOSSES_BEFORE_HALT = 2;
/** The relay's typed close for a message over its size limit (#669 fix 5): the first one says enough. */
const MESSAGE_TOO_LARGE = 4413;
const haltAfter = (code: number) => code === MESSAGE_TOO_LARGE ? 1 : LOSSES_BEFORE_HALT;

/**
 * Reads that were in flight when the connection dropped, per conversation.
 * Kept outside any one watcher: every reconnect starts a new one, and this
 * count is what stops a page that breaks the connection from being asked for
 * again on each reconnect (#670). Another path (Wi-Fi instead of Relay) starts
 * a fresh count, and so does clearing the host's transcript caches (unpair,
 * sign-out), which moves its cache epoch on.
 */
const losses = new Map<string, { epoch: number; request: string; path: TransportPath | null; count: number; code: number; fitted: boolean }>();
const lossKey = (host: string, session: string, tab: string) => JSON.stringify([host, session, tab]);

/**
 * The same read was in flight each time the connection dropped: it is not
 * sent again over this path until someone asks. `fitted`: the Mac sizes its
 * pages to the connection (#669), so the page's size is not what dropped it.
 */
export class TranscriptHaltedError extends Error {
  constructor(readonly path: TransportPath | null, readonly code: number, readonly fitted = false) {
    super(code === MESSAGE_TOO_LARGE || (path === "relay" && !fitted)
      ? "This conversation is too large to load over Relay; open it on the same Wi-Fi as your computer."
      : "Loading this conversation dropped the connection to your computer twice, so the phone stopped asking. Retry to ask once more.");
    this.name = "TranscriptHaltedError";
  }
}

/** Someone pressed Retry: a halted read goes out once more, and halts again if that drops the connection too. */
export function retryHaltedTranscript(host: string, session: string, tab: string): void {
  const loss = losses.get(lossKey(host, session, tab));
  if (loss) loss.count = Math.min(loss.count, haltAfter(loss.code) - 1);
}

/** While a turn runs, its events are read together this often at most. */
const READ_GAP_MS = 100;

/** Subscribe before reading; live delivery is an invalidation, never a checkpoint.
 * A single worker drains every forward page and persists each contiguous page.
 * Duplicate/out-of-order live notifications only request another conditional read.
 *
 * `caughtUp(true)`: a drain read the Mac's history to its end over this
 * connection, with the subscription already in place, so the conversation
 * shown is continuous with it (#644). `caughtUp(false)`: a read failed or was
 * halted, and what is shown may be behind until a later drain finishes. A
 * watcher starts not caught up, and one made while disconnected never is.
 */
export function watchTranscript(
  api: HostApi, host: string, session: string, tab: string, connected: boolean,
  update: (cache: TranscriptCache, replace: boolean, source: "cache" | "live" | "page") => void,
  error: (cause: unknown) => void,
  caughtUp: (known: boolean) => void = () => undefined,
): () => void {
  let active = true;
  const epoch = cacheEpoch(host);
  let state = emptyTranscript();
  let initialized = false;
  let incremental: boolean | undefined;
  /** The Mac confirmed the subscription: from then on nothing it records goes unheard by this watcher. */
  let subscribed = false;
  let legacyDuringRead: AgentEvent[] | null = null;
  let legacyPage: AgentEvent[] | undefined;
  let running = false;
  let halted = false;
  let dirty = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe = () => {};
  const current = () => active && epoch === cacheEpoch(host);

  // `appended`: only the last that many events are new since the last save (#1283).
  // Local cache persistence is best-effort: a transiently locked Keychain or local
  // storage error must not abort live transcript draining or surface a raw native
  // storage error over an already-synced conversation.
  const save = async (appended?: number) => {
    try {
      await writeCache(host, session, tab, state, epoch, appended);
    } catch {
      // The live transcript stays in memory and the next save retries from its layout.
    }
  };
  // Every read that can break the connection goes through here, so a lost
  // connection is counted against the read that was in flight.
  const read = async <T>(request: string, send: () => Promise<T>): Promise<T> => {
    const key = lossKey(host, session, tab);
    const path = api.transport();
    // Asked now, while this connection is up: it is gone by the time a drop is counted.
    const fitted = api.reassemblesFragments();
    if (losses.get(key)?.epoch !== epoch) losses.delete(key);
    const loss = losses.get(key);
    if (loss && loss.request === request && loss.path === path && loss.count >= haltAfter(loss.code)) throw new TranscriptHaltedError(path, loss.code, loss.fitted);
    try {
      const result = await send();
      losses.delete(key);
      return result;
    } catch (cause) {
      if (cause instanceof RelayOuterError) {
        const previous = losses.get(key);
        const count = previous && previous.request === request && previous.path === path ? previous.count + 1 : 1;
        const loss = { epoch, request, path, count, code: cause.code, fitted: await fitted };
        losses.set(key, loss);
        if (count >= haltAfter(loss.code)) throw new TranscriptHaltedError(path, loss.code, loss.fitted);
      } else if (!connectionProblem(cause)) {
        // The Mac answered, if with a refusal: the read did not take the connection down.
        losses.delete(key);
      }
      throw cause;
    }
  };
  const drain = async () => {
    if (!current() || !initialized || running || halted || !connected) return;
    running = true;
    try {
      if (incremental === undefined) {
        incremental = (await api.features()).transcript === 1;
        if (!current()) return;
        unsubscribe = api.subscribeSession(tab, (event) => {
          if (!current() || event.sessionId !== session) return;
          if (incremental) invalidate();
          else {
            legacyDuringRead?.push(event);
            const mergedLive = mergeEvents(state.events, [event]);
            state = { events: mergedLive.length > 500 ? mergedLive.slice(-500) : mergedLive, hasEarlier: state.hasEarlier };
            update(state, false, "live");
            void save();
          }
        }, () => {
          subscribed = true;
          invalidate();
        });
      }
      let resets = 0;
      // Whether the subscription was confirmed before the last read of this drain went out.
      let heardSince = false;
      while (dirty && current()) {
        dirty = false;
        heardSince = subscribed;
        if (!incremental) {
          legacyDuringRead = [];
          const page = await read("tail", () => api.tail(session, tab));
          if (!current() || !page) return;
          // The first page replaces an unverified cache. A subscription catch-up
          // with unchanged overlap belongs to the same history: merge it into
          // the pane so a late response cannot discard Load earlier pages.
          const replace = !legacyPage || !hasUnchangedOverlap(legacyPage, page.events);
          state = { events: mergeEvents(page.events, legacyDuringRead), hasEarlier: page.hasMore };
          legacyDuringRead = null;
          legacyPage = page.events;
          update(state, replace, "page");
          await save();
          continue;
        }
        const cursor = state.cursor;
        const page = await read(`sync:${JSON.stringify(cursor ?? null)}`, () => api.syncTranscript(session, tab, cursor));
        if (!current()) return;
        if (page.deleted) {
          state = emptyTranscript();
          update(state, true, "page");
          await save();
          return;
        }
        if (page.reset && ++resets > 2) throw new Error("Transcript changed repeatedly during sync; retrying later");
        const appended = page.reset ? undefined : appendedCount(state.events, page.events);
        const merged = page.reset ? page.events : mergeEvents(state.events, page.events);
        state = {
          events: merged.length > 500 ? merged.slice(-500) : merged, cursor: page.cursor,
          hasEarlier: page.reset ? page.hasEarlier : state.hasEarlier || merged.length > 500,
        };
        update(state, page.reset, "page");
        await save(appended);
        if (page.hasMore) dirty = true;
        // News that came meanwhile waits its turn, below; only a subscription confirmed meanwhile is caught up with at once.
        else if (heardSince || !subscribed) break;
      }
      // Read to the end of the Mac's history, with the subscription confirmed before that read: caught up. Not
      // confirmed yet, the confirmation asks for another drain, which then is.
      if (current() && heardSince) caughtUp(true);
    } catch (cause) {
      // Halted: the poll and live notifications stop asking until Retry starts a new watcher.
      if (cause instanceof TranscriptHaltedError) halted = true;
      if (current()) {
        caughtUp(false);
        error(cause);
      }
      // The last persisted page stays valid. Retry without jumping to a tail.
    } finally {
      running = false; legacyDuringRead = null;
      if (dirty && !halted && current() && initialized && connected) schedule();
    }
  };
  let readAt = 0;
  const schedule = () => {
    if (timer) return;
    // Never longer than the gap, wherever the phone's clock is moved to.
    const wait = Math.min(READ_GAP_MS, Math.max(0, readAt + READ_GAP_MS - Date.now()));
    timer = setTimeout(() => { timer = undefined; if (!running) { readAt = Date.now(); void drain(); } }, wait);
  };
  // The first news after a quiet moment is read at once: it is the reply someone waits for. What follows it closely is
  // read together, `READ_GAP_MS` after the read before: a short burst takes two reads, a long one ten a second.
  const invalidate = () => { dirty = true; schedule(); };

  const watched = lossKey(host, session, tab);
  openTranscripts.set(watched, (openTranscripts.get(watched) ?? 0) + 1);
  void (async () => {
    state = await readCache(host, session, tab);
    if (!current()) return;
    update(state, false, "cache");
    if (!connected) return;
    initialized = true;
    await drain();
  })().catch((cause) => { if (current()) error(cause); });

  // Also repairs missed stream notifications and host-side reconciliations.
  const poll = connected ? setInterval(() => { if (incremental !== false) invalidate(); }, 15_000) : undefined;
  return () => {
    if (active) {
      const count = (openTranscripts.get(watched) ?? 1) - 1;
      if (count > 0) openTranscripts.set(watched, count); else openTranscripts.delete(watched);
    }
    active = false; unsubscribe(); clearTimeout(timer); clearInterval(poll);
  };
}

/** Conversations open on screen, which read for themselves: a prefetch leaves them alone (#1283). */
const openTranscripts = new Map<string, number>();
export const transcriptOpen = (host: string, session: string, tab: string) => openTranscripts.has(lossKey(host, session, tab));
/** The conversations open on screen for a Mac: a prefetch is asked not to send them (#1337). */
export function openTranscriptsOf(host: string): { sessionId: string; tabId: string }[] {
  return [...openTranscripts.keys()].flatMap((key) => {
    const [owner, sessionId, tabId] = JSON.parse(key) as [string, string, string];
    return owner === host ? [{ sessionId, tabId }] : [];
  });
}

/**
 * How many of `incoming` only add to `existing`: all of them when each comes
 * after the last one there, in order; undefined when merging changes or
 * reorders anything, and the whole transcript must be saved.
 */
export function appendedCount(existing: readonly AgentEvent[], incoming: readonly AgentEvent[]): number | undefined {
  let last = existing.at(-1)?.seq ?? -Infinity;
  for (const event of incoming) {
    if (event.seq <= last) return undefined;
    last = event.seq;
  }
  return incoming.length;
}

function hasUnchangedOverlap(existing: AgentEvent[], incoming: AgentEvent[]): boolean {
  const bySequence = new Map(existing.map((event) => [event.seq, event]));
  let overlap = false;
  for (const event of incoming) {
    const previous = bySequence.get(event.seq);
    if (!previous) continue;
    if (JSON.stringify(previous) !== JSON.stringify(event)) return false;
    overlap = true;
  }
  return overlap;
}
