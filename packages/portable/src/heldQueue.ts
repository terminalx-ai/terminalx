import type { AgentEvent, HeldQueue } from "./events";

export const EMPTY_HELD_QUEUE: HeldQueue = { items: [], paused: false, sending: null, next: null, error: null };

/** Runtime snapshots are authoritative; a claimed delivery's user message
 * removes it even if the runtime exited before its final queue snapshot. */
export function heldQueueFrom(events: readonly AgentEvent[], snapshot?: { seq: number; held: HeldQueue } | null): HeldQueue {
  let queue = snapshot?.held ?? EMPTY_HELD_QUEUE;
  for (const { payload, subagent, seq } of events) {
    if (subagent || (snapshot && seq <= snapshot.seq)) continue;
    if (payload.type === "held_queue") queue = payload.queue;
    else if (payload.type === "user_message" && queue.items.some(item => item.id === queue.sending && item.text === payload.text && item.images.length === (payload.images?.length ?? 0) && (item.files?.length ?? 0) === (payload.files?.length ?? 0))) {
      queue = { ...queue, items: queue.items.filter(item => item.id !== queue.sending), sending: null, next: null };
    }
  }
  return queue;
}
