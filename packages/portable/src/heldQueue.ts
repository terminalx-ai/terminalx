import type { AgentEvent, HeldDeliveryState, HeldFollowUp, HeldQueue } from "./events";

export type { HeldDeliveryState, HeldFollowUp, HeldQueue };

export const EMPTY_HELD_QUEUE: HeldQueue = {
  items: [],
  paused: false,
  sending: null,
  next: null,
  error: null,
};

export const UNCERTAIN_DELIVERY_MESSAGE =
  "Delivery was interrupted before confirmation. Check whether the agent already received this message before resuming; delete it if it did.";

function matchesUserMessage(
  item: HeldFollowUp,
  event: AgentEvent,
  payload: Extract<AgentEvent["payload"], { type: "user_message" }>,
): boolean {
  if (item.clientCommandId && event.promptRequestId && item.clientCommandId === event.promptRequestId) {
    return true;
  }
  return (
    item.text === payload.text &&
    item.images.length === (payload.images?.length ?? 0) &&
    (item.files?.length ?? 0) === (payload.files?.length ?? 0)
  );
}

/**
 * Runtime snapshots are authoritative; a claimed or uncertain delivery's
 * logged `user_message` removes it even if the runtime exited before writing
 * its final queue snapshot, preventing double-sends across crashes.
 */
export function heldQueueFrom(
  events: readonly AgentEvent[],
  snapshot?: { seq: number; held: HeldQueue } | null,
): HeldQueue {
  let queue = snapshot?.held ?? EMPTY_HELD_QUEUE;
  for (const event of events) {
    const { payload, subagent, seq } = event;
    if (subagent || (snapshot && seq <= snapshot.seq)) continue;
    if (payload.type === "held_queue") {
      queue = payload.queue;
    } else if (payload.type === "user_message") {
      const targetId = queue.sending ?? queue.uncertain ?? null;
      if (
        targetId &&
        queue.items.some((item) => item.id === targetId && matchesUserMessage(item, event, payload))
      ) {
        const clearedUncertain = queue.uncertain === targetId;
        queue = {
          ...queue,
          items: queue.items.filter((item) => item.id !== targetId),
          sending: queue.sending === targetId ? null : queue.sending,
          next: queue.next === targetId ? null : queue.next,
          ...(clearedUncertain
            ? {
                uncertain: null,
                error: queue.error === UNCERTAIN_DELIVERY_MESSAGE ? null : queue.error,
              }
            : {}),
        };
      }
    }
  }
  return queue;
}

/**
 * Enqueue a follow-up idempotently. Duplicate retries carrying the same
 * `clientCommandId` (or `id`) are ignored so network/UI retries never
 * double-queue or double-send a prompt.
 */
export function enqueueHeldIdempotent(
  queue: HeldQueue,
  item: HeldFollowUp,
): { queue: HeldQueue; deduplicated: boolean } {
  const duplicate = queue.items.some(
    (existing) =>
      existing.id === item.id ||
      (!!item.clientCommandId && existing.clientCommandId === item.clientCommandId),
  );
  if (duplicate) {
    return { queue, deduplicated: true };
  }
  const normalized: HeldFollowUp = {
    ...item,
    deliveryState: item.deliveryState ?? "queued",
  };
  return {
    queue: { ...queue, items: [...queue.items, normalized] },
    deduplicated: false,
  };
}

/**
 * Mark an in-flight delivery as `uncertain` after a crash or disconnect.
 * Pauses the queue with an idempotent `resumeToken` so the item is never
 * automatically replayed until explicitly resolved by the user.
 */
export function markHeldDeliveryUncertain(
  queue: HeldQueue,
  itemId: string,
  resumeToken: string,
  reason = UNCERTAIN_DELIVERY_MESSAGE,
): HeldQueue {
  return {
    ...queue,
    items: queue.items.map((item) =>
      item.id === itemId ? { ...item, deliveryState: "uncertain" as const } : item,
    ),
    paused: true,
    sending: null,
    next: null,
    uncertain: itemId,
    resumeToken,
    error: reason,
  };
}

/**
 * Reconcile a restored queue after a process crash or ungraceful restart.
 * If an item was claimed (`sending !== null`) without a confirming
 * `user_message`, transition it to `uncertain` with a fresh `resumeToken`
 * instead of silently re-sending it.
 */
export function reconcileHeldAfterCrash(queue: HeldQueue, resumeToken: string): HeldQueue {
  if (queue.sending) {
    return markHeldDeliveryUncertain(queue, queue.sending, resumeToken);
  }
  if (queue.next) {
    return {
      ...queue,
      paused: true,
      next: null,
      resumeToken,
      error: UNCERTAIN_DELIVERY_MESSAGE,
    };
  }
  return queue;
}

export type HeldResumeResult =
  | { ok: true; queue: HeldQueue }
  | { ok: false; reason: "token_mismatch" | "uncertain_delivery" };

/**
 * Resume a paused queue only when the caller presents the current idempotent
 * `resumeToken` and no `uncertain` delivery remains unresolved.
 */
export function resumeHeldWithToken(queue: HeldQueue, token: string): HeldResumeResult {
  if (queue.uncertain) {
    return { ok: false, reason: "uncertain_delivery" };
  }
  if (queue.resumeToken && queue.resumeToken !== token) {
    return { ok: false, reason: "token_mismatch" };
  }
  return {
    ok: true,
    queue: {
      ...queue,
      paused: false,
      error: null,
      resumeToken: null,
    },
  };
}

/**
 * Explicitly resolve an `uncertain` delivery:
 * - `"discard"`: the user verified the agent already received it -> remove it.
 * - `"retry"`: the user verified the agent did NOT receive it -> reset to `"queued"`.
 */
export function resolveUncertainHeld(
  queue: HeldQueue,
  itemId: string,
  action: "discard" | "retry",
  nextResumeToken?: string | null,
): HeldQueue {
  if (queue.uncertain !== itemId) return queue;
  if (action === "discard") {
    return {
      ...queue,
      items: queue.items.filter((item) => item.id !== itemId),
      uncertain: null,
      error: null,
      ...(nextResumeToken !== undefined ? { resumeToken: nextResumeToken } : {}),
    };
  }
  return {
    ...queue,
    items: queue.items.map((item) =>
      item.id === itemId ? { ...item, deliveryState: "queued" as const } : item,
    ),
    uncertain: null,
    error: null,
    ...(nextResumeToken !== undefined ? { resumeToken: nextResumeToken } : {}),
  };
}

/** A time of day as this computer's place writes it: "02:10" or "2:10 AM". */
export const clockTime = (at: number, locale?: string): string => new Date(at).toLocaleTimeString(locale, { timeStyle: "short" });

/** A time the plan's limit ends, as this computer writes it, "02:10" or "2:10 AM"; with its day when it is a day or more off, which the time alone would not say. */
export function limitTime(until: number, now = Date.now(), locale?: string): string {
  const day = until - now >= 24 * 60 * 60 * 1000;
  return `${day ? `${new Date(until).toLocaleDateString(locale, { weekday: "short" })} ` : ""}${clockTime(until, locale)}`;
}

/** What a queue at the plan's limit says; null while it does not wait for one. `timeSaid`: the reset stands right above it, so it is not said again. */
export function limitWaitText(queue: Pick<HeldQueue, "waitsForLimit">, now = Date.now(), locale?: string, timeSaid = false): string | null {
  const wait = queue.waitsForLimit;
  if (!wait) return null;
  if (wait.until === undefined) return `Paused by the usage limit.${timeSaid ? "" : " When it resets is not known."}`;
  if (timeSaid) return "Goes out after the limit resets";
  return `Goes out at ${limitTime(wait.until, now, locale)}, when the limit resets`;
}
