import { useEffect, useState } from "react";
import { nextRunOut } from "./goes-on";
import type { SessionSummary } from "./host-api";

/** The longest a timer waits: a longer time would end at once. */
const MAX_WAIT_MS = 2 ** 31 - 1;

/**
 * Draws the caller again when a chat's time to go on by itself has run out. A
 * list is drawn when the computer sends something, and one that is gone sends
 * nothing. Changes with each such moment, for a memo to depend on.
 */
export function useGoesOnRunOut(sessions: readonly SessionSummary[]): number {
  const [passed, setPassed] = useState(0);
  useEffect(() => {
    const now = Date.now();
    const at = nextRunOut(sessions, now);
    if (at === null) return;
    const timer = setTimeout(() => setPassed((count) => count + 1), Math.min(at - now, MAX_WAIT_MS));
    return () => clearTimeout(timer);
  }, [sessions, passed]);
  return passed;
}
