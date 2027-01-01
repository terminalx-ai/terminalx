import { goesOnByItself, tabNeedsPerson, tabTurnFailed, type WaitingTab } from "./goesOn";
import type { PipelineGroup } from "./pipelineSummary";
import { sessionStatus, type SessionStatusInput } from "./sessionStatus";

/**
 * Chats put aside until a time, or until they want the person (W10). The mark
 * is kept with the chat in the runtime. A list leaves such a chat out, and the
 * front desk does not offer its finished work: notices, the "Needs you"
 * number and Overview do not ask here.
 */
export interface SetAsideMark {
  /** When it comes back by itself (RFC 3339); null: only once it wants the person or has finished. */
  until: string | null;
  /** When it was put aside. What was said before that brings nothing back. */
  at: string;
}

interface AsideTab extends WaitingTab { modified?: string | null; lastMessageAt?: string | null }
export interface AsideSession { archived?: boolean; setAside?: SetAsideMark | null; tabs: readonly AsideTab[] }
type AsidePipeline = { group: PipelineGroup } | null;

const WANTS = new Set(["approval", "attention", "failing"]);

/**
 * Whether a chat wants something from the person: the states a sidebar row has
 * a word for. Its pull request is looked at by itself too, since a row says
 * "Working" for a chat at work whose checks fail or whose branch conflicts.
 * Without `facts` only what its tabs say is known. One that goes on by itself
 * wants nothing; one whose turn failed does.
 */
export function wantsPerson(session: Pick<AsideSession, "tabs">, facts: SessionStatusInput | null | undefined, pipeline?: AsidePipeline, now = Date.now()): boolean {
  return session.tabs.some((tab) => tabNeedsPerson(tab, now) || tabTurnFailed(tab, now))
    || pipeline?.group === "needs"
    || (!!facts && (WANTS.has(sessionStatus(facts).icon) || WANTS.has(sessionStatus({ ...facts, tabs: [] }).icon)));
}

/**
 * Whether the list leaves the chat out now. A mark that cannot be read, a time
 * that has come, a wish of the chat, and an answer or an end since it was put
 * aside each bring it back. The runtime takes the mark off as well (it sees a question
 * that comes and goes with no window open); this is the second net.
 */
export function isSetAside(session: AsideSession, now: number, facts?: SessionStatusInput | null, pipeline?: AsidePipeline): boolean {
  const mark = session.setAside;
  if (!mark || session.archived) return false;
  const at = Date.parse(mark.at);
  if (Number.isNaN(at)) return false;
  if (mark.until !== null) {
    const until = Date.parse(mark.until);
    if (Number.isNaN(until) || until <= now) return false;
  }
  if (wantsPerson(session, facts, pipeline, now)) return false;
  const since = (time: string | null | undefined) => !!time && Date.parse(time) > at;
  const atWork = (tab: AsideTab) => tab.status === "in_progress" || goesOnByItself(tab, now);
  return !session.tabs.some((tab) => (!atWork(tab) && since(tab.lastMessageAt)) || (tab.status === "completed" && since(tab.modified)));
}

/** A chat that carries a mark, with every chat it started, however far down. */
export interface AsideFamily<S> { lead: S; started: S[] }

/** The chats a mark may leave out: those a marked one started go with it, and archived ones are out already. */
export function asideFamilies<S extends AsideSession & { id: string }>(sessions: readonly S[], parentOf: (session: S) => string | null | undefined): AsideFamily<S>[] {
  const marked = sessions.filter((session) => session.setAside && !session.archived);
  if (!marked.length) return [];
  const children = new Map<string, S[]>();
  for (const session of sessions) {
    const parent = parentOf(session);
    if (!parent || session.archived) continue;
    const list = children.get(parent);
    if (list) list.push(session);
    else children.set(parent, [session]);
  }
  return marked.map((lead) => {
    const members = new Set([lead]);
    for (const member of members) for (const child of children.get(member.id) ?? []) members.add(child);
    return { lead, started: [...members].slice(1) };
  });
}

/** What is out now, and which marks are over: a chat comes back as soon as it, or one that it started, wants the person. */
export function readAside<S extends AsideSession & { id: string }>(families: readonly AsideFamily<S>[], now: number, factsOf: (session: S) => SessionStatusInput | null | undefined, pipelineOf: (session: S) => AsidePipeline | undefined): { aside: ReadonlySet<string>; back: string[] } {
  const aside = new Set<string>();
  const back: string[] = [];
  for (const { lead, started } of families) {
    const stays = isSetAside(lead, now, factsOf(lead), pipelineOf(lead))
      && !started.some((session) => wantsPerson(session, factsOf(session), pipelineOf(session), now));
    if (!stays) back.push(lead.id);
    else for (const session of [lead, ...started]) aside.add(session.id);
  }
  return { aside, back };
}
