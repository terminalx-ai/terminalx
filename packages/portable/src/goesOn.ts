import type { StatusTab } from "./sessionStatus";

/**
 * A chat whose turn was cut off waits, as one that asks something does. But it
 * goes on by itself at `goesOnAt`, and until then it needs nobody.
 */
export interface WaitingTab {
  status: StatusTab["status"];
  /** When the chat goes on by itself, in ms. The runtime sets it with the timer, and takes it away with it. */
  goesOnAt?: number | null;
  /** Its last turn ended in an error and nobody has looked since. Beside `waiting` where the failure left its warning, with Retry, in the chat. */
  turnFailed?: boolean;
}

/**
 * How long after its time a chat may take to go on. Then the mark has run out:
 * the runtime may have ended, and nobody else would say that the chat waits.
 */
export const GOES_ON_GRACE_MS = 30_000;

/**
 * How long after a chat was cut off it may take until it is known when it goes
 * on: its state is told first, and the timer set after it.
 */
export const GOES_ON_KNOWN_MS = 3_000;

/** Whether a time to go on by itself still holds. */
export function goesOnSoon(goesOnAt: number | null | undefined, now = Date.now()): boolean {
  return typeof goesOnAt === "number" && now < goesOnAt + GOES_ON_GRACE_MS;
}

/** Whether the chat is about to go on by itself. */
export function goesOnByItself(tab: WaitingTab, now = Date.now()): boolean {
  return tab.status === "waiting" && goesOnSoon(tab.goesOnAt, now);
}

/** Whether to say that the chat's last turn failed: until somebody looks at it, or it goes on. */
export function tabTurnFailed(tab: WaitingTab, now = Date.now()): boolean {
  return tab.turnFailed === true && (tab.status === "completed" || (tab.status === "waiting" && !goesOnByItself(tab, now)));
}

/** Whether the chat's last turn ended, well or not, and nobody has looked at it yet. */
export function tabEndUnread(tab: WaitingTab, now = Date.now()): boolean {
  return tab.status === "completed" || tabTurnFailed(tab, now);
}

/**
 * Whether the chat waits for a person. For what calls or counts somebody: a
 * failed turn is news, and asks nothing. What asks whether a turn is live
 * (stopping, closing, clean-up) asks for `waiting`.
 */
export function tabNeedsPerson(tab: WaitingTab, now = Date.now()): boolean {
  return tab.status === "waiting" && !goesOnByItself(tab, now) && !tabTurnFailed(tab, now);
}
