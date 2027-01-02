import { useEffect, useMemo, useState } from "react";
import { goesOnByItself } from "@terminalx/portable/goesOn";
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

/** Whether this chat goes on by itself soon, as the computer last said; drawn again once that time has run out. */
export function useTabGoesOn(sessions: readonly SessionSummary[], sessionId: string, tabId: string): boolean {
  const own = useMemo(() => sessions.filter((session) => session.id === sessionId), [sessions, sessionId]);
  useGoesOnRunOut(own);
  const tab = own[0]?.tabs.find((candidate) => candidate.id === tabId);
  return !!tab && goesOnByItself(tab);
}
