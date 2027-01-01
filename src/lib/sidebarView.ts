import { goesOnByItself, tabNeedsPerson } from "@terminalx/portable/goesOn";
import type { AgentActivity, SessionStatusInput } from "@terminalx/portable/sessionStatus";
import type { PipelineSummary } from "@terminalx/portable/pipelineSummary";
import { isUnread, type DashboardTabStatus } from "@/lib/dashboard";
import { compareMessageActivity } from "@/lib/messageActivity";
import { isInFolder, isWindowsPath, trimTrailingSeparators } from "@/lib/paths";
import type { Project, SessionEntry, Workspace } from "@/types/session";

export type SidebarSort = "updated" | "created" | "custom";
/** A project's path without a trailing separator, on POSIX and Windows. Other keys, such as a cloud project's, stay as they are. */
export const canonicalProject = (path: string) => (isWindowsPath(path) ? trimTrailingSeparators(path) : path === "/" ? path : path.replace(/\/+$/, ""));

/**
 * The listed project a quick chat was pointed into, its folder or one of its
 * worktrees, with the branch checked out there; a chat is linked to the
 * repository its agent works in the same way, and the folder never becomes a
 * project. In its scratch folder, or pointed anywhere else, it is in none
 * (#1464). The deepest folder that holds it wins, so a worktree kept inside
 * its project's folder names its own branch.
 */
export function quickChatProject(
  session: Pick<SessionEntry, "kind" | "projectPath" | "cwd">,
  projects: readonly Project[],
  chatsPath: string | null,
  workspaces: Readonly<Record<string, Workspace[]>>,
): { project: Project; branch: string | null } | null {
  const cwd = canonicalProject(session.cwd);
  if (session.kind !== "quick" || cwd === canonicalProject(session.projectPath)) return null;
  const chats = chatsPath && canonicalProject(chatsPath);
  let best: { depth: number; project: Project; branch: string | null } | null = null;
  for (const project of projects) {
    const root = canonicalProject(project.path);
    if (project.archived || root === chats) continue;
    const checkouts = workspaces[project.path] ?? workspaces[root] ?? [];
    const places = [{ path: root, branch: checkouts.find((checkout) => checkout.isMain)?.branch ?? null }, ...checkouts.map((checkout) => ({ path: canonicalProject(checkout.path), branch: checkout.branch }))];
    for (const place of places) {
      if (!place.path || !isInFolder(place.path, cwd) || (best && best.depth >= place.path.length)) continue;
      best = { depth: place.path.length, project, branch: place.branch };
    }
  }
  return best && { project: best.project, branch: best.branch };
}

/**
 * Chats follow the project they are linked to, as in the project sidebar. A
 * quick chat is in the listed project it was pointed into (`quickChatProject`),
 * when the projects are given, else in the one it is linked to.
 */
export function sidebarProjectOf(
  session: Pick<SessionEntry, "kind" | "projectPath" | "link"> & Partial<Pick<SessionEntry, "cwd">>,
  chatsPath: string | null,
  listed?: { projects: readonly Project[]; workspaces: Readonly<Record<string, Workspace[]>> },
): string | null {
  if (session.kind === "quick" && listed && session.cwd != null) {
    const inside = quickChatProject({ kind: session.kind, projectPath: session.projectPath, cwd: session.cwd }, listed.projects, chatsPath, listed.workspaces);
    if (inside) return canonicalProject(inside.project.path);
  }
  if (session.kind === "quick" || canonicalProject(session.projectPath) === (chatsPath && canonicalProject(chatsPath))) {
    return session.link ? canonicalProject(session.link.path) : null;
  }
  return canonicalProject(session.projectPath);
}

/** Preserve the sidebar's message chronology for Updated; both orders keep pins first. */
/** What the sidebar orders by: a local session, or any row with the same fields (a machine session, PRO-346). */
export type SidebarOrderable = Pick<SessionEntry, "id" | "pinned" | "created" | "lastMessageAt" | "hasMessages">;

export function compareSidebarSessions(a: SidebarOrderable, b: SidebarOrderable, sort: SidebarSort): number {
  if (sort !== "created") return compareMessageActivity(a, b, a.id, b.id);
  return Number(b.pinned) - Number(a.pinned)
    || (Date.parse(b.created) || 0) - (Date.parse(a.created) || 0)
    || a.id.localeCompare(b.id);
}

/** Live runtime sidebar status groups in priority order. */
export const SIDEBAR_STATUS_GROUPS = ["needs_attention", "running", "unread", "idle"] as const;
export type SidebarStatusGroup = (typeof SIDEBAR_STATUS_GROUPS)[number];

export const SIDEBAR_STATUS_GROUP_LABELS: Record<SidebarStatusGroup, string> = {
  needs_attention: "Needs attention",
  running: "Running",
  unread: "Unread",
  idle: "Idle",
};

export interface SidebarStatusTab {
  status: DashboardTabStatus;
  /** When it goes on by itself, in ms (`@terminalx/portable/goesOn`). */
  goesOnAt?: number | null;
  /** Its last turn failed and nobody has looked since. */
  turnFailed?: boolean;
  title?: string | null;
  swarmWorker?: string | null;
  activity?: AgentActivity | null;
  markedUnread?: boolean;
  unread?: boolean;
  pendingApprovals?: number;
  hasMessages?: boolean;
  lastMessageAt?: string | null;
  harness?: string;
}

type SessionPipeline = Pick<PipelineSummary, "group">;

export interface SidebarStatusSession {
  id?: string;
  /** A cloud or machine row's key, where it has no `id`. */
  key?: string;
  tabs?: readonly SidebarStatusTab[];
  rowStatus?: SessionStatusInput | null;
  hasMessages?: boolean;
  lastMessageAt?: string | null;
}

// A failed turn nobody has looked at is an unread one: it stays in that group, with its own mark.
const ACTIVITY_STATUS_GROUP: Partial<Record<AgentActivity, "needs_attention" | "running">> = {
  needs_permission: "needs_attention",
  needs_answer: "needs_attention",
  review_plan: "needs_attention",
  setup_failed: "needs_attention",
  setting_up: "running",
  stopping: "running",
  background: "running",
};

/**
 * Classify a session into its live runtime status group:
 * Needs attention → Running → Unread → Idle. Its Autopilot pipeline moves it
 * between them as it moves its card on the Overview (`sessionColumn`).
 */
export function sidebarStatusOf(
  session: SidebarStatusSession,
  liveRowStatus?: SessionStatusInput | null,
  pipeline?: SessionPipeline | null,
): SidebarStatusGroup {
  const tabs = session.tabs ?? [];
  const effectiveRowStatus = liveRowStatus ?? session.rowStatus ?? null;
  const statusTabs = effectiveRowStatus?.tabs ?? [];
  let activeTurn = false;
  let running = pipeline?.group === "working";

  for (const tab of tabs) {
    const activityGroup = tab.activity ? ACTIVITY_STATUS_GROUP[tab.activity] : null;
    if (tabNeedsPerson(tab) || (tab.pendingApprovals ?? 0) > 0 || activityGroup === "needs_attention") {
      return "needs_attention";
    }
    if (tab.status === "in_progress" || goesOnByItself(tab)) {
      activeTurn = true;
      running = true;
    } else if (activityGroup === "running") {
      running = true;
    }
  }

  const hasWaitingTab = tabs.some((tab) => tab.status === "waiting");
  const hasInProgressTab = tabs.some((tab) => tab.status === "in_progress");
  for (const tab of statusTabs) {
    // When effectiveRowStatus comes from a 10s poll or cached session.rowStatus and session.tabs has
    // already moved on from waiting / in_progress (via immediate tab_status / session_updated),
    // ignore stale tab entries whose coarse status no longer exists in session.tabs.
    if (tabs.length > 0) {
      if (tab.status === "waiting" && !hasWaitingTab) continue;
      if (tab.status === "in_progress" && !hasInProgressTab) continue;
    }
    const activityGroup = tab.activity ? ACTIVITY_STATUS_GROUP[tab.activity] : null;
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

  // An actively working turn (with no tab waiting) supersedes a pipeline stop until that turn ends.
  if (activeTurn) return "running";
  if (pipeline?.group === "needs") return "needs_attention";
  if (running) return "running";

  if (isUnread({
    hasMessages: session.hasMessages,
    lastMessageAt: session.lastMessageAt,
    rowStatus: effectiveRowStatus,
    tabs: tabs.map((tab) => ({
      harness: tab.harness ?? "",
      title: tab.title,
      swarmWorker: tab.swarmWorker,
      status: tab.unread === false && tab.status === "completed" ? "idle" : tab.status,
      turnFailed: tab.unread === false ? false : tab.turnFailed,
      markedUnread: tab.markedUnread ?? tab.unread,
      hasMessages: tab.hasMessages,
      lastMessageAt: tab.lastMessageAt,
    })),
  })) {
    return "unread";
  }

  return "idle";
}

/** Input is already filtered and sorted; buckets retain that order and omit empty statuses. */
export function groupSessionsByStatus<T extends SidebarStatusSession>(
  sessions: readonly T[],
  liveRowFacts?: Readonly<Record<string, SessionStatusInput>>,
  pipelines?: ReadonlyMap<string, SessionPipeline>,
): { status: SidebarStatusGroup; sessions: T[] }[] {
  const buckets: Record<SidebarStatusGroup, T[]> = {
    needs_attention: [],
    running: [],
    unread: [],
    idle: [],
  };
  for (const session of sessions) {
    const live = session.id ? liveRowFacts?.[session.id] : undefined;
    const id = session.id ?? session.key;
    buckets[sidebarStatusOf(session, live, id ? pipelines?.get(id) : null)].push(session);
  }
  return SIDEBAR_STATUS_GROUPS
    .map((status) => ({ status, sessions: buckets[status] }))
    .filter((group) => group.sessions.length > 0);
}
