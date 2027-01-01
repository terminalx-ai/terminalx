import { useSyncExternalStore } from "react";
import type { DeskThing, FrontDesk } from "@/lib/desk";

/**
 * What waits for this person, kept once for the window by `DeskKeeper` and read by every place that shows or counts it:
 * Home, the line in the sidebar and the island. One reading, so that they never say two numbers.
 */

const UNREAD: FrontDesk = { things: [], ready: [], working: 0, words: { title: null, note: null, ready: null }, loading: true, unread: [], off: [], blank: false };
let desk = UNREAD;
let thingsRef: readonly DeskThing[] = UNREAD.things;
const listeners = new Set<() => void>();
const thingsListeners = new Set<() => void>();
const retryListeners = new Set<() => void>();

export const getDesk = (): FrontDesk => desk;
export const getDeskThings = (): readonly DeskThing[] => thingsRef;
export const subscribeDesk = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const subscribeDeskThings = (listener: () => void) => { thingsListeners.add(listener); return () => { thingsListeners.delete(listener); }; };
export const subscribeDeskRetry = (listener: () => void) => { retryListeners.add(listener); return () => { retryListeners.delete(listener); }; };

/** Tells `DeskKeeper` that the user asked to look again, clearing any timed-out slow sources. */
export function retryDesk() {
  for (const listener of [...retryListeners]) listener();
}

function sameThings(a: readonly DeskThing[], b: readonly DeskThing[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.source !== y.source || x.kind !== y.kind || x.holds !== y.holds || x.since !== y.since) return false;
  }
  return true;
}

/** Null: nobody keeps it any more. */
export function publishDesk(next: FrontDesk | null) {
  const value = next ?? UNREAD;
  if (desk === value) return;
  const thingsChanged = !sameThings(thingsRef, value.things);
  desk = value;
  if (thingsChanged) thingsRef = value.things;
  for (const listener of [...listeners]) listener();
  if (thingsChanged) for (const listener of [...thingsListeners]) listener();
}

export function useDesk(): FrontDesk {
  return useSyncExternalStore(subscribeDesk, getDesk, getDesk);
}

/** Subscribes only to the ordered waiting queue, ignoring `ready`, `working`, and timer-only ticks. */
export function useDeskThings(): readonly DeskThing[] {
  return useSyncExternalStore(subscribeDeskThings, getDeskThings, getDeskThings);
}
