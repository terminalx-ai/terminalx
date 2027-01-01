import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentEvent } from "@terminalx/portable/events";
import type { AttachmentInput, HostApi, QueuedMessage, SendResult, UploadedAttachmentRef } from "@mobile/data/host-api";
import type { ConversationItem } from "@mobile/ui/conversation-items";
import { isTransportError } from "../transport/connection-errors";
import { conversationShown } from "./conversation-state";

const STORAGE_PREFIX = "terminalx.pendingQueuedSends.v1.";
/** Maximum total base64 bytes kept in AsyncStorage per persisted outbox entry. */
const MAX_PERSISTED_ATTACHMENT_BYTES = 512 * 1024;
/** An entry older than a day is not sent by itself: the computer remembers a message's id for a day, and nobody expects it any more. */
const MAX_ENTRY_AGE_MS = 24 * 60 * 60 * 1000;
/** The computer's clock may be behind this phone's by this much. */
const CLOCK_SLACK_MS = 10_000;
/** At most this many pages of a transcript are read to learn whether a message arrived. */
const MAX_CHECKED_PAGES = 10;

/**
 * Why a saved message is not sent by itself: it is too old, its attachments were too large to save with it,
 * or the transcript could not tell whether the agent has it. It stays until the person removes it.
 */
export type PendingSendProblem = "expired" | "attachments" | "unconfirmed";

export interface PendingQueuedSend {
  /** Same `clientMessageId` sent to the Mac for idempotent resend across reconnects. */
  id: string;
  text: string;
  inputs: AttachmentInput[];
  /** Finalized resumable upload references (`resumableUploads: 1`) preserved across reconnect resends. */
  uploadedRefs?: UploadedAttachmentRef[];
  createdAt: number;
  /** The last transcript event this phone had when it sent the message: a delivered copy comes after it, whatever the clocks say. */
  afterSeq?: number;
  problem?: PendingSendProblem;
  /** Storage failed, so it is kept only while the app is open. Never stored. */
  unsaved?: boolean;
}

type SendOutcome = { sent: true; queued?: boolean } | { sent: false; message: string };

function problemOf(item: PendingQueuedSend, now = Date.now()): PendingSendProblem | undefined {
  return item.problem ?? (now - item.createdAt > MAX_ENTRY_AGE_MS ? "expired" : undefined);
}

// Storage has no transactions: a conversation's screen and the app both change the outbox, one after the other.
let storageWork: Promise<unknown> = Promise.resolve();
function inOrder<T>(work: () => Promise<T>): Promise<T> {
  const run = storageWork.then(work);
  storageWork = run.catch(() => undefined);
  return run;
}

function storageKey(stateKey: string): string {
  return `${STORAGE_PREFIX}${stateKey}`;
}

function trimInputsForStorage(inputs: AttachmentInput[]): AttachmentInput[] {
  if (!inputs.length) return [];
  let total = 0;
  for (const input of inputs) total += input.data.length;
  return total <= MAX_PERSISTED_ATTACHMENT_BYTES ? inputs : [];
}

function parseStored(raw: string | null, now: number): PendingQueuedSend[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: PendingQueuedSend[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      if (typeof obj.id !== "string" || !obj.id) continue;
      if (typeof obj.text !== "string") continue;
      const createdAt = typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : now;
      const inputs = Array.isArray(obj.inputs) ? (obj.inputs as AttachmentInput[]) : [];
      const uploadedRefs = Array.isArray(obj.uploadedRefs)
        ? (obj.uploadedRefs as UploadedAttachmentRef[]).filter(
            (ref) => ref && typeof ref === "object" && typeof ref.uploadId === "string" && ref.uploadId.length > 0,
          )
        : undefined;
      const problem = obj.problem === "attachments" || obj.problem === "unconfirmed" ? obj.problem : now - createdAt > MAX_ENTRY_AGE_MS ? "expired" : undefined;
      out.push({
        id: obj.id,
        text: obj.text,
        inputs,
        ...(uploadedRefs?.length ? { uploadedRefs } : {}),
        createdAt,
        ...(typeof obj.afterSeq === "number" ? { afterSeq: obj.afterSeq } : {}),
        ...(problem ? { problem } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function readStored(stateKey: string, now = Date.now()): Promise<PendingQueuedSend[]> {
  const raw = await AsyncStorage.getItem(storageKey(stateKey)).catch(() => null);
  return parseStored(raw, now);
}

/** False when storage failed. */
async function writeStored(stateKey: string, items: readonly PendingQueuedSend[]): Promise<boolean> {
  const key = storageKey(stateKey);
  if (!items.length) return AsyncStorage.removeItem(key).then(() => true, () => false);
  const compact = items.map(({ unsaved: _unsaved, ...item }) => {
    const inputs = trimInputsForStorage(item.inputs);
    // Without its attachments it is another message. It says so, and is never sent like that.
    return { ...item, inputs, ...(inputs.length < item.inputs.length ? { problem: "attachments" as const } : {}) };
  });
  return AsyncStorage.setItem(key, JSON.stringify(compact)).then(() => true, () => false);
}

export function loadPendingSends(stateKey: string, now = Date.now()): Promise<PendingQueuedSend[]> {
  return inOrder(() => readStored(stateKey, now));
}

export function savePendingSends(stateKey: string, items: readonly PendingQueuedSend[]): Promise<boolean> {
  return inOrder(() => writeStored(stateKey, items));
}

function dropPendingSend(stateKey: string, id: string): Promise<void> {
  return inOrder(async () => {
    const stored = await readStored(stateKey);
    if (stored.some((item) => item.id === id)) await writeStored(stateKey, stored.filter((item) => item.id !== id));
  });
}

/** From now on its conversation says that it is not known whether the agent has the message. */
function markUnconfirmed(stateKey: string, id: string): Promise<void> {
  return inOrder(async () => {
    const stored = await readStored(stateKey);
    await writeStored(stateKey, stored.map((item) => item.id === id ? { ...item, problem: "unconfirmed" as const } : item));
  });
}

/** Every conversation with saved messages, with the computer, session and tab its key names. */
async function storedConversations(): Promise<{ stateKey: string; host: string; session: string; tab: string }[]> {
  let keys: readonly string[];
  try { keys = await AsyncStorage.getAllKeys(); } catch { return []; }
  return keys.flatMap((key) => {
    const target = key.startsWith(STORAGE_PREFIX) ? conversationOf(key.slice(STORAGE_PREFIX.length)) : null;
    return target ? [target] : [];
  });
}

function conversationOf(stateKey: string) {
  try {
    const parts: unknown = JSON.parse(stateKey);
    if (!Array.isArray(parts) || parts.length !== 3 || !parts.every((part) => typeof part === "string")) return null;
    const [host, session, tab] = parts as [string, string, string];
    return { stateKey, host, session, tab };
  } catch { return null; }
}

/** Forgets the messages saved for `host`, or all of them when the person signed out: they are never sent. */
export function forgetPendingSends(host?: string): Promise<void> {
  return inOrder(async () => {
    for (const saved of await storedConversations()) {
      if (host === undefined || saved.host === host) await AsyncStorage.removeItem(storageKey(saved.stateKey)).catch(() => undefined);
    }
  });
}

type SendSaved = (tab: string, item: PendingQueuedSend, session: string) => Promise<SendOutcome | "unknown">;

/** Sends one conversation's saved messages in order. False: the connection is gone, so nothing else can be sent either. */
async function flushConversation(saved: { stateKey: string; session: string; tab: string }, send: SendSaved): Promise<boolean> {
  for (const item of await loadPendingSends(saved.stateKey)) {
    // Its screen sends what it holds.
    if (conversationShown(saved.stateKey)) return true;
    if (problemOf(item)) continue;
    let result: SendOutcome | "unknown";
    try { result = await send(saved.tab, item, saved.session); } catch { return false; }
    if (result === "unknown") {
      await markUnconfirmed(saved.stateKey, item.id);
      continue;
    }
    // Refused: the ones after it wait too, so the agent never gets them out of order.
    if (!result.sent) return true;
    // Queued behind the agent's turn, it stays saved until the transcript shows it.
    if (!result.queued) await dropPendingSend(saved.stateKey, item.id);
  }
  return true;
}

/** The phone connected to `host`: sends what is saved for its conversations that are not on screen. */
export async function flushPendingSends(host: string, send: SendSaved): Promise<void> {
  for (const saved of await storedConversations()) {
    if (saved.host === host && !await flushConversation(saved, send)) return;
  }
}

/** The connected computer, for a conversation that is left before its saved messages went. */
let live: { host: string; send: SendSaved } | null = null;

type OutboxApi = Pick<HostApi, "features" | "reassemblesFragments" | "sendSession" | "tail">;

/**
 * Sends the messages saved for `host` over this connection, until the returned function is called.
 *
 * The computer answers a message's id once, but it may have been restarted since it gave the message to the
 * agent. So the transcript is asked first, and when it cannot tell, the message is not sent and says so.
 */
export function connectPendingSends(host: string, api: OutboxApi): () => void {
  const connection = {
    host,
    send: async (tab: string, item: PendingQueuedSend, session: string): Promise<SendResult | "unknown"> => {
      // A computer that does not know the ids would take a repeat as a new message, and one that does not
      // divide a large page can lose the connection over it. There, the conversation's own screen sends.
      if ((await api.features()).sendIds !== 1 || !await api.reassemblesFragments()) return { sent: false, message: "Open the chat to send this message." };
      const delivered = await inTranscript(api, session, tab, item);
      if (live !== connection) throw new Error("The connection was replaced.");
      if (delivered === "unknown") return delivered;
      if (delivered === "refused") return { sent: false, message: "The transcript could not be read." };
      if (delivered) return { sent: true, queued: false };
      return api.sendSession(tab, item.text, item.inputs, item.id, true, item.uploadedRefs);
    },
  };
  live = connection;
  void flushPendingSends(host, connection.send);
  return () => { if (live === connection) live = null; };
}

/**
 * Whether the agent's transcript has this message. "unknown": it was read as far back as is reasonable, or was
 * started anew since. "refused": the computer does not give it now. Throws when the connection is lost.
 */
export async function inTranscript(api: Pick<HostApi, "tail">, session: string, tab: string, item: PendingQueuedSend): Promise<boolean | "unknown" | "refused"> {
  try {
    let before: number | undefined;
    for (let page = 0; page < MAX_CHECKED_PAGES; page++) {
      const { events, hasMore } = await api.tail(session, tab, before);
      if (isPendingSendConfirmed(item, events)) return true;
      const oldest = events[0];
      const newest = events[events.length - 1];
      // A shorter transcript than the phone had already seen is another one: the chat was reset.
      if (page === 0 && item.afterSeq !== undefined && (newest?.seq ?? 0) < item.afterSeq) return "unknown";
      if (!hasMore || !oldest) return false;
      if (item.afterSeq !== undefined ? oldest.seq <= item.afterSeq : Date.parse(oldest.ts) < item.createdAt - CLOCK_SLACK_MS) return false;
      before = oldest.seq;
    }
    return "unknown";
  } catch (cause) {
    if (isTransportError(cause)) throw cause;
    return "refused";
  }
}

function sendWithoutScreen(stateKey: string): void {
  const saved = conversationOf(stateKey);
  if (saved && live?.host === saved.host) void flushConversation(saved, live.send);
}

/**
 * Returns true once the Mac's transcript contains this send (either by matching
 * `promptRequestId` or by matching user message text recorded around/after send time).
 * An event's own `promptRequestId` is the id the computer's queue gave the message, never this phone's.
 */
export function isPendingSendConfirmed(item: PendingQueuedSend, events: readonly AgentEvent[]): boolean {
  const trimmed = item.text.trim();
  for (const event of events) {
    const payload = event.payload as Record<string, unknown> | undefined;
    if (!payload) continue;
    const reqId = payload.promptRequestId ?? payload.clientMessageId ?? payload.requestId;
    if (typeof reqId === "string" && reqId === item.id) return true;
    if (payload.type === "user_message" && typeof payload.text === "string") {
      const eventMs = Date.parse(event.ts);
      // Without words, it is the message that has none either: only its attachments were sent.
      // The clocks decide only where no event number was kept: an equal text before it is an earlier message.
      const after = item.afterSeq !== undefined
        ? event.seq > item.afterSeq
        : !Number.isFinite(eventMs) || eventMs >= item.createdAt - CLOCK_SLACK_MS;
      if (payload.text.trim() === trimmed && after) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Filter out any persisted sends already confirmed in the transcript events.
 */
export function reconcilePendingSends(
  items: readonly PendingQueuedSend[],
  events: readonly AgentEvent[],
): PendingQueuedSend[] {
  if (!items.length || !events.length) return [...items];
  return items.filter((item) => !isPendingSendConfirmed(item, events));
}

const PENDING_ROW = "pending-send:";
const NOTES: Record<PendingSendProblem, string> = {
  expired: "This message waited for more than a day, so it was not sent again. Check the chat, and send it again if you still need it.",
  attachments: "This message was not sent again: its attachments were too large to keep on this device. If the agent did not get it, attach them and send it again.",
  unconfirmed: "It is not known whether the agent got this message, so it was not sent again. Check the chat, and send it again if it is missing.",
};

/** The saved message a transcript row shows, when it says that it was not sent. */
export function unsentIdOfRow(key: string, pending: readonly PendingQueuedSend[]): string | null {
  if (!key.startsWith(PENDING_ROW)) return null;
  return pending.find((item) => key === `${PENDING_ROW}${item.id}:0` && item.problem)?.id ?? null;
}

/**
 * Render locally-persisted pending sends while disconnected (when the host's
 * live queue is unavailable) so the user can see messages saved to resend once
 * reconnected. While connected, the host's authoritative `serverQueue` is shown,
 * and with it only what will not be sent by itself: nothing else would say that.
 */
export function pendingSendRows(
  pending: readonly PendingQueuedSend[],
  serverQueue: readonly QueuedMessage[],
  connected: boolean,
): ConversationItem[] {
  if (!pending.length) return [];
  const serverTexts = new Set(serverQueue.map((item) => item.text.trim()));
  const visible = pending.filter((item) => (!connected || item.problem) && !serverTexts.has(item.text.trim()));
  return visible.map<ConversationItem>((item) => {
    const key = `${PENDING_ROW}${item.id}:0`;
    const { problem } = item;
    return {
      key,
      kind: "turn",
      row: {
        key,
        kind: "prompt",
        text: item.text || "Attachment",
        startsTurn: true,
        ...(problem ? { note: NOTES[problem] } : {
          delivery: "queued" as const,
          note: item.unsaved
            ? "This device could not save the message. Keep the app open: it will resend automatically when reconnected."
            : "Saved on this device. Will resend automatically when reconnected.",
        }),
      },
    };
  });
}

export interface UsePendingSendsOptions {
  stateKey: string;
  /** Connected, and the events below are read to their end: a message the agent has is seen before it is sent again. */
  connected: boolean;
  epoch: number;
  events: readonly AgentEvent[];
  serverQueue: readonly QueuedMessage[];
  resend: (item: PendingQueuedSend) => Promise<SendOutcome>;
  /** Asks the whole transcript for a message the events above may not reach back to (`inTranscript`). */
  delivered?: (item: PendingQueuedSend) => Promise<boolean | "unknown" | "refused">;
}

/**
 * Durable AsyncStorage-backed outbox for queued mobile sends.
 *
 * When the Mac returns `{ sent: true, queued: true }`, its in-memory queue is
 * scoped to the active WebSocket connection and discarded if the socket drops.
 * Keeping the entry here ensures it is automatically and idempotently re-sent
 * (with the same `clientMessageId`) once the phone reconnects, and dropped as
 * soon as the transcript confirms delivery.
 */
export function usePendingSends({
  stateKey,
  connected,
  epoch,
  events,
  serverQueue,
  resend,
  delivered,
}: UsePendingSendsOptions) {
  const [items, setItems] = useState<PendingQueuedSend[]>([]);
  const itemsRef = useRef<PendingQueuedSend[]>([]);
  itemsRef.current = items;
  /** One screen's sending: `needed` until every saved message was handed over on the present connection. */
  const laneRef = useRef({ open: true, running: false, needed: false });
  const [flushTick, setFlushTick] = useState(0);
  const lastEpochRef = useRef(epoch);
  // Read as they are now, while messages are being sent: news from the agent must not stop the sending.
  const latest = useRef({ connected, events, serverQueue, resend, delivered });
  latest.current = { connected, events, serverQueue, resend, delivered };

  useEffect(() => {
    const lane = { open: true, running: false, needed: false };
    laneRef.current = lane;
    let loaded = false;
    void loadPendingSends(stateKey).then((stored) => {
      if (!lane.open) {
        if (stored.length) sendWithoutScreen(stateKey);
        return;
      }
      loaded = true;
      setItems(stored);
      itemsRef.current = stored;
      if (stored.length > 0) {
        lane.needed = true;
        setFlushTick((n) => n + 1);
      }
    });
    return () => {
      lane.open = false;
      // After every part of the screen is gone: until then the conversation counts as shown.
      if (loaded && lane.needed && !lane.running) queueMicrotask(() => sendWithoutScreen(stateKey));
    };
  }, [stateKey]);

  // Reconcile against confirmed transcript events.
  useEffect(() => {
    if (!itemsRef.current.length || !events.length) return;
    const remaining = reconcilePendingSends(itemsRef.current, events);
    if (remaining.length !== itemsRef.current.length) {
      itemsRef.current = remaining;
      setItems(remaining);
      void savePendingSends(stateKey, remaining);
    }
  }, [events, stateKey]);

  const recordQueued = useCallback(
    async (entry: PendingQueuedSend) => {
      const next = [...itemsRef.current.filter((existing) => existing.id !== entry.id), entry];
      itemsRef.current = next;
      setItems(next);
      if (await savePendingSends(stateKey, next)) return;
      itemsRef.current = itemsRef.current.map((item) => item.id === entry.id ? { ...item, unsaved: true } : item);
      setItems(itemsRef.current);
    },
    [stateKey],
  );

  const clearPending = useCallback(
    async (id: string) => {
      const next = itemsRef.current.filter((existing) => existing.id !== id);
      if (next.length !== itemsRef.current.length) {
        itemsRef.current = next;
        setItems(next);
      }
      await dropPendingSend(stateKey, id);
    },
    [stateKey],
  );

  /** Hands over every saved message, in order, however much the agent writes meanwhile. */
  const flush = useCallback(async (lane: typeof laneRef.current) => {
    lane.running = true;
    try {
      while (lane.needed && lane.open && latest.current.connected) {
        lane.needed = false;
        // Saved on a screen that stayed open for more than a day: it says so from now on.
        if (itemsRef.current.some((item) => problemOf(item) !== item.problem)) {
          itemsRef.current = itemsRef.current.map((item) => ({ ...item, problem: problemOf(item) }));
          setItems(itemsRef.current);
        }
        for (const { id } of [...itemsRef.current]) {
          if (!lane.open || !latest.current.connected) {
            lane.needed = true;
            return;
          }
          // Another connection meanwhile: the computer drops what it queued over the old one, so it starts over.
          if (lane.needed) break;
          const item = itemsRef.current.find((candidate) => candidate.id === id);
          // The computer's copy of a phone message waits under the connection that is gone: it is named again, not skipped.
          const heldThere = item && latest.current.serverQueue.some((entry) => !entry.fromPhone && entry.text.trim() === item.text.trim());
          if (!item || heldThere || item.problem || isPendingSendConfirmed(item, latest.current.events)) continue;
          // The events at hand are the newest: a message delivered before them would be taken for one that never arrived.
          // One that ends before the message was sent was reset since, and is not enough either.
          const first = latest.current.events[0];
          const last = latest.current.events[latest.current.events.length - 1];
          const complete = first && last && item.afterSeq !== undefined && first.seq <= item.afterSeq && last.seq >= item.afterSeq;
          if (latest.current.delivered && !complete) {
            const found = await latest.current.delivered(item).catch(() => "refused" as const);
            if (!lane.open || !latest.current.connected) {
              lane.needed = true;
              return;
            }
            if (lane.needed) break;
            if (found === "refused") {
              lane.needed = true;
              return;
            }
            if (found === "unknown") {
              itemsRef.current = itemsRef.current.map((candidate) => candidate.id === id ? { ...candidate, problem: "unconfirmed" } : candidate);
              setItems(itemsRef.current);
              await markUnconfirmed(stateKey, id);
              continue;
            }
            if (found) {
              await clearPending(id);
              continue;
            }
          }
          const result = await latest.current.resend(item).catch(() => null);
          if (!result?.sent) {
            if (lane.needed) break;
            lane.needed = true;
            return;
          }
          if (!result.queued) await clearPending(id);
        }
      }
    } finally {
      lane.running = false;
      if (!lane.open && lane.needed) sendWithoutScreen(stateKey);
    }
  }, [clearPending, stateKey]);

  // Track disconnect transitions and epoch bumps; flush unconfirmed entries upon reconnect.
  useEffect(() => {
    const lane = laneRef.current;
    if (!connected) {
      if (itemsRef.current.length > 0) lane.needed = true;
      return;
    }
    const epochChanged = lastEpochRef.current !== epoch;
    lastEpochRef.current = epoch;
    if (epochChanged && itemsRef.current.length > 0) lane.needed = true;
    if (lane.needed && !lane.running) void flush(lane);
  }, [connected, epoch, events, serverQueue, flush, flushTick]);

  return {
    pendingSends: items,
    recordQueued,
    clearPending,
  };
}
