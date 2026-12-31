import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { lookupAgent } from "@terminalx/portable/agentMarks";
import { agent } from "@/lib/api";
import { getTabLog, loadTab, respondPermissionOnce, subscribeTabLog } from "@/lib/agentEvents";
import { appWindow, inAppWindow } from "@/lib/appWindow";
import { islandSessions, islandView, isWorking, newsCardId, requestCardId, waitingTab, type IslandNews, type IslandRequest, type IslandView, type IslandWait } from "@/lib/island";
import { isMac } from "@/lib/platform";
import { getPrefs, subscribePrefs } from "@/lib/prefs";
import { sessionProjectName } from "@/lib/quickChats";
import { conversationTitle, getSessions, openAgents, openNewSession, openTarget, subscribeSessions } from "@/lib/sessions";
import { isTabMuted } from "@/lib/tabLayouts";
import { buildTranscript } from "@/lib/transcript";
import type { SessionEntry, TabStatus } from "@/types/session";

/**
 * Keeps the island (`island.ts`) in step with the app: gathers what it says, sends it when it has changed, and does
 * what the reader pressed. The main window's alone. It listens and never polls; with nothing running it does nothing.
 */

/** Bursts of events become one picture: at most one is sent in this time. */
const EVERY_MS = 100;
/** A tab can say that it waits before its log says for what. Then a card opens that only leads to the session. */
const UNREAD_MS = 900;
/** News that had to wait behind a request this long is no news any more. */
const OLD_NEWS_MS = 10_000;

interface Action { card: string | null; action: string }
interface Watched { tabId: string; since: number; events: unknown; wait: IslandWait; stop: () => void; late: boolean }

const watched = new Map<string, Watched>();
const workingSince = new Map<string, number>();
const statuses = new Map<string, TabStatus>();
const put = new Set<string>();
const drawnIcons = new Set<string>();
let news: IslandNews | null = null;
let sending: { card: string; choice: string } | null = null;
let unsent: string | null = null;
let quiet = false;
let supported = true;
let shown = "{}";
let request: { card: string; is: IslandRequest } | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let sentAt = -Infinity;
let away: () => boolean = () => false;
let started = false;

const muted = (session: SessionEntry, tabId: string) => isTabMuted(session, tabId, getSessions().chatsPath);

/** Whether the island tells the reader about a request, so that no banner has to say it a second time. */
export function islandSpeaks(): boolean {
  return started && supported && !quiet && getPrefs().island !== "off";
}

function schedule() {
  if (timer !== undefined) return;
  const wait = sentAt + EVERY_MS - performance.now();
  if (wait <= 0) return refresh();
  timer = setTimeout(() => { timer = undefined; refresh(); }, wait);
}

/** Called from the stores' own notices: whatever goes wrong here stays here, and the rest of the window hears its news. */
function refresh() {
  try {
    flush();
  } catch (error) {
    console.warn("island:", error);
  }
}

/** What a waiting tab asks, read from its log as the Overview reads it. */
function readWait(sessionId: string, entry: Watched) {
  const { events } = getTabLog(sessionId, entry.tabId);
  if (entry.events === events) return;
  entry.events = events;
  const { pendingAsks: [ask], terminalPrompt } = buildTranscript(events, true);
  entry.wait = {
    tabId: entry.tabId,
    since: entry.since,
    ask: ask ? { sessionId, tabId: entry.tabId, ask } : null,
    terminal: !ask && terminalPrompt ? terminalPrompt.title?.trim() || "Asks something in its terminal" : null,
  };
}

function follow(sessions: readonly SessionEntry[]) {
  const now = Date.now();
  const waiting = new Set<string>();
  for (const session of sessions) {
    const tab = waitingTab(session, muted);
    if (!tab) continue;
    waiting.add(session.id);
    const before = watched.get(session.id);
    if (before?.tabId === tab.id) continue;
    before?.stop();
    const entry: Watched = { tabId: tab.id, since: now, events: null, wait: { tabId: tab.id, since: now, ask: null, terminal: null }, stop: () => {}, late: false };
    const unsubscribe = subscribeTabLog(session.id, tab.id, schedule);
    const unread = setTimeout(() => { entry.late = true; schedule(); }, UNREAD_MS);
    entry.stop = () => { unsubscribe(); clearTimeout(unread); };
    watched.set(session.id, entry);
    // A log that cannot be read leaves a card that opens the session.
    void loadTab(session.id, tab.id).catch(() => {}).finally(schedule);
  }
  for (const [id, entry] of watched) {
    if (waiting.has(id)) continue;
    entry.stop();
    watched.delete(id);
  }
  const seen = new Set<string>();
  for (const session of sessions) {
    for (const tab of session.tabs) {
      const key = `${session.id}/${tab.id}`;
      seen.add(key);
      const before = statuses.get(key);
      statuses.set(key, tab.status);
      // Only a turn seen to end is news, as for the sounds (`notify.ts`). A duty reports for itself.
      if (before !== "in_progress" || tab.status !== "completed" || session.botDuty || muted(session, tab.id) || !away()) continue;
      const since = workingSince.get(session.id);
      news = { sessionId: session.id, tabId: tab.id, at: now, tookMs: since === undefined ? null : now - since };
    }
    if (!isWorking(session)) workingSince.delete(session.id);
    else if (!workingSince.has(session.id)) workingSince.set(session.id, now);
  }
  for (const key of statuses.keys()) if (!seen.has(key)) statuses.delete(key);
  const ids = new Set(sessions.map((session) => session.id));
  for (const id of workingSince.keys()) if (!ids.has(id)) workingSince.delete(id);
}

function flush() {
  sentAt = performance.now();
  const { sessions, projects } = getSessions();
  follow(islandSessions(sessions));
  for (const [id, entry] of watched) readWait(id, entry);
  // What is asked has to be known before a card opens, or it would open twice.
  const waits = new Map([...watched].flatMap(([id, { wait, late }]) => (wait.ask || wait.terminal || late ? [[id, wait] as const] : [])));
  const names = new Map(projects.map((project) => [project.path, project]));
  const isAway = away();
  if (!isAway) {
    // Back in the app the reader sees for themselves: what was open does not open again when they leave.
    for (const [id, wait] of waits) put.add(requestCardId(id, wait));
    news = null;
  }
  if (news && Date.now() - news.at > OLD_NEWS_MS && request?.card !== newsCardId(news)) news = null;
  const open = new Set([...waits].map(([id, wait]) => requestCardId(id, wait)));
  // A request still open in a watched tab is remembered even while its log is read again.
  for (const id of put) if (!open.has(id) && !watched.has(id.slice(0, id.indexOf(":"))) && !(news && newsCardId(news) === id)) put.delete(id);
  if (sending && !open.has(sending.card)) sending = null;
  if (unsent && !open.has(unsent)) unsent = null;
  const made = islandView({
    shows: getPrefs().island, sessions, waits, workingSince, news, away: isAway, quiet, put, sending, unsent, muted,
    projectName: (session) => sessionProjectName(session, names.get(session.projectPath)),
    sessionTitle: conversationTitle,
  });
  const before = request?.card;
  request = made.view.card && made.request ? { card: made.view.card.id, is: made.request } : null;
  if (request && request.card !== before) void askQuiet();
  const text = JSON.stringify(made.view);
  if (text === shown) return;
  shown = text;
  void send(made.view);
}

async function send(view: IslandView) {
  try {
    await icons(view);
    supported = await invoke<boolean>("island_show", { view });
  } catch (error) {
    // The next change is sent whole again, so nothing is lost but this picture.
    shown = "";
    console.warn("island:", error);
  }
}

/** During a Focus nothing opens by itself. Asked when something is about to, and kept for the next. */
async function askQuiet() {
  try {
    const { doNotDisturb } = await invoke<{ doNotDisturb: boolean }>("notification_os_status");
    if (quiet === doNotDisturb) return;
    quiet = doNotDisturb;
    schedule();
  } catch {
    /* unknown is not quiet */
  }
}

const ICON = 60;

function drawIcon(id: string): string | null {
  const mark = lookupAgent(id);
  if (!mark) return null;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = ICON;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.scale(ICON / 24, ICON / 24);
  context.fillStyle = mark.color ?? "#ffffff";
  context.fill(new Path2D(mark.path));
  return canvas.toDataURL("image/png").split(",")[1] ?? null;
}

async function icons(view: IslandView) {
  const wanted = [view.card?.agent, ...(view.list?.rows ?? []).map((row) => row.agent)];
  const made: Record<string, string> = {};
  for (const id of wanted) {
    if (!id || drawnIcons.has(id)) continue;
    drawnIcons.add(id);
    const png = drawIcon(id);
    if (png) made[id] = png;
  }
  if (Object.keys(made).length) await invoke("island_icons", { icons: made });
}

function answer(card: string, choiceId: string, { sessionId, tabId, ask, choices }: IslandRequest) {
  const choice = choices?.find((candidate) => candidate.id === choiceId);
  if (!ask || !choice || sending) return;
  sending = { card, choice: choiceId };
  unsent = null;
  schedule();
  const { answer: given } = choice;
  const sent = "option" in given
    ? respondPermissionOnce(sessionId, tabId, ask.requestId, () => agent.respondPermission(sessionId, tabId, ask.requestId, given.option))
    : agent.answerQuestions(sessionId, tabId, ask.requestId, { [given.question]: given.text });
  // Sent, it stays busy until the session itself says that it goes on: only then is it answered.
  Promise.resolve(sent).catch(() => {
    sending = null;
    unsent = card;
    schedule();
  });
}

function act({ card, action }: Action) {
  if (card === null) {
    if (action === "overview") openAgents();
    else if (action === "newSession") openNewSession();
    else if (action !== "fold") openTarget({ sessionId: action });
    return;
  }
  // As things are now, not as they were last drawn: a press on a card that has been replaced since answers nothing.
  refresh();
  if (action === "fold" || action === "left") put.add(card);
  else if (request?.card !== card) return;
  else if (action === "open") {
    put.add(card);
    openTarget({ sessionId: request.is.sessionId, tabId: request.is.tabId });
  } else answer(card, action, request.is);
  schedule();
}

/** `isAway`: no window of the app has the reader (`notify.ts` knows). */
export function startIsland(isAway: () => boolean) {
  if (started || !isMac || appWindow() !== "main" || !inAppWindow()) return;
  started = true;
  away = isAway;
  void listen<Action>("island_action", ({ payload }) => act(payload)).catch(() => {});
  subscribeSessions(schedule);
  subscribePrefs(schedule);
  for (const event of ["focus", "blur", "storage"]) window.addEventListener(event, schedule);
  schedule();
}
