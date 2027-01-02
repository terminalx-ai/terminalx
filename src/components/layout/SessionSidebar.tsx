import { basename, trimTrailingSeparators } from "@/lib/paths";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";
import { ArchiveRowButton, DraftPreview, SessionRowExtras, rowDiffTotals, useSessionDraft } from "./SessionRowExtras";
import { pinwheelForStatus, StatusPinwheel, WorkingIndicator, type PinwheelState } from "@/components/ui/StatusPinwheel";
import { BotsSidebarSection } from "@/components/bots/BotsSidebarSection";
import { BotOriginMark, StartedByBotMark, botOriginLabel, useStartedByBot } from "@/components/bots/BotRowMarks";
import { botFoldsHolding, placeBotSessions, useBotSidebarGroups } from "@/components/bots/botSidebarGroups";
import { botChatTitle } from "@/components/bots/BotChatRow";
import { ThisComputer, fileManager, isMac } from "@/lib/platform";
import { isUnread } from "@/lib/dashboard";
import { keepFocusForNameField } from "@/lib/cloudSidebarSections";
import { GroupHeader, LocalSidebarSections, MoveToLocalSectionItems, sectionRows } from "./LocalSidebarSections";
import { groupLocalSessions, useLocalSections } from "@/lib/localSections";
import { createContext, lazy, memo, Suspense, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode, type RefObject, useSyncExternalStore } from "react";
import { Archive, ArchiveRestore, ArrowLeft, ArrowLeftRight, BookOpen, CheckCircle2, ChevronDown, ChevronRight, CircleDot, CircleStop, Columns2, CommentDot, Copy, EllipsisVertical, ExternalLink, Eye, EyeOff, Folder, FolderInput, FolderOpen, FolderPlus, GitBranch, GitFork, GitMerge, GitPullRequest, GitPullRequestArrow, GitPullRequestDraft, Github, Laptop, Layers, Monitor, Moon, Palette, Pencil, PictureInPicture2, Pin, Plus, Rows2, Search, Settings, Share2, SquarePen, SquareTerminal, Trash2, Undo2, X, PanelsTopLeft } from "@/icons";
const ProjectSharedMemoryDialog = lazy(() => import("@/components/project/ProjectSharedMemory").then((m) => ({ default: m.ProjectSharedMemoryDialog })));
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { confirmInApp } from "@/lib/confirm";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Button } from "@/components/ui/button";
import { StateWord } from "@/components/ui/page";
import { FoldBody } from "@/components/ui/Fold";
import { UnreadDot } from "@/components/ui/UnreadDot";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { AgentUpdatesButton } from "./AgentUpdates";
import { UpdateButton } from "./UpdateNotice";
import { showPanelTab } from "@/lib/panelTab";
import { ariaKeyShortcut, useKeymap } from "@/lib/shortcuts";
import { WithTooltip } from "@/components/ui/tooltip";
import {
  AsyncContextMenu,
  AsyncDropdownMenu,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  MenuItemText,
  MenuKbd,
  MenuShortcut,
} from "@/components/ui/menu";
import { SIDEBAR_MENU_PLACEMENT } from "./sidebarMenu";
import { openSessionShare } from "@/lib/localSharing";
import { showFloatingWindow } from "@/lib/floating";
import { isQuickChat, quickChatPlace } from "@/lib/quickChats";
import { splitBotSessions } from "@/lib/botChats";
import { useBotStore } from "@/lib/bots";
import { hasEscapeOverlay, registerHotkey, useShortcutKeys } from "@/lib/hotkeys";
import { archiveWithUndo } from "@/lib/archiveNotices";
import { RowActions, actionRow, yieldsToRowActions } from "@/components/layout/RowActions";
import { AccountSidebarEntry } from "@/components/account/AccountSidebarEntry";
import { AnnouncementCard } from "./AnnouncementCard";
import { SidebarTitlebar, ViewMenu, passesSidebarViewFilters } from "./SidebarTitlebar";
const IssuePipelineSettingsDialog = lazy(() => import("@/components/issues/IssuePipelineSettingsDialog").then((m) => ({ default: m.IssuePipelineSettingsDialog })));
import { openTransferDialog } from "@/components/transfer/transferDialogStore";
import { cn } from "@/lib/cn";
import { agent, errorMessage } from "@/lib/api";
import { reportError, showError } from "@/lib/errorToasts";
import { effectiveSidebarGroupBy, getPrefs, setPrefs, usePrefs } from "@/lib/prefs";
import { openWorkspaceSplitPane } from "@/lib/workspaceSplitTree";
import { branchSessionsAsTabs } from "@/lib/tabLayouts";
import { branchMerged, checkoutLabel, conversationBranch, findCheckoutByBranch, findCheckoutByPath, findMainCheckout } from "@/lib/checkout";
import { showDetachedRename } from "@/lib/branchToasts";
import { START_ACTIONS, type StartAction } from "@/lib/projectStart";
import { isLocalKey } from "@/types/target";
import { addProject, archiveSession, archiveSessions, conversationTitle, forkSession, getSessionStore, openProjectOverview, openProjectSetup, pinSession, removeProject, selectSession, setSessionUnread, setShowArchived, startChat, startFromIn, startSessionIn, updateProject, useSessionSelector, useSessionStore } from "@/lib/sessions";
import { ProviderIconStack, uniqueProviderStack } from "./SidebarRows";
import { useVisibleSessionTab } from "@/lib/visibleTab";
import { requestProjectSettings } from "@/lib/projectAdded";
import { ROW_ATTRIBUTE, clearPicked, isPickingSessions, isPicked, pickOnClick, togglePicked, usePickedSessions, usePickingSessions, usePickingBusy } from "@/lib/rowSelection";
import { SidebarBulkBar } from "./SidebarBulkBar";
import { copyText } from "@/lib/clipboard";
import { openRenameSession, openWorktreeCleanup } from "@/lib/dialogs";
import { LOCAL_HOST, mergedNote, useMergedCleanup, useMergedStatus, type HostedStatus } from "@/lib/mergedCleanup";
import { useAccount } from "@/lib/account";
import { copyShareLink } from "@/lib/localSharing";
const ContinuationDialog = lazy(() => import("@/components/session/ContinuationDialog").then((m) => ({ default: m.ContinuationDialog })));
import { openSettle, openWorkspaceRestore } from "@/lib/dialogs";
import { confirmDeleteSession } from "@/lib/deleteSessionFlow";
import { setSidebarFilter, useSidebarFilter } from "@/lib/sidebarFilter";
import type { Project, TabEntry, Workspace } from "@/types/session";
import type { SessionEntry } from "@/types/session";
import { isFoldOpen, useFold } from "./useFold";
import { setActiveSidebarList, setActiveSidebarQuickJumpSlots } from "@/lib/sessionNavigation";
import { LeadGlyph, LeadHoverCard, LeadTrailing, QueuedPieceRow, RunFamiliesContext, StarterMark, TryMark, WorkerMark, WorkerTier, leadsRun, useLeadFamily, useLeadSummary, useWorkerPiece, type RunFamilies } from "./RunRows";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { showRunView, useRunsByLead } from "@/lib/orchestration";
import { familyHolds, nestWorkers, workerTitle } from "@/lib/runFamily";
import { rowMeta, rowStatusText, StatusMarkIcon } from "@/components/ui/SessionStatus";
import type { StatusDescription } from "@terminalx/portable/sessionStatus";
import { useSessionRowFacts, useSessionRowStatus } from "@/lib/sessionRowStatus";
import { AppDestinations, ProjectAppearance, ProjectGlyph, SidebarVisibilityContext, useResolvedSidebarVisibility, useSidebarVisibility, type RailProps } from "./ProjectRail";
import type { SettingsTab } from "@/components/settings/SettingsPage";
import { MachinesSection } from "@/components/machines/MachinesSection";
const OpenSshHostDialog = lazy(() => import("@/components/machines/OpenSshHostDialog").then((m) => ({ default: m.OpenSshHostDialog })));
import { CloudOrganizations, useHasCloudOrganizations } from "./CloudOrganizations";
import { RenameBranchDialog } from "./RenameBranchDialog";
import { isPlaceholderBranch } from "@/lib/worktreeNames";
import { IssueLinkContextItems, IssueLinkMenuItems } from "@/components/session/IssueLinkMenuItems";

import { compareSidebarSessions, quickChatProject, type SidebarSort } from "@/lib/sidebarView";
import { conversationTime } from "@/lib/messageActivity";
import { helperActivity, legacyReviewerSessions, useIssuePipelines, useSessionPipelines } from "@/lib/issuePipeline";

import { bySavedOrder, customSessionOrder, useSidebarOrder, type SidebarOrder } from "@/lib/sidebarOrder";
import { SidebarSortList, SidebarSortGroup, SidebarOrderError, SortableStatusGroups, useSidebarSortable } from "./SidebarSort";
import { NeedsYouLine } from "./NeedsYouLine";
import { SidebarRowShapeContext, StatusGroupContext, statusGroupOfMark } from "./StatusGroups";
import { InSetAside, SetAsideList } from "./SetAsideList";
import { asideTime, tomorrowMorning, wantsPerson } from "@/lib/setAside";
import { bringBack, setAsideWithUndo } from "@/lib/setAsideActions";
import { useSetAside } from "@/lib/useSetAside";
import { SessionHoverCard, sessionCardFacts } from "./SessionHoverCard";
import { RowSignal, useRowSignal } from "@/components/ui/StatusSignal";

const canon = trimTrailingSeparators;

const SWARM_BRANCH_RE = /^swarm\//i;
const SWARM_WORKTREE_RE = /^swarm[-/]/i;
const SWARM_WORKTREE_PATH_RE = /[\\/]swarms[\\/][^\\/]+[\\/]worktrees[\\/]/i;
const SWARM_WORKER_HANDLE_RE = /^@[a-z0-9][a-z0-9_-]*$/i;

/**
 * Whether a session is a swarm- or run-spawned child worker that should stay
 * hidden from the primary top-level sidebar list (it stays intact in the store
 * and remains accessible inside the Swarm panel).
 */
export function isHiddenWorkerSession(session: SessionEntry): boolean {
  if (session.runWorker) return true;
  if (session.branch && SWARM_BRANCH_RE.test(session.branch)) return true;
  if (session.worktreeName && SWARM_WORKTREE_RE.test(session.worktreeName)) return true;
  if (session.cwd && SWARM_WORKTREE_PATH_RE.test(session.cwd)) return true;
  if (
    session.parent?.sessionId &&
    session.tabs.length > 0 &&
    session.tabs.every((tab) => !!tab.title && SWARM_WORKER_HANDLE_RE.test(tab.title.trim()))
  ) {
    return true;
  }
  return false;
}

export { conversationTitle };

/**
 * Every live conversation as one list, in custom order or pinned first, then newest. The open one stays even when archived, unless
 * Show archived is on (`showArchived`): it is then among the archived, whose fold it keeps open.
 */
export function orderConversations(sessions: SessionEntry[], selectedId: string | null, showArchived = false, sort: SidebarSort = "updated", order?: SidebarOrder): SessionEntry[] {
  const live = sessions.filter((session) => !session.archived || (!showArchived && session.id === selectedId));
  return order?.custom ? customSessionOrder(live, order) : live.sort((a, b) => compareSidebarSessions(a, b, sort));
}

/** The rows of the Set aside fold: the marked chats, without what they started and without the open one, which stays in the list. */
export function asideRows(sessions: readonly SessionEntry[], aside: ReadonlySet<string>, selectedId: string | null): SessionEntry[] {
  return sessions.filter((session) => aside.has(session.id) && !!session.setAside && session.id !== selectedId);
}

/** Archived conversations follow the same ordering choice as the live list. */
export function archivedConversations(sessions: SessionEntry[], sort: SidebarSort = "updated", order?: SidebarOrder): SessionEntry[] {
  const archived = sessions.filter((session) => session.archived);
  return order?.custom ? customSessionOrder(archived, order) : archived.sort((a, b) => compareSidebarSessions(a, b, sort));
}

const projectsByPathCache = new WeakMap<readonly Project[], { length: number; map: Map<string, Project> }>();

/** Index projects by canonical path once per pass (preserving first-match order) so session lookups stay O(1). */
function indexProjectsByPath(projects: readonly Project[]): Map<string, Project> {
  const map = new Map<string, Project>();
  for (let i = 0; i < projects.length; i++) {
    const project = projects[i];
    const key = canon(project.path);
    if (!map.has(key)) map.set(key, project);
  }
  return map;
}

function projectsByPathFor(projects: readonly Project[]): ReadonlyMap<string, Project> {
  const cached = projectsByPathCache.get(projects);
  if (cached && cached.length === projects.length) return cached.map;
  const map = indexProjectsByPath(projects);
  projectsByPathCache.set(projects, { length: projects.length, map });
  return map;
}

/**
 * What a conversation is linked to, with the branch it works on: a chat's is
 * the repo its agent last worked in (nothing until it has), a project
 * conversation's is its project, on its worktree's branch or the one it last worked on.
 */
export function conversationLink(
  session: SessionEntry,
  projects: Project[],
  chatsPath: string | null,
  workspaces: Record<string, Workspace[]> = {},
  projectsByPath?: ReadonlyMap<string, Project>,
): { path: string; project: Project | null; name: string; branch: string | null } | null {
  // A quick chat has no project: its path is its scratch folder, named by its own id (#1464).
  if (isQuickChat(session)) return quickChatLink(session, projects, chatsPath, workspaces);
  // The branch is named the same way the tab strip groups a branch's sessions by (`conversationBranch`).
  const branch = conversationBranch(session, chatsPath, workspaces);
  const byPath = projectsByPath ?? projectsByPathFor(projects);
  const path = canon(session.projectPath);
  if (path === chatsPath) {
    // A chat links itself to whichever repo its agent last worked in.
    if (!session.link) return null;
    const linked = canon(session.link.path);
    const project = byPath.get(linked) ?? null;
    return { path: session.link.path, project, name: project?.name ?? basename(linked), branch };
  }
  const project = byPath.get(path) ?? null;
  return { path: session.projectPath, project, name: project?.name ?? basename(path), branch };
}

/** A quick chat is linked to the listed project it was pointed into, else to nothing: it is listed under Chats (#1464). */
function quickChatLink(
  session: SessionEntry,
  projects: Project[],
  chatsPath: string | null,
  workspaces: Record<string, Workspace[]>,
): { path: string; project: Project; name: string; branch: string | null } | null {
  const inside = quickChatProject(session, projects, chatsPath, workspaces);
  if (!inside) return null;
  return { path: inside.project.path, project: inside.project, name: inside.project.name, branch: inside.branch ?? session.branch ?? null };
}

/** Where a row out of its project lives, for its tooltip: the project, then the branch by the label it was given. */
export function locationOf(link: NonNullable<ReturnType<typeof conversationLink>>): string {
  const branch = link.branch ? (link.project?.branchLabels?.[link.branch] ?? link.branch) : null;
  return [link.name, branch].filter(Boolean).join(" · ");
}

export interface ConversationGroup {
  path: string;
  name: string;
  project: Project | null;
  sessions: SessionEntry[];
  /** Its archived conversations, while Show archived is on (#718); else none. */
  archived: SessionEntry[];
  /** The branch each conversation works on, by its id. */
  branches: Record<string, string | null>;
}

/**
 * Conversations under the project each is linked to (a chat by the repo its
 * agent works in, any other by its own project), and the chats linked to
 * nothing on their own. Projects come by their latest activity, pinned ones
 * first; inside each, pinned conversations first, then the newest. With
 * `showArchived`, each project's archived conversations, and the chats', are
 * set apart beside them (#718); a project taken out of TerminalX then comes
 * back as a group of its own, so what removing it archived can be found.
 */
export function groupConversations(
  sessions: SessionEntry[],
  projects: Project[],
  chatsPath: string | null,
  workspaces: Record<string, Workspace[]>,
  selectedId: string | null,
  /** List every open project, one with no conversations yet too: one just added is there at once (off while a filter narrows the list). */
  everyProject = false,
  showArchived = false,
  sort: SidebarSort = "updated",
  order?: SidebarOrder,
  /**
   * The sidebar nests a session another started under it (orchestration, PRO-281): a quick chat started by a
   * session in the same list then joins its parent's project, where it can nest, rather than being listed apart.
   */
  nestChildren = false,
): { groups: ConversationGroup[]; chats: SessionEntry[]; archivedChats: SessionEntry[] } {
  const groups = new Map<string, ConversationGroup>();
  const chats: SessionEntry[] = [];
  const archivedChats: SessionEntry[] = [];
  const projectsByPath = indexProjectsByPath(projects);
  const listed = new Map(sessions.map((session) => [session.id, session]));
  const linkOf = (session: SessionEntry) => {
    const own = conversationLink(session, projects, chatsPath, workspaces, projectsByPath);
    if (!nestChildren || !isQuickChat(session)) return own;
    // Up through quick chats to the first session that is not one; a loop in the records follows nothing.
    const seen = new Set([session.id]);
    let parent = session.parent?.sessionId ? listed.get(session.parent.sessionId) : undefined;
    while (parent && isQuickChat(parent) && !seen.has(parent.id)) {
      seen.add(parent.id);
      parent = parent.parent?.sessionId ? listed.get(parent.parent.sessionId) : undefined;
    }
    const lead = parent && !seen.has(parent.id) ? conversationLink(parent, projects, chatsPath, workspaces, projectsByPath) : null;
    return lead ? { ...lead, branch: own?.project === lead.project ? own.branch : lead.branch } : own;
  };
  const add = (session: SessionEntry, archived: boolean) => {
    const link = linkOf(session);
    if (!link) {
      (archived ? archivedChats : chats).push(session);
      return;
    }
    const key = canon(link.path);
    const group = groups.get(key) ?? { path: link.path, name: link.name, project: link.project, sessions: [], archived: [], branches: {} };
    (archived ? group.archived : group.sessions).push(session);
    group.branches[session.id] = link.branch;
    groups.set(key, group);
  };
  for (const session of orderConversations(sessions, selectedId, showArchived, sort, order)) add(session, false);
  if (showArchived) for (const session of archivedConversations(sessions, sort, order)) add(session, true);
  if (everyProject) {
    for (const project of projects) {
      const key = canon(project.path);
      if (project.archived || key === chatsPath || groups.has(key)) continue;
      groups.set(key, { path: project.path, name: project.name, project, sessions: [], archived: [], branches: {} });
    }
  }
  return { groups: sortConversationGroups([...groups.values()], sort, order), chats, archivedChats };
}

/** Order project/repo conversation groups by pin, then latest activity (or custom order when enabled). */
function sortConversationGroups(groups: ConversationGroup[], sort: SidebarSort, order?: SidebarOrder): ConversationGroup[] {
  // A populated group follows its messages; opening its project is not a message.
  const latestByGroup = new Map<ConversationGroup, number>();
  for (const group of groups) {
    let maxTs = 0;
    if (group.sessions.length) {
      for (const session of group.sessions) {
        const ts = Date.parse(sort === "created" ? session.created : conversationTime(session)) || 0;
        if (ts > maxTs) maxTs = ts;
      }
    } else {
      maxTs = Date.parse(group.project?.lastOpened ?? "") || 0;
    }
    latestByGroup.set(group, maxTs);
  }
  const ordered = [...groups].sort(
    (a, b) => Number(!!b.project?.pinned) - Number(!!a.project?.pinned) || (latestByGroup.get(b) ?? 0) - (latestByGroup.get(a) ?? 0) || a.path.localeCompare(b.path),
  );
  return order?.custom ? bySavedOrder(ordered, order.projects, (g) => canon(g.path), (a, b) => a.path.localeCompare(b.path)) : ordered;
}

/**
 * Ask, then take a project out of the sidebar. Its conversations are
 * archived, not deleted, so they can come back: View → Show archived lists
 * them under the project's name (#718). The folder on disk is not touched.
 */
export async function confirmRemoveProject(group: ConversationGroup) {
  const open = group.sessions.filter((session) => !session.archived);
  const conversations = open.length === 1 ? "Its conversation is archived" : open.length ? `Its ${open.length} conversations are archived` : "";
  const detail = conversations
    ? `${conversations} (View → Show archived lists ${open.length === 1 ? "it" : "them"}), and the folder on disk is left as it is.`
    : "The folder on disk is left as it is.";
  const yes = await confirmInApp({ title: `Remove ${group.name} from TerminalX?`, body: detail, action: "Remove", destructive: true });
  if (!yes) return;
  try {
    await archiveSessions(open.map((session) => session.id), true);
    if (group.project) await removeProject(group.path);
  } catch (error) {
    showError(`Couldn't remove “${group.name}” from TerminalX`, error);
  }
}

/** The agent a conversation runs: its open tab's. */
export function conversationAgent(session: SessionEntry): string | null {
  return (session.tabs.find((tab) => tab.id === session.activeTab) ?? session.tabs[0])?.harness ?? null;
}

/**
 * Whether rows name their agent: only once the conversations use more than
 * one, so a reader who only ever runs Claude never sees a mark that tells
 * them nothing.
 */
export function mixesAgents(sessions: SessionEntry[]): boolean {
  return new Set(sessions.map(conversationAgent).filter(Boolean)).size > 1;
}

const EMPTY_WORKERS: Record<string, SessionEntry[]> = {};
const EMPTY_RUN_FAMILIES: RunFamilies = { workersOf: EMPTY_WORKERS, runs: {} };

/**
 * Whether a sidebar row displays git diff stats (`+N -M`) in its trailing meta slot.
 * Mirrors SessionRowExtras and shares its WeakMap workspace index so per-row checks stay O(1).
 */
export function hasRowDiffStats(
  peers: readonly SessionEntry[],
  workspaces: Record<string, Workspace[]>,
  status: StatusDescription,
): boolean {
  return rowMeta(status, rowDiffTotals(peers, workspaces)).kind === "lines";
}

/** What the row says, in the colours every state word has. */
const PILL_TONE = { working: "working", waiting: "attention", error: "failed" } as const;

/**
 * High-signal compact status pill for active/attention/failing sidebar rows.
 * Idle and completed states — and rows already showing git diff stats (`+N -M`) —
 * return null so calm rows stay uncluttered and session titles remain legible.
 */
export function rowStatusPill(
  status: StatusDescription,
  options?: { hasDiffStats?: boolean },
): { tone: "working" | "waiting" | "error"; label: string } | null {
  // The counts stand for work that went well: a failed turn is said beside them.
  if (status.id === "turn_failed") return { tone: "error", label: status.label };
  if (options?.hasDiffStats) return null;
  switch (status.icon) {
    case "working":
      return { tone: "working", label: "Working" };
    case "approval":
      return { tone: "waiting", label: "Approval" };
    case "attention":
      return { tone: "waiting", label: "Waiting" };
    case "failing":
      return { tone: "error", label: "Error" };
    default:
      return null;
  }
}

const ShowAgents = createContext(false);

/** Quick-jump badge context: while holding Meta (⌘ on macOS, Ctrl elsewhere), rows 1–9 show keycap badges. */
export const QUICK_JUMP_IDLE: { held: boolean; slots: ReadonlyMap<string, number> } = {
  held: false,
  slots: new Map(),
};
export const QuickJumpContext = createContext<{ held: boolean; slots: ReadonlyMap<string, number> }>(QUICK_JUMP_IDLE);

const sameItems = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((value, index) => value === b[index]);

/** The same map as before while it says the same: rows read their number from it, and would all be drawn again for a new one. */
export function useStableSlots(slots: ReadonlyMap<string, number>): ReadonlyMap<string, number> {
  const kept = useRef(slots);
  if (kept.current !== slots && !sameItems([...kept.current].flat(), [...slots].flat())) kept.current = slots;
  return kept.current;
}

function sameBranches(a: Record<string, string | null>, b: Record<string, string | null>): boolean {
  let countA = 0;
  for (const key in a) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) return false;
    countA++;
  }
  let countB = 0;
  for (const _ in b) countB++;
  return countA === countB;
}

/** Each project's group as the object it was before, unless something in it changed, so only a touched project is drawn again. */
function useStableGroups(groups: ConversationGroup[]): ConversationGroup[] {
  const kept = useRef(new Map<string, ConversationGroup>());
  return useMemo(() => {
    const next = groups.map((group) => {
      const last = kept.current.get(group.path);
      const same = !!last && last.name === group.name && last.project === group.project && sameItems(last.sessions, group.sessions) && sameItems(last.archived, group.archived)
        && sameBranches(last.branches, group.branches);
      return same ? last : group;
    });
    kept.current = new Map(next.map((group) => [group.path, group]));
    return next;
  }, [groups]);
}

/**
 * Bring the open session's row into view when it was opened from somewhere else: a link, a notification, the palette,
 * the keyboard. `foldsHolding` names the folds over it, which are unfolded first. The session that is open when the
 * list appears is left as it is, so a relaunch does not undo what the reader folded.
 */
export function useRevealSelected(ref: RefObject<HTMLElement | null>, selectedId: string | null, foldsHolding: (id: string) => string[]) {
  const latest = useRef(foldsHolding);
  latest.current = foldsHolding;
  const shown = useRef(selectedId);
  useEffect(() => {
    if (shown.current === selectedId) return;
    shown.current = selectedId;
    if (!selectedId) return;
    const sections = getPrefs().sidebarSections;
    const folded = latest.current(selectedId).filter((key) => sections[key] === "collapsed");
    if (folded.length) setPrefs({ sidebarSections: { ...sections, ...Object.fromEntries(folded.map((key) => [key, "expanded" as const])) } });
    const show = () => ref.current?.querySelector<HTMLElement>('[data-row-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
    const frame = requestAnimationFrame(show);
    // A fold slides open, so its rows are only where they stay once it has.
    const settled = folded.length ? window.setTimeout(show, 260) : undefined;
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(settled);
    };
  }, [ref, selectedId]);
}

/** Tracks whether the primary command modifier (Meta on macOS, Control elsewhere) is currently held. */
export function useMetaHeld(): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const isMod = (event: globalThis.KeyboardEvent) => (isMac ? event.key === "Meta" : event.key === "Control");
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isMod(event)) setHeld(true);
    };
    const onKeyUp = (event: globalThis.KeyboardEvent) => {
      if (isMod(event) || (isMac ? !event.metaKey : !event.ctrlKey)) setHeld(false);
    };
    const reset = () => setHeld(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, []);
  return held;
}

/**
 * Bind Cmd+1..9 (Ctrl+1..9 off macOS) to switch directly to the visible sidebar
 * session assigned to that quick-jump slot. Respects open modal overlays and any
 * explicit user shortcut override bound to `mod+<n>`. `list` is every session of the sidebar from top to bottom, which
 * Next and Previous session follow; null while it shows something else. `rows`: the row a session folded into another has.
 */
export function useSidebarQuickJump(slots: ReadonlyMap<string, number>, list: readonly string[] | null, rows: ReadonlyMap<string, string>): void {
  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  const ownerRef = useRef<symbol | null>(null);
  if (ownerRef.current === null) ownerRef.current = Symbol("sidebar-quick-jump");
  useEffect(() => {
    setActiveSidebarQuickJumpSlots(ownerRef.current!, slots);
  }, [slots]);
  useEffect(() => {
    setActiveSidebarList(ownerRef.current!, list, rows);
  }, [list, rows]);
  useEffect(() => {
    const owner = ownerRef.current!;
    return () => {
      setActiveSidebarQuickJumpSlots(owner, null);
      setActiveSidebarList(owner, null);
    };
  }, []);
  useEffect(() => {
    const disposers: Array<() => void> = [];
    for (let slot = 1; slot <= 9; slot++) {
      const chord = `mod+${slot}`;
      disposers.push(
        registerHotkey(
          chord,
          () => {
            if (hasEscapeOverlay()) return false;
            const customShortcuts = getPrefs().shortcuts;
            for (const bindings of Object.values(customShortcuts)) {
              if (Array.isArray(bindings) && bindings.includes(chord)) {
                return false;
              }
            }
            for (const [id, num] of slotsRef.current) {
              if (num === slot) {
                selectSession(id);
                return true;
              }
            }
            return false;
          },
          { global: true, priority: 10 },
        ),
      );
    }
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, []);
}

/** Automatically pin an unpinned session when its message activity advances while Auto Pin is enabled. */
export function useAutoPin(sessions: readonly SessionEntry[], enabled: boolean) {
  const seen = useRef<Map<string, string | null> | null>(null);
  useEffect(() => {
    if (!enabled) {
      seen.current = null;
      return;
    }
    if (seen.current === null) {
      seen.current = new Map(sessions.map((s) => [s.id, s.lastMessageAt ?? null]));
      return;
    }
    const prev = seen.current;
    const next = new Map<string, string | null>();
    for (const s of sessions) {
      const stamp = s.lastMessageAt ?? null;
      next.set(s.id, stamp);
      const old = prev.get(s.id);
      if (old !== undefined && stamp && stamp !== old && !s.pinned && !s.archived) {
        void pinSession(s.id, true).catch(() => undefined);
      }
    }
    seen.current = next;
  }, [sessions, enabled]);
}

export const PROJECT_VISIBLE_LIMIT = 6;

/**
 * A project's rows the sidebar draws: the first few, and of the older ones only that of the open session. Opening an
 * older session neither leaves its row out nor unfolds the whole list, to fold it again at the next one.
 */
export function visibleProjectRows<Row>(rows: Row[], all: boolean, isOpen: (row: Row) => boolean): Row[] {
  if (all || rows.length <= PROJECT_VISIBLE_LIMIT) return rows;
  return rows.filter((row, index) => index < PROJECT_VISIBLE_LIMIT || isOpen(row));
}
const NO_WORKSPACES: Workspace[] = [];

/** Persisted scroll offset and expanded "Show N More" projects across sidebar collapse/expand toggles. */
let savedConversationListScrollTop = 0;
const expandedProjectRows = new Set<string>();
let expandedProjectRowsVersion = 0;
const expandedProjectRowsListeners = new Set<() => void>();

function subscribeExpandedProjectRows(listener: () => void) {
  expandedProjectRowsListeners.add(listener);
  return () => { expandedProjectRowsListeners.delete(listener); };
}

function notifyExpandedProjectRows() {
  expandedProjectRowsVersion += 1;
  for (const listener of expandedProjectRowsListeners) listener();
}

/** Whether "Show N more" was pressed in a group, a project's or a bot's. */
export function areRowsExpanded(key: string): boolean {
  return expandedProjectRows.has(key);
}

export function markProjectRowsExpanded(projectKey: string) {
  if (expandedProjectRows.has(projectKey)) return;
  expandedProjectRows.add(projectKey);
  notifyExpandedProjectRows();
}

export function useExpandedProjectRowsVersion(): number {
  return useSyncExternalStore(
    subscribeExpandedProjectRows,
    () => expandedProjectRowsVersion,
    () => expandedProjectRowsVersion,
  );
}

/** Reset persisted scroll position and expanded overflow state (used by tests). */
export function resetSavedSidebarScrollTop() {
  savedConversationListScrollTop = 0;
  if (expandedProjectRows.size > 0) {
    expandedProjectRows.clear();
    notifyExpandedProjectRows();
  }
}

function detachedCheckoutIn(workspaces: readonly Workspace[], session: SessionEntry, branch: string) {
  if (session.worktreeRemoved) return null;
  const checkout = findCheckoutByPath(workspaces, session.cwd);
  if (!checkout || checkout.branch || !checkout.head || (branch && branch !== checkoutLabel(checkout))) return null;
  return { ...checkout, head: checkout.head };
}

type ProjectBranchRow = { key: string; branch: string; sessions: SessionEntry[] };

const projectBranchRowsCache = new WeakMap<
  ConversationGroup,
  { topSessions: readonly SessionEntry[]; topLength: number; workspaces: readonly Workspace[]; workspacesLength: number; rows: ProjectBranchRow[] }
>();

/** Group a project's top-level sessions into visible branch/quick/detached rows, preserving their sorted order and sharing the result across SessionSidebar and ProjectGroup. */
function projectBranchRows(
  group: ConversationGroup,
  topSessions: readonly SessionEntry[],
  workspaces: readonly Workspace[],
): ProjectBranchRow[] {
  const cached = projectBranchRowsCache.get(group);
  if (
    cached &&
    cached.topSessions === topSessions &&
    cached.topLength === topSessions.length &&
    cached.workspaces === workspaces &&
    cached.workspacesLength === workspaces.length
  ) {
    return cached.rows;
  }
  const byBranch = new Map<string, ProjectBranchRow>();
  for (const session of topSessions) {
    const branch = group.branches[session.id] ?? "";
    const detached = branch ? detachedCheckoutIn(workspaces, session, branch) : null;
    const key = isQuickChat(session)
      ? `quick:${session.id}`
      : session.worktreeRemoved
        ? `removed:${session.removedWorkspace?.path ?? session.id}`
        : detached
          ? `detached:${canon(detached.path)}`
          : `branch:${branch}`;
    const entry = byBranch.get(key) ?? { key, branch, sessions: [] };
    entry.sessions.push(session);
    byBranch.set(key, entry);
  }
  const rows = [...byBranch.values()];
  projectBranchRowsCache.set(group, {
    topSessions,
    topLength: topSessions.length,
    workspaces,
    workspacesLength: workspaces.length,
    rows,
  });
  return rows;
}

/** Restore and persist the sidebar list's vertical scroll position across unmounts (e.g. collapse/expand). */
export function useSidebarScrollRestore(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && savedConversationListScrollTop > 0) {
      el.scrollTop = savedConversationListScrollTop;
    }
  }, [ref]);
  return {
    onScroll: (event: React.UIEvent<HTMLElement>) => {
      savedConversationListScrollTop = event.currentTarget.scrollTop;
    },
  };
}

/**
 * Keyboard navigation for the sidebar conversation list: ArrowUp/ArrowDown/Home/End move focus
 * between visible primary row and group buttons (skipping collapsed/inert trees and hover action
 * buttons), and Escape clears bulk-picked rows or blurs the focused row.
 */
export function handleSidebarListKeyDown(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  const target = event.target as HTMLElement | null;
  if (!target) return;
  if (target.closest("input, textarea, select, [contenteditable=true], [role='menu'], [data-row-actions], [aria-roledescription='sortable']")) return;
  if (event.key === "Escape") {
    if (isPickingSessions()) {
      event.preventDefault();
      clearPicked();
      return;
    }
    if (target instanceof HTMLElement && event.currentTarget.contains(target)) {
      target.blur();
    }
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>("button[data-row-trigger]:not(:disabled), button[aria-expanded]:not(:disabled), [role=\"treeitem\"][tabindex=\"0\"]")].filter((button) => {
    if (button.tabIndex < 0) return false;
    if (button.closest("[inert], [aria-hidden='true'], [data-row-actions], [data-testid='list-heading'], [data-testid='machines-heading']")) return false;
    if (button.getAttribute("data-testid") === "lead-fold" || button.getAttribute("data-testid") === "bot-fold") return false;
    // Skip trailing project collapse buttons (the project name button already participates).
    if (button.querySelector("[data-testid='project-fold']")) return false;
    return true;
  });
  if (!items.length) return;
  const index = items.indexOf(target);
  if (index < 0) return;
  event.preventDefault();
  const nextIndex =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? items.length - 1
        : Math.max(0, Math.min(items.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
  const next = items[nextIndex];
  if (next && next !== target) {
    next.focus();
    if (typeof next.scrollIntoView === "function") next.scrollIntoView({ block: "nearest" });
  }
}

/**
 * The sidebar as a chat app draws it: each project with its conversations
 * under it (a chat joins the project its agent works in), then the chats
 * that belong to none. Workspaces and tabs are not levels here; a row names
 * its branch, and the full tree is one click away as the detailed sidebar.
 */
export const SessionSidebar = memo(function SessionSidebar({ onHide, onOpenSettings, onOpenAccount, onSearch, onOpenHome, onNewSession, onOpenIssues, onOpenAgents, onOpenPortfolio, onOpenAutomations, onOpenSkills, visibility: visibilityOverrides }: RailProps) {
  const visibility = useResolvedSidebarVisibility(visibilityOverrides);
  const store = useSessionStore();
  const order = useSidebarOrder();
  const filter = useSidebarFilter();
  const prefs = usePrefs();
  const { sidebarSort } = prefs;
  const groupBy = effectiveSidebarGroupBy(prefs);
  const envFilter = prefs.sidebarEnvironment;
  const metaHeld = useMetaHeld();
  useAutoPin(store.sessions, prefs.sidebarAutoPin);
  const [error, setError] = useState<string | null>(null);
  const [sshHostOpen, setSshHostOpen] = useState(false);
  // A chat on its way into a project: the dialog that chooses how its new session starts there.
  const [moving, setMoving] = useState<{ session: SessionEntry; source: TabEntry; project: Project; worktree: boolean } | null>(null);
  const chatsPath = store.chatsPath ? canon(store.chatsPath) : null;
  const projects = useMemo(
    () => store.projects.filter((project) => !project.archived && canon(project.path) !== chatsPath).sort((a, b) => a.name.localeCompare(b.name)),
    [store.projects, chatsPath],
  );
  const showAgents = useMemo(() => mixesAgents(store.sessions.filter((session) => !session.archived)), [store.sessions]);
  const sectioned = useHasCloudOrganizations();
  // One row per session: a pipeline's reviewer that was opened as a session of its own folds under its author's
  // (PRO-331), as in one list; its branch's row would otherwise be named by it now that rows go by titles (PRO-384).
  const pipelines = useIssuePipelines();
  const reviewers = useMemo(() => legacyReviewerSessions(pipelines, store.sessions), [pipelines, store.sessions]);
  // Unread or Needs you: only the conversations that pass (and the open one), and so only their projects.
  // A bot's chats are listed under the bot (PRO-468), while Bots is on, its section is shown and the bot is there to
  // list them. What a bot started is listed here, in its project, like any other session.
  // Swarm/run child worker sessions stay hidden from the top-level sidebar list (accessible via the Swarm panel).
  const { bots } = useBotStore();
  const botsShown = visibility.showBots && envFilter !== "remote";
  const underBots = useMemo(() => splitBotSessions(store.sessions, visibility.showBots ? bots : []).under, [store.sessions, bots, visibility.showBots]);
  const botGroups = useBotSidebarGroups(visibility.showWorkerSessions);
  const hasViewFilter =
    prefs.sidebarLastActivity !== "any" ||
    !prefs.sidebarShowAutomations ||
    !prefs.sidebarShowPlugins;
  // Selection only affects view filtering when an active view filter could otherwise hide the selected row.
  const viewFilterSelectedId = hasViewFilter ? store.selectedSessionId : null;
  const aside = useSetAside(store.sessions);
  // Selection only affects what is set aside when the open chat is: then it stays in the list.
  const asideSelectedId = store.selectedSessionId && aside.has(store.selectedSessionId) ? store.selectedSessionId : null;
  const listed = useMemo(
    () =>
      store.sessions.filter(
        (session) =>
          // Set aside, it has its place at the end of the list; the open one never leaves the list.
          (!aside.has(session.id) || session.id === asideSelectedId) &&
          !reviewers.has(session.id) &&
          !underBots.has(session.id) &&
          (visibility.showWorkerSessions || !isHiddenWorkerSession(session)) &&
          (!filter.active || filter.shows(session.id)) &&
          passesSidebarViewFilters(session, prefs, viewFilterSelectedId),
      ),
    [aside, asideSelectedId, filter, store.sessions, viewFilterSelectedId, reviewers, underBots, visibility.showWorkerSessions, prefs],
  );
  const setAsideList = useMemo(() => orderConversations(asideRows(store.sessions, aside, asideSelectedId), null, false, sidebarSort, order), [store.sessions, aside, asideSelectedId, sidebarSort, order]);
  // Selection only affects live list membership when the open session itself is archived.
  const archivedSelectedId = useMemo(() => {
    if (!store.selectedSessionId) return null;
    const selected = store.sessions.find((session) => session.id === store.selectedSessionId);
    return selected?.archived ? selected.id : null;
  }, [store.sessions, store.selectedSessionId]);
  const archivedList = useMemo(
    () =>
      archivedConversations(
        store.sessions.filter(
          (session) =>
            !reviewers.has(session.id) &&
            !underBots.has(session.id) &&
            (visibility.showWorkerSessions || !isHiddenWorkerSession(session)) &&
            (filter.filter !== "all" || !filter.active || filter.shows(session.id)),
        ),
        sidebarSort,
        order,
      ),
    [store.sessions, reviewers, underBots, visibility.showWorkerSessions, filter, sidebarSort, order],
  );
  const onNavView = !store.selectedSessionId && !store.selectedCloudWorkspace;
  const activeNavView = onNavView ? store.view : null;
  const { sections: localSections } = useLocalSections();
  // Pinned sessions leave their project or section for the Pinned group at the top (02.04).
  const pinned = useMemo(() => listed.filter((session) => session.pinned && !session.archived), [listed]);
  const unpinned = useMemo(() => (pinned.length ? listed.filter((session) => !session.pinned || session.archived) : listed), [listed, pinned]);
  const sectionedSessions = useMemo(() => groupLocalSessions(unpinned, localSections), [unpinned, localSections]);
  // Where a project nests the sessions others started (orchestration), a quick chat goes to its parent's project too.
  const experimental = useExperimentalSettings();
  const nestChildren = experimental?.orchestratorRuns === true;
  const portfolioOn = experimental?.portfolio === true;
  const { groups: rawGroups, chats } = useMemo(
    () => groupConversations(sectionedSessions.ungrouped, store.projects, chatsPath, store.workspaces, archivedSelectedId, !filter.active && !hasViewFilter, false, sidebarSort, order, nestChildren),
    [sectionedSessions, store.projects, chatsPath, store.workspaces, archivedSelectedId, filter.active, hasViewFilter, sidebarSort, order, nestChildren],
  );

  // Repo grouping merges checkouts sharing the same repository name when Group By → Repo is chosen.
  const allGroups = useMemo(() => {
    if (groupBy !== "repo") return rawGroups;
    const byRepo = new Map<string, ConversationGroup>();
    for (const group of rawGroups) {
      const repoKey = group.name.toLowerCase();
      const existing = byRepo.get(repoKey);
      if (!existing) {
        byRepo.set(repoKey, { ...group, sessions: [...group.sessions], archived: [...group.archived], branches: { ...group.branches } });
      } else {
        existing.sessions.push(...group.sessions);
        existing.archived.push(...group.archived);
        Object.assign(existing.branches, group.branches);
      }
    }
    const merged = [...byRepo.values()].map((group) => ({
      ...group,
      sessions: orderConversations(group.sessions, archivedSelectedId, false, sidebarSort, order),
      archived: archivedConversations(group.archived, sidebarSort, order),
    }));
    return order.custom ? merged : sortConversationGroups(merged, sidebarSort);
  }, [rawGroups, groupBy, archivedSelectedId, sidebarSort, order]);

  // Hide project (02.14): out of the sidebar, its sessions still running. A filter that a hidden project's session
  // passes still shows it, and the open session keeps its project there.
  const hiddenSelectedId = useMemo(() => {
    if (!store.selectedSessionId) return null;
    return allGroups.some((group) => group.project?.hidden && group.sessions.some((session) => session.id === store.selectedSessionId))
      ? store.selectedSessionId
      : null;
  }, [allGroups, store.selectedSessionId]);
  const groups = useStableGroups(
    useMemo(
      () => allGroups.filter((group) => !group.project?.hidden || filter.active || (hiddenSelectedId !== null && group.sessions.some((session) => session.id === hiddenSelectedId))),
      [allGroups, filter.active, hiddenSelectedId],
    ),
  );
  const hiddenProjects = useMemo(() => projects.filter((project) => project.hidden && !groups.some((group) => canon(group.path) === canon(project.path))), [projects, groups]);
  const showLocal = envFilter !== "remote";
  const showRemote = envFilter !== "local";
  const isRemoteProjectFilter = Boolean(prefs.sidebarProject && !isLocalKey(prefs.sidebarProject));
  // Dedicated Archived Sub-View: when Show archived is active on local/all views (and no live filter or remote project filter overrides it), swap the list cleanly.
  const showArchived = showLocal && !isRemoteProjectFilter && store.showArchived && filter.filter === "all";
  const expandedRowsVersion = useExpandedProjectRowsVersion();
  const picking = usePickingSessions();
  const runs = useRunsByLead(nestChildren);
  const hasSections = localSections.length > 0;
  const sectionedGroups = useMemo(
    () => sectionedSessions.sections.map(({ section, items }) => ({
      section,
      items: orderConversations(items, archivedSelectedId, false, sidebarSort, order),
    })),
    [sectionedSessions.sections, archivedSelectedId, sidebarSort, order],
  );
  // Compute project branch rows, session-to-row indices, and the full ordered sidebar list independently
  // of `store.selectedSessionId` so clicking a session never rebuilds rows across every project.
  const { list: sidebarList, orderedPinned, projectEntries } = useMemo(() => {
    if (!showLocal || showArchived) {
      return {
        list: null as string[] | null,
        orderedPinned: [] as SessionEntry[],
        projectEntries: [] as Array<{
          projectKey: string;
          groupOpen: boolean;
          live: ProjectBranchRow[];
          sessionToLiveIndex: Map<string, number>;
        }>,
      };
    }
    const list = new Set<string>();
    const addToList = (id: string) => {
      list.add(id);
    };
    if (botsShown) placeBotSessions(botGroups, isFoldOpen(prefs.sidebarSections, "list:bots", true), addToList);
    // `pinned` already excludes archived sessions, so ordering does not depend on `selectedSessionId`.
    const orderedPinned = orderConversations(pinned, null, false, sidebarSort, order);
    for (const s of orderedPinned) list.add(s.id);
    for (const { section, items } of sectionedGroups) {
      const { shown, folded } = sectionRows(section, items, { portfolioOn, filtered: filter.active });
      for (const s of shown) list.add(s.id);
      for (const s of folded) list.add(s.id);
    }
    const projectsHeading = sectioned || hasSections || groupBy === "environment";
    const projectsOpen = !projectsHeading || isFoldOpen(prefs.sidebarSections, "list:projects", true);
    const projectFiltered = filter.active || hasViewFilter;
    const projectEntries: Array<{
      projectKey: string;
      groupOpen: boolean;
      live: ProjectBranchRow[];
      sessionToLiveIndex: Map<string, number>;
    }> = [];
    for (const group of groups) {
      const projectKey = canon(group.path);
      const groupOpen = projectsOpen && (projectFiltered || isFoldOpen(prefs.sidebarSections, `project:${projectKey}`, true));
      const workspaces = store.workspaces[group.path] ?? NO_WORKSPACES;
      const nested: ReturnType<typeof nestWorkers> = nestChildren ? nestWorkers(group.sessions, runs) : { top: group.sessions, workersOf: EMPTY_WORKERS };
      const branchRows = projectBranchRows(group, nested.top, workspaces);
      const live: ProjectBranchRow[] = [];
      const removed: ProjectBranchRow[] = [];
      for (const entry of branchRows) {
        if (entry.key.startsWith("removed:")) removed.push(entry);
        else live.push(entry);
      }
      const sessionToLiveIndex = new Map<string, number>();
      // A session's place in the list, with the workers drawn under it, whether or not its row has a number.
      const place = (sessions: readonly SessionEntry[], liveIndex: number | null) => {
        for (const s of sessions) {
          if (liveIndex !== null && !sessionToLiveIndex.has(s.id)) sessionToLiveIndex.set(s.id, liveIndex);
          if (list.has(s.id)) continue;
          list.add(s.id);
          const workers = nested.workersOf[s.id];
          if (workers?.length) place(workers, liveIndex);
        }
      };
      for (let i = 0; i < live.length; i++) place(live[i].sessions, i);
      for (const entry of removed) place(entry.sessions, null);
      projectEntries.push({ projectKey, groupOpen, live, sessionToLiveIndex });
    }
    for (const s of chats) list.add(s.id);
    return { list: [...list], orderedPinned, projectEntries };
  }, [
    botsShown,
    botGroups,
    showLocal,
    showArchived,
    pinned,
    prefs.sidebarSections,
    store.workspaces,
    sidebarSort,
    order,
    sectionedGroups,
    portfolioOn,
    filter.active,
    hasViewFilter,
    sectioned,
    hasSections,
    groupBy,
    groups,
    nestChildren,
    runs,
    chats,
  ]);
  const quickJumpSlots = useMemo(() => {
    const slots = new Map<string, number>();
    if (!showLocal || showArchived) return slots;
    // Only the first 9 rows drawn on screen receive quick-jump numbers, so stop as soon as all 9 are filled.
    const push = (id: string, drawn = true) => {
      if (!drawn || slots.size >= 9 || slots.has(id)) return;
      slots.set(id, slots.size + 1);
    };
    if (botsShown) placeBotSessions(botGroups, isFoldOpen(prefs.sidebarSections, "list:bots", true), push);
    if (slots.size >= 9) return slots;
    const pinnedOpen = !visibility.showPinnedHeader || isFoldOpen(prefs.sidebarSections, "pinned", true);
    if (pinnedOpen) {
      for (const s of orderedPinned) {
        push(s.id, true);
        if (slots.size >= 9) return slots;
      }
    }
    for (const { section, items } of sectionedGroups) {
      const open = filter.active || isFoldOpen(prefs.sidebarSections, `local-section:${section.id}`, true);
      if (!open) continue;
      const { shown } = sectionRows(section, items, { portfolioOn, filtered: filter.active });
      for (const s of shown) {
        push(s.id, true);
        if (slots.size >= 9) return slots;
      }
    }
    const projectFiltered = filter.active || hasViewFilter;
    const tabbedBranch = branchSessionsAsTabs(prefs);
    const asTabs = tabbedBranch && !picking;
    const selectedId = store.selectedSessionId;
    for (const { projectKey, groupOpen, live, sessionToLiveIndex } of projectEntries) {
      if (!groupOpen) continue;
      const showAll = projectFiltered || expandedProjectRows.has(projectKey);
      const selectedIdx = selectedId ? sessionToLiveIndex.get(selectedId) : undefined;
      const limit = showAll ? live.length : Math.min(live.length, PROJECT_VISIBLE_LIMIT);
      const pushEntry = (entry: ProjectBranchRow, holdsSelected: boolean) => {
        const { key, branch, sessions } = entry;
        if (key.startsWith("quick:")) {
          push(sessions[0].id);
        } else if (sessions.length === 1 || asTabs) {
          const tabbed = sessions.filter((s) => s.tabs.length > 0);
          const bare = sessions.filter((s) => !s.tabs.length);
          if (!bare.length || sessions.length === 1) {
            push((sessions.find((s) => s.id === selectedId) ?? sessions[0]).id);
          } else {
            if (tabbed.length > 0) push((tabbed.find((s) => s.id === selectedId) ?? tabbed[0]).id);
            for (const s of bare) push(s.id);
          }
        } else {
          const foldKey = key.startsWith("branch:") ? branch : key;
          const branchOpen =
            isFoldOpen(prefs.sidebarSections, `branch:${projectKey}:${foldKey}`, false) ||
            holdsSelected ||
            projectFiltered ||
            (tabbedBranch && picking);
          if (branchOpen) {
            for (const s of sessions) push(s.id);
          }
        }
      };
      for (let i = 0; i < limit; i++) {
        pushEntry(live[i], selectedIdx === i);
        if (slots.size >= 9) return slots;
      }
      if (!showAll && selectedIdx !== undefined && selectedIdx >= PROJECT_VISIBLE_LIMIT && selectedIdx < live.length) {
        pushEntry(live[selectedIdx], true);
        if (slots.size >= 9) return slots;
      }
    }
    if (isFoldOpen(prefs.sidebarSections, "list:chats", true)) {
      for (const s of chats) {
        push(s.id, true);
        if (slots.size >= 9) return slots;
      }
    }
    return slots;
  }, [
    botsShown,
    botGroups,
    showLocal,
    showArchived,
    orderedPinned,
    visibility.showPinnedHeader,
    prefs,
    store.selectedSessionId,
    sectionedGroups,
    portfolioOn,
    filter.active,
    hasViewFilter,
    picking,
    projectEntries,
    chats,
    expandedRowsVersion,
  ]);
  const shownSlots = useStableSlots(quickJumpSlots);
  // Rows only read quick-jump slots while Meta/Ctrl is held, so keep context identity constant while idle.
  const quickJumpValue = useMemo(
    () => (metaHeld ? { held: true, slots: shownSlots } : QUICK_JUMP_IDLE),
    [metaHeld, shownSlots],
  );
  useSidebarQuickJump(shownSlots, sidebarList, reviewers);
  const run = (action: () => Promise<unknown>) => () => {
    action().then(() => setError(null), (cause) => setError(errorMessage(cause)));
  };
  const newChat = run(() => startChat());
  const move = (session: SessionEntry, project: Project, worktree: boolean) => {
    const source = session.tabs.find((tab) => tab.id === session.activeTab) ?? session.tabs[0];
    if (!source) throw new Error("This chat has no conversation to carry over.");
    setError(null);
    setMoving({ session, source, project, worktree: worktree && project.kind !== "folder" });
  };
  const startInProject = useCallback((projectPath: string, place: { cwd: string } | { fromBranch: string }) => {
    startChat({ projectPath, ...place }).then(() => setError(null), (cause) => setError(errorMessage(cause)));
  }, []);
  const linkChat = useRef<LinkChat>(null!);
  linkChat.current = {
    move: (session, project, worktree) => run(async () => move(session, project, worktree))(),
    addProject: (session, worktree) => run(async () => {
      const dir = await openDialog({ directory: true, multiple: false, title: "Link this chat to a project" });
      if (typeof dir !== "string") return;
      move(session, await addProject(dir), worktree);
    })(),
  };
  // A chat linked to nothing, archived or not: it may still be linked to a project.
  const chatRow = (session: SessionEntry) => <LinkableChatRow key={session.id} session={session} selected={store.selectedSessionId === session.id} projects={projects} link={linkChat} />;

  // A session in a section or the Pinned group names its project in its tooltip; its row is its title (02.14).
  const sectionRow = (session: SessionEntry, inPinned = false) => {
    const link = conversationLink(session, store.projects, chatsPath, store.workspaces);
    return link ? <ConversationRow key={session.id} session={session} selected={store.selectedSessionId === session.id} branch={link.branch} locationLabel={locationOf(link)} linkTo={null} inPinned={inPinned} /> : chatRow(session);
  };
  const addProjectMenu = <AddProjectMenu run={(action) => run(async () => action.run())()} onConnectSsh={() => setSshHostOpen(true)} />;
  const navRef = useRef<HTMLElement | null>(null);
  const scrollRestore = useSidebarScrollRestore(navRef);
  useRevealSelected(navRef, store.selectedSessionId, (id) => {
    if (!showLocal || showArchived) return [];
    const underBot = botsShown ? botFoldsHolding(botGroups, id) : [];
    if (underBot.length) return underBot;
    if (pinned.some((session) => session.id === id)) return visibility.showPinnedHeader ? ["pinned"] : [];
    const section = sectionedGroups.find(({ items }) => items.some((session) => session.id === id));
    if (section) return [`local-section:${section.section.id}`];
    const group = groups.find(({ sessions }) => sessions.some((session) => session.id === id));
    if (group) return ["list:projects", `project:${canon(group.path)}`];
    return chats.some((session) => session.id === id) ? ["list:chats"] : [];
  });
  const openArchivedSubView = () => {
    if (filter.filter !== "all") setSidebarFilter("all");
    setShowArchived(true);
    requestAnimationFrame(() => {
      navRef.current?.querySelector<HTMLElement>('[data-testid="sidebar-archived-view"]')?.focus({ preventScroll: true });
    });
  };

  return (
    <div className="flex h-full min-h-0 w-full shrink-0 flex-col overflow-hidden" data-testid="sidebar-rail">
      <SidebarTitlebar
        onHide={onHide}
        onOpenHome={onOpenHome}
        onSearch={onSearch}
        homeActive={activeNavView === "home"}
      />

      <div className="shrink-0 px-2">
        <AppDestinations
          onOpenHome={onOpenHome}
          onNewSession={onNewSession}
          onSearch={onSearch}
          onOpenIssues={onOpenIssues}
          onOpenAgents={onOpenAgents}
          onOpenPortfolio={onOpenPortfolio}
          onOpenAutomations={onOpenAutomations}
          onOpenSkills={onOpenSkills}
          visibility={visibility}
        />
      </div>

      {error && <div className="mx-2 mt-1.5 shrink-0 rounded-control px-2.5 py-1.5 text-body text-pill-error-fg ring-1 ring-inset ring-pill-error-border">{error}</div>}

      <SidebarOrderError />
      <SidebarVisibilityContext.Provider value={visibility}>
      <QuickJumpContext.Provider value={quickJumpValue}>
      <ShowAgents.Provider value={showAgents}>
      <nav
        ref={navRef}
        onScroll={scrollRestore.onScroll}
        onKeyDown={handleSidebarListKeyDown}
        className="mt-2 min-h-0 flex-1 basis-0 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-gutter-stable px-2 pb-2"
        aria-label="Conversations"
        data-testid="conversation-list"
      >
        {showArchived ? (
          <ArchivedSidebarView
            sessions={showLocal ? archivedList : []}
            projects={store.projects}
            chatsPath={chatsPath}
            workspaces={store.workspaces}
            selectedId={store.selectedSessionId}
            onBack={() => setShowArchived(false)}
          />
        ) : null}
        {showArchived && showRemote && (
          // Machines' and organizations' archives are reachable here too (cloud lists show only archived sessions while it is on).
          <>
            <MachinesSection archivedOnly />
            <CloudOrganizations onOpenOrganizations={() => onOpenSettings("organizations")} />
          </>
        )}
        {showArchived ? null : (
        <>
        {/* How many wait, and the way to the first; the dot on Overview only says that some do. */}
        <NeedsYouLine />
        {/* Bots (SuperDesign 45.01): expandable per-bot session tree when experimental Bots is enabled. */}
        {botsShown && <BotsSidebarSection groups={botGroups} />}
        <ListHeading
          label={hasSections ? "Sections" : groupBy === "repo" ? "Repos" : groupBy === "environment" ? "Environments" : "Projects"}
          actions={<><ViewMenu />{showLocal && !sectioned && addProjectMenu}</>}
        />
        {showLocal && (
          <>
            <PinnedGroup sessions={pinned} selectedId={store.selectedSessionId} showArchived={false}>{(session) => sectionRow(session, true)}</PinnedGroup>
            <LocalSidebarSections
              groups={sectionedGroups}
              filtered={filter.active}
              renderSession={(session) => sectionRow(session)}
            />
            {groups.length === 0 && chats.length === 0 && filter.active ? (
              // Nothing local passed; the organizations below may still hold something that did.
              filter.count === 0 && pinned.length === 0 ? <FilteredEmpty text={filter.empty} /> : null
            ) : groups.length === 0 && hiddenProjects.length === 0 && chats.length === 0 && !hasSections && pinned.length === 0 ? (
              <button
                type="button"
                onClick={newChat}
                className="tx-control mt-1 flex w-full flex-col items-center gap-1.5 rounded-panel px-3.5 py-6 text-center text-support text-faint outline-none transition-colors hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <SquarePen className="size-4" />
                Start a chat. It joins a project as soon as it works in one.
              </button>
            ) : (
              <>
                {(groups.length > 0 || hiddenProjects.length > 0) && (
                  // With cloud organizations or Environment grouping, Local is a row like theirs; beside sections, projects get a heading of their own.
                  <ListSection
                    id="projects"
                    label={groupBy === "environment" ? ThisComputer : sectioned ? "Local" : "Projects"}
                    mark={groupBy === "environment" ? <Monitor className="size-3.5 shrink-0 text-muted-foreground" /> : sectioned ? <Laptop className="size-3.5 shrink-0 text-muted-foreground" /> : undefined}
                    note={sectioned && groupBy !== "environment" ? ThisComputer : undefined}
                    heading={sectioned || hasSections || groupBy === "environment"}
                    actions={sectioned ? addProjectMenu : undefined}
                  >
                    <SidebarSortList kind="projects" items={groups.map((group) => ({ id: canon(group.path), name: group.name }))}>
                    {groups.map((group) => {
                      // Scope selection to the group that actually holds it so untouched ProjectGroups keep memoization intact.
                      const groupSelectedId = store.selectedSessionId && group.sessions.some((session) => session.id === store.selectedSessionId)
                        ? store.selectedSessionId
                        : null;
                      return (
                        <ProjectGroup
                          key={group.path}
                          group={group}
                          hasSections={hasSections}
                          filtered={filter.active || hasViewFilter}
                          selectedId={groupSelectedId}
                          workspaces={store.workspaces[group.path] ?? NO_WORKSPACES}
                          openOverviewOnClick={visibility.projectHeaderOpensOverview}
                          onNewSession={startInProject}
                        />
                      );
                    })}
                    </SidebarSortList>
                    <CleanupLine />
                    <HiddenProjects projects={hiddenProjects} />
                  </ListSection>
                )}
                {chats.length > 0 && (
                  <ListSection id="chats" label="Chats">
                    <ul className="flex flex-col">
                      <SidebarSortList items={chats.map((s) => ({ id: s.id, name: conversationTitle(s) }))}>{chats.map(chatRow)}</SidebarSortList>
                    </ul>
                  </ListSection>
                )}
              </>
            )}
          </>
        )}
        {showRemote && (
          <>
            <MachinesSection />
            <CloudOrganizations onOpenOrganizations={() => onOpenSettings("organizations")} />
          </>
        )}
        {showLocal && <SetAsideList sessions={setAsideList}>{(session) => sectionRow(session)}</SetAsideList>}
        </>
        )}
      </nav>
      </ShowAgents.Provider>
      </QuickJumpContext.Provider>
      </SidebarVisibilityContext.Provider>
      {moving && (
        <Suspense fallback={null}>
          <ContinuationDialog
            session={moving.session}
            source={moving.source}
            into={{ project: moving.project, worktree: moving.worktree }}
            onClose={() => setMoving(null)}
            onLateError={setError}
          />
        </Suspense>
      )}
      {sshHostOpen && (
        <Suspense fallback={null}>
          <OpenSshHostDialog open={sshHostOpen} onOpenChange={setSshHostOpen} />
        </Suspense>
      )}

      <AnnouncementCard />
      <SidebarBulkBar sessions={store.sessions} listRef={navRef} />
      {!showArchived && showLocal && (
        <ArchivedFooterEntry count={archivedList.length} onOpen={openArchivedSubView} />
      )}
      <SidebarFooter
        showAccountFooter={visibility.showAccountFooter}
        onOpenAccount={onOpenAccount}
        onOpenSettings={onOpenSettings}
      />
    </div>
  );
});

/** Pinned footer disclosure row opening the dedicated Archived sub-view (hidden when count === 0). */
export function ArchivedFooterEntry({ count, onOpen }: { count: number; onOpen: () => void }) {
  if (count <= 0) return null;
  return (
    <button
      type="button"
      data-testid="sidebar-archived-entry"
      onClick={(event) => {
        if (event.detail > 0) event.currentTarget.blur();
        onOpen();
      }}
      className="mx-2 mb-1 flex h-8 shrink-0 items-center gap-2 rounded-lg px-2.5 text-body text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
    >
      <Archive aria-hidden className="size-4 shrink-0 text-faint" />
      <span className="min-w-0 flex-1 truncate text-left">Archived</span>
      <span
        data-testid="sidebar-archived-count"
        className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-md bg-veil-raised px-1.5 font-mono text-code tabular-nums text-muted-foreground"
      >
        {count}
      </span>
      <ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" />
    </button>
  );
}

/** Dedicated Archived sub-view inside the sidebar scroller: searchable, preserves custom section membership & project grouping, with sortable order and 1-click Unarchive & Delete. */
export function ArchivedSidebarView({
  sessions,
  projects,
  chatsPath,
  workspaces,
  selectedId,
  groupByStatus = false,
  onBack,
}: {
  sessions: SessionEntry[];
  projects: Project[];
  chatsPath: string | null;
  workspaces: Record<string, Workspace[]>;
  selectedId: string | null;
  groupByStatus?: boolean;
  onBack: () => void;
}) {
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const prevCountRef = useRef(sessions.length);
  useEffect(() => {
    const prev = prevCountRef.current;
    prevCountRef.current = sessions.length;
    if (prev > 0 && sessions.length === 0) {
      onBackRef.current();
    }
  }, [sessions.length]);
  const { sections: localSections } = useLocalSections();
  const projectsByPath = useMemo(() => indexProjectsByPath(projects), [projects]);
  const needle = query.trim().toLocaleLowerCase();
  const grouped = useMemo(() => {
    const linkCache = new Map<string, ReturnType<typeof conversationLink>>();
    const resolveLink = (session: SessionEntry) => {
      if (linkCache.has(session.id)) return linkCache.get(session.id) ?? null;
      const link = conversationLink(session, projects, chatsPath, workspaces, projectsByPath);
      linkCache.set(session.id, link);
      return link;
    };
    const matching = needle
      ? sessions.filter((session) => {
          const link = resolveLink(session);
          const haystack = [conversationTitle(session), link?.name, link?.branch, session.branch, session.cwd]
            .filter(Boolean)
            .join(" ")
            .toLocaleLowerCase();
          return haystack.includes(needle);
        })
      : sessions;
    const bySection = groupLocalSessions(matching, localSections);
    const sections = bySection.sections.filter(({ items }) => items.length > 0);
    const projectGroups = new Map<string, { path: string; name: string; project: Project | null; sessions: SessionEntry[]; branches: Record<string, string | null> }>();
    const chats: SessionEntry[] = [];
    for (const session of bySection.ungrouped) {
      const link = resolveLink(session);
      if (!link) {
        chats.push(session);
        continue;
      }
      const key = canon(link.path);
      const group = projectGroups.get(key) ?? { path: link.path, name: link.name, project: link.project, sessions: [], branches: {} };
      group.sessions.push(session);
      group.branches[session.id] = link.branch;
      projectGroups.set(key, group);
    }
    return { sections, groups: [...projectGroups.values()], chats, links: linkCache };
  }, [sessions, localSections, projects, projectsByPath, chatsPath, workspaces, needle]);
  const shownCount =
    grouped.sections.reduce((sum, entry) => sum + entry.items.length, 0) +
    grouped.groups.reduce((sum, g) => sum + g.sessions.length, 0) +
    grouped.chats.length;

  const archivedRow = (session: SessionEntry, explicitBranch?: string | null, explicitLocation?: string) => {
    const link = explicitBranch !== undefined
      ? null
      : (grouped.links.get(session.id) ?? conversationLink(session, projects, chatsPath, workspaces, projectsByPath));
    return (
      <ConversationRow
        key={session.id}
        session={session}
        selected={session.id === selectedId}
        branch={explicitBranch !== undefined ? explicitBranch : (link?.branch ?? null)}
        locationLabel={explicitLocation ?? (link ? locationOf(link) : undefined)}
        linkTo={null}
        inArchive
      />
    );
  };

  const handleArchivedKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (target && target.dataset.testid !== "sidebar-archived-search" && target.closest("input, textarea, select, [contenteditable=true]")) return;
    if (hasEscapeOverlay()) return;
    if (isPickingSessions()) {
      event.preventDefault();
      event.stopPropagation();
      clearPicked();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (query) {
      setQuery("");
    } else {
      onBack();
    }
  };

  return (
    <div
      data-testid="sidebar-archived-view"
      tabIndex={-1}
      onKeyDown={handleArchivedKeyDown}
      className="flex min-w-0 flex-col outline-none"
    >
      <div className="sticky top-0 z-10 bg-(--surface-shell,var(--surface-chrome)) pb-2">
        <div className="flex h-8 min-w-0 items-center gap-1">
          <Button
            variant="ghost"
            size="xs"
            data-testid="sidebar-archived-back"
            aria-label="Back to active sessions"
            onClick={(event) => {
              if (event.detail > 0) event.currentTarget.blur();
              onBack();
            }}
            className="shrink-0 gap-1.5 rounded-lg px-2 text-body font-medium text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          >
            <ArrowLeft className="size-3.5" />
            <span>Active</span>
          </Button>
          <span
            title={`Archived (${sessions.length})`}
            className="ml-auto min-w-0 truncate pr-1 text-body font-medium tabular-nums text-muted-foreground"
          >
            Archived ({sessions.length})
          </span>
        </div>
        <div className="relative mt-1 min-w-0">
          <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter archived sessions…"
            aria-label="Filter archived sessions"
            {...NO_AUTOCORRECT_INPUT_PROPS}
            data-testid="sidebar-archived-search"
            className="h-8 w-full min-w-0 rounded-lg border border-border-subtle bg-well pl-8 pr-7 text-body text-foreground placeholder:text-placeholder outline-none transition-colors focus:border-ring/60 focus:ring-2 focus:ring-inset focus:ring-ring/30"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear filter"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
              className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-md text-faint outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      </div>

      {sessions.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-3 py-8 text-center text-support text-faint" data-testid="sidebar-archived-empty">
          <p>No archived sessions.</p>
          <Button
            variant="ghost"
            size="xs"
            onClick={onBack}
            className="h-7 rounded-lg px-2.5 text-body font-medium text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          >
            Back to active
          </Button>
        </div>
      ) : shownCount === 0 ? (
        <div className="flex flex-col items-center gap-2 px-3 py-8 text-center text-support text-faint" data-testid="sidebar-archived-no-matches">
          <p className="max-w-full break-words leading-relaxed">
            No archived sessions matching “<span className="text-muted-foreground">{query.trim()}</span>”.
          </p>
          <Button
            variant="ghost"
            size="xs"
            data-testid="sidebar-archived-clear-search"
            onClick={() => {
              setQuery("");
              searchInputRef.current?.focus();
            }}
            className="h-7 rounded-lg px-2.5 text-body font-medium text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          >
            Clear search
          </Button>
        </div>
      ) : (
        <>
          {grouped.sections.map(({ section, items }) => (
            <section key={section.id} aria-label={`${section.name} section`} data-local-section={section.id} className="mb-2.5 last:mb-0">
              <div className="flex h-7 items-center gap-2 px-2.5 text-body font-medium text-muted-foreground">
                {section.emoji ? <span aria-hidden className="max-w-6 truncate text-dense leading-none">{section.emoji}</span> : <Layers aria-hidden className="size-3.5 shrink-0 text-accent" />}
                <span className="min-w-0 flex-1 truncate">{section.name}</span>
                <span className="shrink-0 font-mono text-code tabular-nums text-faint">{items.length}</span>
              </div>
              <ul className="flex flex-col [--indent:10px]">
                {groupByStatus ? (
                  <SortableStatusGroups sessions={items} scope={`local-section:${section.id}:archived`} filtered={!!needle}>
                    {(session) => archivedRow(session)}
                  </SortableStatusGroups>
                ) : (
                  <SidebarSortList items={items.map((s) => ({ id: s.id, name: conversationTitle(s) }))}>
                    {items.map((session) => archivedRow(session))}
                  </SidebarSortList>
                )}
              </ul>
            </section>
          ))}
          {grouped.groups.map((group) => (
            <div key={group.path} role="group" aria-label={group.name} className="mb-2.5 last:mb-0">
              <div className="flex h-7 items-center gap-2 px-2.5 text-body font-medium text-muted-foreground" title={group.path}>
                {group.project ? <ProjectGlyph project={group.project} size={14} /> : <Folder className="size-3.5 shrink-0 text-faint" />}
                <span className="min-w-0 flex-1 truncate">{group.name}</span>
                <span className="shrink-0 font-mono text-code tabular-nums text-faint">{group.sessions.length}</span>
              </div>
              <ul className="flex flex-col [--indent:10px]">
                {groupByStatus ? (
                  <SortableStatusGroups sessions={group.sessions} scope={`local:archived:${canon(group.path)}`} filtered={!!needle}>
                    {(session) => archivedRow(session, group.branches[session.id] || null, group.branches[session.id] ? `${group.name} · ${group.branches[session.id]}` : group.name)}
                  </SortableStatusGroups>
                ) : (
                  <SidebarSortList items={group.sessions.map((s) => ({ id: s.id, name: conversationTitle(s) }))}>
                    {group.sessions.map((session) => archivedRow(session, group.branches[session.id] || null, group.branches[session.id] ? `${group.name} · ${group.branches[session.id]}` : group.name))}
                  </SidebarSortList>
                )}
              </ul>
            </div>
          ))}
          {grouped.chats.length > 0 && (
            <section aria-label="Chats" className="mb-2.5 last:mb-0">
              <div className="flex h-7 items-center gap-2 px-2.5 text-dense font-medium text-faint">
                <span className="min-w-0 flex-1 truncate">Chats</span>
                <span className="shrink-0 font-mono text-code tabular-nums text-faint">{grouped.chats.length}</span>
              </div>
              <ul className="flex flex-col">
                {groupByStatus ? (
                  <SortableStatusGroups sessions={grouped.chats} scope="local:archived:chats" filtered={!!needle}>
                    {(session) => archivedRow(session, null)}
                  </SortableStatusGroups>
                ) : (
                  <SidebarSortList items={grouped.chats.map((s) => ({ id: s.id, name: conversationTitle(s) }))}>
                    {grouped.chats.map((session) => archivedRow(session, null))}
                  </SidebarSortList>
                )}
              </ul>
            </section>
          )}
        </>
      )}

    </div>
  );
}

/** Shared look of the footer's icon buttons: square, calm, inset focus ring; narrower only through the footer's container query. */
const FOOTER_ICON =
  "size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 [&_svg]:size-4 @max-[260px]/sidebar-footer:size-6";

/**
 * The sidebar's footer: one quiet row. Settings leads, then Pull requests where there are any; Update and the
 * account sit at the far end. Usage is the status bar's. The full account bar stays behind `showAccountFooter`.
 */
export function SidebarFooter({
  showAccountFooter,
  onOpenAccount,
  onOpenSettings,
}: {
  showAccountFooter: boolean;
  onOpenAccount: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
}) {
  if (showAccountFooter) {
    return (
      // The same container name as the icon row, so the buttons tighten the same way in either.
      <div className="@container/sidebar-footer shrink-0">
      <div className="flex items-center gap-1 overflow-hidden px-2.5 py-2 @max-[260px]/sidebar-footer:gap-0.5 @max-[260px]/sidebar-footer:px-1.5" data-testid="sidebar-account-row">
        {/* The account; Settings keeps the far end. */}
        <div className="min-w-8 flex-1">
          <AccountSidebarEntry onOpenAccount={onOpenAccount} />
        </div>
        <AgentUpdatesButton className={FOOTER_ICON} />
        <UpdateButton compact />
        <WithTooltip label="Settings" shortcut="app.settings" side="top">
          <Button variant="ghost" size="icon-sm" className={FOOTER_ICON} aria-label="Settings" onClick={() => onOpenSettings()}>
            <Settings />
          </Button>
        </WithTooltip>
      </div>
      </div>
    );
  }
  return <SidebarIconFooter onOpenAccount={onOpenAccount} onOpenSettings={onOpenSettings} />;
}

function SidebarIconFooter({
  onOpenAccount,
  onOpenSettings,
}: {
  onOpenAccount: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
}) {
  const store = useSessionStore();
  const openSession = store.selectedSessionId != null ? store.sessions.find((entry) => entry.id === store.selectedSessionId) : undefined;
  // A chat or a plain folder has no repository: nothing for the Pull requests panel to show.
  const openProject = openSession ? store.projects.find((project) => canon(project.path) === canon(openSession.projectPath)) : undefined;
  const hasRepository = !!openSession && (!!openSession.branch || (!!openProject && openProject.kind !== "folder"));
  const settingsBinding = useKeymap()["app.settings"][0];
  // A pointer click drops focus so the tooltip does not linger; the keyboard keeps it for the next Tab.
  const run = (action: () => void) => (event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.detail > 0) event.currentTarget.blur();
    action();
  };
  return (
    // The frame is the container, so the row inside it can tighten its own padding and gap at narrow widths.
    <div className="@container/sidebar-footer shrink-0" data-sidebar-footer-frame>
    <div
      className="flex flex-nowrap items-center gap-1 overflow-hidden px-2 pb-2 pt-1.5 @max-[260px]/sidebar-footer:gap-0.5 @max-[260px]/sidebar-footer:px-1.5"
      data-testid="sidebar-footer"
    >
      <WithTooltip label="Settings" shortcut="app.settings" side="top">
        <Button
          variant="ghost"
          size="icon-sm"
          className={FOOTER_ICON}
          aria-label="Settings"
          aria-keyshortcuts={settingsBinding ? ariaKeyShortcut(settingsBinding) : undefined}
          data-testid="sidebar-footer-settings"
          onClick={run(() => onOpenSettings())}
        >
          <Settings aria-hidden />
        </Button>
      </WithTooltip>
      {/* Only where there is a repository to show: a button that can do nothing is not drawn (its place is the panel's too). */}
      {hasRepository && (
        <WithTooltip label="Pull requests" shortcut="panel.repository" side="top">
          <Button variant="ghost" size="icon-sm" className={FOOTER_ICON} aria-label="Pull requests" data-testid="sidebar-footer-prs" onClick={run(() => showPanelTab("branch"))}>
            <GitPullRequest aria-hidden />
          </Button>
        </WithTooltip>
      )}
      <span aria-hidden className="min-w-0 flex-1" data-testid="sidebar-footer-spacer" />
      <AgentUpdatesButton className={FOOTER_ICON} />
      <UpdateButton compact />
      {/* The account menu (who is signed in, Log out), or Sign in, as one quiet icon at the far end. */}
      {/* Its wrapper is a flex box, so no line box makes it taller than the icon and lifts it off the row's centre. */}
      <div className="contents @max-[260px]/sidebar-footer:[&_button]:size-6 [&>div]:flex [&>div]:items-center">
        <AccountSidebarEntry onOpenAccount={onOpenAccount} compact />
      </div>
    </div>
    </div>
  );
}

/** What the list says when the sidebar's filter leaves nothing in it, and the way back to everything. */
export function FilteredEmpty({ text }: { text: string }) {
  return (
    <div className="px-3 py-6 text-center text-support text-faint" data-testid="sidebar-filter-empty">
      {text}{" "}
      <button type="button" className="rounded-sm underline underline-offset-2 outline-none hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40" onClick={() => { setSidebarFilter("all"); setPrefs({ sidebarProject: null }); }}>
        Show all sessions
      </button>
    </div>
  );
}

/**
 * A list heading: sentence case and faint, with an optional note after it (" · by status") and its actions at the end.
 */
export function ListHeading({ label, note, actions, className }: { label: string; note?: string; actions?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex h-7 min-w-0 items-center gap-1 pl-2.5 pr-1", className)} data-testid="list-heading">
      <h2 className="min-w-0 truncate text-dense font-medium text-faint">
        {label}
        {note && <span className="ml-1 font-normal"> · {note}</span>}
      </h2>
      {actions && <div className="ml-auto flex shrink-0 items-center gap-0.5">{actions}</div>}
    </div>
  );
}

/**
 * A titled part of the list that folds. Drawn as an organization or host container header when it has a `mark` (Local,
 * a cloud organization: 02.04), else as a faint sentence-case section heading. `note` follows the label ("this Mac",
 * "cloud · 2 running"); `actions` sit at the header's end, shown on hover or focus like a row's; `notes` are lines under
 * the header that stay while it is folded (an organization's loading or offline line); `title` is the header's tooltip;
 * `labelEnd` is the end of `label` that tells it from another of the same name, kept in view when the label is cut;
 * `forceOpen` keeps it open whatever its fold. Without `heading` (and a mark) there is no header: the list's own
 * heading above names it.
 */
export function ListSection({
  id,
  label,
  labelEnd,
  children,
  actions,
  notes,
  title,
  mark,
  note,
  description,
  heading = true,
  forceOpen = false,
  onMenu,
  ...rest
}: {
  id: string;
  label: string;
  labelEnd?: string | null;
  children: ReactNode;
  actions?: ReactNode;
  notes?: ReactNode;
  title?: string;
  mark?: ReactNode;
  note?: ReactNode;
  /** Persistent accessible description, also revealed on hover or keyboard focus. */
  description?: string;
  heading?: boolean;
  forceOpen?: boolean;
  /** Open the section's menu: a right-click, or the context-menu key, on its header. */
  onMenu?: () => void;
} & Record<`data-${string}`, string>) {
  const descriptionId = useId();
  const [expanded, toggle] = useFold(`list:${id}`, true);
  const open = expanded || forceOpen || !heading;
  const labelStart = labelEnd && label.endsWith(` · ${labelEnd}`) ? label.slice(0, -labelEnd.length - 3) : null;
  const labelClass = mark && "text-dense font-medium text-muted-foreground transition-colors group-hover/row:text-foreground";
  return (
    <section aria-labelledby={heading ? `list-${id}` : undefined} aria-label={heading ? undefined : label} className="mb-3.5 last:mb-0" {...rest}>
      {heading && (
        <div
          className={cn(actionRow, "relative flex h-7 min-w-0 items-center gap-1 rounded-lg pr-1 transition-colors duration-150", mark ? "mt-2.5 hover:bg-surface-hover" : "mt-3")}
          onContextMenu={onMenu && ((event) => { event.preventDefault(); onMenu(); })}
          onKeyDown={onMenu && ((event) => {
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
            event.preventDefault();
            onMenu();
          })}
        >
          <WithTooltip label={description}>
            <button
              type="button"
              id={`list-${id}`}
              data-row-trigger
              onClick={(event) => {
                if (event.detail > 0) event.currentTarget.blur();
                toggle();
              }}
              aria-expanded={open}
              aria-label={label}
              aria-describedby={description ? descriptionId : undefined}
              title={title}
              className={cn(
                "flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-lg pl-2.5 text-left outline-none",
                !mark && "text-dense font-medium text-faint hover:text-muted-foreground",
              )}
            >
              {mark}
              {labelStart === null ? <span data-list-name className={cn("min-w-0 truncate", labelClass)}>{label}</span> : (
                // Too narrow for it all: the start is cut first, down to a few letters, then the note. A long address is cut at its own start.
                <span data-list-name className={cn("grid min-w-min shrink-[999] whitespace-pre", labelClass)} style={{ gridTemplateColumns: `minmax(${Math.min(labelStart.length, 3)}ch, max-content) max-content max-content` }}>
                  <span className="truncate">{labelStart}</span>
                  <span>{" · "}</span>
                  <span className="max-w-[8ch] truncate [direction:rtl]"><bdi dir="ltr">{labelEnd}</bdi></span>
                </span>
              )}
              {note && <span className={cn("min-w-0 max-w-[48%] truncate text-support font-normal text-faint", labelStart === null && "shrink-0", yieldsToRowActions)}>{note}</span>}
            </button>
          </WithTooltip>
          {description && <span id={descriptionId} className="sr-only">{description}</span>}
          {actions && <div className="flex min-w-0 shrink-0 items-center gap-0.5">{actions}</div>}
          {/* The fold at the header's end, as on a project's row: shown on hover or focus, and always while folded. */}
          <button
            type="button"
            onClick={toggle}
            aria-hidden
            tabIndex={-1}
            className={cn("flex size-5 shrink-0 items-center justify-center rounded-sm text-faint outline-none hover:text-muted-foreground", open && "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100")}
          >
            <ChevronDown className={cn("size-3 transition-transform", !open && "-rotate-90")} />
          </button>
        </div>
      )}
      {notes}
      {open && children}
    </section>
  );
}

/** Pinned sessions, gathered at the top of the list from their projects and sections (02.04, 02.19). */
export function PinnedGroup({ sessions, selectedId, showArchived, children }: { sessions: SessionEntry[]; selectedId: string | null; showArchived: boolean; children: (session: SessionEntry) => ReactNode }) {
  const [expanded, toggle] = useFold("pinned", true);
  const { sidebarSort } = usePrefs();
  const order = useSidebarOrder();
  const { sections } = useLocalSections();
  const { showPinnedHeader } = useSidebarVisibility();
  if (!sessions.length) return null;
  const ordered = orderConversations(sessions, selectedId, showArchived, sidebarSort, order);
  return (
    <section
      aria-label="Pinned"
      className={showPinnedHeader ? "mb-2" : "mb-3"}
      data-testid="pinned-group"
    >
      {showPinnedHeader && (
        <GroupHeader icon={<Pin className="size-3.5 text-muted-foreground" />} name="Pinned" count={sessions.length} open={expanded} onToggle={toggle} />
      )}
      {(!showPinnedHeader || expanded) && (
        <ul className={cn("flex flex-col", showPinnedHeader && "[--indent:10px]")}>
          <SidebarSortList items={ordered.map((session) => ({ id: session.id, name: conversationTitle(session), pinned: true, section: sections.find((section) => section.sessions.includes(session.id))?.id ?? null }))}>{ordered.map(children)}</SidebarSortList>
        </ul>
      )}
    </section>
  );
}

/** A project, then all its conversations under it. */
const ProjectGroup = memo(function ProjectGroup({
  group,
  hasSections = false,
  filtered = false,
  selectedId,
  workspaces,
  openOverviewOnClick = false,
  onNewSession,
}: {
  group: ConversationGroup;
  hasSections?: boolean;
  /** The sidebar's filter is on: the project shows everything that passed, opened. */
  filtered?: boolean;
  selectedId: string | null;
  /** The project's checkouts, to find the folder a branch is checked out in. */
  workspaces: Workspace[];
  /** When enabled, clicking the project name opens Project Overview; by default it toggles expand/collapse. */
  openOverviewOnClick?: boolean;
  /** Start a session in a checkout (`cwd`), or in a new workspace branched from `fromBranch`. */
  onNewSession: (projectPath: string, place: { cwd: string } | { fromBranch: string }) => void;
}) {
  // Keep latest selection and workspaces in refs so stabilized branch callbacks stay referentially equal across clicks.
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  // Branches whose checkout has its commits in the default branch, as git knows it here without a fetch.
  const merged = useMemo(() => new Set(workspaces.flatMap((workspace) => (branchMerged(workspace, group.sessions) ? [workspace.branch!] : []))), [workspaces, group.sessions]);
  // Branches still on the name drawn for their worktree: nobody named them, so their row goes by its conversation's title.
  // What the reader named each branch; a branch with a label goes by it, placeholder or not.
  const labels = group.project?.branchLabels ?? {};
  // The project's own checkout is never a placeholder, whatever its branch is called.
  const mainBranch = findMainCheckout(workspaces)?.branch ?? null;
  const newSessionKeys = useShortcutKeys("app.newSession");
  const startFromKeys = useShortcutKeys("app.startFrom");
  // Told from the branch's name alone, so a row is drawn by its final name from the first paint, not once the checkouts load.
  const placeholders = useMemo(
    () => new Set(Object.values(group.branches).filter((branch) => branch && branch !== mainBranch && isPlaceholderBranch(branch) && !group.project?.branchLabels?.[branch])),
    [group.branches, mainBranch, group.project?.branchLabels],
  );
  // The branch whose Rename dialog is open. The project's own checkout keeps its branch; its label can still change.
  const [renaming, setRenaming] = useState<string | null>(null);
  const projectKey = canon(group.path);
  const overviewOpen = useSessionSelector(
    (store) => store.view === "project" && !!store.selectedProject && canon(store.selectedProject) === projectKey,
  );
  const sort = useSidebarSortable(projectKey);
  // The project folds its branches away by the chevron at its row's end, shown on hover and always while folded.
  const [expanded, toggle] = useFold(`project:${projectKey}`, true);
  const open = expanded || filtered;
  const [pipelineOpen, setPipelineOpen] = useState(false);
  const [sharedMemoryOpen, setSharedMemoryOpen] = useState(false);
  const menu = useRowMenu();
  const prefs = usePrefs();
  // Show a checkbox per conversation while picking. A single branch row
  // otherwise represents every tab, including tabs that aren't visible.
  const tabbedBranch = branchSessionsAsTabs(prefs);
  const picking = usePickingSessions();
  const asTabs = tabbedBranch && !picking;
  // Orchestration (PRO-281), behind Settings → Experimental: a lead's workers nest under its row, whatever worktree
  // they run in, instead of each taking a branch row of its own. Off, every session is listed as before.
  const orchestrating = useExperimentalSettings()?.orchestratorRuns === true;
  const runs = useRunsByLead(orchestrating);
  const nested = useMemo(
    () => (orchestrating ? nestWorkers(group.sessions, runs) : { top: group.sessions, workersOf: EMPTY_WORKERS }),
    [orchestrating, group.sessions, runs],
  );
  const families = useMemo<RunFamilies>(
    () => (orchestrating ? { workersOf: nested.workersOf, runs } : EMPTY_RUN_FAMILIES),
    [orchestrating, nested.workersOf, runs],
  );
  // One row per branch, newest work first; preserve unchanged branch entries so memoized rows survive updates to sibling branches.
  const prevBranchesRef = useRef<{ key: string; branch: string; sessions: SessionEntry[] }[]>([]);
  const branches = useMemo(() => {
    const next = projectBranchRows(group, nested.top, workspaces);
    const prevByKey = new Map(prevBranchesRef.current.map((entry) => [entry.key, entry]));
    const stabilized = next.map((entry) => {
      const old = prevByKey.get(entry.key);
      return old && old.branch === entry.branch && sameItems(old.sessions, entry.sessions) ? old : entry;
    });
    prevBranchesRef.current = stabilized;
    return stabilized;
  }, [group, nested.top, workspaces]);
  // Stabilize per-branch action callbacks independent of selectedId so memo(ConversationRow) holds when this group re-renders.
  const prevBranchActionsRef = useRef(
    new Map<
      string,
      {
        branch: string;
        sessions: SessionEntry[];
        checkoutPath: string | null;
        allRemoved: boolean;
        canRenameProject: boolean;
        hasDetached: boolean;
        projectPath: string;
        onNewSessionFn: typeof onNewSession;
        onNewSession: NewSessionAction | null;
        onRenameBranch: (() => void) | null;
      }
    >(),
  );
  const branchActions = useMemo(() => {
    const canRenameProject = Boolean(group.project && group.project.kind !== "folder");
    const nextMap = new Map<string, { onNewSession: NewSessionAction | null; onRenameBranch: (() => void) | null }>();
    const nextCache: typeof prevBranchActionsRef.current = new Map();
    for (const { key, branch, sessions } of branches) {
      const allRemoved = sessions.every((session) => session.worktreeRemoved);
      const checkoutPath = allRemoved
        ? null
        : (findCheckoutByBranch(workspaces, branch)?.path ??
          sessions.find((session) => session.worktreeName && !session.worktreeRemoved)?.cwd ??
          null);
      const hasDetached =
        canRenameProject &&
        sessions.some((session) => detachedCheckoutIn(workspaces, session, branch) !== null);
      const prev = prevBranchActionsRef.current.get(key);
      if (
        prev &&
        prev.branch === branch &&
        prev.sessions === sessions &&
        prev.checkoutPath === checkoutPath &&
        prev.allRemoved === allRemoved &&
        prev.canRenameProject === canRenameProject &&
        prev.hasDetached === hasDetached &&
        prev.projectPath === group.path &&
        prev.onNewSessionFn === onNewSession
      ) {
        nextCache.set(key, prev);
        nextMap.set(key, { onNewSession: prev.onNewSession, onRenameBranch: prev.onRenameBranch });
        continue;
      }
      // Another session on a branch runs where that branch is checked out, else in a new workspace branched from it.
      const newSessionAction: NewSessionAction | null = allRemoved
        ? null
        : checkoutPath
          ? { label: `New session on ${branch || "this branch"}`, run: () => onNewSession(group.path, { cwd: checkoutPath }) }
          : branch
            ? { label: `New workspace from ${branch}`, run: () => onNewSession(group.path, { fromBranch: branch }) }
            : null;
      // On a detached HEAD there is no branch to rename: Rename branch… offers to create one at the commit (PRO-295).
      const renameAction: (() => void) | null = !canRenameProject
        ? null
        : hasDetached
          ? () => {
              const currentSelected = sessions.find((entry) => entry.id === selectedIdRef.current);
              const ordered = currentSelected ? [currentSelected, ...sessions.filter((entry) => entry !== currentSelected)] : sessions;
              for (const session of ordered) {
                const checkout = detachedCheckoutIn(workspacesRef.current, session, branch);
                if (checkout) {
                  void showDetachedRename({ projectPath: group.path, cwd: checkout.path, head: checkout.head, title: conversationTitle(session) || null });
                  return;
                }
              }
            }
          : branch
            ? () => setRenaming(branch)
            : null;
      const entry = {
        branch,
        sessions,
        checkoutPath,
        allRemoved,
        canRenameProject,
        hasDetached,
        projectPath: group.path,
        onNewSessionFn: onNewSession,
        onNewSession: newSessionAction,
        onRenameBranch: renameAction,
      };
      nextCache.set(key, entry);
      nextMap.set(key, { onNewSession: newSessionAction, onRenameBranch: renameAction });
    }
    prevBranchActionsRef.current = nextCache;
    return nextMap;
  }, [branches, workspaces, group.path, group.project, onNewSession]);
  // Conversations whose workspace was removed stay out of the project's live list (#696)
  // and are hidden from the project sidebar.
  const live = useMemo(() => branches.filter((entry) => !entry.key.startsWith("removed:")), [branches]);
  const [showAllRows, setShowAllRows] = useState(() => expandedProjectRows.has(projectKey));
  const expandAllRows = () => {
    markProjectRowsExpanded(projectKey);
    setShowAllRows(true);
  };
  const shown = visibleProjectRows(live, filtered || showAllRows, (entry) => entry.sessions.some((s) => s.id === selectedId || (orchestrating && familyHolds(nested.workersOf, s.id, selectedId))));
  const hiddenRowCount = live.length - shown.length;
  const sortBranch = ({ key, branch, sessions }: { key: string; branch: string; sessions: SessionEntry[] }) => {
    if (key.startsWith("quick:")) return { id: `branch:${key}`, name: conversationTitle(sessions[0]), members: [sessions[0].id] };
    const tabbed = asTabs ? sessions.filter((session) => session.tabs.length > 0) : sessions;
    const represented = tabbed.length ? tabbed : sessions;
    const current = represented.find((session) => session.id === selectedId) ?? represented[0];
    const byTitle = (sessions.length === 1 || asTabs) && !current.worktreeRemoved && placeholders.has(branch);
    return { id: `branch:${key}`, name: byTitle ? conversationTitle(current) : labels[branch] ?? (branch || "No branch"), members: sessions.map((session) => session.id) };
  };
  const branchRow = (key: string, branch: string, sessions: SessionEntry[], sortId = `branch:${key}`) => {
    const actions = branchActions.get(key);
    return (
      <ConversationRow
        key={key}
        sortId={sortId}
        // The branch's row opens the session that is open on it, else its latest.
        session={sessions.find((session) => session.id === selectedId) ?? sessions[0]}
        peers={sessions}
        selected={sessions.some((session) => session.id === selectedId)}
        branch={!sessions[0].worktreeRemoved && placeholders.has(branch) ? null : branch || null}
        named={!sessions[0].worktreeRemoved && placeholders.has(branch) ? "title" : "branch"}
        merged={!sessions[0].worktreeRemoved && merged.has(branch)}
        onNewSession={actions?.onNewSession ?? null}
        label={labels[branch]}
        onRenameBranch={actions?.onRenameBranch ?? null}
        linkTo={null}
      />
    );
  };
  // As tabs, a branch's row stands for the sessions whose tabs are in its row of tabs. A session with no tab open has
  // nothing there to click, so it keeps a row of its own under the branch's, named by its title: that row opens it,
  // with its own page, closed tabs and history (#721). Once it has a tab again it is one of the branch's tabs.
  const tabsRows = (key: string, branch: string, sessions: SessionEntry[]) => {
    const tabbed = sessions.filter((session) => session.tabs.length > 0);
    const bare = sessions.filter((session) => !session.tabs.length);
    if (!bare.length || sessions.length === 1) return branchRow(key, branch, sessions);
    return (
      <SidebarSortGroup key={key} id={`branch:${key}`}>
        {tabbed.length > 0 && branchRow(key, branch, tabbed, `display:${key}`)}
        <SidebarSortList items={bare.map((s) => ({ id: s.id, name: conversationTitle(s) }))}>
        {bare.map((session) => (
          <ConversationRow
            key={session.id}
            session={session}
            selected={session.id === selectedId}
            branch={!session.worktreeRemoved && placeholders.has(branch) ? null : branch || null}
            label={labels[branch]}
            linkTo={null}
          />
        ))}
        </SidebarSortList>
      </SidebarSortGroup>
    );
  };
  const row = ({ key, branch, sessions }: { key: string; branch: string; sessions: SessionEntry[] }) => {
    if (key.startsWith("quick:")) {
      return <ConversationRow key={key} sortId={`branch:${key}`} session={sessions[0]} selected={sessions[0].id === selectedId} branch={branch || null} label={labels[branch]} linkTo={null} />;
    }
    if (sessions.length === 1 || asTabs) return tabsRows(key, branch, sessions);
    const actions = branchActions.get(key);
    const branchSelectedId = selectedId && sessions.some((session) => session.id === selectedId || familyHolds(nested.workersOf, session.id, selectedId)) ? selectedId : null;
    return (
      <BranchRow
        key={key}
        sortId={`branch:${key}`}
        path={group.path}
        branch={branch}
        foldKey={key.startsWith("branch:") ? branch : key}
        label={labels[branch]}
        sessions={sessions}
        selectedId={branchSelectedId}
        opened={filtered || (tabbedBranch && picking)}
        merged={!sessions[0].worktreeRemoved && merged.has(branch)}
        onNewSession={actions?.onNewSession ?? null}
        onRename={actions?.onRenameBranch ?? null}
      />
    );
  };
  return (
    <div ref={sort.ref} style={sort.style} role="group" aria-label={group.name} className="mb-2.5 last:mb-0">
      <DropdownMenu {...menu.root}>
        <div
          {...menu.surface}
          data-row-selected={openOverviewOnClick && overviewOpen ? "true" : undefined}
          className={cn(actionRow, "relative flex h-8 items-center gap-2 rounded-lg pl-2.5 pr-1 transition-colors duration-150 hover:bg-surface-hover", openOverviewOnClick && overviewOpen && "bg-selected ring-1 ring-inset ring-hairline")}
          title={group.path}
        >
          {sort.handle}
          {/* The picture always tells projects apart (PRO-373): never swapped for the chevron. A click on it still folds
              the project, as before; the keyboard folds with the chevron at the row's end. */}
          <span aria-hidden onClick={toggle} className="flex h-full shrink-0 items-center">
            {group.project ? <ProjectGlyph project={group.project} size={16} /> : <Folder className="size-4 text-faint" />}
          </span>
          <button
            type="button"
            data-row-trigger
            onClick={(event) => {
              if (event.detail > 0) event.currentTarget.blur();
              if (openOverviewOnClick && group.project) openProjectOverview(group.path);
              else toggle();
            }}
            aria-current={openOverviewOnClick && overviewOpen ? "page" : undefined}
            aria-expanded={openOverviewOnClick && group.project ? undefined : open}
            aria-label={openOverviewOnClick && group.project ? `${group.name} overview` : group.name}
            className="flex h-full min-w-0 flex-1 items-center rounded-sm text-left outline-none"
          >
            <span className={cn("min-w-0 flex-1 truncate text-body font-normal transition-colors", openOverviewOnClick && overviewOpen ? "text-foreground" : "text-muted-foreground group-hover/row:text-foreground")}>{group.name}</span>
          </button>
          <RowActions trailingInset={open ? "none" : "chevron"} open={menu.open}>
            <DropdownMenuTrigger asChild {...menu.trigger}>
              <Button variant="ghost" size="icon-xs" aria-label={`Project menu for ${group.name}`}>
                <EllipsisVertical />
              </Button>
            </DropdownMenuTrigger>
            <WithTooltip label={`New session in ${group.name}`}>
              <Button variant="ghost" size="icon-xs" aria-label={`New session in ${group.name}`} onClick={() => startSessionIn(group.path, null)}>
                <Plus />
              </Button>
            </WithTooltip>
          </RowActions>
          {/* Fold control: hidden visually when expanded so hover shows only (⋮ + +); stays focus-visible for keyboard and visible while collapsed. */}
          <button
            type="button"
            onClick={toggle}
            aria-expanded={open}
            aria-label={open ? `Collapse ${group.name}` : `Expand ${group.name}`}
            className={cn(
              open
                ? "sr-only focus-visible:not-sr-only focus-visible:flex focus-visible:size-5 focus-visible:shrink-0 focus-visible:items-center focus-visible:justify-center focus-visible:rounded-sm focus-visible:text-faint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                : "flex size-5 shrink-0 items-center justify-center rounded-sm text-faint outline-none transition-opacity duration-150 hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
            )}
          >
            <ChevronDown className={cn("size-3 transition-transform duration-200", !open && "-rotate-90")} data-testid="project-fold" />
          </button>
        </div>
        {/* The designed project menu (02.14): start something, its settings, then how it shows in the sidebar. */}
        <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-[288px]">
          <DropdownMenuItem onSelect={() => startSessionIn(group.path, null)}>
            <SquarePen /> <span className="min-w-0 flex-1 truncate">New session</span><MenuKbd keys={newSessionKeys} />
          </DropdownMenuItem>
          {group.project && group.project.kind !== "folder" && (
            <DropdownMenuItem onSelect={() => startFromIn(group.path)}>
              <GitPullRequestArrow /> <span className="min-w-0 flex-1 truncate">Start from a branch, issue or PR…</span><MenuKbd keys={startFromKeys} />
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          {group.project && (
            <>
              <DropdownMenuItem onSelect={() => openProjectOverview(group.path)}>
                <PanelsTopLeft /> Project page
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openProjectSetup(group.path)}>
                <CheckCircle2 /> Set up repository
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => requestProjectSettings(group.path, "general")}>
                <Settings /> Project settings
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setSharedMemoryOpen(true)}>
                <BookOpen /> Shared memory
              </DropdownMenuItem>
              {group.project.kind !== "folder" && (
                <DropdownMenuItem onSelect={() => requestProjectSettings(group.path, "scripts")}>
                  <SquareTerminal /> Scripts and actions
                </DropdownMenuItem>
              )}
              {/* Not in Settings: a project's name, colour and logo, and its issue pipeline, are set from here. */}
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <Palette /> Name and appearance
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <ProjectAppearance project={group.project} />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              {group.project.kind !== "folder" && (
                <DropdownMenuItem onSelect={() => setPipelineOpen(true)}>
                  <GitPullRequest /> Autopilot…
                </DropdownMenuItem>
              )}
            </>
          )}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <ExternalLink /> Open in
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-52">
              <DropdownMenuItem onSelect={() => void Promise.resolve().then(() => revealItemInDir(group.path)).catch(reportError(`Couldn't reveal “${group.name}” in ${fileManager}`))}>
                <FolderOpen /> {fileManager}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void copyText(group.path).catch(reportError(`Couldn't copy the path of “${group.name}”`))}>
                <Copy /> Copy path
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem
            data-testid="project-menu-transfer"
            onSelect={() =>
              openTransferDialog({
                kind: "local",
                path: group.path,
                projectName: group.name,
              })
            }
          >
            <ArrowLeftRight /> Transfer to another machine…
          </DropdownMenuItem>
          {group.project && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => void updateProject(group.path, { pinned: !group.project?.pinned }).catch(reportError(`Couldn't ${group.project?.pinned ? "unpin" : "pin"} “${group.name}”`))}>
                <Pin /> {group.project.pinned ? "Unpin project" : "Pin project"}
              </DropdownMenuItem>
              <DropdownMenuItem className="items-start" onSelect={() => void updateProject(group.path, { hidden: !group.project?.hidden }).catch(reportError(`Couldn't ${group.project?.hidden ? "show" : "hide"} “${group.name}”`))}>
                {group.project.hidden ? <Eye className="mt-0.5" /> : <EyeOff className="mt-0.5" />}
                <MenuItemText label={group.project.hidden ? "Show project" : "Hide project"} hint={group.project.hidden ? "Back in the sidebar" : "Hidden from the sidebar; sessions keep running"} />
              </DropdownMenuItem>
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem destructive className="items-start" onSelect={() => void confirmRemoveProject(group)}>
            <Trash2 className="mt-0.5" /> <MenuItemText label="Remove project…" hint="The folder on disk is left as it is." />
          </DropdownMenuItem>
        </DropdownMenuContent>
        {/* Mounted only while open: a row per project would otherwise each hold a dialog. */}
        {pipelineOpen && group.project && (
          <Suspense fallback={null}>
            <IssuePipelineSettingsDialog project={group.project} open onOpenChange={setPipelineOpen} />
          </Suspense>
        )}
        {sharedMemoryOpen && (
          <Suspense fallback={null}>
            <ProjectSharedMemoryDialog
              open={sharedMemoryOpen}
              onOpenChange={setSharedMemoryOpen}
              projectPath={group.path}
              projectName={group.name}
            />
          </Suspense>
        )}
      </DropdownMenu>
      {/* The branches slide open and closed: a grid row that grows from nothing to its content's height, which a height alone cannot animate. */}
      <FoldBody open={open} lazy testId="project-branches">
      {() => (
      /* Rows are inset and rounded; their content is indented by `--indent` under the project's name. */
      <RunFamiliesContext.Provider value={families}>
      <ul className="flex flex-col [--indent:10px] [--indent-2:24px]">
        <SidebarSortList items={shown.map(sortBranch)}>
          {shown.map(row)}
        </SidebarSortList>
        {hiddenRowCount > 0 && (
          <li>
            <button
              type="button"
              data-testid="project-show-more"
              onClick={expandAllRows}
              className="flex h-8 w-full min-w-0 items-center rounded-lg pl-[calc(1rem+var(--indent,0px))] pr-2 text-left text-body text-faint outline-none transition-colors hover:bg-surface-hover hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
            >
              Show {hiddenRowCount} more
            </button>
          </li>
        )}
        {live.length === 0 && (
          <li className="flex h-8 items-center pr-2 pl-[calc(0.5rem+var(--indent,0px))] text-body text-faint">{hasSections ? "No sessions in the main list" : "No sessions yet"}</li>
        )}
      </ul>
      </RunFamiliesContext.Provider>
      )}
      </FoldBody>
      {renaming !== null && (
        <RenameBranchDialog
          key={renaming}
          projectPath={group.path}
          branch={renaming}
          label={labels[renaming]}
          canRenameBranch={renaming !== mainBranch}
          onClose={() => setRenaming(null)}
        />
      )}
    </div>
  );
});

/**
 * The conversations of workspaces that were removed (#696): kept, and read and resumed from here (a message resumes
 * one in its project's folder), but out of the live list. Folded until opened, and open while it holds the open
 * conversation or a filter is on. `children` are list items.
 */
export function RemovedWorkspaces({ id, count, opened, children }: { id: string; count: number; opened: boolean; children: ReactNode | (() => ReactNode) }) {
  const [open, toggle] = useFold(`removed-workspaces:${id}`, false);
  const expanded = open || opened;
  const lazy = typeof children === "function";
  return (
    <li data-testid="removed-workspaces">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={expanded}
        title="Their workspaces were removed. The conversations are kept, and a message resumes one in its project's folder."
        className="flex h-8 w-full min-w-0 items-center gap-1.5 rounded-lg pr-2 pl-[calc(0.5rem+var(--indent,0px))] text-body text-faint outline-none hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <span className="min-w-0 truncate">Removed workspaces ({count})</span>
        <ChevronDown className={cn("size-3.5 shrink-0 transition-transform", !expanded && "-rotate-90")} />
      </button>
      <FoldBody open={expanded} lazy={lazy}>{() => <ul className="flex flex-col">{typeof children === "function" ? children() : children}</ul>}</FoldBody>
    </li>
  );
}

/**
 * A project's archived conversations, or the chats', while Show archived is on (#718): kept whole, out of the live
 * list. Open until the reader folds it, and open whatever its fold while it holds the open conversation. A row's
 * Unarchive, or a message to it, puts it back. `children` are list items.
 */
export function ArchivedSessions({ id, count, opened, children }: { id: string; count: number; opened: boolean; children: ReactNode | (() => ReactNode) }) {
  const [open, toggle] = useFold(`archived-sessions:${id}`, true);
  const expanded = open || opened;
  return (
    <li data-testid="archived-sessions">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={expanded}
        title="Archived: out of the list and kept whole. Unarchive puts one back, and so does a message to it."
        className="flex h-8 w-full min-w-0 items-center gap-1.5 rounded-lg pr-2 pl-[calc(0.5rem+var(--indent,0px))] text-body text-faint outline-none hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <Archive className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">Archived ({count})</span>
        <ChevronDown className={cn("size-3.5 shrink-0 transition-transform", !expanded && "-rotate-90")} />
      </button>
      <FoldBody open={expanded} lazy>{() => <ul className="flex flex-col">{typeof children === "function" ? children() : children}</ul>}</FoldBody>
    </li>
  );
}

/** A row's Unarchive, one click away on an archived conversation. */
export function UnarchiveButton({ session, title }: { session: SessionEntry; title: string }) {
  return (
    <WithTooltip label="Unarchive">
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={`Unarchive ${title}`}
        className="rounded-md focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
        onClick={() => void archiveSession(session.id, false).catch(reportError(`Couldn't unarchive “${title}”`))}
      >
        <ArchiveRestore />
      </Button>
    </WithTooltip>
  );
}

/** A row's Delete, one click away on an archived conversation inside the Archived sub-view. */
function DeleteArchivedButton({ session, title }: { session: SessionEntry; title: string }) {
  return (
    <WithTooltip label="Delete">
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={`Delete ${title}`}
        className="rounded-md hover:text-destructive focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
        onClick={() => void confirmDeleteSession(session)}
      >
        <Trash2 />
      </Button>
    </WithTooltip>
  );
}

/** A branch more than one conversation works on: the branch, how many, and the conversations under it. */
const BranchRow = memo(function BranchRow({
  sortId,
  path,
  branch,
  label: named,
  sessions,
  selectedId,
  opened,
  merged,
  onNewSession,
  onRename,
  foldKey,
}: {
  sortId: string;
  path: string;
  branch: string;
  /** What its fold is remembered by: the branch, or the one checkout or removed workspace the row stands for. */
  foldKey: string;
  /** What the reader named the branch, shown instead of it. */
  label?: string;
  onRename: (() => void) | null;
  sessions: SessionEntry[];
  selectedId: string | null;
  /** Open whatever its fold: the sidebar's filter is on. */
  opened: boolean;
  /** Its commits are in the default branch. */
  merged: boolean;
  onNewSession: NewSessionAction | null;
}) {
  const sort = useSidebarSortable(sortId);
  const { workersOf } = useContext(RunFamiliesContext);
  const holdsSelected = sessions.some((session) => session.id === selectedId || familyHolds(workersOf, session.id, selectedId));
  const removed = sessions.every((session) => session.worktreeRemoved);
  const cleanup = useMergedStatus(LOCAL_HOST, removed ? null : sessions[0]?.cwd);
  const [open, toggle] = useFold(`branch:${canon(path)}:${foldKey}`, false);
  const expanded = open || holdsSelected || opened;
  const label = `${named ?? (branch || "No branch")}${removed ? " (workspace removed)" : ""}`;
  return (
    <li ref={sort.ref} style={sort.style}>
      <ContextMenu>
      <ContextMenuTrigger asChild>
      <div className={cn(actionRow, "relative flex h-8 items-center rounded-lg pr-2.5 text-foreground/90 transition-colors duration-150 hover:bg-surface-hover")}>
        {sort.handle}
        <button
          type="button"
          data-row-trigger
          onClick={toggle}
          aria-expanded={expanded}
          title={named ? `${named} · ${branch}` : label}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-sm pl-[calc(1rem+var(--indent,0px))] pr-1 text-left outline-none"
        >
          <BranchGlyph merged={merged} cleanup={cleanup} />
          <span className="min-w-0 flex-1 truncate text-body">{named ?? (branch || "No branch")}</span>
          {removed && <span className="shrink-0 text-support text-faint">removed</span>}
          <span className={cn("shrink-0 font-mono text-code tabular-nums text-faint", yieldsToRowActions)}>{sessions.length}</span>
          <ChevronDown className={cn("size-3.5 shrink-0 text-faint transition-transform", !expanded && "-rotate-90")} />
        </button>
        {onNewSession && (
          <RowActions>
            <NewSessionButton action={onNewSession} />
          </RowActions>
        )}
      </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-56">
        {onRename && (
          <ContextMenuItem onSelect={onRename}>
            <Pencil /> Rename branch…
          </ContextMenuItem>
        )}
        {branch && (
          <ContextMenuItem onSelect={() => void copyText(branch).catch(reportError(`Couldn't copy the branch name “${branch}”`))}>
            <GitBranch /> Copy branch name
          </ContextMenuItem>
        )}
      </ContextMenuContent>
      </ContextMenu>
      {expanded && (
        <ul className="flex flex-col [--indent:var(--indent-2)]">
          <SidebarSortList items={sessions.map((s) => ({ id: s.id, name: conversationTitle(s) }))}>
          {sessions.map((session) => (
            <ConversationRow key={session.id} session={session} selected={selectedId === session.id} branch={null} linkTo={null} />
          ))}
          </SidebarSortList>
        </ul>
      )}
    </li>
  );
});

/**
 * A branch row's icon; a merged branch has a tick drawn into its empty corner, in the icon's own stroke. A merged
 * workspace clean-up has not deleted (`cleanup`) has the tick in a quiet neutral, and its tooltip says why: the row's
 * marker, where the full story and its buttons are in the session's Branch tab.
 */
function BranchGlyph({ merged, cleanup }: { merged: boolean; cleanup?: HostedStatus }) {
  const waiting = cleanup && cleanup.phase !== "removed";
  if (!merged && !waiting) return <GitBranch className="size-4 shrink-0 text-muted-foreground" />;
  const note = waiting ? mergedNote(cleanup) : "";
  const title = waiting ? `${note.charAt(0).toUpperCase()}${note.slice(1)}` : "Merged: its commits are in the default branch";
  return (
    <span className="flex shrink-0" title={title} data-testid={waiting ? "branch-cleanup-marker" : undefined}>
      <GitBranch className="size-4 text-muted-foreground">
        <path d="M9.25 3.75l1.75 1.75 3.5-3.75" className={waiting && cleanup.phase === "kept" ? "text-faint" : "text-info"} />
      </GitBranch>
      <span className="sr-only">{waiting ? title : "merged"}</span>
    </span>
  );
}

/**
 * Under the projects: the ones hidden from the sidebar (02.14 Hide project), folded into one line. Opened, each
 * has Show, which puts it back.
 */
function HiddenProjects({ projects }: { projects: Project[] }) {
  const [open, toggle] = useFold("hidden-projects", false);
  if (!projects.length) return null;
  return (
    <div data-testid="hidden-projects" className="mt-1">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-body text-faint outline-none transition-colors hover:bg-surface-hover hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
      >
        <EyeOff className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{projects.length === 1 ? "1 hidden project" : `${projects.length} hidden projects`}</span>
        <ChevronDown className={cn("size-3 shrink-0 transition-transform", !open && "-rotate-90")} />
      </button>
      {open && (
        <ul className="flex flex-col gap-0.5">
          {projects.map((project) => (
            <li key={project.path} className={cn(actionRow, "relative flex h-8 items-center gap-2 rounded-lg pl-[calc(0.5rem+10px)] pr-2 text-muted-foreground transition-colors hover:bg-surface-hover")} title={project.path}>
              <ProjectGlyph project={project} />
              <span className="min-w-0 flex-1 truncate text-body">{project.name}</span>
              <Button variant="ghost" size="xs" aria-label={`Show ${project.name} in the sidebar`} onClick={() => void updateProject(project.path, { hidden: false }).catch(reportError(`Couldn't show “${project.name}”`))}>
                <Eye /> Show
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Under the projects: how many merged workspaces clean-up kept, as one line that opens the clean-up list. Only
 * while there are some; nothing pops up for them.
 */
function CleanupLine() {
  const { statuses } = useMergedCleanup();
  const kept = Object.values(statuses).filter((status) => status.phase === "kept").length;
  if (!kept) return null;
  return (
    <button
      type="button"
      onClick={openWorktreeCleanup}
      data-testid="sidebar-cleanup-line"
      className="mt-1 flex h-8 w-full items-center gap-2.5 rounded-control px-2.5 text-left text-body text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-faint" />
      <span className="min-w-0 flex-1 truncate">Clean up {kept} merged {kept === 1 ? "workspace" : "workspaces"}</span>
    </button>
  );
}

const START_ICON: Record<StartAction["id"], typeof FolderOpen> = { local: FolderOpen, github: Github, quick: FolderPlus };

/** The Projects header's new-project action: open a folder, clone from GitHub, start a new empty project, or connect an SSH host. */
function AddProjectMenu({ run, onConnectSsh }: { run: (action: StartAction) => void; onConnectSsh: () => void }) {
  return (
    <DropdownMenu>
      <WithTooltip label="Add a project">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Add a project"
            className="rounded-md text-faint hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <FolderPlus className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
      </WithTooltip>
      <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT}>
        {START_ACTIONS.map((action) => {
          const Icon = START_ICON[action.id];
          return (
            <DropdownMenuItem key={action.id} onSelect={() => run(action)}>
              <Icon /> {action.label}
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onConnectSsh} data-testid="sidebar-connect-ssh-host">
          <SquareTerminal /> Connect SSH host…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** What a branch row's + does, and what it is called. */
interface NewSessionAction {
  label: string;
  run: () => void;
}

function NewSessionButton({ action }: { action: NewSessionAction }) {
  return (
    <WithTooltip label={action.label}>
      <Button variant="ghost" size="icon-xs" aria-label={action.label} onClick={action.run}>
        <Plus />
      </Button>
    </WithTooltip>
  );
}

type ConversationLinkActions = { projects: Project[]; onMove: (project: Project, worktree: boolean) => void; onAddProject: (worktree: boolean) => void };

type ConversationMenuProps = {
  session: SessionEntry;
  branch: string | null;
  rename: (() => void) | null;
  renameBranch?: (() => void) | null;
  /** Start another session on the row's branch. */
  onNewSession?: NewSessionAction | null;
  /** The sessions the row stands for, which Select picks for the bulk bar. */
  ids?: string[];
  linkTo?: ConversationLinkActions | null;
  /** A bot's home chat (PRO-521): its standing chat is renamed like any session, but not archived or deleted from its row. */
  standing?: boolean;
};

/**
 * The menu of a conversation, for its ⋮, a right click and the keyboard: what it is called and where it stands in the
 * list; what can be done with it; and last, what takes it away. Never more than one menu inside another. Pinning the
 * project is in the project's own menu.
 */
export function ConversationMenuItems({ session, branch, rename, renameBranch, onNewSession = null, ids = [session.id], linkTo, standing = false, contextMenu = false }: ConversationMenuProps & { contextMenu?: boolean }) {
  const Item = contextMenu ? ContextMenuItem : DropdownMenuItem;
  const Separator = contextMenu ? ContextMenuSeparator : DropdownMenuSeparator;
  const Sub = contextMenu ? ContextMenuSub : DropdownMenuSub;
  const SubTrigger = contextMenu ? ContextMenuSubTrigger : DropdownMenuSubTrigger;
  const SubContent = contextMenu ? ContextMenuSubContent : DropdownMenuSubContent;
  const IssueItems = contextMenu ? IssueLinkContextItems : IssueLinkMenuItems;
  const title = conversationTitle(session) || "this conversation";
  const copy = (text: string, what: string) => void copyText(text).catch(reportError(`Couldn't copy ${what}`));
  const store = useSessionStore();
  const unread = store.sessions.filter((entry) => ids.includes(entry.id)).some(isUnread);
  const archiveKeys = useShortcutKeys("session.archive");
  const signedIn = useAccount().status.state === "signed-in";
  const [error, setError] = useState<string | null>(null);
  const project = useMemo(() => {
    const targetPath = canon(session.link?.path ?? session.projectPath);
    return store.projects.find((entry) => canon(entry.path) === targetPath) ?? null;
  }, [store.projects, session.link?.path, session.projectPath]);
  const activeTabId = session.activeTab ?? session.tabs[0]?.id ?? null;
  const runningTabs = session.tabs.filter((tab) => tab.status === "in_progress" || tab.status === "waiting");
  const isRunning = runningTabs.length > 0;
  const split = (direction: "horizontal" | "vertical") => {
    selectSession(session.id);
    openWorkspaceSplitPane(session.cwd, { direction, newKind: "chat", initialTitle: title, newTitle: "Chat" });
  };

  // A bot's chats are listed under the bot, and a worker goes with its lead: neither has a place of its own to leave.
  const canSetAside = !standing && !session.archived && !session.bot && !isHiddenWorkerSession(session);
  const standsFor = ids.join(" ");
  const stands = useMemo(() => store.sessions.filter((entry) => standsFor.split(" ").includes(entry.id)), [store.sessions, standsFor]);
  const rowFacts = useSessionRowFacts(stands);
  const pipelines = useSessionPipelines();
  const wantsYou = stands.some((entry) => wantsPerson(entry, rowFacts[entry.id] ?? entry.rowStatus, pipelines.get(entry.id)));
  const putAside = (until: Date | null) => void setAsideWithUndo(ids, until).catch(reportError(`Couldn't set “${title}” aside`));

  const stopRunning = async () => {
    for (const tab of runningTabs) {
      try {
        const interrupted = await agent.interrupt(session.id, tab.id);
        if (!interrupted) await agent.stop(session.id, tab.id);
      } catch {
        await agent.stop(session.id, tab.id);
      }
    }
  };

  return (
    <>
      {rename && (
        <Item data-row-key="n" aria-keyshortcuts="N" onSelect={rename}>
          <Pencil /> Rename
        </Item>
      )}
      <Item
        data-row-key="p"
        aria-keyshortcuts="P"
        onSelect={() => void pinSession(session.id, !session.pinned).catch(reportError(`Couldn't ${session.pinned ? "unpin" : "pin"} “${title}”`))}
      >
        <Pin /> {session.pinned ? "Unpin" : "Pin"}
      </Item>
      {session.tabs.length > 0 && (
        <Item
          data-row-key="r"
          aria-keyshortcuts="R"
          onSelect={(event) => {
            event.preventDefault();
            setError(null);
            void setSessionUnread(ids, !unread).catch((cause) => setError(errorMessage(cause)));
          }}
        >
          <CommentDot /> {unread ? "Mark as read" : "Mark as unread"}
        </Item>
      )}
      {canSetAside && (session.setAside ? (
        <Item className="items-start" onSelect={() => void bringBack(ids).catch(reportError(`Couldn't bring back “${title}”`))}>
          <Moon className="mt-0.5" /> <MenuItemText label="Bring back" hint={session.setAside.until ? `Set aside until ${asideTime(new Date(session.setAside.until))}` : "Set aside until it needs you"} />
        </Item>
      ) : wantsYou ? (
        // It would come back at once: said in words, not a choice that seems to do nothing.
        <Item disabled className="items-start">
          <Moon className="mt-0.5" /> <MenuItemText label="Set aside" hint="Not while it needs you" />
        </Item>
      ) : (
        <Sub>
          <SubTrigger><Moon /> Set aside</SubTrigger>
          <SubContent className="w-56">
            <Item onSelect={() => putAside(tomorrowMorning(Date.now()))}>
              <span className="min-w-0 flex-1 truncate">Until tomorrow</span>
              <span className="shrink-0 pl-2 text-support text-muted-foreground">{asideTime(tomorrowMorning(Date.now()))}</span>
            </Item>
            <Item onSelect={() => putAside(null)}>Until it needs me</Item>
          </SubContent>
        </Sub>
      ))}
      {error && <span role="alert" className="block px-2 text-body text-destructive">{error}</span>}

      <Separator />

      {onNewSession && (
        <Item onSelect={onNewSession.run}>
          <Plus /> {onNewSession.label}
        </Item>
      )}
      {activeTabId && (
        <Item onSelect={() => void forkSession(session.id, activeTabId).catch(reportError(`Couldn't fork “${title}”`))}>
          <GitFork /> Fork into a new session
        </Item>
      )}
      <Item onSelect={() => openSessionShare(session.id)}>
        <Share2 /> Share…
      </Item>
      <MoveToLocalSectionItems sessionIds={ids} home={project?.name} contextMenu={contextMenu} />
      <Sub>
        <SubTrigger>
          <ExternalLink /> Open
        </SubTrigger>
        <SubContent className="w-56">
          <Item onSelect={() => split("horizontal")}>
            <Columns2 /> In a split on the right
          </Item>
          <Item onSelect={() => split("vertical")}>
            <Rows2 /> In a split below
          </Item>
          {session.tabs.length > 0 && (
            <Item onSelect={() => void showFloatingWindow(session.id, session.activeTab).catch(reportError(`Couldn't open “${title}” in a floating window`))}>
              <PictureInPicture2 /> In a floating window
            </Item>
          )}
          <Separator />
          <Item onSelect={() => void Promise.resolve().then(() => revealItemInDir(session.cwd)).catch(reportError(`Couldn't reveal “${title}” in ${fileManager}`))}>
            <FolderOpen /> Its folder in {fileManager}
          </Item>
        </SubContent>
      </Sub>
      <Sub>
        <SubTrigger>
          <Copy /> Copy
        </SubTrigger>
        <SubContent className="w-48">
          {/* Shared from an account: signed out there is no link to copy. */}
          {signedIn && <Item onSelect={() => void copyShareLink(session.id).catch(reportError(`Couldn't copy a link to “${title}”`))}>Link</Item>}
          <Item onSelect={() => copy(title, `the name of “${title}”`)}>Name</Item>
          {branch && <Item onSelect={() => copy(branch, `the branch name “${branch}”`)}>Branch name</Item>}
          <Item onSelect={() => copy(session.cwd, `the path of “${title}”`)}>Folder path</Item>
          {project && <Item onSelect={() => copy(project.name, `the project name “${project.name}”`)}>Project name</Item>}
          <Item onSelect={() => copy(session.id, `the ID of “${title}”`)}>Session ID</Item>
        </SubContent>
      </Sub>
      {/* Two menus rather than a third level: the first choice is where the work goes on, the second which project. */}
      {linkTo && linkTo.projects.some((candidate) => candidate.kind !== "folder") && (
        <Sub>
          <SubTrigger><GitBranch /> Link to a new branch of</SubTrigger>
          <SubContent className="w-60">
            {linkTo.projects.filter((candidate) => candidate.kind !== "folder").map((candidate) => (
              <Item key={candidate.path} onSelect={() => linkTo.onMove(candidate, true)}>
                <ProjectGlyph project={candidate} /> <span className="truncate">{candidate.name}</span>
              </Item>
            ))}
            <Separator />
            <Item onSelect={() => linkTo.onAddProject(true)}>
              <FolderPlus /> Choose a repository…
            </Item>
          </SubContent>
        </Sub>
      )}
      {linkTo && (
        <Sub>
          <SubTrigger><FolderInput /> Link to the folder of</SubTrigger>
          <SubContent className="w-60">
            {linkTo.projects.map((candidate) => (
              <Item key={candidate.path} onSelect={() => linkTo.onMove(candidate, false)}>
                <ProjectGlyph project={candidate} /> <span className="truncate">{candidate.name}</span>
              </Item>
            ))}
            {linkTo.projects.length > 0 && <Separator />}
            <Item onSelect={() => linkTo.onAddProject(false)}>
              <FolderPlus /> Choose a folder…
            </Item>
          </SubContent>
        </Sub>
      )}
      {!isQuickChat(session) && (
        <Sub>
          <SubTrigger>
            <CircleDot /> Issue and pull request
          </SubTrigger>
          <SubContent className="w-60">
            <IssueItems session={session} />
          </SubContent>
        </Sub>
      )}
      {renameBranch && (
        <Item onSelect={renameBranch}>
          <GitBranch /> Rename branch…
        </Item>
      )}

      {(!standing || isRunning || session.worktreeRemoved || !!session.worktreeName) && <Separator />}
      {session.worktreeRemoved && (
        <Item onSelect={() => openWorkspaceRestore(session.id)}>
          <FolderInput /> Restore workspace…
        </Item>
      )}
      {session.worktreeName && !session.worktreeRemoved && (
        <Item className="items-start" onSelect={() => openSettle(session)}>
          <Folder className="mt-0.5" /> <MenuItemText label="Remove workspace…" hint="The conversations are kept" />
        </Item>
      )}
      {isRunning && (
        <Item onSelect={() => void stopRunning().catch(reportError(`Couldn't stop “${title}”`))}>
          <CircleStop /> Stop
        </Item>
      )}
      {!standing && (
        <Item
          data-row-key="a"
          aria-keyshortcuts="A"
          onSelect={() => void (session.archived ? archiveSession(session.id, false) : archiveWithUndo(session.id)).catch(reportError(`Couldn't ${session.archived ? "unarchive" : "archive"} “${title}”`))}
        >
          <Archive />
          <span className="min-w-0 flex-1 truncate">{session.archived ? "Unarchive" : "Archive"}</span>
          {archiveKeys.length > 0 && <MenuShortcut keys={archiveKeys} />}
        </Item>
      )}
      {!standing && (
        <Item destructive onSelect={() => void confirmDeleteSession(session)}>
          <Trash2 /> Delete…
        </Item>
      )}
    </>
  );
}

/** Activate a row action only in this menu, never while typing in a submenu. */
export function rowMenuKeys(event: KeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !/^[a-z]$/i.test(event.key)) return;
  const target = event.target as HTMLElement;
  if (target.closest("input,textarea,[contenteditable=true]") || target.closest('[role="menu"]') !== event.currentTarget) return;
  const item = event.currentTarget.querySelector<HTMLElement>(`[data-row-key="${event.key.toLowerCase()}"]`);
  if (!item || item.hasAttribute("data-disabled")) return;
  event.preventDefault();
  event.stopPropagation();
  item.click();
}

export function RowContextMenu(props: ConversationMenuProps) {
  return <ContextMenuContent className="w-64" onKeyDown={rowMenuKeys} onCloseAutoFocus={keepFocusForNameField}><ConversationMenuItems {...props} contextMenu /></ContextMenuContent>;
}

/**
 * A session's row (02.04): its status mark, its title in the UI font, then its PR, line counts or age. A row
 * standing for a branch is still named by its session's title; the branch is in its tooltip and menu.
 */
export const ConversationRow = memo(function ConversationRow({
  session,
  sortId = session.id,
  peers: peersProp,
  selected,
  branch,
  named = "title",
  locationLabel,
  inPinned = false,
  merged = false,
  onNewSession = null,
  label,
  onRenameBranch = null,
  linkTo,
  inArchive = false,
  worker = false,
  underBot = false,
  runFailed = false,
}: {
  session: SessionEntry;
  sortId?: string;
  /** A branch row's sessions (as tabs, the row stands for all of them): the row shows the most pressing state among them. */
  peers?: SessionEntry[];
  selected: boolean;
  /** Whether to include branch context in the row’s accessible name. */
  named?: "title" | "branch";
  /** Where a row in a section or the Pinned group lives (its project and branch), for its tooltip. */
  locationLabel?: string;
  /** Drawn in the Pinned group, which says it is pinned. */
  inPinned?: boolean;
  /** The branch's commits are in the default branch: said in a branch row's accessible name. */
  merged?: boolean;
  /** Start another session on the row's branch, where it is checked out (or a workspace from it). */
  onNewSession?: NewSessionAction | null;
  /** The branch label used in the row’s tooltip and accessible name. */
  label?: string;
  /** Open the separate Rename branch action; title renaming always targets the session. */
  onRenameBranch?: (() => void) | null;
  /** The branch it works on, named at the row's end; without one the row shows when it was last active. */
  branch: string | null;
  /** For a chat linked to nothing: the projects it may be linked to. */
  linkTo: ConversationLinkActions | null;
  /** Drawn under an Archived fold, which says it already. */
  inArchive?: boolean;
  /** Drawn under its lead (PRO-281): named by its piece, marked by its piece's state, with its model's tier. */
  worker?: boolean;
  /** Drawn in its bot's group: it says where the chat came from, not whose it is. */
  underBot?: boolean;
  /** A duty's run that failed: its mark says so. */
  runFailed?: boolean;
}) {
  const singlePeer = useMemo(() => [session], [session]);
  const peers = peersProp ?? singlePeer;
  const sort = useSidebarSortable(sortId);
  const visibility = useSidebarVisibility();
  const prefs = usePrefs();
  const quickJump = useContext(QuickJumpContext);
  const inSetAside = useContext(InSetAside);
  // A lead (PRO-281): its workers nest under it and fold with it; folded, their marks come up to its row. A lead
  // its coordinator started is one of its coordinator's rows and a lead too, with its own workers (PRO-364).
  const { workersOf } = useContext(RunFamiliesContext);
  const family = useLeadFamily(session, inArchive ? NO_PEERS : peers);
  const summary = useLeadSummary(family);
  // Only a run's lead has the run's glyph and summary; a session that only started the ones under it has a quieter mark (PRO-337).
  const runLead = leadsRun(family);
  const [leadOpen, toggleLead] = useFold(`lead:${session.id}`, true);
  // Narrow selector returns null immediately for non-lead rows so clicking another session never invalidates memoization.
  const selectedInFamily = useSessionSelector((store) => {
    if (!family) return null;
    return peers.some((peer) => familyHolds(workersOf, peer.id, store.selectedSessionId))
      ? store.selectedSessionId
      : null;
  });
  const leadExpanded = !!family && (leadOpen || selectedInFamily !== null);
  // Its rows are its workers and, before their workers start, its queued pieces (18.03): either folds with it.
  const folded = !!family && family.rows.length > 0 && !leadExpanded;
  const { piece, found } = useWorkerPiece(session);
  // An earlier try at a piece is drawn quieter than the piece's current one (PRO-364).
  const earlierTry = worker && !!found && !found.current;
  // A lead goes by its title, as a run's rows are read (18.07): its branch is in its tooltip, its run's glyph leads it.
  if (family) named = "title";
  const statusDescriptionId = useId();
  // A row under its lead goes by its piece, else its session's own title: never its tab's, the brief's first line (PRO-364).
  const title = worker
    ? workerTitle(session, found)
    : session.bot
      ? botChatTitle(session, !!session.bot.home)
      : conversationTitle(session);
  // Whose work it is, where its bot's group does not say it already, and in that group where the chat came from.
  const startedBy = useStartedByBot(session);
  const botMark = !underBot && !worker ? startedBy : null;
  const origin = underBot && !worker ? botOriginLabel(session, runFailed) : null;
  const draft = useSessionDraft(peers);
  const unread = peers.some(isUnread) || (folded && !!summary?.unread);
  // The sessions the row stands for, picked as one for the bulk bar (#718).
  const ids = peers.filter((peer) => !peer.bot?.home).map((peer) => peer.id);
  const pickedNow = usePickedSessions();
  const selectionMode = usePickingSessions();
  const picking = selectionMode && ids.length > 0;
  const pickingBusy = usePickingBusy();
  const picked = isPicked(ids, pickedNow);
  const removed = session.worktreeRemoved;
  const location = removed ? `${session.removedWorkspace?.path ?? session.cwd} · workspace removed · resumes in ${session.cwd}` : null;
  // What a pipeline's helper tab is doing while one works (PRO-331): on hover, as rows are one line (PRO-384).
  const helper = helperActivity(useIssuePipelines(), session.id);
  // One status for all the sessions the row stands for: read out for screen readers; visual marks/pills stay opt-in.
  const rowStatus = useSessionRowStatus(peers);
  const quietSignal = useRowSignal(session.id, rowStatus.icon === "working");
  // Inside a status group, a pill or mark that says what its header says is dropped as a repeat.
  const inStatusGroup = useContext(StatusGroupContext);
  // The status and list layouts draw a row in one of two fixed shapes; a worker under its lead keeps its own.
  const rowShape = useContext(SidebarRowShapeContext);
  const shape = worker ? null : rowShape;
  const repeatsGroup = inStatusGroup !== null && statusGroupOfMark(rowStatus.icon) === inStatusGroup;
  const showingDiffStats = useSessionSelector((store) =>
    visibility.showRowExtras ? hasRowDiffStats(peers, store.workspaces, rowStatus) : false,
  );
  const statusPill = visibility.showStatusPills && !worker && !runLead && !removed && !session.archived && !repeatsGroup ? rowStatusPill(rowStatus, { hasDiffStats: showingDiffStats }) : null;
  // Without marks or pills a row still says when it needs you or has failed, with one quiet dot (working stays faint).
  const calmMark = !visibility.showStatusPills && !visibility.showStatusMarks && !worker && !runLead && !removed && !session.archived && !repeatsGroup ? rowStatusPill(rowStatus) : null;
  // A row is its name and its age: which agent runs it is in the chat, and where it works is in its tooltip.
  // A quick chat under Chats says where it runs: its scratch folder, or the folder it was pointed at (#1464).
  const branchName = locationLabel ?? label ?? branch ?? (isQuickChat(session) ? quickChatPlace(session) : null);
  // The visible title belongs to the session, even when this row represents a branch.
  const rename = () => openRenameSession(session.id);
  const extrasMode = visibility.showRowExtras ? "full" : "age";
  const menu = useRowMenu();
  const worktreeSubtitle =
    prefs.sidebarSubtitleWorktree && !worker && !removed
      ? (session.worktreeName || (branch && branch !== "main" && branch !== "master" ? branch : null))
      : null;
  const suffix = shape !== "one" ? null
    : visibility.showDraftPreview && draft ? <DraftPreview text={draft} />
    : worktreeSubtitle ? <span className="min-w-0 truncate">{worktreeSubtitle}</span>
    : null;
  const prInfo = session.rowStatus?.branchStatus?.pr ?? null;
  const prState: "merged" | "draft" | "failing" | "open" | null =
    rowStatus.icon === "merged" || prInfo?.state === "MERGED"
      ? "merged"
      : rowStatus.icon === "draft" || prInfo?.draft
        ? "draft"
        : (rowStatus.id === "checks_failing" && (rowStatus.pr != null || prInfo != null)) || (prInfo?.state === "OPEN" && (prInfo.checks === "FAILURE" || prInfo.checks === "ERROR"))
          ? "failing"
          : rowStatus.pr != null || rowStatus.icon === "pr" || rowStatus.icon === "ready" || prInfo?.state === "OPEN"
            ? "open"
            : null;
  const prNumber = rowStatus.pr ?? prInfo?.number ?? null;
  const showPrDecoration =
    prefs.sidebarDecorationsPr &&
    !worker &&
    !removed &&
    !session.archived &&
    prState !== null;
  const jumpSlot = !worker && !inArchive
    ? (quickJump.slots.get(session.id) ?? peers.map((peer) => quickJump.slots.get(peer.id)).find((slot) => slot !== undefined))
    : undefined;
  const showJumpBadge = quickJump.held && jumpSlot != null;
  // Keep every session as one compact row in the sidebar; multi-provider sessions show overlapping brand icons.
  const visibleTab = useVisibleSessionTab(session.id);
  const frontLocalTabId =
    (visibleTab?.kind === "agent" && session.tabs.some((tab) => tab.id === visibleTab.id) ? visibleTab.id : null) ??
    (session.activeTab && session.tabs.some((tab) => tab.id === session.activeTab) ? session.activeTab : null) ??
    session.tabs[0]?.id ??
    null;
  const providerStack = useMemo(() => uniqueProviderStack(session.tabs, frontLocalTabId), [session.tabs, frontLocalTabId]);
  const highlightRow = selected;
  // What ends the row's line: its quick-jump key, else its run's progress, its model, or its PR, line counts or age.
  const trailing = showJumpBadge ? (
    <kbd
      data-testid="quick-jump-badge"
      className="inline-flex h-5 shrink-0 items-center justify-center rounded-md bg-veil-raised px-1.5 font-sans text-body font-medium text-muted-foreground tabular-nums"
    >
      {isMac ? "⌘" : "Ctrl+"}{jumpSlot}
    </kbd>
  ) : runLead && summary ? <LeadTrailing family={family} folded={folded} summary={summary} fallback={<SessionRowExtras sessions={peers} selected={selected} status={rowStatus} at={conversationTime(session)} mode={extrasMode} />} />
    : worker ? <WorkerTier piece={piece} found={found} session={session} />
    : <SessionRowExtras sessions={peers} selected={selected} status={rowStatus} at={conversationTime(session)} mode={extrasMode} />;
  // A row that is working, waiting or unread says that instead of its age, which then tells nothing new.
  const statusSaysIt = !shape && !showJumpBadge && !worker && !runLead && (unread || (!!calmMark && quietSignal?.state !== "offline"));
  // Unread is the title in the foreground colour and this dot, never bold: bold widens the text and re-truncates it.
  // A failed turn is unread by nature: its own mark says both.
  const turnFailed = rowStatus.id === "turn_failed";
  const unreadDot = unread && !turnFailed ? <UnreadDot className={yieldsToRowActions} /> : null;
  // Without marks or pills, one quiet pinwheel says the row works, needs you or failed.
  const calmDot = calmMark && quietSignal?.state !== "offline" ? (() => {
    const pinwheelState = pinwheelForStatus(rowStatus) ?? TONE_PINWHEEL[calmMark.tone];
    return (
      <span
        aria-hidden
        title={calmMark.tone === "waiting" ? "Needs you" : calmMark.tone === "error" ? calmMark.label : "Working"}
        data-testid="row-status-dot"
        data-status-tone={calmMark.tone}
        className={cn("inline-flex shrink-0 items-center", yieldsToRowActions)}
      >
        {pinwheelState === "working"
          ? <WorkingIndicator decorative />
          : <StatusPinwheel state={pinwheelState} decorative />}
      </span>
    );
  })() : null;
  // In the status and list layouts the marks and the time share a slot at least as wide as the archive and ⋮ that
  // cover it on hover, so the title never re-truncates as the time changes or the actions show.
  const slotted = <span data-row-slot className="col-start-2 row-span-2 row-start-1 flex min-w-12 shrink-0 items-center justify-end gap-1.5">{unreadDot}{calmDot}{trailing}</span>;
  // A two-line row's second line: where it is, its project and branch.
  const subline = useSessionSelector((store) => {
    if (shape !== "two") return "";
    const link = conversationLink(session, store.projects, store.chatsPath ? canon(store.chatsPath) : null, store.workspaces);
    return [link?.name, link?.branch ?? session.branch].filter(Boolean).join(" · ");
  });
  return (
    <li ref={sort.ref} style={sort.style} className={family ? "[--own-indent:var(--indent,0px)]" : undefined} data-lead={family ? session.id : undefined} data-worker={worker ? session.id : undefined}
      data-try={worker && found ? found.number : undefined} data-earlier-try={earlierTry ? "" : undefined}>
      <AsyncDropdownMenu {...menu.root}>
        <AsyncContextMenu>
        <ContextMenuTrigger asChild>
        <div
          className={cn(
            actionRow,
            // Clean single-line session row indented under its project folder, with soft rounded selection fill.
            "relative flex items-center gap-2 rounded-md pl-[calc(0.75rem+var(--indent,0px))] pr-2",
            shape === "two" ? "h-11.5" : "min-h-8 py-1.5",
            highlightRow ? "bg-selected text-foreground" : "text-foreground/85 hover:bg-surface-hover",
            picked && "bg-pill-working-bg ring-1 ring-inset ring-pill-working-border",
          )}
          // Where the row lives, for tests and scripts: people read it, and more, in the row's hover card.
          data-row-place={folded ? undefined : [location ?? (branchName ? `${branchName} · ${title}` : title), helper].filter(Boolean).join("\n")}
          data-folded-lead={folded ? "" : undefined}
          data-row-lines={shape === "two" ? "2" : shape ? "1" : undefined}
          data-row-selected={highlightRow ? "true" : undefined}
          data-row-picked={picked ? "true" : undefined}
          {...{ [ROW_ATTRIBUTE]: ids.length ? ids.join(" ") : undefined }}
        >
          {sort.handle}
          {picking && <input type="checkbox" aria-label={`Select ${title}`} checked={picked} disabled={pickingBusy} onChange={() => togglePicked(ids)} className="size-3.5 shrink-0 accent-primary" />}
          {/* A worker hangs from its lead's glyph by a line. */}
          {worker && <span aria-hidden className="pointer-events-none absolute inset-y-0 left-[calc(var(--lead-indent,0px)+1rem+7px)] border-l border-hairline" />}
          {/* A lead folds its workers by the chevron in front of its glyph; the row itself opens the lead. */}
          {family && family.rows.length > 0 && (
            <button
              type="button"
              onClick={toggleLead}
              aria-expanded={leadExpanded}
              aria-label={leadExpanded ? `Fold the agents of ${title}` : `Unfold the agents of ${title}`}
              data-testid="lead-fold"
              className="absolute inset-y-0 left-[calc(var(--indent,0px)+1px)] flex w-3.5 items-center justify-center rounded-sm text-faint outline-none hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
            >
              <ChevronDown aria-hidden className={cn("size-3 transition-transform", !leadExpanded && "-rotate-90")} />
            </button>
          )}
          {/* A project session always says which agent runs it; a chat row (the Chats list) only once it used more than one. */}
          {!runLead && !worker && prefs.sidebarProviderIcons && providerStack.length > (linkTo ? 1 : 0) && (
            <ProviderIconStack
              providers={providerStack}
              selected={highlightRow}
              onSelectRow={(event) => {
                if (ids.length && pickOnClick(event, ids)) return;
                selectSession(session.id);
              }}
            />
          )}
          {withLeadHover(
          <button
            type="button"
            data-row-trigger
            onClick={(event) => {
              if (event.detail > 0) event.currentTarget.blur();
              if (ids.length && pickOnClick(event, ids)) return;
              selectSession(session.id);
              // A lead with a run opens on its run (18.07).
              if (runLead) showRunView(session.id, true);
            }}
            onDoubleClick={picking ? undefined : rename}
            aria-current={selected ? "true" : undefined}
            aria-pressed={picking ? picked : undefined}
            aria-describedby={statusDescriptionId}
            // Named by its title, without the PR, counts or age after it; a branch's row reads out its branch first,
            // as it is no longer drawn (PRO-384).
            aria-label={named === "branch" ? `${branchName ?? "No branch"}${removed ? " (workspace removed)" : merged ? " (merged)" : ""}, ${title}` : `${title}${removed ? " (workspace removed)" : session.archived && !inArchive ? " (archived)" : ""}`}
            className={shape === "two"
              // Two lines on the left, the right slot level with both.
              ? "grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] content-center items-center gap-x-2 rounded-sm text-left outline-none"
              : "flex min-w-0 flex-1 flex-col items-start rounded-sm text-left outline-none"}
          >
            <span className="flex w-full min-w-0 items-center gap-2">
              {/* Leading status icons stay behind visibility.showStatusMarks; multi-provider sessions show overlapping brand icons inline instead of nested child rows. */}
              {runLead ? <LeadGlyph /> : worker ? <WorkerMark piece={earlierTry ? null : piece} status={rowStatus} /> : visibility.showStatusMarks && !repeatsGroup ? <StatusMarkIcon status={rowStatus} decorative /> : null}
              <span id={statusDescriptionId} hidden>{unread && <span data-row-unread>Unread. </span>}{rowStatusText(rowStatus)}{origin ? `. ${origin}` : ""}{botMark ? `. ${botMark.label}` : ""}{runLead && summary?.needs.length ? `. Waiting on you: ${summary.needs.map((need) => need.text).join("; ")}` : ""}</span>
              {session.pinned && (!inPinned || !visibility.showPinnedHeader) && <Pin aria-label="Pinned" className="size-3 shrink-0 text-faint" />}
              <span data-row-title data-unread={unread ? "true" : undefined} className={cn("min-w-0 flex-1", shape || worker ? "truncate" : "line-clamp-2 leading-[1.35]", worker ? "text-dense" : "text-body", earlierTry && "text-muted-foreground", unread && "text-foreground")}>{title}</span>
              {/* An idle row stays one line, so what a second line would say follows its title, giving way to it. */}
              {suffix && <span data-testid="row-suffix" className="flex max-w-[45%] shrink-0 items-center text-support text-faint">{suffix}</span>}
              {!shape && unreadDot}
              {botMark && <StartedByBotMark by={botMark} />}
              {origin && <BotOriginMark session={session} failed={runFailed} />}
              {worker && <TryMark found={found} />}
              {family && !runLead && <StarterMark />}
              {statusPill && (
                <span
                  aria-hidden
                  data-testid="row-status-pill"
                  data-status-tone={statusPill.tone}
                  className={cn("shrink-0", yieldsToRowActions)}
                >
                  <StateWord tone={PILL_TONE[statusPill.tone]}>{statusPill.label}</StateWord>
                </span>
              )}
              {!shape && calmDot}
              {quietSignal && (quietSignal.state === "offline" || !calmMark) && (
                <span data-testid="row-status-signal" data-signal={quietSignal.state} className={cn("inline-flex shrink-0 items-center gap-1.5", yieldsToRowActions)}>
                  <RowSignal signal={quietSignal} />
                </span>
              )}
              {removed && <span className={cn("shrink-0 text-support text-faint", yieldsToRowActions)}>removed</span>}
              {session.archived && !inArchive && <span className={cn("shrink-0 text-support text-faint", yieldsToRowActions)}>archived</span>}
              {showPrDecoration && !showJumpBadge && (
                <span
                  data-testid="row-pr-decoration"
                  data-pr-state={prState}
                  title={
                    prState === "merged"
                      ? (prNumber ? `PR #${prNumber} merged` : "Pull request merged")
                      : prState === "draft"
                        ? (prNumber ? `Draft PR #${prNumber}` : "Draft pull request")
                        : prState === "failing"
                          ? (prNumber ? `PR #${prNumber} checks failing` : "Pull request checks failing")
                          : (prNumber ? `PR #${prNumber}` : "Open pull request")
                  }
                  className={cn("inline-flex shrink-0 items-center", yieldsToRowActions)}
                >
                  {prState === "merged" ? (
                    <GitMerge aria-hidden className="size-3.5 text-merged" />
                  ) : prState === "draft" ? (
                    <GitPullRequestDraft aria-hidden className="size-3.5 text-muted-foreground" />
                  ) : (
                    <GitPullRequest aria-hidden className={cn("size-3.5", prState === "failing" ? "text-destructive" : "text-add")} />
                  )}
                </span>
              )}
              {shape === "two" ? null : shape ? slotted : statusSaysIt && extrasMode === "age" ? null : trailing}
            </span>
            {/* The second line: where it is, or, with draft previews on, the unsent draft in its place (the height stays). */}
            {shape === "two" && (visibility.showDraftPreview && draft
              ? <span className="col-start-1 flex min-h-4 w-full min-w-0 items-center"><DraftPreview text={draft} /></span>
              : <span data-testid="row-subline" className="col-start-1 min-h-4 w-full min-w-0 truncate text-support text-muted-foreground">{subline}</span>)}
            {shape === "two" && slotted}
            {!shape && worktreeSubtitle && (
              <span data-testid="row-worktree-subtitle" className="flex w-full min-w-0 items-center gap-1 text-support text-faint">
                <GitBranch aria-hidden className="size-3 shrink-0 opacity-75" />
                <span className="min-w-0 truncate">{worktreeSubtitle}</span>
              </span>
            )}
            {!shape && visibility.showDraftPreview && <DraftPreview text={draft} />}
          </button>)}
          {/* In the status and list layouts the actions take the fixed slot the time sits in. */}
          <RowActions open={menu.open} className={shape ? "right-2" : undefined}>
            {inSetAside ? (
              <WithTooltip label="Bring back">
                <Button variant="ghost" size="icon-xs" aria-label={`Bring back ${title}`} onClick={() => void bringBack([session.id]).catch(reportError(`Couldn't bring back “${title}”`))}><Undo2 /></Button>
              </WithTooltip>
            ) : !session.bot?.home && <ArchiveRowButton session={session} title={title} />}
            {session.archived && <UnarchiveButton session={session} title={title} />}
            {inArchive && session.archived && <DeleteArchivedButton session={session} title={title} />}
            <DropdownMenuTrigger asChild {...menu.trigger}>
              <Button variant="ghost" size="icon-xs" aria-label={`Menu for ${title}`} className="rounded-md focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50">
                <EllipsisVertical />
              </Button>
            </DropdownMenuTrigger>
          </RowActions>
        </div>
        </ContextMenuTrigger>
        <RowContextMenu session={session} branch={branch ?? session.branch ?? null} rename={rename} renameBranch={onRenameBranch} onNewSession={onNewSession} ids={ids} linkTo={linkTo} standing={!!session.bot?.home} />
        </AsyncContextMenu>
        <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-64" onKeyDown={rowMenuKeys} onCloseAutoFocus={keepFocusForNameField}>
          <ConversationMenuItems session={session} branch={branch ?? session.branch ?? null} rename={rename} renameBranch={onRenameBranch} onNewSession={onNewSession} ids={ids} linkTo={linkTo} standing={!!session.bot?.home} />
        </DropdownMenuContent>
      </AsyncDropdownMenu>
      {family && leadExpanded && family.rows.length > 0 && (
        <ul aria-label={`Agents of ${title}`} data-testid="lead-workers" className="flex flex-col [--lead-indent:var(--own-indent,0px)] [--indent:calc(var(--own-indent,0px)+16px)]">
          {family.rows.map((row) => row.kind === "worker"
            ? <ConversationRow key={row.session.id} session={row.session} selected={row.session.id === selectedInFamily} branch={null} linkTo={null} worker />
            : <QueuedPieceRow key={`queued:${row.piece.id}`} piece={row.piece} run={family.run!} />)}
        </ul>
      )}
    </li>
  );

  function withLeadHover(button: ReactElement) {
    if (folded && runLead && summary) return <LeadHoverCard family={family} summary={summary} title={title}>{button}</LeadHoverCard>;
    // Every other row's card: its full title, project, where it runs, branch, agent and status (read lazily when it opens).
    const facts = () => {
      const current = getSessionStore();
      return sessionCardFacts(session, {
        link: conversationLink(session, current.projects, current.chatsPath ? canon(current.chatsPath) : null, current.workspaces),
        harnesses: current.harnesses,
        status: rowStatusText({ ...rowStatus, pr: null }),
        unread,
      });
    };
    return <SessionHoverCard title={title} facts={facts} notes={[origin, botMark?.label, location, helper].filter((note): note is string => !!note)}>{button}</SessionHoverCard>;
  }
});

/** What a chat's menu does to link it to a project, as the sidebar that draws it does it now. */
interface LinkChat {
  move: (session: SessionEntry, project: Project, worktree: boolean) => void;
  addProject: (session: SessionEntry, worktree: boolean) => void;
}

/** A chat linked to nothing, with the projects it may be linked to. */
const LinkableChatRow = memo(function LinkableChatRow({ session, selected, projects, link }: { session: SessionEntry; selected: boolean; projects: Project[]; link: RefObject<LinkChat> }) {
  const linkTo = useMemo<ConversationLinkActions>(() => ({
    projects,
    onMove: (project, worktree) => link.current.move(session, project, worktree),
    onAddProject: (worktree) => link.current.addProject(session, worktree),
  }), [projects, link, session]);
  return <ConversationRow session={session} selected={selected} branch={null} linkTo={linkTo} />;
});

const NO_PEERS: SessionEntry[] = [];

const TONE_PINWHEEL = { working: "working", waiting: "needs-you", error: "failed" } as const satisfies Record<string, PinwheelState>;
