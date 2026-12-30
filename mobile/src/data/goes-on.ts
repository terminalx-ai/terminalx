import { GOES_ON_GRACE_MS, goesOnByItself, tabNeedsPerson, tabTurnFailed } from "@terminalx/portable/goesOn";
import type { SessionStatusInput } from "@terminalx/portable/sessionStatus";
import type { SessionSummary } from "./host-api";

/**
 * The facts the shared rules read for a session, as the computer decided them.
 * An older one sends none: the tabs' own lifecycle stands in, which the rules
 * read the same way (a waiting tab with no activity needs the person).
 *
 * That a chat goes on by itself holds only until its time has run out. The
 * computer says so itself while it is connected. When it is gone its last word
 * would stand for good, so past that time the chat waits for the person, or is
 * failed when its last turn was.
 */
export function rowFacts(session: Pick<SessionSummary, "rowStatus" | "tabs">, now = Date.now()): SessionStatusInput {
  const facts: SessionStatusInput = session.rowStatus ?? session;
  const own = facts.tabs?.length === session.tabs.length;
  const tabs = facts.tabs?.map((fact, index) => {
    const goesOn = own ? goesOnByItself(session.tabs[index], now) : session.tabs.some((tab) => goesOnByItself(tab, now));
    const waits = own ? session.tabs[index].status === "waiting" : true;
    const failed = own && tabTurnFailed(session.tabs[index], now);
    const ranOut = fact.status === "in_progress" && fact.activity === "going_on" && waits && !goesOn;
    if (failed && (ranOut || (!fact.activity && (fact.status === "waiting" || fact.status === "completed")))) return { ...fact, status: "completed" as const, activity: "turn_failed" as const };
    if (ranOut) return { ...fact, status: "waiting" as const, activity: null };
    if (own && goesOn && fact.status === "waiting" && !fact.activity) return { ...fact, status: "in_progress" as const, activity: "going_on" as const };
    return fact;
  });
  return tabs ? { ...facts, tabs } : facts;
}

/** What a tab asks of the reader: an answer, patience, or nothing. */
export function tabAsks(tab: SessionSummary["tabs"][number], now = Date.now()): "needs" | "working" | "done" {
  if (tabNeedsPerson(tab, now)) return "needs";
  return tab.status === "in_progress" || goesOnByItself(tab, now) ? "working" : "done";
}

/** When the next of these chats has run out of its time to go on by itself, in ms; null when none goes on. */
export function nextRunOut(sessions: readonly Pick<SessionSummary, "tabs">[], now = Date.now()): number | null {
  let next: number | null = null;
  for (const session of sessions) for (const tab of session.tabs) {
    if (!goesOnByItself(tab, now)) continue;
    const at = tab.goesOnAt! + GOES_ON_GRACE_MS;
    if (next === null || at < next) next = at;
  }
  return next;
}
