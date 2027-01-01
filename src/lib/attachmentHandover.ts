import type { Attachment } from "@/components/chat/useImageAttachments";

/**
 * Files queued in a tab's composer live in its view. They go with the text when the tab becomes another one: at a
 * switch of agent, and when a session that was starting is ready.
 */
interface Holder {
  /** Puts files into this composer. */
  take: (items: Attachment[]) => void;
  /** Sends its files, and those still being read, to another tab. */
  moveTo: (tabId: string) => void;
  /** Empties it, and gives what it had. */
  takeAll: () => Attachment[];
}

/** Files handed to a tab whose view is not there yet to take them, and the views that are. */
const carried = new Map<string, Attachment[]>();
const holders = new Map<string, Holder>();

/** Puts files queued in one tab's composer into `tabId`'s, as a switch of agent does with what was typed. */
export function carryAttachments(tabId: string, items: Attachment[]) {
  const holder = holders.get(tabId);
  if (holder) holder.take(items);
  else carried.set(tabId, [...(carried.get(tabId) ?? []), ...items]);
}

/** A tab's composer is there: it gets what was carried to it. Returns what to call when it goes. */
export function holdAttachments(tabId: string, holder: Holder): () => void {
  holders.set(tabId, holder);
  const waiting = carried.get(tabId);
  if (waiting) {
    carried.delete(tabId);
    holder.take(waiting);
  }
  return () => {
    if (holders.get(tabId) === holder) holders.delete(tabId);
  };
}

export function moveAttachments(from: string, to: string) {
  const waiting = carried.get(from);
  if (waiting) {
    carried.delete(from);
    carryAttachments(to, waiting);
  }
  holders.get(from)?.moveTo(to);
}

export function takeAttachments(tabId: string): Attachment[] {
  const waiting = carried.get(tabId);
  if (waiting) carried.delete(tabId);
  const held = holders.get(tabId)?.takeAll() ?? [];
  return waiting ? [...waiting, ...held] : held;
}

/** Evict any queued attachments left waiting for a tab that closed before mounting. */
export function discardAttachments(tabId: string) {
  const waiting = carried.get(tabId);
  if (!waiting) return;
  carried.delete(tabId);
  for (const item of waiting) {
    if (item.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(item.previewUrl);
  }
}
