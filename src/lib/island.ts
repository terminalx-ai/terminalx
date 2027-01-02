import { goesOnByItself, tabNeedsPerson } from "@terminalx/portable/goesOn";
import { askChoices, askOpens, askSubject, askTitle, type AskChoice, type OpenAsk, type OpenWait, type RowAsk } from "@/components/dashboard/askInPlace";
import { LATE_WORDS, UNKNOWN_WORDS } from "@/lib/requestAnswers";
import type { SessionEntry, TabEntry } from "@/types/session";

/**
 * What the island beside a Mac's notch says (`src-tauri/src/island`). Decided here, from the same stores and by the
 * same rules as the pages of the window, and only drawn there. Pure: `islandLive.ts` gathers what goes in.
 */

export type IslandTone = "working" | "waiting" | "done" | "failed";
/** How much it shows: the phone's three choices for its lock screen, or no island at all. */
export type IslandShows = "everything" | "sessionName" | "nothing" | "off";
export const ISLAND_SHOWS: readonly IslandShows[] = ["everything", "sessionName", "nothing", "off"];

export interface IslandButton { id: string; label: string; solid?: boolean }
export interface IslandCard {
  id: string;
  tone: IslandTone;
  word: string;
  note?: string;
  agent: string;
  title: string;
  detail?: string;
  command?: string;
  buttons?: IslandButton[];
  stacked?: boolean;
  sending?: string;
  leavesAfterMs?: number;
}
export interface IslandRow { id: string; agent: string; title: string; project: string; state: string; tone: IslandTone; since: number | null }
export interface IslandList { word: string; tone: IslandTone; note?: string; rows: IslandRow[] }
export interface IslandView { mark?: IslandTone; count?: number; card?: IslandCard; list?: IslandList }

/** What a card is about, for the answer that comes back from it. */
export interface IslandRequest { sessionId: string; tabId: string; open: OpenAsk | null; choices: AskChoice[] | null }

export interface IslandWait extends OpenWait {
  tabId: string;
  since: number;
}

/** Something else that waits: a run's plan, a bot's question, a chat on another computer, a helper's request. It has no card, and is counted. */
export interface IslandOther { id: string; agent: string; title: string; project: string; since: number | null; failed: boolean; state?: string }

/** A turn that ended while its session was not being looked at. */
export interface IslandNews { sessionId: string; tabId: string; at: number; tookMs: number | null }

export interface IslandInput {
  shows: IslandShows;
  sessions: readonly SessionEntry[];
  /** Everything each waiting tab asks, the oldest first, by `tabKey`. A tab that is not in it has not been read yet. */
  waits: ReadonlyMap<string, readonly IslandWait[]>;
  /** The rest of Home's queue (`deskState`): what waits and is not a session followed here. */
  others: readonly IslandOther[];
  /** When each working session began to, by its id. */
  workingSince: ReadonlyMap<string, number>;
  news: IslandNews | null;
  /** No window of the app has the reader. With one that has, the app's own notices speak. */
  away: boolean;
  /** Cards that were folded away, or already seen in the app. */
  put: ReadonlySet<string>;
  /** The answer a request is busy with, given on the island or in the window; null for none. */
  busy: (ask: OpenAsk) => string | null;
  /** The card whose answer was not used, and why: it could not be sent, or the request was closed by then. */
  uncertain?: (ask: OpenAsk) => boolean;
  failed: { card: string; late: boolean } | null;
  projectName: (session: SessionEntry) => string;
  sessionTitle: (session: SessionEntry) => string;
  muted: (session: SessionEntry, tabId: string) => boolean;
}

/** Cap the IPC payload while letting the native island scroll past the 5 visible rows. */
const MOST_ROWS = 100;
const NEWS_MS = 5000;
/** What fits on one line of the island. The Overview's own limit is longer; an answer that is cut must not be pressed. */
const LONGEST_ANSWER = 44;

/** Sessions the reader follows: not the helpers another session started, and not what is archived. */
export function islandSessions(sessions: readonly SessionEntry[]): SessionEntry[] {
  return sessions.filter((session) => !session.archived && !session.parent);
}

/** Every tab that waits for the reader: one that was folded away must not hide another. */
export function waitingTabs(session: SessionEntry, muted: IslandInput["muted"]): TabEntry[] {
  return session.tabs.filter((tab) => tabNeedsPerson(tab) && !muted(session, tab.id));
}

/** The row of something that is no session of this computer. A session's row has the session's own id. */
export const otherRowId = (id: string): string => `desk:${id}`;

export const tabKey = (sessionId: string, tabId: string): string => `${sessionId}/${tabId}`;

/** A turn that was cut off and goes on by itself is at work, as on its row. */
export const atWork = (tab: TabEntry): boolean => tab.status === "in_progress" || goesOnByItself(tab);
export const isWorking = (session: SessionEntry): boolean => session.tabs.some(atWork);

/** Its setup broke: the runtime says so beside the plain "waiting". */
const setupFailed = (session: SessionEntry): boolean => session.rowStatus?.tabs.some((tab) => tab.activity === "setup_failed") === true;

export const requestCardId = (sessionId: string, wait: Pick<IslandWait, "tabId" | "ask">): string =>
  `${sessionId}:${wait.tabId}:${wait.ask?.ask.requestId ?? "wait"}`;
export const newsCardId = (news: IslandNews): string => `${news.sessionId}:${news.tabId}:done:${news.at}`;

/** A turn's length for the corner of its card: "12m", "48s". */
function took(ms: number | null): string | undefined {
  if (ms === null || ms < 1000) return undefined;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The answers the island can offer whole, or null where the request opens its session instead. */
export function islandChoices(ask: RowAsk): AskChoice[] | null {
  const choices = askChoices(ask);
  return choices?.every((choice) => choice.label.length <= LONGEST_ANSWER) ? choices : null;
}

const detailOf = (input: IslandInput, session: SessionEntry) => `${input.sessionTitle(session)} · ${input.projectName(session)}`;

function requestCard(input: IslandInput, session: SessionEntry, wait: IslandWait, note: string | undefined): { card: IslandCard; request: IslandRequest } {
  const id = requestCardId(session.id, wait);
  const agent = session.tabs.find((tab) => tab.id === wait.tabId)?.harness ?? "";
  const failed = !wait.ask && setupFailed(session);
  const base: IslandCard = { id, tone: failed ? "failed" : "waiting", word: failed ? "Setup failed" : "Needs you", agent, title: "", ...(note ? { note } : {}) };
  const opens = (title: string, detail: string, label = "Open") => ({
    card: { ...base, title, detail, buttons: [{ id: "open", label, solid: true }] },
    request: { sessionId: session.id, tabId: wait.tabId, open: null, choices: null },
  });
  if (input.shows === "nothing") return opens("An agent needs attention", "Open TerminalX to see it.");
  if (input.shows === "sessionName") return opens(input.sessionTitle(session), "Open TerminalX to see and answer.");
  const ask = wait.ask?.ask;
  if (failed) return opens(input.sessionTitle(session), `${input.projectName(session)} · Open it to see what stopped`);
  if (!ask) return opens(wait.terminal ?? input.sessionTitle(session), wait.terminal ? detailOf(input, session) : input.projectName(session));
  const choices = islandChoices(ask);
  if (!choices) return opens(askTitle(ask), detailOf(input, session), askOpens(ask));
  const command = askSubject(ask);
  if (input.uncertain?.(wait.ask!)) return opens(askTitle(ask), UNKNOWN_WORDS);
  const sending = input.busy(wait.ask!);
  return {
    card: {
      ...base,
      title: askTitle(ask),
      detail: input.failed?.card !== id ? detailOf(input, session)
        : input.failed.late ? LATE_WORDS : "Not sent. Try again, or open the session.",
      ...(command ? { command } : {}),
      buttons: choices.map((choice) => ({ id: choice.id, label: choice.label, ...(choice.id === "allow" ? { solid: true } : {}) })),
      ...(ask.kind === "questions" ? { stacked: true } : {}),
      ...(sending ? { sending } : {}),
    },
    request: { sessionId: session.id, tabId: wait.tabId, open: wait.ask, choices },
  };
}

interface Waiting { session: SessionEntry; tabs: TabEntry[]; waits: IslandWait[]; failed: boolean }

function list(input: IslandInput, waiting: readonly Waiting[], working: readonly SessionEntry[]): IslandList | undefined {
  const { others } = input;
  const count = waiting.length + others.length;
  // Names are what the reader asked not to show; a list without them says no more than the mark.
  if (input.shows === "nothing" || (!count && !working.length)) return undefined;
  const row = (session: SessionEntry, tab: TabEntry | undefined, state: string, tone: IslandTone, since: number | null): IslandRow => {
    const project = input.projectName(session);
    const tabTitle = session.tabs.length > 1 ? tab?.title?.trim() : null;
    const where = tabTitle && tabTitle !== input.sessionTitle(session).trim() ? `${project} · ${tabTitle}` : project;
    return { id: session.id, agent: tab?.harness ?? "", title: input.sessionTitle(session), project: where, state, tone, since };
  };
  const rows = [
    ...waiting.map(({ session, tabs, waits, failed }) => failed
      ? row(session, tabs[0], "Setup failed", "failed", waits[0]?.since ?? null)
      : row(session, tabs[0], input.shows === "everything" && waits.some((wait) => wait.ask) ? "Needs approval" : "Needs you", "waiting", waits[0]?.since ?? null)),
    ...others.map(({ failed, id, agent, title, project, since, state }): IslandRow => ({
      id: otherRowId(id),
      agent,
      title,
      project,
      state: input.shows === "everything" ? (state ?? (failed ? "Stopped" : "Needs you")) : (failed ? "Stopped" : "Needs you"),
      tone: failed ? "failed" : "waiting",
      since,
    })),
    ...working.map((session) => row(session, session.tabs.find(atWork), "Working", "working", input.workingSince.get(session.id) ?? null)),
  ].slice(0, MOST_ROWS);
  const works = `${working.length} working`;
  if (!count) return { word: works, tone: "working", rows };
  return { word: `${count} ${count === 1 ? "needs" : "need"} you`, tone: "waiting", ...(working.length ? { note: works } : {}), rows };
}

export interface IslandPicture {
  view: IslandView;
  /** What the card is about. */
  request: IslandRequest | null;
  /** The tabs whose requests the card shows or counts, by `tabKey`. Their reader has been told. */
  told: ReadonlySet<string>;
}

/** The whole island for this moment. Whether the system wants quiet is not known here: `islandLive.ts` holds the card back then. */
export function islandView(input: IslandInput): IslandPicture {
  if (input.shows === "off") return { view: {}, request: null, told: new Set() };
  const sessions = islandSessions(input.sessions);
  const oldest = (waits: readonly IslandWait[]) => waits[0]?.since ?? Infinity;
  const waiting: Waiting[] = sessions.flatMap((session) => {
    const tabs = waitingTabs(session, input.muted);
    if (!tabs.length) return [];
    const waits = tabs.flatMap((tab) => input.waits.get(tabKey(session.id, tab.id)) ?? []).sort((a, b) => a.since - b.since);
    return [{ session, tabs, waits, failed: setupFailed(session) && !waits.some((wait) => wait.ask) }];
  });
  // The oldest request first: it has kept its agent the longest.
  waiting.sort((a, b) => oldest(a.waits) - oldest(b.waits) || a.session.id.localeCompare(b.session.id));
  const working = sessions.filter((session) => isWorking(session) && !waitingTabs(session, input.muted).length);

  const view: IslandView = {};
  // The number Home and the sidebar give, as all of them count the same things.
  const needs = [...waiting, ...input.others];
  if (needs.length) Object.assign(view, { mark: needs.every(({ failed }) => failed) ? "failed" : "waiting", count: needs.length });
  else if (working.length) Object.assign(view, { mark: "working", count: working.length });
  const rows = list(input, waiting, working);
  if (rows) view.list = rows;
  if (!input.away) return { view, request: null, told: new Set() };

  const open = waiting
    .flatMap(({ session, waits }) => waits.filter((wait) => !input.put.has(requestCardId(session.id, wait))).map((wait) => ({ session, wait })))
    .sort((a, b) => a.wait.since - b.wait.since);
  if (open.length) {
    const made = requestCard(input, open[0].session, open[0].wait, open.length > 1 ? `1 of ${open.length}` : undefined);
    view.card = made.card;
    return { view, request: made.request, told: new Set(open.map(({ session, wait }) => tabKey(session.id, wait.tabId))) };
  }
  const { news } = input;
  const finished = news && !input.put.has(newsCardId(news)) ? sessions.find((session) => session.id === news.sessionId) : undefined;
  if (!news || !finished) return { view, request: null, told: new Set() };
  const long = took(news.tookMs);
  view.card = {
    id: newsCardId(news), tone: "done", word: "Done", agent: finished.tabs.find((tab) => tab.id === news.tabId)?.harness ?? "",
    title: input.shows === "nothing" ? "An agent finished" : input.sessionTitle(finished),
    detail: input.shows === "nothing" ? "Open TerminalX to see it." : input.projectName(finished),
    ...(long ? { note: long } : {}), buttons: [{ id: "open", label: "Open" }], leavesAfterMs: NEWS_MS,
  };
  // The green tick is all that says it while nothing else runs.
  view.mark ??= "done";
  return { view, request: { sessionId: news.sessionId, tabId: news.tabId, open: null, choices: null }, told: new Set() };
}
