import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentEvent } from "@terminalx/portable/events";
import type { AttachmentInput, QueuedMessage, UploadedAttachmentRef } from "@mobile/data/host-api";
import type { ConversationItem } from "@mobile/ui/conversation-items";

const STORAGE_PREFIX = "terminalx.pendingQueuedSends.v1.";
/** Maximum total base64 bytes kept in AsyncStorage per persisted outbox entry. */
const MAX_PERSISTED_ATTACHMENT_BYTES = 512 * 1024;
/** Ignore stale outbox entries older than 24 hours so abandoned sessions don't unexpectedly fire days later. */
const MAX_ENTRY_AGE_MS = 24 * 60 * 60 * 1000;

export interface PendingQueuedSend {
  /** Same `clientMessageId` sent to the Mac for idempotent resend across reconnects. */
  id: string;
  text: string;
  inputs: AttachmentInput[];
  /** Finalized resumable upload references (`resumableUploads: 1`) preserved across reconnect resends. */
  uploadedRefs?: UploadedAttachmentRef[];
  createdAt: number;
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
      if (now - createdAt > MAX_ENTRY_AGE_MS) continue;
      const inputs = Array.isArray(obj.inputs) ? (obj.inputs as AttachmentInput[]) : [];
      const uploadedRefs = Array.isArray(obj.uploadedRefs)
        ? (obj.uploadedRefs as UploadedAttachmentRef[]).filter(
            (ref) => ref && typeof ref === "object" && typeof ref.uploadId === "string" && ref.uploadId.length > 0,
          )
        : undefined;
      out.push({
        id: obj.id,
        text: obj.text,
        inputs,
        ...(uploadedRefs?.length ? { uploadedRefs } : {}),
        createdAt,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export async function loadPendingSends(stateKey: string, now = Date.now()): Promise<PendingQueuedSend[]> {
  const raw = await AsyncStorage.getItem(storageKey(stateKey)).catch(() => null);
  return parseStored(raw, now);
}

export async function savePendingSends(stateKey: string, items: readonly PendingQueuedSend[]): Promise<void> {
  const key = storageKey(stateKey);
  if (!items.length) {
    await AsyncStorage.removeItem(key).catch(() => undefined);
    return;
  }
  const compact = items.map((item) => ({
    ...item,
    inputs: trimInputsForStorage(item.inputs),
  }));
  await AsyncStorage.setItem(key, JSON.stringify(compact)).catch(() => undefined);
}

/**
 * Returns true once the Mac's transcript contains this send (either by matching
 * `promptRequestId` or by matching user message text recorded around/after send time).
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
      if (trimmed && payload.text.trim() === trimmed && (!Number.isFinite(eventMs) || eventMs >= item.createdAt - 10_000)) {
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

/**
 * Render locally-persisted pending sends while disconnected (when the host's
 * live queue is unavailable) so the user can see messages saved to resend once
 * reconnected. While connected, the host's authoritative `serverQueue` is shown.
 */
export function pendingSendRows(
  pending: readonly PendingQueuedSend[],
  serverQueue: readonly QueuedMessage[],
  connected: boolean,
): ConversationItem[] {
  if (!pending.length || connected) return [];
  const serverTexts = new Set(serverQueue.map((item) => item.text.trim()));
  const visible = pending.filter((item) => !serverTexts.has(item.text.trim()));
  return visible.map<ConversationItem>((item) => {
    const key = `pending-send:${item.id}:0`;
    return {
      key,
      kind: "turn",
      row: {
        key,
        kind: "prompt",
        text: item.text || "Attachment",
        startsTurn: true,
        delivery: "queued",
        note: "Saved on this device. Will resend automatically when reconnected.",
      },
    };
  });
}

export interface UsePendingSendsOptions {
  stateKey: string;
  connected: boolean;
  epoch: number;
  events: readonly AgentEvent[];
  serverQueue: readonly QueuedMessage[];
  resend: (item: PendingQueuedSend) => Promise<{ sent: true; queued?: boolean } | { sent: false; message: string }>;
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
}: UsePendingSendsOptions) {
  const [items, setItems] = useState<PendingQueuedSend[]>([]);
  const itemsRef = useRef<PendingQueuedSend[]>([]);
  itemsRef.current = items;
  const flushingRef = useRef(false);
  const needsReconnectFlushRef = useRef(false);
  const [flushTick, setFlushTick] = useState(0);
  const lastEpochRef = useRef(epoch);
  const resendRef = useRef(resend);
  resendRef.current = resend;

  useEffect(() => {
    let active = true;
    needsReconnectFlushRef.current = false;
    void loadPendingSends(stateKey).then((stored) => {
      if (!active) return;
      setItems(stored);
      itemsRef.current = stored;
      if (stored.length > 0) {
        needsReconnectFlushRef.current = true;
        setFlushTick((n) => n + 1);
      }
    });
    return () => { active = false; };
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
      await savePendingSends(stateKey, next);
    },
    [stateKey],
  );

  const clearPending = useCallback(
    async (id: string) => {
      const next = itemsRef.current.filter((existing) => existing.id !== id);
      if (next.length === itemsRef.current.length) return;
      itemsRef.current = next;
      setItems(next);
      await savePendingSends(stateKey, next);
    },
    [stateKey],
  );

  // Track disconnect transitions and epoch bumps; flush unconfirmed entries upon reconnect.
  useEffect(() => {
    if (!connected) {
      if (itemsRef.current.length > 0) needsReconnectFlushRef.current = true;
      return;
    }
    const epochChanged = lastEpochRef.current !== epoch;
    lastEpochRef.current = epoch;
    if (epochChanged && itemsRef.current.length > 0) {
      needsReconnectFlushRef.current = true;
    }
    if (!needsReconnectFlushRef.current || flushingRef.current) return;

    const serverTexts = new Set(serverQueue.map((entry) => entry.text.trim()));
    const candidates = itemsRef.current.filter(
      (item) => !isPendingSendConfirmed(item, events) && !serverTexts.has(item.text.trim()),
    );
    needsReconnectFlushRef.current = false;
    if (!candidates.length) return;

    flushingRef.current = true;
    let cancelled = false;
    void (async () => {
      try {
        for (const item of candidates) {
          if (cancelled) break;
          const result = await resendRef.current(item).catch(() => null);
          if (!result || !result.sent) {
            needsReconnectFlushRef.current = true;
            break;
          }
          if (!result.queued) {
            await clearPending(item.id);
          }
        }
      } finally {
        flushingRef.current = false;
      }
    })();

    return () => { cancelled = true; };
  }, [connected, epoch, events, serverQueue, clearPending, flushTick]);

  return {
    pendingSends: items,
    recordQueued,
    clearPending,
  };
}
