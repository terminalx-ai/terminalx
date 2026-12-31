import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { lookupAgent } from "@terminalx/portable/agentMarks";
import { openWaits, sendAnswer } from "@/components/dashboard/askInPlace";
import { getTabLog, loadTab, subscribeTabLog } from "@/lib/agentEvents";
import { appWindow, inAppWindow } from "@/lib/appWindow";
import { islandSessions, islandView, isWorking, newsCardId, requestCardId, tabKey, waitingTabs, type IslandNews, type IslandRequest, type IslandView, type IslandWait } from "@/lib/island";
import { isMac } from "@/lib/platform";
import { getPrefs, subscribePrefs } from "@/lib/prefs";
import { sessionProjectName } from "@/lib/quickChats";
import { conversationTitle, getSessions, openAgents, openNewSession, openTarget, subscribeSessions } from "@/lib/sessions";
import { isTabMuted } from "@/lib/tabLayouts";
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
/** A request that no card has told of by then is told of by a banner. Longer than `UNREAD_MS`, after which a card always comes. */
const BANNER_MS = 2_000;
/** What the system said about a Focus is asked again after this, when there is something to show. */
const FOCUS_MS = 30_000;

interface Action { card: string | null; action: string }
interface Drawn { card: string; is: IslandRequest }
interface Watched { sessionId: string; tabId: string; cwd: string; since: number; events: unknown; waits: IslandWait[]; stop: () => void; late: boolean }

const watched = new Map<string, Watched>();
const workingSince = new Map<string, number>();
const statuses = new Map<string, TabStatus>();
const put = new Set<string>();
const drawnIcons = new Set<string>();
let news: IslandNews | null = null;
let sending: { card: string; choice: string } | null = null;
let failed: { card: string; late: boolean } | null = null;
/** What the system said about a Focus, and for which card it was asked. A card is held back until it is known. */
let focus: { card: string; quiet: boolean; at: number } | null = null;
let asking = false;
let supported = true;
let shown = "{}";
/** The card on the island. */
let request: Drawn | null = null;
/** The last one there was: opening it still works when the app came forward first and the card has gone. */
let drawn: Drawn | null = null;
/** Banners held back for a card, by tab. */
const banners = new Map<string, { send: () => void; timer: ReturnType<typeof setTimeout> }>();
let timer: ReturnType<typeof setTimeout> | undefined;
let sentAt = -Infinity;
let away: () => boolean = () => false;
let started = false;

const muted = (session: SessionEntry, tabId: string) => isTabMuted(session, tabId, getSessions().chatsPath);

/**
 * A tab waits while another app is in front. True when the island takes that on: it opens a card, or, where it cannot
 * (a Focus, a card that did not come), calls `banner`. A request is always told of once, by one of the two.
 */
export function islandTakes(sessionId: string, tabId: string, banner: () => void): boolean {
  if (!started || !supported || getPrefs().island === "off") return false;
  const key = tabKey(sessionId, tabId);
  dropBanner(key);
  banners.set(key, { send: banner, timer: setTimeout(() => sendBanner(key), BANNER_MS) });
  schedule();
  return true;
}

function dropBanner(key: string) {
  clearTimeout(banners.get(key)?.timer);
  banners.delete(key);
}

function sendBanner(key: string) {
  const held = banners.get(key);
  dropBanner(key);
  held?.send();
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

/** What a waiting tab asks, read from its log by the Overview's own reader. */
function readWaits(entry: Watched) {
  const { events } = getTabLog(entry.sessionId, entry.tabId);
  if (entry.events === events) return;
  entry.events = events;
  entry.waits = openWaits(events, entry.sessionId, entry.tabId, entry.cwd).map((wait) => ({ ...wait, tabId: entry.tabId, since: entry.since }));
}

function follow(sessions: readonly SessionEntry[]) {
  const now = Date.now();
  const waiting = new Set<string>();
  for (const session of sessions) {
    for (const tab of waitingTabs(session, muted)) {
      const key = tabKey(session.id, tab.id);
      waiting.add(key);
      const before = watched.get(key);
      // Its folder is part of what a request says, so a session that has moved is read again.
      if (before?.cwd === session.cwd) continue;
      before?.stop();
      const entry: Watched = { sessionId: session.id, tabId: tab.id, cwd: session.cwd, since: before?.since ?? now, events: null, waits: [], stop: () => {}, late: false };
      const unsubscribe = subscribeTabLog(session.id, tab.id, schedule);
      const unread = setTimeout(() => { entry.late = true; schedule(); }, UNREAD_MS);
      entry.stop = () => { unsubscribe(); clearTimeout(unread); };
      watched.set(key, entry);
      // A log that cannot be read leaves a card that opens the session.
      void loadTab(session.id, tab.id).catch(() => {}).finally(schedule);
    }
  }
  for (const [key, entry] of watched) {
    if (waiting.has(key)) continue;
    entry.stop();
    watched.delete(key);
    dropBanner(key);
  }
  const seen = new Set<string>();
  for (const session of sessions) {
    for (const tab of session.tabs) {
      const key = tabKey(session.id, tab.id);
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
  for (const entry of watched.values()) readWaits(entry);
  // What is asked has to be known before a card opens, or it would open twice.
  const waits = new Map<string, IslandWait[]>();
  for (const [key, { waits: read, tabId, since, late }] of watched) {
    if (read.length) waits.set(key, read);
    else if (late) waits.set(key, [{ tabId, since, ask: null, terminal: null }]);
  }
  const open = new Map([...watched].flatMap(([key, { sessionId }]) => (waits.get(key) ?? []).map((wait) => [requestCardId(sessionId, wait), key] as const)));
  const names = new Map(projects.map((project) => [project.path, project]));
  const isAway = away();
  if (!isAway) {
    // Back in the app the reader sees for themselves: what was open does not open again when they leave.
    for (const card of open.keys()) put.add(card);
    for (const key of [...banners.keys()]) dropBanner(key);
    news = null;
  }
  if (news && Date.now() - news.at > OLD_NEWS_MS && request?.card !== newsCardId(news)) news = null;
  // A request still open in a watched tab is remembered even while its log is read again.
  const unread = [...watched].filter(([key]) => !waits.has(key)).map(([, { sessionId, tabId }]) => `${sessionId}:${tabId}:`);
  for (const card of put) if (!open.has(card) && !unread.some((start) => card.startsWith(start)) && !(news && newsCardId(news) === card)) put.delete(card);
  if (sending && !open.has(sending.card)) sending = null;
  if (failed && !open.has(failed.card)) failed = null;
  const { view, request: about, told } = islandView({
    shows: getPrefs().island, sessions, waits, workingSince, news, away: isAway, put, sending, failed, muted,
    projectName: (session) => sessionProjectName(session, names.get(session.projectPath)),
    sessionTitle: conversationTitle,
  });
  const card = view.card;
  if (card && !mayOpen(card.id)) {
    delete view.card;
    if (view.mark === "done") delete view.mark;
  }
  if (view.card) for (const key of told) dropBanner(key);
  request = view.card && about ? { card: view.card.id, is: about } : null;
  if (request) drawn = request;
  const text = JSON.stringify(view);
  if (text === shown) return;
  shown = text;
  void send(view);
}

/** Whether this card may open now. Until the system has said that no Focus is on it is held back, and never seen. */
function mayOpen(card: string): boolean {
  const known = focus?.card === card && (!focus.quiet || Date.now() - focus.at < FOCUS_MS);
  if (!known) void askFocus(card);
  return focus?.card === card && !focus.quiet;
}

async function askFocus(card: string) {
  if (asking) return;
  asking = true;
  let quiet = false;
  try {
    quiet = (await invoke<{ doNotDisturb: boolean }>("notification_os_status")).doNotDisturb;
  } catch {
    /* unknown is not quiet */
  }
  asking = false;
  focus = { card, quiet, at: Date.now() };
  // The system keeps a banner for after the Focus, which the island cannot.
  if (quiet) for (const key of [...banners.keys()]) sendBanner(key);
  // Somebody waits for this card: it does not wait for the next picture.
  refresh();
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

function answer(card: string, choiceId: string, { open, choices }: IslandRequest) {
  const choice = choices?.find((candidate) => candidate.id === choiceId);
  if (!open || !choice || sending) return;
  const mine = { card, choice: choiceId };
  sending = mine;
  failed = null;
  schedule();
  const over = (why: typeof failed) => {
    // Another answer may be on its way by now, and is not this one's to end.
    if (sending !== mine) return;
    sending = null;
    failed = why;
    schedule();
  };
  sendAnswer(open, choice).then(
    // Sent, it stays busy until the session itself says that it goes on: only then is it answered.
    (outcome) => { if (outcome !== "sent") over(outcome === "already_answered" ? { card, late: true } : null); },
    () => over({ card, late: false }),
  );
}

function act({ card, action }: Action) {
  if (card === null) {
    if (action === "overview") openAgents();
    else if (action === "newSession") openNewSession();
    else if (action !== "fold") openTarget({ sessionId: action });
    return;
  }
  if (action === "fold" || action === "left") put.add(card);
  else if (action === "open") {
    // The app may have come forward first, and the card with it gone: it is opened all the same.
    if (drawn?.card !== card) return;
    put.add(card);
    openTarget({ sessionId: drawn.is.sessionId, tabId: drawn.is.tabId });
  } else {
    // As things are now, not as they were last drawn: a press on a card that has been replaced since answers nothing.
    refresh();
    if (request?.card !== card) return;
    answer(card, action, request.is);
  }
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
