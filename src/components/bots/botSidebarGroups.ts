import { goesOnByItself, tabNeedsPerson } from "@terminalx/portable/goesOn";
import { useMemo, useRef } from "react";
import { PROJECT_VISIBLE_LIMIT, areRowsExpanded, isHiddenWorkerSession, orderConversations, useExpandedProjectRowsVersion } from "@/components/layout/SessionSidebar";
import { passesSidebarViewFilters } from "@/components/layout/SidebarTitlebar";
import { isFoldOpen } from "@/components/layout/useFold";
import { useAutomationStore } from "@/lib/automations";
import { botFolderKey, botsInOrder, folderOf } from "@/lib/botFolders";
import { botDoing, isDutyRun, splitBotSessions, type BotDoing } from "@/lib/botChats";
import { usageLimitOf, type BotLimit } from "@/lib/botStops";
import { needsYouCount, needsYouTrouble, useNeedsYou, useNeedsYouError } from "@/lib/botItems";
import { useBotStore } from "@/lib/bots";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { useRunsByLead } from "@/lib/orchestration";
import { usePrefs } from "@/lib/prefs";
import { familyHolds, nestWorkers } from "@/lib/runFamily";
import { useSessionStore } from "@/lib/sessions";
import { useSidebarFilter } from "@/lib/sidebarFilter";
import { useSidebarOrder, type SidebarOrder } from "@/lib/sidebarOrder";
import type { SidebarSort } from "@/lib/sidebarView";
import type { Bot, BotFolder } from "@/types/bots";
import type { Run } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";

/** The key a bot's fold and its "Show N more" are remembered under. */
export const botGroupKey = (botId: string) => `bot:${botId}`;
/** The key the fold of a bot's earlier duty runs is remembered under. */
export const botRunsKey = (botId: string) => `bot-runs:${botId}`;

/** A bot's group in the sidebar, as it is drawn: what the rows, the quick-jump numbers and next/previous all go by. */
export interface BotSidebarGroup {
  bot: Bot;
  /** The folder its row is in, and whether that is open: a pinned bot stands above the folders, in none. */
  folder: BotFolder | null;
  folderOpen: boolean;
  /** Its chats in the order they are listed, the home chat first. */
  chats: SessionEntry[];
  /** Those that have a row now: all of them, or the first few and any that is at work, waits or is open. */
  shown: SessionEntry[];
  /** Its duties' runs that ended and ask for nothing, newest first: one line that opens, or they would bury the chats. */
  quietRuns: SessionEntry[];
  quietRunsOpen: boolean;
  /** The runs of its duties that failed and were not followed by another yet. */
  failedRuns: readonly string[];
  /** How many of its other chats ended their last turn in an error that nobody has looked at. */
  failed: number;
  /** How many of its listed sessions work, and how many wait on the person: said on its own row while it is folded. */
  working: number;
  waiting: number;
  /** The workers under each chat that leads a run. */
  workersOf: Record<string, SessionEntry[]>;
  runs: Record<string, Run | null>;
  open: boolean;
  /** Sessions it started that are listed in their projects. */
  started: number;
  doing: BotDoing | null;
  /** The usage limit its agent stopped at, reset or not. */
  limit: BotLimit | null;
  asking: number;
  trouble: string | null;
  /** The open session, when it is in this group. */
  selectedId: string | null;
  /** The bot's own page is open, on no chat in particular. */
  pageOpen: boolean;
}

const NO_WORKERS: Record<string, SessionEntry[]> = {};
const atWork = (session: SessionEntry) => session.tabs.some((tab) => tab.status === "in_progress" || goesOnByItself(tab));
const needsPerson = (session: SessionEntry) => session.tabs.some((tab) => tabNeedsPerson(tab));
/** A turn that ended in an error, until it is read or the next one starts. */
const turnFailed = (session: SessionEntry) => session.tabs.some((tab) => tab.status === "completed" && tab.turnFailed === true);
const inTurn = (session: SessionEntry) => session.tabs.some((tab) => tab.status === "waiting" || tab.status === "in_progress");

type DutyRecords = Pick<ReturnType<typeof useAutomationStore>, "automations" | "runs">;

/** The newest run of each duty among `chats`, when it failed or ran out of time. */
function failedDutyRuns(chats: readonly SessionEntry[], { automations, runs = {} }: Partial<DutyRecords>): string[] {
  const newest = new Map<string, SessionEntry>();
  for (const chat of chats) {
    if (!isDutyRun(chat)) continue;
    const last = newest.get(chat.botDuty!.id);
    if (!last || chat.created > last.created) newest.set(chat.botDuty!.id, chat);
  }
  return [...newest].flatMap(([duty, chat]) => {
    const outcome = runs[duty]?.find((run) => run.sessionId === chat.id)?.status ?? automations?.find((entry) => entry.id === duty)?.lastOutcome;
    return outcome === "failed" || outcome === "timedOut" ? [chat.id] : [];
  });
}

/** The home chat, then the rest as every other list of the sidebar orders them. */
export function orderBotChats(chats: readonly SessionEntry[], sort: SidebarSort, order?: SidebarOrder): SessionEntry[] {
  const home = chats.filter((chat) => chat.bot?.home).sort((a, b) => b.created.localeCompare(a.created));
  return [...home, ...orderConversations(chats.filter((chat) => !chat.bot?.home), null, false, sort, order)];
}

const sameList = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((value, index) => value === b[index]);
function sameWorkers(a: BotSidebarGroup["workersOf"], b: BotSidebarGroup["workersOf"]) {
  const keys = Object.keys(a);
  return a === b || (keys.length === Object.keys(b).length && keys.every((key) => !!b[key] && sameList(a[key], b[key])));
}
function sameGroup(a: BotSidebarGroup, b: BotSidebarGroup): boolean {
  return a.bot === b.bot && a.folder?.id === b.folder?.id && a.folderOpen === b.folderOpen && a.open === b.open && a.working === b.working && a.waiting === b.waiting && a.failed === b.failed && a.started === b.started && a.asking === b.asking && a.trouble === b.trouble
    && a.limit?.resetsAt === b.limit?.resetsAt && a.limit?.tabId === b.limit?.tabId && a.selectedId === b.selectedId && a.pageOpen === b.pageOpen && a.runs === b.runs
    && a.doing?.state === b.doing?.state && a.doing?.what === b.doing?.what && a.doing?.workers === b.doing?.workers
    && a.quietRunsOpen === b.quietRunsOpen && sameList(a.quietRuns, b.quietRuns) && sameList(a.failedRuns, b.failedRuns)
    && sameList(a.chats, b.chats) && sameList(a.shown, b.shown) && sameWorkers(a.workersOf, b.workersOf);
}

/**
 * Every listed bot's group. A group that did not change is the same object as before, so only the bots a change
 * touches are drawn again.
 */
export function useBotSidebarGroups(showWorkerSessions: boolean): BotSidebarGroup[] {
  const { sessions, selectedSessionId, view, selectedBotId } = useSessionStore();
  const { bots, folders } = useBotStore();
  const needs = useNeedsYou();
  const needsError = useNeedsYouError();
  const prefs = usePrefs();
  const order = useSidebarOrder();
  const filter = useSidebarFilter();
  const runs = useRunsByLead(useExperimentalSettings()?.orchestratorRuns === true);
  const { automations, runs: dutyRuns } = useAutomationStore();
  const expandedRows = useExpandedProjectRowsVersion();
  const before = useRef(new Map<string, BotSidebarGroup>());
  return useMemo(() => {
    const split = splitBotSessions(sessions, bots);
    const next = new Map<string, BotSidebarGroup>();
    for (const bot of botsInOrder(bots, folders)) {
      const folder = bot.pinned ? null : folderOf(bot, folders);
      const own = (split.own.get(bot.id) ?? []).filter((session) => filter.shows(session.id) && (session.bot?.home === true || passesSidebarViewFilters(session, prefs, selectedSessionId)));
      const acting = split.acting.get(bot.id) ?? [];
      const nested = own.some((session) => session.runWorker) ? nestWorkers(own, runs) : { top: own, workersOf: NO_WORKERS };
      const ordered = orderBotChats(nested.top, prefs.sidebarSort, order);
      const failedRuns = failedDutyRuns(ordered, { automations, runs: dutyRuns });
      const quietRunsOpen = filter.active || isFoldOpen(prefs.sidebarSections, botRunsKey(bot.id), false);
      const holds = (chat: SessionEntry) => chat.id === selectedSessionId || familyHolds(nested.workersOf, chat.id, selectedSessionId);
      // One that runs, waits, failed, is pinned or leads a run at work has a row like any chat, and so has the open one
      // while the line is closed.
      const quiet = (chat: SessionEntry) => isDutyRun(chat) && !chat.pinned && !inTurn(chat) && !turnFailed(chat) && !failedRuns.includes(chat.id)
        && !(nested.workersOf[chat.id] ?? []).some(inTurn) && (quietRunsOpen || !holds(chat));
      const chats = ordered.filter((chat) => !quiet(chat));
      const quietRuns = ordered.filter(quiet);
      const selectedId = own.some((session) => session.id === selectedSessionId) ? selectedSessionId : null;
      const pageOpen = view === "bot" && !selectedSessionId && selectedBotId === bot.id;
      const asking = needsYouCount(needs, bot.id);
      const busy = asking > 0 || own.some(inTurn);
      const whole = filter.active || areRowsExpanded(botGroupKey(bot.id));
      const group: BotSidebarGroup = {
        bot,
        folder,
        folderOpen: !folder || filter.active || isFoldOpen(prefs.sidebarSections, botFolderKey(folder.id), true),
        chats,
        shown: whole ? chats : chats.filter((chat, index) => index < PROJECT_VISIBLE_LIMIT || inTurn(chat) || turnFailed(chat) || holds(chat)),
        quietRuns,
        quietRunsOpen,
        failedRuns,
        failed: own.filter((session) => turnFailed(session) && !failedRuns.includes(session.id)).length,
        working: own.filter(atWork).length,
        waiting: own.filter(needsPerson).length,
        workersOf: nested.workersOf,
        runs,
        open: filter.active || isFoldOpen(prefs.sidebarSections, botGroupKey(bot.id), busy || pageOpen || selectedId !== null),
        started: acting.filter((session) => !split.under.has(session.id) && (showWorkerSessions || !isHiddenWorkerSession(session))).length,
        doing: bot.paused ? null : botDoing(acting, bot.id),
        limit: usageLimitOf(acting),
        asking,
        trouble: needsYouTrouble(needs, needsError, bot.id),
        selectedId,
        pageOpen,
      };
      const last = before.current.get(bot.id);
      next.set(bot.id, last && sameGroup(last, group) ? last : group);
    }
    before.current = next;
    return [...next.values()];
  }, [sessions, selectedSessionId, view, selectedBotId, bots, folders, needs, needsError, prefs, order, filter, showWorkerSessions, runs, automations, dutyRuns, expandedRows]);
}

/**
 * Give each session of the drawn Bots section its place, from top to bottom: `push` gets every one, and whether its row
 * is on screen, so quick jump and next/previous follow the rows as they are drawn.
 */
export function placeBotSessions(groups: readonly BotSidebarGroup[], sectionOpen: boolean, push: (id: string, drawn: boolean) => void) {
  for (const group of groups) {
    const shown = new Set(group.shown);
    const place = (session: SessionEntry, drawn: boolean) => {
      push(session.id, drawn);
      // A worker has its place under its lead and, as in a project, no number.
      for (const worker of group.workersOf[session.id] ?? []) place(worker, false);
    };
    const open = sectionOpen && group.folderOpen && group.open;
    for (const chat of group.chats) place(chat, open && shown.has(chat));
    for (const run of group.quietRuns) place(run, open && group.quietRunsOpen);
  }
}

/** The folds that hide session `id` in the Bots section, if it is listed there: opening it unfolds them. */
export function botFoldsHolding(groups: readonly BotSidebarGroup[], id: string): string[] {
  const group = groups.find((entry) => entry.selectedId === id);
  return group ? ["list:bots", ...(group.folder ? [botFolderKey(group.folder.id)] : []), botGroupKey(group.bot.id)] : [];
}
