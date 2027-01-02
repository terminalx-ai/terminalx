import { goesOnByItself, tabEndUnread, tabNeedsPerson } from "./goesOn";
import type { PipelineSummary } from "./pipelineSummary";

export type DashboardTabStatus = "idle" | "in_progress" | "completed" | "waiting";

export interface DashboardTab {
  harness: string;
  status: DashboardTabStatus;
  title?: string | null;
  swarmWorker?: string | null;
  markedUnread?: boolean;
  lastMessageAt?: string | null;
  hasMessages?: boolean;
  /** When it goes on by itself, in ms (`goesOn.ts`). */
  goesOnAt?: number | null;
  /** Its last turn failed and nobody has looked since (`goesOn.ts`). */
  turnFailed?: boolean;
}

export interface DashboardSession {
  id: string;
  projectPath: string;
  cwd: string;
  worktreeName?: string | null;
  branch?: string | null;
  worktreeRemoved?: boolean;
  removedWorkspace?: { path: string; name: string; branch?: string | null } | null;
  issue?: { identifier: string } | null;
  title: string;
  modified: string;
  created?: string;
  automation?: { id: string } | null;
  ownerId?: string | null;
  lastMessageAt?: string | null;
  hasMessages?: boolean;
  archived: boolean;
  tabs: DashboardTab[];
  rowStatus?: { tabs: readonly { activity?: string | null }[] } | null;
  /** The Autopilot pipeline this session is the author of. Absent: none, or not read yet. */
  pipeline?: PipelineSummary | null;
}

export type ColumnId = "needs" | "working" | "done" | "not-started";

export const COLUMNS: { id: ColumnId; label: string }[] = [
  { id: "needs", label: "Needs you" },
  { id: "working", label: "Working" },
  { id: "done", label: "Done" },
  { id: "not-started", label: "Not started" },
];

export type DashboardState = ColumnId | "archived";
export const DASHBOARD_STATES: { id: DashboardState; label: string }[] = [...COLUMNS, { id: "archived", label: "Archived" }];

export const DONE_PAGE = 50;

/** Whether a kind of session is left out (the default), shown with the rest, or shown alone. */
export type Inclusion = "hide" | "show" | "only";

export interface DashboardFilters {
  projects: string[];
  harnesses: string[];
  columns: ColumnId[];
  owners?: string[];
  /** Sessions an automation started. Absent: hidden, but for those `automationStaysInSight` names. */
  automations?: Inclusion;
  /** Archived sessions. Absent: hidden. */
  archived?: Inclusion;
}

export const NO_FILTERS: DashboardFilters = { projects: [], harnesses: [], columns: [] };

/** The Filter menu's own choices: project, agent and status. Owners, automations and archives are kept apart from them. */
export function hasFilters(filters: DashboardFilters): boolean {
  return filters.projects.length > 0 || filters.harnesses.length > 0 || filters.columns.length > 0;
}

export function toggleFilter<T extends string>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

export type SessionActivityInput = Pick<DashboardSession, "tabs" | "hasMessages" | "lastMessageAt" | "rowStatus"> & {
  pipeline?: Pick<PipelineSummary, "group"> | null;
};

/** The session's pipeline moves it between columns; without one, its tabs alone decide. An actively working tab (with none waiting) supersedes a pipeline stop while the turn runs. */
export function sessionColumn(session: SessionActivityInput): ColumnId {
  if (session.tabs.some((tab) => tabNeedsPerson(tab))) return "needs";
  if (session.tabs.some((tab) => tab.status === "in_progress" || goesOnByItself(tab))) return "working";
  if (session.pipeline?.group === "needs") return "needs";
  if (session.pipeline?.group === "working") return "working";
  return tabsColumn(session);
}

function tabsColumn(session: SessionActivityInput): ColumnId {
  if (session.tabs.some((tab) => tabNeedsPerson(tab))) return "needs";
  if (session.tabs.some((tab) => tab.status === "in_progress" || goesOnByItself(tab)) || session.rowStatus?.tabs.some((tab) => tab.activity === "background")) return "working";
  // Opening, renaming or configuring a chat changes `modified`, but starts no turn.
  if (session.hasMessages || session.lastMessageAt || session.tabs.some((tab) => tab.hasMessages || tab.lastMessageAt || tabEndUnread(tab))) return "done";
  return "not-started";
}

const LEGACY_SWARM_HANDLE_RE = /^@[a-z0-9][a-z0-9_-]*$/i;

function unreadCandidateTabs(tabs: readonly DashboardTab[]): readonly DashboardTab[] {
  if (tabs.length <= 1) return tabs;
  const visible = tabs.filter((tab) => {
    if (tab.swarmWorker?.trim()) return false;
    const title = tab.title?.trim();
    return !(title && LEGACY_SWARM_HANDLE_RE.test(title));
  });
  return visible.length > 0 ? visible : tabs;
}

/** Whether an answer is waiting to be read: the tabs' own matter, wherever the session's pipeline stands. */
export function isUnread(session: SessionActivityInput): boolean {
  const tabs = unreadCandidateTabs(session.tabs);
  return tabs.some((tab) => tab.markedUnread) || (tabsColumn(session) === "done" && tabs.some((tab) => tabEndUnread(tab)));
}

export function workspaceName(session: DashboardSession): string {
  if (session.worktreeRemoved) {
    return session.removedWorkspace?.name ?? session.removedWorkspace?.branch ?? "Removed workspace";
  }
  return session.worktreeName ?? session.branch ?? session.cwd.split("/").filter(Boolean).pop() ?? session.cwd;
}

export function matchesQuery(session: DashboardSession, projectName: string, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  const haystack = [
    session.title,
    workspaceName(session),
    session.branch ?? "",
    session.removedWorkspace?.branch ?? "",
    session.removedWorkspace?.path ?? "",
    projectName,
    session.issue?.identifier ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return normalized.split(/\s+/).every((word) => haystack.includes(word));
}

/**
 * An automation's session that is shown even while automations are hidden: one
 * that waits for the reader, and one whose Autopilot run is still going. Hiding
 * automations clears away finished chores, not work somebody has to answer or
 * a ticket on its way to a merge.
 */
export function automationStaysInSight(session: SessionActivityInput & Pick<DashboardSession, "archived">): boolean {
  return !session.archived && (sessionColumn(session) === "needs" || session.pipeline?.group === "working");
}

export function matchesFilters(session: DashboardSession, filters: DashboardFilters): boolean {
  if (filters.projects.length && !filters.projects.includes(session.projectPath)) return false;
  if (filters.harnesses.length && !session.tabs.some((tab) => filters.harnesses.includes(tab.harness))) return false;
  const archived = filters.archived ?? "hide";
  if (session.archived ? archived === "hide" : archived === "only") return false;
  if (!session.archived && filters.columns.length && !filters.columns.includes(sessionColumn(session))) return false;
  const automations = filters.automations ?? "hide";
  if (session.automation ? automations === "hide" && !automationStaysInSight(session) : automations === "only") return false;
  if (filters.owners?.length && (!session.ownerId || !filters.owners.includes(session.ownerId))) return false;
  return true;
}

export interface BucketOptions {
  query: string;
  filters: DashboardFilters;
  projectName: (path: string) => string;
}

export type Buckets<T extends DashboardSession = DashboardSession> = Record<ColumnId, T[]>;

/** Omit options for the global totals, independent of dashboard-local filters. */
export function bucketSessions<T extends DashboardSession>(sessions: T[], options?: BucketOptions): Buckets<T> {
  const buckets: Buckets<T> = { needs: [], working: [], done: [], "not-started": [] };
  for (const session of sessions) {
    if (session.archived || !session.tabs.length) continue;
    if (options && !matchesFilters(session, options.filters)) continue;
    if (options && !matchesQuery(session, options.projectName(session.projectPath), options.query)) continue;
    buckets[sessionColumn(session)].push(session);
  }
  for (const id of Object.keys(buckets) as ColumnId[]) {
    buckets[id].sort((left, right) => right.modified.localeCompare(left.modified));
  }
  return buckets;
}

/** The same list feeds both views; archives appear only when explicitly requested. */
export function filterSessions<T extends DashboardSession>(sessions: readonly T[], options: BucketOptions): T[] {
  return sessions.filter((session) => session.tabs.length > 0
    && matchesFilters(session, options.filters)
    && matchesQuery(session, options.projectName(session.projectPath), options.query));
}

/**
 * The overview table's columns in the order shown (02.01, 02.05). `menu` is
 * the table menu's name where the header's is too short to stand alone.
 * Status is the session's own status (Checks failing · PR #781), not the board bucket.
 */
export const TABLE_COLUMNS = [
  { id: "name", label: "Session", menu: "Session" },
  // Beside the name, so a narrow window that scrolls the table still shows how each session stands.
  { id: "status", label: "Status", menu: "Status" },
  { id: "project", label: "Project", menu: "Project" },
  { id: "where", label: "Where", menu: "Where" },
  { id: "branch", label: "Branch", menu: "Branch" },
  { id: "changes", label: "Changes", menu: "Line changes" },
  { id: "agent", label: "Agent", menu: "Agent" },
  { id: "pr", label: "PR", menu: "Pull request" },
  { id: "owner", label: "Owner", menu: "Owner" },
  { id: "updated", label: "Active", menu: "Last active" },
  { id: "created", label: "Created", menu: "Created" },
] as const;
/**
 * Where a session runs: This Mac, a paired machine's name, or Cloud (PRO-346).
 * The table offers it only while a machine is paired and Experimental →
 * Machines is on, right after Project; otherwise the table is
 * {@link TABLE_COLUMNS} without it.
 */
export type TableColumnId = typeof TABLE_COLUMNS[number]["id"];
export type TableColumn = typeof TABLE_COLUMNS[number];
export const WHERE_COLUMN = TABLE_COLUMNS.find((column) => column.id === "where")!;
const WITHOUT_WHERE: readonly TableColumn[] = TABLE_COLUMNS.filter((column) => column.id !== "where");
/** The columns the table offers: with Where only when `where` (a machine paired, Machines on). */
export function tableColumns(where: boolean): readonly TableColumn[] {
  return where ? TABLE_COLUMNS : WITHOUT_WHERE;
}
/** The session name is the row; it cannot be hidden. */
export const REQUIRED_COLUMN: TableColumnId = "name";
/** Off until chosen, so the default set fits a 1440-wide window: the status already names the PR. */
export const DEFAULT_HIDDEN_COLUMNS: TableColumnId[] = ["pr", "created"];
/** Bumped when a column joins the default-hidden set, so saved choices from before take it too. */
const COLUMN_SET = 2;
export interface DashboardSort { column: TableColumnId; direction: "asc" | "desc" }
export interface DashboardPreferences {
  /** The list answers which sessions need the reader now; the board lays them side by side; the table is for sorting and comparing. */
  view: "list" | "board" | "table";
  sort: DashboardSort;
  hiddenColumns: TableColumnId[];
  /** 36px rows instead of 44px. */
  compact: boolean;
  /** The people filter is kept on this Mac (02.05). */
  owners: string[];
  columnSet: number;
}
export const DEFAULT_DASHBOARD_PREFERENCES: DashboardPreferences = {
  view: "list", sort: { column: "updated", direction: "desc" }, hiddenColumns: DEFAULT_HIDDEN_COLUMNS, compact: false, owners: [], columnSet: COLUMN_SET,
};
const isTableColumn = (value: unknown): value is TableColumnId => TABLE_COLUMNS.some((column) => column.id === value);

/** Ignore invalid/obsolete saved values; the session column is always shown. */
export function dashboardPreferences(value: unknown): DashboardPreferences {
  const saved = value && typeof value === "object" ? value as Partial<DashboardPreferences> : {};
  const listed = Array.isArray(saved.hiddenColumns) ? saved.hiddenColumns.filter(isTableColumn) : DEFAULT_HIDDEN_COLUMNS;
  const current = typeof saved.columnSet === "number" && saved.columnSet >= COLUMN_SET;
  const hidden = [...new Set(current ? listed : [...listed, ...DEFAULT_HIDDEN_COLUMNS])].filter((id) => id !== REQUIRED_COLUMN);
  return {
    view: saved.view === "table" || saved.view === "board" ? saved.view : "list",
    sort: isTableColumn(saved.sort?.column) && (saved.sort?.direction === "asc" || saved.sort?.direction === "desc")
      ? { column: saved.sort.column, direction: saved.sort.direction } : DEFAULT_DASHBOARD_PREFERENCES.sort,
    hiddenColumns: hidden,
    compact: saved.compact === true,
    owners: Array.isArray(saved.owners) ? [...new Set(saved.owners.filter((id): id is string => typeof id === "string" && !!id))] : [],
    columnSet: COLUMN_SET,
  };
}

/** Hide or show a column; the session column stays, and so does the last one shown among `columns` (the ones offered). */
export function toggleTableColumn(hidden: TableColumnId[], column: TableColumnId, columns: readonly TableColumn[] = TABLE_COLUMNS): TableColumnId[] {
  if (column === REQUIRED_COLUMN) return hidden.filter((id) => id !== column);
  if (!hidden.includes(column) && columns.every(({ id }) => id === column || hidden.includes(id))) return hidden;
  return toggleFilter(hidden, column);
}

export function nextDashboardSort(current: DashboardSort, column: TableColumnId): DashboardSort {
  return { column, direction: current.column === column && current.direction === "asc" ? "desc" : "asc" };
}

/** The status labels in the order the status column sorts: what needs the reader first, then work, then PRs. */
const STATUS_ORDER = ["Needs approval", "Needs you", "Working", "Opening pull request", "Addressing findings", "Resolving conflicts", "Checking", "Merging", "Waiting for checks", "Waiting for GitHub", "Checks failing", "Draft PR", "In review", "Ready to merge", "Uncommitted", "Not started", "No changes", "Stopped", "Pull request closed", "Merged"];
const STATUS_RANK = new Map(STATUS_ORDER.map((label, index) => [label, index]));
const NEEDS_YOU_RANK = STATUS_ORDER.indexOf("Needs you");

/** Values used for ordering are the same values rendered by the view. Unknowns sort last in either direction. */
export type DashboardTableRow = { id: string } & Record<Exclude<TableColumnId, "where">, string | number | null> & {
  where?: string | null;
  /** Its pipeline waits for a person: it sorts with Needs you, whatever its status says. */
  needsPerson?: boolean;
};
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
export function sortDashboardRows<T extends DashboardTableRow>(rows: readonly T[], sort: DashboardSort): T[] {
  if (rows.length <= 1) return [...rows];
  const { column } = sort;
  const dir = sort.direction === "asc" ? 1 : -1;
  const isDate = column === "updated" || column === "created";
  const isStatus = column === "status";
  // Precompute sort keys once per row (Schwartzian transform) so Date.parse and status lookup stay O(N).
  const keyed = new Array<{ row: T; value: string | number | null }>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const raw = row[column];
    let value: string | number | null;
    if (raw === null || raw === undefined || raw === "") {
      value = null;
    } else if (isDate) {
      const date = Date.parse(String(raw));
      value = Number.isFinite(date) ? date : null;
    } else if (isStatus) {
      const text = String(raw);
      const sep = text.indexOf(" · ");
      const rank = STATUS_RANK.get(sep < 0 ? text : text.slice(0, sep));
      value = row.needsPerson && rank !== 0 ? NEEDS_YOU_RANK : (rank ?? STATUS_ORDER.length);
    } else {
      value = raw;
    }
    keyed[i] = { row, value };
  }
  keyed.sort((left, right) => {
    const a = left.value, b = right.value;
    if (a === null || b === null) return a === b ? left.row.id.localeCompare(right.row.id) : a === null ? 1 : -1;
    const compared = typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b));
    return compared ? compared * dir : left.row.id.localeCompare(right.row.id);
  });
  const out = new Array<T>(keyed.length);
  for (let i = 0; i < keyed.length; i++) out[i] = keyed[i].row;
  return out;
}
