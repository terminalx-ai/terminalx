import {
  MANUAL_STATUSES,
  MANUAL_STATUS_LABELS,
  normalizeManualStatus,
  type ManualStatus,
} from "@terminalx/portable/manualStatus";
import { pipelineGroup, pipelineListHeadline, type PipelineFacts } from "@terminalx/portable/pipelineSummary";
import { asideFamilies, readAside } from "@terminalx/portable/setAside";
import { tabEndUnread } from "@terminalx/portable/goesOn";
import { SESSION_STATUSES, sessionStatus, statusText, type AgentActivity, type SessionStatusInput, type StatusDescription, type StatusTab } from "@terminalx/portable/sessionStatus";
import { isPlaceholderBranch } from "@terminalx/portable/worktreeNames";
import { conversationLabel, providerName, tabTitle } from "./conversations";
import { rowFacts, tabAsks } from "./goes-on";
import type { SessionBot, SessionSummary } from "./host-api";
import type { CloudWorkspaceItem } from "../cloud/api";

/** What a chat asks of the reader: an answer, patience, or nothing. The session's tab strip marks its tabs by it. */
export type ChatState = "needs" | "working" | "done";

/**
 * A row's mark, as 22.04 draws it: a spinner, an amber question mark or
 * shield, a green tick, a red triangle, or a grey ring. Which one follows the
 * shared rule the row's status came from, never the words alone: three rules
 * read "Needs approval".
 */
export type RowMark = "working" | "answer" | "approval" | "done" | "failed" | "idle";

/** A row's status: the shared rule the desktop sidebar shows, the mark the phone draws for it, and the words it reads. */
export interface RowStatus {
  status: StatusDescription;
  mark: RowMark;
  /** The sidebar's label (with the PR it is about), except that a question reads "Needs your answer". */
  words: string;
}

/** The rules that wait on the person: an answer, an approval, or a tab waiting with nothing more said. */
const NEEDS_YOU = new Set(["needs_answer", "needs_permission", "review_plan", "needs_attention"]);
/** Priority order of `SESSION_STATUSES` hoisted once so `chatRow()` picks the most urgent tab in O(1). */
const STATUS_RANK = new Map(SESSION_STATUSES.map((rule, index) => [rule.id, index]));
const MARKS: Record<string, RowMark> = {
  needs_answer: "answer", needs_attention: "answer",
  needs_permission: "approval", review_plan: "approval",
  setup_failed: "failed", turn_failed: "failed", merge_conflict: "failed", checks_failing: "failed",
  merged: "done", ready_to_merge: "done", in_merge_queue: "done",
};

export function rowStatus(status: StatusDescription): RowStatus {
  const cached = status.pr == null ? BASE_ROW_STATUS.get(status) : undefined;
  if (cached) return cached;
  const mark = MARKS[status.id] ?? (status.icon === "working" ? "working" : "idle");
  return { status, mark, words: status.id === "needs_answer" ? "Needs your answer" : statusText(status) };
}

const BASE_ROW_STATUS = new Map<StatusDescription, RowStatus>(
  SESSION_STATUSES.map((status) => {
    const mark = MARKS[status.id] ?? (status.icon === "working" ? "working" : "idle");
    const words = status.id === "needs_answer" ? "Needs your answer" : statusText(status);
    return [status, Object.freeze({ status, mark, words })];
  }),
);
const COMPLETED_IDLE_TAB_ROW_STATUS = new Map<StatusDescription, RowStatus>(
  SESSION_STATUSES.flatMap((status) => {
    const base = BASE_ROW_STATUS.get(status)!;
    return base.mark === "idle"
      ? [[status, Object.freeze({ status: base.status, mark: "done" as RowMark, words: base.words })]]
      : [];
  }),
);

/** The mark for a pipeline's own state, as `MARKS` has it for a session's. */
function pipelineMark(pipeline: PipelineFacts): RowMark {
  const group = pipelineGroup(pipeline);
  if (pipeline.state === "merged" || pipeline.state === "readyToMerge") return "done";
  if (group === "needs") return pipeline.reason?.kind === "checksFailed" ? "failed" : "answer";
  return group === "working" ? "working" : "idle";
}

/**
 * A session's row status: its agent's while one waits on the person, else what
 * its Autopilot pipeline is at, as the desktop's Overview says it.
 */
function sessionRowStatus(session: SessionSummary): RowStatus {
  const row = rowStatus(sessionStatus(rowFacts(session)));
  const { pipeline } = session;
  if (!pipeline || needsYou(row.status) || row.status.id === "setup_failed") return row;
  const tabs = session.tabs ?? [];
  const activeTurn = tabs.some((tab) => tabAsks(tab) === "working")
    && !tabs.some((tab) => tabAsks(tab) === "needs");
  if (activeTurn && pipelineGroup(pipeline) === "needs") return row;
  const { label } = pipelineListHeadline(pipeline);
  return { status: row.status, mark: pipelineMark(pipeline), words: pipeline.pr ? `${label} · PR #${pipeline.pr.number}` : label };
}

/** Whether a status waits on the person: what the "Needs you" section and filter hold. */
export const needsYou = (status: StatusDescription) => NEEDS_YOU.has(status.id);

/** One of a session's tabs, as its row lists them when it opens in place. */
export interface TabRow { id: string; name: string; status: RowStatus; /** Last activity, in ms; 0 when unknown. */ time: number }

/** Live runtime sidebar status groups matching desktop (`src/lib/sidebarView.ts`) in priority order. */
export const LIVE_STATUS_GROUPS = ["needs_attention", "running", "unread", "idle"] as const;
export type LiveStatusGroup = (typeof LIVE_STATUS_GROUPS)[number];

export const LIVE_STATUS_LABELS: Record<LiveStatusGroup, string> = {
  needs_attention: "Needs you",
  running: "Running",
  unread: "Unread",
  idle: "Idle",
};

export type LiveStatusFilter = "all" | LiveStatusGroup;
export const LIVE_STATUS_FILTERS: readonly { id: LiveStatusFilter; label: string }[] = [
  { id: "all", label: "All" },
  ...LIVE_STATUS_GROUPS.map((id) => ({ id, label: LIVE_STATUS_LABELS[id] })),
];

export const LIVE_STATUS_SECTION_PREFIX = "live-status:";

// A failed turn nobody has looked at is an unread one, as on the desktop.
const LIVE_ACTIVITY_GROUP: Partial<Record<AgentActivity, "needs_attention" | "running">> = {
  needs_permission: "needs_attention",
  needs_answer: "needs_attention",
  review_plan: "needs_attention",
  setup_failed: "needs_attention",
  setting_up: "running",
  stopping: "running",
  background: "running",
};

/**
 * Classify a session into desktop's 4 live runtime status groups:
 * Needs attention → Running → Unread → Idle (`src/lib/sidebarView.ts#sidebarStatusOf`).
 * Its Autopilot pipeline moves it between them as it does there.
 */
function liveStatusOfWithUnread(session: SessionSummary, unreadOverride?: boolean): LiveStatusGroup {
  const tabs = session.tabs ?? [];
  const statusTabs = session.rowStatus ? rowFacts(session).tabs ?? [] : [];
  const pipeline = session.pipeline ? pipelineGroup(session.pipeline) : null;
  let activeTurn = false;
  let running = pipeline === "working";

  for (let i = 0; i < tabs.length; i += 1) {
    const asks = tabAsks(tabs[i]!);
    if (asks === "needs") return "needs_attention";
    if (asks === "working") {
      activeTurn = true;
      running = true;
    }
  }

  for (let i = 0; i < statusTabs.length; i += 1) {
    const tab = statusTabs[i]!;
    if (tabs.length > 0) {
      if (tab.status === "waiting") continue;
      if (tab.status === "in_progress" && !activeTurn) continue;
    }
    const activityGroup = tab.activity ? LIVE_ACTIVITY_GROUP[tab.activity] : null;
    if ((tabs.length === 0 && tab.status === "waiting") || activityGroup === "needs_attention") {
      return "needs_attention";
    }
    if (tabs.length === 0 && tab.status === "in_progress") {
      activeTurn = true;
      running = true;
    } else if (activityGroup === "running") {
      running = true;
    }
  }

  if (activeTurn) return "running";
  if (pipeline === "needs") return "needs_attention";
  if (running) return "running";
  const isUnread = unreadOverride !== undefined ? unreadOverride : visibleSessionTabs(session).some(tabUnread);
  if (isUnread) return "unread";
  return "idle";
}

export function liveStatusOf(session: SessionSummary): LiveStatusGroup {
  return liveStatusOfWithUnread(session);
}

/** One session in the list. */
export interface ChatRow {
  key: string;
  session: SessionSummary;
  /** The conversation a tap opens: the one waiting on the reader, else the one working, else the first. */
  tabId: string;
  /** The session's title, as the Mac names it: line 1 of the row, never cut for the branch. */
  title: string;
  /** What the Mac's project list calls the row: its branch, or its title when the branch has no real name. */
  name: string;
  /** Whether `name` is a branch. */
  branched: boolean;
  /** The branch, as line 3 of the row shows it; null for a quick chat or a drawn worktree name. */
  branch: string | null;
  /** The status the desktop sidebar shows for the session: its most urgent tab wins. */
  status: RowStatus;
  /** Desktop live runtime status group: Needs attention → Running → Unread → Idle. */
  liveStatus: LiveStatusGroup;
  /** Whether any tab is unread (marked unread or completed turn not yet seen). */
  unread: boolean;
  /** Whether it waits on the person for an answer or an approval. */
  needsYou: boolean;
  /** Pinned on the Mac (#1403); an older Mac sends nothing, which is not pinned. */
  pinned: boolean;
  /** Its place in the Mac's Pinned group while the sidebar is in its custom order; null otherwise. */
  pinnedRank: number | null;
  /** Whether the session is archived on the Mac (PRO-629); absent from older Macs means active. */
  archived: boolean;
  /** Put aside until later, by the desktop's rule: a chat that wants the person never is. */
  aside: boolean;
  /** Manual workflow status (`backlog`..`canceled`), or `null` when absent from older Macs. */
  manualStatus: ManualStatus | null;
  /** The bot the session works for, with the words that say how; null for any other session. */
  bot: RowBot | null;
  tabs: TabRow[];
  /** Last activity, in ms; 0 when unknown. */
  time: number;
}

/** The bot a row names, as the desktop sidebar's mark says it (`useStartedByBot` in `src/components/bots/BotRowMarks.tsx`). */
export interface RowBot extends SessionBot { label: string }

function rowBot(bot: SessionSummary["bot"]): RowBot | null {
  const name = typeof bot?.name === "string" ? bot.name.trim() : "";
  if (!bot || !name) return null;
  return { ...bot, name, label: bot.chat ? `Chat of ${name}` : `Started by ${name}` };
}

export interface ProjectGroup { project: string; rows: ChatRow[]; latest: number }

export const QUICK_CHATS = "Quick chats";

type SummaryTab = SessionSummary["tabs"][number];

/** A conversation the reader has not seen since it finished or failed, or one they marked unread on the Mac (PRO-179). */
export const tabUnread = (tab: SummaryTab) => !!tab.markedUnread || tabEndUnread(tab);

export const isQuick = (session: SessionSummary) => session.kind === "quick" || (session.kind == null && session.project === QUICK_CHATS);
const parsedTime = (value?: string) => { const time = value ? Date.parse(value) : NaN; return Number.isFinite(time) ? time : 0; };

/** A row's name by the Mac's rule: its branch, unless that is only a drawn worktree name. An older Mac sends no branch; its worktree's name stands in. */
export function rowName(session: SessionSummary, title: string): { name: string; branched: boolean } {
  if (isQuick(session)) return { name: title, branched: false };
  const branch = session.branch === undefined ? session.worktree || null : session.branch;
  return branch && !isPlaceholderBranch(branch) ? { name: branch, branched: true } : { name: title, branched: false };
}

/**
 * The session's display title, matching desktop `conversationTitle`
 * (`src/lib/sessions.ts`): multi-tab sessions use `session.title`, while
 * single-tab sessions prefer the tab's title over a stale/placeholder session
 * title so desktop and mobile show the same title and never substitute the branch.
 */
function sessionDisplayTitleForVisible(session: SessionSummary, visibleTabs: SummaryTab[], fallback = "Untitled chat"): string {
  const own = session.title?.trim() ?? "";
  if (visibleTabs.length > 1 && own) return own;
  const singleTab = visibleTabs[0] ?? session.tabs[0];
  const singleTitle = singleTab?.title?.trim() ?? "";
  if (singleTitle) return singleTitle;
  if (own) return own;
  if (singleTab) return conversationLabel(singleTab, visibleTabs.length ? visibleTabs : session.tabs);
  return fallback;
}

export function sessionDisplayTitle(session: SessionSummary, fallback = "Untitled chat"): string {
  return sessionDisplayTitleForVisible(session, visibleSessionTabs(session), fallback);
}

/**
 * A tab alone: only its agent's state, as the rules read one tab with nothing
 * about the branch. A tab whose turn has finished shows Done's tick (22.04),
 * where the rules, which read the branch for that, would leave it idle.
 */
function tabRowStatusFromDescription(statusDesc: StatusDescription, fact: StatusTab): RowStatus {
  if (fact.status === "completed") {
    const done = COMPLETED_IDLE_TAB_ROW_STATUS.get(statusDesc);
    if (done) return done;
  }
  const status = rowStatus(statusDesc);
  return status.mark === "idle" && fact.status === "completed" ? { ...status, mark: "done" } : status;
}

const LEGACY_SWARM_HANDLE_RE = /^@[a-z0-9][a-z0-9_-]*$/i;

/**
 * True for a tab opened by Swarm Mode for a worker (`@worker-1`, `@t3-orca-ux`, …).
 * Mirrors desktop `isSwarmWorkerTab` (`src/lib/tabFront.ts`): checks `tab.swarmWorker`
 * plus legacy `@handle` worker tabs when the session has other tabs.
 */
export function isSwarmWorkerSummaryTab(
  tab: SummaryTab,
  session: Pick<SessionSummary, "tabs">,
): boolean {
  if (tab.swarmWorker?.trim()) return true;
  if (session.tabs.length > 1) {
    const title = tab.title?.trim();
    if (title && title.charCodeAt(0) === 64 && LEGACY_SWARM_HANDLE_RE.test(title)) return true;
  }
  return false;
}

function hasSwarmWorkerTab(session: Pick<SessionSummary, "tabs">): boolean {
  const tabs = session.tabs;
  if (tabs.length <= 1) return false;
  for (let i = 0; i < tabs.length; i += 1) {
    if (isSwarmWorkerSummaryTab(tabs[i]!, session)) return true;
  }
  return false;
}

/**
 * Non-swarm tabs of a session for the Sessions list expansion and tab strip.
 * Keeps `selectedTabId` visible if the user explicitly opened a swarm worker tab,
 * and falls back to all tabs if every tab is a worker tab.
 */
export function visibleSessionTabs(
  session: Pick<SessionSummary, "tabs">,
  selectedTabId?: string,
): SummaryTab[] {
  const visible = session.tabs.filter(
    (tab) => tab.id === selectedTabId || !isSwarmWorkerSummaryTab(tab, session),
  );
  return visible.length > 0 ? visible : [...session.tabs];
}

/** The ids of the sessions that are put aside now, with those that they started. */
export function sessionsAside(sessions: readonly SessionSummary[], now: number): ReadonlySet<string> {
  const families = asideFamilies(sessions, (session) => session.parentId);
  return readAside(families, now, (session) => rowFacts(session, now), (session) => (session.pipeline ? { group: pipelineGroup(session.pipeline) } : null)).aside;
}

function chatRow(session: SessionSummary, aside: boolean): ChatRow {
  const status = sessionRowStatus(session);
  const allTabs = session.tabs;
  const visibleTabs = hasSwarmWorkerTab(session) ? visibleSessionTabs(session) : allTabs;
  const sent = rowFacts(session).tabs;
  const hasSent = !!sent && sent.length === allTabs.length;
  const sameTabs = visibleTabs.length === allTabs.length;
  const factById = hasSent && !sameTabs ? new Map(allTabs.map((tab, index) => [tab.id, sent[index]])) : null;
  const singleTabArg: [StatusTab] = [{ status: "idle" }];
  const singleTabInput: SessionStatusInput = { tabs: singleTabArg };
  const sessionTime = parsedTime(session.modified);
  const tabs: TabRow[] = new Array(visibleTabs.length);
  // The tab a tap opens: the most urgent visible tab by the same rules, else the first visible tab.
  let firstTabId = visibleTabs[0]?.id ?? allTabs[0]?.id ?? "";
  let bestRank = Infinity;
  let unread = false;
  for (let i = 0; i < visibleTabs.length; i += 1) {
    const tab = visibleTabs[i]!;
    const fact = hasSent
      ? (sameTabs ? sent[i]! : (factById!.get(tab.id) ?? { status: tab.status }))
      : { status: tab.status };
    singleTabArg[0] = fact;
    const statusDesc = sessionStatus(singleTabInput);
    const rank = STATUS_RANK.get(statusDesc.id) ?? SESSION_STATUSES.length;
    if (rank < bestRank) {
      bestRank = rank;
      firstTabId = tab.id;
    }
    if (!unread && tabUnread(tab)) unread = true;
    const ownTitle = tabTitle(tab);
    const name = ownTitle && ownTitle !== providerName(tab.harness)
      ? ownTitle
      : conversationLabel(tab, visibleTabs);
    tabs[i] = {
      id: tab.id,
      name,
      status: tabRowStatusFromDescription(statusDesc, fact),
      time: tab.modified === session.modified ? sessionTime : parsedTime(tab.modified),
    };
  }
  const title = sessionDisplayTitleForVisible(session, visibleTabs);
  const named = rowName(session, title);
  const liveStatus = liveStatusOfWithUnread(session, unread);
  return {
    key: session.id,
    session,
    tabId: firstTabId,
    title,
    ...named,
    branch: named.branched ? named.name : null,
    status,
    liveStatus,
    unread,
    needsYou: needsYou(status.status) || (liveStatus === "needs_attention" && !!session.pipeline && pipelineGroup(session.pipeline) === "needs"),
    pinned: session.pinned === true,
    pinnedRank: session.pinned === true && typeof session.pinnedRank === "number" && Number.isFinite(session.pinnedRank) ? session.pinnedRank : null,
    archived: session.archived === true,
    aside,
    manualStatus: session.manualStatus != null ? normalizeManualStatus(session.manualStatus) : null,
    bot: rowBot(session.bot),
    tabs,
    time: sessionTime,
  };
}

function matches(session: SessionSummary, words: string[]): boolean {
  if (!words.length) return true;
  const value = [session.title, session.branch, session.project, session.worktree, session.issueRef, session.bot?.name, session.lastPrompt, session.lastReply,
    ...session.tabs.map((tab) => conversationLabel(tab, session.tabs))].join(" ").toLowerCase();
  return words.every((word) => value.includes(word));
}

/** Every session with a conversation to open, those waiting on the person first, then by last activity. */
export function chatRows(sessions: SessionSummary[], query = "", now = Date.now()): ChatRow[] {
  const aside = sessionsAside(sessions, now);
  const trimmed = query.trim();
  const words = trimmed ? trimmed.toLowerCase().split(/\s+/) : [];
  const rows: ChatRow[] = [];
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    if (session.tabs.length > 0 && matches(session, words)) {
      rows.push(chatRow(session, aside.has(session.id)));
    }
  }
  rows.sort((left, right) => Number(right.needsYou) - Number(left.needsYou) || right.time - left.time);
  return rows;
}

/** The sessions by project: the most recently active project first, quick chats last. */
export function projectGroups(rows: ChatRow[]): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  for (const row of rows) {
    const project = isQuick(row.session) ? QUICK_CHATS : row.session.project || "Other";
    const group = groups.get(project) ?? { project, rows: [], latest: 0 };
    group.rows.push(row);
    group.latest = Math.max(group.latest, row.time);
    groups.set(project, group);
  }
  return [...groups.values()].sort((left, right) => Number(left.project === QUICK_CHATS) - Number(right.project === QUICK_CHATS) || right.latest - left.latest);
}

/** The list's filters: every session, those waiting on the person, those whose agent works. */
export type ListFilter = "all" | "needs" | "working";
export const LIST_FILTERS: readonly { id: ListFilter; label: string }[] = [{ id: "all", label: "All" }, { id: "needs", label: "Needs you" }, { id: "working", label: "Working" }];

/** Extended list filters including Archived sessions (PRO-629). */
export type SessionListFilter = ListFilter | "archived";
export const SESSION_LIST_FILTERS: readonly { id: SessionListFilter; label: string }[] = [
  ...LIST_FILTERS,
  { id: "archived", label: "Archived" },
];

/** Filter choice for manual workflow status (`backlog`..`canceled`, or `"all"`). */
export type ManualStatusFilter = "all" | ManualStatus;
export const MANUAL_STATUS_FILTERS: readonly { id: ManualStatusFilter; label: string }[] = [
  { id: "all", label: "All statuses" },
  ...MANUAL_STATUSES.map((id) => ({ id, label: MANUAL_STATUS_LABELS[id] })),
];

/** The Archived section's key. */
export const ARCHIVED_SECTION = "archived";

/** Non-archived sessions. */
export function activeRows(rows: ChatRow[]): ChatRow[] {
  return rows.filter((row) => !row.archived);
}

/** Archived sessions only. */
export function archivedRows(rows: ChatRow[]): ChatRow[] {
  return rows.filter((row) => row.archived);
}

/** Normalized manual workflow status for a row (older hosts without `manualStatus` default to `"backlog"`). */
export function rowManualStatus(row: ChatRow): ManualStatus {
  return normalizeManualStatus(row.manualStatus);
}

/** Filter rows by manual workflow status (`"all"` returns all rows). */
export function filterRowsByManualStatus(rows: ChatRow[], filter: ManualStatusFilter): ChatRow[] {
  if (filter === "all") return rows;
  return rows.filter((row) => rowManualStatus(row) === filter);
}

const inFilter = (row: ChatRow, filter: SessionListFilter) => {
  if (filter === "archived") return row.archived;
  if (row.archived) return false;
  return filter === "all" || (filter === "needs" ? row.needsYou : row.status.mark === "working");
};

export function filterCounts(rows: ChatRow[]): Record<ListFilter, number> {
  const active = activeRows(rows);
  return { all: active.length, needs: active.filter((row) => inFilter(row, "needs")).length, working: active.filter((row) => inFilter(row, "working")).length };
}

/** Counts across all filters including Archived (PRO-629). */
export function sessionFilterCounts(rows: ChatRow[]): Record<SessionListFilter, number> {
  const base = filterCounts(rows);
  return { ...base, archived: archivedRows(rows).length };
}

/** Filter rows by live runtime status group (`"all"` returns all rows). */
export function filterRowsByLiveStatus(rows: ChatRow[], filter: LiveStatusFilter): ChatRow[] {
  if (filter === "all") return rows;
  return rows.filter((row) => row.liveStatus === filter);
}

/** Count rows in each live runtime status group (`needs_attention`..`idle`). Excludes archived by default. */
export function liveStatusCounts(
  rows: ChatRow[],
  options: { includeArchived?: boolean } = {},
): Record<LiveStatusGroup, number> {
  const counts: Record<LiveStatusGroup, number> = {
    needs_attention: 0,
    running: 0,
    unread: 0,
    idle: 0,
  };
  const pool = options.includeArchived ? rows : activeRows(rows);
  for (const row of pool) {
    counts[row.liveStatus] += 1;
  }
  return counts;
}

/** Group rows by live runtime status in desktop priority order (`Needs attention` → `Running` → `Unread` → `Idle`). */
export function liveStatusSections(
  rows: ChatRow[],
  options: { includeEmpty?: boolean; includeArchived?: boolean } = {},
): RowSection[] {
  const pool = options.includeArchived ? rows : activeRows(rows);
  const buckets = new Map<LiveStatusGroup, ChatRow[]>(LIVE_STATUS_GROUPS.map((status) => [status, []]));
  for (const row of pool) {
    buckets.get(row.liveStatus)!.push(row);
  }
  const sections: RowSection[] = [];
  for (const status of LIVE_STATUS_GROUPS) {
    const data = buckets.get(status)!;
    if (data.length || options.includeEmpty) {
      sections.push({ key: `${LIVE_STATUS_SECTION_PREFIX}${status}`, title: LIVE_STATUS_LABELS[status], data });
    }
  }
  return sections;
}

/** Extract the live status group id from a `liveStatusSections` section key, if applicable. */
export function liveStatusFromSectionKey(key: string): LiveStatusGroup | null {
  if (!key.startsWith(LIVE_STATUS_SECTION_PREFIX)) return null;
  const candidate = key.slice(LIVE_STATUS_SECTION_PREFIX.length) as LiveStatusGroup;
  return (LIVE_STATUS_GROUPS as readonly string[]).includes(candidate) ? candidate : null;
}

/** Count rows in each manual workflow status (`backlog`..`canceled`). Excludes archived by default. */
export function manualStatusCounts(
  rows: ChatRow[],
  options: { includeArchived?: boolean } = {},
): Record<ManualStatus, number> {
  const counts: Record<ManualStatus, number> = {
    backlog: 0,
    in_progress: 0,
    in_review: 0,
    done: 0,
    canceled: 0,
  };
  const pool = options.includeArchived ? rows : activeRows(rows);
  for (const row of pool) {
    counts[rowManualStatus(row)] += 1;
  }
  return counts;
}

/** Group rows by manual workflow status in canonical workflow order (`backlog` → `canceled`). */
export function manualStatusSections(
  rows: ChatRow[],
  options: { includeEmpty?: boolean; includeArchived?: boolean } = {},
): RowSection[] {
  const pool = options.includeArchived ? rows : activeRows(rows);
  const buckets = new Map<ManualStatus, ChatRow[]>(MANUAL_STATUSES.map((status) => [status, []]));
  for (const row of pool) {
    buckets.get(rowManualStatus(row))!.push(row);
  }
  const sections: RowSection[] = [];
  for (const status of MANUAL_STATUSES) {
    const data = buckets.get(status)!;
    if (data.length || options.includeEmpty) {
      sections.push({ key: `status:${status}`, title: MANUAL_STATUS_LABELS[status], data });
    }
  }
  return sections;
}

/** A run of rows under a heading; an empty title has none. */
export interface RowSection<Row = ChatRow> { key: string; title: string; data: Row[] }

/** The key of the section at the end of the whole list with what is put aside. */
export const ASIDE_SECTION = "set-aside";

/** The Pinned section's key: the screen draws its header with a pin. */
export const PINNED_SECTION = "pinned";

/**
 * The Pinned section's order, as the Mac's Pinned group has it: its custom
 * order while the sidebar is in one (rows the Mac has not placed yet first,
 * newest first, as it places them), else the newest activity first.
 */
export function pinnedOrder(rows: ChatRow[]): ChatRow[] {
  const custom = rows.some((row) => row.pinnedRank !== null);
  return [...rows].sort((left, right) => custom
    ? (left.pinnedRank ?? -1) - (right.pinnedRank ?? -1) || right.time - left.time
    : right.time - left.time);
}

export interface ListSectionsOptions {
  /** Restrict rows to a specific live runtime status group (defaults to `"all"`). */
  liveStatus?: LiveStatusFilter;
  /** Restrict rows to a specific manual workflow status (defaults to `"all"`). */
  manualStatus?: ManualStatusFilter;
  /** Group rows by live runtime status (`"status"`), manual status, or project (default `"project"`). */
  groupBy?: "project" | "status" | "manualStatus";
}

/**
 * The list as 22.04 lays it out. Under All, what waits on the person comes
 * first in its own section, across projects; then what the Mac pinned, out
 * of its project as on the Mac's sidebar (#1403); and the rest stay by
 * project. A pinned session waiting on the person is in "Needs you" only, so
 * no session is listed twice. "Needs you" is that section alone; "Working"
 * and a search keep their rows by project, pinned ones among them.
 * Under `groupBy: "status"`, sessions group into desktop's 4 live runtime
 * status groups: Needs attention → Running → Unread → Idle.
 * What is put aside stands folded at the end of the whole list, as in the
 * desktop's sidebar; a filter or a search still finds it at its own place.
 * Under "archived", only archived sessions are shown. Active filters always
 * exclude archived sessions.
 */
export function listSections(
  rows: ChatRow[],
  filter: SessionListFilter,
  searching = false,
  options?: ListSectionsOptions,
): RowSection[] {
  const whole = filter === "all" && !searching && (options?.liveStatus ?? "all") === "all" && (options?.manualStatus ?? "all") === "all";
  const aside = whole ? rows.filter((row) => row.aside && !row.archived) : [];
  if (!aside.length) return placedSections(rows, filter, searching, options);
  return [...placedSections(rows.filter((row) => !row.aside), filter, searching, options), { key: ASIDE_SECTION, title: "Set aside", data: aside }];
}

function placedSections(rows: ChatRow[], filter: SessionListFilter, searching: boolean, options?: ListSectionsOptions): RowSection[] {
  const byFilter = rows.filter((row) => inFilter(row, filter));
  const byLive = options?.liveStatus ? filterRowsByLiveStatus(byFilter, options.liveStatus) : byFilter;
  const shown = options?.manualStatus ? filterRowsByManualStatus(byLive, options.manualStatus) : byLive;
  if (filter === "archived") {
    if (!shown.length) return [];
    if (options?.groupBy === "status") {
      return liveStatusSections(shown, { includeArchived: true });
    }
    if (options?.groupBy === "manualStatus") {
      return manualStatusSections(shown, { includeArchived: true });
    }
    return projectGroups(shown).map((group) => ({ key: `${ARCHIVED_SECTION}:${group.project}`, title: group.project, data: group.rows }));
  }
  if (options?.groupBy === "status") {
    return liveStatusSections(shown, { includeArchived: false });
  }
  if (options?.groupBy === "manualStatus") {
    return manualStatusSections(shown, { includeArchived: false });
  }
  if (filter === "needs") return shown.length ? [{ key: "needs", title: "", data: shown }] : [];
  const all = filter === "all";
  const waiting = all ? shown.filter((row) => row.needsYou) : [];
  const pinned = all && !searching ? pinnedOrder(shown.filter((row) => !row.needsYou && row.pinned)) : [];
  const rest = all ? shown.filter((row) => !row.needsYou && !(row.pinned && !searching)) : shown;
  return [
    ...(waiting.length ? [{ key: "needs", title: "Needs you", data: waiting }] : []),
    ...(pinned.length ? [{ key: PINNED_SECTION, title: "Pinned", data: pinned }] : []),
    ...projectGroups(rest).map((group) => ({ key: `project:${group.project}`, title: group.project, data: group.rows })),
  ];
}

/** A cloud workspace of a project the Mac pinned, as the Pinned section lists it beside the Mac's own sessions. */
export interface CloudPinRow {
  kind: "cloud";
  key: string;
  orgId: string;
  /** The pinned project's repository identity, as the Mac names it. */
  identity: string;
  item: CloudWorkspaceItem;
  title: string;
  /** Last activity, in ms; 0 when unknown. */
  time: number;
}

export type ListRow = ChatRow | CloudPinRow;
export const isCloudRow = (row: ListRow): row is CloudPinRow => "kind" in row && row.kind === "cloud";

/**
 * The sections with the pinned cloud workspaces added to Pinned (#1403),
 * which is made for them after "Needs you" when nothing of the Mac's own is
 * pinned. In the Mac's custom order its own sessions keep their places and
 * the cloud ones follow; otherwise all go by their latest activity. Only the
 * All list, out of a search, has a Pinned section.
 */
export function withPinnedCloud(sections: RowSection[], cloud: CloudPinRow[], filter: SessionListFilter, searching = false): RowSection<ListRow>[] {
  if (filter !== "all" || searching || !cloud.length) return sections;
  const byTime = [...cloud].sort((left, right) => right.time - left.time);
  const at = sections.findIndex((section) => section.key === PINNED_SECTION);
  if (at < 0) {
    const after = sections[0]?.key === "needs" ? 1 : 0;
    return [...sections.slice(0, after), { key: PINNED_SECTION, title: "Pinned", data: byTime }, ...sections.slice(after)];
  }
  const own = sections[at].data;
  const custom = own.some((row) => row.pinnedRank !== null);
  const data: ListRow[] = custom ? [...own, ...byTime] : [...own, ...byTime].sort((left, right) => right.time - left.time);
  return sections.map((section, index) => index === at ? { ...section, data } : section);
}

const WEEKDAY_SHORT_FMT = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const MONTH_DAY_FMT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const SHORT_DATE_FMT = new Intl.DateTimeFormat(undefined, { year: "2-digit", month: "numeric", day: "numeric" });
const SPOKEN_DATE_FMT = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });

/** When, as a chat list says it: "now", "5m", "3h", a weekday, then a date. */
export function shortTime(time: number, now = Date.now()): string {
  if (!time) return "";
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const date = new Date(time);
  if (hours < 24 * 6) return WEEKDAY_SHORT_FMT.format(date);
  if (date.getFullYear() === new Date(now).getFullYear()) return MONTH_DAY_FMT.format(date);
  return SHORT_DATE_FMT.format(date);
}

/**
 * When, said after a status where there is room (the Cloud list, 22.06):
 * as `shortTime` within the day, then "2 days ago" for the week, then the date.
 */
export function agoTime(time: number, now = Date.now()): string {
  if (!time) return "";
  const days = Math.floor((now - time) / 86_400_000);
  if (days < 1 || days >= 7) return shortTime(time, now);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/** When, as VoiceOver should say it: "active now", "active 5 minutes ago", then the day. */
export function spokenTime(time: number, now = Date.now()): string {
  if (!time) return "";
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return "active now";
  if (minutes < 60) return `active ${minutes} ${minutes === 1 ? "minute" : "minutes"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `active ${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  return `active ${SPOKEN_DATE_FMT.format(new Date(time))}`;
}

/** One of the chats a branch holds: a tab on the Mac. */
export interface BranchChat { id: string; name: string; harness: string; state: ChatState; unread: boolean }

/**
 * The chats a branch holds, as the Mac's tab strip lists them: each by the
 * name made for it, else its own title, else its agent's name.
 */
export function branchChats(session: SessionSummary, options?: { selectedTabId?: string }): BranchChat[] {
  const visible = visibleSessionTabs(session, options?.selectedTabId);
  return visible.map((tab) => {
    const title = tabTitle(tab);
    const own = title && title !== providerName(tab.harness);
    return {
      id: tab.id,
      name: own ? title : conversationLabel(tab, visible),
      harness: tab.harness,
      state: tabAsks(tab),
      unread: tabUnread(tab),
    };
  });
}
