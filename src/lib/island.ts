import { askChoices, askOpens, askSubject, askTitle, type AskChoice, type OpenWait } from "@/components/dashboard/askInPlace";
import type { PendingAsk } from "@/lib/transcript";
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
export interface IslandRequest { sessionId: string; tabId: string; ask: PendingAsk | null; choices: AskChoice[] | null }

export interface IslandWait extends OpenWait {
  tabId: string;
  since: number;
}

/** A turn that ended while its session was not being looked at. */
export interface IslandNews { sessionId: string; tabId: string; at: number; tookMs: number | null }

export interface IslandInput {
  shows: IslandShows;
  sessions: readonly SessionEntry[];
  /** What each waiting session asks, by its id. */
  waits: ReadonlyMap<string, IslandWait>;
  /** When each working session began to, by its id. */
  workingSince: ReadonlyMap<string, number>;
  news: IslandNews | null;
  /** No window of the app has the reader. With one that has, the app's own notices speak. */
  away: boolean;
  /** The system holds notifications back. */
  quiet: boolean;
  /** Cards that were folded away, or already seen in the app. */
  put: ReadonlySet<string>;
  sending: { card: string; choice: string } | null;
  /** The card whose answer could not be sent. */
  unsent: string | null;
  projectName: (session: SessionEntry) => string;
  sessionTitle: (session: SessionEntry) => string;
  muted: (session: SessionEntry, tabId: string) => boolean;
}

const MOST_ROWS = 5;
const NEWS_MS = 5000;
/** What fits on one line of the island. The Overview's own limit is longer; an answer that is cut must not be pressed. */
const LONGEST_ANSWER = 44;

/** Sessions the reader follows: not the helpers another session started, and not what is archived. */
export function islandSessions(sessions: readonly SessionEntry[]): SessionEntry[] {
  return sessions.filter((session) => !session.archived && !session.parent);
}

export function waitingTab(session: SessionEntry, muted: IslandInput["muted"]): TabEntry | undefined {
  return session.tabs.find((tab) => tab.status === "waiting" && !muted(session, tab.id));
}

export const isWorking = (session: SessionEntry): boolean => session.tabs.some((tab) => tab.status === "in_progress");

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
export function islandChoices(ask: PendingAsk): AskChoice[] | null {
  const choices = askChoices(ask);
  return choices?.every((choice) => choice.label.length <= LONGEST_ANSWER) ? choices : null;
}

const detailOf = (input: IslandInput, session: SessionEntry) => `${input.sessionTitle(session)} · ${input.projectName(session)}`;

function requestCard(input: IslandInput, session: SessionEntry, wait: IslandWait, note: string | undefined): { card: IslandCard; request: IslandRequest } {
  const id = requestCardId(session.id, wait);
  const agent = session.tabs.find((tab) => tab.id === wait.tabId)?.harness ?? "";
  const failed = setupFailed(session);
  const base: IslandCard = { id, tone: failed ? "failed" : "waiting", word: failed ? "Setup failed" : "Needs you", agent, title: "", ...(note ? { note } : {}) };
  const opens = (title: string, detail: string, label = "Open") => ({
    card: { ...base, title, detail, buttons: [{ id: "open", label, solid: true }] },
    request: { sessionId: session.id, tabId: wait.tabId, ask: null, choices: null },
  });
  if (input.shows === "nothing") return opens("An agent needs attention", "Open TerminalX to see it.");
  if (input.shows === "sessionName") return opens(input.sessionTitle(session), "Open TerminalX to see and answer.");
  const ask = wait.ask?.ask;
  if (failed) return opens(input.sessionTitle(session), `${input.projectName(session)} · Open it to see what stopped`);
  if (!ask) return opens(wait.terminal ?? input.sessionTitle(session), wait.terminal ? detailOf(input, session) : input.projectName(session));
  const choices = islandChoices(ask);
  if (!choices) return opens(askTitle(ask), detailOf(input, session), askOpens(ask));
  const command = askSubject(ask);
  return {
    card: {
      ...base,
      title: askTitle(ask),
      detail: input.unsent === id ? "Not sent. Try again, or open the session." : detailOf(input, session),
      ...(command ? { command } : {}),
      buttons: choices.map((choice) => ({ id: choice.id, label: choice.label, ...(choice.id === "allow" ? { solid: true } : {}) })),
      ...(ask.kind === "questions" ? { stacked: true } : {}),
      ...(input.sending?.card === id ? { sending: input.sending.choice } : {}),
    },
    request: { sessionId: session.id, tabId: wait.tabId, ask, choices },
  };
}

function list(input: IslandInput, waiting: readonly { session: SessionEntry; wait: IslandWait | undefined }[], working: readonly SessionEntry[]): IslandList | undefined {
  // Names are what the reader asked not to show; a list without them says no more than the mark.
  if (input.shows === "nothing" || (!waiting.length && !working.length)) return undefined;
  const row = (session: SessionEntry, tab: TabEntry | undefined, state: string, tone: IslandTone, since: number | null): IslandRow =>
    ({ id: session.id, agent: tab?.harness ?? "", title: input.sessionTitle(session), project: input.projectName(session), state, tone, since });
  const rows = [
    ...waiting.map(({ session, wait }) => setupFailed(session)
      ? row(session, waitingTab(session, input.muted), "Setup failed", "failed", wait?.since ?? null)
      : row(session, waitingTab(session, input.muted), wait?.ask && input.shows === "everything" ? "Needs approval" : "Needs you", "waiting", wait?.since ?? null)),
    ...working.map((session) => row(session, session.tabs.find((tab) => tab.status === "in_progress"), "Working", "working", input.workingSince.get(session.id) ?? null)),
  ].slice(0, MOST_ROWS);
  const works = `${working.length} working`;
  if (!waiting.length) return { word: works, tone: "working", rows };
  return { word: `${waiting.length} ${waiting.length === 1 ? "needs" : "need"} you`, tone: "waiting", ...(working.length ? { note: works } : {}), rows };
}

/** The whole island for this moment, and what its card is about. */
export function islandView(input: IslandInput): { view: IslandView; request: IslandRequest | null } {
  if (input.shows === "off") return { view: {}, request: null };
  const sessions = islandSessions(input.sessions);
  const waiting = sessions
    .filter((session) => waitingTab(session, input.muted))
    .map((session) => ({ session, wait: input.waits.get(session.id) }))
    // The oldest request first: it has kept its agent the longest.
    .sort((a, b) => (a.wait?.since ?? Infinity) - (b.wait?.since ?? Infinity) || a.session.id.localeCompare(b.session.id));
  const working = sessions.filter((session) => isWorking(session) && !waitingTab(session, input.muted));

  const view: IslandView = {};
  let request: IslandRequest | null = null;
  if (waiting.length) Object.assign(view, { mark: waiting.every(({ session }) => setupFailed(session)) ? "failed" : "waiting", count: waiting.length });
  else if (working.length) Object.assign(view, { mark: "working", count: working.length });
  const rows = list(input, waiting, working);
  if (rows) view.list = rows;
  if (!input.away || input.quiet) return { view, request };

  const open = waiting.flatMap(({ session, wait }) => (wait && !input.put.has(requestCardId(session.id, wait)) ? [{ session, wait }] : []));
  if (open.length) {
    const made = requestCard(input, open[0].session, open[0].wait, open.length > 1 ? `1 of ${open.length}` : undefined);
    view.card = made.card;
    request = made.request;
    return { view, request };
  }
  const { news } = input;
  const finished = news && !input.put.has(newsCardId(news)) ? sessions.find((session) => session.id === news.sessionId) : undefined;
  if (news && finished) {
    const long = took(news.tookMs);
    view.card = {
      id: newsCardId(news), tone: "done", word: "Done", agent: finished.tabs.find((tab) => tab.id === news.tabId)?.harness ?? "",
      title: input.shows === "nothing" ? "An agent finished" : input.sessionTitle(finished),
      detail: input.shows === "nothing" ? "Open TerminalX to see it." : input.projectName(finished),
      ...(long ? { note: long } : {}), buttons: [{ id: "open", label: "Open" }], leavesAfterMs: NEWS_MS,
    };
    // The green tick is all that says it while nothing else runs.
    view.mark ??= "done";
    request = { sessionId: news.sessionId, tabId: news.tabId, ask: null, choices: null };
  }
  return { view, request };
}
