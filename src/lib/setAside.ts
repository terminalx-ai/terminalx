import type { PipelineSummary } from "@terminalx/portable/pipelineSummary";
import { sessionStatus, type SessionStatusInput } from "@terminalx/portable/sessionStatus";
import type { SessionEntry } from "@/types/session";

/**
 * Chats put aside until a time, or until they want the person (W10). The mark
 * is kept with the chat in the runtime. Only the sidebar's list leaves such a
 * chat out: notices, the "Needs you" number and Overview do not ask here.
 */
export interface SetAsideMark {
  /** When it comes back by itself (RFC 3339); null: only once it wants the person or has finished. */
  until: string | null;
  /** When it was put aside. What was said before that brings nothing back. */
  at: string;
}

type AsideSession = Pick<SessionEntry, "archived" | "setAside"> & {
  tabs: readonly (Pick<SessionEntry["tabs"][number], "status" | "modified"> & { lastMessageAt?: string | null })[];
};

const WANTS = new Set(["approval", "attention", "failing"]);

/**
 * Whether a chat wants something from the person: the states a sidebar row has
 * a word for. Its pull request is looked at by itself too, since a row says
 * "Working" for a chat at work whose checks fail or whose branch conflicts.
 * Without `facts` only what its tabs say is known.
 */
export function wantsPerson(session: Pick<AsideSession, "tabs">, facts: SessionStatusInput | null | undefined, pipeline?: Pick<PipelineSummary, "group"> | null): boolean {
  return session.tabs.some((tab) => tab.status === "waiting")
    || pipeline?.group === "needs"
    || (!!facts && (WANTS.has(sessionStatus(facts).icon) || WANTS.has(sessionStatus({ ...facts, tabs: [] }).icon)));
}

/**
 * Whether the list leaves the chat out now. A mark that cannot be read, a time
 * that has come, a wish of the chat, and an answer or an end since it was put
 * aside each bring it back. The runtime takes the mark off as well (it sees a question
 * that comes and goes with no window open); this is the second net.
 */
export function isSetAside(session: AsideSession, now: number, facts?: SessionStatusInput | null, pipeline?: Pick<PipelineSummary, "group"> | null): boolean {
  const mark = session.setAside;
  if (!mark || session.archived) return false;
  const at = Date.parse(mark.at);
  if (Number.isNaN(at)) return false;
  if (mark.until !== null) {
    const until = Date.parse(mark.until);
    if (Number.isNaN(until) || until <= now) return false;
  }
  if (wantsPerson(session, facts, pipeline)) return false;
  const since = (time: string | null | undefined) => !!time && Date.parse(time) > at;
  return !session.tabs.some((tab) => (tab.status !== "in_progress" && since(tab.lastMessageAt)) || (tab.status === "completed" && since(tab.modified)));
}

/** Nine in the morning of the next day, in this computer's time. */
export function tomorrowMorning(now: number): Date {
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 9);
}

/** "Thu 9:00 AM", in the way this computer writes times. */
export function asideTime(until: Date): string {
  return until.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
}
