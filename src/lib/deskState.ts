import { useSyncExternalStore } from "react";
import type { FrontDesk } from "@/lib/desk";

/**
 * What waits for this person, kept once for the window by `DeskKeeper` and read by every place that shows or counts it:
 * Home, the line in the sidebar and the island. One reading, so that they never say two numbers.
 */

const UNREAD: FrontDesk = { things: [], ready: [], working: 0, words: { title: null, note: null, ready: null }, loading: true, unread: [], off: [], blank: false };
let desk = UNREAD;
const listeners = new Set<() => void>();

export const getDesk = (): FrontDesk => desk;
export const subscribeDesk = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** Null: nobody keeps it any more. */
export function publishDesk(next: FrontDesk | null) {
  if (desk === (next ?? UNREAD)) return;
  desk = next ?? UNREAD;
  for (const listener of [...listeners]) listener();
}

export function useDesk(): FrontDesk {
  return useSyncExternalStore(subscribeDesk, getDesk, getDesk);
}
