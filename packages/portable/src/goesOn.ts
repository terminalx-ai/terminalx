import type { StatusTab } from "./sessionStatus";

/**
 * A chat whose turn was cut off waits, as one that asks something does. But it
 * goes on by itself at `goesOnAt`, and until then it needs nobody.
 */
export interface WaitingTab {
  status: StatusTab["status"];
  /** When the chat goes on by itself, in ms. The runtime sets it with the timer, and takes it away with it. */
  goesOnAt?: number | null;
}

/**
 * How long after its time a chat may take to go on. Then the mark has run out:
 * the runtime may have ended, and nobody else would say that the chat waits.
 */
export const GOES_ON_GRACE_MS = 30_000;

/** Whether the chat is about to go on by itself. */
export function goesOnByItself(tab: WaitingTab, now = Date.now()): boolean {
  return tab.status === "waiting" && typeof tab.goesOnAt === "number" && now < tab.goesOnAt + GOES_ON_GRACE_MS;
}

/**
 * Whether the chat waits for a person. For what calls or counts somebody. What
 * asks whether a turn is live (stopping, closing, clean-up) asks for `waiting`.
 */
export function tabNeedsPerson(tab: WaitingTab, now = Date.now()): boolean {
  return tab.status === "waiting" && !goesOnByItself(tab, now);
}
