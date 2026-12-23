import { basename, trimTrailingSeparators } from "@/lib/paths";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";
import { ArchiveRowButton, DraftPreview, SessionRowExtras, useSessionDraft } from "./SessionRowExtras";
import { pinwheelForStatus, StatusPinwheel, WorkingIndicator, type PinwheelState } from "@/components/ui/StatusPinwheel";
import { BotsSidebarSection, BotSourceIcon, botSourceLabel } from "@/components/bots/BotsSidebarSection";
import { botChatTitle } from "@/components/bots/BotChatRow";
import { ThisComputer, fileManager, isMac } from "@/lib/platform";
import { isUnread } from "@/lib/dashboard";
import { keepFocusForNameField } from "@/lib/cloudSidebarSections";
import { GroupHeader, LocalSidebarSections, MoveToLocalSectionItems, sectionRows } from "./LocalSidebarSections";
import { groupLocalSessions, useLocalSections } from "@/lib/localSections";
import { createContext, memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode, type RefObject, useSyncExternalStore } from "react";
import { Archive, ArchiveRestore, ArrowLeft, ArrowLeftRight, BookOpen, ChevronDown, ChevronRight, CircleDot, CircleStop, Columns2, CommentDot, Copy, EllipsisVertical, ExternalLink, Eye, EyeOff, Folder, FolderInput, FolderOpen, FolderPlus, GitBranch, GitFork, GitMerge, GitPullRequest, GitPullRequestArrow, GitPullRequestDraft, Github, Laptop, Layers, Link, Monitor, Palette, Pencil, PictureInPicture2, Pin, Plus, Rows2, Search, Settings, Share2, SquarePen, SquareTerminal, Trash2, X } from "@/icons";
import { ProjectSharedMemoryDialog } from "@/components/project/ProjectSharedMemory";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { confirmInApp } from "@/lib/confirm";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Button } from "@/components/ui/button";
import { FoldBody } from "@/components/ui/Fold";
import { UnreadDot } from "@/components/ui/UnreadDot";
import { useRowMenu } from "@/components/ui/useRowMenu";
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
import { actingBotOf, listedUnderBot, type BotSessionSource } from "@/lib/botChats";
import { useBotStore } from "@/lib/bots";
import { hasEscapeOverlay, registerHotkey, useShortcutKeys } from "@/lib/hotkeys";
import { archiveWithUndo } from "@/lib/archiveNotices";
import { RowActions, actionRow, yieldsToRowActions } from "@/components/layout/RowActions";
import { AccountSidebarEntry } from "@/components/account/AccountSidebarEntry";
import { AnnouncementCard } from "./AnnouncementCard";
import { SidebarTitlebar, ViewMenu, passesSidebarViewFilters } from "./SidebarTitlebar";
import { IssuePipelineSettingsDialog } from "@/components/issues/IssuePipelineSettingsDialog";
import { openTransferDialog } from "@/components/transfer/transferDialogStore";
import { cn } from "@/lib/cn";
import { agent, errorMessage } from "@/lib/api";
import { reportError, showError } from "@/lib/errorToasts";
import { effectiveSidebarGroupBy, getPrefs, setPrefs, usePrefs } from "@/lib/prefs";
import { openWorkspaceSplitPane } from "@/lib/workspaceSplitTree";
import { branchSessionsAsTabs } from "@/lib/tabLayouts";
import { branchMerged, checkoutLabel, conversationBranch } from "@/lib/checkout";
import { showDetachedRename } from "@/lib/branchToasts";
import { START_ACTIONS, type StartAction } from "@/lib/projectStart";
import { isLocalKey } from "@/types/target";
import { addProject, archiveSession, archiveSessions, conversationTitle, forkSession, openProjectOverview, pinSession, removeProject, selectSession, setSessionUnread, setShowArchived, startChat, startFromIn, startSessionIn, updateProject, useSessionStore } from "@/lib/sessions";
import { ProviderIconStack, uniqueProviderStack } from "./SidebarRows";
import { useVisibleSessionTab } from "@/lib/visibleTab";
import { requestProjectSettings } from "@/lib/projectAdded";
import { ROW_ATTRIBUTE, clearPicked, isPickingSessions, isPicked, pickOnClick, togglePicked, usePickedSessions, usePickingSessions, usePickingBusy } from "@/lib/rowSelection";
import { SidebarBulkBar } from "./SidebarBulkBar";
import { copyText } from "@/lib/clipboard";
import { openRenameSession, openWorktreeCleanup } from "@/lib/dialogs";
import { LOCAL_HOST, mergedNote, useMergedCleanup, useMergedStatus, type HostedStatus } from "@/lib/mergedCleanup";
import { copyShareLink } from "@/lib/localSharing";
import { ContinuationDialog } from "@/components/session/ContinuationDialog";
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
import { rowMeta, StatusMarkIcon } from "@/components/ui/SessionStatus";
import { statusText, type StatusDescription } from "@terminalx/portable/sessionStatus";
import { useSessionRowStatus } from "@/lib/sessionRowStatus";
import { AppDestinations, ProjectAppearance, ProjectGlyph, SidebarVisibilityContext, useResolvedSidebarVisibility, useSidebarVisibility, type RailProps } from "./ProjectRail";
import type { SettingsTab } from "@/components/settings/SettingsPage";
import { MachinesSection } from "@/components/machines/MachinesSection";
import { OpenSshHostDialog } from "@/components/machines/OpenSshHostDialog";
import { CloudOrganizations, useHasCloudOrganizations } from "./CloudOrganizations";
import { RenameBranchDialog } from "./RenameBranchDialog";
import { isPlaceholderBranch } from "@/lib/worktreeNames";
import { IssueLinkContextItems, IssueLinkMenuItems } from "@/components/session/IssueLinkMenuItems";

import { compareSidebarSessions, quickChatProject, type SidebarSort } from "@/lib/sidebarView";
import { conversationTime } from "@/lib/messageActivity";
import { helperActivity, legacyReviewerSessions, useIssuePipelines } from "@/lib/issuePipeline";

import { bySavedOrder, customSessionOrder, useSidebarOrder, type SidebarOrder } from "@/lib/sidebarOrder";
import { SidebarSortList, SidebarSortGroup, SidebarOrderError, SortableStatusGroups, useSidebarSortable } from "./SidebarSort";
import { SidebarRowShapeContext, StatusGroupContext, statusGroupOfMark } from "./StatusGroups";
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

/** Archived conversations follow the same ordering choice as the live list. */
export function archivedConversations(sessions: SessionEntry[], sort: SidebarSort = "updated", order?: SidebarOrder): SessionEntry[] {
  const archived = sessions.filter((session) => session.archived);
  return order?.custom ? customSessionOrder(archived, order) : archived.sort((a, b) => compareSidebarSessions(a, b, sort));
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
): { path: string; project: Project | null; name: string; branch: string | null } | null {
  // A quick chat has no project: its path is its scratch folder, named by its own id (#1464).
  if (isQuickChat(session)) return quickChatLink(session, projects, chatsPath, workspaces);
  // The branch is named the same way the tab strip groups a branch's sessions by (`conversationBranch`).
  const branch = conversationBranch(session, chatsPath, workspaces);
  if (canon(session.projectPath) === chatsPath) {
    // A chat links itself to whichever repo its agent last worked in.
    if (!session.link) return null;
    const linked = canon(session.link.path);
    const project = projects.find((entry) => canon(entry.path) === linked) ?? null;
    return { path: session.link.path, project, name: project?.name ?? basename(linked), branch };
  }
  const path = canon(session.projectPath);
  const project = projects.find((entry) => canon(entry.path) === path) ?? null;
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
  const listed = new Map(sessions.map((session) => [session.id, session]));
  const linkOf = (session: SessionEntry) => {
    const own = conversationLink(session, projects, chatsPath, workspaces);
    if (!nestChildren || !isQuickChat(session)) return own;
    // Up through quick chats to the first session that is not one; a loop in the records follows nothing.
    const seen = new Set([session.id]);
    let parent = session.parent?.sessionId ? listed.get(session.parent.sessionId) : undefined;
    while (parent && isQuickChat(parent) && !seen.has(parent.id)) {
      seen.add(parent.id);
      parent = parent.parent?.sessionId ? listed.get(parent.parent.sessionId) : undefined;
    }
    const lead = parent && !seen.has(parent.id) ? conversationLink(parent, projects, chatsPath, workspaces) : null;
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

/**
 * Whether a sidebar row displays git diff stats (`+N -M`) in its trailing meta slot.
 * Mirrors SessionRowExtras so rows with diff stats suppress redundant text status pills
 * and keep session titles legible on 268px sidebars.
 */
function hasRowDiffStats(
  peers: readonly SessionEntry[],
  workspaces: Record<string, Workspace[]>,
  status: StatusDescription,
): boolean {
  let additions = 0;
  let deletions = 0;
  const seen = new Set<string>();
  const byPath = new Map<string, Workspace>();
  for (const list of Object.values(workspaces)) {
    for (const workspace of list) {
      const key = canon(workspace.path);
      if (!byPath.has(key)) byPath.set(key, workspace);
    }
  }
  for (const peer of peers) {
    if (peer.worktreeRemoved) continue;
    const key = canon(peer.cwd);
    if (seen.has(key)) continue;
    seen.add(key);
    const workspace = byPath.get(key);
    if (!workspace) continue;
    additions += workspace.branchAdditions ?? workspace.additions;
    deletions += workspace.branchDeletions ?? workspace.deletions;
  }
  return rowMeta(status, { additions, deletions }).kind === "lines";
}

/**
 * High-signal compact status pill for active/attention/failing sidebar rows.
 * Idle and completed states — and rows already showing git diff stats (`+N -M`) —
 * return null so calm rows stay uncluttered and session titles remain legible.
 */
export function rowStatusPill(
  status: StatusDescription,
  options?: { hasDiffStats?: boolean },
): { tone: "working" | "waiting" | "error"; label: string; className: string } | null {
  if (options?.hasDiffStats) return null;
  switch (status.icon) {
    case "working":
      return { tone: "working", label: "Working", className: "tx-pill-working" };
    case "approval":
      return { tone: "waiting", label: "Approval", className: "tx-pill-waiting" };
    case "attention":
      return { tone: "waiting", label: "Waiting", className: "tx-pill-waiting" };
    case "failing":
      return { tone: "error", label: "Error", className: "tx-pill-error" };
    default:
      return null;
  }
}

const ShowAgents = createContext(false);

/** Quick-jump badge context: while holding Meta (⌘ on macOS, Ctrl elsewhere), rows 1–9 show keycap badges. */
export const QuickJumpContext = createContext<{ held: boolean; slots: ReadonlyMap<string, number> }>({
  held: false,
  slots: new Map(),
});

/** The sessions listed under their bots rather than in the list, bot by bot, each bot's in the list's order. */
export function sessionsUnderBots(sessions: readonly SessionEntry[], bots: readonly { id: string }[], sort: Parameters<typeof orderConversations>[3], order: Parameters<typeof orderConversations>[4]): string[] {
  return bots.flatMap((bot) => orderConversations(sessions.filter((session) => !session.archived && actingBotOf(session) === bot.id), null, false, sort, order).map((session) => session.id));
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

function markProjectRowsExpanded(projectKey: string) {
  if (expandedProjectRows.has(projectKey)) return;
  expandedProjectRows.add(projectKey);
  notifyExpandedProjectRows();
}

function useExpandedProjectRowsVersion(): number {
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
  const checkout = workspaces.find((workspace) => canon(workspace.path) === canon(session.cwd));
  if (!checkout || checkout.branch || !checkout.head || (branch && branch !== checkoutLabel(checkout))) return null;
  return { ...checkout, head: checkout.head };
}

/** Group a project's top-level sessions into visible branch/quick/detached rows, preserving their sorted order. */
function projectBranchRows(
  group: ConversationGroup,
  topSessions: readonly SessionEntry[],
  workspaces: readonly Workspace[],
): { key: string; branch: string; sessions: SessionEntry[] }[] {
  const byBranch = new Map<string, { key: string; branch: string; sessions: SessionEntry[] }>();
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
  return [...byBranch.values()];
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
  // A bot's chats are listed under the bot (PRO-468), while Bots is on and the bot is there to list them.
  // Swarm/run child worker sessions stay hidden from the top-level sidebar list (accessible via the Swarm panel).
  const { bots } = useBotStore();
  const hasViewFilter =
    prefs.sidebarLastActivity !== "any" ||
    !prefs.sidebarShowAutomations ||
    !prefs.sidebarShowPlugins;
  const listed = useMemo(
    () =>
      store.sessions.filter(
        (session) =>
          !reviewers.has(session.id) &&
          !listedUnderBot(session, bots) &&
          (visibility.showWorkerSessions || !isHiddenWorkerSession(session)) &&
          (!filter.active || filter.shows(session.id)) &&
          passesSidebarViewFilters(session, prefs, store.selectedSessionId),
      ),
    [filter, store.sessions, store.selectedSessionId, reviewers, bots, visibility.showWorkerSessions, prefs],
  );
  const archivedList = useMemo(
    () =>
      archivedConversations(
        store.sessions.filter(
          (session) =>
            !reviewers.has(session.id) &&
            !listedUnderBot(session, bots) &&
            (visibility.showWorkerSessions || !isHiddenWorkerSession(session)) &&
            (filter.filter !== "all" || !filter.active || filter.shows(session.id)),
        ),
        sidebarSort,
        order,
      ),
    [store.sessions, reviewers, bots, visibility.showWorkerSessions, filter, sidebarSort, order],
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
    () => groupConversations(sectionedSessions.ungrouped, store.projects, chatsPath, store.workspaces, store.selectedSessionId, !filter.active && !hasViewFilter, false, sidebarSort, order, nestChildren),
    [sectionedSessions, store.projects, chatsPath, store.workspaces, store.selectedSessionId, filter.active, hasViewFilter, sidebarSort, order, nestChildren],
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
      sessions: orderConversations(group.sessions, store.selectedSessionId, false, sidebarSort, order),
      archived: archivedConversations(group.archived, sidebarSort, order),
    }));
    return order.custom ? merged : sortConversationGroups(merged, sidebarSort);
  }, [rawGroups, groupBy, store.selectedSessionId, sidebarSort, order]);

  // Hide project (02.14): out of the sidebar, its sessions still running. A filter that a hidden project's session
  // passes still shows it, and the open session keeps its project there.
  const groups = useMemo(() => allGroups.filter((group) => !group.project?.hidden || filter.active || group.sessions.some((session) => session.id === store.selectedSessionId)), [allGroups, filter.active, store.selectedSessionId]);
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
      items: orderConversations(items, store.selectedSessionId, false, sidebarSort, order),
    })),
    [sectionedSessions.sections, store.selectedSessionId, sidebarSort, order],
  );
  const { slots: quickJumpSlots, list: sidebarList } = useMemo(() => {
    const slots = new Map<string, number>();
    if (!showLocal || showArchived) return { slots, list: null };
    // Every session has its place in the list; only the rows on screen get a number.
    const list = new Set<string>();
    const push = (id: string, drawn = true) => {
      list.add(id);
      if (!drawn || slots.size >= 9 || slots.has(id)) return;
      slots.set(id, slots.size + 1);
    };
    for (const id of sessionsUnderBots(store.sessions, bots, sidebarSort, order)) list.add(id);
    const pinnedOpen = !visibility.showPinnedHeader || isFoldOpen(prefs.sidebarSections, "pinned", true);
    for (const s of orderConversations(pinned, store.selectedSessionId, false, sidebarSort, order)) push(s.id, pinnedOpen);
    for (const { section, items } of sectionedGroups) {
      const open = filter.active || isFoldOpen(prefs.sidebarSections, `local-section:${section.id}`, true);
      const { shown, folded } = sectionRows(section, items, { portfolioOn, filtered: filter.active });
      for (const s of shown) push(s.id, open);
      for (const s of folded) push(s.id, false);
    }
    const projectsHeading = sectioned || hasSections || groupBy === "environment";
    const projectsOpen = !projectsHeading || isFoldOpen(prefs.sidebarSections, "list:projects", true);
    const projectFiltered = filter.active || hasViewFilter;
    const tabbedBranch = branchSessionsAsTabs(prefs);
    const asTabs = tabbedBranch && !picking;
    for (const group of groups) {
      const projectKey = canon(group.path);
      const groupOpen = projectsOpen && (projectFiltered || isFoldOpen(prefs.sidebarSections, `project:${projectKey}`, true));
      const workspaces = store.workspaces[group.path] ?? [];
      const nested: ReturnType<typeof nestWorkers> = nestChildren ? nestWorkers(group.sessions, runs) : { top: group.sessions, workersOf: {} };
      // A session's place in the list, with the workers drawn under it, whether or not its row has a number.
      const place = (sessions: readonly SessionEntry[]) => {
        for (const s of sessions) {
          if (list.has(s.id)) continue;
          list.add(s.id);
          place(nested.workersOf[s.id] ?? []);
        }
      };
      const branchRows = projectBranchRows(group, nested.top, workspaces);
      const live = branchRows.filter((entry) => !entry.key.startsWith("removed:"));
      const selectedInOverflow = live
        .slice(PROJECT_VISIBLE_LIMIT)
        .some((entry) => entry.sessions.some((s) => s.id === store.selectedSessionId || familyHolds(nested.workersOf, s.id, store.selectedSessionId)));
      const collapsedOverflow = !projectFiltered && !expandedProjectRows.has(projectKey) && !selectedInOverflow && live.length > PROJECT_VISIBLE_LIMIT;
      for (const [index, { key, branch, sessions }] of live.entries()) {
        place(sessions);
        if (!groupOpen || (collapsedOverflow && index >= PROJECT_VISIBLE_LIMIT)) continue;
        if (key.startsWith("quick:")) {
          push(sessions[0].id);
        } else if (sessions.length === 1 || asTabs) {
          const tabbed = sessions.filter((s) => s.tabs.length > 0);
          const bare = sessions.filter((s) => !s.tabs.length);
          if (!bare.length || sessions.length === 1) {
            push((sessions.find((s) => s.id === store.selectedSessionId) ?? sessions[0]).id);
          } else {
            if (tabbed.length > 0) push((tabbed.find((s) => s.id === store.selectedSessionId) ?? tabbed[0]).id);
            for (const s of bare) push(s.id);
          }
        } else {
          const foldKey = key.startsWith("branch:") ? branch : key;
          const holdsSelected = sessions.some((s) => s.id === store.selectedSessionId || familyHolds(nested.workersOf, s.id, store.selectedSessionId));
          const branchOpen =
            isFoldOpen(prefs.sidebarSections, `branch:${projectKey}:${foldKey}`, false) ||
            holdsSelected ||
            projectFiltered ||
            (tabbedBranch && picking);
          if (branchOpen) {
            for (const s of sessions) push(s.id);
          }
        }
      }
      for (const { key, sessions } of branchRows) if (key.startsWith("removed:")) place(sessions);
    }
    const chatsOpen = isFoldOpen(prefs.sidebarSections, "list:chats", true);
    for (const s of chats) push(s.id, chatsOpen);
    return { slots, list: [...list] };
  }, [
    bots,
    store.sessions,
    showLocal,
    showArchived,
    pinned,
    visibility.showPinnedHeader,
    prefs,
    store.selectedSessionId,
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
    picking,
    groups,
    nestChildren,
    runs,
    chats,
    expandedRowsVersion,
  ]);
  const quickJumpValue = useMemo(() => ({ held: metaHeld, slots: quickJumpSlots }), [metaHeld, quickJumpSlots]);
  useSidebarQuickJump(quickJumpSlots, sidebarList, reviewers);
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
  // A chat linked to nothing, archived or not: it may still be linked to a project.
  const chatRow = (session: SessionEntry) => (
    <ConversationRow
      key={session.id}
      session={session}
      selected={store.selectedSessionId === session.id}
      branch={null}
      linkTo={{
        projects,
        onMove: (project, worktree) => run(async () => move(session, project, worktree))(),
        onAddProject: (worktree) => run(async () => {
          const dir = await openDialog({ directory: true, multiple: false, title: "Link this chat to a project" });
          if (typeof dir !== "string") return;
          move(session, await addProject(dir), worktree);
        })(),
      }}
    />
  );

  // A session in a section or the Pinned group names its project in its tooltip; its row is its title (02.14).
  const sectionRow = (session: SessionEntry, inPinned = false) => {
    const link = conversationLink(session, store.projects, chatsPath, store.workspaces);
    return link ? <ConversationRow key={session.id} session={session} selected={store.selectedSessionId === session.id} branch={link.branch} locationLabel={locationOf(link)} linkTo={null} inPinned={inPinned} /> : chatRow(session);
  };
  const addProjectMenu = <AddProjectMenu run={(action) => run(async () => action.run())()} onConnectSsh={() => setSshHostOpen(true)} />;
  const navRef = useRef<HTMLElement | null>(null);
  const scrollRestore = useSidebarScrollRestore(navRef);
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

      {error && <div className="mx-2 mt-1.5 shrink-0 rounded-control bg-pill-error-bg px-2.5 py-1.5 text-xs text-pill-error-fg ring-1 ring-inset ring-pill-error-border">{error}</div>}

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
        {/* Bots (SuperDesign 45.01): expandable per-bot session tree when experimental Bots is enabled. */}
        {visibility.showBots && showLocal && <BotsSidebarSection />}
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
                className="mt-1 flex w-full flex-col items-center gap-1.5 rounded-panel border border-dashed border-border-control bg-surface-subtle/60 px-3.5 py-6 text-center text-xs text-faint outline-none transition-colors hover:bg-surface-hover hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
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
                    {groups.map((group) => (
                      <ProjectGroup
                        key={group.path}
                        group={group}
                        hasSections={hasSections}
                        filtered={filter.active || hasViewFilter}
                        selectedId={store.selectedSessionId}
                        workspaces={store.workspaces[group.path] ?? []}
                        openOverviewOnClick={visibility.projectHeaderOpensOverview}
                        onNewSession={(place) => run(() => startChat({ projectPath: group.path, ...place }))()}
                      />
                    ))}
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
        </>
        )}
      </nav>
      </ShowAgents.Provider>
      </QuickJumpContext.Provider>
      </SidebarVisibilityContext.Provider>
      {moving && (
        <ContinuationDialog
          session={moving.session}
          source={moving.source}
          into={{ project: moving.project, worktree: moving.worktree }}
          onClose={() => setMoving(null)}
          onLateError={setError}
        />
      )}
      <OpenSshHostDialog open={sshHostOpen} onOpenChange={setSshHostOpen} />

      <AnnouncementCard />
      <SidebarBulkBar sessions={store.sessions} listRef={navRef} showLocal={showLocal} />
      {!showArchived && showLocal && (
        <ArchivedFooterEntry count={archivedList.length} onOpen={openArchivedSubView} />
      )}
      <SidebarFooter
        showAccountFooter={visibility.showAccountFooter}
        onOpenAccount={onOpenAccount}
        onOpenSettings={onOpenSettings}
        onOpenIssues={onOpenIssues}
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
      className="mx-2 mb-1 flex h-8 shrink-0 items-center gap-2 rounded-lg px-2.5 text-sm text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
    >
      <Archive aria-hidden className="size-4 shrink-0 text-faint" />
      <span className="min-w-0 flex-1 truncate text-left">Archived</span>
      <span
        data-testid="sidebar-archived-count"
        className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-veil-raised px-1.5 font-mono text-xs tabular-nums text-muted-foreground"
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
  const needle = query.trim().toLocaleLowerCase();
  const grouped = useMemo(() => {
    const matching = needle
      ? sessions.filter((session) => {
          const link = conversationLink(session, projects, chatsPath, workspaces);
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
      const link = conversationLink(session, projects, chatsPath, workspaces);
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
    return { sections, groups: [...projectGroups.values()], chats };
  }, [sessions, localSections, projects, chatsPath, workspaces, needle]);
  const shownCount =
    grouped.sections.reduce((sum, entry) => sum + entry.items.length, 0) +
    grouped.groups.reduce((sum, g) => sum + g.sessions.length, 0) +
    grouped.chats.length;

  const archivedRow = (session: SessionEntry, explicitBranch?: string | null, explicitLocation?: string) => {
    const link = explicitBranch !== undefined ? null : conversationLink(session, projects, chatsPath, workspaces);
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
            className="shrink-0 gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          >
            <ArrowLeft className="size-3.5" />
            <span>Active</span>
          </Button>
          <span
            title={`Archived (${sessions.length})`}
            className="ml-auto min-w-0 truncate pr-1 text-xs font-medium tabular-nums text-muted-foreground"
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
            className="h-8 w-full min-w-0 rounded-lg border border-border-subtle bg-well pl-8 pr-7 text-xs text-foreground placeholder:text-placeholder outline-none transition-colors focus:border-ring/60 focus:ring-2 focus:ring-inset focus:ring-ring/30"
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
        <div className="flex flex-col items-center gap-2 px-3 py-8 text-center text-xs text-faint" data-testid="sidebar-archived-empty">
          <p>No archived sessions.</p>
          <Button
            variant="ghost"
            size="xs"
            onClick={onBack}
            className="h-7 rounded-lg px-2.5 text-xs font-medium text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          >
            Back to active
          </Button>
        </div>
      ) : shownCount === 0 ? (
        <div className="flex flex-col items-center gap-2 px-3 py-8 text-center text-xs text-faint" data-testid="sidebar-archived-no-matches">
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
            className="h-7 rounded-lg px-2.5 text-xs font-medium text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          >
            Clear search
          </Button>
        </div>
      ) : (
        <>
          {grouped.sections.map(({ section, items }) => (
            <section key={section.id} aria-label={`${section.name} section`} data-local-section={section.id} className="mb-2.5 last:mb-0">
              <div className="flex h-7 items-center gap-2 px-2.5 text-xs font-medium text-muted-foreground">
                {section.emoji ? <span aria-hidden className="max-w-6 truncate text-xs leading-none">{section.emoji}</span> : <Layers aria-hidden className="size-3.5 shrink-0 text-accent" />}
                <span className="min-w-0 flex-1 truncate">{section.name}</span>
                <span className="shrink-0 font-mono text-2xs tabular-nums text-faint">{items.length}</span>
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
              <div className="flex h-7 items-center gap-2 px-2.5 text-xs font-medium text-muted-foreground" title={group.path}>
                {group.project ? <ProjectGlyph project={group.project} size={14} /> : <Folder className="size-3.5 shrink-0 text-faint" />}
                <span className="min-w-0 flex-1 truncate">{group.name}</span>
                <span className="shrink-0 font-mono text-2xs tabular-nums text-faint">{group.sessions.length}</span>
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
              <div className="flex h-7 items-center gap-2 px-2.5 text-xs font-medium text-faint">
                <span className="min-w-0 flex-1 truncate">Chats</span>
                <span className="shrink-0 font-mono text-2xs tabular-nums text-faint">{grouped.chats.length}</span>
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
  "size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 [&_svg]:size-4 @max-[220px]/sidebar-footer:size-6";

/**
 * The sidebar's footer: one quiet row of icons. Settings, Pull requests and Issues lead; Update and the account
 * sit at the far end. The full account bar stays behind `showAccountFooter`.
 */
export function SidebarFooter({
  showAccountFooter,
  onOpenAccount,
  onOpenSettings,
  onOpenIssues,
}: {
  showAccountFooter: boolean;
  onOpenAccount: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onOpenIssues: () => void;
}) {
  if (showAccountFooter) {
    return (
      <div className="flex shrink-0 items-center gap-1 overflow-hidden border-t border-hairline px-2.5 py-2" data-testid="sidebar-account-row">
        {/* The account; Settings keeps the far end. */}
        <div className="min-w-0 flex-1">
          <AccountSidebarEntry onOpenAccount={onOpenAccount} />
        </div>
        <UpdateButton />
        <WithTooltip label="Settings" shortcut="app.settings" side="top">
          <Button variant="ghost" size="icon-sm" className="shrink-0 rounded-lg text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50" aria-label="Settings" onClick={() => onOpenSettings()}>
            <Settings />
          </Button>
        </WithTooltip>
      </div>
    );
  }
  return <SidebarIconFooter onOpenAccount={onOpenAccount} onOpenSettings={onOpenSettings} onOpenIssues={onOpenIssues} />;
}

/** Why Pull requests waits: the panel it opens belongs to a session, and shows that session's repository. */
const PRS_NEED_SESSION = "Open a session to see pull requests";
const PRS_NEED_REPOSITORY = "This session has no Git repository, so it has no pull requests";

function SidebarIconFooter({
  onOpenAccount,
  onOpenSettings,
  onOpenIssues,
}: {
  onOpenAccount: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onOpenIssues: () => void;
}) {
  const store = useSessionStore();
  const openSession = store.selectedSessionId != null ? store.sessions.find((entry) => entry.id === store.selectedSessionId) : undefined;
  const hasSession = !!openSession;
  // A chat or a plain folder has no repository: nothing for the Pull requests panel to show.
  const openProject = openSession ? store.projects.find((project) => canon(project.path) === canon(openSession.projectPath)) : undefined;
  const hasRepository = !!openSession && (!!openSession.branch || (!!openProject && openProject.kind !== "folder"));
  const prsReason = !hasSession ? PRS_NEED_SESSION : !hasRepository ? PRS_NEED_REPOSITORY : null;
  const prsReasonId = useId();
  const settingsBinding = useKeymap()["app.settings"][0];
  // A pointer click drops focus so the tooltip does not linger; the keyboard keeps it for the next Tab.
  const run = (action: () => void) => (event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.detail > 0) event.currentTarget.blur();
    action();
  };
  return (
    // The frame is the container, so the row inside it can tighten its own padding and gap at narrow widths.
    <div className="@container/sidebar-footer shrink-0 border-t border-hairline" data-sidebar-footer-frame>
    <div
      className="flex flex-nowrap items-center gap-1 overflow-hidden px-2 pb-2 pt-1.5 @max-[220px]/sidebar-footer:gap-0.5 @max-[220px]/sidebar-footer:px-1.5"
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
      <WithTooltip label={prsReason ?? "Pull requests"} shortcut={prsReason ? undefined : "panel.repository"} side="top">
        <Button
          variant="ghost"
          size="icon-sm"
          // aria-disabled rather than disabled: it stays focusable, so its tooltip says why it waits.
          className={cn(FOOTER_ICON, "aria-disabled:cursor-default aria-disabled:text-faint aria-disabled:hover:bg-transparent aria-disabled:hover:text-faint")}
          aria-label="Pull requests"
          aria-disabled={prsReason ? true : undefined}
          aria-describedby={prsReason ? prsReasonId : undefined}
          data-testid="sidebar-footer-prs"
          onClick={run(() => {
            if (!prsReason) showPanelTab("branch");
          })}
        >
          <GitPullRequest aria-hidden />
        </Button>
      </WithTooltip>
      {prsReason && <span id={prsReasonId} hidden>{prsReason}</span>}
      <WithTooltip label="Issues" shortcut="app.issues" side="top">
        <Button variant="ghost" size="icon-sm" className={FOOTER_ICON} aria-label="Issues" data-testid="sidebar-footer-issues" onClick={run(onOpenIssues)}>
          <CircleDot aria-hidden />
        </Button>
      </WithTooltip>
      <span aria-hidden className="min-w-0 flex-1" data-testid="sidebar-footer-spacer" />
      <UpdateButton compact />
      {/* The account menu (who is signed in, Log out), or Sign in, as one quiet icon at the far end. */}
      {/* Its wrapper is a flex box, so no line box makes it taller than the icon and lifts it off the row's centre. */}
      <div className="contents @max-[220px]/sidebar-footer:[&_button]:size-6 [&>div]:flex [&>div]:items-center">
        <AccountSidebarEntry onOpenAccount={onOpenAccount} compact />
      </div>
    </div>
    </div>
  );
}

/** What the list says when the sidebar's filter leaves nothing in it, and the way back to everything. */
export function FilteredEmpty({ text }: { text: string }) {
  return (
    <div className="px-3 py-6 text-center text-xs text-faint" data-testid="sidebar-filter-empty">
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
      <h2 className="min-w-0 truncate text-xs font-medium text-faint">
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
  const labelClass = mark && "text-xs font-medium text-muted-foreground transition-colors group-hover/row:text-foreground";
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
                !mark && "text-xs font-medium text-faint hover:text-muted-foreground",
              )}
            >
              {mark}
              {labelStart === null ? <span data-list-name className={cn("min-w-0 truncate", labelClass)}>{label}</span> : (
                // Too narrow for it all: the start is cut first, down to a few letters, then the note. A long address is cut at its own start.
                <span data-list-name className={cn("grid min-w-min shrink-[999] whitespace-pre", labelClass)} style={{ gridTemplateColumns: `minmax(${Math.min(labelStart.length, 4)}ch, max-content) max-content max-content` }}>
                  <span className="truncate">{labelStart}</span>
                  <span>{" · "}</span>
                  <span className="max-w-[8ch] truncate [direction:rtl]"><bdi dir="ltr">{labelEnd}</bdi></span>
                </span>
              )}
              {note && <span className={cn("min-w-0 max-w-[48%] truncate text-xs font-normal text-faint", labelStart === null && "shrink-0", yieldsToRowActions)}>{note}</span>}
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
      className={showPinnedHeader ? "mb-2" : "mb-2 border-b border-border-subtle/70 pb-1.5"}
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
function ProjectGroup({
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
  onNewSession: (place: { cwd: string } | { fromBranch: string }) => void;
}) {
  // Another session on a branch runs where that branch is checked out: the
  // project's checkout on it, else the worktree a conversation on it has
  // (the checkout list is not always loaded; a shared checkout may have
  // moved on since). One checked out nowhere (its worktree gone, the
  // checkout moved on) gets a new workspace branched from it instead.
  const newSessionOn = (branch: string, sessions: SessionEntry[]): NewSessionAction | null => {
    if (sessions.every((session) => session.worktreeRemoved)) return null;
    const checkout = workspaces.find((workspace) => workspace.branch === branch)?.path ?? sessions.find((session) => session.worktreeName && !session.worktreeRemoved)?.cwd;
    if (checkout) return { label: `New session on ${branch || "this branch"}`, run: () => onNewSession({ cwd: checkout }) };
    if (!branch) return null;
    return { label: `New workspace from ${branch}`, run: () => onNewSession({ fromBranch: branch }) };
  };
  // Branches whose checkout has its commits in the default branch, as git knows it here without a fetch.
  const merged = useMemo(() => new Set(workspaces.flatMap((workspace) => (branchMerged(workspace, group.sessions) ? [workspace.branch!] : []))), [workspaces, group.sessions]);
  // Branches still on the name drawn for their worktree: nobody named them, so their row goes by its conversation's title.
  // What the reader named each branch; a branch with a label goes by it, placeholder or not.
  const labels = group.project?.branchLabels ?? {};
  // The project's own checkout is never a placeholder, whatever its branch is called.
  const mainBranch = workspaces.find((workspace) => workspace.isMain)?.branch ?? null;
  const newSessionKeys = useShortcutKeys("app.newSession");
  const startFromKeys = useShortcutKeys("app.startFrom");
  // Told from the branch's name alone, so a row is drawn by its final name from the first paint, not once the checkouts load.
  const placeholders = useMemo(
    () => new Set(Object.values(group.branches).filter((branch) => branch && branch !== mainBranch && isPlaceholderBranch(branch) && !group.project?.branchLabels?.[branch])),
    [group.branches, mainBranch, group.project?.branchLabels],
  );
  // The branch whose Rename dialog is open. The project's own checkout keeps its branch; its label can still change.
  const [renaming, setRenaming] = useState<string | null>(null);
  // On a detached HEAD there is no branch to rename: Rename branch… says so, and offers to make one at the commit (PRO-295).
  // The row's branch reads "detached at 1a2b3c4" then (or nothing): it is the checkout that says there is no branch.
  const detachedCheckout = (session: SessionEntry, branch: string) => detachedCheckoutIn(workspaces, session, branch);
  // A detached row is one checkout's (see `branches` below), so any live session in it names that checkout: the open
  // one first, else the next that still is, not just the first, which may be gone (PRO-367).
  const detachedAt = (branch: string, sessions: SessionEntry[]) => {
    const selected = sessions.find((entry) => entry.id === selectedId);
    for (const session of selected ? [selected, ...sessions.filter((entry) => entry !== selected)] : sessions) {
      const checkout = detachedCheckout(session, branch);
      if (checkout) return { cwd: checkout.path, head: checkout.head, title: conversationTitle(session) || null };
    }
    return null;
  };
  const renameBranch = (branch: string, sessions: SessionEntry[]) => {
    if (!group.project || group.project.kind === "folder") return null;
    const detached = detachedAt(branch, sessions);
    if (detached) return () => void showDetachedRename({ projectPath: group.path, ...detached });
    return branch ? () => setRenaming(branch) : null;
  };
  const nav = useSessionStore();
  const sort = useSidebarSortable(canon(group.path));
  const overviewOpen = nav.view === "project" && !!nav.selectedProject && canon(nav.selectedProject) === canon(group.path);
  // The project folds its branches away by the chevron at its row's end, shown on hover and always while folded.
  const [expanded, toggle] = useFold(`project:${canon(group.path)}`, true);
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
  const nested = useMemo(() => (orchestrating ? nestWorkers(group.sessions, runs) : { top: group.sessions, workersOf: {} }), [orchestrating, group.sessions, runs]);
  const families = useMemo<RunFamilies>(() => ({ workersOf: nested.workersOf, runs }), [nested.workersOf, runs]);
  // One row per branch, newest work first; the conversations come in that order already.
  const branches = useMemo(() => projectBranchRows(group, nested.top, workspaces), [group, nested.top, workspaces]);
  // Conversations whose workspace was removed stay out of the project's live list (#696)
  // and are hidden from the project sidebar.
  const live = branches.filter((entry) => !entry.key.startsWith("removed:"));
  const projectKey = canon(group.path);
  const [showAllRows, setShowAllRows] = useState(() => expandedProjectRows.has(projectKey));
  const expandAllRows = () => {
    markProjectRowsExpanded(projectKey);
    setShowAllRows(true);
  };
  const selectedInOverflow = useMemo(
    () =>
      live
        .slice(PROJECT_VISIBLE_LIMIT)
        .some((entry) => entry.sessions.some((s) => s.id === selectedId || familyHolds(nested.workersOf, s.id, selectedId))),
    [live, selectedId, nested.workersOf],
  );
  const collapsedOverflow = !filtered && !showAllRows && !selectedInOverflow && live.length > PROJECT_VISIBLE_LIMIT;
  const shown = collapsedOverflow ? live.slice(0, PROJECT_VISIBLE_LIMIT) : live;
  const hiddenRowCount = live.length - shown.length;
  const sortBranch = ({ key, branch, sessions }: { key: string; branch: string; sessions: SessionEntry[] }) => {
    if (key.startsWith("quick:")) return { id: `branch:${key}`, name: conversationTitle(sessions[0]), members: [sessions[0].id] };
    const tabbed = asTabs ? sessions.filter((session) => session.tabs.length > 0) : sessions;
    const represented = tabbed.length ? tabbed : sessions;
    const current = represented.find((session) => session.id === selectedId) ?? represented[0];
    const byTitle = (sessions.length === 1 || asTabs) && !current.worktreeRemoved && placeholders.has(branch);
    return { id: `branch:${key}`, name: byTitle ? conversationTitle(current) : labels[branch] ?? (branch || "No branch"), members: sessions.map((session) => session.id) };
  };
  const branchRow = (key: string, branch: string, sessions: SessionEntry[], sortId = `branch:${key}`) => (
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
      onNewSession={newSessionOn(branch, sessions)}
      label={labels[branch]}
      onRenameBranch={renameBranch(branch, sessions)}
      linkTo={null}
    />
  );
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
  const row = ({ key, branch, sessions }: { key: string; branch: string; sessions: SessionEntry[] }) =>
    key.startsWith("quick:") ? (
      <ConversationRow key={key} sortId={`branch:${key}`} session={sessions[0]} selected={sessions[0].id === selectedId} branch={branch || null} label={labels[branch]} linkTo={null} />
    ) : sessions.length === 1 || asTabs ? (
      tabsRows(key, branch, sessions)
    ) : (
      <BranchRow
        key={key}
        sortId={`branch:${key}`}
        path={group.path}
        branch={branch}
        foldKey={key.startsWith("branch:") ? branch : key}
        label={labels[branch]}
        sessions={sessions}
        selectedId={selectedId}
        opened={filtered || (tabbedBranch && picking)}
        merged={!sessions[0].worktreeRemoved && merged.has(branch)}
        onNewSession={newSessionOn(branch, sessions)}
        onRename={renameBranch(branch, sessions)}
      />
    );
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
            <span className={cn("min-w-0 flex-1 truncate text-sm font-normal transition-colors", openOverviewOnClick && overviewOpen ? "text-foreground" : "text-muted-foreground group-hover/row:text-foreground")}>{group.name}</span>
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
        {pipelineOpen && group.project && <IssuePipelineSettingsDialog project={group.project} open onOpenChange={setPipelineOpen} />}
        {sharedMemoryOpen && (
          <ProjectSharedMemoryDialog
            open={sharedMemoryOpen}
            onOpenChange={setSharedMemoryOpen}
            projectPath={group.path}
            projectName={group.name}
          />
        )}
      </DropdownMenu>
      {/* The branches slide open and closed: a grid row that grows from nothing to its content's height, which a height alone cannot animate. */}
      <FoldBody open={open} testId="project-branches">
      {/* Rows are inset and rounded; their content is indented by `--indent` under the project's name. */}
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
              className="flex h-8 w-full min-w-0 items-center rounded-lg pl-[calc(1rem+var(--indent,0px))] pr-2 text-left text-sm text-faint outline-none transition-colors hover:bg-surface-hover hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
            >
              Show {hiddenRowCount} More
            </button>
          </li>
        )}
        {live.length === 0 && (
          <li className="flex h-8 items-center pr-2 pl-[calc(0.5rem+var(--indent,0px))] text-sm text-faint">{hasSections ? "No sessions in the main list" : "No sessions yet"}</li>
        )}
      </ul>
      </RunFamiliesContext.Provider>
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
}

/**
 * The conversations of workspaces that were removed (#696): kept, and read and resumed from here (a message resumes
 * one in its project's folder), but out of the live list. Folded until opened, and open while it holds the open
 * conversation or a filter is on. `children` are list items.
 */
export function RemovedWorkspaces({ id, count, opened, children }: { id: string; count: number; opened: boolean; children: ReactNode }) {
  const [open, toggle] = useFold(`removed-workspaces:${id}`, false);
  const expanded = open || opened;
  return (
    <li data-testid="removed-workspaces">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={expanded}
        title="Their workspaces were removed. The conversations are kept, and a message resumes one in its project's folder."
        className="flex h-8 w-full min-w-0 items-center gap-1.5 rounded-lg pr-2 pl-[calc(0.5rem+var(--indent,0px))] text-sm text-faint outline-none hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <span className="min-w-0 truncate">Removed workspaces ({count})</span>
        <ChevronDown className={cn("size-3.5 shrink-0 transition-transform", !expanded && "-rotate-90")} />
      </button>
      <FoldBody open={expanded}><ul className="flex flex-col">{children}</ul></FoldBody>
    </li>
  );
}

/**
 * A project's archived conversations, or the chats', while Show archived is on (#718): kept whole, out of the live
 * list. Open until the reader folds it, and open whatever its fold while it holds the open conversation. A row's
 * Unarchive, or a message to it, puts it back. `children` are list items.
 */
export function ArchivedSessions({ id, count, opened, children }: { id: string; count: number; opened: boolean; children: ReactNode }) {
  const [open, toggle] = useFold(`archived-sessions:${id}`, true);
  const expanded = open || opened;
  return (
    <li data-testid="archived-sessions">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={expanded}
        title="Archived: out of the list and kept whole. Unarchive puts one back, and so does a message to it."
        className="flex h-8 w-full min-w-0 items-center gap-1.5 rounded-lg pr-2 pl-[calc(0.5rem+var(--indent,0px))] text-sm text-faint outline-none hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <Archive className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">Archived ({count})</span>
        <ChevronDown className={cn("size-3.5 shrink-0 transition-transform", !expanded && "-rotate-90")} />
      </button>
      <FoldBody open={expanded}><ul className="flex flex-col">{children}</ul></FoldBody>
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
function BranchRow({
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
          <span className="min-w-0 flex-1 truncate text-sm">{named ?? (branch || "No branch")}</span>
          {removed && <span className="shrink-0 text-xs text-faint">removed</span>}
          <span className={cn("shrink-0 font-mono text-xs tabular-nums text-faint", yieldsToRowActions)}>{sessions.length}</span>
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
}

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
        className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs text-faint outline-none transition-colors hover:bg-surface-hover hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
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
              <span className="min-w-0 flex-1 truncate text-xs">{project.name}</span>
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
      className="mt-1 flex h-8 w-full items-center gap-2.5 rounded-control px-2.5 text-left text-xs text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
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
  /** Start another session on the row's branch (nested under More >). */
  onNewSession?: NewSessionAction | null;
  /** The sessions the row stands for, which Select picks for the bulk bar. */
  ids?: string[];
  linkTo?: ConversationLinkActions | null;
  /** A bot's home chat (PRO-521): its standing chat is renamed like any session, but not archived or deleted from its row. */
  standing?: boolean;
};

/** One grouped 3-section action menu for a conversation's ⋮, right-click and keyboard menus. */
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
  const [error, setError] = useState<string | null>(null);
  const project = useMemo(() => {
    const targetPath = canon(session.link?.path ?? session.projectPath);
    return store.projects.find((entry) => canon(entry.path) === targetPath) ?? null;
  }, [store.projects, session.link?.path, session.projectPath]);
  const projectName = project?.name ?? null;
  const activeTabId = session.activeTab ?? session.tabs[0]?.id ?? null;
  const runningTabs = session.tabs.filter((tab) => tab.status === "in_progress" || tab.status === "waiting");
  const isRunning = runningTabs.length > 0;
  const pinShortcut = isMac ? ["⌥", "⌘", "P"] : ["Ctrl", "Alt", "P"];
  const archiveShortcut = archiveKeys.length ? archiveKeys : (isMac ? ["⌥", "⌘", "A"] : ["Ctrl", "Alt", "A"]);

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
      {/* Group 1: Rename, Pin This Conversation, Pin Entire Project, Mark Unread */}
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
        <Pin />
        <span className="min-w-0 flex-1 truncate">{session.pinned ? "Unpin This Conversation" : "Pin This Conversation"}</span>
        <MenuShortcut keys={pinShortcut} />
      </Item>
      {project && (
        <Item
          onSelect={() => void updateProject(project.path, { pinned: !project.pinned }).catch(reportError(`Couldn't ${project.pinned ? "unpin" : "pin"} “${project.name}”`))}
        >
          <Pin />
          <span className="min-w-0 flex-1 truncate">{project.pinned ? "Unpin Entire Project" : "Pin Entire Project"}</span>
        </Item>
      )}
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
          <CommentDot /> {unread ? "Mark Read" : "Mark Unread"}
        </Item>
      )}
      {error && <span role="alert" className="block px-2 text-xs text-destructive">{error}</span>}

      <Separator />

      {/* Group 2: Copy >, Fork >, Split >, More > */}
      <Sub>
        <SubTrigger>
          <Copy /> Copy
        </SubTrigger>
        <SubContent className="w-48 rounded-xl p-1.5">
          <Item onSelect={() => copy(title, `the name of “${title}”`)}>
            Conversation Name
          </Item>
          <Item onSelect={() => copy(session.id, `the ID of “${title}”`)}>
            Conversation ID
          </Item>
          {projectName && (
            <Item onSelect={() => copy(projectName, `the project name “${projectName}”`)}>
              Project Name
            </Item>
          )}
          <Item onSelect={() => void copyShareLink(session.id).catch(reportError(`Couldn't copy a link to “${title}”`))}>
            <Link /> Copy link
          </Item>
        </SubContent>
      </Sub>

      <Sub>
        <SubTrigger disabled={!activeTabId}>
          <GitFork /> Fork
        </SubTrigger>
        <SubContent className="w-48 rounded-xl p-1.5">
          <Item
            disabled={!activeTabId}
            onSelect={() => activeTabId && void forkSession(session.id, activeTabId).catch(reportError(`Couldn't fork “${title}”`))}
          >
            <GitFork /> Fork to New Session
          </Item>
        </SubContent>
      </Sub>

      <Sub>
        <SubTrigger>
          <Columns2 /> Split
        </SubTrigger>
        <SubContent className="w-52 rounded-xl p-1.5">
          <Item
            onSelect={() => {
              selectSession(session.id);
              openWorkspaceSplitPane(session.cwd, { direction: "horizontal", newKind: "chat", initialTitle: title, newTitle: "Chat" });
            }}
          >
            <Columns2 /> Split Right
          </Item>
          <Item
            onSelect={() => {
              selectSession(session.id);
              openWorkspaceSplitPane(session.cwd, { direction: "vertical", newKind: "chat", initialTitle: title, newTitle: "Chat" });
            }}
          >
            <Rows2 /> Split Down
          </Item>
          {session.tabs.length > 0 && (
            <Item onSelect={() => void showFloatingWindow(session.id, session.activeTab).catch(reportError(`Couldn't open “${title}” in a floating window`))}>
              <PictureInPicture2 /> Floating Window
            </Item>
          )}
        </SubContent>
      </Sub>

      <Sub>
        <SubTrigger>
          <EllipsisVertical /> More
        </SubTrigger>
        <SubContent className="w-56 rounded-xl p-1.5">
          <MoveToLocalSectionItems sessionIds={ids} home={projectName ?? undefined} contextMenu={contextMenu} />
          {onNewSession && (
            <Item onSelect={onNewSession.run}>
              <Plus /> {onNewSession.label}
            </Item>
          )}
          {linkTo && (
            <Sub>
              <SubTrigger>
                <FolderInput /> Link to a project
              </SubTrigger>
              <SubContent className="w-60 rounded-xl p-1.5">
                {linkTo.projects.map((candidate) =>
                  candidate.kind === "folder" ? (
                    <Item key={candidate.path} onSelect={() => linkTo.onMove(candidate, false)}>
                      <ProjectGlyph project={candidate} /> <span className="truncate">{candidate.name}</span>
                    </Item>
                  ) : (
                    <Sub key={candidate.path}>
                      <SubTrigger>
                        <ProjectGlyph project={candidate} /> <span className="truncate">{candidate.name}</span>
                      </SubTrigger>
                      <SubContent className="rounded-xl p-1.5">
                        <Item onSelect={() => linkTo.onMove(candidate, true)}>
                          <GitBranch /> On a new branch (worktree)
                        </Item>
                        <Item onSelect={() => linkTo.onMove(candidate, false)}>
                          <FolderOpen /> In its main checkout
                        </Item>
                      </SubContent>
                    </Sub>
                  ),
                )}
                {linkTo.projects.length > 0 && <Separator />}
                <Item onSelect={() => linkTo.onAddProject(false)}>
                  <FolderPlus /> Choose a folder…
                </Item>
                <Item onSelect={() => linkTo.onAddProject(true)}>
                  <GitBranch /> Choose a repo, new branch…
                </Item>
              </SubContent>
            </Sub>
          )}
          <Sub>
            <SubTrigger>
              <ExternalLink /> Open in
            </SubTrigger>
            <SubContent className="w-56 rounded-xl p-1.5">
              <Item onSelect={() => void Promise.resolve().then(() => revealItemInDir(session.cwd)).catch(reportError(`Couldn't reveal “${title}” in ${fileManager}`))}>
                <FolderOpen /> {fileManager}
              </Item>
              {session.tabs.length > 0 && (
                <Item onSelect={() => void showFloatingWindow(session.id, session.activeTab).catch(reportError(`Couldn't open “${title}” in a floating window`))}>
                  <PictureInPicture2 /> Floating window
                </Item>
              )}
              <Separator />
              <Item onSelect={() => copy(session.cwd, `the path of “${title}”`)}>
                <Copy /> Copy path
              </Item>
              {branch && (
                <Item onSelect={() => copy(branch, `the branch name “${branch}”`)}>
                  <GitBranch /> Copy branch name
                </Item>
              )}
            </SubContent>
          </Sub>
          {renameBranch && (
            <Item onSelect={renameBranch}>
              <GitBranch /> Rename branch…
            </Item>
          )}
          <Item onSelect={() => openSessionShare(session.id)}>
            <Share2 /> Share session…
          </Item>
          {!isQuickChat(session) && (
            <Sub>
              <SubTrigger>
                <CircleDot /> Issue and pull request
              </SubTrigger>
              <SubContent className="w-60 rounded-xl p-1.5">
                <IssueItems session={session} />
              </SubContent>
            </Sub>
          )}
          {(session.worktreeRemoved || !!session.worktreeName) && <Separator />}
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
        </SubContent>
      </Sub>

      {/* Group 3: Stop (when active), Archive, Delete */}
      {(!standing || isRunning) && <Separator />}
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
          <MenuShortcut keys={archiveShortcut} />
        </Item>
      )}
      {!standing && (
        <Item destructive onSelect={() => void confirmDeleteSession(session)}>
          <Trash2 /> Delete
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
  return <ContextMenuContent className="w-60 rounded-xl p-1.5" onKeyDown={rowMenuKeys} onCloseAutoFocus={keepFocusForNameField}><ConversationMenuItems {...props} contextMenu /></ContextMenuContent>;
}

/**
 * A session's row (02.04): its status mark, its title in the UI font, then its PR, line counts or age. A row
 * standing for a branch is still named by its session's title; the branch is in its tooltip and menu.
 */
export function ConversationRow({
  session,
  sortId = session.id,
  peers = [session],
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
  botBadge = null,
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
  /** Compact bot-name badge + source icon when a bot session appears inside unified StatusGroups (SuperDesign 45.09). */
  botBadge?: { name: string; roleTemplateId: string; source: BotSessionSource } | null;
}) {
  const sort = useSidebarSortable(sortId);
  const visibility = useSidebarVisibility();
  const prefs = usePrefs();
  const quickJump = useContext(QuickJumpContext);
  const { selectedSessionId, workspaces, projects, chatsPath, harnesses } = useSessionStore();
  // A lead (PRO-281): its workers nest under it and fold with it; folded, their marks come up to its row. A lead
  // its coordinator started is one of its coordinator's rows and a lead too, with its own workers (PRO-364).
  const { workersOf } = useContext(RunFamiliesContext);
  const family = useLeadFamily(session, inArchive ? NO_PEERS : peers);
  const summary = useLeadSummary(family);
  // Only a run's lead has the run's glyph and summary; a session that only started the ones under it has a quieter mark (PRO-337).
  const runLead = leadsRun(family);
  const [leadOpen, toggleLead] = useFold(`lead:${session.id}`, true);
  const leadExpanded = !!family && (leadOpen || peers.some((peer) => familyHolds(workersOf, peer.id, selectedSessionId)));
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
  const showingDiffStats = visibility.showRowExtras && hasRowDiffStats(peers, workspaces, rowStatus);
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
        : (rowStatus.icon === "failing" && (rowStatus.pr != null || prInfo != null)) || (prInfo?.state === "OPEN" && (prInfo.checks === "FAILURE" || prInfo.checks === "ERROR"))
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
      className="inline-flex h-5 shrink-0 items-center justify-center rounded-md bg-veil-raised px-1.5 font-sans text-2xs font-medium text-muted-foreground tabular-nums hairline"
    >
      {isMac ? "⌘" : "Ctrl+"}{jumpSlot}
    </kbd>
  ) : runLead && summary ? <LeadTrailing family={family} folded={folded} summary={summary} fallback={<SessionRowExtras sessions={peers} selected={selected} status={rowStatus} at={conversationTime(session)} mode={extrasMode} />} />
    : worker ? <WorkerTier piece={piece} found={found} session={session} />
    : <SessionRowExtras sessions={peers} selected={selected} status={rowStatus} at={conversationTime(session)} mode={extrasMode} />;
  // Unread is the title in the foreground colour and this dot, never bold: bold widens the text and re-truncates it.
  const unreadDot = unread ? <UnreadDot className={yieldsToRowActions} /> : null;
  // Without marks or pills, one quiet pinwheel says the row works, needs you or failed.
  const calmDot = calmMark && quietSignal?.state !== "offline" ? (() => {
    const pinwheelState = pinwheelForStatus(rowStatus) ?? TONE_PINWHEEL[calmMark.tone];
    return (
      <span
        aria-hidden
        title={calmMark.tone === "waiting" ? "Needs you" : calmMark.tone === "error" ? "Error" : "Working"}
        data-testid="row-status-dot"
        data-status-tone={calmMark.tone}
        className={cn("inline-flex shrink-0", yieldsToRowActions)}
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
  const subline = shape === "two" ? (() => {
    const link = conversationLink(session, projects, chatsPath ? canon(chatsPath) : null, workspaces);
    return [link?.name, link?.branch ?? session.branch].filter(Boolean).join(" · ");
  })() : "";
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
            "relative flex items-center gap-2 rounded-lg pl-[calc(1rem+var(--indent,0px))] pr-2 transition-colors duration-150",
            shape === "two" ? "h-11.5" : "min-h-8 py-1",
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
              aria-label={leadExpanded ? `Fold the workers of ${title}` : `Unfold the workers of ${title}`}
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
              <span id={statusDescriptionId} hidden>{unread && <span data-row-unread>Unread. </span>}{statusText(rowStatus)}{runLead && summary?.needs.length ? `. Waiting on you: ${summary.needs.map((need) => need.text).join("; ")}` : ""}</span>
              {session.pinned && (!inPinned || !visibility.showPinnedHeader) && <Pin aria-label="Pinned" className="size-3 shrink-0 text-faint" />}
              <span data-row-title data-unread={unread ? "true" : undefined} className={cn("min-w-0 flex-1 truncate", worker ? "text-xs" : "text-sm", earlierTry && "text-muted-foreground", unread && "text-foreground")}>{title}</span>
              {/* An idle row stays one line, so what a second line would say follows its title, giving way to it. */}
              {suffix && <span data-testid="row-suffix" className="flex max-w-[45%] shrink-0 items-center text-xs text-faint">{suffix}</span>}
              {!shape && unreadDot}
              {botBadge && (
                <span
                  data-testid="row-bot-badge"
                  data-bot-source={botBadge.source}
                  title={`${botBadge.name} · ${botSourceLabel(botBadge.source)}`}
                  className={cn(
                    "inline-flex max-w-[110px] shrink-0 items-center gap-1 rounded-full bg-surface-subtle px-1.5 py-0.5 text-2xs font-medium text-muted-foreground ring-1 ring-inset ring-hairline",
                    yieldsToRowActions,
                  )}
                >
                  <BotSourceIcon source={botBadge.source} className="size-2.5 shrink-0" />
                  <span className="truncate">{botBadge.name}</span>
                </span>
              )}
              {worker && <TryMark found={found} />}
              {family && !runLead && <StarterMark />}
              {statusPill && (
                <span
                  aria-hidden
                  data-testid="row-status-pill"
                  data-status-tone={statusPill.tone}
                  className={cn("tx-status-pill shrink-0 text-xs", statusPill.className, yieldsToRowActions)}
                >
                  {statusPill.label}
                </span>
              )}
              {!shape && calmDot}
              {quietSignal && (quietSignal.state === "offline" || !calmMark) && (
                <span data-testid="row-status-signal" data-signal={quietSignal.state} className={cn("inline-flex shrink-0 items-center gap-1.5", yieldsToRowActions)}>
                  <RowSignal signal={quietSignal} />
                </span>
              )}
              {removed && <span className={cn("tx-status-pill tx-pill-neutral shrink-0 text-xs", yieldsToRowActions)}>removed</span>}
              {session.archived && !inArchive && <span className={cn("tx-status-pill tx-pill-neutral shrink-0 text-xs", yieldsToRowActions)}>archived</span>}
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
              {shape === "two" ? null : shape ? slotted : trailing}
            </span>
            {/* The second line: where it is, or, with draft previews on, the unsent draft in its place (the height stays). */}
            {shape === "two" && (visibility.showDraftPreview && draft
              ? <span className="col-start-1 flex h-4 w-full min-w-0 items-center"><DraftPreview text={draft} /></span>
              : <span data-testid="row-subline" className="col-start-1 h-4 w-full min-w-0 truncate text-xs leading-4 text-muted-foreground">{subline}</span>)}
            {shape === "two" && slotted}
            {!shape && worktreeSubtitle && (
              <span data-testid="row-worktree-subtitle" className="flex w-full min-w-0 items-center gap-1 text-xs text-faint">
                <GitBranch aria-hidden className="size-3 shrink-0 opacity-75" />
                <span className="min-w-0 truncate">{worktreeSubtitle}</span>
              </span>
            )}
            {!shape && visibility.showDraftPreview && <DraftPreview text={draft} />}
          </button>)}
          {/* In the status and list layouts the actions take the fixed slot the time sits in. */}
          <RowActions open={menu.open} className={shape ? "right-2" : undefined}>
            {!session.bot?.home && <ArchiveRowButton session={session} title={title} />}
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
        <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-60 rounded-xl p-1.5" onKeyDown={rowMenuKeys} onCloseAutoFocus={keepFocusForNameField}>
          <ConversationMenuItems session={session} branch={branch ?? session.branch ?? null} rename={rename} renameBranch={onRenameBranch} onNewSession={onNewSession} ids={ids} linkTo={linkTo} standing={!!session.bot?.home} />
        </DropdownMenuContent>
      </AsyncDropdownMenu>
      {family && leadExpanded && family.rows.length > 0 && (
        <ul aria-label={`Workers of ${title}`} data-testid="lead-workers" className="flex flex-col [--lead-indent:var(--own-indent,0px)] [--indent:calc(var(--own-indent,0px)+16px)]">
          {family.rows.map((row) => row.kind === "worker"
            ? <ConversationRow key={row.session.id} session={row.session} selected={row.session.id === selectedSessionId} branch={null} linkTo={null} worker />
            : <QueuedPieceRow key={`queued:${row.piece.id}`} piece={row.piece} run={family.run!} />)}
        </ul>
      )}
    </li>
  );

  function withLeadHover(button: ReactElement) {
    if (folded && runLead && summary) return <LeadHoverCard family={family} summary={summary} title={title}>{button}</LeadHoverCard>;
    // Every other row's card: its full title, project, where it runs, branch, agent and status (read when it opens).
    const facts = () => sessionCardFacts(session, {
      link: conversationLink(session, projects, chatsPath ? canon(chatsPath) : null, workspaces),
      harnesses,
      status: rowStatus.label,
      unread,
    });
    return <SessionHoverCard title={title} facts={facts} notes={[location, helper].filter((note): note is string => !!note)}>{button}</SessionHoverCard>;
  }
}
const NO_PEERS: SessionEntry[] = [];

const TONE_PINWHEEL = { working: "working", waiting: "needs-you", error: "failed" } as const satisfies Record<string, PinwheelState>;
