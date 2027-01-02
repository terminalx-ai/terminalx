import { useCallback, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { agent, api, type EventsTailPage, type HeldSnapshot } from "@/lib/api";
import * as sessionStore from "@/lib/sessions";
import { noteStatusChange } from "@/lib/notify";
import { recoveryFromEvents } from "@terminalx/portable/recovery";
import { noteLocalComposerProgress } from "./composerSends";
import { refreshSessionRowSoon, syncSessionTabStatus } from "./sessionRowStatus";
import { onAppResume } from "@/lib/appResume";
import { noteUnsaved } from "@/lib/unsavedChats";
import { notifyReviewsChanged } from "@/lib/reviewComments";
import { contextMaxForUsage, type AgentEvent, type BlockRef, type LiveText } from "@/types/events";
import { replaceUsageEventInPlace } from "@terminalx/portable/transcript";
import type { SessionEntry, TabStatus } from "@/types/session";

/**
 * Per-tab event logs and streaming previews, kept in a module store.
 *
 * Committed events go into `events`; deltas go into `stream`, keyed by block,
 * and are dropped when the block's committed event arrives. Tokens arrive many
 * times per frame, so listeners are notified once per animation frame.
 */
export interface StreamBlock {
  ref: BlockRef;
  kind: "text" | "thinking" | "tool_use" | "other";
  text: string;
  partialJson: string;
  done: boolean;
  ts?: string;
  /** Local epoch ms when this streaming block began, for accurate per-block timers. */
  startedAt?: number;
  toolName?: string;
  toolId?: string;
  /** Its turn was cut off here: it can be read until the chat goes on, and is no part of what follows. */
  cut?: boolean;
}

export interface FirstMessagePreview {
  requestId: string;
  text: string;
  images: { url: string; name?: string }[];
  files: { name: string }[];
  startedAt: number;
  error: string | null;
}

export interface TabLog {
  /** The local Create prompt while sending, or with its error until it is recorded. */
  firstMessage?: FirstMessagePreview;
  /** Epoch ms when the initial prompt was sent, kept through the first turn so the Working timer does not reset on handoff. */
  firstTurnStartedAt?: number;
  loaded: boolean;
  /** Why the last history read failed; cleared when a read succeeds or the log is read again from scratch. */
  loadError?: string;
  /** Whether older saved turns exist before `oldestLoadedSeq`. */
  hasMoreOlder?: boolean;
  /** Exclusive `seq` cursor for loading the next older page. */
  oldestLoadedSeq?: number;
  /** Conversation active immediately before `events[0]` when `hasMoreOlder` is true. */
  leadingConversation?: string | null;
  /** True while an older page is currently being read. */
  loadingOlder?: boolean;
  /** Why the last older-page fetch failed; cleared on retry or success. */
  olderLoadError?: string;
  /**
   * True only after a manager history read reconciled current ownership, or,
   * for a cloud tab, while a live feed that caught up from its runtime's own
   * history holds (`setFeedContinuity`).
   */
  compactionContinuityKnown?: boolean;
  events: AgentEvent[];
  /** The held follow-ups as the runtime had them at the last history read; `events` say what changed since. */
  held?: HeldSnapshot;
  stream: StreamBlock[];
  /** The newest observed work, successful ending or recovery clear, including reconciled history. */
  lastProgressSeq?: number;
  status: TabStatus;
  version: number;
  /** Shared by every card for this tab; confirmed local answers outlive the answering component. */
  permissionResponses?: ReadonlyMap<string, "sending" | "answered">;
}

const EMPTY: TabLog = { loaded: false, events: [], stream: [], status: "idle", version: 0 };
const EMPTY_EVENTS: { events: AgentEvent[]; version: number } = { events: EMPTY.events, version: 0 };
const noopSubscribe = () => () => {};
// Kept across flush's shallow object replacement, retired on drop/recreation.
// A read must match both the cache incarnation and its invalidation generation.
interface StoredLog extends TabLog {
  readonly admission: { generation: number };
  /** A cloud tab's live feed, not a history read, says whether continuity is known. */
  fed?: boolean;
  /** Committed-events-only version & snapshot, unchanged during 60fps streaming deltas. */
  eventsDirty?: boolean;
  eventsVersion: number;
  eventsSnapshot: { events: AgentEvent[]; version: number };
  /** Committed log metadata and events snapshot, unchanged on stream-only delta frames. */
  committedSnapshot: TabLog;
  /** How often the tab's status was reported (`tabStatusReports`). */
  statusReports?: number;
  /** While a history read is out: the pieces that came since it was asked for, to go after its running text. */
  heldPieces?: AgentEvent[];
  /** The running text a history read brought has every piece up to this seq; one that comes late is not added again. */
  liveSeq?: number;
  /** Committed event ids currently in `events`, for O(1) duplicate checks on fast merge paths. */
  eventIds: Set<string>;
  /** Set when an in-place mutation may have broken sorted or unique-id invariants on `events`. */
  needsCanonicalMerge?: boolean;
  /** The `permission_requested` seq that each entry in `permissionResponses` belongs to, so a reused id at a newer seq is not blocked. */
  permissionResponseSeqs?: Map<string, number>;
}
/** Maximum number of inactive (0-listener, non-streaming) tab logs retained in memory. */
export const MAX_INACTIVE_TAB_LOGS = 20;
/** Turns asked for at once when all of a chat is read; the runtime gives no more (`MAX_TAIL_TURNS`). */
const ALL_OLDER_PAGE_TURNS = 50;
/** Cap simultaneous local history IPC reads so startup bursts never exhaust runtime slots. */
export const MAX_CONCURRENT_HISTORY_READS = 3;
const logs = new Map<string, StoredLog>();
/** Most-recently-inserted key in `logs`, so repeated hits on the same tab skip delete+set Map churn. */
let lastLogKey: string | null = null;

function deleteLogKey(k: string) {
  logs.delete(k);
  if (lastLogKey === k) lastLogKey = null;
}

function promoteLogKey(k: string, log: StoredLog) {
  if (lastLogKey === k) return;
  logs.delete(k);
  logs.set(k, log);
  lastLogKey = k;
}
const historyGenerations = new Map<string, string | undefined>();
const listeners = new Map<string, Set<() => void>>();
const dirty = new Set<string>();
const inflightLoads = new Map<string, { incarnation: StoredLog["admission"]; generation: number; promise: Promise<void> }>();
/** `from`: the start of what was loaded, which the pages being read are put before. */
const inflightOlderLoads = new Map<string, { incarnation: StoredLog["admission"]; generation: number; from: number; promise: Promise<number> }>();
let activeHistoryReads = 0;
const historyReadQueue: { priority: boolean; start: () => void }[] = [];
let frame: number | null = null;

function drainHistoryReadQueue() {
  while (activeHistoryReads < MAX_CONCURRENT_HISTORY_READS && historyReadQueue.length > 0) {
    const next = historyReadQueue.shift()!;
    activeHistoryReads++;
    next.start();
  }
}

function runHistoryRead<T>(priority: boolean, run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      run().then(resolve, reject).finally(() => {
        activeHistoryReads--;
        drainHistoryReadQueue();
      });
    };
    const entry = { priority, start };
    if (priority) {
      // Place visible-tab reads ahead of background reconciles while keeping FIFO among visible tabs.
      const insertAt = historyReadQueue.findIndex((item) => !item.priority);
      if (insertAt >= 0) historyReadQueue.splice(insertAt, 0, entry);
      else historyReadQueue.push(entry);
    } else {
      historyReadQueue.push(entry);
    }
    drainHistoryReadQueue();
  });
}

async function fetchHistoryPage(
  sessionId: string,
  tabId: string,
  options?: { before?: number; limit?: number },
): Promise<EventsTailPage> {
  if (typeof agent.loadEventsTail === "function") {
    try {
      const page = await agent.loadEventsTail(sessionId, tabId, options);
      if (page && Array.isArray(page.events)) return page;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isUnsupportedTail = /unsupported local session operation|unknown command|command\s+load_tab_events_tail\s+not found/i.test(message);
      if (options?.before !== undefined || !isUnsupportedTail) {
        throw error;
      }
    }
  }
  if (options?.before !== undefined) {
    return { events: [], hasMoreOlder: false, oldestSeq: null };
  }
  const events = await agent.loadEvents(sessionId, tabId);
  return { events, hasMoreOlder: false, oldestSeq: events[0]?.seq ?? null };
}

function key(sessionId: string, tabId: string) {
  return `${sessionId}/${tabId}`;
}

function isEvictable(k: string, log: StoredLog): boolean {
  return !listeners.get(k)?.size && log.stream.length === 0 && log.status !== "in_progress" && !log.firstMessage;
}

function evictInactiveLogs(keepKey?: string) {
  let inactive = 0;
  for (const [k, log] of logs) {
    if (isEvictable(k, log)) inactive++;
  }
  if (inactive <= MAX_INACTIVE_TAB_LOGS) return;
  for (const [k, log] of [...logs]) {
    if (inactive <= MAX_INACTIVE_TAB_LOGS) break;
    if (k === keepKey || !isEvictable(k, log)) continue;
    deleteLogKey(k);
    dirty.delete(k);
    inactive--;
  }
}

function subscribeTabKey(k: string, cb: () => void): () => void {
  let set = listeners.get(k);
  if (!set) listeners.set(k, (set = new Set()));
  set.add(cb);
  const existing = logs.get(k);
  if (existing) promoteLogKey(k, existing);
  return () => {
    set!.delete(cb);
    if (!set!.size) {
      listeners.delete(k);
      evictInactiveLogs();
    }
  };
}

function flush() {
  frame = null;
  const keys = [...dirty];
  dirty.clear();
  for (const k of keys) {
    const log = logs.get(k);
    if (log) {
      let eventsVersion = log.eventsVersion;
      let eventsSnapshot = log.eventsSnapshot;
      if (log.eventsDirty) {
        eventsVersion += 1;
        eventsSnapshot = { events: log.events, version: eventsVersion };
      }
      const prevCommitted = log.committedSnapshot;
      // Only publish a new committed snapshot when events or non-stream metadata changed,
      // so 60fps streaming deltas do not cascade through TabView and Composer.
      const committedChanged =
        Boolean(log.eventsDirty) ||
        prevCommitted.loaded !== log.loaded ||
        prevCommitted.loadError !== log.loadError ||
        prevCommitted.hasMoreOlder !== log.hasMoreOlder ||
        prevCommitted.oldestLoadedSeq !== log.oldestLoadedSeq ||
        prevCommitted.leadingConversation !== log.leadingConversation ||
        prevCommitted.loadingOlder !== log.loadingOlder ||
        prevCommitted.olderLoadError !== log.olderLoadError ||
        prevCommitted.compactionContinuityKnown !== log.compactionContinuityKnown ||
        (prevCommitted.events !== log.events && (prevCommitted !== EMPTY || log.events.length > 0)) ||
        prevCommitted.held !== log.held ||
        prevCommitted.firstMessage !== log.firstMessage ||
        prevCommitted.firstTurnStartedAt !== log.firstTurnStartedAt ||
        prevCommitted.status !== log.status ||
        prevCommitted.permissionResponses !== log.permissionResponses;
      const committedSnapshot: TabLog = committedChanged
        ? {
            firstMessage: log.firstMessage,
            firstTurnStartedAt: log.firstTurnStartedAt,
            loaded: log.loaded,
            loadError: log.loadError,
            hasMoreOlder: log.hasMoreOlder,
            oldestLoadedSeq: log.oldestLoadedSeq,
            leadingConversation: log.leadingConversation,
            loadingOlder: log.loadingOlder,
            olderLoadError: log.olderLoadError,
            compactionContinuityKnown: log.compactionContinuityKnown,
            events: log.events,
            held: log.held,
            stream: EMPTY.stream,
            lastProgressSeq: log.lastProgressSeq,
            status: log.status,
            version: prevCommitted.version + 1,
            permissionResponses: log.permissionResponses,
          }
        : prevCommitted;
      logs.set(k, { ...log, version: log.version + 1, eventsDirty: false, eventsVersion, eventsSnapshot, committedSnapshot });
    }
    for (const l of listeners.get(k) ?? []) l();
  }
}

function touch(k: string, immediate = false) {
  dirty.add(k);
  if (immediate) {
    if (frame != null) cancelAnimationFrame(frame);
    flush();
    return;
  }
  if (frame == null) frame = requestAnimationFrame(flush);
}

function getLog(k: string): StoredLog {
  let l = logs.get(k);
  if (l) {
    promoteLogKey(k, l);
    return l;
  }
  const events: AgentEvent[] = [];
  l = { ...EMPTY, events, stream: [], admission: { generation: 0 }, eventsVersion: 0, eventsSnapshot: EMPTY_EVENTS, committedSnapshot: EMPTY, eventIds: new Set() };
  logs.set(k, l);
  lastLogKey = k;
  evictInactiveLogs(k);
  return l;
}

export function showFirstMessage(sessionId: string, tabId: string, message: FirstMessagePreview) {
  const k = key(sessionId, tabId);
  const log = getLog(k);
  const previous = log.firstMessage;
  const effective = previous && previous.error === null
    ? { ...message, startedAt: Math.min(previous.startedAt, message.startedAt) }
    : message;
  log.firstMessage = effective;
  touch(k, true);
  // The runtime may record the prompt before the send settles, even on error.
  return (error?: string) => {
    const current = logs.get(k);
    if (current?.firstMessage !== effective) return;
    current.firstMessage = error ? { ...effective, error } : undefined;
    touch(k, true);
  };
}

/** Mark an optimistic tab log as loaded locally so Chat shows the optimistic first prompt without a loading flash. */
export function markOptimisticTabLoaded(sessionId: string, tabId: string) {
  const k = key(sessionId, tabId);
  const log = getLog(k);
  if (log.loaded) return;
  log.loaded = true;
  touch(k, true);
}

/**
 * Seamlessly transfer an optimistic tab's first-message preview to the reconciled
 * backend session/tab so the user's message bubble never flickers or disappears.
 */
export function reconcileOptimisticTabLog(oldSessionId: string, oldTabId: string, newSessionId: string, newTabId: string) {
  const oldKey = key(oldSessionId, oldTabId);
  const newKey = key(newSessionId, newTabId);
  const oldLog = logs.get(oldKey);
  if (oldLog?.firstMessage) {
    const nextLog = getLog(newKey);
    const hasRecorded = nextLog.events.some((ev) => ev.payload.type === "user_message");
    if (!hasRecorded && !nextLog.firstMessage) {
      nextLog.firstMessage = oldLog.firstMessage;
      nextLog.loaded = true;
      nextLog.status = oldLog.status;
      touch(newKey, true);
    } else if (hasRecorded && nextLog.firstTurnStartedAt == null) {
      nextLog.firstTurnStartedAt = oldLog.firstMessage.startedAt;
      touch(newKey, true);
    }
  }
  deleteLogKey(oldKey);
  dirty.delete(oldKey);
}

/** Remove an optimistic tab log when session creation rolls back. */
export function dropOptimisticTabLog(sessionId: string, tabId: string) {
  const k = key(sessionId, tabId);
  deleteLogKey(k);
  dirty.delete(k);
}

function recordsFirstMessage(message: FirstMessagePreview, event: AgentEvent) {
  return event.payload.type === "user_message" && event.promptRequestId === message.requestId;
}

function historyReadToken(log: StoredLog) {
  return { incarnation: log.admission, generation: log.admission.generation };
}

function admitHistoryRead(
  sessionId: string,
  tabId: string,
  token: ReturnType<typeof historyReadToken>,
  page: EventsTailPage,
) {
  const current = logs.get(key(sessionId, tabId));
  if (!current || current.admission !== token.incarnation || current.admission.generation !== token.generation) return;
  current.compactionContinuityKnown = true;
  current.loadError = undefined;
  if (page.held) current.held = page.held;
  // Merging clears the previews when the newest saved event is the reader's message.
  const previews = current.stream;
  const existingOldest = current.oldestLoadedSeq ?? current.events[0]?.seq;
  const pageFirst = page.events[0];
  const pageOldest = page.oldestSeq ?? pageFirst?.seq;
  const hasOlderExisting = pageOldest !== undefined
    && current.events.some((ev) => !transient(ev) && ev.seq < pageOldest);
  const overlapsPageStart = pageFirst !== undefined
    && current.eventIds.has(pageFirst.id)
    && current.events.some((ev) => !transient(ev) && ev.id === pageFirst.id);
  // If more than one tail page elapsed while detached/suspended, the new tail
  // does not overlap our previously loaded window (even if newer live events
  // already arrived via applyEvent). Replace the stale pre-gap prefix with the
  // fresh contiguous tail plus any live events newer than the tail, rather than
  // stitching a permanent gap into the middle.
  if (page.hasMoreOlder && pageOldest !== undefined && hasOlderExisting && !overlapsPageStart) {
    const pageNewest = page.events[page.events.length - 1]?.seq;
    const newerLive = pageNewest !== undefined ? current.events.filter((ev) => ev.seq > pageNewest) : [];
    current.hasMoreOlder = true;
    current.oldestLoadedSeq = pageOldest;
    current.leadingConversation = page.leadingConversation ?? null;
    current.loadingOlder = false;
    current.olderLoadError = undefined;
    replaceTabEvents(sessionId, tabId, [...page.events, ...newerLive]);
    showLiveText(sessionId, tabId, page.live, previews);
    return;
  }
  if (existingOldest === undefined) {
    current.hasMoreOlder = page.hasMoreOlder;
    current.oldestLoadedSeq = pageOldest;
    current.leadingConversation = page.hasMoreOlder ? (page.leadingConversation ?? null) : null;
  } else if (pageOldest !== undefined && pageOldest <= existingOldest) {
    current.oldestLoadedSeq = pageOldest;
    current.hasMoreOlder = page.hasMoreOlder;
    current.leadingConversation = page.hasMoreOlder ? (page.leadingConversation ?? null) : null;
  } else if (!page.hasMoreOlder) {
    // Tail page reached the very beginning of the log, so nothing older remains.
    current.hasMoreOlder = false;
    current.leadingConversation = null;
  }
  mergeTabEvents(sessionId, tabId, page.events);
  showLiveText(sessionId, tabId, page.live, previews);
}

function sameBlock(a: BlockRef, b: BlockRef) {
  return a.messageId === b.messageId && a.index === b.index;
}

/**
 * A preview changes by replacement, never in place: a new stream with a new
 * block, so the memoised turn drawing it (and anything memoised under it)
 * sees new props and draws the new text at the next frame.
 */
function setStreamBlock(log: TabLog, old: StreamBlock | undefined, block: StreamBlock) {
  // One that still grows was not cut off after all.
  const next = block.cut ? { ...block, cut: false } : block;
  log.stream = old ? log.stream.map((s) => (s === old ? next : s)) : [...log.stream, next];
}

function closeOpenThinking(log: TabLog) {
  if (log.stream.some((s) => s.kind === "thinking")) {
    log.stream = log.stream.filter((s) => s.kind !== "thinking");
  }
}

function closeOpenActivityStreams(log: TabLog) {
  if (log.stream.some((s) => s.kind === "thinking" || s.kind === "tool_use")) {
    log.stream = log.stream.filter((s) => s.kind !== "thinking" && s.kind !== "tool_use");
  }
}

/**
 * A committed event retires the preview of its block. One that arrived late
 * (`late`) retires only its own: what streams now is after it.
 */
function retirePreviews(log: TabLog, p: AgentEvent["payload"], late = false) {
  if (p.type === "assistant_text") {
    if (!late) closeOpenThinking(log);
    if (p.block) {
      log.stream = log.stream.filter((s) => !(s.kind === "text" && sameBlock(s.ref, p.block!)));
    } else if (!late) {
      log.stream = log.stream.filter((s) => s.kind !== "text");
    }
  }
  if (p.type === "reasoning") {
    if (p.block) {
      log.stream = log.stream.filter((s) => !(s.kind === "thinking" && sameBlock(s.ref, p.block!)));
    } else if (!late) {
      closeOpenThinking(log);
    }
  }
  if (p.type === "tool_call_started") {
    if (!late) closeOpenThinking(log);
    log.stream = log.stream.filter(
      (s) => !(s.kind === "tool_use" && (s.toolId === p.callId || s.done || (!late && !s.toolId))),
    );
  }
  if (p.type === "tool_call_completed") {
    if (!late) closeOpenThinking(log);
    log.stream = log.stream.filter((s) => !(s.kind === "tool_use" && s.toolId === p.callId));
  }
  if (!late && p.type === "recovery" && p.kind != null) {
    closeOpenActivityStreams(log);
    if (p.kind === "disconnected") log.stream = log.stream.map((s) => ({ ...s, cut: true }));
  }
  // The next message does not say this for every agent: native Codex records each one as queued.
  if (!late && p.type === "recovery" && p.kind === null && log.stream.some((s) => s.cut)) {
    log.stream = log.stream.filter((s) => !s.cut);
  }
  if (!late && (p.type === "turn_completed" || (p.type === "user_message" && !p.queued))) {
    log.stream = [];
  }
}

type Piece = Exclude<Extract<AgentEvent["payload"], { type: "delta" }>, { delta: "unsaved" }>;

/** Add one piece of a running answer to the previews. */
function applyPiece(log: TabLog, p: Piece, messageTs?: string) {
  const fresh = (kind: StreamBlock["kind"]): StreamBlock => ({
    ref: p.block,
    kind,
    text: "",
    partialJson: "",
    done: false,
    startedAt: Date.now(),
  });
  switch (p.delta) {
    case "block_start": {
      const kind = p.blockType === "text" ? "text" : p.blockType === "thinking" ? "thinking" : p.blockType === "tool_use" ? "tool_use" : "other";
      if (kind !== "thinking") closeOpenThinking(log);
      const b = log.stream.find((s) => sameBlock(s.ref, p.block) && s.kind === kind);
      setStreamBlock(log, b, { ...(b ?? fresh(kind)), kind, done: false });
      break;
    }
    case "text_delta": {
      closeOpenThinking(log);
      const b = log.stream.find((s) => sameBlock(s.ref, p.block) && s.kind === "text");
      const s = b ?? fresh("text");
      setStreamBlock(log, b, { ...s, ts: s.ts ?? messageTs, text: s.text + p.text, done: false });
      break;
    }
    case "thinking_delta": {
      const b = log.stream.find((s) => sameBlock(s.ref, p.block) && s.kind === "thinking" && !s.done);
      const s = b ?? fresh("thinking");
      setStreamBlock(log, b, { ...s, text: s.text + p.text, done: false });
      break;
    }
    case "input_delta": {
      closeOpenThinking(log);
      const b = log.stream.find((s) => sameBlock(s.ref, p.block) && s.kind === "tool_use");
      const s = b ?? fresh("tool_use");
      setStreamBlock(log, b, { ...s, partialJson: s.partialJson + p.partialJson, done: false });
      break;
    }
    case "block_stop": {
      const b = log.stream.find((s) => sameBlock(s.ref, p.block) && !s.done) ?? log.stream.find((s) => sameBlock(s.ref, p.block));
      if (b) {
        if (b.kind === "thinking") log.stream = log.stream.filter((s) => s !== b);
        else setStreamBlock(log, b, { ...b, done: true });
      }
      break;
    }
  }
}

/** Whether a piece is of text or thinking, which a runtime keeps (`LiveText`); the input of a tool is not kept. */
function ofLiveText(p: Piece): boolean {
  return p.delta === "text_delta" || p.delta === "thinking_delta"
    || (p.delta === "block_start" && (p.blockType === "text" || p.blockType === "thinking"));
}

/** From now until `showLiveText`, keep the pieces that come: a history read was asked for. */
export function holdPieces(sessionId: string, tabId: string) {
  getLog(key(sessionId, tabId)).heldPieces = [];
}

/** Keep a piece for `showLiveText` without showing it yet. */
export function holdPiece(ev: AgentEvent) {
  if (noteUnsaved(ev)) return;
  logs.get(key(ev.sessionId, ev.tabId))?.heldPieces?.push(ev);
}

/**
 * Show the text of an answer still being written, as the history read just
 * merged brought it, then the pieces that came meanwhile, each once. What the
 * history or a later event finished is not shown again. Without `live` (an
 * older runtime) the previews stay as they are. `previews` are those from
 * before the merge, which may have more of a text than the runtime kept.
 */
export function showLiveText(sessionId: string, tabId: string, live: LiveText | undefined, previews?: StreamBlock[]) {
  const k = key(sessionId, tabId);
  const log = logs.get(k);
  if (!log) return;
  const held = log.heldPieces ?? [];
  log.heldPieces = undefined;
  if (!live) return;
  const later = held.filter((ev) => !ev.subagent && ev.seq > live.seq);
  for (let i = log.events.length - 1; i >= 0 && log.events[i].seq > live.seq; i--) {
    if (!log.events[i].subagent) later.push(log.events[i]);
  }
  later.sort((a, b) => a.seq - b.seq);
  const joined: TabLog = {
    ...EMPTY,
    stream: live.blocks.map((b) => ({ ref: b.block, kind: b.kind, text: b.text, partialJson: "", done: false, ts: b.messageTs, startedAt: Date.now() })),
  };
  for (const ev of later) {
    if (ev.payload.type === "delta") {
      if (ev.payload.delta !== "unsaved") applyPiece(joined, ev.payload, ev.messageTs);
    }
    else retirePreviews(joined, ev.payload);
  }
  const same = (a: StreamBlock, b: StreamBlock) => a.kind === b.kind && sameBlock(a.ref, b.ref);
  const shown = joined.stream.filter((b) => b.kind === "text" || b.kind === "thinking").map((b) => {
    // This window may have more of the beginning: the runtime cut it, or took the agent over in the middle of it.
    const had = (previews ?? log.stream).find((s) => same(s, b));
    if (had && had.text.length >= b.text.length && had.text.endsWith(b.text)) return { ...had, done: b.done };
    const cut = live.blocks.some((l) => l.cut && l.kind === b.kind && sameBlock(l.block, b.ref));
    return { ...b, text: cut ? `…${b.text}` : b.text, startedAt: had?.startedAt ?? b.startedAt };
  });
  const finished = (b: StreamBlock) => log.events.some((ev) =>
    !ev.subagent && ev.payload.type === "assistant_text" && (!ev.payload.block || sameBlock(ev.payload.block, b.ref)));
  // Text only this window still has, from before the runtime took the agent over.
  const own = log.stream.filter((b) => b.kind === "text" && !shown.some((s) => same(s, b)) && !finished(b));
  log.stream = [...own, ...shown, ...log.stream.filter((b) => b.kind !== "text" && b.kind !== "thinking")];
  log.liveSeq = live.seq;
  touch(k, true);
}

/** Keep window-only failures in step with the runtime's progress signals. */
function resumesWork(ev: AgentEvent): boolean {
  const p = ev.payload;
  switch (p.type) {
    case "recovery": return !ev.subagent && p.kind === null;
    case "turn_completed": return !ev.subagent && p.status === "ok";
    case "prompt_absorbed": return !ev.subagent;
    case "context_compaction_lifecycle": return p.evidence.type === "item_started" || p.evidence.type === "item_completed";
    case "turn_started": case "model_request_started": case "assistant_text": case "reasoning": case "delta":
    case "tool_call_started": case "tool_call_completed": case "file_edits": case "subagent_started": case "subagent_completed":
    case "context_compaction_started": case "context_compacted": return true;
    default: return false;
  }
}

function highestCommittedProgressSeq(events: readonly AgentEvent[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (resumesWork(events[i])) return events[i].seq;
  }
  return undefined;
}

function noteProgress(log: StoredLog, sessionId: string, tabId: string, ev: AgentEvent): boolean {
  if (ev.seq <= (log.lastProgressSeq ?? 0) || !resumesWork(ev)) return false;
  log.lastProgressSeq = ev.seq;
  noteLocalComposerProgress(sessionId, tabId, ev.seq);
  return true;
}

function recordPushedEvent(log: StoredLog, ev: AgentEvent) {
  if (log.eventIds.has(ev.id)) log.needsCanonicalMerge = true;
  else log.eventIds.add(ev.id);
}

export function applyEvent(ev: AgentEvent) {
  if (noteUnsaved(ev)) return;
  const k = key(ev.sessionId, ev.tabId);
  const log = getLog(k);
  const p = ev.payload;
  const progressed = noteProgress(log, ev.sessionId, ev.tabId, ev);
  if (
    p.type === "background_tasks_changed" ||
    p.type === "background_task_cancelled" ||
    p.type === "turn_completed" ||
    p.type === "permission_requested" ||
    p.type === "permission_decided" ||
    p.type === "questions_asked" ||
    p.type === "recovery"
  ) {
    refreshSessionRowSoon(ev.sessionId);
  }
  // The answer is saved before this is sent, so whatever shows the comment reads it again now.
  if (p.type === "tool_call_started" && p.name === "terminalx.review.answer") notifyReviewsChanged();
  if (p.type === "delta" && p.delta !== "unsaved") {
    if (ev.subagent) {
      if (progressed) touch(k);
      return; // one preview per tab; subagent output is drawn from committed events
    }
    log.heldPieces?.push(ev);
    if (log.liveSeq !== undefined && ev.seq <= log.liveSeq && ofLiveText(p)) return;
    const hadVisibleStream = log.stream.some((s) => s.text.length > 0);
    applyPiece(log, p, ev.messageTs);
    // Flush the very first visible token immediately (0ms TTFT), then coalesce subsequent deltas at 60fps.
    const leadingEdge = !hadVisibleStream && (p.delta === "text_delta" || p.delta === "thinking_delta") && p.text.length > 0;
    touch(k, leadingEdge);
    return;
  }
  if (p.type === "status" && p.text.startsWith("tool_pending:")) {
    const [, id, name] = p.text.split(":");
    const b = log.stream.find((s) => s.kind === "tool_use" && !s.toolId);
    if (b) setStreamBlock(log, b, { ...b, toolId: id, toolName: name });
    touch(k);
    return;
  }
  // A saved event up to `liveSeq` came with the history. One that did not is of a restarted runtime, which numbers
  // from its last saved event again: its pieces are new.
  if (log.liveSeq !== undefined && ev.seq <= log.liveSeq && !transient(ev) && !log.eventIds.has(ev.id)) {
    log.liveSeq = undefined;
    if (log.held && ev.seq <= log.held.seq) log.held = { ...log.held, seq: ev.seq - 1 };
  }
  // The send reply and the broadcast both carry the reader's own prompt, and
  // either may come second, after any number of the agent's events (#1284).
  // An event at or before the newest one shown is a copy, or late: it is
  // placed by seq, as a history read places it, never appended out of order.
  // A late copy of a queued message appended after the agent took it was
  // drawn as a second Queued card that nothing would clear, and the turn the
  // agent answered it in lost its prompt to that copy.
  if (log.events.length && ev.seq <= log.events[log.events.length - 1].seq) {
    if (log.eventIds.has(ev.id)) return;
    // As `mergeTabEvents`: a saved event replaces a transient one at its seq.
    if (transient(ev) && log.events.some((known) => known.seq === ev.seq && !transient(known))) return;
    const events = log.events.filter((known) => transient(ev) || !(transient(known) && known.seq === ev.seq));
    const removedTransient = events.length !== log.events.length;
    let at = events.length;
    while (at > 0 && events[at - 1].seq > ev.seq) at--;
    events.splice(at, 0, ev);
    log.events = events;
    if (removedTransient) {
      log.eventIds = new Set(events.map((item) => item.id));
    } else {
      recordPushedEvent(log, ev);
    }
    log.eventsDirty = true;
    clearReusedPermissionResponse(log, ev);
    if (!ev.subagent) retirePreviews(log, p, true);
    if (log.firstMessage && recordsFirstMessage(log.firstMessage, ev)) {
      log.firstTurnStartedAt = log.firstMessage.startedAt;
      log.firstMessage = undefined;
    }
    if (p.type === "turn_completed") log.firstTurnStartedAt = undefined;
    // A late recovery belongs in history. The runtime may already have cleared it and resumed work.
    touch(k, true);
    return;
  }
  if (p.type === "usage_update") {
    // Coalesce transient usage_update events within the same turn/subagent scope
    // so long streaming turns don't accumulate unbounded transient entries.
    let priorIndex = -1;
    for (let i = log.events.length - 1; i >= 0; i--) {
      const prev = log.events[i];
      const prevType = prev.payload.type;
      if (prevType === "turn_completed" || prevType === "turn_started" || prevType === "context_window_changed" || (prevType === "user_message" && !prev.payload.queued)) {
        break;
      }
      if (prevType === "usage_update" && prev.subagent === ev.subagent) {
        priorIndex = i;
        break;
      }
    }
    if (priorIndex >= 0) {
      const priorId = log.events[priorIndex].id;
      const prevPayload = log.events[priorIndex].payload as Extract<AgentEvent["payload"], { type: "usage_update" }>;
      const merged: Extract<AgentEvent["payload"], { type: "usage_update" }> = {
        ...prevPayload,
        ...p,
        contextMax: contextMaxForUsage(ev.harness, p, prevPayload.contextMax),
        model: p.model ?? prevPayload.model,
      };
      replaceUsageEventInPlace(log.events, priorIndex, { ...ev, payload: merged });
      if (priorId !== ev.id && (!log.needsCanonicalMerge || !log.events.some((item) => item.id === priorId))) {
        log.eventIds.delete(priorId);
      }
      if (log.eventIds.has(ev.id) || (priorIndex < log.events.length - 1 && ev.seq > log.events[priorIndex + 1].seq)) {
        log.needsCanonicalMerge = true;
      }
      log.eventIds.add(ev.id);
    } else {
      log.events.push(ev);
      recordPushedEvent(log, ev);
    }
    log.eventsDirty = true;
    touch(k);
    return;
  }
  if (p.type === "model_request_started") {
    log.events.push(ev);
    recordPushedEvent(log, ev);
    log.eventsDirty = true;
    touch(k, true);
    return;
  }
  if (!ev.subagent) retirePreviews(log, p);
  log.events.push(ev);
  recordPushedEvent(log, ev);
  clearReusedPermissionResponse(log, ev);
  log.eventsDirty = true;
  if (log.firstMessage && recordsFirstMessage(log.firstMessage, ev)) {
    log.firstTurnStartedAt = log.firstMessage.startedAt;
    log.firstMessage = undefined;
  }
  if (p.type === "turn_completed") log.firstTurnStartedAt = undefined;
  if (p.type === "recovery" && p.kind) setTabStatus(ev.sessionId, ev.tabId, "waiting");
  // A reader's message is drawn in the frame it arrives in: the composer's own
  // stops being drawn as sending as soon as the runtime answers (#727).
  const urgent = p.type === "recovery" || p.type === "permission_requested" || p.type === "permission_decided" || p.type === "questions_asked" || p.type === "turn_completed" || p.type === "user_message";
  touch(k, urgent);
}

export async function loadTab(sessionId: string, tabId: string, resetGeneration?: string) {
  const k = key(sessionId, tabId);
  const tab = lookupSession(sessionId)?.tabs.find((t) => t.id === tabId);
  // A closed tab is no longer reset: what is known of its history still holds.
  const generation = resetGeneration ?? (tab ? tab.resetLogId : historyGenerations.get(k));
  syncHistoryGeneration(sessionId, tabId, generation);
  const log = getLog(k);
  if (log.loaded && log.compactionContinuityKnown) return;
  const token = historyReadToken(log);
  const existing = inflightLoads.get(k);
  if (existing && existing.incarnation === token.incarnation && existing.generation === token.generation) {
    return existing.promise;
  }
  const priority = Boolean(listeners.get(k)?.size);
  const held: AgentEvent[] = [];
  log.heldPieces = held;
  const promise = (async () => {
    let page: EventsTailPage;
    try {
      page = await runHistoryRead(priority, () => fetchHistoryPage(sessionId, tabId));
    } catch (error) {
      // Unreadable history is shown as none, not as a load that never ends.
      const fresh = logs.get(k);
      if (fresh && fresh.admission === token.incarnation && fresh.admission.generation === token.generation) {
        fresh.loaded = true;
        fresh.heldPieces = undefined;
        fresh.loadError = error instanceof Error ? error.message : String(error);
        touch(k, true);
      }
      throw error;
    }
    // A pre-gap response is history, not a current ownership attestation. Drop
    // it rather than re-admitting it into an invalidated/recreated reader.
    admitHistoryRead(sessionId, tabId, token, page);
  })();
  const entry = { incarnation: token.incarnation, generation: token.generation, promise };
  inflightLoads.set(k, entry);
  try {
    await promise;
  } finally {
    if (inflightLoads.get(k) === entry) inflightLoads.delete(k);
    // A read that was dropped shows nothing: what was kept for it would only pile up. A newer read keeps its own.
    const current = logs.get(k);
    if (current?.heldPieces === held) current.heldPieces = undefined;
  }
}

/**
 * Load the next older page of saved history before `oldestLoadedSeq` for a
 * tail-loaded local tab. Returns how many events were added. If a page fetch
 * for this tab generation is already in flight, awaits and returns that read.
 */
export async function loadOlderTabEvents(sessionId: string, tabId: string): Promise<number> {
  const k = key(sessionId, tabId);
  const log = logs.get(k);
  if (!log || !log.hasMoreOlder || log.oldestLoadedSeq == null) return 0;
  const token = historyReadToken(log);
  const existing = inflightOlderLoads.get(k);
  if (existing && existing.incarnation === token.incarnation && existing.generation === token.generation) {
    return existing.promise;
  }
  const before = log.oldestLoadedSeq;
  log.loadingOlder = true;
  log.olderLoadError = undefined;
  touch(k, true);
  const promise = (async () => {
    try {
      const page = await runHistoryRead(true, () => fetchHistoryPage(sessionId, tabId, { before }));
      const current = logs.get(k);
      if (!current || current.admission !== token.incarnation || current.admission.generation !== token.generation) return 0;
      current.loadingOlder = false;
      current.olderLoadError = undefined;
      if (current.oldestLoadedSeq !== before) {
        // A newer tail took the place of what this page was read for: put before it, it would leave a gap nobody sees.
        touch(k, true);
        return 0;
      }
      current.hasMoreOlder = page.hasMoreOlder && page.events.length > 0;
      current.leadingConversation = current.hasMoreOlder ? (page.leadingConversation ?? null) : null;
      if (page.oldestSeq != null) {
        current.oldestLoadedSeq = current.oldestLoadedSeq != null
          ? Math.min(current.oldestLoadedSeq, page.oldestSeq)
          : page.oldestSeq;
      }
      if (page.events.length > 0) {
        mergeTabEvents(sessionId, tabId, page.events);
      } else {
        touch(k, true);
      }
      return page.events.length;
    } catch (error) {
      const current = logs.get(k);
      if (current && current.admission === token.incarnation && current.admission.generation === token.generation) {
        current.loadingOlder = false;
        current.olderLoadError = error instanceof Error ? error.message : String(error);
        touch(k, true);
      }
      return 0;
    }
  })();
  const entry = { incarnation: token.incarnation, generation: token.generation, from: before, promise };
  inflightOlderLoads.set(k, entry);
  try {
    return await promise;
  } finally {
    if (inflightOlderLoads.get(k) === entry) inflightOlderLoads.delete(k);
  }
}

/**
 * Read all remaining older events (used on demand by Find in chat, transcript
 * copy, past conversation views, and handoff chains). They are added in one
 * go: a chat is built again from its start whenever something is put before
 * it, so adding page by page took a long chat ever longer.
 * Awaits any in-flight older-page fetch and retries past a stale prior error.
 */
export async function loadAllOlderTabEvents(sessionId: string, tabId: string): Promise<void> {
  const k = key(sessionId, tabId);
  for (;;) {
    const log = logs.get(k);
    if (!log?.hasMoreOlder) return;
    const token = historyReadToken(log);
    const joined = await readAllOlder(sessionId, tabId, token);
    // History was read again meanwhile (a resume, a new connection), which dropped these reads. The chat is still
    // the same one, and whoever asked still waits for all of it.
    const now = logs.get(k);
    if (!now || now.admission !== token.incarnation || (joined && now.admission.generation === token.generation)) return;
  }
}

/** Resolves to false when what was read no longer joins on to what is loaded, and has to be read again from there. */
async function readAllOlder(sessionId: string, tabId: string, token: ReturnType<typeof historyReadToken>): Promise<boolean> {
  const k = key(sessionId, tabId);

  // Await any in-flight older-page fetch (or concurrent loadAllOlderTabEvents) for this generation.
  while (true) {
    const existing = inflightOlderLoads.get(k);
    if (!existing || existing.incarnation !== token.incarnation || existing.generation !== token.generation) break;
    const added = await existing.promise;
    const afterExisting = logs.get(k);
    if (
      !afterExisting
      || afterExisting.admission !== token.incarnation
      || afterExisting.admission.generation !== token.generation
      || !afterExisting.hasMoreOlder
      || afterExisting.olderLoadError
      || added === 0
    ) {
      // That read no longer joined on either: this one has to begin where the newer tail does.
      return afterExisting?.oldestLoadedSeq === existing.from;
    }
  }

  const startLog = logs.get(k);
  if (
    !startLog
    || startLog.admission !== token.incarnation
    || startLog.admission.generation !== token.generation
    || !startLog.hasMoreOlder
    || startLog.oldestLoadedSeq == null
  ) {
    return true;
  }
  const from = startLog.oldestLoadedSeq;
  let joined = true;

  // Accumulate backward pages in memory and commit them in one O(N) merge
  // instead of re-merging and re-notifying subscribers on every page.
  startLog.loadingOlder = true;
  startLog.olderLoadError = undefined;
  touch(k, true);

  const promise = (async (): Promise<number> => {
    const fetchedPages: AgentEvent[][] = [];
    let before = from;
    let hasMoreOlder = true;
    let leadingConversation: string | null = startLog.leadingConversation ?? null;
    let olderLoadError: string | undefined;

    for (;;) {
      let page: EventsTailPage;
      try {
        page = await runHistoryRead(true, () => fetchHistoryPage(sessionId, tabId, { before, limit: ALL_OLDER_PAGE_TURNS }));
      } catch (error) {
        olderLoadError = error instanceof Error ? error.message : String(error);
        break;
      }
      const current = logs.get(k);
      if (!current || current.admission !== token.incarnation || current.admission.generation !== token.generation) {
        return 0;
      }
      if (current.oldestLoadedSeq !== from) break;
      hasMoreOlder = page.hasMoreOlder && page.events.length > 0;
      leadingConversation = hasMoreOlder ? (page.leadingConversation ?? null) : null;
      const oldest = page.oldestSeq ?? page.events[0]?.seq;
      // A page that leads no further would be asked for without end.
      const further = oldest != null && oldest < before;
      if (further) before = oldest;
      if (page.events.length > 0) {
        fetchedPages.push(page.events);
      }
      if (!hasMoreOlder || !further) break;
    }

    const current = logs.get(k);
    if (!current || current.admission !== token.incarnation || current.admission.generation !== token.generation) {
      return 0;
    }
    current.loadingOlder = false;
    if (current.oldestLoadedSeq !== from) {
      // A newer tail took the place of what these pages were read for. Put before it, they would leave a gap that
      // nothing offers to fill.
      joined = false;
      touch(k, true);
      return 0;
    }
    current.olderLoadError = olderLoadError;
    current.hasMoreOlder = hasMoreOlder;
    current.leadingConversation = leadingConversation;
    current.oldestLoadedSeq = current.oldestLoadedSeq != null
      ? Math.min(current.oldestLoadedSeq, before)
      : before;

    if (fetchedPages.length > 0) {
      let totalEvents = 0;
      for (let i = 0; i < fetchedPages.length; i++) totalEvents += fetchedPages[i].length;
      const combined = new Array<AgentEvent>(totalEvents);
      let offset = 0;
      // Pages were fetched newest-to-oldest; flatten oldest-to-newest so mergeTabEvents hits fastPrepend.
      for (let i = fetchedPages.length - 1; i >= 0; i--) {
        const pageEvents = fetchedPages[i];
        for (let j = 0; j < pageEvents.length; j++) {
          combined[offset++] = pageEvents[j];
        }
      }
      mergeTabEvents(sessionId, tabId, combined);
      return totalEvents;
    }
    touch(k, true);
    return 0;
  })();

  const entry = { incarnation: token.incarnation, generation: token.generation, from, promise };
  inflightOlderLoads.set(k, entry);
  try {
    await promise;
  } finally {
    if (inflightOlderLoads.get(k) === entry) inflightOlderLoads.delete(k);
  }
  return joined;
}

/** Load a tab's full saved history (initial tail plus any remaining older pages). */
export async function loadFullTab(sessionId: string, tabId: string, resetGeneration?: string): Promise<void> {
  await loadTab(sessionId, tabId, resetGeneration);
  if (getTabLog(sessionId, tabId).hasMoreOlder) {
    await loadAllOlderTabEvents(sessionId, tabId);
  }
}

/** The tab's log as it stands, outside React. */
export function getTabLog(sessionId: string, tabId: string): TabLog {
  return logs.get(key(sessionId, tabId)) ?? EMPTY;
}

/**
 * Claim a request before calling the backend, including clicks from a render
 * that predates a terminal/other-card answer. The runtime remains the authority:
 * only its delivery/terminal event retires it. A successful command can merely
 * enqueue a reply, including for a local headless agent.
 */
export type PermissionAnswerOutcome = "sent" | "sending" | "already_answered";

/** Clear any stale `"answered"` mark when a restarted provider emits a new `permission_requested` reusing `requestId` at a higher seq. */
function clearReusedPermissionResponse(log: StoredLog, ev: AgentEvent) {
  if (ev.payload.type !== "permission_requested") return;
  const requestId = ev.payload.requestId;
  if (log.permissionResponses?.get(requestId) !== "answered") return;
  const recordedSeq = log.permissionResponseSeqs?.get(requestId);
  if (recordedSeq !== undefined && ev.seq <= recordedSeq) return;
  const responses = new Map(log.permissionResponses);
  responses.delete(requestId);
  log.permissionResponses = responses;
  log.permissionResponseSeqs?.delete(requestId);
}

export async function respondPermissionOnce(
  sessionId: string, tabId: string, requestId: string, send: () => Promise<void>,
): Promise<PermissionAnswerOutcome> {
  const k = key(sessionId, tabId);
  const log = getLog(k);
  let askedSeq = -1;
  let decidedSeq = -1;
  for (const ev of log.events) {
    if (ev.payload.type === "permission_requested" && ev.payload.requestId === requestId && ev.seq > askedSeq) askedSeq = ev.seq;
    else if (ev.payload.type === "permission_decided" && ev.payload.requestId === requestId && ev.seq > decidedSeq) decidedSeq = ev.seq;
  }
  const current = log.permissionResponses?.get(requestId);
  const recordedSeq = log.permissionResponseSeqs?.get(requestId);
  const staleAnswered = current === "answered" && recordedSeq !== undefined && askedSeq > recordedSeq;
  if ((current === "answered" && !staleAnswered) || (decidedSeq >= 0 && decidedSeq >= askedSeq)) return "already_answered";
  if (current === "sending") return "sending";
  if (askedSeq < 0) return "already_answered";
  // flush replaces the log object, so update only the same cache incarnation.
  const set = (state?: "sending" | "answered") => {
    const latest = logs.get(k);
    if (!latest || latest.admission !== log.admission) return;
    const responses = new Map(latest.permissionResponses);
    const seqs = new Map(latest.permissionResponseSeqs);
    if (state) {
      responses.set(requestId, state);
      seqs.set(requestId, askedSeq);
    } else {
      responses.delete(requestId);
      seqs.delete(requestId);
    }
    latest.permissionResponses = responses;
    latest.permissionResponseSeqs = seqs;
    touch(k, true);
  };
  set("sending");
  try {
    await send();
    set();
    return "sent";
  } catch (error) {
    // Another window or the terminal can win after our check but before the
    // command reaches the owner. That refusal is final, not a retryable card.
    if (/that request is no longer open|the agent stopped waiting for that request/i.test(String(error))) {
      set("answered");
      return "already_answered";
    }
    set();
    throw error;
  }
}

/**
 * Whether a cloud tab's log is continuous with its runtime's own history
 * (#644): true while a live feed that caught up from that history over a
 * connected attachment holds, false from when it drops or attaches again.
 * `cloudAgents` keeps it; a local resume's history read neither sets nor
 * clears it.
 */
export function setFeedContinuity(sessionId: string, tabId: string, known: boolean) {
  const k = key(sessionId, tabId);
  const log = known ? getLog(k) : logs.get(k);
  if (!log) return;
  log.fed = true;
  if ((log.compactionContinuityKnown ?? false) === known) return;
  log.compactionContinuityKnown = known;
  touch(k, true);
}

/** Indicators the runtime never saves; their seq may be reused after it restarts. */
function transient(ev: AgentEvent) {
  return ev.payload.type === "usage_update" || ev.payload.type === "model_request_started"
    || (ev.payload.type === "context_compaction_lifecycle" && !ev.payload.persisted);
}

/**
 * Merge committed events: a cached or checkpointed transcript, or a replay
 * that may overlap what is already shown. Events are the same event only by
 * id (a newer copy wins). A seq alone proves nothing: a restarted runtime
 * reuses the seqs of indicators it never saved, so a saved event replaces a
 * transient one at its seq instead of being dropped as a duplicate.
 */
export function mergeTabEvents(sessionId: string, tabId: string, events: AgentEvent[]) {
  const k = key(sessionId, tabId);
  const log = getLog(k);
  const committed = events.filter((ev) => ev.payload.type !== "delta");
  if (committed.length) {
    const firstMessage = log.firstMessage;
    if (firstMessage && committed.some((ev) => recordsFirstMessage(firstMessage, ev))) {
      log.firstTurnStartedAt = firstMessage.startedAt;
      log.firstMessage = undefined;
    }
    if (committed.some((ev) => ev.payload.type === "turn_completed")) log.firstTurnStartedAt = undefined;
    // Fast path for monotonic append-only replay pages (`session.subscribe`) and
    // monotonic backward history pages (`loadOlderTabEvents` / `loadAllOlderTabEvents`):
    // avoid O(N log N) Map/Set/sort rebuilds when incoming events are strictly increasing,
    // non-transient, disjoint in seq from existing events, and free of duplicate ids.
    let usedFastPath = false;
    const existingLen = log.events.length;
    if (!log.needsCanonicalMerge) {
      const firstIncomingSeq = committed[0].seq;
      const lastIncomingSeq = committed[committed.length - 1].seq;
      const fastAppend = existingLen === 0 || firstIncomingSeq > log.events[existingLen - 1].seq;
      const fastPrepend = existingLen > 0 && lastIncomingSeq < log.events[0].seq;
      if (fastAppend || fastPrepend) {
        let valid = true;
        let prevSeq = 0;
        const seenIncoming = committed.length > 1 ? new Set<string>() : null;
        for (let i = 0; i < committed.length; i++) {
          const ev = committed[i];
          if (
            (i > 0 && !(ev.seq > prevSeq))
            || transient(ev)
            || log.eventIds.has(ev.id)
            || (seenIncoming !== null && seenIncoming.has(ev.id))
          ) {
            valid = false;
            break;
          }
          if (seenIncoming !== null) seenIncoming.add(ev.id);
          prevSeq = ev.seq;
        }
        if (valid) {
          log.events = existingLen === 0
            ? committed
            : fastPrepend
              ? committed.concat(log.events)
              : log.events.concat(committed);
          for (let i = 0; i < committed.length; i++) log.eventIds.add(committed[i].id);
          usedFastPath = true;
        }
      }
    }
    if (!usedFastPath) {
      const byId = new Map(log.events.map((ev) => [ev.id, ev]));
      for (const ev of committed) byId.set(ev.id, ev);
      const savedSeqs = new Set([...byId.values()].filter((ev) => !transient(ev)).map((ev) => ev.seq));
      log.events = [...byId.values()]
        .filter((ev) => !(transient(ev) && savedSeqs.has(ev.seq)))
        .sort((a, b) => a.seq - b.seq);
      log.eventIds = new Set(log.events.map((ev) => ev.id));
      log.needsCanonicalMerge = false;
    }
    // Only admitted events can retire a send. A replay can include a transient
    // indicator whose sequence was reused by a saved event after a restart.
    for (let i = log.events.length - 1; i >= 0; i--) {
      const ev = log.events[i];
      if (ev.seq <= (log.lastProgressSeq ?? 0)) break;
      noteProgress(log, sessionId, tabId, ev);
    }
    for (const ev of committed) clearReusedPermissionResponse(log, ev);
    log.eventsDirty = true;
    const last = log.events[log.events.length - 1]?.payload;
    if (last?.type === "turn_completed" || (last?.type === "user_message" && !last.queued)) log.stream = [];
    else if (last?.type === "recovery" && last.kind != null) closeOpenActivityStreams(log);
  }
  log.loaded = true;
  touch(k, true);
}

/**
 * Atomically swap a tab's committed events after a reset/undo rewrite (#1326):
 * callers keep showing the previous conversation until replacement history arrives,
 * then swap in one update with no empty-chat flash.
 */
export function replaceTabEvents(sessionId: string, tabId: string, events: AgentEvent[]) {
  const k = key(sessionId, tabId);
  const log = getLog(k);
  const committed = events.filter((ev) => ev.payload.type !== "delta");
  const byId = new Map<string, AgentEvent>();
  for (const ev of committed) byId.set(ev.id, ev);
  const savedSeqs = new Set([...byId.values()].filter((ev) => !transient(ev)).map((ev) => ev.seq));
  log.events = [...byId.values()]
    .filter((ev) => !(transient(ev) && savedSeqs.has(ev.seq)))
    .sort((a, b) => a.seq - b.seq);
  log.eventIds = new Set(log.events.map((ev) => ev.id));
  log.needsCanonicalMerge = false;
  log.stream = [];
  log.loadingOlder = false;
  log.firstMessage = undefined;
  log.firstTurnStartedAt = undefined;
  log.lastProgressSeq = undefined;
  for (let i = log.events.length - 1; i >= 0; i--) {
    const ev = log.events[i];
    if (ev.seq <= (log.lastProgressSeq ?? 0)) break;
    noteProgress(log, sessionId, tabId, ev);
  }
  for (const ev of log.events) clearReusedPermissionResponse(log, ev);
  log.eventsDirty = true;
  log.loaded = true;
  touch(k, true);
}

/** Drop active streaming deltas (e.g. on cloud disconnect or replay catch-up) so stale blocks never freeze mid-turn. */
export function clearStream(sessionId: string, tabId: string) {
  const k = key(sessionId, tabId);
  const log = logs.get(k);
  if (!log) return;
  log.heldPieces = undefined;
  log.liveSeq = undefined;
  if (log.stream.length === 0) return;
  log.stream = [];
  touch(k, true);
}

/** The newest committed seq of a tab's log (0 when empty). */
export function lastSeq(sessionId: string, tabId: string): number {
  const events = getTabLog(sessionId, tabId).events;
  for (let i = events.length - 1; i >= 0; i--) if (events[i].payload.type !== "delta") return events[i].seq;
  return 0;
}

function clearTabLog(k: string) {
  deleteLogKey(k);
  dirty.delete(k);
  touch(k, true);
}

function syncHistoryGeneration(sessionId: string, tabId: string, generation: string | undefined) {
  const k = key(sessionId, tabId);
  const changed = historyGenerations.get(k) !== generation;
  historyGenerations.set(k, generation);
  if (changed) clearTabLog(k);
  return changed;
}

/** Replace, rather than merge, after a reset; invalidate outstanding reads. */
export async function reloadTabHistory(sessionId: string, tabId: string, resetGeneration?: string) {
  clearTabLog(key(sessionId, tabId));
  await loadTab(sessionId, tabId, resetGeneration);
}

/**
 * Read a tab's history again from scratch after a read failed or is taking too long. An outstanding read is
 * invalidated; a failure is recorded on the log as `loadError` rather than thrown.
 */
export async function retryLoadTab(sessionId: string, tabId: string) {
  await reloadTabHistory(sessionId, tabId).catch(() => undefined);
}

/** Whether something on screen shows this tab's log: its own view, or a chat that goes on from it. */
export function tabLogShown(sessionId: string, tabId: string): boolean {
  return !!listeners.get(key(sessionId, tabId))?.size;
}

/** Forget a tab's log, e.g. a cloud tab that was closed. */
export function dropTabLog(sessionId: string, tabId: string) {
  const k = key(sessionId, tabId);
  historyGenerations.delete(k);
  clearTabLog(k);
}

/** A count that moves on with every status reported for the tab, so that a slower answer can tell whether it is still news. */
export function tabStatusReports(sessionId: string, tabId: string): number {
  return logs.get(key(sessionId, tabId))?.statusReports ?? 0;
}

/**
 * Whether a tab that waits may go on by itself: not with a question or an
 * approval open, nor after an error that asking again does not mend. Where
 * the log does not say (events missed while the runtime was away), it may.
 */
function mayGoOn(events: readonly AgentEvent[]): boolean {
  const open = new Set<string>();
  for (const { payload: p } of events) {
    if (p.type === "permission_requested" || p.type === "questions_asked") open.add(p.requestId);
    else if (p.type === "permission_decided") open.delete(p.requestId);
    else if (p.type === "turn_completed" || (p.type === "user_message" && !p.queued)) open.clear();
  }
  const last = recoveryFromEvents([...events]);
  return !open.size && (last === null || last === "disconnected" || last === "failed");
}

/**
 * `turnFailed`: its turn ended in an error. `goesOnAt`: it goes on by itself then. `cutOffByRestart`: a restart ended its
 * turn. Left out, they stay as they are. A change of status ends the one before, so they are gone unless this one brings them.
 */
export function setTabStatus(sessionId: string, tabId: string, status: TabStatus, failed?: boolean, goesOnAt?: number | null, cutOffByRestart?: boolean) {
  const k = key(sessionId, tabId);
  const log = getLog(k);
  log.status = status;
  log.statusReports = (log.statusReports ?? 0) + 1;
  if (status !== "in_progress") closeOpenActivityStreams(log);
  const session = lookupSession(sessionId);
  const tab = session?.tabs.find((t) => t.id === tabId);
  const prev = tab?.status ?? "idle";
  const turnFailed = failed ?? (prev === status && tab?.turnFailed === true);
  const goesOn = prev !== status || goesOnAt !== undefined ? goesOnAt ?? undefined : tab?.goesOnAt;
  const byRestart = cutOffByRestart ?? (prev === status && tab?.cutOffByRestart === true);
  const rowChanged = prev !== status || goesOn !== (tab?.goesOnAt ?? undefined) || turnFailed !== (tab?.turnFailed === true);
  sessionStore.patchTab(sessionId, tabId, { status, turnFailed, goesOnAt: goesOn, cutOffByRestart: byRestart || undefined });
  touch(k, true);
  if (rowChanged) {
    if (session) {
      syncSessionTabStatus(
        sessionId,
        session.tabs.map((t) => (t.id === tabId ? { status, turnFailed, goesOnAt: goesOn } : { status: t.status, turnFailed: t.turnFailed, goesOnAt: t.goesOnAt })),
      );
    } else {
      refreshSessionRowSoon(sessionId);
    }
  }
  if (session && tab && prev !== status) noteStatusChange(session, { ...tab, status, turnFailed }, prev, status, !mayGoOn(log.events));
  // Once a turn ends the agent may have titled the conversation: it takes that name while it has a made-up one.
  if (session && prev === "in_progress" && status !== "in_progress") void Promise.resolve().then(() => api.adoptAgentTitle(session.id)).catch(() => {});
  // A turn may have switched branches or committed: its checkout is read again once it ends.
  if (session && prev === "in_progress" && status !== "in_progress" && session.kind !== "quick") {
    if (session.cwd) void sessionStore.refreshWorkspace(session.projectPath, session.cwd);
    else void sessionStore.refreshWorkspaces(session.projectPath);
    if (session.link && session.link.path !== session.projectPath) {
      void sessionStore.refreshWorkspace(session.link.path, session.link.path);
    }
  }
}

/** Called when the tab's log changes, outside React; returns the unsubscribe. */
export function subscribeTabLog(sessionId: string, tabId: string, cb: () => void): () => void {
  const k = key(sessionId, tabId);
  let set = listeners.get(k);
  if (!set) listeners.set(k, (set = new Set()));
  set.add(cb);
  return () => {
    set!.delete(cb);
    if (!set!.size) listeners.delete(k);
  };
}

export function useTabLog(sessionId: string, tabId: string): TabLog {
  const k = key(sessionId, tabId);
  const subscribe = useCallback((cb: () => void) => subscribeTabKey(k, cb), [k]);
  return useSyncExternalStore(
    subscribe,
    () => logs.get(k) ?? EMPTY,
    () => EMPTY,
  );
}

/**
 * Subscribe only to committed tab events (ignoring 60fps streaming delta ticks),
 * so side panels like RightPanel/ChangesPanel/BranchPanel don't re-render per frame.
 */
export function useTabLogEvents(sessionId: string, tabId: string): { events: AgentEvent[]; version: number } {
  const k = key(sessionId, tabId);
  const subscribe = useCallback((cb: () => void) => subscribeTabKey(k, cb), [k]);
  return useSyncExternalStore(
    subscribe,
    () => logs.get(k)?.eventsSnapshot ?? EMPTY_EVENTS,
    () => EMPTY_EVENTS,
  );
}

/**
 * Subscribe to committed tab events and metadata while ignoring 60fps streaming
 * deltas so TabView and its Composer stay idle while text streams into Chat.
 */
export function useTabLogCommitted(sessionId: string, tabId: string): TabLog {
  const k = key(sessionId, tabId);
  const subscribe = useCallback((cb: () => void) => subscribeTabKey(k, cb), [k]);
  return useSyncExternalStore(
    subscribe,
    () => logs.get(k)?.committedSnapshot ?? EMPTY,
    () => EMPTY,
  );
}

/** Subscribe only to the tab's live streaming blocks inside a narrow Chat wrapper. */
export function useTabLogStream(sessionId: string, tabId: string): StreamBlock[] {
  const k = key(sessionId, tabId);
  const subscribe = useCallback((cb: () => void) => subscribeTabKey(k, cb), [k]);
  return useSyncExternalStore(
    subscribe,
    () => logs.get(k)?.stream ?? EMPTY.stream,
    () => EMPTY.stream,
  );
}

/**
 * True once the tab's progress sequence has moved past `afterSeq`. Stays
 * unsubscribed while `afterSeq` is null so streaming deltas do no work when no
 * local error is active.
 */
export function useTabLogProgressPast(sessionId: string, tabId: string, afterSeq: number | null): boolean {
  const k = key(sessionId, tabId);
  const active = afterSeq !== null;
  const subscribe = useCallback(
    (cb: () => void) => (active ? subscribeTabKey(k, cb) : noopSubscribe()),
    [k, active],
  );
  return useSyncExternalStore(
    subscribe,
    () => (afterSeq === null ? false : (logs.get(k)?.lastProgressSeq ?? 0) > afterSeq),
    () => false,
  );
}

let subscribed = false;
let reconciling = false;
/** The runtime was attached again during a reconcile, whose reads may be from before that. */
let attachedMeanwhile = false;

/** Read saved history again after suspension or a new live connection; never
 * send input or restart work. */
export async function reconcileAgentEvents(options?: { runtimeRestarted?: boolean }): Promise<void> {
  if (reconciling) {
    attachedMeanwhile ||= !!options?.runtimeRestarted;
    return;
  }
  reconciling = true;
  for (const [k, log] of logs) {
    log.admission.generation++;
    // Any in-flight older-page read from the prior generation will be dropped
    // on settle, so clear its spinner immediately rather than stranding it.
    log.loadingOlder = false;
    // A cloud tab's feed follows its own connection, which this read cannot restore.
    if (!log.fed) {
      log.compactionContinuityKnown = false;
      // Unpersisted deltas advance `lastProgressSeq` ahead of committed disk seq; after a runtime
      // restart the new runtime resumes from the highest persisted seq, so clamp back to committed progress.
      if (options?.runtimeRestarted) {
        log.lastProgressSeq = highestCommittedProgressSeq(log.events);
        log.liveSeq = undefined;
        // The same for the held follow-ups: their next change has a seq of the new runtime.
        const saved = log.events.reduce((seq, ev) => (transient(ev) ? seq : Math.max(seq, ev.seq)), 0);
        if (log.held && log.held.seq > saved) log.held = { ...log.held, seq: saved };
      }
    }
    dirty.add(k);
  }
  // A frame requested before suspension need not be delivered on resume.
  if (frame !== null) cancelAnimationFrame(frame);
  flush();
  try {
    const before = sessionStore.getSessions().sessions;
    try {
      const sessions = await api.listSessions();
      const beforeById = new Map<string, SessionEntry>();
      for (let i = 0; i < before.length; i++) beforeById.set(before[i].id, before[i]);
      const hasFastLookup = "getSessionById" in sessionStore && typeof sessionStore.getSessionById === "function";
      let currentSessionsRef: readonly SessionEntry[] | null = null;
      let currentById: Map<string, SessionEntry> | null = null;
      const lookupCurrent = (sessionId: string): SessionEntry | undefined => {
        if (hasFastLookup) return sessionStore.getSessionById(sessionId);
        const latest = sessionStore.getSessions().sessions;
        if (latest !== currentSessionsRef || !currentById) {
          currentSessionsRef = latest;
          currentById = new Map();
          for (let i = 0; i < latest.length; i++) currentById.set(latest[i].id, latest[i]);
        }
        return currentById.get(sessionId);
      };
      for (const session of sessions) {
        const oldSession = beforeById.get(session.id);
        let currentSession = lookupCurrent(session.id);
        for (const tab of session.tabs) {
          const old = oldSession?.tabs.find((t) => t.id === tab.id);
          const current = currentSession?.tabs.find((t) => t.id === tab.id);
          // A live update during the read wins over its snapshot. Only status
          // is reconciled here; recovery must not close panes or change drafts.
          if (old === current && syncHistoryGeneration(session.id, tab.id, tab.resetLogId)) {
            sessionStore.patchTab(session.id, tab.id, { resetLogId: tab.resetLogId, resetBackupId: tab.resetBackupId, resetTurn: tab.resetTurn, resetFilesRestored: tab.resetFilesRestored });
            await reloadTabHistory(session.id, tab.id, tab.resetLogId);
            currentSessionsRef = null;
            currentSession = lookupCurrent(session.id);
          }
          if (old && old === current && (old.status !== tab.status || (old.goesOnAt ?? null) !== (tab.goesOnAt ?? null) || !!old.cutOffByRestart !== !!tab.cutOffByRestart)) {
            setTabStatus(session.id, tab.id, tab.status, tab.turnFailed === true, tab.goesOnAt ?? null, tab.cutOffByRestart === true);
            currentSession = lookupCurrent(session.id);
          }
        }
      }
    } catch { /* Keep the last verified state when the backend is unavailable. */ }
    const reloads: { sessionId: string; tabId: string; token: ReturnType<typeof historyReadToken> }[] = [];
    for (const session of sessionStore.getSessions().sessions) {
      for (const tab of session.tabs) {
        const k = key(session.id, tab.id);
        const log = logs.get(k);
        // One on screen that is not loaded yet too: its first read was just invalidated, and nothing else asks again.
        if (!log || !listeners.get(k)?.size) continue;
        log.heldPieces = [];
        reloads.push({ sessionId: session.id, tabId: tab.id, token: historyReadToken(log) });
      }
    }
    await Promise.all(
      reloads.map(async ({ sessionId, tabId, token }) => {
        try {
          const page = await runHistoryRead(false, () => fetchHistoryPage(sessionId, tabId));
          admitHistoryRead(sessionId, tabId, token, page);
        } catch (error) {
          // Keep the existing conversation; a later resume retries the read.
          const k = key(sessionId, tabId);
          const current = logs.get(k);
          if (!current || current.admission !== token.incarnation || current.admission.generation !== token.generation) return;
          current.heldPieces = undefined;
          if (current.loaded) return;
          // Nothing is shown yet: say that it failed, with its Retry, rather than load without end.
          current.loaded = true;
          current.loadError = error instanceof Error ? error.message : String(error);
          touch(k, true);
        }
      }),
    );
  } finally {
    reconciling = false;
  }
  if (attachedMeanwhile) {
    attachedMeanwhile = false;
    await reconcileAgentEvents({ runtimeRestarted: true });
  }
}

/** O(1) lookup of a session from the sessions store, falling back to a scan when tests mock only `getSessions`. */
function lookupSession(sessionId: string): SessionEntry | undefined {
  if ("getSessionById" in sessionStore && typeof sessionStore.getSessionById === "function") {
    return sessionStore.getSessionById(sessionId);
  }
  const sessions = sessionStore.getSessions().sessions;
  for (let i = 0; i < sessions.length; i++) {
    if (sessions[i].id === sessionId) return sessions[i];
  }
  return undefined;
}

/** O(1) live tab check backed by the sessions store's `sessionIndexById` map. */
function liveTab(sessionId: string, tabId: string): boolean {
  if ("hasLiveTab" in sessionStore && typeof sessionStore.hasLiveTab === "function") {
    return sessionStore.hasLiveTab(sessionId, tabId);
  }
  const session = lookupSession(sessionId);
  if (!session) return false;
  const tabs = session.tabs;
  for (let i = 0; i < tabs.length; i++) {
    if (tabs[i].id === tabId) return true;
  }
  return false;
}

export async function subscribeAgentEvents() {
  if (subscribed) return;
  subscribed = true;
  onAppResume(() => void reconcileAgentEvents());
  try {
    // Events published while the live connection was down never arrived.
    await Promise.all([
      listen("local_runtime_reattached", () => void reconcileAgentEvents({ runtimeRestarted: true })),
      listen<AgentEvent>("agent_event", ({ payload }) => {
        if (liveTab(payload.sessionId, payload.tabId)) applyEvent(payload);
      }),
      listen<{ sessionId: string; tabId: string; status: TabStatus; turnFailed?: boolean; goesOnAt?: number; cutOffByRestart?: boolean }>("tab_status", ({ payload }) => {
        if (liveTab(payload.sessionId, payload.tabId)) setTabStatus(payload.sessionId, payload.tabId, payload.status, payload.turnFailed === true, payload.goesOnAt, payload.cutOffByRestart);
        // No tab is known before the first list. It takes this up, as it may be older.
        else if (!sessionStore.getSessions().loaded) sessionStore.patchTab(payload.sessionId, payload.tabId, { status: payload.status, turnFailed: payload.turnFailed === true, goesOnAt: payload.goesOnAt, cutOffByRestart: payload.cutOffByRestart || undefined });
      }),
      listen<{ sessionId: string; tabId: string; generation: string }>("tab_history_reset", ({ payload }) => {
        if (liveTab(payload.sessionId, payload.tabId)) void reloadTabHistory(payload.sessionId, payload.tabId, payload.generation).catch(() => undefined);
      }),
      listen<string>("session_deleted", ({ payload: id }) => {
        for (const k of logs.keys()) if (k.startsWith(`${id}/`)) {
          deleteLogKey(k);
          touch(k, true);
        }
      }),
      listen<SessionEntry>("session_updated", ({ payload: session }) => {
        for (const tab of session.tabs) {
          // It carries the tab's status into the list; one not reported on its own before is news too.
          const log = logs.get(key(session.id, tab.id));
          if (log && log.status !== tab.status) log.statusReports = (log.statusReports ?? 0) + 1;
          if (syncHistoryGeneration(session.id, tab.id, tab.resetLogId) && listeners.get(key(session.id, tab.id))?.size) {
            void loadTab(session.id, tab.id, tab.resetLogId).catch(() => undefined);
          }
        }
        // A closed tab's transcript goes too, unless it is on screen: a chat that goes on from it still shows it.
        const kept = new Set(session.tabs.map((tab) => key(session.id, tab.id)));
        for (const k of logs.keys()) if (k.startsWith(`${session.id}/`) && !kept.has(k) && !listeners.get(k)?.size) {
          deleteLogKey(k);
          touch(k, true);
        }
      }),
    ]);
  } catch {
    /* not in a webview */
  }
}

// Module state lives here; a hot update would lose it, so edits reload the page.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
