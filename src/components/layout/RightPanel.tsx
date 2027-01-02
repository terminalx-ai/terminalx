import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Bot,
  FileCode2,
  FileDiff,
  FolderTree,
  GitPullRequest,
  Globe,
  Maximize2,
  MessageCircleQuestion,
  Minimize2,
  Monitor,
  Network,
  PanelRightFilled,
  Plug,
  Plus,
  Puzzle,
  ScrollText,
  Smartphone,
  Sparkles,
  SquareTerminal,
  TriangleAlert,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { HEADER_ICON_BUTTON } from "./HeaderChrome";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/menu";
import { Segmented } from "@/components/ui/controls";
import { OnyxSelect } from "@/components/ui/select";
import { TerminalDock } from "@/components/terminal/TerminalDock";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { useShortcut } from "@/lib/hotkeys";
import { keycaps, type ShortcutId } from "@/lib/shortcuts";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { useReducedMotion } from "@/lib/reducedMotion";
import { ChangesPanel } from "@/components/changes/ChangesPanel";
import type { InlineDiffComment } from "@/lib/diffReview";
import type { ImageRegionAnnotation } from "@/lib/imageAnnotations";
import { appendToDraftAndFocus } from "@/lib/drafts";
import { BranchTab } from "@/components/changes/BranchTab";
import { FileTree } from "@/components/files/FileTree";
import { FileTypeIcon } from "@/components/files/FileTypeIcon";
import { ComputerPanel } from "@/components/computer/ComputerPanel";
import { BrowserPanel } from "@/components/browser/BrowserPanel";
import { SimulatorPanel } from "@/components/simulator/SimulatorPanel";
import { isArtifactPreviewUrl } from "@/lib/remoteDevProxy";
import { LiveSwarmBoard } from "@/components/orchestration/LiveSwarmBoard";
import {
  refreshSessionSwarms,
  resolveEffectiveSwarmId,
  useActiveSwarmSelection,
  useSessionSwarmInfo,
} from "@/lib/swarmCommand";
import { getSwarmSnapshot, type SwarmRpcClient, type SwarmTransportTarget } from "@/lib/swarmClient";
import { setupActive, useWorkspaceSetup } from "@/lib/workspaceSetup";
import { normalizeHandle, type SwarmWorker } from "@/lib/swarmBoard";
import { showSwarmAgent } from "@/lib/swarmBoardMemory";
import { closeReview, confirmEndShells } from "@/lib/tabActions";
import { openWorkerChat } from "@/lib/workerChat";
import { openWorkspaceDelete, openWorkspaceRemove } from "@/lib/dialogs";
import { api, type PullRequest } from "@/lib/api";
import { openBrowserPage } from "@/lib/browser";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { isMac, isWindows } from "@/lib/platform";
import { localGitSource, type GitSource } from "@/lib/gitSource";
import { noteChangesCount, useChangesCount, useChangesRead, useChecksMark } from "@/lib/panelMarks";
import { requestUncommittedScope } from "@/lib/onDemandReview";
import {
  closeEditor,
  getEditors,
  isPanelEditor,
  isPanelTabEntry,
  isReviewEditor,
  openPanelFile,
  openArtifactTab,
  setActiveEditor,
  setLastFocused,
  setPaneCollapsed,
  useEditors,
  type PanelTabEntry,
} from "@/lib/editors";
import { useFileTabShortcuts } from "@/components/editor/useFileTabShortcuts";
import { isFailingCheck } from "@/lib/checks";
import { tabPanelId } from "@/lib/sessionTabIds";
import { useOverviewPullRequests } from "@/lib/useOverviewPullRequests";
import { useLocalArtifacts } from "@/lib/localArtifacts";
import {
  extractOverviewArtifacts,
  extractOverviewBackgroundTasks,
  extractOverviewGoals,
  extractOverviewSubagents,
  extractOverviewUploads,
  getOverviewTranscript,
} from "@/lib/rightPanelOverview";
import { closeTerminal, dockPanes, getTerminalState, openDockTerminal, useTerminals } from "@/lib/terminal";
import { reportError, showError } from "@/lib/errorToasts";
import {
  RightPanelNewTabHub,
  RightPanelPluginsTab,
  RightPanelSideQuestionTab,
  RightPanelSubagentTab,
  type RightPanelBackgroundTask,
  type RightPanelHubTabId,
  type RightPanelModifiedFile,
  type RightPanelPullRequestSummary,
} from "./RightPanelNewTabHub";
import { pathInFileRoot, type FileSource } from "@/lib/workspaceFiles";
import type { RemovableWorkspace } from "@/lib/workspaceRemoval";
import type { AgentEvent } from "@/types/events";
import type { WorkStatus } from "@/types/session";
import { onPanelBackgroundTask, onPanelFile, onPanelOverview, onPanelTab, onPanelTerminal, panelItemClosed, rememberPanelTab, rememberedPanelTab, showPanelTab, takePanelBackgroundTask, takePanelDock, takePanelFile, takePanelTab, takePanelTerminal, type PanelTab } from "@/lib/panelTab";
import { RightPanelBackgroundTaskTab, useBackgroundTaskKillState } from "@/components/session/BackgroundTaskOutputView";
import { onPrLinksChanged } from "@/lib/prLinks";
import { WindowControls } from "./WindowControls";
import { ArtifactsTab } from "@/components/teamArtifacts/ArtifactsTab";
import { LocalArtifactsTab } from "@/components/artifacts/LocalArtifactsTab";
import { useAccount } from "@/lib/account";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { isOptimisticSessionId, stableSessionKey } from "@/lib/optimisticSession";
import { fetchWorkStatus, peekWorkStatus } from "@/lib/startupCache";
import { teamArtifactOrg } from "@/lib/teamArtifacts";

export type { PanelTab };
export const PANEL_MIN = 300;
export const PANEL_MAX = 760;
export const PANEL_DEFAULT = 400;
/** From here a Windows tab row has room for the label as well as two tabs. */
const TARGET_LABEL_MIN_WIDTH = 520;
const PANEL_MIN_NARROW = 200;
/**
 * The narrowest panel, in the smallest window. Where the app draws the window's own buttons, the row ends with them and
 * has no room for all the rest: Close must stay whole, so Maximize panel goes, the tabs show their icons alone (their
 * names stay in the tooltip and for a screen reader), and the window's buttons stand closer.
 */
const drawsWindowButtons = !isMac;
const LABEL_YIELDS = drawsWindowButtons ? "@max-[260px]/panel-header:sr-only" : undefined;
const MAXIMIZE_YIELDS = drawsWindowButtons && "@max-[260px]/panel-header:hidden";
const WINDOW_BUTTONS_CLOSE_UP = drawsWindowButtons && "@max-[260px]/panel-header:[&_[data-testid=window-controls]>span]:hidden @max-[260px]/panel-header:[&_[data-testid=window-controls]_button]:w-7";
const MIN_MAIN_WIDTH = 320;
const KEY_STEP = 16;
const KEY_STEP_LARGE = 40;

/**
 * Tracks whether this app launch has already normalized any stale persisted
 * `panelTerminalOpen: true` preference on initial mount. Once normalized, any
 * subsequent `panelTerminalOpen: true` (including remounting RightPanel via
 * "Move to dock") is treated as an intentional in-session user action.
 */
let normalizedInitialDockPref = false;

/**
 * Module-level per-session persistence for right-panel terminal tab IDs and active
 * file/terminal tab so unmounting RightPanel (closing/reopening the panel or switching
 * sessions via AppShell's session-keyed tree) never orphans live right-panel PTYs or
 * drops the active file/terminal view.
 */
const persistedPanelTerminalIdsBySession = new Map<string, string[]>();
const persistedActiveAuxTabBySession = new Map<string, AuxPanelTab | null>();
/** The scopes this panel has been drawn for since launch: the first time, it opens on the review that was last on screen. */
const shownScopes = new Set<string>();

function savePersistedTerminalIds(sessionId: string | undefined, ids: string[]): void {
  if (!sessionId) return;
  if (ids.length === 0) persistedPanelTerminalIdsBySession.delete(sessionId);
  else persistedPanelTerminalIdsBySession.set(sessionId, ids);
}

/** Reset one-shot cold-boot dock normalization and persisted panel tab maps (for unit tests). */
export function resetRightPanelDockInit(): void {
  normalizedInitialDockPref = false;
  persistedPanelTerminalIdsBySession.clear();
  persistedActiveAuxTabBySession.clear();
  shownScopes.clear();
}

/** The room the left sidebar takes: its presence wrapper, whose width eases as the sidebar comes and goes. */
function sidebarSpace(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const sidebar = document.querySelector<HTMLElement>("[data-sidebar]");
  return sidebar?.parentElement?.closest<HTMLElement>('[data-side="left"]') ?? sidebar;
}

function readSidebarWidth(): number {
  const sidebar = sidebarSpace();
  if (!sidebar) return 0;
  const rectWidth = sidebar.getBoundingClientRect().width;
  if (rectWidth > 0) return Math.round(rectWidth);
  const cssWidth = Number.parseInt(document.documentElement.style.getPropertyValue("--sidebar-w"), 10);
  return Number.isFinite(cssWidth) && cssWidth > 0 ? cssWidth : 200;
}

export function panelBounds(
  viewportWidth = typeof window === "undefined" ? 0 : window.innerWidth,
  sidebarWidth = readSidebarWidth(),
  { maximized = false }: { maximized?: boolean } = {},
) {
  if (viewportWidth <= 0) return { min: PANEL_MIN, max: PANEL_MAX };
  const viewportCap = Math.round(viewportWidth);
  // Maximized, the panel takes the whole workspace beside the sidebar: no split cap, no chat strip kept.
  if (maximized) {
    const min = Math.min(PANEL_MIN, viewportCap);
    return { min, max: Math.max(min, Math.min(viewportCap, Math.round(viewportWidth - sidebarWidth))) };
  }
  const available = Math.round(viewportWidth - MIN_MAIN_WIDTH - sidebarWidth);
  const min = available < PANEL_MIN
    ? Math.min(viewportCap, Math.max(PANEL_MIN_NARROW, Math.min(PANEL_MIN, available)))
    : Math.min(PANEL_MIN, viewportCap);
  const max = Math.max(min, Math.min(PANEL_MAX, available, viewportCap));
  return { min, max };
}

function maximizedPanelWidth() {
  return panelBounds(undefined, undefined, { maximized: true }).max;
}

export function clampPanelWidth(width: number, viewportWidth?: number, sidebarWidth?: number) {
  const { min, max } = panelBounds(viewportWidth, sidebarWidth);
  return Math.max(min, Math.min(max, Math.round(width)));
}

type OpenableHubTabId = Exclude<RightPanelHubTabId, "hub">;

const LazyFileViewer = lazy(() =>
  import("@/components/editor/EditorSplit").then((m) => ({ default: m.FileViewer })),
);

const LazyReviewTab = lazy(() =>
  import("@/components/editor/EditorSplit").then((m) => ({ default: m.ReviewTab })),
);

const LazyTerminalView = lazy(() =>
  import("@/components/terminal/TerminalView").then((m) => ({ default: m.TerminalView })),
);

const HUB_TAB_META: Record<OpenableHubTabId, { label: string; icon: typeof MessageCircleQuestion }> = {
  "side-question": { label: "Side question", icon: MessageCircleQuestion },
  plugins: { label: "Plugins", icon: Puzzle },
};

type AuxPanelTab =
  | RightPanelHubTabId
  | `file:${string}`
  | `terminal:${string}`
  | `subagent:${string}`
  | `task:${string}`;

type NonHubPanelTab =
  | { kind: "core"; id: PanelTab }
  | { kind: "aux"; tab: Exclude<AuxPanelTab, "hub"> };

const TABS: { id: PanelTab; label: string; icon: typeof FileDiff; shortcut?: ShortcutId }[] = [
  { id: "bot", label: "Bot", icon: Bot },
  { id: "artifacts", label: "Artifacts", icon: Sparkles },
  { id: "changes", label: "Changes", icon: FileDiff, shortcut: "panel.changes" },
  { id: "branch", label: "Checks", icon: GitPullRequest, shortcut: "panel.repository" },
  { id: "files", label: "Files", icon: FolderTree, shortcut: "panel.files" },
  { id: "swarm", label: "Team", icon: Network },
  { id: "browser", label: "Browser", icon: Globe },
  { id: "simulator", label: "Simulator", icon: Smartphone },
  { id: "ports", label: "Ports", icon: Plug },
  { id: "computer", label: "Computer", icon: Monitor },
];

const TAB_BY_ID = new Map(TABS.map((item) => [item.id, item]));

/** What a file or review tab holds, at a glance. */
function PanelEntryIcon({ entry }: { entry: PanelTabEntry }) {
  const className = "size-3.5 shrink-0";
  if (entry.kind === "diff") return <FileDiff aria-hidden className={className} />;
  if (entry.kind === "pr") return <GitPullRequest aria-hidden className={className} />;
  if (entry.kind === "conflict") return <TriangleAlert aria-hidden className={cn(className, "text-warning")} />;
  if (entry.kind === "checkLog") return <ScrollText aria-hidden className={cn(className, isFailingCheck(entry.check) && "text-destructive")} />;
  if (entry.kind === "artifact") return <FileCode2 aria-hidden className={className} />;
  return <FileTypeIcon name={entry.name} isDir={false} size={14} className="shrink-0" />;
}

/** What the tooltip of a file or review tab says: the file's path, or the whole name where there is no path. */
function panelEntryTitle(entry: PanelTabEntry): string {
  if (!isReviewEditor(entry)) return entry.rel;
  return entry.kind === "conflict" || (entry.kind === "diff" && !entry.diff.stack) ? `${entry.name} · ${entry.rel}` : entry.name;
}

/** Names a file or review tab in test ids. A review can be of a file that is open too, so it carries its kind. */
function panelEntryTestId(entry: PanelTabEntry, part: "tab" | "tab-close" | "view"): string {
  if (!isReviewEditor(entry)) return `panel-file-${part}-${entry.rel}`;
  return `panel-review-${part}-${entry.kind === "diff" && entry.diff.stack ? "stack" : `${entry.kind}-${entry.rel}`}`;
}

/**
 * Delete a workspace from the PR panel. Opened from a session, it goes through the settling dialog, which also offers
 * "Move session to project", like the other Delete workspace buttons; otherwise it is a plain delete.
 */
export function workspaceDeleteAction(workspace: { projectPath: string; name: string }, cwd: string, settleSessionId: string | undefined): () => void {
  return settleSessionId
    ? () => openWorkspaceRemove({ projectPath: workspace.projectPath, path: cwd, name: workspace.name, mode: "settle", sessionId: settleSessionId })
    : () => openWorkspaceDelete(workspace.projectPath, cwd, workspace.name);
}

const EMPTY_OVERVIEW_EVENTS: AgentEvent[] = [];

/**
 * Dynamic open-tabs-only side panel framed as an inset card matching the main
 * workbench sheet. Bodies hide rather than unmount so scroll position and
 * picked files survive tab switches, and `active` keeps hidden views idle.
 */
export const RightPanel = memo(function RightPanel({
  cwd,
  isGit = true,
  gitNote,
  branch,
  baseRef,
  from,
  events = EMPTY_OVERVIEW_EVENTS,
  version = 0,
  live = false,
  workingTree = false,
  sessionId,
  mentionTabId,
  onSendCommentsToChat,
  onSendNotes,
  onSendImageAnnotationsToChat,
  computerTab,
  onFixErrors,
  fixBusy,
  statusKey = "",
  rootName,
  labelMode,
  settleSessionId,
  workspace,
  machineWorkspace,
  gitSource,
  fileSource,
  repositories,
  repositoriesError,
  onRetryRepositories,
  readOnlyReason,
  botPage,
  ports,
  portsCount = 0,
  terminals = false,
  agentPanes,
  computer = false,
  cloudDesktop,
  browser = false,
  dock,
  renderDock,
  externalBackgroundTasks,
  swarmRpcClient,
  onOpenExternalTerminal,
  onFocusExternalTerminal,
  onClose,
}: {
  cwd: string;
  isGit?: boolean;
  /** Why there is no Changes or Checks when `isGit` is false: said in the launcher, where the two are missing. */
  gitNote?: string;
  /** Undefined asks the panel to resolve the checkout branch itself. */
  branch?: string | null;
  baseRef?: string | null;
  /** The ref the session's worktree was made from: the Branch tab reads the branch against it. */
  from?: string | null;
  events?: AgentEvent[];
  version?: number;
  live?: boolean;
  workingTree?: boolean;
  sessionId?: string;
  mentionTabId?: string | null;
  /** Optional override for routing inline diff review comments into the active session composer draft. */
  onSendCommentsToChat?: (prompt: string, comments: readonly InlineDiffComment[]) => void;
  /** Sends review notes to a cloud or machine session's agent as one message. Absent where none can be reached. */
  onSendNotes?: (prompt: string) => Promise<{ queued: boolean }>;
  /** Optional override for routing image region annotations into the active session composer draft. */
  onSendImageAnnotationsToChat?: (prompt: string, annotations: readonly ImageRegionAnnotation[]) => void;
  /** The tab on screen and its conversation, whose desktop the Computer tab attaches. */
  computerTab?: { tabId: string; conversation: string | null };
  onFixErrors?: (pr: PullRequest) => Promise<unknown>;
  fixBusy?: boolean;
  statusKey?: string;
  rootName?: string;
  labelMode?: "base" | "branch";
  settleSessionId?: string;
  /** Present only for a managed, non-main workspace. */
  workspace?: { projectPath: string; name: string };
  machineWorkspace?: RemovableWorkspace;
  /** Where Branch and Changes read Git; the local checkout at `cwd` when absent. */
  gitSource?: GitSource;
  /** Where Files reads; the local checkout at `cwd` when absent. */
  fileSource?: FileSource;
  /** A cloud workspace with several repositories: which one Branch and Changes show. */
  repositories?: { list: string[]; selected: string | null; onSelect: (repo: string | null) => void };
  /** Error message when remote repository discovery failed (S13). */
  repositoriesError?: string | null;
  /** Retry remote repository discovery (S13). */
  onRetryRepositories?: () => void;
  /** Shown above the panels when this attachment may read but not change the workspace. */
  readOnlyReason?: string | null;
  /**
   * A bot's chat: the Bot tab, with what the bot works on, its chats, its apps and how it is set up. The first tab,
   * and the one a chat opens on. An element, not a function: the panel is drawn again for each event of the open turn,
   * and the page only when it changed. Absent for every other session.
   */
  botPage?: ReactNode;
  /** A cloud workspace's Ports tab (PRO-28), drawn only while it is the tab shown; absent for anyone who may not use previews. */
  ports?: () => ReactNode;
  /** Ports forwarded to this Mac now, shown on the tab ("Ports 3", 14.11); none shown at 0. */
  portsCount?: number;
  /** A local session's panel: shells in its folder, available via the Terminal tab or opt-in bottom dock. */
  terminals?: boolean;
  /** Terminals that are an agent tab's own: drawn by its chat, never as a shell here. */
  agentPanes?: readonly string[];
  /** A local session's panel: the Computer tab, a desktop to watch and that agents can use. */
  computer?: boolean;
  /** A cloud session's side-by-side live desktop, rendered inside the panel's Desktop tab when active. */
  cloudDesktop?: () => ReactNode;
  /** A local session's panel: the Browser tab, the workspace's pages beside the chat, shared with the agent. */
  browser?: boolean;
  /** Terminals that are not this computer's, docked below the tabs whenever the bottom dock is shown (PRO-347). */
  dock?: ReactNode;
  /** Render callback for an external terminal dock so its Hide button wires directly into RightPanel's dock state. */
  renderDock?: (onHideDock: () => void) => ReactNode;
  /** Live remote terminals (e.g. Cloud VM shells) surfaced in the Right Panel Hub's Background Tasks section. */
  externalBackgroundTasks?: readonly RightPanelBackgroundTask[];
  /** Connected remote RPC client advertising `swarm/1` for remote Swarm Board rendering. */
  swarmRpcClient?: SwarmRpcClient | null;
  /** Open a new terminal in an external dock (e.g. Cloud VM or Paired Machine) from the Right Panel Hub. */
  onOpenExternalTerminal?: () => void;
  /** Focus an existing terminal in an external dock (e.g. clicking a Cloud VM background task in the Hub). */
  onFocusExternalTerminal?: (paneId: string) => void;
  /** Override for closing the panel when its open state is view-local rather than `prefs.panelOpen`. */
  onClose?: () => void;
}) {
  const prefs = usePrefs();
  const optimistic = isOptimisticSessionId(sessionId);
  const stableId = sessionId ? stableSessionKey(sessionId) : undefined;
  const isRemote = Boolean(fileSource || gitSource?.cloud || cloudDesktop);
  const hasRemoteSwarm = Boolean(isRemote && swarmRpcClient?.hasCapability("swarm/1"));
  const swarmTarget = useMemo<SwarmTransportTarget | undefined>(
    () => (hasRemoteSwarm && swarmRpcClient ? { client: swarmRpcClient } : undefined),
    [hasRemoteSwarm, swarmRpcClient],
  );
  const { swarmId: activeSwarmId } = useActiveSwarmSelection();
  const swarmEligible = Boolean(sessionId && !optimistic && (!isRemote || hasRemoteSwarm));
  const swarmLookupSessionId = swarmEligible ? sessionId : undefined;
  const sessionSwarm = useSessionSwarmInfo(swarmLookupSessionId, undefined, swarmTarget);
  const effectiveSwarmId = swarmEligible
    ? resolveEffectiveSwarmId(activeSwarmId, swarmLookupSessionId, sessionSwarm.swarmId)
    : null;
  const editorsState = useEditors();
  const terminalsState = useTerminals();
  const resolvedSendCommentsToChat = useMemo(
    () =>
      readOnlyReason
        ? undefined
        : (onSendCommentsToChat ??
          (mentionTabId
            ? (prompt: string) => {
                appendToDraftAndFocus(mentionTabId, prompt);
              }
            : undefined)),
    [readOnlyReason, onSendCommentsToChat, mentionTabId],
  );
  const resolvedSendImageAnnotationsToChat = useMemo(
    () =>
      readOnlyReason
        ? undefined
        : (onSendImageAnnotationsToChat ??
          (mentionTabId
            ? (prompt: string) => {
                appendToDraftAndFocus(mentionTabId, prompt);
              }
            : undefined)),
    [readOnlyReason, onSendImageAnnotationsToChat, mentionTabId],
  );

  const { status: account } = useAccount();
  const privacy = useDataPrivacy();
  const artifactsOrg = privacy.enabled || readOnlyReason ? null : teamArtifactOrg(account);
  const hasLocalArtifacts = !!sessionId && !isRemote && !readOnlyReason;
  const hasArtifactsTab = hasLocalArtifacts || !!artifactsOrg;
  const hasBotPage = !!botPage;

  const isCoreTabAvailable = useCallback(
    (candidate: PanelTab): boolean => {
      if (candidate === "bot") return hasBotPage;
      if (candidate === "swarm") return !isRemote || hasRemoteSwarm;
      if (candidate === "artifacts") return hasArtifactsTab;
      if (candidate === "ports") return !!ports;
      if (candidate === "computer") return computer || !!cloudDesktop;
      if (candidate === "browser") return browser && !!sessionId;
      if (candidate === "simulator") return !isRemote;
      return isGit || candidate === "files";
    },
    [hasBotPage, hasArtifactsTab, ports, computer, cloudDesktop, browser, sessionId, isGit, isRemote, hasRemoteSwarm],
  );

  // Open core tabs and active core tab of sessions this panel showed before, so going back
  // restores the user's explicitly opened tabs while fresh sessions open on the + launcher Hub.
  const openCoreTabsBySessionRef = useRef<Map<string, PanelTab[]>>(new Map());
  const activeCoreTabBySessionRef = useRef<Map<string, PanelTab | null>>(new Map());
  const lastNonHubTabRef = useRef<NonHubPanelTab | null>(null);

  // On fresh mount, default to the + New Tab Hub with zero auto-opened tabs unless an explicit
  // panel tab was requested via `takePanelTab()`, or a cloud session reconnects while Ports/Desktop was active.
  const initialCoreTabRef = useRef<PanelTab | null | undefined>(undefined);
  if (initialCoreTabRef.current === undefined) {
    const asked = takePanelTab();
    const remembered = sessionId ? rememberedPanelTab(sessionId) : null;
    const candidate =
      asked ??
      (ports && remembered === "ports"
        ? "ports"
        : cloudDesktop && remembered === "computer"
          ? "computer"
          : remembered === "swarm"
            ? "swarm"
            : null);
    initialCoreTabRef.current = candidate && isCoreTabAvailable(candidate) ? candidate : null;
  }
  const initialCoreTab = initialCoreTabRef.current;

  const canOpenLocalShell = Boolean(terminals && sessionId);
  const editorScopeId = sessionId ?? `checkout:${cwd}`;
  const openPanelFiles = useMemo(
    () =>
      editorsState.editors.filter(
        (entry): entry is PanelTabEntry => entry.sessionId === editorScopeId && isPanelTabEntry(entry),
      ),
    [editorsState.editors, editorScopeId],
  );
  // The session's shells outside the dock: each has a tab here for as long as it lives.
  const shellPanes = useMemo(
    () => (sessionId ? terminalsState.panes.filter((pane) => pane.sessionId === sessionId && !pane.hidden && !agentPanes?.includes(pane.id)) : []),
    [terminalsState.panes, sessionId, agentPanes],
  );
  const sessionDockPanes = useMemo(
    () => (sessionId ? dockPanes(sessionId, terminalsState.panes) : []),
    [terminalsState.panes, sessionId],
  );

  const [openHubTabs, setOpenHubTabs] = useState<OpenableHubTabId[]>([]);
  const [openTerminalIds, setOpenTerminalIds] = useState<string[]>(() => {
    if (!sessionId) return [];
    const liveIds = new Set(dockPanes(sessionId, terminalsState.panes).map((pane) => pane.id));
    return (persistedPanelTerminalIdsBySession.get(sessionId) ?? []).filter((id) => liveIds.has(id));
  });
  const [openSubagents, setOpenSubagents] = useState<SwarmWorker[]>([]);
  const [openBackgroundTasks, setOpenBackgroundTasks] = useState<RightPanelBackgroundTask[]>([]);
  const { isKilled: isBackgroundTaskKilled, killTask: killBackgroundTask } = useBackgroundTaskKillState(sessionId);
  // A file the chat opened (`showPanelFile`) before this panel was drawn.
  const initialFileRef = useRef<string | null | undefined>(undefined);
  if (initialFileRef.current === undefined) {
    const asked = takePanelFile();
    initialFileRef.current =
      asked && editorsState.editors.some((entry) => entry.id === asked && entry.sessionId === editorScopeId && isPanelTabEntry(entry))
        ? asked
        : null;
  }
  // A review just opened takes the keyboard; one that is only shown again does not.
  const [askedFile, setAskedFile] = useState<string | null>(initialFileRef.current);
  // A shell asked for before this panel was drawn, or before the window has heard of it.
  const wantedTerminal = useRef<string | null | undefined>(undefined);
  if (wantedTerminal.current === undefined) wantedTerminal.current = takePanelTerminal();
  const [activeAuxTab, setActiveAuxTab] = useState<AuxPanelTab | null>(() => {
    if (initialFileRef.current) return `file:${initialFileRef.current}`;
    if (initialCoreTab) return null;
    const lastPick = shownScopes.has(editorScopeId) ? undefined : terminalsState.selected[editorScopeId];
    const saved = persistedActiveAuxTabBySession.get(editorScopeId) ?? (lastPick?.kind === "review" ? (`file:${lastPick.id}` as const) : null);
    if (saved?.startsWith("file:")) {
      const targetId = saved.slice("file:".length);
      if (editorsState.editors.some((entry) => entry.sessionId === editorScopeId && isPanelTabEntry(entry) && entry.id === targetId)) {
        return saved;
      }
    }
    if (saved?.startsWith("terminal:") && sessionId) {
      const targetId = saved.slice("terminal:".length);
      const liveIds = new Set(dockPanes(sessionId, terminalsState.panes).map((pane) => pane.id));
      const persistedIds = persistedPanelTerminalIdsBySession.get(sessionId) ?? [];
      if ((liveIds.has(targetId) && persistedIds.includes(targetId)) || shellPanes.some((pane) => pane.id === targetId)) {
        return saved;
      }
    }
    return hasBotPage ? null : "hub";
  });
  useEffect(() => { shownScopes.add(editorScopeId); }, [editorScopeId]);
  const openDockTabs = useMemo(() => {
    const byId = new Map(sessionDockPanes.map((pane) => [pane.id, pane]));
    return openTerminalIds
      .map((id) => byId.get(id))
      .filter((pane): pane is (typeof sessionDockPanes)[number] => Boolean(pane));
  }, [openTerminalIds, sessionDockPanes]);
  const visibleOpenTerminals = useMemo(() => [...shellPanes, ...openDockTabs], [shellPanes, openDockTabs]);
  const [maximized, setMaximized] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [artifactsScope, setArtifactsScope] = useState<"session" | "team">("session");
  const [pendingArtifactUrl, setPendingArtifactUrl] = useState<{ url: string; seq: number } | null>(null);
  const [draggedCoreTab, setDraggedCoreTab] = useState<PanelTab | null>(null);
  // The bottom terminal dock is shown as a collapsed 40px bar by default (`panelTerminalDock !== false`)
  // and stays hidden only when explicitly dismissed (`panelTerminalDock === false`), unless a workspace
  // setup script is actively running or an in-session action unfolds `panelTerminalOpen`. Stale persisted
  // `panelTerminalOpen: true` on cold boot is collapsed once so the dock never auto-expands on load.
  const activeSetup = useWorkspaceSetup(terminals && sessionId ? sessionId : null);
  const hasRunningSetup = !!activeSetup && setupActive(activeSetup);
  const dockPrefEnabled = prefs.panelTerminalDock !== false;
  const dockAsked = useRef<boolean | undefined>(undefined);
  if (dockAsked.current === undefined) dockAsked.current = takePanelDock();
  const staleOpenOnMountRef = useRef<boolean>(
    !normalizedInitialDockPref && prefs.panelTerminalOpen === true && !hasRunningSetup && !dockAsked.current,
  );
  const prevPanelTerminalOpenRef = useRef<boolean>(prefs.panelTerminalOpen === true);
  const [dockUnfoldedInSession, setDockUnfoldedInSession] = useState(
    () => (normalizedInitialDockPref || dockAsked.current === true) && prefs.panelTerminalOpen === true,
  );
  const justUnfolded =
    !staleOpenOnMountRef.current &&
    ((normalizedInitialDockPref && prefs.panelTerminalOpen === true) ||
      (!prevPanelTerminalOpenRef.current && prefs.panelTerminalOpen === true));
  const showBottomDock =
    dockPrefEnabled || dockUnfoldedInSession || justUnfolded || hasRunningSetup;

  const handleHideBottomDock = useCallback(() => {
    staleOpenOnMountRef.current = false;
    setDockUnfoldedInSession(false);
    setPrefs({ panelTerminalDock: false, panelTerminalOpen: false });
  }, []);

  useEffect(() => {
    if (staleOpenOnMountRef.current) {
      if (prefs.panelTerminalOpen === true && !hasRunningSetup) {
        setPrefs({ panelTerminalOpen: false });
        return;
      }
      staleOpenOnMountRef.current = false;
      normalizedInitialDockPref = true;
      prevPanelTerminalOpenRef.current = prefs.panelTerminalOpen === true;
      return;
    }
    normalizedInitialDockPref = true;
    const wasOpen = prevPanelTerminalOpenRef.current;
    const isOpen = prefs.panelTerminalOpen === true;
    prevPanelTerminalOpenRef.current = isOpen;
    if (!wasOpen && isOpen) {
      setDockUnfoldedInSession(true);
      if (prefs.panelTerminalDock === false) setPrefs({ panelTerminalDock: true });
    } else if (isOpen && prefs.panelTerminalDock === false) {
      setDockUnfoldedInSession(true);
      setPrefs({ panelTerminalDock: true });
    }
  }, [prefs.panelTerminalOpen, prefs.panelTerminalDock, hasRunningSetup]);
  const [modifiedFiles, setModifiedFiles] = useState<RightPanelModifiedFile[]>([]);
  const [swarmWorkers, setSwarmWorkers] = useState<SwarmWorker[]>([]);
  const [selectedDiffRequest, setSelectedDiffRequest] = useState<{ path: string; seq: number } | null>(null);
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const [tabOverflow, setTabOverflow] = useState({ start: false, end: false });
  const updateTabOverflow = useCallback(() => {
    const el = tabListRef.current;
    if (!el) return;
    const start = el.scrollLeft > 1;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setTabOverflow((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);
  useEffect(() => {
    const el = tabListRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // The strip's own size changes with the panel; its content changes as tabs open, close or relabel.
    const resize = new ResizeObserver(updateTabOverflow);
    resize.observe(el);
    const mutation = new MutationObserver(updateTabOverflow);
    mutation.observe(el, { childList: true, subtree: true, characterData: true });
    updateTabOverflow();
    return () => {
      resize.disconnect();
      mutation.disconnect();
    };
  }, [updateTabOverflow]);

  const [choice, setChoice] = useState<{ sessionId: string | undefined; tab: PanelTab | null }>(() => ({
    sessionId,
    tab: initialCoreTab ?? (hasBotPage ? "bot" : null),
  }));
  const current = useRef(sessionId);
  current.current = sessionId;

  const [focusPr, setFocusPr] = useState(0);
  useEffect(
    () =>
      sessionId
        ? onPrLinksChanged((changed) => {
            if (changed === sessionId) setFocusPr((n) => n + 1);
          })
        : undefined,
    [sessionId],
  );
  const [refreshTick, setRefreshTick] = useState(0);
  const [status, setStatus] = useState<WorkStatus | null>(() => (!optimistic && isGit && !gitSource ? peekWorkStatus(cwd) : null));
  const branchPicture = !gitSource?.cloud;

  // Dynamic open-tabs-only state scoped per session when switching between real sessions.
  const [openCoreTabs, setOpenCoreTabs] = useState<PanelTab[]>(() => {
    const first: PanelTab[] = hasBotPage ? ["bot"] : [];
    return initialCoreTab && initialCoreTab !== "bot" ? [...first, initialCoreTab] : first;
  });
  const prevSessionIdRef = useRef<string | undefined>(sessionId);
  const prevStableId = prevSessionIdRef.current ? stableSessionKey(prevSessionIdRef.current) : undefined;
  const isSwitchingSession =
    prevSessionIdRef.current !== undefined &&
    prevSessionIdRef.current !== sessionId &&
    !(prevStableId !== undefined && stableId !== undefined && prevStableId === stableId);
  const picked = isSwitchingSession ? null : choice.tab;

  // Keep openCoreTabs synchronized when availability changes or a new core tab is activated.
  const visibleOpenCoreTabs = useMemo(
    () => openCoreTabs.filter((id) => isCoreTabAvailable(id)),
    [openCoreTabs, isCoreTabAvailable],
  );

  const tab: PanelTab | null =
    picked && isCoreTabAvailable(picked)
      ? picked
      : visibleOpenCoreTabs.at(-1) ?? null;

  useEffect(() => {
    const prevId = prevSessionIdRef.current;
    prevSessionIdRef.current = sessionId;
    if (!prevId || prevId === sessionId) {
      setChoice((prev) => (prev.sessionId === sessionId ? prev : { sessionId, tab: prev.tab }));
      return;
    }
    // Reconciling an optimistic session ID into its real ID is the same session: preserve open tabs and migrate persisted keys.
    if (prevId && sessionId && stableSessionKey(prevId) === stableSessionKey(sessionId)) {
      const prevCore = openCoreTabsBySessionRef.current.get(prevId);
      if (prevCore) {
        openCoreTabsBySessionRef.current.set(sessionId, prevCore);
        openCoreTabsBySessionRef.current.delete(prevId);
      }
      const prevCoreActive = activeCoreTabBySessionRef.current.get(prevId);
      if (prevCoreActive !== undefined) {
        activeCoreTabBySessionRef.current.set(sessionId, prevCoreActive);
        activeCoreTabBySessionRef.current.delete(prevId);
      }
      const prevTerms = persistedPanelTerminalIdsBySession.get(prevId);
      if (prevTerms) {
        savePersistedTerminalIds(sessionId, prevTerms);
        persistedPanelTerminalIdsBySession.delete(prevId);
      }
      const prevAux = persistedActiveAuxTabBySession.get(prevId);
      if (prevAux !== undefined) {
        persistedActiveAuxTabBySession.set(sessionId, prevAux);
        persistedActiveAuxTabBySession.delete(prevId);
      }
      setChoice((prev) => ({ sessionId, tab: prev.tab }));
      return;
    }
    if (prevId) {
      openCoreTabsBySessionRef.current.set(prevId, openCoreTabs);
      const prevActive =
        choice.sessionId === prevId && choice.tab && openCoreTabs.includes(choice.tab)
          ? choice.tab
          : openCoreTabs.at(-1) ?? null;
      activeCoreTabBySessionRef.current.set(prevId, prevActive);
      savePersistedTerminalIds(prevId, openTerminalIds);
      persistedActiveAuxTabBySession.set(prevId, activeAuxTab);
    }

    // A chat of a bot shown for the first time has the Bot tab open, as a panel drawn for it would.
    const restoredCore = sessionId
      ? (openCoreTabsBySessionRef.current.get(sessionId) ?? (hasBotPage ? (["bot"] as PanelTab[]) : [])).filter((id) =>
          isCoreTabAvailable(id),
        )
      : [];
    const nextDockIds = sessionId
      ? new Set(dockPanes(sessionId, terminalsState.panes).map((pane) => pane.id))
      : new Set<string>();
    const restoredTermIds = sessionId
      ? (persistedPanelTerminalIdsBySession.get(sessionId) ?? []).filter((id) =>
          nextDockIds.has(id),
        )
      : [];
    if (sessionId) savePersistedTerminalIds(sessionId, restoredTermIds);
    const nextScopeId = sessionId ?? `checkout:${cwd}`;
    const restoredFiles = editorsState.editors.filter(
      (entry): entry is PanelTabEntry => entry.sessionId === nextScopeId && isPanelTabEntry(entry),
    );
    const savedAux = persistedActiveAuxTabBySession.get(nextScopeId) ?? null;
    const savedAuxValid =
      savedAux !== null &&
      ((savedAux.startsWith("file:") &&
        restoredFiles.some((file) => file.id === savedAux.slice("file:".length))) ||
        (savedAux.startsWith("terminal:") &&
          (restoredTermIds.includes(savedAux.slice("terminal:".length)) ||
            shellPanes.some((pane) => pane.id === savedAux.slice("terminal:".length)))));
    const savedCoreActive = sessionId ? activeCoreTabBySessionRef.current.get(sessionId) : null;
    const nextCoreTab =
      savedCoreActive && restoredCore.includes(savedCoreActive)
        ? savedCoreActive
        : (restoredCore.at(-1) ?? null);

    setOpenHubTabs([]);
    setOpenSubagents([]);
    setOpenBackgroundTasks([]);
    setSwarmWorkers([]);
    setModifiedFiles([]);
    setSelectedDiffRequest(null);
    setPendingArtifactUrl(null);
    setAskedFile(null);
    setArtifactsScope("session");
    setStatus(!isOptimisticSessionId(sessionId) && isGit && !gitSource ? peekWorkStatus(cwd) : null);
    setOpenCoreTabs(restoredCore);
    setOpenTerminalIds(restoredTermIds);
    lastNonHubTabRef.current = null;

    if (savedAuxValid && savedAux) {
      setChoice({ sessionId, tab: nextCoreTab });
      setActiveAuxTab(savedAux);
    } else if (restoredCore.length > 0 && nextCoreTab) {
      setChoice({ sessionId, tab: nextCoreTab });
      setActiveAuxTab(null);
    } else if (restoredFiles.length > 0) {
      setChoice({ sessionId, tab: null });
      setActiveAuxTab(`file:${restoredFiles[restoredFiles.length - 1].id}`);
    } else if (restoredTermIds.length > 0) {
      setChoice({ sessionId, tab: null });
      setActiveAuxTab(`terminal:${restoredTermIds[restoredTermIds.length - 1]}`);
    } else {
      setChoice({ sessionId, tab: null });
      setActiveAuxTab("hub");
    }
  }, [sessionId]);

  useEffect(() => {
    if (isSwitchingSession) return;
    if (sessionId) {
      const liveIds = openDockTabs.map((pane) => pane.id);
      savePersistedTerminalIds(sessionId, liveIds);
      if (liveIds.length !== openTerminalIds.length) {
        setOpenTerminalIds(liveIds);
      }
    }
    if (activeAuxTab?.startsWith("file:") || activeAuxTab?.startsWith("terminal:")) {
      persistedActiveAuxTabBySession.set(editorScopeId, activeAuxTab);
    } else {
      persistedActiveAuxTabBySession.delete(editorScopeId);
    }
  }, [isSwitchingSession, sessionId, editorScopeId, openDockTabs, openTerminalIds.length, activeAuxTab]);

  const showOpenCoreTab = useCallback(() => {
    if (visibleOpenCoreTabs.length === 0) {
      setActiveAuxTab("hub");
      return;
    }
    setActiveAuxTab(null);
    if (tab !== null && visibleOpenCoreTabs.includes(tab)) return;
    const last = visibleOpenCoreTabs.at(-1);
    if (last) setChoice({ sessionId: current.current, tab: last });
  }, [visibleOpenCoreTabs, tab]);

  useEffect(() => {
    if (isSwitchingSession) return;
    setOpenCoreTabs((prev) => {
      const filtered = prev.filter((id) => isCoreTabAvailable(id));
      if (activeAuxTab === null && tab !== null && !filtered.includes(tab)) {
        return [...filtered, tab];
      }
      return filtered.length === prev.length ? prev : filtered;
    });
    const missingFile =
      activeAuxTab?.startsWith("file:") &&
      !openPanelFiles.some((entry) => entry.id === activeAuxTab.slice("file:".length));
    const missingTerminal =
      activeAuxTab?.startsWith("terminal:") &&
      !visibleOpenTerminals.some((pane) => pane.id === activeAuxTab.slice("terminal:".length));
    if ((activeAuxTab === null && tab === null) || missingFile || missingTerminal) {
      if ((missingFile || missingTerminal) && visibleOpenCoreTabs.length > 0) {
        showOpenCoreTab();
      } else if (openPanelFiles.length > 0) {
        setActiveAuxTab(`file:${openPanelFiles[openPanelFiles.length - 1].id}`);
      } else if (visibleOpenTerminals.length > 0) {
        setActiveAuxTab(`terminal:${visibleOpenTerminals[visibleOpenTerminals.length - 1].id}`);
      } else if (openHubTabs.length > 0) {
        setActiveAuxTab(openHubTabs[openHubTabs.length - 1]);
      } else if (openSubagents.length > 0) {
        setActiveAuxTab(`subagent:${openSubagents[openSubagents.length - 1].name}`);
      } else {
        setActiveAuxTab("hub");
      }
    }
  }, [
    isSwitchingSession,
    tab,
    activeAuxTab,
    isCoreTabAvailable,
    visibleOpenCoreTabs,
    openPanelFiles,
    visibleOpenTerminals,
    openHubTabs,
    openSubagents,
    showOpenCoreTab,
  ]);

  const openCoreTab = useCallback(
    (nextTab: PanelTab) => {
      if (!isCoreTabAvailable(nextTab)) return;
      setOpenCoreTabs((prev) => (prev.includes(nextTab) ? prev : [...prev, nextTab]));
      setActiveAuxTab(null);
      setChoice({ sessionId: current.current, tab: nextTab });
      if (nextTab === "swarm" && current.current) {
        void refreshSessionSwarms(current.current, undefined, swarmTarget, { force: true });
      }
    },
    [isCoreTabAvailable, swarmTarget],
  );

  const openHubTab = useCallback((hubTab: RightPanelHubTabId) => {
    if (hubTab === "hub") {
      setActiveAuxTab("hub");
      return;
    }
    setOpenHubTabs((prev) => (prev.includes(hubTab) ? prev : [...prev, hubTab]));
    setActiveAuxTab(hubTab);
  }, []);

  // Preview or source, and Close all files, act on the file on screen in this panel.
  const shownEntry = activeAuxTab?.startsWith("file:") ? openPanelFiles.find((entry) => entry.id === activeAuxTab.slice("file:".length)) : undefined;
  useFileTabShortcuts(editorScopeId, shownEntry?.id ?? null, openPanelFiles.some((entry) => !isReviewEditor(entry)) || !!shownEntry);

  const handleOpenPanelFile = useCallback(
    (rel: string, line?: number, sourceKey?: string) => {
      const id = openPanelFile(
        editorScopeId,
        cwd,
        rel,
        line != null ? { line } : undefined,
        cwd,
        sourceKey ?? fileSource?.key,
      );
      setActiveAuxTab(`file:${id}`);
    },
    [editorScopeId, cwd, fileSource?.key],
  );

  const closePanelFileTab = useCallback(
    async (fileId: string) => {
      const closedIdx = openPanelFiles.findIndex((entry) => entry.id === fileId);
      const review = openPanelFiles.some((entry) => entry.id === fileId && isReviewEditor(entry));
      const closed = await (review ? closeReview(editorScopeId, fileId) : closeEditor(fileId));
      if (!closed) return;
      panelItemClosed(fileId);
      if (activeAuxTab === `file:${fileId}`) {
        const remainingFiles = openPanelFiles.filter((entry) => entry.id !== fileId);
        if (remainingFiles.length > 0) {
          const next = remainingFiles[Math.min(Math.max(closedIdx, 0), remainingFiles.length - 1)];
          setActiveAuxTab(`file:${next.id}`);
        } else if (visibleOpenCoreTabs.length > 0) {
          showOpenCoreTab();
        } else if (visibleOpenTerminals.length > 0) {
          setActiveAuxTab(`terminal:${visibleOpenTerminals[visibleOpenTerminals.length - 1].id}`);
        } else if (openHubTabs.length > 0) {
          setActiveAuxTab(openHubTabs[openHubTabs.length - 1]);
        } else if (openSubagents.length > 0) {
          setActiveAuxTab(`subagent:${openSubagents[openSubagents.length - 1].name}`);
        } else {
          setActiveAuxTab("hub");
        }
      }
    },
    [
      editorScopeId,
      openPanelFiles,
      activeAuxTab,
      visibleOpenCoreTabs,
      visibleOpenTerminals,
      openHubTabs,
      openSubagents,
      showOpenCoreTab,
    ],
  );

  const handleOpenPanelTerminal = useCallback(() => {
    const targetSessionId = sessionId;
    if (!terminals || !targetSessionId) return;
    void openDockTerminal(targetSessionId, cwd)
      .then((pane) => {
        const persisted = persistedPanelTerminalIdsBySession.get(targetSessionId) ?? [];
        const nextIds = persisted.includes(pane.id) ? persisted : [...persisted, pane.id];
        savePersistedTerminalIds(targetSessionId, nextIds);
        persistedActiveAuxTabBySession.set(targetSessionId, `terminal:${pane.id}`);
        if (current.current !== targetSessionId) return;
        setOpenTerminalIds((prev) => (prev.includes(pane.id) ? prev : [...prev, pane.id]));
        setActiveAuxTab(`terminal:${pane.id}`);
      })
      .catch((error) => {
        showError("Couldn’t open terminal", error);
      });
  }, [terminals, sessionId, cwd]);

  const endPanelTerminal = useCallback(
    (paneId: string) => {
      const closedIdx = visibleOpenTerminals.findIndex((pane) => pane.id === paneId);
      const remainingTerminals = visibleOpenTerminals.filter((pane) => pane.id !== paneId);
      const nextIds = openTerminalIds.filter((id) => id !== paneId);
      savePersistedTerminalIds(current.current, nextIds);
      setOpenTerminalIds(nextIds);
      void closeTerminal(paneId);
      panelItemClosed(paneId);
      if (activeAuxTab === `terminal:${paneId}`) {
        if (remainingTerminals.length > 0) {
          const next = remainingTerminals[Math.min(Math.max(closedIdx, 0), remainingTerminals.length - 1)];
          setActiveAuxTab(`terminal:${next.id}`);
        } else if (visibleOpenCoreTabs.length > 0) {
          showOpenCoreTab();
        } else if (openPanelFiles.length > 0) {
          setActiveAuxTab(`file:${openPanelFiles[openPanelFiles.length - 1].id}`);
        } else if (openHubTabs.length > 0) {
          setActiveAuxTab(openHubTabs[openHubTabs.length - 1]);
        } else if (openSubagents.length > 0) {
          setActiveAuxTab(`subagent:${openSubagents[openSubagents.length - 1].name}`);
        } else {
          setActiveAuxTab("hub");
        }
      }
    },
    [
      visibleOpenTerminals,
      openTerminalIds,
      activeAuxTab,
      visibleOpenCoreTabs,
      openPanelFiles,
      openHubTabs,
      openSubagents,
      showOpenCoreTab,
    ],
  );

  // Every way to close one shell's tab comes through here: its ×, the middle click, its menu and the key.
  const latestTerminals = useRef({ panes: visibleOpenTerminals, end: endPanelTerminal });
  latestTerminals.current = { panes: visibleOpenTerminals, end: endPanelTerminal };
  const closePanelTerminalTab = useCallback((paneId: string) => {
    const pane = latestTerminals.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    void confirmEndShells([pane]).then((may) => {
      // While it was asked, the shell may have ended or moved to the dock.
      if (may && latestTerminals.current.panes.some((candidate) => candidate.id === paneId)) latestTerminals.current.end(paneId);
    });
  }, []);

  const closeCoreTab = useCallback(
    (closing: PanelTab) => {
      const remainingCore = visibleOpenCoreTabs.filter((item) => item !== closing);
      setOpenCoreTabs(remainingCore);
      const nextCore = remainingCore.at(-1);
      // The closed tab is forgotten as the pick even while a File, Terminal, Side Question or subagent
      // tab is shown, so closing that one later falls back to a core tab still open, never the closed one.
      if (tab === closing) setChoice({ sessionId: current.current, tab: nextCore ?? null });
      if (activeAuxTab === null && tab === closing && !nextCore) {
        if (openPanelFiles.length > 0) {
          setActiveAuxTab(`file:${openPanelFiles[openPanelFiles.length - 1].id}`);
        } else if (visibleOpenTerminals.length > 0) {
          setActiveAuxTab(`terminal:${visibleOpenTerminals[visibleOpenTerminals.length - 1].id}`);
        } else if (openHubTabs.length > 0) {
          setActiveAuxTab(openHubTabs[openHubTabs.length - 1]);
        } else if (openSubagents.length > 0) {
          setActiveAuxTab(`subagent:${openSubagents[openSubagents.length - 1].name}`);
        } else {
          setActiveAuxTab("hub");
        }
      }
    },
    [visibleOpenCoreTabs, activeAuxTab, tab, openPanelFiles, visibleOpenTerminals, openHubTabs, openSubagents],
  );

  const closeHubTab = useCallback(
    (hubTab: OpenableHubTabId) => {
      const remainingHub = openHubTabs.filter((item) => item !== hubTab);
      setOpenHubTabs(remainingHub);
      if (activeAuxTab === hubTab) {
        if (remainingHub.length > 0) {
          setActiveAuxTab(remainingHub[remainingHub.length - 1]);
        } else if (visibleOpenCoreTabs.length > 0) {
          showOpenCoreTab();
        } else if (openPanelFiles.length > 0) {
          setActiveAuxTab(`file:${openPanelFiles[openPanelFiles.length - 1].id}`);
        } else if (visibleOpenTerminals.length > 0) {
          setActiveAuxTab(`terminal:${visibleOpenTerminals[visibleOpenTerminals.length - 1].id}`);
        } else if (openSubagents.length > 0) {
          setActiveAuxTab(`subagent:${openSubagents[openSubagents.length - 1].name}`);
        } else {
          setActiveAuxTab("hub");
        }
      }
    },
    [openHubTabs, activeAuxTab, visibleOpenCoreTabs, openPanelFiles, visibleOpenTerminals, openSubagents, showOpenCoreTab],
  );

  const openBackgroundTaskTab = useCallback((task: RightPanelBackgroundTask) => {
    setOpenBackgroundTasks((prev) => {
      const idx = prev.findIndex((item) => item.id === task.id);
      if (idx === -1) return [...prev, task];
      const next = [...prev];
      next[idx] = task;
      return next;
    });
    setActiveAuxTab(`task:${task.id}`);
  }, []);

  const closeBackgroundTaskTab = useCallback(
    (taskId: string) => {
      const remainingTasks = openBackgroundTasks.filter((item) => item.id !== taskId);
      setOpenBackgroundTasks(remainingTasks);
      if (activeAuxTab === `task:${taskId}`) {
        if (remainingTasks.length > 0) {
          setActiveAuxTab(`task:${remainingTasks[remainingTasks.length - 1].id}`);
        } else if (visibleOpenCoreTabs.length > 0) {
          showOpenCoreTab();
        } else if (openPanelFiles.length > 0) {
          setActiveAuxTab(`file:${openPanelFiles[openPanelFiles.length - 1].id}`);
        } else if (visibleOpenTerminals.length > 0) {
          setActiveAuxTab(`terminal:${visibleOpenTerminals[visibleOpenTerminals.length - 1].id}`);
        } else if (openSubagents.length > 0) {
          setActiveAuxTab(`subagent:${openSubagents[openSubagents.length - 1].name}`);
        } else if (openHubTabs.length > 0) {
          setActiveAuxTab(openHubTabs[openHubTabs.length - 1]);
        } else {
          setActiveAuxTab("hub");
        }
      }
    },
    [openBackgroundTasks, activeAuxTab, visibleOpenCoreTabs, openPanelFiles, visibleOpenTerminals, openSubagents, openHubTabs, showOpenCoreTab],
  );

  const openSubagentTab = useCallback((worker: SwarmWorker) => {
    setOpenSubagents((prev) => {
      const idx = prev.findIndex((item) => item.name === worker.name);
      if (idx === -1) return [...prev, worker];
      const next = [...prev];
      next[idx] = worker;
      return next;
    });
    setActiveAuxTab(`subagent:${worker.name}`);
  }, []);

  const closeSubagentTab = useCallback(
    (workerName: string) => {
      const remainingSub = openSubagents.filter((item) => item.name !== workerName);
      setOpenSubagents(remainingSub);
      if (activeAuxTab === `subagent:${workerName}`) {
        if (remainingSub.length > 0) {
          setActiveAuxTab(`subagent:${remainingSub[remainingSub.length - 1].name}`);
        } else if (visibleOpenCoreTabs.length > 0) {
          showOpenCoreTab();
        } else if (openPanelFiles.length > 0) {
          setActiveAuxTab(`file:${openPanelFiles[openPanelFiles.length - 1].id}`);
        } else if (visibleOpenTerminals.length > 0) {
          setActiveAuxTab(`terminal:${visibleOpenTerminals[visibleOpenTerminals.length - 1].id}`);
        } else if (openHubTabs.length > 0) {
          setActiveAuxTab(openHubTabs[openHubTabs.length - 1]);
        } else {
          setActiveAuxTab("hub");
        }
      }
    },
    [openSubagents, activeAuxTab, visibleOpenCoreTabs, openPanelFiles, visibleOpenTerminals, openHubTabs, showOpenCoreTab],
  );

  const handleSelectSwarmWorker = useCallback(
    (worker: SwarmWorker) => {
      openSubagentTab(worker);
    },
    [openSubagentTab],
  );

  // "Open tab" on a worker's Members row: its agent tab, pinned in the strip so it stays after a switch away.
  const handleOpenSwarmWorkerTab = useCallback(
    (worker: SwarmWorker) => openWorkerChat(worker, sessionId, { keep: true }),
    [sessionId],
  );

  // Files close one after another, each asking about unsaved changes in turn; a cancelled discard
  // ends the whole close, so the file kept open (and the tab on screen) stays.
  const closePanelFilesInTurn = useCallback(async (ids: string[]) => {
    for (const id of ids) {
      if (!(await closeEditor(id))) return false;
    }
    return true;
  }, []);

  const closeAllPanelTabs = useCallback(async () => {
    if (!(await confirmEndShells(visibleOpenTerminals))) return;
    if (!(await closePanelFilesInTurn(openPanelFiles.map((entry) => entry.id)))) return;
    setOpenCoreTabs([]);
    setOpenHubTabs([]);
    setOpenSubagents([]);
    setOpenBackgroundTasks([]);
    savePersistedTerminalIds(current.current, []);
    setOpenTerminalIds([]);
    for (const pane of visibleOpenTerminals) void closeTerminal(pane.id);
    setActiveAuxTab("hub");
  }, [openPanelFiles, visibleOpenTerminals, closePanelFilesInTurn]);

  const closeOtherPanelTabs = useCallback(
    async (
      keep:
        | { kind: "core"; id: PanelTab }
        | { kind: "file"; id: string }
        | { kind: "terminal"; id: string }
        | { kind: "hub"; id: OpenableHubTabId }
        | { kind: "subagent"; worker: SwarmWorker }
        | { kind: "task"; task: RightPanelBackgroundTask },
    ) => {
      const keepTerminalId = keep.kind === "terminal" ? keep.id : null;
      const closingTerminals = visibleOpenTerminals.filter((pane) => pane.id !== keepTerminalId);
      if (!(await confirmEndShells(closingTerminals))) return;
      const keepFileId = keep.kind === "file" ? keep.id : null;
      if (!(await closePanelFilesInTurn(openPanelFiles.filter((entry) => entry.id !== keepFileId).map((entry) => entry.id)))) return;
      const nextTerminalIds = openTerminalIds.filter((id) => id === keepTerminalId);
      savePersistedTerminalIds(current.current, nextTerminalIds);
      setOpenTerminalIds(nextTerminalIds);
      for (const pane of closingTerminals) void closeTerminal(pane.id);
      if (keep.kind === "core") {
        setOpenCoreTabs([keep.id]);
        setOpenHubTabs([]);
        setOpenSubagents([]);
        setOpenBackgroundTasks([]);
        setActiveAuxTab(null);
        setChoice({ sessionId: current.current, tab: keep.id });
      } else if (keep.kind === "file") {
        setOpenCoreTabs([]);
        setOpenHubTabs([]);
        setOpenSubagents([]);
        setOpenBackgroundTasks([]);
        setActiveAuxTab(`file:${keep.id}`);
      } else if (keep.kind === "terminal") {
        setOpenCoreTabs([]);
        setOpenHubTabs([]);
        setOpenSubagents([]);
        setOpenBackgroundTasks([]);
        setActiveAuxTab(`terminal:${keep.id}`);
      } else if (keep.kind === "hub") {
        setOpenCoreTabs([]);
        setOpenHubTabs([keep.id]);
        setOpenSubagents([]);
        setOpenBackgroundTasks([]);
        setActiveAuxTab(keep.id);
      } else if (keep.kind === "subagent") {
        setOpenCoreTabs([]);
        setOpenHubTabs([]);
        setOpenSubagents([keep.worker]);
        setOpenBackgroundTasks([]);
        setActiveAuxTab(`subagent:${keep.worker.name}`);
      } else {
        setOpenCoreTabs([]);
        setOpenHubTabs([]);
        setOpenSubagents([]);
        setOpenBackgroundTasks([keep.task]);
        setActiveAuxTab(`task:${keep.task.id}`);
      }
    },
    [openPanelFiles, openTerminalIds, visibleOpenTerminals, closePanelFilesInTurn],
  );

  const reorderCoreTab = useCallback((from: PanelTab, to: PanelTab) => {
    if (from === to) return;
    setOpenCoreTabs((prev) => {
      const fromIdx = prev.indexOf(from);
      const toIdx = prev.indexOf(to);
      if (fromIdx === -1 || toIdx === -1) return prev;
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
  }, []);

  const setTab = useCallback(
    (next: PanelTab) => {
      openCoreTab(next);
    },
    [openCoreTab],
  );

  useEffect(() => {
    if (sessionId && picked && picked !== "changes") rememberPanelTab(sessionId, picked);
  }, [sessionId, picked]);

  // A menu elsewhere asked for a tab (the session's "Ports and previews", "Changes", "Swarm", etc.).
  const skipNextPanelTab = useRef(false);
  useEffect(
    () =>
      onPanelTab((asked) => {
        if (skipNextPanelTab.current) {
          skipNextPanelTab.current = false;
          return;
        }
        takePanelTab();
        setTab(asked);
      }),
    [setTab],
  );

  useEffect(
    () =>
      onPanelFile((id) => {
        const entry = getEditors().editors.find((candidate) => candidate.id === id);
        if (!entry || entry.sessionId !== editorScopeId || !isPanelTabEntry(entry)) return;
        takePanelFile();
        setAskedFile(id);
        setActiveAuxTab(`file:${id}`);
      }),
    [editorScopeId],
  );

  // A shell of this session was opened, moved out of the dock, or asked for again.
  const showTerminalTab = useCallback(
    (id: string) => {
      const pane = getTerminalState().panes.find((candidate) => candidate.id === id);
      if (pane && pane.sessionId !== sessionId) return;
      if (!pane) {
        // The backend names it to this window in a moment: it is shown then.
        wantedTerminal.current = id;
        return;
      }
      wantedTerminal.current = null;
      if (pane.docked) setOpenTerminalIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
      setActiveAuxTab(`terminal:${id}`);
    },
    [sessionId],
  );
  useEffect(
    () =>
      onPanelTerminal((id) => {
        const pane = getTerminalState().panes.find((candidate) => candidate.id === id);
        if (pane && pane.sessionId !== sessionId) return;
        takePanelTerminal();
        showTerminalTab(id);
      }),
    [sessionId, showTerminalTab],
  );
  useEffect(() => {
    if (wantedTerminal.current && terminalsState.panes.some((pane) => pane.id === wantedTerminal.current)) showTerminalTab(wantedTerminal.current);
  }, [terminalsState.panes, showTerminalTab]);

  useEffect(
    () =>
      onPanelOverview(() => {
        setActiveAuxTab("hub");
      }),
    [],
  );

  const dragging = useRef<{ x: number; w: number } | null>(null);
  const checksMark = useChecksMark(sessionId);
  const changesSource = isGit ? (gitSource ?? localGitSource(cwd)) : null;
  const changesCount = useChangesCount(changesSource?.key);
  const changesRead = useChangesRead(changesSource?.key);

  const wantsChangesSummary = activeAuxTab === "hub" || visibleOpenCoreTabs.includes("changes");

  useEffect(() => {
    setModifiedFiles([]);
  }, [sessionId, optimistic, changesSource, wantsChangesSummary, refreshTick, statusKey]);

  // Read again when the Changes view's own list changed: it may show another scope than the whole branch this counts.
  useEffect(() => {
    if (optimistic || !changesSource || !wantsChangesSummary) return;
    let cancelled = false;
    const id = window.setTimeout(() => {
      changesSource
        .reviewRange(null, false)
        .then((range) => changesSource.changesBetween(range.base, range.head, false))
        .then((files) => {
          if (cancelled) return;
          noteChangesCount(changesSource.key, files.length);
          setModifiedFiles(
            files.map((file) => ({
              path: file.path,
              status: file.status,
              additions: file.additions,
              deletions: file.deletions,
            })),
          );
        })
        .catch(() => {
          /* The count is left unsaid; the Changes view says what went wrong. */
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [sessionId, optimistic, changesSource, wantsChangesSummary, refreshTick, statusKey, changesRead]);

  useEffect(() => {
    setSwarmWorkers([]);
    if (activeAuxTab !== "hub" || !effectiveSwarmId) return;
    let cancelled = false;
    void getSwarmSnapshot(effectiveSwarmId, swarmTarget, { withMessages: false })
      .then((snapshot) => {
        if (!cancelled) setSwarmWorkers(snapshot.workers ?? []);
      })
      .catch(() => {
        if (!cancelled) setSwarmWorkers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, activeAuxTab, effectiveSwarmId, refreshTick, swarmTarget]);

  useEffect(() => {
    if (optimistic || !isGit || (branch !== undefined && !labelMode)) return;
    let cancelled = false;
    if (!gitSource) {
      const cached = peekWorkStatus(cwd);
      if (cached) setStatus(cached);
    }
    (gitSource ? gitSource.workStatus() : fetchWorkStatus(cwd, api.workStatus))
      .then((next) => !cancelled && setStatus(next))
      .catch(() => !cancelled && setStatus(null));
    return () => {
      cancelled = true;
    };
  }, [optimistic, cwd, gitSource, branch, labelMode, refreshTick, isGit]);

  // Git paths are relative to the selected repository, which can differ from the Files root.
  const [gitWorkspace, gitRepository] = gitSource?.cloud ? gitSource.key.split("|") : [];
  const fileBase =
    fileSource?.key === gitWorkspace
      ? ""
      : gitWorkspace && fileSource?.key.startsWith(`${gitWorkspace}/`)
        ? fileSource.key.slice(gitWorkspace.length + 1)
        : null;
  const repository = gitRepository === "." ? "" : gitRepository;

  const resolvedBranch = branch === undefined ? (status?.branch ?? null) : branch;
  const targetLabel = !isGit
    ? "Folder"
    : activeAuxTab === null && tab === "changes" && labelMode === "base"
      ? null
      : labelMode === "base"
        ? `base: ${status?.defaultBranch ?? "default"}`
        : labelMode === "branch"
          ? (resolvedBranch ?? "current branch")
          : null;

  useShortcut("panel.changes", () => setTab("changes"));
  useShortcut("panel.repository", () => setTab("branch"));
  useShortcut("panel.pullRequests", () => {
    setTab("branch");
    setFocusPr((n) => n + 1);
  });
  useShortcut("panel.files", () => setTab("files"));
  useShortcut("git.uncommittedChanges", () => {
    if (!isGit) return;
    setTab("changes");
    requestUncommittedScope();
  });

  const [viewportTick, setViewportTick] = useState(0);
  // True only while Maximize/Restore animates the width; drags and window resizes stay instant.
  const [widthMotion, setWidthMotion] = useState(false);
  const reducedMotion = useReducedMotion();
  const animateWidth = widthMotion && !reducedMotion;
  const toggleMaximized = useCallback(() => {
    setWidthMotion(true);
    setMaximized((prev) => !prev);
  }, []);
  useEffect(() => {
    if (!widthMotion) return;
    // Fallback for when no transitionend fires (reduced motion, hidden window, unchanged width).
    const timer = window.setTimeout(() => setWidthMotion(false), 400);
    return () => window.clearTimeout(timer);
  }, [widthMotion, maximized]);
  const onHeaderKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // Only from the header itself, not from a menu portalled out of it. A tooltip's own Escape handling (the
      // Restore tooltip advertises Esc) marks the event handled, so that is not a reason to ignore it.
      if (e.key !== "Escape" || !maximized || !e.currentTarget.contains(e.target as Node)) return;
      e.preventDefault();
      e.stopPropagation();
      toggleMaximized();
    },
    [maximized, toggleMaximized],
  );
  const bounds = panelBounds();
  const clampedPanelWidth = clampPanelWidth(prefs.panelWidth);
  const effectivePanelWidth = maximized ? maximizedPanelWidth() : clampedPanelWidth;
  void viewportTick;

  const onDown = useCallback(
    (e: React.PointerEvent) => {
      const startW = maximized ? maximizedPanelWidth() : clampPanelWidth(prefs.panelWidth);
      // Leaving maximized by drag first eases down to the split cap instead of snapping there.
      if (maximized) setWidthMotion(true);
      dragging.current = { x: e.clientX, w: startW };
      setIsResizing(true);
      if (typeof (e.target as HTMLElement).setPointerCapture === "function") {
        try {
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          // Synthetic events in JSDOM may not have an active pointer id.
        }
      }
    },
    [prefs.panelWidth, maximized],
  );
  const onMove = useCallback((e: React.PointerEvent) => {
    const d = dragging.current;
    if (!d) return;
    const w = clampPanelWidth(d.w - (e.clientX - d.x));
    document.documentElement.style.setProperty("--panel-w", `${w}px`);
  }, []);
  const onUp = useCallback((e: React.PointerEvent) => {
    const d = dragging.current;
    if (!d) return;
    dragging.current = null;
    setIsResizing(false);
    const w = clampPanelWidth(d.w - (e.clientX - d.x));
    setMaximized(false);
    document.documentElement.style.setProperty("--panel-w", `${w}px`);
    setPrefs({ panelWidth: w });
  }, []);
  const onCancel = useCallback(() => {
    if (!dragging.current) return;
    dragging.current = null;
    setIsResizing(false);
    const targetW = maximized ? maximizedPanelWidth() : clampPanelWidth(prefs.panelWidth);
    document.documentElement.style.setProperty("--panel-w", `${targetW}px`);
  }, [prefs.panelWidth, maximized]);
  const onResizeKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const step = e.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
      const { min, max } = panelBounds();
      const cur = maximized ? max : clampPanelWidth(prefs.panelWidth);
      let next: number | null = null;
      if (e.key === "ArrowLeft") next = clampPanelWidth(cur + step);
      else if (e.key === "ArrowRight") next = clampPanelWidth(cur - step);
      else if (e.key === "Home") next = min;
      else if (e.key === "End") next = max;
      else if (e.key === "Enter") next = clampPanelWidth(PANEL_DEFAULT);
      if (next === null) return;
      e.preventDefault();
      if (maximized) setWidthMotion(true);
      setMaximized(false);
      document.documentElement.style.setProperty("--panel-w", `${next}px`);
      setPrefs({ panelWidth: next });
    },
    [prefs.panelWidth, maximized],
  );

  const openCodeFiles = useMemo(() => {
    const seen = new Set<string>();
    const list: { id: string; name: string; rel: string }[] = [];
    for (const entry of openPanelFiles) {
      if (isReviewEditor(entry)) continue;
      seen.add(entry.rel);
      list.push({ id: entry.id, name: entry.name, rel: entry.rel });
    }
    for (const entry of editorsState.editors) {
      if (entry.sessionId !== editorScopeId || isPanelEditor(entry) || isReviewEditor(entry)) continue;
      if (seen.has(entry.rel)) continue;
      seen.add(entry.rel);
      list.push({ id: entry.id, name: entry.name, rel: entry.rel });
    }
    return list;
  }, [openPanelFiles, editorsState.editors, editorScopeId]);

  const hubSubagents = useMemo(() => {
    const byName = new Map<string, SwarmWorker>();
    for (const worker of swarmWorkers) byName.set(worker.name, worker);
    for (const worker of openSubagents) byName.set(worker.name, worker);
    return [...byName.values()];
  }, [swarmWorkers, openSubagents]);

  const backgroundTasks = useMemo<RightPanelBackgroundTask[]>(() => {
    const localTasks: RightPanelBackgroundTask[] = sessionId
      ? terminalsState.panes
          .filter((pane) => pane.sessionId === sessionId && !pane.hidden)
          .map((pane, idx) => ({
            id: pane.id,
            paneId: pane.id,
            label: pane.title?.trim() || `Shell ${idx + 1}`,
            status: !pane.exited ? "running" : pane.exitCode && pane.exitCode !== 0 ? "error" : "done",
          }))
      : [];
    if (!externalBackgroundTasks?.length) return localTasks;
    const seen = new Set(localTasks.map((task) => task.id));
    return [...localTasks, ...externalBackgroundTasks.filter((task) => !seen.has(task.id))];
  }, [terminalsState.panes, sessionId, externalBackgroundTasks]);

  const { artifacts: localArtifacts } = useLocalArtifacts(
    hasLocalArtifacts && sessionId ? sessionId : "",
    activeAuxTab === "hub" && hasLocalArtifacts,
  );

  const needsHubOverview = activeAuxTab === "hub";
  const needsBackgroundTasks = needsHubOverview || Boolean(activeAuxTab?.startsWith("task:"));
  const overviewTranscript = useMemo(
    () => (needsHubOverview || needsBackgroundTasks) && events.length > 0
      ? getOverviewTranscript(events)
      : undefined,
    [needsHubOverview, needsBackgroundTasks, events, version],
  );
  const overviewPullRequests = useOverviewPullRequests(
    cwd,
    needsHubOverview && isGit && !optimistic && !gitSource?.cloud ? sessionId : undefined,
    needsHubOverview ? events : EMPTY_OVERVIEW_EVENTS,
    needsHubOverview ? version : 0,
    `${focusPr}:${refreshTick}:${statusKey}`,
  );
  const overviewSubagents = useMemo(
    () => (needsHubOverview ? extractOverviewSubagents(events, hubSubagents, overviewTranscript) : []),
    [needsHubOverview, events, hubSubagents, overviewTranscript, version],
  );
  const overviewBackgroundTasks = useMemo(() => {
    if (!needsBackgroundTasks) return [];
    const extracted = extractOverviewBackgroundTasks(events, backgroundTasks, overviewTranscript);
    return extracted.map((task) =>
      task.status === "running" && isBackgroundTaskKilled(task.id)
        ? { ...task, status: "done" as const }
        : task,
    );
  }, [needsBackgroundTasks, events, backgroundTasks, overviewTranscript, version, isBackgroundTaskKilled]);
  const overviewGoals = useMemo(
    () => (needsHubOverview ? extractOverviewGoals(events, overviewTranscript) : []),
    [needsHubOverview, events, overviewTranscript, version],
  );
  const overviewArtifacts = useMemo(
    () => (needsHubOverview ? extractOverviewArtifacts(events, Array.isArray(localArtifacts) ? localArtifacts : [], overviewTranscript) : []),
    [needsHubOverview, events, localArtifacts, overviewTranscript, version],
  );
  const overviewUploads = useMemo(
    () => (needsHubOverview ? extractOverviewUploads(events) : []),
    [needsHubOverview, events, version],
  );

  const activePanelFile = useMemo(() => {
    if (!activeAuxTab || !activeAuxTab.startsWith("file:")) return null;
    const targetId = activeAuxTab.slice("file:".length);
    return openPanelFiles.find((entry) => entry.id === targetId) ?? null;
  }, [activeAuxTab, openPanelFiles]);

  const activeSubagent = useMemo(() => {
    if (!activeAuxTab || !activeAuxTab.startsWith("subagent:")) return null;
    const targetName = activeAuxTab.slice("subagent:".length);
    return openSubagents.find((worker) => worker.name === targetName) ?? null;
  }, [activeAuxTab, openSubagents]);

  const liveBackgroundTaskById = useMemo(
    () => new Map(overviewBackgroundTasks.map((task) => [task.id, task])),
    [overviewBackgroundTasks],
  );

  const activeBackgroundTask = useMemo(() => {
    if (!activeAuxTab || !activeAuxTab.startsWith("task:")) return null;
    const targetId = activeAuxTab.slice("task:".length);
    const open = openBackgroundTasks.find((entry) => entry.id === targetId);
    if (!open) return null;
    const fresh = liveBackgroundTaskById.get(targetId);
    return fresh ? { ...open, ...fresh } : open;
  }, [activeAuxTab, openBackgroundTasks, liveBackgroundTaskById]);

  const focusBackgroundTask = useCallback(
    (taskId: string) => {
      if (visibleOpenTerminals.some((pane) => pane.id === taskId)) {
        setActiveAuxTab(`terminal:${taskId}`);
        return;
      }
      if (sessionDockPanes.some((pane) => pane.id === taskId)) {
        const nextIds = openTerminalIds.includes(taskId)
          ? openTerminalIds
          : [...openTerminalIds, taskId];
        savePersistedTerminalIds(sessionId, nextIds);
        setOpenTerminalIds(nextIds);
        setActiveAuxTab(`terminal:${taskId}`);
        return;
      }
      const matched = liveBackgroundTaskById.get(taskId)
        ?? (needsBackgroundTasks ? undefined : extractOverviewBackgroundTasks(events, backgroundTasks).find((task) => task.id === taskId));
      if (matched) {
        if (externalBackgroundTasks?.some((t) => t.id === taskId) && onFocusExternalTerminal) {
          onFocusExternalTerminal(taskId);
          return;
        }
        openBackgroundTaskTab(matched);
        return;
      }
      if (onFocusExternalTerminal && externalBackgroundTasks?.some((t) => t.id === taskId)) {
        onFocusExternalTerminal(taskId);
        return;
      }
      openBackgroundTaskTab({
        id: taskId,
        label: taskId,
        status: "running",
        kind: "shell",
      });
    },
    [
      visibleOpenTerminals,
      sessionDockPanes,
      openTerminalIds,
      sessionId,
      liveBackgroundTaskById,
      needsBackgroundTasks,
      events,
      backgroundTasks,
      externalBackgroundTasks,
      onFocusExternalTerminal,
      openBackgroundTaskTab,
    ],
  );

  const focusBackgroundTaskRef = useRef(focusBackgroundTask);
  focusBackgroundTaskRef.current = focusBackgroundTask;

  useEffect(() => {
    const pendingTaskId = takePanelBackgroundTask();
    if (pendingTaskId) {
      focusBackgroundTaskRef.current(pendingTaskId);
    }
    return onPanelBackgroundTask((taskId) => {
      takePanelBackgroundTask();
      focusBackgroundTaskRef.current(taskId);
    });
  }, []);

  const effectiveCoreTab =
    !isSwitchingSession && activeAuxTab === null && tab !== null && visibleOpenCoreTabs.includes(tab)
      ? tab
      : null;
  // From one chat of a bot to the next the page stays on screen: it is the same bot's.
  const showsBotPage =
    effectiveCoreTab === "bot" || (isSwitchingSession && activeAuxTab === null && choice.tab === "bot" && visibleOpenCoreTabs.includes("bot"));
  const hasAnySelectedTab =
    effectiveCoreTab !== null ||
    (activeAuxTab !== null && activeAuxTab !== "hub");

  if (effectiveCoreTab !== null) {
    lastNonHubTabRef.current = { kind: "core", id: effectiveCoreTab };
  } else if (activeAuxTab !== null && activeAuxTab !== "hub") {
    lastNonHubTabRef.current = { kind: "aux", tab: activeAuxTab };
  }

  // Close Tab is this panel's while it was the last thing used, before the chat's: it closes the tab on screen here.
  // With no tab open here it closes nothing, so a press too many never reaches the chat behind.
  useShortcut("session.closeTab", () => {
    if (getEditors().lastFocused !== "editor") return false;
    // A shell in the dock has its own row of tabs: the panel's tab above it is not what is meant.
    if (document.activeElement?.closest("[data-panel-dock]")) return;
    const aux = activeAuxTab;
    if (aux === null) {
      if (effectiveCoreTab !== null) closeCoreTab(effectiveCoreTab);
    } else if (aux.startsWith("file:")) {
      void closePanelFileTab(aux.slice("file:".length));
    } else if (aux.startsWith("terminal:")) {
      const pane = visibleOpenTerminals.find((candidate) => candidate.id === aux.slice("terminal:".length));
      if (pane) closePanelTerminalTab(pane.id);
    } else if (aux.startsWith("subagent:")) closeSubagentTab(aux.slice("subagent:".length));
    else if (aux.startsWith("task:")) closeBackgroundTaskTab(aux.slice("task:".length));
    else if (aux === "side-question" || aux === "plugins") closeHubTab(aux);
  }, { priority: 1 });
  // Hidden, the panel is no longer what was last used.
  useEffect(() => () => setLastFocused("chat"), []);

  const onTabListKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const container = tabListRef.current;
    if (!container) return;
    const tabs = [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
    if (tabs.length === 0) return;
    const currentTab = (event.target as HTMLElement | null)?.closest<HTMLElement>('[role="tab"]');
    const at = currentTab ? tabs.indexOf(currentTab) : -1;
    if (at < 0) return;
    const nextIdx =
      event.key === "ArrowRight"
        ? (at + 1) % tabs.length
        : event.key === "ArrowLeft"
          ? (at - 1 + tabs.length) % tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : null;
    if (nextIdx === null) return;
    event.preventDefault();
    const target = tabs[nextIdx];
    target?.focus();
    target?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, []);

  useEffect(() => {
    const selectedEl = tabListRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    // With its close button, which stands beside it.
    (selectedEl?.parentElement ?? selectedEl)?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [
    effectiveCoreTab,
    activeAuxTab,
    visibleOpenCoreTabs.length,
    openPanelFiles.length,
    visibleOpenTerminals.length,
    openHubTabs.length,
    openSubagents.length,
    openBackgroundTasks.length,
  ]);

  useEffect(() => {
    const el = tabListRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      el.scrollLeft += event.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const handleOpenModifiedFileFromHub = useCallback(
    (path: string) => {
      const entry = modifiedFiles.find((file) => file.path === path);
      if (entry?.status === "deleted") {
        openCoreTab("changes");
        setSelectedDiffRequest((prev) => ({ path, seq: (prev?.seq ?? 0) + 1 }));
        return;
      }
      handleOpenPanelFile(path);
    },
    [modifiedFiles, openCoreTab, handleOpenPanelFile],
  );

  const handleOpenUrlFromHub = useCallback(
    (url: string) => {
      if (browser && sessionId) {
        if (isArtifactPreviewUrl(url)) {
          setPendingArtifactUrl((prev) => ({ url, seq: (prev?.seq ?? 0) + 1 }));
        } else {
          void openBrowserPage(cwd, url).catch(reportError("Couldn’t open the page"));
        }
        openCoreTab("browser");
      } else if (cloudDesktop) {
        openCoreTab("computer");
      } else {
        void openExternalWebUrl(url).catch(reportError("Couldn’t open the page"));
      }
    },
    [browser, sessionId, cwd, cloudDesktop, openCoreTab],
  );

  const handleOpenPullRequestFromHub = useCallback(
    (pr: RightPanelPullRequestSummary) => {
      if (pr.url && pr.source !== "linked") {
        if (browser && sessionId) {
          handleOpenUrlFromHub(pr.url);
        } else {
          void openExternalWebUrl(pr.url).catch(() => {
            openCoreTab("branch");
          });
        }
        return;
      }
      openCoreTab("branch");
    },
    [browser, sessionId, handleOpenUrlFromHub, openCoreTab],
  );

  useEffect(() => {
    const style = document.documentElement.style;
    const apply = () => {
      const targetW = `${maximized ? maximizedPanelWidth() : clampPanelWidth(prefs.panelWidth)}px`;
      if (style.getPropertyValue("--panel-w") === targetW) return false;
      style.setProperty("--panel-w", targetW);
      return true;
    };
    const sync = () => {
      apply();
      setViewportTick((n) => n + 1);
    };
    apply();
    window.addEventListener("resize", sync);
    const cleanups = [() => window.removeEventListener("resize", sync)];
    // Maximized, the panel fills the room beside the sidebar, so it follows the sidebar too: shown, hidden or
    // resized (frame by frame as it slides), Restore and Hide panel never leave the window nor a chat strip return.
    if (maximized) {
      const follow = () => {
        if (apply()) setViewportTick((n) => n + 1);
      };
      const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(follow);
      let watched: HTMLElement | null = null;
      const watch = () => {
        const next = sidebarSpace();
        if (next !== watched) {
          if (watched) resize?.unobserve(watched);
          if (next) resize?.observe(next);
          watched = next;
        }
        follow();
      };
      watch();
      const shell = document.querySelector("[data-workspace-shell]");
      if (shell && typeof MutationObserver !== "undefined") {
        const mounts = new MutationObserver(watch);
        mounts.observe(shell, { childList: true });
        cleanups.push(() => mounts.disconnect());
      }
      cleanups.push(() => resize?.disconnect());
    }
    return () => cleanups.forEach((cleanup) => cleanup());
  }, [prefs.panelWidth, maximized]);

  const openTabCount =
    visibleOpenCoreTabs.length +
    openPanelFiles.length +
    visibleOpenTerminals.length +
    openHubTabs.length +
    openSubagents.length +
    openBackgroundTasks.length;
  // On Windows the row ends with the window's own buttons, and at its usual width the panel has room for either the
  // label or a second tab. The tabs come first; the label is back on a wider panel.
  const targetFits = !isWindows || openTabCount === 0 || maximized || clampedPanelWidth >= TARGET_LABEL_MIN_WIDTH;

  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const aside = panelRef.current;
    const isZoomedTakeover = () =>
      Boolean(aside?.closest("[data-compact-navigation]")) &&
      typeof window !== "undefined" &&
      (Boolean(window.matchMedia?.("(max-width: 560px)").matches) || (window.innerWidth > 0 && window.innerWidth <= 560));
    if (!isZoomedTakeover()) return;
    const openFrame = requestAnimationFrame(() => {
      const target =
        aside?.querySelector<HTMLElement>('[role="tablist"] [role="tab"][aria-selected="true"]') ??
        aside?.querySelector<HTMLElement>('[role="tablist"] [role="tab"]') ??
        aside?.querySelector<HTMLElement>('[data-testid="right-panel-close"]');
      if (!target) return;
      target.dataset.suppressFocusTooltip = "1";
      target.focus();
      delete target.dataset.suppressFocusTooltip;
    });
    return () => {
      cancelAnimationFrame(openFrame);
      requestAnimationFrame(() => {
        if (document.querySelector("[data-right-panel]")) return;
        const trigger = document.querySelector<HTMLElement>("[data-inset-sheet-frame] [aria-label='Show panel']");
        if (!trigger) return;
        trigger.dataset.suppressFocusTooltip = "1";
        trigger.focus();
        delete trigger.dataset.suppressFocusTooltip;
      });
    };
  }, []);

  return (
    <aside
      ref={panelRef}
      data-right-panel=""
      onPointerDownCapture={() => setLastFocused("editor")}
      onFocusCapture={() => setLastFocused("editor")}
      data-maximized={maximized ? "true" : "false"}
      data-width-motion={widthMotion ? "true" : undefined}
      onTransitionEnd={(e) => {
        if (e.target === e.currentTarget && e.propertyName === "width") setWidthMotion(false);
      }}
      className={cn(
        // The divider is an inset shadow on an overlay, so it never adds a pixel of layout and paints above the sheets.
        "relative flex h-full w-(--panel-w) shrink-0 flex-col bg-background",
        "after:pointer-events-none after:absolute after:inset-y-0 after:left-0 after:z-10 after:w-px after:shadow-[inset_1px_0_0_var(--hairline)]",
        animateWidth &&
          "overflow-x-clip transition-[width] duration-(--duration-panel) ease-(--ease-out-soft) motion-reduce:transition-none",
      )}
    >
      {/* Calm hairline + centered accent rail resize handle matching SplitPaneTree */}
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="Resize right panel"
        aria-valuenow={effectivePanelWidth}
        aria-valuemin={bounds.min}
        aria-valuemax={bounds.max}
        data-dragging={isResizing ? "true" : "false"}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onCancel}
        onKeyDown={onResizeKeyDown}
        onDoubleClick={() => {
          if (maximized) setWidthMotion(true);
          setMaximized(false);
          setPrefs({ panelWidth: clampPanelWidth(PANEL_DEFAULT) });
        }}
        className="group/sash absolute -left-1 top-0 z-20 h-full w-2 cursor-col-resize select-none touch-none outline-none"
        data-testid="right-panel-resize"
      >
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-y-0 left-1/2 w-[2px] -translate-x-1/2 transition-[opacity,background-color] duration-150",
            isResizing
              ? "bg-accent opacity-100"
              : "bg-accent/80 opacity-0 group-hover/sash:opacity-100 group-focus-visible/sash:bg-accent group-focus-visible/sash:opacity-100",
          )}
        />
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute left-1/2 top-1/2 h-7 w-1 -translate-x-1/2 -translate-y-1/2 rounded-md border border-hairline-strong bg-popover shadow-surface transition-opacity duration-150",
            isResizing
              ? "border-accent bg-accent opacity-100"
              : "opacity-0 group-hover/sash:opacity-90 group-focus-visible/sash:border-accent group-focus-visible/sash:bg-accent group-focus-visible/sash:opacity-100",
          )}
        />
      </div>

      {/* Top tab strip aligned flush with the main header row. It keeps the panel's target width while the
          width animates, so labels never squeeze; Escape inside it restores a maximized panel. */}
      <div
        data-tauri-drag-region="deep"
        data-testid="right-panel-header"
        onKeyDown={onHeaderKeyDown}
        className="@container/panel-header flex h-(--titlebar-h) min-w-(--panel-w) shrink-0 items-center gap-1 bg-background pl-1.5 pr-2"
      >
        <div
          ref={tabListRef}
          role="tablist"
          aria-label="Panel views"
          aria-orientation="horizontal"
          onKeyDown={onTabListKeyDown}
          onScroll={updateTabOverflow}
          data-overflow-start={tabOverflow.start || undefined}
          data-overflow-end={tabOverflow.end || undefined}
          className={cn(
            "scrollbar-none flex h-full min-w-0 items-center gap-1 overflow-x-auto px-0.5",
            // Fade the clipped edge(s) when the strip overflows.
            tabOverflow.start && tabOverflow.end
              ? "[mask-image:linear-gradient(to_right,transparent,black_16px,black_calc(100%-16px),transparent)]"
              : tabOverflow.start
                ? "[mask-image:linear-gradient(to_right,transparent,black_16px)]"
                : tabOverflow.end && "[mask-image:linear-gradient(to_left,transparent,black_16px)]",
          )}
        >
          {(() => {
            const totalOpenTabs =
              visibleOpenCoreTabs.length +
              openPanelFiles.length +
              visibleOpenTerminals.length +
              openHubTabs.length +
              openSubagents.length +
              openBackgroundTasks.length;
            return (
              <>
          {visibleOpenCoreTabs.map((id, idx) => {
            const meta = TAB_BY_ID.get(id);
            if (!meta) return null;
            const Icon = meta.icon;
            const tabLabel = id === "computer" && cloudDesktop ? "Desktop" : meta.label;
            const active = effectiveCoreTab === id;
            const tabStop = active || (!hasAnySelectedTab && idx === 0);
            return (
              <ContextMenu key={id}>
                <ContextMenuTrigger asChild>
                  <span
                    draggable={visibleOpenCoreTabs.length > 1}
                    onDragStart={(e) => {
                      setDraggedCoreTab(id);
                      e.dataTransfer?.setData("text/plain", id);
                    }}
                    onDragOver={(e) => {
                      if (draggedCoreTab && draggedCoreTab !== id) e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (draggedCoreTab) reorderCoreTab(draggedCoreTab, id);
                      setDraggedCoreTab(null);
                    }}
                    onDragEnd={() => setDraggedCoreTab(null)}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        closeCoreTab(id);
                      }
                    }}
                    className={cn(
                      "group/tab inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md pl-1.5 pr-0.5 text-body font-medium whitespace-nowrap transition-colors has-[[role=tab]:focus-visible]:ring-2 has-[[role=tab]:focus-visible]:ring-inset has-[[role=tab]:focus-visible]:ring-ring/50",
                      active
                        ? "bg-veil-strong text-foreground"
                        : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                      draggedCoreTab === id && "opacity-60",
                    )}
                  >
                    <WithTooltip
                      overControls
                      label={id === "branch" && checksMark === "failed" ? "Checks · failing" : tabLabel}
                      shortcut={meta.shortcut}
                    >
                      <button
                        type="button"
                        role="tab"
                        data-testid={`panel-core-tab-${id}`}
                        onFocus={(event) => {
                          if (event.currentTarget.dataset.suppressFocusTooltip) {
                            delete event.currentTarget.dataset.suppressFocusTooltip;
                            event.preventDefault();
                          }
                        }}
                        onClick={(event) => {
                          // WebKit can leave a pointer-selected tab's tooltip over the controls below it.
                          if (event.detail > 0) event.currentTarget.blur();
                          openCoreTab(id);
                        }}
                        aria-selected={active}
                        tabIndex={tabStop ? 0 : -1}
                        className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded px-0.5 whitespace-nowrap outline-none"
                      >
                        <Icon aria-hidden className="size-3.5 shrink-0" />
                        <span className={LABEL_YIELDS}>{tabLabel}</span>
                        {id === "swarm" && effectiveSwarmId && (
                          <span
                            className="inline-block size-1.5 rounded-full bg-accent"
                            role="img"
                            aria-label="active team"
                            data-testid="panel-swarm-active"
                          />
                        )}
                        {id === "ports" && portsCount > 0 && (
                          <span
                            className="font-normal tabular-nums text-faint"
                            data-testid="panel-ports-count"
                          >
                            {portsCount}
                          </span>
                        )}
                        {id === "changes" && changesCount != null && changesCount > 0 && (
                          <span
                            className="font-mono text-code tabular-nums text-faint"
                            data-testid="panel-changes-count"
                          >
                            {changesCount}
                          </span>
                        )}
                        {id === "branch" && checksMark === "failed" && (
                          <span
                            className="inline-block size-1.5 rounded-full bg-destructive"
                            role="img"
                            aria-label="failing"
                            data-testid="panel-checks-failing"
                          />
                        )}
                      </button>
                    </WithTooltip>
                    <button
                      type="button"
                      data-testid={`panel-core-tab-close-${id}`}
                      aria-label={`Close ${tabLabel} tab`}
                      onClick={() => closeCoreTab(id)}
                      className={cn(
                        "grid size-5 shrink-0 place-items-center rounded text-faint outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50",
                        active
                          ? "opacity-75 hover:opacity-100"
                          : "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100",
                      )}
                    >
                      <X aria-hidden className="size-2.5" />
                    </button>
                  </span>
                </ContextMenuTrigger>
                <ContextMenuContent className="min-w-44">
                  <ContextMenuItem onSelect={() => closeCoreTab(id)}>Close tab</ContextMenuItem>
                  <ContextMenuItem
                    disabled={totalOpenTabs <= 1}
                    onSelect={() => void closeOtherPanelTabs({ kind: "core", id })}
                  >
                    Close other tabs
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => void closeAllPanelTabs()}>Close all tabs</ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}

          {openPanelFiles.map((entry, idx) => {
            const key: AuxPanelTab = `file:${entry.id}`;
            const active = activeAuxTab === key;
            const tabStop = active || (!hasAnySelectedTab && visibleOpenCoreTabs.length === 0 && idx === 0);
            return (
              <ContextMenu key={entry.id}>
                <ContextMenuTrigger asChild>
                  <span
                    onAuxClick={(event) => {
                      if (event.button === 1) void closePanelFileTab(entry.id);
                    }}
                    className={cn(
                      "group/tab inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md pl-1.5 pr-0.5 text-body font-medium whitespace-nowrap transition-colors has-[[role=tab]:focus-visible]:ring-2 has-[[role=tab]:focus-visible]:ring-inset has-[[role=tab]:focus-visible]:ring-ring/50",
                      active
                        ? "bg-veil-strong text-foreground"
                        : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                    )}
                  >
                    <WithTooltip overControls label={panelEntryTitle(entry)}>
                      <button
                        type="button"
                        role="tab"
                        data-testid={panelEntryTestId(entry, "tab")}
                        aria-selected={active}
                        tabIndex={tabStop ? 0 : -1}
                        onFocus={(event) => {
                          if (event.currentTarget.dataset.suppressFocusTooltip) {
                            delete event.currentTarget.dataset.suppressFocusTooltip;
                            event.preventDefault();
                          }
                        }}
                        onClick={(event) => {
                          // WebKit can leave a pointer-selected tab's tooltip over the controls below it.
                          if (event.detail > 0) event.currentTarget.blur();
                          setActiveAuxTab(key);
                        }}
                        className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded px-0.5 whitespace-nowrap outline-none"
                      >
                        <PanelEntryIcon entry={entry} />
                        <span className="max-w-32 truncate">{entry.name}</span>
                        {entry.dirty && (
                          <span role="img" className="size-1.5 shrink-0 rounded-full bg-warning" aria-label="Unsaved" />
                        )}
                      </button>
                    </WithTooltip>
                    <button
                      type="button"
                      data-testid={panelEntryTestId(entry, "tab-close")}
                      aria-label={`Close ${entry.name} tab`}
                      onClick={() => void closePanelFileTab(entry.id)}
                      className={cn(
                        "grid size-5 shrink-0 place-items-center rounded text-faint outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50",
                        active
                          ? "opacity-75 hover:opacity-100"
                          : "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100",
                      )}
                    >
                      <X aria-hidden className="size-2.5" />
                    </button>
                  </span>
                </ContextMenuTrigger>
                <ContextMenuContent className="min-w-44">
                  <ContextMenuItem onSelect={() => void closePanelFileTab(entry.id)}>Close tab</ContextMenuItem>
                  <ContextMenuItem
                    disabled={totalOpenTabs <= 1}
                    onSelect={() => void closeOtherPanelTabs({ kind: "file", id: entry.id })}
                  >
                    Close other tabs
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => void closeAllPanelTabs()}>Close all tabs</ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}

          {visibleOpenTerminals.map((pane, idx) => {
            const key: AuxPanelTab = `terminal:${pane.id}`;
            const active = activeAuxTab === key;
            const label = pane.title || `Terminal ${idx + 1}`;
            const tabStop =
              active ||
              (!hasAnySelectedTab &&
                visibleOpenCoreTabs.length === 0 &&
                openPanelFiles.length === 0 &&
                idx === 0);
            return (
              <ContextMenu key={key}>
                <ContextMenuTrigger asChild>
                  <span
                    onAuxClick={(event) => {
                      if (event.button === 1) closePanelTerminalTab(pane.id);
                    }}
                    className={cn(
                      "group/tab inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md pl-1.5 pr-0.5 text-body font-medium whitespace-nowrap transition-colors has-[[role=tab]:focus-visible]:ring-2 has-[[role=tab]:focus-visible]:ring-inset has-[[role=tab]:focus-visible]:ring-ring/50",
                      active
                        ? "bg-veil-strong text-foreground"
                        : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                    )}
                  >
                    <button
                      type="button"
                      role="tab"
                      data-testid={`panel-terminal-tab-${pane.id}`}
                      aria-selected={active}
                      tabIndex={tabStop ? 0 : -1}
                      title={label}
                      onClick={() => setActiveAuxTab(key)}
                      className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded px-0.5 whitespace-nowrap outline-none"
                    >
                      <SquareTerminal aria-hidden className="size-3.5 shrink-0" />
                      <span className="max-w-32 truncate">{label}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`panel-terminal-tab-close-${pane.id}`}
                      aria-label={`Close ${label} tab`}
                      onClick={() => closePanelTerminalTab(pane.id)}
                      className={cn(
                        "grid size-5 shrink-0 place-items-center rounded text-faint outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50",
                        active
                          ? "opacity-75 hover:opacity-100"
                          : "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100",
                      )}
                    >
                      <X aria-hidden className="size-2.5" />
                    </button>
                  </span>
                </ContextMenuTrigger>
                <ContextMenuContent className="min-w-44">
                  <ContextMenuItem onSelect={() => closePanelTerminalTab(pane.id)}>Close tab</ContextMenuItem>
                  <ContextMenuItem
                    disabled={totalOpenTabs <= 1}
                    onSelect={() => void closeOtherPanelTabs({ kind: "terminal", id: pane.id })}
                  >
                    Close other tabs
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => void closeAllPanelTabs()}>Close all tabs</ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}

          {openHubTabs.map((hubId, idx) => {
            const meta = HUB_TAB_META[hubId];
            const Icon = meta.icon;
            const active = activeAuxTab === hubId;
            const tabStop =
              active ||
              (!hasAnySelectedTab &&
                visibleOpenCoreTabs.length === 0 &&
                openPanelFiles.length === 0 &&
                visibleOpenTerminals.length === 0 &&
                idx === 0);
            return (
              <span
                key={`hub-${hubId}`}
                className={cn(
                  "group/tab inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md pl-1.5 pr-0.5 text-body font-medium whitespace-nowrap transition-colors has-[[role=tab]:focus-visible]:ring-2 has-[[role=tab]:focus-visible]:ring-inset has-[[role=tab]:focus-visible]:ring-ring/50",
                  active
                    ? "bg-veil-strong text-foreground"
                    : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  data-testid={`panel-hub-tab-${hubId}`}
                  aria-selected={active}
                  tabIndex={tabStop ? 0 : -1}
                  onClick={() => setActiveAuxTab(hubId)}
                  className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded px-0.5 whitespace-nowrap outline-none"
                >
                  <Icon aria-hidden className="size-3.5 shrink-0" />
                  <span>{meta.label}</span>
                </button>
                <button
                  type="button"
                  data-testid={`panel-hub-tab-close-${hubId}`}
                  aria-label={`Close ${meta.label} tab`}
                  onClick={() => closeHubTab(hubId)}
                  className={cn(
                    "grid size-5 shrink-0 place-items-center rounded text-faint outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50",
                    active
                      ? "opacity-75 hover:opacity-100"
                      : "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100",
                  )}
                >
                  <X aria-hidden className="size-2.5" />
                </button>
              </span>
            );
          })}

          {openSubagents.map((worker, idx) => {
            const key: AuxPanelTab = `subagent:${worker.name}`;
            const active = activeAuxTab === key;
            const tabStop =
              active ||
              (!hasAnySelectedTab &&
                visibleOpenCoreTabs.length === 0 &&
                openPanelFiles.length === 0 &&
                visibleOpenTerminals.length === 0 &&
                openHubTabs.length === 0 &&
                idx === 0);
            return (
              <span
                key={key}
                className={cn(
                  "group/tab inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md pl-1.5 pr-0.5 text-body font-medium whitespace-nowrap transition-colors has-[[role=tab]:focus-visible]:ring-2 has-[[role=tab]:focus-visible]:ring-inset has-[[role=tab]:focus-visible]:ring-ring/50",
                  active
                    ? "bg-veil-strong text-foreground"
                    : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  data-testid={`panel-subagent-tab-${worker.name}`}
                  aria-selected={active}
                  tabIndex={tabStop ? 0 : -1}
                  title={`@${worker.name}`}
                  onClick={() => setActiveAuxTab(key)}
                  className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded px-0.5 whitespace-nowrap outline-none"
                >
                  {/* Busy turns; done is one dot; anything else (idle, held up by another worker, stopped) is neutral and still. */}
                  <StatusPinwheel
                    state={worker.state === "working" ? "working" : worker.state === "done" ? "done" : "stopped"}
                    decorative
                    className="size-3"
                  />
                  <span className="max-w-32 truncate">@{worker.name}</span>
                </button>
                <button
                  type="button"
                  data-testid={`panel-subagent-tab-close-${worker.name}`}
                  aria-label={`Close @${worker.name} tab`}
                  onClick={() => closeSubagentTab(worker.name)}
                  className={cn(
                    "grid size-5 shrink-0 place-items-center rounded text-faint outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50",
                    active
                      ? "opacity-75 hover:opacity-100"
                      : "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100",
                  )}
                >
                  <X aria-hidden className="size-2.5" />
                </button>
              </span>
            );
          })}
          {openBackgroundTasks.map((openTask, idx) => {
            const task = liveBackgroundTaskById.get(openTask.id) ?? openTask;
            const key: AuxPanelTab = `task:${task.id}`;
            const active = activeAuxTab === key;
            const tabStop =
              active ||
              (!hasAnySelectedTab &&
                visibleOpenCoreTabs.length === 0 &&
                openPanelFiles.length === 0 &&
                visibleOpenTerminals.length === 0 &&
                openHubTabs.length === 0 &&
                openSubagents.length === 0 &&
                idx === 0);
            return (
              <span
                key={key}
                className={cn(
                  "group/tab inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md pl-1.5 pr-0.5 text-body font-medium whitespace-nowrap transition-colors has-[[role=tab]:focus-visible]:ring-2 has-[[role=tab]:focus-visible]:ring-inset has-[[role=tab]:focus-visible]:ring-ring/50",
                  active
                    ? "bg-veil-strong text-foreground"
                    : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  data-testid={`panel-task-tab-${task.id}`}
                  aria-selected={active}
                  tabIndex={tabStop ? 0 : -1}
                  title={task.command ? `${task.label} — ${task.command}` : task.label}
                  onClick={() => setActiveAuxTab(key)}
                  className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded px-0.5 whitespace-nowrap outline-none"
                >
                  <StatusPinwheel
                    state={task.status === "running" ? "working" : task.status === "error" ? "failed" : "done"}
                    decorative
                    className="size-3"
                  />
                  <span className="max-w-36 truncate">{task.label}</span>
                </button>
                <button
                  type="button"
                  data-testid={`panel-task-tab-close-${task.id}`}
                  aria-label={`Close ${task.label} tab`}
                  onClick={() => closeBackgroundTaskTab(task.id)}
                  className={cn(
                    "grid size-5 shrink-0 place-items-center rounded text-faint outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50",
                    active
                      ? "opacity-75 hover:opacity-100"
                      : "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100",
                  )}
                >
                  <X aria-hidden className="size-2.5" />
                </button>
              </span>
            );
          })}
              </>
            );
          })()}
        </div>

        {/* + sits right after the last tab, outside the scrollable tablist so it never scrolls out of sight.
            With no tab open the panel already shows the launcher, so a lone + would only repeat it. */}
        {openTabCount > 0 && (
        <WithTooltip overControls label="New tab">
          <Button
            variant="ghost"
            size="icon-xs"
            data-testid="right-panel-new-tab"
            aria-label="New panel tab"
            aria-pressed={activeAuxTab === "hub"}
            className={cn(
              "shrink-0 rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
              activeAuxTab === "hub" && "bg-veil-strong text-foreground",
            )}
            onClick={(event) => {
              // WebKit can leave a pointer-selected header button's tooltip over the controls below it.
              if (event.detail > 0) event.currentTarget.blur();
              if (activeAuxTab === "hub") {
                const last = lastNonHubTabRef.current;
                if (last?.kind === "core" && visibleOpenCoreTabs.includes(last.id)) {
                  openCoreTab(last.id);
                  return;
                }
                if (last?.kind === "aux") {
                  const aux = last.tab;
                  const stillOpen =
                    (aux.startsWith("file:") &&
                      openPanelFiles.some((entry) => entry.id === aux.slice("file:".length))) ||
                    (aux.startsWith("terminal:") &&
                      visibleOpenTerminals.some((pane) => pane.id === aux.slice("terminal:".length))) ||
                    (aux.startsWith("subagent:") &&
                      openSubagents.some((worker) => worker.name === aux.slice("subagent:".length))) ||
                    (aux.startsWith("task:") &&
                      openBackgroundTasks.some((entry) => entry.id === aux.slice("task:".length))) ||
                    ((aux === "side-question" || aux === "plugins") && openHubTabs.includes(aux));
                  if (stillOpen) {
                    setActiveAuxTab(aux);
                    return;
                  }
                }
                if (visibleOpenCoreTabs.length > 0) {
                  showOpenCoreTab();
                } else if (openPanelFiles.length > 0) {
                  setActiveAuxTab(`file:${openPanelFiles[openPanelFiles.length - 1].id}`);
                } else if (visibleOpenTerminals.length > 0) {
                  setActiveAuxTab(`terminal:${visibleOpenTerminals[visibleOpenTerminals.length - 1].id}`);
                } else if (openHubTabs.length > 0) {
                  setActiveAuxTab(openHubTabs[openHubTabs.length - 1]);
                } else if (openSubagents.length > 0) {
                  setActiveAuxTab(`subagent:${openSubagents[openSubagents.length - 1].name}`);
                }
              } else {
                openHubTab("hub");
              }
            }}
          >
            <Plus />
          </Button>
        </WithTooltip>
        )}

        {/* Corner pair: [Maximize/Restore][Hide panel]. The toggle is always last and lines up with the
            middle header's Show panel button (size-7, gap-0.5, pr-2). */}
        <div className={cn("ml-auto flex shrink-0 items-center gap-0.5", WINDOW_BUTTONS_CLOSE_UP)}>
          {targetLabel && targetFits && (
            <span
              data-panel-target=""
              className={cn(
                "max-w-24 truncate px-1 font-mono text-code text-faint",
                openTabCount > 0 ? "@max-[340px]/panel-header:hidden" : "@max-[220px]/panel-header:hidden",
              )}
              title={targetLabel}
            >
              {targetLabel}
            </span>
          )}

          <WithTooltip
            label={maximized ? "Restore split view" : "Maximize panel"}
            keys={maximized ? keycaps("escape") : undefined}
          >
            <Button
              variant="ghost"
              size="icon-sm"
              data-testid="right-panel-maximize"
              aria-label={maximized ? "Restore split view" : "Maximize panel"}
              className={cn(HEADER_ICON_BUTTON, maximized && "bg-veil-strong text-foreground", MAXIMIZE_YIELDS)}
              onClick={(event) => {
                // WebKit can leave a pointer-selected header button's tooltip over the controls below it.
                if (event.detail > 0) event.currentTarget.blur();
                toggleMaximized();
              }}
            >
              {maximized ? <Minimize2 /> : <Maximize2 />}
            </Button>
          </WithTooltip>

          <WithTooltip label="Hide panel" shortcut="app.togglePanel">
            <Button
              variant="ghost"
              size="icon-sm"
              data-testid="right-panel-close"
              aria-label="Hide panel"
              className={HEADER_ICON_BUTTON}
              onFocus={(event) => {
                if (event.currentTarget.dataset.suppressFocusTooltip) {
                  delete event.currentTarget.dataset.suppressFocusTooltip;
                  event.preventDefault();
                }
              }}
              onClick={() => (onClose ? onClose() : setPrefs({ panelOpen: false }))}
            >
              <PanelRightFilled />
            </Button>
          </WithTooltip>

          <WindowControls />
        </div>
      </div>

      {/* Container-query body flush inside AppShell's single inset sheet */}
      <div
        data-right-panel-sheet=""
        className={cn(
          "@container flex min-h-0 min-w-(--panel-w) flex-1 flex-col overflow-hidden bg-background",
          widthMotion && "animate-[fade-in_200ms_var(--ease-out-soft)_both] motion-reduce:animate-none",
        )}
      >
        {repositories && (
          <div className="flex shrink-0 items-center gap-2 px-2 py-1">
            <OnyxSelect
              variant="compact"
              aria-label="Repository"
              placeholder="Choose a repository…"
              value={repositories.selected ?? ""}
              onValueChange={(next) => {
                if (effectiveCoreTab === "changes") {
                  skipNextPanelTab.current = true;
                  showPanelTab("changes");
                }
                repositories.onSelect(next || null);
              }}
              options={repositories.list.map((repo) => ({ value: repo, label: repo }))}
              className="h-6 min-w-0 flex-1 rounded-md px-2 font-mono text-code"
            />
          </div>
        )}
        {!isGit && repositoriesError && (
          <div
            role="alert"
            data-testid="panel-repositories-error"
            className="flex shrink-0 items-center justify-between gap-2 bg-warning/10 px-3 py-1.5 text-body text-foreground"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
              <span className="truncate">Couldn't read the repository</span>
            </span>
            {onRetryRepositories && (
              <Button size="xs" variant="outline" onClick={onRetryRepositories} className="shrink-0">
                Retry
              </Button>
            )}
          </div>
        )}
        {!isGit && gitNote && activeAuxTab === "hub" && (
          <p className="shrink-0 px-3 py-1.5 text-support text-muted-foreground" role="note" data-testid="panel-no-repository">
            {gitNote}
          </p>
        )}
        {readOnlyReason && (
          <p className="shrink-0 px-3 py-1.5 text-support text-muted-foreground" data-testid="panel-read-only">
            {readOnlyReason}
          </p>
        )}
        <div className="min-h-0 flex-1">
          {activeAuxTab === "hub" && (
            <RightPanelNewTabHub
              key={stableId ?? cwd}
              isGit={isGit}
              changesCount={changesCount}
              checksFailing={checksMark === "failed"}
              activeSwarmId={effectiveSwarmId}
              hasBot={hasBotPage}
              hasArtifacts={hasArtifactsTab}
              hasBrowser={(browser && !!sessionId) || !!cloudDesktop}
              hasPorts={!!ports}
              portsCount={portsCount}
              hasComputer={computer || !!cloudDesktop}
              hasSwarm={!isRemote || hasRemoteSwarm}
              isCloudDesktop={!!cloudDesktop}
              isRemote={isRemote}
              hasTerminals={Boolean(terminals || dock || renderDock)}
              canOpenLocalShell={canOpenLocalShell || Boolean(onOpenExternalTerminal)}
              showLegacyBottomDock={showBottomDock}
              onToggleLegacyBottomDock={terminals || renderDock || dock ? () => {
                if (showBottomDock) {
                  handleHideBottomDock();
                } else {
                  staleOpenOnMountRef.current = false;
                  setDockUnfoldedInSession(true);
                  setPrefs({ panelTerminalDock: true, panelTerminalOpen: true });
                }
              } : undefined}
              onRefresh={() => setRefreshTick((t) => t + 1)}
              openFiles={openCodeFiles}
              modifiedFiles={modifiedFiles}
              pullRequests={overviewPullRequests}
              subagents={overviewSubagents}
              backgroundTasks={overviewBackgroundTasks}
              goals={overviewGoals}
              artifacts={overviewArtifacts}
              uploads={overviewUploads}
              onOpenCoreTab={(next) => openCoreTab(next)}
              onOpenHubTab={(next) => openHubTab(next)}
              onOpenTerminal={canOpenLocalShell ? handleOpenPanelTerminal : onOpenExternalTerminal}
              onFocusBackgroundTask={focusBackgroundTask}
              onKillBackgroundTask={
                sessionId
                  ? (task) => {
                      void killBackgroundTask(task, mentionTabId ?? undefined);
                    }
                  : undefined
              }
              onOpenSubagent={(worker) => openSubagentTab(worker)}
              onOpenArtifact={(artifact) => {
                if (artifact.slug && sessionId) {
                  openArtifactTab(sessionId, cwd, {
                    slug: artifact.slug,
                    title: artifact.title,
                    version: artifact.version,
                  });
                  return;
                }
                if (artifact.path) {
                  const rel = pathInFileRoot(cwd, artifact.path) ?? (!artifact.path.startsWith("/") && !/^[A-Za-z]:/.test(artifact.path) ? artifact.path : null);
                  if (rel) {
                    handleOpenPanelFile(rel);
                    return;
                  }
                }
                if (hasArtifactsTab) openCoreTab("artifacts");
              }}
              onOpenUpload={(upload) => {
                if (upload.path) {
                  if (/^https?:\/\//i.test(upload.path)) {
                    handleOpenUrlFromHub(upload.path);
                    return;
                  }
                  const rel = pathInFileRoot(cwd, upload.path) ?? (!upload.path.startsWith("/") && !/^[A-Za-z]:/.test(upload.path) ? upload.path : null);
                  if (rel) {
                    handleOpenPanelFile(rel);
                    return;
                  }
                }
                openCoreTab("files");
              }}
              onOpenPullRequest={handleOpenPullRequestFromHub}
              onOpenUrl={handleOpenUrlFromHub}
              onFocusFile={(fileId) => {
                const panelFile = openPanelFiles.find((entry) => entry.id === fileId);
                if (panelFile) {
                  setActiveAuxTab(`file:${panelFile.id}`);
                  return;
                }
                const existing = editorsState.editors.find(
                  (entry) => entry.id === fileId && entry.sessionId === editorScopeId,
                );
                if (existing && !isReviewEditor(existing)) {
                  handleOpenPanelFile(existing.rel, undefined, existing.source);
                  return;
                }
                setPaneCollapsed(editorScopeId, false);
                setActiveEditor(editorScopeId, fileId);
              }}
              onOpenModifiedFile={handleOpenModifiedFileFromHub}
            />
          )}
          {openPanelFiles.map((entry) => {
            const key: AuxPanelTab = `file:${entry.id}`;
            const active = activeAuxTab === key;
            return (
              <div
                key={entry.id}
                data-testid={panelEntryTestId(entry, "view")}
                {...(isReviewEditor(entry) ? { role: "tabpanel", id: tabPanelId({ kind: "review", id: entry.id }), "aria-label": entry.name, "aria-hidden": !active } : {})}
                className={cn("relative h-full", !active && "hidden")}
              >
                <Suspense
                  fallback={
                    <div className="flex h-full items-center justify-center text-support text-muted-foreground">
                      {isReviewEditor(entry) ? "Loading…" : "Loading file…"}
                    </div>
                  }
                >
                  {isReviewEditor(entry) ? (
                    <LazyReviewTab entry={entry} visible={active} focused={active && askedFile === entry.id} embedded />
                  ) : (
                    <LazyFileViewer entry={entry} visible={active} />
                  )}
                </Suspense>
              </div>
            );
          })}
          {visibleOpenTerminals.map((pane) => {
            const key: AuxPanelTab = `terminal:${pane.id}`;
            const active = activeAuxTab === key;
            return (
              <div
                key={key}
                data-testid={`panel-terminal-view-${pane.id}`}
                {...(pane.docked ? {} : { role: "tabpanel", id: tabPanelId({ kind: "terminal", id: pane.id }), "aria-label": pane.title, "aria-hidden": !active })}
                className={cn("relative h-full bg-background", !active && "hidden")}
              >
                <Suspense
                  fallback={
                    <div className="tx-late flex h-full items-center justify-center text-support text-muted-foreground">
                      Loading terminal…
                    </div>
                  }
                >
                  <LazyTerminalView id={pane.id} visible={active} focused={active} moveToDock={terminals && !pane.docked} shell />
                </Suspense>
                {pane.exited && !pane.docked && (
                  <div className="absolute bottom-2 left-3 rounded-md bg-popover px-2 py-1 text-support text-muted-foreground hairline">
                    Process exited{pane.exitCode != null ? ` (${pane.exitCode})` : ""}.
                  </div>
                )}
              </div>
            );
          })}
          {openHubTabs.includes("side-question") && (
            <div className={cn("h-full", activeAuxTab !== "side-question" && "hidden")}>
              <RightPanelSideQuestionTab
                sessionId={sessionId}
                cwd={cwd}
                rootName={rootName}
                events={events}
                version={version}
                live={live}
                mentionTabId={mentionTabId}
              />
            </div>
          )}
          {openHubTabs.includes("plugins") && (
            <div className={cn("h-full", activeAuxTab !== "plugins" && "hidden")}>
              <RightPanelPluginsTab />
            </div>
          )}
          {activeSubagent && (
            <RightPanelSubagentTab
              worker={activeSubagent}
              onFocusTab={() => openWorkerChat(activeSubagent, sessionId)}
              onManage={effectiveSwarmId ? () => {
                showSwarmAgent(effectiveSwarmId, normalizeHandle(activeSubagent.name));
                openCoreTab("swarm");
              } : undefined}
              onOpenSwarm={() => openCoreTab("swarm")}
            />
          )}
          {activeBackgroundTask && (
            <RightPanelBackgroundTaskTab
              sessionId={sessionId}
              tabId={mentionTabId ?? undefined}
              task={activeBackgroundTask}
              active
            />
          )}
          {isGit && (
            <>
              {visibleOpenCoreTabs.includes("branch") && (
                <div className={cn("h-full", effectiveCoreTab !== "branch" && "hidden")}>
                  <BranchTab
                    key={`${sessionId ?? ""}:${refreshTick}`}
                    focusPr={focusPr}
                    branch={branchPicture ? { cwd, active: !optimistic && effectiveCoreTab === "branch", version, sessionId, from } : null}
                    pr={{
                      sessionId,
                      onFixErrors,
                      fixBusy,
                      cwd,
                      source: gitSource,
                      branch: resolvedBranch,
                      active: !optimistic && effectiveCoreTab === "branch",
                      busy: live,
                      machineWorkspace,
                      onSettle:
                        settleSessionId && workspace
                          ? () =>
                              openWorkspaceRemove({
                                projectPath: workspace.projectPath,
                                path: cwd,
                                name: workspace.name,
                                mode: "settle",
                                sessionId: settleSessionId,
                              })
                          : undefined,
                      workspace: workspace
                        ? {
                            projectPath: workspace.projectPath,
                            onDelete: workspaceDeleteAction(workspace, cwd, settleSessionId),
                          }
                        : undefined,
                    }}
                  />
                </div>
              )}
              {visibleOpenCoreTabs.includes("changes") && (
                <div className={cn("h-full", effectiveCoreTab !== "changes" && "hidden")}>
                  <ChangesPanel
                    reviewTabId={readOnlyReason ? null : mentionTabId}
                    onSendCommentsToChat={resolvedSendCommentsToChat}
                    onSendNotes={readOnlyReason ? undefined : onSendNotes}
                    onSendImageAnnotationsToChat={resolvedSendImageAnnotationsToChat}
                    sessionId={sessionId}
                    key={`${stableId ?? cwd}:${refreshTick}`}
                    cwd={cwd}
                    source={gitSource}
                    selectedFileRequest={selectedDiffRequest}
                    openFileAction={
                      fileSource
                        ? fileBase !== null && repository !== undefined
                          ? (path) => {
                              const relative = pathInFileRoot(fileBase, repository ? `${repository}/${path}` : path);
                              return relative
                                ? () => handleOpenPanelFile(relative, undefined, fileSource.key)
                                : undefined;
                            }
                          : undefined
                        : !gitSource?.cloud
                          ? (path) => () => handleOpenPanelFile(path)
                          : undefined
                    }
                    events={events}
                    version={version}
                    baseRef={baseRef}
                    active={!optimistic && effectiveCoreTab === "changes"}
                    live={live}
                    workingTree={workingTree}
                  />
                </div>
              )}
            </>
          )}
          {/* Kept while its tab is open, so a task half typed there outlives a look at another tab. */}
          {botPage && visibleOpenCoreTabs.includes("bot") && (
            <div className={cn("h-full", !showsBotPage && "hidden")} data-testid="panel-bot">
              {botPage}
            </div>
          )}
          {/* Local session artifacts (PRO-245) + Team org artifacts toggle when both exist. */}
          {effectiveCoreTab === "artifacts" && hasLocalArtifacts && sessionId && artifactsOrg && (
            <div className="flex h-full min-h-0 flex-col" data-testid="artifacts-panel-dual">
              <div
                data-testid="artifacts-scope-header"
                className="flex h-9 shrink-0 items-center justify-between gap-2 px-2.5"
              >
                <span className="text-body font-medium text-muted-foreground">Artifacts</span>
                <Segmented<"session" | "team">
                  aria-label="Artifacts scope"
                  value={artifactsScope}
                  onChange={setArtifactsScope}
                  className="h-6 text-dense"
                  options={[
                    { value: "session", label: "Session" },
                    { value: "team", label: "Team" },
                  ]}
                />
              </div>
              <div className="min-h-0 flex-1">
                {artifactsScope === "session" ? (
                  <LocalArtifactsTab
                    key={`${sessionId}:${refreshTick}`}
                    sessionId={sessionId}
                    cwd={cwd}
                    tabId={mentionTabId ?? null}
                    active
                  />
                ) : (
                  <ArtifactsTab orgId={artifactsOrg} tabId={mentionTabId ?? null} />
                )}
              </div>
            </div>
          )}
          {effectiveCoreTab === "artifacts" && hasLocalArtifacts && sessionId && !artifactsOrg && (
            <LocalArtifactsTab key={`${sessionId}:${refreshTick}`} sessionId={sessionId} cwd={cwd} tabId={mentionTabId ?? null} active />
          )}
          {effectiveCoreTab === "artifacts" && !hasLocalArtifacts && artifactsOrg && (
            <ArtifactsTab orgId={artifactsOrg} tabId={mentionTabId ?? null} />
          )}
          {/* Only while shown: it reads the workspace's ports on a timer. */}
          {ports && effectiveCoreTab === "ports" && (
            <div className="flex h-full flex-col" data-testid="panel-ports">
              {ports()}
            </div>
          )}
          {/* Keep CloudDesktopPane mounted while the Desktop tab stays open so switching right-panel tabs preserves the live VNC stream. */}
          {cloudDesktop && visibleOpenCoreTabs.includes("computer") && (
            <div
              className={cn("flex h-full min-h-0 flex-col", effectiveCoreTab !== "computer" && "hidden")}
              data-testid="panel-cloud-desktop"
            >
              {cloudDesktop()}
            </div>
          )}
          {/* Keep ComputerPanel mounted while its tab stays open so switching right-panel tabs is instant and preserves VM state/VNC stream; `active` keeps hidden views idle. */}
          {computer && !cloudDesktop && visibleOpenCoreTabs.includes("computer") && (
            <div
              className={cn("h-full", effectiveCoreTab !== "computer" && "hidden")}
              data-testid="panel-local-computer"
            >
              <ComputerPanel
                active={effectiveCoreTab === "computer"}
                context={sessionId && computerTab ? { sessionId, ...computerTab } : undefined}
              />
            </div>
          )}
          {/* Keep BrowserPanel mounted while its tab stays open so artifact pages & picked tab survive tab switches; `active` pauses screencast while hidden. */}
          {browser && sessionId && visibleOpenCoreTabs.includes("browser") && (
            <div className={cn("h-full", effectiveCoreTab !== "browser" && "hidden")}>
              <BrowserPanel
                key={stableId ?? cwd}
                sessionId={sessionId}
                cwd={cwd}
                active={effectiveCoreTab === "browser"}
                pendingArtifactUrl={pendingArtifactUrl}
              />
            </div>
          )}
          {!gitSource?.cloud && visibleOpenCoreTabs.includes("simulator") && (
            <div className={cn("h-full", effectiveCoreTab !== "simulator" && "hidden")}>
              <SimulatorPanel active={effectiveCoreTab === "simulator"} />
            </div>
          )}
          {/* First-class live Swarm Board tab (PRO-624). */}
          {effectiveCoreTab === "swarm" && (
            <div className="h-full" data-testid="panel-swarm">
              <LiveSwarmBoard
                key={`${effectiveSwarmId ?? "none"}:${refreshTick}`}
                swarmId={effectiveSwarmId}
                sessionId={sessionId}
                rpcClient={hasRemoteSwarm ? swarmRpcClient : undefined}
                onSelectWorker={handleSelectSwarmWorker}
                onOpenWorkerTab={handleOpenSwarmWorkerTab}
                hideExpandToggle
                inlineWorkerInspector={false}
                className="h-full rounded-none border-0"
              />
            </div>
          )}
          <div className={cn("h-full", effectiveCoreTab !== "files" && "hidden")}>
            <FileTree
              key={`${stableId ?? cwd}:${refreshTick}`}
              sessionId={sessionId ?? `checkout:${cwd}`}
              root={cwd}
              isGit={isGit}
              rootName={rootName}
              active={!optimistic && effectiveCoreTab === "files"}
              mentionTabId={mentionTabId}
              statusKey={statusKey}
              source={fileSource}
              activeRel={activePanelFile && !isReviewEditor(activePanelFile) ? activePanelFile.rel : null}
              onOpenFile={handleOpenPanelFile}
            />
          </div>
        </div>
        {/* The terminal dock: collapsed 40px bar by default; hide via its header or + More menu (`showBottomDock`).
            A local session's has the same terminals as the drawer under the chat. */}
        <div className="contents" data-panel-dock="">
          {showBottomDock && terminals && sessionId && (
            <TerminalDock sessionId={sessionId} cwd={cwd} onHideDock={handleHideBottomDock} />
          )}
          {showBottomDock && (renderDock ? renderDock(handleHideBottomDock) : dock)}
        </div>
      </div>
    </aside>
  );
});
