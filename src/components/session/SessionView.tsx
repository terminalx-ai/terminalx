import { goesOnByItself, tabNeedsPerson, tabTurnFailed } from "@terminalx/portable/goesOn";
import { FolderCodeNotice } from "@/components/session/FolderCodeNotice";
import { OutsideCodeNotice } from "@/components/session/OutsideCodeNotice";
import { CloudWorkspaceTransfer } from "@/components/cloud/CloudWorkspaceTransfer";
import { cloudWorkspaceKey, parseCloudWorkspaceKey } from "@/types/target";
import { RunStrip } from "@/components/orchestration/RunStrip";
import { RunPill, RunViewHint } from "@/components/orchestration/RunPill";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { showRunView, useRun, useRunViewShown } from "@/lib/orchestration";
import { openWorkspaceRestore } from "@/lib/dialogs";
import { EnvironmentNotice } from "@/components/terminal/EnvironmentNotice";
import { LocalShareButton } from "./ShareSessionDialog";
import { useLocalShare } from "@/lib/localSharing";
import { PanelPresence } from "@/components/layout/PanelPresence";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowsExpand, BookOpen, CalendarClock, Check, ChevronDown, ChevronRight, CircleAlert, CircleDot, Cloud, FolderOpen, GitBranch, Globe, Laptop, LogoGitlab, MessageSquare, PanelLeft, PanelRightFilled, Plus, Server, SessionContinue, SquareTerminal, Terminal, ArrowLeft } from "@/icons";
import { ProjectSharedMemoryDialog } from "@/components/project/ProjectSharedMemory";
import { describeGithubIdentity, refreshGithubIdentity, useGithubIdentity } from "@/lib/githubIdentity";
import type { GithubIdentity } from "@/lib/api";
import { toggleTabView, useTabViews } from "@/lib/tabViews";
import { activeChatTabIdForSession, followedSelection, isTerminalTab, tabViewIn } from "@/lib/tabFront";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { Button } from "@/components/ui/button";
import { StarReminderSlot } from "@/components/ui/StarReminder";
import { WithTooltip } from "@/components/ui/tooltip";
import { SessionIssueWork } from "@/components/issues/IssueWork";
import { linkText } from "@/lib/issueWork";
import { TITLEBAR_INSET } from "@/components/layout/AppShell";
import { unscaledTitlebarInset } from "@/lib/appZoom";
import { useShortcut } from "@/lib/hotkeys";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { checkoutLabel, rootCheckout, worktreeCheckout } from "@/lib/checkout";
import { openAutomation, openHome, renameWorkspace, selectSession, setActiveTab, useSessionStore } from "@/lib/sessions";
import { appendToDraftAndFocus } from "@/lib/drafts";
import { cn } from "@/lib/cn";
import type { SessionEntry } from "@/types/session";
import { followedLayout, layoutOf, tabKey, useTabState, workspaceKey } from "@/lib/tabLayouts";
import { TabView } from "./TabView";
import { useRemoteTabRow } from "@/lib/remoteTabRow";
import { LazyTabBody, SplitPaneMenuButton, SplitPaneMenuItems, WorkspacePanes, useWorkspacePaneLayout, type SplitPaneStart } from "./WorkspacePanes";
import { ChatTabMenu } from "./ChatTabMenu";
import { useWorkspaceSplitTree } from "@/lib/workspaceSplitTree";
import { findPaneLeaf } from "@/lib/paneTree";
import { EmptySession } from "./EmptySession";
import { TabAccountLabel, TabActions } from "./TabStrip";
import { tabNodeId, tabPanelId } from "@/lib/sessionTabs";
import { runTerminalOpen } from "@/lib/errorToasts";
import { activateLatestTerminal, selectSessionTab, setSelectedBrowser, useTerminals, type SelectedSessionTab } from "@/lib/terminal";
import { TerminalChatProvider } from "@/components/terminal/TerminalChat";
import { FileToChatContext } from "@/components/chat/SelectionToChat";
import { TerminalView } from "@/components/terminal/TerminalView";
import { bootBrowser, getBrowserState, pagesFor, useBrowser } from "@/lib/browser";
import { setLastFocused, useEditors } from "@/lib/editors";
import { clampPanelWidth, PANEL_DEFAULT, panelBounds, RightPanel } from "@/components/layout/RightPanel";
import { useTabLogEvents } from "@/lib/agentEvents";
import type { TabEntry } from "@/types/session";
import { WorkspaceNameEditor } from "./WorkspaceNameEditor";
import { workspaceName } from "@/lib/dashboard";
import { localSessionBackend, terminalViewOf } from "@/lib/sessionBackend";
import type { CloudSessionModel } from "@/lib/cloudSession";
import { useUnifiedWorkspaceClient, type WorkspaceRpcTarget } from "@/lib/unifiedWorkspace";
import { cloudAgentLabel } from "@/lib/cloudRowState";
import { AccessChip, NotSharedNotice, PresenceAvatars } from "@/components/cloud/CloudCollab";
import { CloudResourceNotice } from "@/components/cloud/CloudResourceNotice";
import { CloudHeaderActions } from "./CloudHeaderActions";
import { CloudResumeStatus } from "@/components/cloud/CloudResumeStatus";
import { useWorkspaceStart, type WorkspaceStart } from "@/components/cloud/useWorkspaceStart";
import { CloudStartSession, useCloudStart } from "./CloudStartSession";
import { presenceTab } from "@/lib/cloudCollab";
import { resolveSessionTab, setVisibleSessionTab } from "@/lib/visibleTab";
import { CloudWorkspaceDetails } from "@/components/cloud/CloudWorkspaceDetails";
import { WorkspaceActionItems, WorkspaceLifecycleDialog, useLifecycleRun, type LifecycleRequest } from "@/components/cloud/WorkspaceActions";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { lastSavedText } from "@/lib/cloudLifecycle";
import { reconnectCloudWorkspace } from "@/lib/cloudConnections";
import { findCloudWorkspace, useCloudCatalog } from "@/lib/cloudCatalog";
import { CloudDiagnosticsDialog, CloudDiagnosticsMenuItem, offersCloudDiagnostics } from "@/components/cloud/CloudDiagnosticsDialog";
import { CloudMirrorChip, CloudMirrorDialog, CloudMirrorMenuItem } from "@/components/cloud/CloudMirrorDialog";
import { CloudDesktopPane } from "@/components/cloud/CloudDesktopPane";
import { CloudTerminalDock } from "@/components/cloud/CloudTerminalDock";
import { TerminalDrawer } from "@/components/terminal/TerminalDrawer";
import { consumePendingCloudDesktop, OPEN_CLOUD_DESKTOP_EVENT, peekPendingCloudDesktop, useCloudDesktopAgent } from "@/lib/cloudBrowser";
import { phase2Ready } from "@/lib/phase2Readiness";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { PortForwardChip } from "@/components/cloud/PortForwardChip";
import { PortToasts } from "@/components/cloud/PortToast";
import { openForwardCount, usePortForwards } from "@/lib/portForwards";
import { MachineSessionChip, MachineSessionStrips, MachineTerminalDock } from "@/components/machines/MachineSession";
import { MachineRunMenu } from "@/components/machines/MachineRunPanes";
import { selectCloudTerminal } from "@/lib/cloudTerminals";
import { onPanelTab, peekPanelTab, rememberedPanelTab, sessionWithoutPanel, showPanelDock, showPanelTab } from "@/lib/panelTab";
import { useAccount } from "@/lib/account";
import { isQuickChat, quickChatPlace, sessionProjectName, useSessionIsGit } from "@/lib/quickChats";
import { localRemovableWorkspace } from "@/lib/workspaceRemoval";
import { PipelineStatus } from "@/components/issues/IssuePipelinePanel";
import { pipelineForSession, useIssuePipelines } from "@/lib/issuePipeline";
import { useFixCheckErrors } from "@/lib/fixCheckErrors";
import { SessionMenu, type SessionMenuTerminalView } from "./SessionMenu";
import { SessionOverviewMenu } from "./SessionOverviewMenu";
import { BranchGitButton } from "./BranchGitButton";
import { OpenInSplitButton } from "@/components/external/OpenInButton";
import { MachineBranchButton, MachineDiffSize, useMachineBranch } from "./MachineBranchButton";
import { SessionCost } from "./SessionCost";
import { RunMenu, RunRestartOffer, offersRunMenu } from "./RunMenu";
import { WindowControls } from "@/components/layout/WindowControls";
import { HEADER_ICON_BUTTON, HeaderPanelToggle } from "@/components/layout/HeaderChrome";
import { PanelToggleButton } from "@/components/ui/PanelToggleButton";
import { AppMenu } from "@/components/layout/AppMenu";
import { NavigationButtons } from "@/components/layout/NavigationButtons";
import { ZenModeBar } from "@/components/layout/ZenModeHint";
import { CloudTerminalPane } from "@/components/cloud/CloudTerminalPane";
import { registerProjectSearch } from "@/lib/projectSearch";
import { isOptimisticSessionId } from "@/lib/optimisticSession";
import { openSettingRow } from "@/lib/settingsLinks";
import {
  describeSessionSandboxPill,
  isActiveSandboxProfile,
  resolveActiveSecurityProfileForWorkspace,
  useOsSandboxStatus,
  useSecurityProfilesSettings,
} from "@/lib/osSandbox";
import type { FileSource } from "@/lib/workspaceFiles";

const RunView = lazy(() => import("@/components/orchestration/RunView").then((m) => ({ default: m.RunView })));
const BrowserView = lazy(() => import("@/components/browser/BrowserView").then((m) => ({ default: m.BrowserView })));
const EditorSplit = lazy(() => import("@/components/editor/EditorSplit").then((m) => ({ default: m.EditorSplit })));
const QuickOpen = lazy(() => import("@/components/editor/QuickOpen").then((m) => ({ default: m.QuickOpen })));
const ProjectSearch = lazy(() => import("@/components/editor/ProjectSearch").then((m) => ({ default: m.ProjectSearch })));
const CloudPortsView = lazy(() => import("@/components/cloud/CloudPorts").then((m) => ({ default: m.CloudPortsView })));
const MachineContinueDialog = lazy(() => import("@/components/machines/MachineContinueDialog").then((m) => ({ default: m.MachineContinueDialog })));
const ContinuationDialog = lazy(() => import("./ContinuationDialog").then((m) => ({ default: m.ContinuationDialog })));
const RemoteHandoffDialog = lazy(() => import("./RemoteHandoffDialog").then((m) => ({ default: m.RemoteHandoffDialog })));

/**
 * Registers ⌘P / ⇧⌘F / ⇧⌘H synchronously on session mount so first-press shortcuts
 * are never dropped while lazy dialog chunks load, and fetches each chunk only on first use.
 */
function SessionFileDialogs({ sessionId, root, source, branch }: { sessionId: string; root: string; source?: FileSource; branch?: string | null }) {
  const [quickOpenMounted, setQuickOpenMounted] = useState(false);
  const [searchRequest, setSearchRequest] = useState<{ mode: "find" | "replace"; query?: string } | null>(null);
  const canRewrite = !source || (!!source.replaceText && !source.readOnly);

  useShortcut("files.quickOpen", () => setQuickOpenMounted(true), { enabled: !quickOpenMounted });
  useShortcut("files.search", () => setSearchRequest({ mode: "find" }), { enabled: !searchRequest });
  useShortcut("files.replace", () => { if (canRewrite) setSearchRequest({ mode: "replace" }); }, { enabled: !searchRequest });
  useEffect(() => {
    if (searchRequest) return;
    return registerProjectSearch((query) => setSearchRequest({ mode: "find", query }));
  }, [searchRequest]);

  return (
    <Suspense fallback={null}>
      {quickOpenMounted && <QuickOpen sessionId={sessionId} root={root} source={source} branch={branch} initialOpen />}
      {searchRequest && <ProjectSearch sessionId={sessionId} root={root} source={source} initialOpen={searchRequest} />}
    </Suspense>
  );
}

/** Why a quick chat's panel has no Changes or Checks. */
const NO_REPOSITORY = "No repository here: Changes and Checks need one. Point this chat at a repository, or move it to a project, to use them.";

/** Why a bot's chat has none either: it runs in the bot's own folder, which cannot be pointed elsewhere. */
const BOT_NO_REPOSITORY = "No repository here: Changes and Checks need one. This chat runs in the bot's own folder. Work it starts in a project has them, in a session of its own.";

function noRepositoryNote(session: SessionEntry): string {
  return session.bot ? BOT_NO_REPOSITORY : NO_REPOSITORY;
}

/** What a bot's chat adds to the ordinary session view, each in its place there. */
export interface BotChrome {
  /** In place of the project's name: whose chat it is. */
  place: ReactNode;
  /** After the chat's name: how the bot stands. */
  state?: ReactNode;
  /** First among the header's actions. */
  actions?: ReactNode;
  /** Beside Show panel, while the panel is closed: what needs the person. */
  badge?: ReactNode;
  /** Between the header and the chat: what needs the person, a pause, hand-offs, a run's plan, an error. */
  notices?: ReactNode;
  /** The right panel's Bot tab. */
  page: ReactNode;
}

/**
 * What a window draws around a session. The session itself (its tabs, their
 * bodies, the actions on them) is the same wherever it is shown; a shell says
 * which of the surrounding chrome it has room for.
 */
export interface SessionChrome {
  /**
   * One narrow column: no sidebar toggle, no project breadcrumb and no right
   * panel. `leading` then stands where the breadcrumb was.
   */
  compact?: boolean;
  /** The session's tabs in a row under the header, for a window with no sidebar to list them. */
  tabStrip?: boolean;
  /** At the left of the header, in place of the breadcrumb (a compact window's session switcher). */
  leading?: ReactNode;
  /** At the right of the header, after the session's own actions. */
  trailing?: ReactNode;
  /**
   * No "+" and no new-tab keys, for a bot's chat (PRO-533): a new chat with
   * the bot starts from its list of chats. Its tabs still switch and close by key.
   */
  noNewTab?: boolean;
  /** A bot's chat. */
  bot?: BotChrome;
  /** Custom empty-state content shown inside the chat canvas before any messages exist. */
  emptyState?: ReactNode;
}

function managedWorkspaceFor(session: SessionEntry) {
  if (!session.worktreeName || session.worktreeRemoved) return undefined;
  return { projectPath: session.projectPath, name: session.worktreeName };
}

/** The right panel reads the active tab's committed events for the changes range (ignoring 60fps stream deltas). */
function PanelHost({ session, tab, checkFix, botPage }: { session: SessionEntry; tab: TabEntry; checkFix: ReturnType<typeof useFixCheckErrors>; botPage?: ReactNode }) {
  const isGit = useSessionIsGit(session);
  const log = useTabLogEvents(session.id, tab.id);
  const live = tab.status === "in_progress" || tab.status === "waiting";
  const workspace = managedWorkspaceFor(session);
  const chatTabId = activeChatTabIdForSession(session);
  // A shell an agent was started in is that agent's tab (#437), not a shell of the panel's.
  const agentPanes = useMemo(() => session.tabs.flatMap((item) => item.pane ?? []), [session.tabs]);
  const sendToChat = useMemo(
    () =>
      chatTabId
        ? (prompt: string) => {
            selectSessionTab(session.id, { kind: "agent", id: chatTabId });
            if (session.activeTab !== chatTabId) {
              void setActiveTab(session.id, chatTabId);
            }
            appendToDraftAndFocus(chatTabId, prompt);
          }
        : undefined,
    [chatTabId, session.id, session.activeTab],
  );
  return (
    <Suspense fallback={null}>
      <RightPanel
        cwd={session.cwd}
        isGit={isGit}
        gitNote={isQuickChat(session) && !isGit ? noRepositoryNote(session) : undefined}
        branch={session.branch ?? null}
        baseRef={session.baseRef}
        from={session.worktreeBase?.from}
        events={log.events}
        version={log.version}
        live={live}
        sessionId={session.id}
        mentionTabId={chatTabId}
        onSendCommentsToChat={sendToChat}
        onSendImageAnnotationsToChat={sendToChat}
        computerTab={{ tabId: tab.id, conversation: tab.conversation ?? null }}
        onFixErrors={!isTerminalTab(tab) ? checkFix.fix : undefined}
        fixBusy={checkFix.busy}
        statusKey={session.tabs.map((item) => item.status).join(",")}
        // A quick chat's folder is called by an id, which names nothing to a reader; a bot's goes by the bot.
        rootName={isQuickChat(session) ? quickChatPlace(session) : undefined}
        settleSessionId={workspace ? session.id : undefined}
        workspace={workspace}
        botPage={botPage}
        terminals
        agentPanes={agentPanes}
        computer
        browser
      />
    </Suspense>
  );
}

/** Shared calm inset-sheet shell for cloud-panel-offline and cloud-start-panel with resize handle, close button, and WindowControls. */
function CloudPanelPlaceholder({
  testId,
  children,
}: {
  testId: string;
  children: ReactNode;
}) {
  const prefs = usePrefs();
  const [isResizing, setIsResizing] = useState(false);
  const dragging = useRef<{ x: number; w: number } | null>(null);
  const bounds = panelBounds();
  const width = clampPanelWidth(prefs.panelWidth);

  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragging.current = { x: e.clientX, w: width };
    setIsResizing(true);
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      /* synthetic pointer */
    }
  };
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragging.current;
    if (!d) return;
    const w = clampPanelWidth(d.w - (e.clientX - d.x));
    document.documentElement.style.setProperty("--panel-w", `${w}px`);
  };
  const onUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragging.current;
    if (!d) return;
    dragging.current = null;
    setIsResizing(false);
    const w = clampPanelWidth(d.w - (e.clientX - d.x));
    document.documentElement.style.setProperty("--panel-w", `${w}px`);
    setPrefs({ panelWidth: w });
  };
  const onCancel = () => {
    if (!dragging.current) return;
    dragging.current = null;
    setIsResizing(false);
    document.documentElement.style.setProperty("--panel-w", `${width}px`);
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 40 : 16;
    let next: number | null = null;
    if (e.key === "ArrowLeft") next = clampPanelWidth(width + step);
    else if (e.key === "ArrowRight") next = clampPanelWidth(width - step);
    else if (e.key === "Home") next = bounds.min;
    else if (e.key === "End") next = bounds.max;
    else if (e.key === "Enter") next = clampPanelWidth(PANEL_DEFAULT);
    if (next === null) return;
    e.preventDefault();
    document.documentElement.style.setProperty("--panel-w", `${next}px`);
    setPrefs({ panelWidth: next });
  };

  return (
    <aside
      className="relative flex h-full w-(--panel-w) shrink-0 flex-col border-l border-hairline bg-background"
      data-testid={testId}
    >
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="Resize right panel"
        aria-valuenow={width}
        aria-valuemin={bounds.min}
        aria-valuemax={bounds.max}
        data-dragging={isResizing ? "true" : "false"}
        data-testid="right-panel-resize"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onCancel}
        onKeyDown={onKeyDown}
        onDoubleClick={() => setPrefs({ panelWidth: clampPanelWidth(PANEL_DEFAULT) })}
        className="group/sash absolute -left-1 top-0 z-20 h-full w-2 cursor-col-resize select-none touch-none outline-none"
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
      </div>
      <div
        data-tauri-drag-region="deep"
        className="flex h-(--titlebar-h) shrink-0 items-center justify-end gap-0.5 bg-background pl-1.5 pr-2"
      >
        {/* The panel's own toggle, last at the corner spot, where a session's panel header has Hide panel too. */}
        <WithTooltip label="Hide panel" shortcut="app.togglePanel">
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="right-panel-close"
            aria-label="Hide panel"
            className={HEADER_ICON_BUTTON}
            onClick={() => setPrefs({ panelOpen: false })}
          >
            <PanelRightFilled />
          </Button>
        </WithTooltip>
        <WindowControls />
      </div>
      {children}
    </aside>
  );
}

/**
 * A cloud session's right panel: Changes, Repo, PR, Files, Desktop, Ports and
 * Terminals through the workspace's runtime, matching Local PC's RightPanel.
 */
function CloudPanelHost({ session, cloud, tab, checkFix, cloudDesktop }: { session: SessionEntry; cloud: CloudSessionModel; tab?: TabEntry; checkFix?: ReturnType<typeof useFixCheckErrors>; cloudDesktop?: () => ReactNode }) {
  const log = useTabLogEvents(cloud.backend.logSessionId, tab?.id ?? "");
  const live = tab?.status === "in_progress" || tab?.status === "waiting";
  const unifiedTarget = useMemo<WorkspaceRpcTarget>(
    () =>
      cloud.machine
        ? { kind: "ssh", host: cloud.machine.machineId, workspaceId: cloud.machine.projectId || cloud.machine.machineId }
        : { kind: "cloud", organizationId: cloud.orgId, workspaceId: cloud.workspaceId },
    [cloud.machine?.machineId, cloud.machine?.projectId, cloud.orgId, cloud.workspaceId],
  );
  const bridgeableClient =
    cloud.client &&
    typeof cloud.client.call === "function" &&
    typeof cloud.client.onNotification === "function" &&
    typeof cloud.client.onState === "function"
      ? cloud.client
      : null;
  const swarmRpcClient =
    cloud.client &&
    typeof cloud.client.hasCapability === "function" &&
    cloud.client.hasCapability("swarm/1")
      ? cloud.client
      : null;
  const unifiedWorkspace = useUnifiedWorkspaceClient(unifiedTarget, {
    legacyClient: bridgeableClient,
    replicaCache: null,
  });
  // PRO-28: only for someone who may use previews; it never connects or wakes the workspace.
  const ports = cloud.ports.offered
    ? (active: boolean) => (
        <Suspense fallback={null}>
          <CloudPortsView workspaceKey={cloud.workspaceKey} cloudTarget={cloud.machine ? null : { workspaceId: cloud.workspaceId, organizationId: cloud.orgId }} client={cloud.client} unifiedClient={unifiedWorkspace.client} state={cloud.ports.state} connectionId={cloud.ports.connectionId} mayOpen active={active} />
        </Suspense>
      )
    : null;
  // The tab says how many ports are forwarded here now ("Ports 3", 14.11; "Ports 1", 21.08).
  const { forwards } = usePortForwards(cloud.ports.connectionId, false);
  const portsCount = cloud.ports.offered ? openForwardCount(forwards) : 0;
  const prefs = usePrefs();
  // Terminals for paired machines AND cloud VMs live in the Right Sidebar dock (never as center tabs).
  const renderDock = useCallback(
    (onHideDock?: () => void) =>
      cloud.machine ? <MachineTerminalDock cloud={cloud} onHideDock={onHideDock} /> : <CloudTerminalDock cloud={cloud} onHideDock={onHideDock} />,
    [cloud],
  );
  const canOpenCloudTerminal = !cloud.backend.readOnlyReason && (cloud.connected ? cloud.manage : cloud.canWakeForTerminal);
  const openCloudTerminalInDock = useCallback(() => {
    setPrefs({ panelOpen: true, panelTerminalDock: true, panelTerminalOpen: true });
    if (canOpenCloudTerminal) {
      void cloud.openTerminal({ wake: cloud.canWakeForTerminal }).catch(() => {});
    }
  }, [cloud, canOpenCloudTerminal]);
  const focusCloudTerminalDock = useCallback((paneId?: string) => {
    if (paneId) selectCloudTerminal(cloud.workspaceKey, paneId);
    setPrefs({ panelOpen: true, panelTerminalDock: true, panelTerminalOpen: true });
  }, [cloud.workspaceKey]);
  const externalBackgroundTasks = useMemo(
    () =>
      cloud.terminals.map((term, idx) => ({
        id: term.id,
        label: term.title?.trim() || `Shell ${idx + 1}`,
        status: (term.exited ? (term.exitCode && term.exitCode !== 0 ? "error" : "done") : "running") as "running" | "done" | "error",
      })),
    [cloud.terminals],
  );
  const chatTabId = activeChatTabIdForSession(session);
  const sendToCloudChat = useMemo(
    () =>
      cloud.manage && chatTabId
        ? (prompt: string) => {
            selectSessionTab(session.id, { kind: "agent", id: chatTabId });
            appendToDraftAndFocus(chatTabId, prompt);
          }
        : undefined,
    [cloud.manage, chatTabId, session.id],
  );
  // Review notes go straight to the session's agent there, as one message. Read-only and away, they wait in Changes.
  const sendNotes = useMemo(() => {
    const tab = session.tabs.find((item) => item.id === chatTabId);
    if (!cloud.manage || !cloud.connected || !tab || tab.front === "terminal" || cloud.backend.readOnlyReason || cloud.backend.sendHeldReason) return undefined;
    return (prompt: string) => cloud.backend.send(tab.id, prompt, []);
  }, [cloud.manage, cloud.connected, cloud.backend, chatTabId, session.tabs]);
  const [offlineDesktop, setOfflineDesktop] = useState(
    () => !cloud.fileSource && !!cloudDesktop && (peekPanelTab() === "computer" || rememberedPanelTab(session.id) === "computer"),
  );
  useEffect(() => {
    if (cloud.fileSource || !cloudDesktop) return;
    if (peekPanelTab() === "computer") setOfflineDesktop(true);
    return onPanelTab((next) => setOfflineDesktop(next === "computer"));
  }, [cloud.fileSource, cloudDesktop]);
  const hideOfflineDock = useCallback(() => {
    setPrefs({ panelTerminalDock: false, panelTerminalOpen: false });
  }, []);
  const showOfflineDock = prefs.panelTerminalDock !== false || prefs.panelTerminalOpen === true;
  if (!cloud.fileSource) {
    if (cloudDesktop && offlineDesktop) {
      return (
        <CloudPanelPlaceholder testId="cloud-panel-desktop">
          <div className="flex min-h-0 flex-1 flex-col">{cloudDesktop()}</div>
          {showOfflineDock && renderDock(hideOfflineDock)}
        </CloudPanelPlaceholder>
      );
    }
    return (
      <CloudPanelPlaceholder testId="cloud-panel-offline">
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-support text-muted-foreground">
          {cloud.connected && !cloud.gitSource && cloud.repositoriesError ? (
            <div role="alert" className="flex flex-col items-center gap-2" data-testid="panel-repositories-error">
              <span className="text-foreground">Couldn't read the repository</span>
              <Button size="xs" variant="outline" onClick={cloud.retryRepositories}>
                Retry
              </Button>
            </div>
          ) : (
            <span>
              {cloud.machine
                ? cloud.connected
                  ? cloud.repositories ? "This session’s checkout is unavailable." : "Finding this session’s checkout…"
                  : `Changes, Files and Git appear once ${cloud.machine.name} is connected.`
                : cloud.connected && cloud.checkout === "gone"
                ? "This session’s worktree is no longer in the workspace."
                : cloud.locked === "deleted"
                ? "This VM was deleted. Its changes, files and Git went with it, and any previews that were open ended."
                : cloud.locked
                  ? "Changes, Files and Git are only shown to people this VM is shared with."
                  : cloud.comingUp
                    ? "The VM is starting. Changes, Files and Git appear once it runs."
                  : cloud.asleep
                    ? "The VM is stopped. Changes, Files and Git appear once it runs again; sending a message wakes it."
                    : "Changes, Files and Git appear once the VM is connected."}
            </span>
          )}
        </div>
        {/* A machine's Ports stay while it reconnects: its forwards wait, and return with it (PRO-355). */}
        {ports && cloud.machine && (
          <section className="flex max-h-[60%] min-h-0 shrink-0 border-t border-hairline flex-col" aria-label="Ports" data-testid="cloud-panel-offline-ports">
            {ports(true)}
          </section>
        )}
        {/* Where previews stand while there is no connection: restarting, stopped, or closed with it. */}
        {ports && !cloud.machine && (
          <section className="shrink-0" aria-label="Ports" data-testid="cloud-panel-offline-ports">
            {ports(false)}
          </section>
        )}
        {showOfflineDock && renderDock(hideOfflineDock)}
      </CloudPanelPlaceholder>
    );
  }
  return (
    <Suspense fallback={null}>
      <RightPanel
        cwd={cloud.root}
        isGit={!!cloud.gitSource}
        branch={undefined}
        events={tab ? log.events : undefined}
        version={tab ? log.version : undefined}
        live={live}
        workingTree={!tab}
        sessionId={session.id}
        mentionTabId={chatTabId}
        onSendCommentsToChat={sendToCloudChat}
        onSendNotes={sendNotes}
        onSendImageAnnotationsToChat={sendToCloudChat}
        statusKey={session.tabs.map((item) => item.status).join(",")}
        rootName={cloud.workspaceName}
        gitSource={cloud.gitSource}
        fileSource={cloud.fileSource}
        onFixErrors={checkFix && tab && !isTerminalTab(tab) ? checkFix.fix : undefined}
        fixBusy={checkFix?.busy}
        machineWorkspace={cloud.machine ? cloud.removableWorkspace : undefined}
        repositories={cloud.repositories && cloud.repositories.length > 1 ? { list: cloud.repositories.map((repo) => repo.repo), selected: cloud.repository, onSelect: cloud.selectRepository } : undefined}
        repositoriesError={!cloud.gitSource ? cloud.repositoriesError : null}
        onRetryRepositories={cloud.retryRepositories}
        readOnlyReason={cloud.checkout === "unnamed" ? "This is the workspace’s own folder, not this session’s worktree, so it is view only here." : cloud.manage ? null : (cloud.backend.readOnlyReason ?? "View only: commits, pushes and file edits need manage access to this VM.")}
        ports={ports ? () => ports(true) : undefined}
        portsCount={portsCount}
        computer={!!cloudDesktop}
        cloudDesktop={cloudDesktop}
        renderDock={renderDock}
        externalBackgroundTasks={externalBackgroundTasks}
        swarmRpcClient={swarmRpcClient as never}
        onOpenExternalTerminal={canOpenCloudTerminal ? openCloudTerminalInDock : undefined}
        onFocusExternalTerminal={focusCloudTerminalDock}
      />
    </Suspense>
  );
}

/**
 * A cloud session's header in a narrow window (about 960 px with the side
 * panel open) gives way in order, so the title stays readable: it keeps about
 * its first 12 characters while everything else has given all it can.
 *
 * 1. The branch and location chips shrink to their icons (`HEADER_CHIP_YIELDS`):
 *    the label truncates, and with no room left for even an ellipsis it wraps
 *    out of sight. The chip is one line high, so the wrapped label is clipped,
 *    and its tooltip still says what it is.
 * 2. The project name shrinks away.
 * 3. Only then the title truncates.
 * 4. In a header too narrow for all of that (`HEADER_TIGHT`), the project and
 *    the branch chip are left out: the sidebar row shows both.
 * 5. In that same narrow header the terminal-view switch (PRO-86) must not
 *    cost the title its first 12 characters. A switch that is only a disabled
 *    placeholder ("not available here") is left out. A switch that works
 *    stays, and the location chip is left out instead: the sidebar row says
 *    where the session runs and has the same workspace menu.
 * 6. In that same narrow header the icon buttons on the right are 32 px
 *    instead of 40 px wide, still the bar's full height
 *    (`HEADER_TIGHT_BUTTONS`), so the full-height buttons do not take the
 *    title's first characters either.
 * 7. The port-forward chip (PRO-355) with nothing forwarded is left out of a
 *    header up to 480 px wide (`PortForwardChip`): the Ports tab forwards a
 *    port just the same. One that counts forwards stays.
 * 8. A cloud workspace's Run, Git and Share (#1289, `CloudHeaderActions`)
 *    are icons alone in a header up to 720 px wide and left out of one up to
 *    600 px wide, before any chip gives way to them: Run is off there, Git
 *    opens the side panel's Changes tab, and Share is in the workspace menu
 *    of the location chip and of the sidebar row.
 *
 * At that narrow width, breadcrumb padding, gaps and chip margins tighten
 * to keep the title readable beside the full-height 40px action buttons.
 * The connection and role chips never shrink. The shrink factors do the
 * ordering: a larger one takes (nearly) all the squeeze until it is at its
 * minimum.
 */
const HEADER_CHIP_YIELDS = "h-6 min-w-[24px] shrink-[1000] flex-wrap content-start gap-x-1 whitespace-nowrap py-0 leading-6";
/** The chip's icon fills its one line (6 + 12 + 6 = 24 px), so a wrapped label starts below the chip and none of it shows. */
const HEADER_CHIP_ICON = "my-1.5 size-3 shrink-0";
/** A 6 px status dot fills the same 24 px line (9 + 6 + 9 = 24 px) inside a yielding header chip. */
const HEADER_CHIP_DOT = "my-[9px]";
const HEADER_CHIP_LABEL = "min-w-[2ch] grow basis-0";
const HEADER_PROJECT_YIELDS = "min-w-0 shrink-[40]";
const HEADER_TIGHT = "@max-[430px]/session-header:hidden";
/**
 * Progressive `@container/session-header` collapse tiers so narrow local headers never crowd the title bar. Zen mode,
 * the chat's own maximize, is not among them: an open side panel has its own, and each column keeps the one that is its.
 */
const HEADER_HANDOFF_YIELDS = "@max-[640px]/session-header:hidden";
const HEADER_MEMORY_YIELDS = "@max-[640px]/session-header:hidden";
const HEADER_NARROWEST_YIELDS = "@max-[350px]/session-header:hidden";
const HEADER_COST_YIELDS = "@max-[600px]/session-header:hidden";
const HEADER_SPLIT_YIELDS = "@max-[580px]/session-header:hidden";
const HEADER_OPEN_IN_YIELDS = "@max-[540px]/session-header:hidden";
const HEADER_TIGHT_BUTTONS = "@max-[1040px]/session-header:[&_button:has(>svg:only-child)]:w-8";

/**
 * A calm local session's header gives way in this order, so the session's title is the last thing cut and nothing
 * leaves the header. The shrink factors do the ordering, as in the cloud header above.
 *
 * 1. The words of the chips (issue, Autopilot, automation, account): each is left as its icon (`HEADER_CHIP_YIELDS`).
 * 2. The project's name with its slash, whole (`HEADER_PLACE_YIELDS`): the sidebar and the title's tooltip place it.
 * 3. The chat's name in the chat menu's chip, down to its dot, its position ("1/3") and its arrow (`ChatTabMenu`).
 * 4. Only then the title, with an ellipsis.
 *
 * A narrower header makes room first: its parts stand closer together (`HEADER_CROWDED`), and some
 * buttons are left out (`HEADER_*_YIELDS` above), each still in the ⋮ menu or on its shortcut. At 430 px and under the chips go too (`HEADER_TIGHT`), and
 * Back and Forward, which the Go menu has; a run that goes on keeps only its mark, and a bot only its picture. At 350 px and under the terminal's button goes to the ⋮ menu, and Session
 * overview while the side panel is open, since the panel has the same overview.
 */
const HEADER_PLACE_YIELDS = "h-5 min-w-0 shrink-[200] flex-wrap overflow-hidden leading-5";
/** In a roomy header the parts stop short of the actions, so there is always a free stretch to drag the window by. */
const HEADER_DRAG_ROOM = "@min-[760px]/session-header:pr-5";
const HEADER_CROWDED = "@max-[600px]/session-header:gap-1 @max-[600px]/session-header:px-0.5 @max-[600px]/session-header:[&>*]:ml-0";

/** GitHub's mark (the Octicons `mark-github` outline, MIT), since the icon set carries no brand marks. */
function GithubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={className} fill="currentColor">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

const HOME_CHIP = "flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-veil-raised hover:text-foreground";

/** The header's first mark: where the project's origin remote is hosted, or this computer when there is none. */
function ProjectHome({ identity, onRefresh }: { identity: GithubIdentity; onRefresh: () => void }) {
  // An older backend says nothing of the host: a GitHub repo is still known by its name.
  const host = identity.remoteHost ?? (identity.repo ? "github" : null);
  if (host === "github") {
    const label = identity.login ? `Connected to GitHub as ${identity.login}` : "On GitHub";
    return (
      <WithTooltip label={identity.login ? `${label}. ${describeGithubIdentity(identity)}` : `On GitHub${identity.repo ? `: ${identity.repo}` : ""}`}>
        <button type="button" onClick={onRefresh} aria-label={label} className={HOME_CHIP} data-testid="session-github-account">
          <GithubMark className="size-3.5" />
        </button>
      </WithTooltip>
    );
  }
  const [Icon, label, testId] =
    host === "gitlab" ? [LogoGitlab, "On GitLab", "session-gitlab-remote"] : host === "other" ? [Server, "On a Git remote", "session-other-remote"] : [Laptop, "On this computer only: no remote yet", "session-local-only"];
  return (
    <WithTooltip label={label}>
      <span role="img" aria-label={label} className={HOME_CHIP} data-testid={testId}>
        <Icon className="size-3.5" />
      </span>
    </WithTooltip>
  );
}

/**
 * A local session's header in the main window: the title bar names the place
 * (the GitHub account, the project and the branch) with the session's chips,
 * and holds its actions at the right edge. The workspace's tabs are a row of
 * their own under it, with the "+" that opens one at their end, unless the
 * reader turned the row off in Settings (then the sidebar alone lists them).
 */
/** What a presence tab id names in this session: an agent tab's title or a terminal. */
function tabLabelOf(cloud: CloudSessionModel, tabId: string): string | null {
  const tab = cloud.session.tabs.find((candidate) => candidate.id === tabId);
  if (tab) return tab.title?.trim() || cloudAgentLabel(tab.harness);
  const terminal = cloud.terminals.find((candidate) => candidate.ptyId === tabId || candidate.id === tabId);
  return terminal ? `Terminal ${terminal.number}` : null;
}

/** When a stopped workspace was last saved, as its stop reported it (PRO-33). */
function CloudLastSaved({ cloud }: { cloud: CloudSessionModel }) {
  const item = findCloudWorkspace(useCloudCatalog(), cloud.orgId, cloud.workspaceId);
  const saved = item ? lastSavedText(item) : null;
  return saved ? (
    <span className="max-w-md px-6 text-center text-support text-faint" data-testid="cloud-last-saved">
      {saved}
    </span>
  ) : null;
}

/** A cloud or machine session with no tab: its lock, or one state of its workspace (stopped, loading, empty) with what this person can do about it. */
function CloudSessionEmpty({
  cloud,
  start,
}: {
  cloud: CloudSessionModel;
  start: WorkspaceStart;
}) {
  const machine = cloud.machine;
  const [startingTab, setStartingTab] = useState(false);
  const startNewChat = () => {
    if (startingTab || !cloud.canAddTabs) return;
    setStartingTab(true);
    const agent = cloud.agents[0]?.id ?? "claude";
    void cloud.addAgentTab({ agent }).finally(() => setStartingTab(false));
  };
  const wayOn = (
    <>
      {start.note && <span role="alert" className="max-w-sm px-6 text-center text-body text-destructive">{start.note}</span>}
      {start.answer && <span role="status" className="max-w-sm px-6 text-center text-support text-muted-foreground">{start.answer}</span>}
      {start.action && (
        <Button size="xs" variant={cloud.asleep && !cloud.comingUp ? "default" : "outline"} className="mt-2" disabled={start.busy} onClick={start.action.run}>
          {start.busy ? start.action.busyLabel : start.action.label}
        </Button>
      )}
    </>
  );
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1 text-body text-muted-foreground">
      {cloud.locked ? (
        // No access (never shared, or removed): the lock pane replaces the whole session body.
        <NotSharedNotice kind={cloud.locked} onBack={() => selectSession(null)} onOverview={openHome} onRecheck={cloud.recheckAccess}
          requestTarget={machine ? undefined : { orgId: cloud.orgId, workspaceId: cloud.workspaceId }} />
      ) : (
        // One state at a time: stopped, loading, or empty (with what this person can do about it).
        machine ? (
          !cloud.connected ? (
            <span data-testid="machine-session-loading">{machine.state.state === "offline" ? `${machine.name} isn't reachable.` : `Connecting to ${machine.name}…`}</span>
          ) : (
            <>
              <span>No chats in this session</span>
              <span className="text-support text-faint">Start a new chat, or open a terminal on {machine.name} from the right panel.</span>
              {cloud.canAddTabs && cloud.manage && (
                <Button size="xs" variant="default" className="mt-2" disabled={startingTab} onClick={startNewChat} data-testid="machine-session-new-chat">
                  {startingTab ? "Starting chat…" : "New chat"}
                </Button>
              )}
            </>
          )
        ) : cloud.comingUp ? (
          <>
            <CloudResumeStatus stacked orgId={cloud.orgId} workspaceId={cloud.workspaceId} title="Waking VM…" askedAt={start.startedAt} />
            {wayOn}
            <CloudLastSaved cloud={cloud} />
          </>
        ) : cloud.asleep ? (
          <>
            <span>VM stopped</span>
            <span className="text-support text-faint">
              {cloud.backend.readOnlyReason ? "Its saved conversations appear here; nothing runs while it is stopped." : "Its saved conversations appear here; nothing runs until you start it or send a message."}
            </span>
            {wayOn}
            <CloudLastSaved cloud={cloud} />
          </>
        ) : !cloud.connected ? (
          <>
            <span data-testid="cloud-session-loading">Loading the session…</span>
            {start.action && <span className="text-support text-faint">The connection is taking longer than usual.</span>}
            {wayOn}
          </>
        ) : (
          <>
            <span>No chats in this session</span>
            <span className="text-support text-faint">
              {cloud.manage ? "Start a new chat or open a terminal in the right panel." : "Only this VM's creator or an organization owner or admin can start a chat or open a terminal."}
            </span>
            {cloud.canAddTabs && cloud.manage && (
              <Button size="xs" variant="default" className="mt-2" disabled={startingTab} onClick={startNewChat} data-testid="cloud-session-new-chat">
                {startingTab ? "Starting chat…" : "New chat"}
              </Button>
            )}
          </>
        )
      )}
    </div>
  );
}

/** Where a cloud session runs, and whether this window is attached to it. The location chip holds the workspace's lifecycle actions. */
function CloudLocation({
  cloud,
  yields = false,
  calm = false,
  onShowPorts,
  startLabel,
}: {
  cloud: CloudSessionModel;
  startLabel?: string;
  /** Left out of a tight header (see the order above). */
  yields?: boolean;
  /** In calm header mode, keep the breadcrumb uncluttered like Local PC (details & sync stay inside the dropdown menu). */
  calm?: boolean;
  /** Opens the side panel's Ports tab; absent for anyone who may not use previews, and in a window with no panel. */
  onShowPorts?: () => void;
}) {
  const { location } = cloud;
  const connection = startLabel ? { label: startLabel, tone: "pending" } : cloud.connection;
  const catalog = useCloudCatalog();
  const item = findCloudWorkspace(catalog, cloud.orgId, cloud.workspaceId);
  const menu = useRowMenu();
  const [request, setRequest] = useState<LifecycleRequest | null>(null);
  const [diagnostics, setDiagnostics] = useState(false);
  const [mirror, setMirror] = useState(false);
  const { status } = useAccount();
  const privacy = useDataPrivacy();
  const sessionId = parseCloudWorkspaceKey(cloud.session.id)?.sessionId;
  const nudgeSession = sessionId && !cloud.locked && privacy.ready && !privacy.enabled && phase2Ready(status, cloud.orgId, "nudges")
    ? { orgId: cloud.orgId, workspaceId: cloud.workspaceId, sessionId, title: cloud.session.title }
    : undefined;
  const [error, run] = useLifecycleRun();
  const title = `Runs in the cloud VM ${cloud.workspaceName} (${location.provider}, ${location.org}), not on this computer.`;
  const chipClass = cn("tx-quiet ml-1 flex max-w-[30%] items-center overflow-hidden rounded-md px-1.5 text-support text-muted-foreground", HEADER_CHIP_YIELDS, yields && HEADER_TIGHT);
  const chip = (
    <>
      <Cloud className={HEADER_CHIP_ICON} />
      <span className={cn("truncate", HEADER_CHIP_LABEL)}>Cloud · {location.provider} · {location.org}</span>
    </>
  );
  const diagnosticsOffered = offersCloudDiagnostics(status, cloud.orgId);
  const detailsRequest = request && ["restart", "details", "copy-machine", "copy-info"].includes(request.action);
  const detailsVisible = !cloud.locked && !!item && request?.item.workspace.id === cloud.workspaceId && request.item.workspace.orgId === cloud.orgId;
  const mirrorOffered = !cloud.locked && (!startLabel || cloud.connected);
  useEffect(() => {
    if (detailsRequest && !detailsVisible) setRequest(null);
  }, [detailsRequest, detailsVisible]);
  return (
    <>
      {!calm && item && !cloud.locked && <CloudWorkspaceDetails item={item} />}
      {item || diagnosticsOffered || onShowPorts ? (
        <DropdownMenu {...menu.root}>
          <DropdownMenuTrigger asChild {...menu.trigger}>
            <button
              type="button"
              className={cn(chipClass, "outline-none transition-colors hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40")}
              data-testid="session-location"
              title={title}
              aria-label={`Cloud VM ${cloud.workspaceName}: actions`}
            >
              {chip}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-[17rem]">
            <DropdownMenuLabel className="truncate">VM · {cloud.workspaceName}</DropdownMenuLabel>
            {item && <WorkspaceActionItems item={item} detailsAllowed={!cloud.locked} onLifecycle={setRequest} run={run} archived={item.workspace.state === "archived"} />}
            {/* For anyone who can read the workspace's files; a locked session has none to copy. */}
            {item && mirrorOffered && (
              <>
                <DropdownMenuSeparator />
                <CloudMirrorMenuItem onSelect={() => setMirror(true)} />
              </>
            )}
            {onShowPorts && (
              <>
                {item && <DropdownMenuSeparator />}
                <DropdownMenuItem onSelect={onShowPorts}>
                  <Globe /> Ports and previews
                </DropdownMenuItem>
              </>
            )}
            {diagnosticsOffered && (
              <>
                {item && <DropdownMenuSeparator />}
                <CloudDiagnosticsMenuItem onSelect={() => setDiagnostics(true)} />
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        // Not in this person's workspace list (no longer shared with them): there is nothing to act on, so the chip only says where it ran.
        <span className={chipClass} data-testid="session-location" title={title}>
          {chip}
        </span>
      )}
      {error && (
        <span className="ml-1 truncate text-support text-destructive" role="alert">
          {error}
        </span>
      )}
      {request && (!detailsRequest || detailsVisible) && <WorkspaceLifecycleDialog request={request} onClose={() => setRequest(null)} />}
      {diagnostics && <CloudDiagnosticsDialog request={{ orgId: cloud.orgId, workspaceId: cloud.workspaceId }} onClose={() => setDiagnostics(false)} />}
      {mirror && mirrorOffered && <CloudMirrorDialog request={{ orgId: cloud.orgId, workspaceId: cloud.workspaceId, workspaceName: cloud.workspaceName }} onClose={() => setMirror(false)} />}
      {!calm && mirrorOffered && <CloudMirrorChip orgId={cloud.orgId} workspaceId={cloud.workspaceId} onOpen={() => setMirror(true)} />}
      {/* One connection chip (is it live) and one role chip (what this person may do); a locked session has no connection to report. */}
      {!cloud.locked && (
        <span
          className={cn(
            "tx-quiet ml-1 flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 text-support",
            connection.tone === "live" ? "text-foreground" : "text-muted-foreground",
          )}
          data-testid="session-connection"
          role="status"
          title={cloud.unavailable ?? undefined}
        >
          <span className={cn("size-1.5 rounded-full", connection.tone === "live" ? "bg-success" : connection.tone === "pending" ? "bg-warning" : "bg-faint")} aria-hidden />
          {connection.label}
        </span>
      )}
      {/* While the list and the runtime disagree about a new share, the pane says so; no chip claims either. */}
      {cloud.locked !== "checking" && cloud.locked !== "pending" && cloud.locked !== "deleted" && <AccessChip you={cloud.collab.you} viewOnly={cloud.connected && !cloud.manage} className="ml-1" />}
      {cloud.collab.live && <PresenceAvatars collabKey={cloud.collab.key} you={cloud.collab.you} tabLabel={(tabId) => tabLabelOf(cloud, tabId)} nudgeSession={nudgeSession} />}
    </>
  );
}

/**
 * One session: a header naming the place, the selected sidebar tab's
 * full-height body, and the right panel. A local session runs on this
 * computer; a cloud one (`cloud`) in a workspace VM, through its backend.
 */
export const SessionView = memo(function SessionView({
  session,
  sidebarOpen,
  onToggleSidebar,
  cloud,
  chrome,
  showLegacyHeaderActions = false,
}: {
  session: SessionEntry;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  /** A cloud session: its backend, terminals, sources and location. */
  cloud?: CloudSessionModel;
  /** What this window draws around the session; the main window's full chrome when absent. */
  chrome?: SessionChrome;
  /** Opt-in toggle for legacy header action buttons (Open In, Share, Branch Git, Continue). Default false. */
  showLegacyHeaderActions?: boolean;
}) {
  const compact = !!chrome?.compact;
  // PRO-28: the side panel's Ports tab, from the header's menus; a compact window has no panel.
  const showPorts = cloud?.ports.offered && !compact ? () => showPanelTab("ports") : undefined;
  const backend = cloud?.backend ?? localSessionBackend(session.id);
  // A session on a paired machine (PRO-347): the cloud views, with the machine's chip, strips and terminal dock.
  const machine = cloud?.machine;
  const start = useCloudStart(cloud);
  const cloudCatalog = useCloudCatalog();
  const cloudCatalogItem = cloud && !machine ? findCloudWorkspace(cloudCatalog, cloud.orgId, cloud.workspaceId) : null;
  const workspaceStart = useWorkspaceStart(cloud && !machine && !cloud.locked ? cloud : null, cloudCatalogItem, !cloud?.backend.readOnlyReason);
  const startAction = workspaceStart.action;
  const pressStart = useRef(startAction?.run);
  pressStart.current = startAction?.run;
  // The desktop is given a stable press: it is not drawn again for each render of this page.
  const desktopStart = useCallback(() => pressStart.current?.(), []);
  const offersStart = !!startAction && !!cloud?.asleep;
  const { status: desktopAccount } = useAccount();
  const privacy = useDataPrivacy();
  const desktopScope = cloud && !machine && !compact && !start && !cloud.locked
    && privacy.ready && !privacy.enabled
    ? `${desktopAccount.context?.account ?? desktopAccount.identity?.email}:${cloud.orgId}:${cloud.workspaceId}:${session.id}` : null;
  // PRO-209: an agent driving the cloud desktop's browser, rendered inside the Right Sidebar Desktop tab.
  const desktopAgent = useCloudDesktopAgent(desktopScope && cloud ? cloud.client : null,
    desktopScope && cloud ? cloudWorkspaceKey(cloud.orgId, cloud.workspaceId) : null);
  // The chat on screen takes a screenshot of the desktop, else the one used last.
  const terminals = useTerminals();
  const pickedTab = terminals.selected[session.id];
  const desktopChatTab = pickedTab?.kind === "agent" && session.tabs.some((tab) => tab.id === pickedTab.id)
    ? pickedTab.id : session.activeTab ?? session.tabs[0]?.id ?? null;
  const renderSideBySideDesktop = useMemo(() => {
    if (!desktopScope || !cloud) return undefined;
    return () => (
      <CloudDesktopPane
        key={`panel:${desktopScope}:${cloud.mayControlTerminals}`}
        client={cloud.client}
        asleep={cloud.asleep}
        comingUp={cloud.comingUp}
        control={cloud.mayControlTerminals}
        visible
        agent={desktopAgent?.driving ?? null}
        workspaceName={cloud.workspaceName}
        sessionId={session.id}
        tabId={desktopChatTab}
        compact
        expanded={false}
        onReconnect={() => reconnectCloudWorkspace({ orgId: cloud.orgId, workspaceId: cloud.workspaceId })}
        onStartWorkspace={offersStart ? desktopStart : undefined}
        startingWorkspace={workspaceStart.busy}
        startNote={workspaceStart.note}
      />
    );
  }, [
    desktopScope,
    cloud,
    session.id,
    desktopChatTab,
    desktopAgent?.driving,
    offersStart,
    desktopStart,
    workspaceStart.busy,
    workspaceStart.note,
  ]);
  const local = backend.caps.local;
  const optimistic = isOptimisticSessionId(session.id);
  const isGit = useSessionIsGit(session, local && !optimistic);
  const quick = isQuickChat(session);
  const pipelineRole = pipelineForSession(useIssuePipelines(), session.id);
  // Orchestration runs (PRO-274), behind Settings → Experimental: a session of a git project on this computer can lead one.
  // A bot leads runs from its own chats, which have no project, whether or not that switch is on.
  const canLead = local && !cloud && !compact && (!quick || !!session.bot) && !optimistic;
  // One rule for the bottom terminal drawer, its header toggle and its Ctrl+`: a local session in a full window.
  // A compact window (a floating one) and a cloud or machine session have none.
  const hasTerminalDrawer = local && !cloud && !compact;
  const runsOn = useExperimentalSettings(canLead)?.orchestratorRuns === true;
  const runOffered = canLead && (session.bot ? true : runsOn && isGit);
  const run = useRun(session.id, runOffered);
  // A bot is asked for a run in words, so a chat of its that leads none has no page that says how to start one.
  const runShown = useRunViewShown(session.id) && runOffered && (!session.bot || !!run);
  // The window's right column an open piece of the run is shown in, beside the title bar (PRO-383).
  const [pieceColumn, setPieceColumn] = useState<HTMLDivElement | null>(null);
  const prefs = usePrefs();
  const zenMode = !compact && prefs.zenMode;
  const cloudPanelReady = !!desktopScope && !!renderSideBySideDesktop;
  useEffect(() => {
    if (!desktopScope) return;
    const apply = () => {
      if (compact || zenMode || !cloudPanelReady) return false;
      setPrefs({ panelOpen: true });
      showPanelTab("computer");
      return true;
    };
    const pending = peekPendingCloudDesktop();
    if (pending && apply()) consumePendingCloudDesktop();
    const open = () => {
      if (apply()) consumePendingCloudDesktop();
    };
    window.addEventListener(OPEN_CLOUD_DESKTOP_EVENT, open);
    return () => window.removeEventListener(OPEN_CLOUD_DESKTOP_EVENT, open);
  }, [desktopScope, cloudPanelReady, compact, zenMode]);
  const store = useSessionStore();
  // Unified 3-pane layout: Left = Sessions, Center = Chat only, Right = Tools/Views.
  // Center tab strips are permanently removed on both Local PC and Cloud VM.
  const remotePanes = !!cloud && !machine && !compact && !cloud.locked;
  const remoteTabRow = useRemoteTabRow(session, cloud, remotePanes);
  const stripRow = false;
  // A tab's panel is named by its row in the left sidebar.
  const labelledBy = tabNodeId;
  // What the chat's Delete workspace acts on; a cloud session's is its runtime's.
  const localWorkspace = cloud ? undefined : localRemovableWorkspace(session);
  const project = store.projects.find((p) => p.path === session.projectPath);
  const calmHeader = !compact && !showLegacyHeaderActions;
  const calmLocalHeader = local && !cloud && calmHeader;
  const localShare = useLocalShare(session.id);
  // A chat's linked repository has its own identity even when its working folder has no Git panels.
  // A cloud session's account is not this computer's to say; calm headers hide the badge so skip the IPC.
  const identityPath = cloud || calmHeader || optimistic ? null : (session.link?.path ?? (isGit ? session.cwd : null));
  const githubIdentity = useGithubIdentity(identityPath);
  // A shell an agent was started in is that agent's tab (#437), drawn by its tab view and not as a shell beside it.
  const shellPanes = terminals.panes.filter((pane) => pane.sessionId === session.id && !pane.hidden && !session.tabs.some((tab) => tab.pane === pane.id));
  const cloudTerminals = cloud?.terminals ?? [];
  const browserState = useBrowser();
  const browserPages = local
    ? pagesFor(browserState.pages, session.cwd).filter((page) => compact || !browserState.panelPageIds?.has(page.id))
    : [];
  useEffect(() => {
    if (local && !optimistic) void bootBrowser();
  }, [local, optimistic]);
  const savedTabs = useTabState();
  const savedLayout = followedLayout(layoutOf(savedTabs, workspaceKey(session, store.chatsPath)), [session]);
  const candidates: SelectedSessionTab[] = [
    ...session.tabs.map((tab) => ({ kind: "agent" as const, id: tab.id })),
    ...shellPanes.map((pane) => ({ kind: "terminal" as const, id: pane.id })),
    ...browserPages.map((page) => ({ kind: "browser" as const, id: page.id })),
  ];
  const savedPanes = [...(savedLayout.panes ?? [])].sort((a, b) => Number(b.id === savedLayout.focusedPane) - Number(a.id === savedLayout.focusedPane));
  const restored = !cloud && !compact ? savedPanes.flatMap((pane) => candidates.filter((tab) => tabKey(tab.kind, tab.id) === pane.active))[0] : undefined;
  const requested = followedSelection(session, terminals.selected[session.id] ?? restored);
  // Terminals, browser pages and files live in the Right Sidebar — never in the center Chat pane.
  // The floating window has no sidebar: shells and pages show here, and files in the editor pane.
  const terminalIds: string[] = compact ? shellPanes.map((pane) => pane.id) : [];
  const shownTab = useRef<{ sessionId: string; tab: SelectedSessionTab } | null>(null);
  const lastShown = shownTab.current?.sessionId === session.id ? shownTab.current.tab : null;
  const kept = cloud ? lastShown : null;
  const inCenter = (tab: SelectedSessionTab | null | undefined) => (tab?.kind === "agent" || (compact && tab?.kind !== "review") ? tab : null);
  const agentIds = session.tabs.map((tab) => tab.id);
  const selected: SelectedSessionTab | null = resolveSessionTab({
    requested: inCenter(requested) ?? undefined,
    // Opening something in the panel leaves the chat that was on screen where it is.
    current: inCenter(kept ?? (requested && !inCenter(requested) ? lastShown : null)),
    agentIds,
    activeTab: session.activeTab,
    terminalIds,
    browserIds: compact ? browserPages.map((page) => page.id) : [],
    reviewIds: [],
  });
  // The asked-for tab is restored across reloads, before its shell or page has loaded. Until it is the
  // tab shown, the fallback on screen is no request: following it would rewrite the panes' saved tabs.
  const selectionShown = !!terminals.selected[session.id] && !!requested && selected?.kind === requested.kind && selected.id === requested.id;
  const opened = !!kept || (!!session.activeTab && agentIds.includes(session.activeTab));
  shownTab.current = selected && (!cloud || opened) ? { sessionId: session.id, tab: selected } : null;
  // The sidebar marks the row of the tab that is on screen.
  const selectedKind = selected?.kind ?? null;
  const selectedId = selected?.id ?? null;
  useLayoutEffect(() => {
    setVisibleSessionTab(session.id, selectedKind && selectedId ? { kind: selectedKind, id: selectedId } : null);
    return () => setVisibleSessionTab(session.id, null);
  }, [session.id, selectedKind, selectedId]);
  const activeTab = selected?.kind === "agent" ? session.tabs.find((tab) => tab.id === selected.id) : undefined;
  const transferSessionId = cloud ? parseCloudWorkspaceKey(session.id)?.sessionId : undefined;
  const transferRevision = desktopAccount.context?.revision;
  const canTransfer = cloud && !machine && !compact && !start && !cloud.locked && cloud.connected && cloud.manage
    && privacy.ready && !privacy.enabled && phase2Ready(desktopAccount, cloud.orgId, "workspaceTransferToLocal")
    && cloud.client?.hasCapability("workspace-transfer/3");
  // PRO-404: a machine session's branch, diff size and next Git step, read and run on the machine (21.08).
  // A cloud workspace's is read the same way, but only while its panel is open: that is where its step is said.
  const cloudBranch = !!cloud && !machine && !cloud.locked && prefs.panelOpen;
  const machineBranch = useMachineBranch({
    session,
    machineName: machine?.name ?? cloud?.workspaceName ?? "",
    backend,
    gitSource: cloudBranch ? cloud.gitSource : !cloud?.locked ? machine?.branchGit?.source : undefined,
    fileSource: machine || cloudBranch ? cloud?.fileSource : undefined,
    remote: (cloudBranch ? cloud.repositories?.find((repo) => repo.repo === cloud.repository)?.remote : machine?.branchGit?.remote) ?? null,
    baseRef: machine?.branchGit?.baseRef ?? null,
    connected: (!!machine || cloudBranch) && !!cloud?.connected,
    tabId: activeTab?.id,
  });
  // The side panel follows the agent tab while a review, terminal or page is on screen (PRO-392): swapping it for a
  // working-tree panel remounted it on Overview, and its "Latest turn" scope had no turn to read.
  const panelTab = activeTab ?? (selected ? session.tabs.find((tab) => tab.id === session.activeTab) ?? session.tabs[0] : undefined);
  // With a check's log (or another review tab) on screen, Fix errors still goes to the session's
  // agent: its last chat tab, so the log tab's hand-off bar has somewhere to send (PRO-394).
  const fixTab = selected?.kind === "agent" ? activeTab
    : session.tabs.find((tab) => tab.id === session.activeTab && !isTerminalTab(tab)) ?? session.tabs.find((tab) => !isTerminalTab(tab));
  // A machine session's checks are read on the machine and sent to its tab there (PRO-408).
  const machineCheckFix = machine && cloud ? {
    name: machine.name,
    source: machine.checkoutGitSource,
    generation: cloud.backend.generation,
    attach: cloud.client?.hasCapability("machine/8") && cloud.manage ? (tabId: string, prUrl: string) => cloud.client!.checkFailures(cloud.backend.logSessionId, tabId, prUrl) : null,
    send: (tabId: string, text: string) => cloud.backend.send(tabId, text, []),
  } : undefined;
  const canFixMachineChecks = !!machineCheckFix?.source && !!machineCheckFix.attach;
  const checkFix = useFixCheckErrors({
    sessionId: session.id, tabId: fixTab?.id, cwd: session.cwd, branch: session.branch,
    // A machine that cannot read check logs (an older TerminalX, or no manage access) offers none: its strip says to update it.
    enabled: !optimistic && (machine ? canFixMachineChecks : local && !cloud && isGit) && !!fixTab && !isTerminalTab(fixTab),
    machine: machineCheckFix,
  });
  const activeShell = selected?.kind === "terminal" ? shellPanes.find((pane) => pane.id === selected.id) : undefined;
  const tabViews = useTabViews();
  // Phase 1 (PRO-606): Chat↔Terminal (--resume) handoff is hidden behind
  // Settings → Experimental (default OFF) uniformly across This PC, Cloud VMs,
  // and paired machines. Normal workspace shell terminals remain available
  // side-by-side untouched; a tab already in terminal view keeps its return to chat.
  // `wanted: !cloud` avoids firing local-only IPC from isolated cloud views while
  // still subscribing to the live AppShell/in-memory Experimental settings store.
  const experimentalSwitches = useExperimentalSettings(!cloud);
  const chatTerminalHandoffEnabled = experimentalSwitches?.experimentalChatTerminalHandoff === true;
  const tabCurrentlyInTerminal = !!activeTab && tabViewIn(tabViews.views, activeTab) === "terminal";
  const terminalHandoffAllowed = chatTerminalHandoffEnabled || tabCurrentlyInTerminal;
  const terminalOffer = activeTab && !cloud?.locked && !start && terminalHandoffAllowed ? terminalViewOf(backend, activeTab) : null;
  const activeInTerminal = !!activeTab && !!terminalOffer?.available && tabCurrentlyInTerminal;
  // A tab that is a terminal (#437) has no live chat to go back to: its other face is the conversation it last held, when it held one.
  const activeIsTerminal = !!activeTab && local && isTerminalTab(activeTab);
  const terminalHasConversation = !!activeTab && (!!activeTab.providerSessionId || !!activeTab.history?.length);
  const viewSwitch = activeIsTerminal
    ? { toChat: "Show the last conversation", toTerminal: "Back to the terminal" }
    : { toChat: "Back to chat", toTerminal: "Show terminal view" };
  const switching = !!activeTab && !!tabViews.switching[activeTab.id];
  const workspaceLabel = session.worktreeRemoved ? workspaceName(session)
    : machineBranch.currentBranch === undefined ? session.branch : machineBranch.currentBranch;
  const workspaceTitle = session.removedWorkspace?.path ?? session.cwd;
  const baseNote = session.worktreeBase && !session.worktreeBase.warning ? `Base ${session.worktreeBase.commit.slice(0, 7)}${session.worktreeBase.fetched ? " · fetched at creation" : ""}` : null;
  const [continuationSource, setContinuationSource] = useState<TabEntry | null>(null);
  const [sharedMemoryOpen, setSharedMemoryOpen] = useState(false);
  // Sibling sessions share mounted pane bodies. Session-specific dialogs still reset.
  useEffect(() => { setContinuationSource(null); setSharedMemoryOpen(false); }, [session.id]);
  // The title-bar button and workspace menu carry the open tab into the same continuation dialog.
  // A machine session's continues in a new tab on the machine (PRO-408); a cloud VM session uses handoff/1.
  const canContinueCloudVm = !machine && !!cloud?.canAddTabs && !!cloud.backend.handoff && !cloud.backend.readOnlyReason;
  const continueTab = activeTab && (local || (machine && cloud?.canAddTabs && cloud.client?.hasCapability("machine/8")) || canContinueCloudVm) ? () => setContinuationSource(activeTab) : null;
  const continueLabel = machine || cloud ? "Hand off context to a new tab…" : "Hand off context…";
  const [renameError, setRenameError] = useState<string | null>(null);
  const workspace = managedWorkspaceFor(session);
  // The worktree's agent moved it off the branch it was made on: say where it is now.
  const own = worktreeCheckout(session, store.workspaces);
  // In the project's own folder, the header names what is checked out there now: it is what this conversation's agent
  // reads and commits to next, even when another conversation switched it. (The sidebar keeps naming the conversation by
  // the branch it worked on.)
  const root = rootCheckout(session, store.workspaces);
  const here = own ?? root;
  const movedTo = here && here.branch !== session.branch ? checkoutLabel(here) : null;
  // One action for local and cloud tabs, so a remapped shortcut switches either.
  // A cloud tab's terminal is the runtime's, which also moves a native Codex tab there (#644).
  const viewPlace = { remote: !local, toTerminal: local ? undefined : backend.toTerminal };
  useShortcut("session.toggleTerminalView", () => {
    if (activeTab && terminalOffer?.available) void toggleTabView(session, activeTab, viewPlace);
  });
  // Files, browser and terminals always open in the Right Sidebar (never as center tabs).
  const tabsInPanes = (!cloud && !compact) || remotePanes;
  const paneLayout = useWorkspacePaneLayout(session, selected, stripRow, remoteTabRow);
  const activeSplitTree = useWorkspaceSplitTree(paneLayout.row.workspace);
  // What a split starts from: the open tab, in the first pane. The calm header offers it under ⋮, the full one by its own button.
  const splitFrom: SplitPaneStart | null = tabsInPanes && !start && !compact && (!paneLayout.showStrip || activeSplitTree !== null)
    ? {
        workspace: paneLayout.row.workspace,
        remote: !!cloud,
        ...(selected?.kind === "terminal"
          ? { initialKind: "terminal", initialPayload: { terminalId: selected.id } }
          : selected?.kind === "browser"
            ? { initialKind: "preview", initialTitle: "Preview", initialPayload: { pageId: selected.id } }
            : { initialKind: "chat", initialTitle: activeTab?.title?.trim() || undefined, initialPayload: selected?.kind === "agent" ? { tabId: selected.id } : undefined }),
      }
    : null;
  // In a split, the tab keys act on the chat in use, which can be another than the session's selected one.
  const splitLeaf = activeSplitTree ? findPaneLeaf(activeSplitTree.root, activeSplitTree.focusedPaneId) : null;
  const splitChat = splitLeaf?.kind === "chat" && typeof splitLeaf.payload?.tabId === "string" && agentIds.includes(splitLeaf.payload.tabId) ? splitLeaf.payload.tabId : null;
  const inUse: SelectedSessionTab | null = splitChat ? { kind: "agent", id: splitChat } : selected;
  const switchInPaneStrip = false;
  // The header's own switch (only visible when experimental chat↔terminal handoff is enabled or a tab is already in terminal view).
  const switchInHeader = !!activeTab && !!terminalOffer?.available && (!activeIsTerminal || terminalHasConversation) && !switchInPaneStrip;
  // With no right panel, the session's files and reviews are in the editor pane beside the chat.
  const editors = useEditors();
  const hasEditors = compact && editors.editors.some((entry) => entry.sessionId === session.id);
  useLayoutEffect(() => {
    if (!compact) return;
    const restore = sessionWithoutPanel();
    // A page asked for in the panel's Browser shows here instead.
    const stop = onPanelTab((tab) => {
      const page = getBrowserState().focusedPanelPageId;
      if (tab === "browser" && page) setSelectedBrowser(session.id, page);
    });
    return () => { stop(); restore(); };
  }, [compact, session.id]);
  // A shell or a page covers the chat here, and nothing else in this view leads back to it.
  const backToChat = compact && !!selected && selected.kind !== "agent" ? (session.tabs.find((tab) => tab.id === session.activeTab) ?? session.tabs[0])?.id : undefined;
  // The same switch as a row of the title bar's '…' menu (uniformly gated by Experimental handoff on local & cloud).
  const menuTerminalView: SessionMenuTerminalView | null = terminalHandoffAllowed
    ? {
        available: !!activeTab && !!terminalOffer?.available && (!activeIsTerminal || terminalHasConversation),
        label: activeInTerminal ? viewSwitch.toChat : activeIsTerminal ? viewSwitch.toTerminal : "Open in terminal view",
        toggle: () => { if (activeTab) void toggleTabView(session, activeTab, viewPlace); },
      }
    : null;
  // Agents change files when their status changes; the explorer re-reads git then.
  const statusKey = session.tabs.map((t) => t.status).join(",");
  const fallbackChatTabId = activeChatTabIdForSession(session);
  const sendToFallbackChat = useMemo(
    () =>
      fallbackChatTabId
        ? (prompt: string) => {
            selectSessionTab(session.id, { kind: "agent", id: fallbackChatTabId });
            if (session.activeTab !== fallbackChatTabId) {
              void setActiveTab(session.id, fallbackChatTabId);
            }
            appendToDraftAndFocus(fallbackChatTabId, prompt);
          }
        : undefined,
    [fallbackChatTabId, session.id, session.activeTab],
  );

  // What is selected in a file beside the chat goes into the same box, and the file stays in view.
  const fileToChat = useMemo(
    () => (fallbackChatTabId ? { cwd: session.cwd, add: (text: string) => { appendToDraftAndFocus(fallbackChatTabId, text); } } : null),
    [fallbackChatTabId, session.cwd],
  );

  // Opening a session shows that session (#721). One with no tabs shows its
  // own page (`EmptySession`): its closed tabs, a new tab, Reopen. It is
  // never swapped for another session in the same folder, and nothing is
  // opened in it that the reader did not ask for. Closing the main window's
  // last tab returns to welcome. A cloud session never opens anything by
  // itself either: that could wake a stopped workspace.
  //
  // The compact floating window has no room for that page: a local session
  // there with no agent opens a shell, on opening and when its last tab
  // closes. An existing shell or page is never replaced when an agent tab closes.
  const shownKind = useRef(selectedKind);
  shownKind.current = selectedKind;
  const openedOn = useRef<string | null>(null);
  useEffect(() => {
    const opening = openedOn.current !== session.id;
    openedOn.current = session.id;
    if (!compact || !local || session.tabs.length || shownKind.current === "browser" || shownKind.current === "terminal") return;
    if (!opening && shownKind.current) return;
    void runTerminalOpen(session.id, () => activateLatestTerminal(session.id, session.cwd), "Couldn't open terminal");
  }, [local, compact, session.id, session.cwd, session.tabs.length]);

  // PRO-30 presence: what this person looks at in a shared workspace.
  const presenceKey = cloud?.collab.live ? cloud.collab.key : null;
  const presenceTarget = selected?.kind === "agent" ? selected.id : selected?.kind === "terminal" ? (cloudTerminals.find((terminal) => terminal.id === selected.id)?.ptyId ?? null) : null;
  useEffect(() => {
    if (!presenceKey) return;
    presenceTab(presenceKey, presenceTarget);
  }, [presenceKey, presenceTarget]);

  useShortcut("session.latestShell", () => {
    if (hasTerminalDrawer) {
      setPrefs({ terminalDrawerOpen: true });
    } else if (cloud && cloudTerminals.some((terminal) => !terminal.run)) {
      selectCloudTerminal(cloud.workspaceKey, cloudTerminals.filter((terminal) => !terminal.run).at(-1)!.id);
      showPanelDock();
    } else if (cloud && !start) {
      showPanelDock();
    }
  });
  // What the session's agents have used, at API list prices (PRO-273), beside
  // where it is; Settings → Experimental → Session cost.
  const cloudUsageCap = !!cloud && !machine && !!cloud.client?.hasCapability("session-usage/1");
  const cloudUsageSeenRef = useRef<Set<string>>(new Set());
  if (cloud && cloudUsageCap) cloudUsageSeenRef.current.add(cloud.workspaceKey);
  const showCloudCost = !!cloud && !machine && (cloudUsageCap || cloudUsageSeenRef.current.has(cloud.workspaceKey));
  const costChip = local && !optimistic ? <SessionCost session={session} className={calmHeader ? HEADER_COST_YIELDS : HEADER_TIGHT} />
    // A machine or cloud workspace session's usage (`machine/8` or `session-usage/1`, PRO-408, C5).
    : machine && cloud ? <SessionCost session={session} className={HEADER_TIGHT} machine={{
      name: machine.name,
      sessionId: cloud.backend.logSessionId,
      generation: cloud.backend.generation,
      read: cloud.client?.hasCapability("machine/8") || cloud.client?.hasCapability("session-usage/1") ? () => cloud.client!.sessionUsage(cloud.backend.logSessionId) : null,
    }} />
    : showCloudCost ? <SessionCost session={session} className={calmHeader ? HEADER_COST_YIELDS : HEADER_TIGHT} machine={{
      name: cloud.workspaceName,
      kind: "cloud",
      sessionId: cloud.backend.logSessionId,
      generation: cloud.backend.generation,
      read: cloudUsageCap ? () => cloud.client!.sessionUsage(cloud.backend.logSessionId) : null,
    }} />
    : null;
  const securityProfilesSettings = useSecurityProfilesSettings(local && !cloud && !compact && !optimistic);
  const activeSandboxProfile = useMemo(() => {
    if (!local || cloud || compact || optimistic || !securityProfilesSettings) return null;
    const resolved = resolveActiveSecurityProfileForWorkspace(
      securityProfilesSettings,
      session.cwd || session.projectPath,
    );
    return isActiveSandboxProfile(resolved) ? resolved : null;
  }, [local, cloud, compact, optimistic, securityProfilesSettings, session.cwd, session.projectPath]);
  const osSandboxStatus = useOsSandboxStatus(Boolean(activeSandboxProfile));
  const sandboxPill = useMemo(
    () => (activeSandboxProfile ? describeSessionSandboxPill(activeSandboxProfile, osSandboxStatus) : null),
    [activeSandboxProfile, osSandboxStatus],
  );
  return (
    <TerminalChatProvider session={local && !cloud ? session : undefined}>
    <FileToChatContext value={fileToChat}>
    <div className="relative flex h-full min-h-0 min-w-0 flex-1">
      {/* "Port N forwarded to 127.0.0.1:N" for each forward that opened unasked (14.10). */}
      {cloud?.ports.offered && <PortToasts connectionId={cloud.ports.connectionId} where={machine ? `on ${machine.name}` : `in ${cloud.workspaceName}`} />}
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col" data-conversation-column>
        {zenMode ? (
          <ZenModeBar />
        ) : (
        <header
          data-tauri-drag-region="deep"
          className={cn(
            "@container/session-header flex h-(--titlebar-h) shrink-0 items-center gap-1 pl-2 pr-2",
          )}
          style={{ paddingLeft: sidebarOpen ? 8 : unscaledTitlebarInset(TITLEBAR_INSET) }}
        >
          {!sidebarOpen && !compact && <AppMenu />}
          {!sidebarOpen && !compact && (
            <WithTooltip label="Show sidebar" shortcut="app.toggleSidebar">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Show sidebar"
                className={HEADER_ICON_BUTTON}
                onFocus={(event) => {
                  if (event.currentTarget.dataset.suppressFocusTooltip) {
                    delete event.currentTarget.dataset.suppressFocusTooltip;
                    event.preventDefault();
                  }
                }}
                onClick={(event) => {
                  if (event.detail > 0) event.currentTarget.blur();
                  onToggleSidebar();
                }}
              >
                <PanelLeft />
              </Button>
            </WithTooltip>
          )}
          {!compact && (!calmHeader || !sidebarOpen) && <NavigationButtons className={calmHeader && !cloud ? cn("flex shrink-0 items-center gap-0.5", HEADER_TIGHT) : undefined} />}
          {compact ? (
            <div className="flex min-w-0 flex-1 items-center gap-1 text-body" data-testid="session-compact-leading">{chrome?.leading}</div>
          ) : (
          /* A cloud header in a narrow window gives way in order (see HEADER_CHIP_YIELDS), and clips rather than run under the buttons on the right. */
          <div className={cn("flex min-w-0 flex-1 items-center gap-1.5 px-1 text-body", calmHeader && !cloud && cn(HEADER_CROWDED, HEADER_DRAG_ROOM), cloud && "overflow-hidden @max-[430px]/session-header:gap-0.5 @max-[430px]/session-header:px-0 @max-[430px]/session-header:[&>*]:ml-0")} data-testid="session-breadcrumb">
            {/* Where the project lives, first: hidden in the calm header, kept for legacy mode. */}
            {!calmHeader && identityPath && githubIdentity && <ProjectHome identity={githubIdentity} onRefresh={() => void refreshGithubIdentity(identityPath)} />}
            {/* A machine session names its machine first, with how it is reached (21.08); the sidebar names its project. */}
            {machine && cloud && <MachineSessionChip cloud={cloud} />}
            {/* A cloud session that goes by its project's name (untitled, or locked with nothing else to name) has one title, not the same one twice. */}
            {chrome?.bot ? chrome.bot.place : calmHeader && !cloud ? (
              <span className={cn("flex max-w-[30%]", HEADER_PLACE_YIELDS)} data-testid="session-place">
                {/* Leads the line, so a name with no room for a few letters wraps below it with its slash, out of sight. */}
                <span aria-hidden className="h-5 w-0" />
                <span className="flex min-w-7 grow basis-0 items-center gap-1.5">
                  <span className="truncate text-muted-foreground" title={quick ? "A quick chat: it has no project" : project?.name} data-testid="session-project">
                    {quick ? sessionProjectName(session, project) : (project?.name ?? "project")}
                  </span>
                  <span aria-hidden className="shrink-0 text-faint">/</span>
                </span>
              </span>
            ) : !machine && !(cloud && cloud.projectName === session.title) && (
              <>
                <span className={cn("max-w-[30%] truncate text-muted-foreground", cloud && HEADER_PROJECT_YIELDS, cloud && HEADER_TIGHT)} title={cloud ? cloud.projectName : quick ? "A quick chat: it has no project" : project?.name} data-testid="session-project">
                  {cloud ? cloud.projectName : quick ? sessionProjectName(session, project) : (project?.name ?? "project")}
                </span>
                {calmHeader ? (
                  <span aria-hidden className={cn("shrink-0 text-faint", cloud && HEADER_TIGHT)}>/</span>
                ) : (
                  <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint", cloud && HEADER_TIGHT)} />
                )}
              </>
            )}
            {calmHeader ? (
              <>
                <span
                  // Beside a bot's name it gets shorter after the chat menu's name does, but never without a few letters of which chat this is.
                  className={cn("truncate font-medium text-foreground", chrome?.bot && "min-w-8 shrink-[4]")}
                  title={
                    local
                      ? [workspaceLabel, workspaceTitle, baseNote].filter(Boolean).join("\n")
                      : [session.title, workspaceLabel].filter(Boolean).join(" · ")
                  }
                  data-testid="session-title"
                >
                  {session.title || workspaceLabel || "Untitled"}
                </span>
                {local && !cloud && <ChatTabMenu key={session.id} session={session} selected={inUse} noNewTab={chrome?.noNewTab} />}
                {cloud && session.tabs.length > 1 && (
                  <CloudChatTabMenu
                    session={session}
                    selected={inUse}
                    cloud={cloud}
                    harnesses={store.harnesses}
                    noNewTab={chrome?.noNewTab}
                  />
                )}
                {chrome?.bot?.state}
                {session.worktreeRemoved && <span className="min-w-0 shrink-[200] truncate text-support text-faint">· workspace removed</span>}
                {local && session.worktreeRemoved && <Button variant="ghost" size="sm" onClick={() => openWorkspaceRestore(session.id)}>Restore workspace…</Button>}
                {costChip}
              </>
            ) : local && workspaceLabel && own?.placeholder ? (
              /* Its worktree's branch still has the name drawn for it: until somebody names a branch, the chat goes by its title. */
              <>
                <span className="truncate text-foreground" title={[`On ${own.branch}, a name drawn for the workspace`, workspaceTitle].join("\n")} data-testid="session-title">
                  {session.title}
                </span>
                {costChip}
                <SessionMenu session={session} branch={own.branch} activeTabId={activeTab?.id ?? null} terminalView={menuTerminalView} onContinue={continueTab} />
              </>
            ) : local && workspaceLabel ? (
              /* A local chat is placed by its branch, not named by its title (the sidebar names it): "terminalx › main". */
              <>
              <span
                className="flex min-w-0 items-center gap-1 text-foreground"
                title={[session.title, workspaceTitle, baseNote].filter(Boolean).join("\n")}
                data-testid="session-branch"
              >
                <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
                {movedTo ? (
                  // Its agent moved the worktree to another branch (or a bare commit): that is where the session is now, and the folder keeps its own name beside it.
                  <>
                    <span className="truncate" title={root ? `Checked out now in this folder. This conversation started on ${session.branch ?? "another branch"}.` : `Checked out now. The worktree was made on ${session.branch ?? "its own branch"}.`} data-testid="session-checkout">
                      {movedTo}
                    </span>
                  </>
                ) : session.worktreeName && !session.worktreeRemoved ? (
                  <WorkspaceNameEditor
                    value={session.worktreeName}
                    onCommit={async (requested) => {
                      const renamed = await renameWorkspace(session.projectPath, session.cwd, requested);
                      return renamed.name;
                    }}
                    onError={setRenameError}
                    className="max-w-52"
                  />
                ) : (
                  <span className="truncate">{workspaceLabel}</span>
                )}
                {session.worktreeRemoved && <span className="shrink-0 text-support text-faint">· workspace removed</span>}
                {local && session.worktreeRemoved && <Button variant="ghost" size="sm" onClick={() => openWorkspaceRestore(session.id)}>Restore workspace…</Button>}
              </span>
              {costChip}
              <SessionMenu session={session} branch={here ? here.branch : (session.branch ?? null)} activeTabId={activeTab?.id ?? null} terminalView={menuTerminalView} onContinue={continueTab} />
              </>
            ) : (
              <>
                <span className="truncate text-foreground" title={session.title} data-testid="session-title">
                  {session.title}
                </span>
                {cloud && session.tabs.length > 1 && (
                  <CloudChatTabMenu
                    session={session}
                    selected={inUse}
                    cloud={cloud}
                    harnesses={store.harnesses}
                    noNewTab={chrome?.noNewTab}
                  />
                )}
                {costChip}
              </>
            )}
            {session.issue && (
              <WithTooltip label={session.issue.title + (session.issueWork?.link ? ` · ${linkText(session.issueWork.link)}` : "")}>
                <button
                  type="button"
                  onClick={() => void openExternalWebUrl(session.issue!.url)}
                  className={cn("ml-1 flex items-center overflow-hidden rounded-md bg-veil-raised px-1.5 text-support text-muted-foreground hairline transition-colors hover:bg-veil-strong hover:text-foreground", HEADER_CHIP_YIELDS, HEADER_TIGHT)}
                >
                  <CircleDot className={HEADER_CHIP_ICON} />
                  {/* Whole or not at all: "#4…" would name another issue. */}
                  <span className="min-w-max grow basis-0">{session.issue.identifier}</span>
                </button>
              </WithTooltip>
            )}
            {/* The account the open tab's agent runs on, only when that agent has several (#980). */}
            {((local && !cloud) || machine) && activeTab && <TabAccountLabel tab={activeTab} className={cn("ml-1 max-w-40 min-w-0 shrink-[1000] truncate text-support text-muted-foreground", HEADER_TIGHT)} />}
            {/* Who else works on the issue now (#441). It is the first to go when the header narrows. */}
            {session.issue && <SessionIssueWork session={session} sessions={store.sessions} className={cn("ml-1 max-w-48 min-w-0 shrink-[1000] overflow-hidden", HEADER_TIGHT)} />}
            {/* Autopilot is set up in the Branch tab; the header shows it only while it runs (docs/AUTOPILOT-PLACEMENT.md). */}
            {pipelineRole && (!pipelineRole.pipeline.standby || pipelineRole.pipeline.stage !== "work" || !!pipelineRole.pipeline.resolution || !!pipelineRole.pipeline.checkingLocally) && (
              // The issue pipeline this session is part of, as its author or its reviewer.
              <WithTooltip label={`${pipelineRole.role === "reviewer" ? "Reviewing" : "Working on"} ${(pipelineRole.pipeline.issue?.identifier ?? pipelineRole.pipeline.branch)} · ${pipelineRole.pipeline.note ?? (pipelineRole.pipeline.issue?.title ?? pipelineRole.pipeline.branch)}`}>
                <button
                  type="button"
                  onClick={() => showPanelTab("branch")}
                  // It gives way like the other chips, down to the dot that says where the pipeline stands (#584 left it rigid, and it ran under the actions).
                  className={cn("ml-1 flex max-w-48 items-center overflow-hidden rounded-md bg-veil-raised px-1.5 text-support text-muted-foreground hairline transition-colors hover:bg-veil-strong hover:text-foreground", HEADER_CHIP_YIELDS, HEADER_TIGHT, "gap-x-1.5")}
                  data-testid="session-pipeline"
                >
                  {/* The status laid out as the chip's own icon and label: the dot or pinwheel leads and stays, and the words are one label that is cut, then gone. */}
                  <PipelineStatus
                    pipeline={pipelineRole.pipeline}
                    className="contents"
                    dotClassName={HEADER_CHIP_DOT}
                    iconClassName={HEADER_CHIP_ICON}
                    labelClassName={cn("truncate", HEADER_CHIP_LABEL)}
                    lead={pipelineRole.role === "reviewer" ? <span className="font-normal text-muted-foreground">Reviewer · </span> : null}
                  />
                </button>
              </WithTooltip>
            )}
            {session.automation && (
              <WithTooltip label={`Open ${session.automation.name} in Automations`}>
                <button
                  type="button"
                  onClick={() => openAutomation(session.automation!.id)}
                  className={cn("ml-1 flex max-w-40 items-center gap-1 overflow-hidden rounded-md bg-veil-raised px-1.5 text-support text-muted-foreground hairline transition-colors hover:bg-veil-strong hover:text-foreground", HEADER_CHIP_YIELDS, HEADER_TIGHT)}
                  data-testid="session-automation"
                >
                  <CalendarClock className={HEADER_CHIP_ICON} />
                  <span className={cn("truncate", HEADER_CHIP_LABEL)}>{session.automation.name} #{session.automation.runNumber}</span>
                </button>
              </WithTooltip>
            )}
            {quick && !chrome?.bot && (
              // Where a quick chat runs: it has no project to say so.
              <span className="tx-quiet ml-1 flex h-6 min-w-6 max-w-[35%] shrink-[1000] items-center gap-1 overflow-hidden rounded-md px-1.5 text-support text-muted-foreground" title={session.cwd} data-testid="session-quick-place">
                <FolderOpen className="size-3 shrink-0" />
                <span className="truncate">{quickChatPlace(session)}</span>
              </span>
            )}
            {/* A cloud/machine session's branch chip is tucked into the title tooltip in calm mode; shown explicitly in legacy mode. */}
            {!calmHeader && !local && workspaceLabel && (
              <span
                className={cn(
                  "tx-quiet ml-1 flex max-w-[35%] items-center overflow-hidden rounded-md px-1.5 text-support text-muted-foreground",
                  cloud ? cn(HEADER_CHIP_YIELDS, HEADER_TIGHT) : "h-6 min-w-0 gap-1",
                )}
                title={workspaceTitle}
                data-testid="session-branch"
              >
                <GitBranch className={cloud ? HEADER_CHIP_ICON : "size-3 shrink-0"} />
                {local && session.worktreeName && !session.worktreeRemoved ? (
                  <WorkspaceNameEditor
                    value={session.worktreeName}
                    onCommit={async (requested) => {
                      const renamed = await renameWorkspace(session.projectPath, session.cwd, requested);
                      return renamed.name;
                    }}
                    onError={setRenameError}
                    className="max-w-52 text-muted-foreground hover:text-foreground"
                  />
                ) : (
                  <span className={cn("truncate", cloud && HEADER_CHIP_LABEL)}>{workspaceLabel}</span>
                )}
                {session.worktreeRemoved && <span className="text-faint">· workspace removed</span>}
              </span>
            )}
            {!calmHeader && machine && <MachineDiffSize branch={machineBranch} className={cn("ml-1.5 flex shrink-0 items-center", HEADER_TIGHT)} />}
            {!calmHeader && machine && machineBranch.prCount !== null && (
              <span className={cn("ml-1.5 shrink-0 text-support text-muted-foreground", HEADER_TIGHT)}>
                {machineBranch.prCount} {machineBranch.prCount === 1 ? "PR" : "PRs"}
              </span>
            )}
            {/* The base commit is a detail (the branch's tooltip and the ··· menu have it); only a doubt about it stays on the calm bar. */}
            {session.worktreeBase && (session.worktreeBase.warning || (!local && !calmHeader)) && (
              session.worktreeBase.warning ? (
                <span
                  role="status"
                  className={cn(
                    "ml-1 flex max-w-48 items-center overflow-hidden gap-1 px-1 text-body text-pill-waiting-fg",
                    HEADER_CHIP_YIELDS,
                    "shrink-[2000]",
                    HEADER_TIGHT,
                  )}
                  title={session.worktreeBase.warning}
                  data-testid="session-base-warning"
                >
                  <CircleAlert aria-hidden className={HEADER_CHIP_ICON} />
                  <span className={cn("truncate", HEADER_CHIP_LABEL)} title={session.worktreeBase.warning}>
                    Base may be out of date
                  </span>
                </span>
              ) : (
                <span
                  className={cn("ml-1 truncate text-support text-muted-foreground", HEADER_TIGHT)}
                  title={`Base commit: ${session.worktreeBase.commit}`}
                >
                  {`Base ${session.worktreeBase.commit.slice(0, 7)}${session.worktreeBase.fetched ? " · fetched at creation" : ""}`}
                </span>
              )
            )}
            {cloud && !machine && <CloudLocation cloud={cloud} yields={switchInHeader} calm={calmHeader} onShowPorts={showPorts} startLabel={start?.label} />}
            {renameError && (
              <span role="alert" className="ml-1 max-w-64 truncate text-support text-destructive" title={renameError}>
                {renameError}
              </span>
            )}
          </div>
          )}

          {/* At the right edge whatever the width. */}
          {/* The calm header has fixed places: ··· for everything about the session, the next step when there is one, Open in, then the terminal and the panel. What was an icon here and a row in ··· is only the row. */}
          <div
            data-testid="session-header-actions"
            className={cn(
              "ml-auto flex shrink-0 items-center",
              calmHeader
                ? "gap-0.5"
                : cn(
                    "items-stretch self-stretch [&_button]:h-full [&_button]:rounded-none [&_button:has(>svg:only-child)>svg]:size-5 [&_button:has(>svg:only-child)]:w-10",
                    HEADER_TIGHT_BUTTONS,
                    !compact && "max-w-[70%]",
                  ),
            )}
          >
            {chrome?.bot?.actions}
            {/* ⋮ opens the group, a divider after it (design: header icon order). */}
            {calmLocalHeader && !session.worktreeRemoved && (
              <SessionMenu
                trigger="header"
                session={session}
                branch={here ? here.branch : (session.branch ?? null)}
                activeTabId={activeTab?.id ?? null}
                terminalView={menuTerminalView}
                onContinue={continueTab}
                splitItems={splitFrom && <SplitPaneMenuItems {...splitFrom} />}
                overflowItems={
                  <>
                    {!quick && !compact && (session.projectPath || session.cwd) && (
                      <DropdownMenuItem data-testid="session-menu-shared-memory" onSelect={() => setSharedMemoryOpen(true)}>
                        <BookOpen /> Project shared memory
                      </DropdownMenuItem>
                    )}
                    {hasTerminalDrawer && (
                      <DropdownMenuItem data-testid="session-menu-terminal" onSelect={() => setPrefs({ terminalDrawerOpen: !prefs.terminalDrawerOpen })}>
                        <Terminal /> {prefs.terminalDrawerOpen ? "Hide terminal" : "Show terminal"}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                      data-testid="session-menu-zen-mode"
                      onSelect={() => setPrefs({ zenMode: !prefs.zenMode })}
                    >
                      <ArrowsExpand /> {prefs.zenMode ? "Exit zen mode" : "Zen mode"}
                    </DropdownMenuItem>
                  </>
                }
              />
            )}
            {calmHeader && cloud && !start && !cloud.locked && !session.worktreeRemoved && (
              <SessionMenu
                trigger="header"
                session={session}
                branch={machine ? (machineBranch.currentBranch ?? session.branch ?? null) : (session.branch ?? null)}
                cloud
                cloudModel={cloud}
                activeTabId={activeTab?.id ?? null}
                terminalView={menuTerminalView}
                onContinue={continueTab}
                splitItems={splitFrom && <SplitPaneMenuItems {...splitFrom} />}
                overflowItems={
                  <>
                    <DropdownMenuItem
                      data-testid="session-menu-zen-mode"
                      onSelect={() => setPrefs({ zenMode: !prefs.zenMode })}
                    >
                      <ArrowsExpand /> {prefs.zenMode ? "Exit zen mode" : "Zen mode"}
                    </DropdownMenuItem>
                  </>
                }
              />
            )}
            {/* PRO-355: ports forwarded to this Mac (subtle icon chip that also drives live auto-forward detection and toasts). */}
            {cloud && cloud.ports.offered && !cloud.locked && !compact && (
              <PortForwardChip
                key={`ports:${cloud.workspaceKey}`}
                workspaceKey={cloud.workspaceKey}
                cloudTarget={cloud.machine ? null : { workspaceId: cloud.workspaceId, organizationId: cloud.orgId }}
                client={cloud.client}
                state={cloud.ports.state}
                connectionId={cloud.ports.connectionId}
                mayOpen
                follow={cloud.connected || !!machine}
              />
            )}
            {/* A lead's run in a word (18.01, 18.03): it needs you, or how many workers run. Opens the Run view. */}
            {runOffered && !runShown && <RunPill run={run} onOpen={() => showRunView(session.id, true)} />}
            {/* The keys that open the Run view (Go → Run View), while this session leads a run (18.01). */}
            {runOffered && run && !runShown && <RunViewHint className={chrome?.bot ? "@max-[640px]/session-header:hidden" : "@max-[560px]/session-header:hidden"} />}
            {/* Subtle compact OS sandbox pill: rendered ONLY when a non-unrestricted profile is active with enforcement != off. */}
            {sandboxPill && (
              <WithTooltip label={sandboxPill.tooltip}>
                <button
                  type="button"
                  data-testid="session-sandbox-pill"
                  data-sandbox-state={sandboxPill.state}
                  aria-label={sandboxPill.ariaLabel}
                  onClick={() => openSettingRow("securitySandbox.profile")}
                  className={cn(
                    "mr-1 inline-flex h-6 max-w-52 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-support outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40",
                    sandboxPill.dotTone === "error"
                      ? "border-pill-error-border bg-pill-error-bg text-pill-error-fg hover:bg-pill-error-bg/80"
                      : "border-hairline-strong bg-card text-secondary-foreground hover:bg-selected hover:text-foreground",
                    HEADER_TIGHT,
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      sandboxPill.dotTone === "error"
                        ? "bg-destructive"
                        : sandboxPill.dotTone === "warn"
                          ? "bg-warning"
                          : sandboxPill.dotTone === "ok"
                            ? "bg-add"
                            : "bg-muted-foreground",
                    )}
                  />
                  <span className={cn("shrink-0", sandboxPill.dotTone === "error" ? "opacity-80" : "text-faint")}>
                    Sandbox:
                  </span>
                  <span
                    className={cn(
                      "truncate font-medium",
                      sandboxPill.dotTone === "error" ? "text-pill-error-fg" : "text-foreground",
                    )}
                  >
                    {sandboxPill.label}
                  </span>
                  {sandboxPill.statusBadge && (
                    <span
                      data-testid="session-sandbox-pill-status"
                      className={cn(
                        "shrink-0 font-medium",
                        sandboxPill.dotTone === "error" ? "text-pill-error-fg" : "text-warning",
                      )}
                    >
                      · {sandboxPill.statusBadge}
                    </span>
                  )}
                </button>
              </WithTooltip>
            )}
            {/* PRO-247: open workspace in default or recently used external editor/IDE/terminal (tucked behind showLegacyHeaderActions). */}
            {/* The calm header keeps Open In as one quiet icon, so ⇧⌘O still has its menu to open. */}
            {local && !cloud && !compact && !session.worktreeRemoved && (
              <OpenInSplitButton key={`open-in:${session.id}`} path={session.cwd} title={session.title} variant={calmHeader ? "icon" : "header"} enableMenuShortcut={session.bot ? !run : !runOffered} className={calmHeader ? cn(HEADER_ICON_BUTTON, HEADER_OPEN_IN_YIELDS) : "@max-[600px]/session-header:hidden"} />
            )}
            {/* Context handoff: carry the open tab's context into a new session, agent, or workspace. */}
            {!calmHeader && continueTab && !start && (
              <WithTooltip label={continueLabel}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={continueLabel}
                  data-testid="header-context-handoff"
                  className={cn(calmHeader && HEADER_ICON_BUTTON, !compact && HEADER_HANDOFF_YIELDS)}
                  onClick={continueTab}
                >
                  <SessionContinue />
                </Button>
              </WithTooltip>
            )}
            {/* The project's saved actions and preview URLs (PRO-363); a cloud session's are its runtime's, so it has none here. */}
            {local && !cloud && !compact && offersRunMenu(session, project) && <RunMenu key={`run-menu:${session.id}`} session={session} project={project} />}
            {/* A machine session's are the machine's, run there (PRO-403), tucked behind legacy header mode. */}
            {!calmHeader && machine && cloud && !compact && <MachineRunMenu key={`run-menu:${session.id}`} cloud={cloud} />}
            {/* The next step of this branch, named: Commit and push, Create PR, Fix 2 failing checks, Merge. The calm header draws it only while there is one to take. */}
            {local && !quick && isGit && !session.worktreeRemoved && <BranchGitButton key={`branch-git:${session.id}`} session={session} tabId={activeTab?.id} nextStep={calmLocalHeader} />}
            {!calmHeader && local && !quick && !compact && (session.projectPath || session.cwd) && (
              <WithTooltip label="Project shared memory">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Project shared memory"
                  data-testid="session-shared-memory-button"
                  onClick={() => setSharedMemoryOpen(true)}
                  className={calmHeader ? cn(HEADER_ICON_BUTTON, HEADER_MEMORY_YIELDS) : undefined}
                >
                  <BookOpen />
                </Button>
              </WithTooltip>
            )}
            {(machine || cloudBranch) && !compact && <MachineBranchButton key={`machine-branch:${session.id}`} branch={machineBranch} workspace={machine ? cloud?.removableWorkspace : undefined} keysOnly={calmHeader || !machine} />}
            {/* Local Share button stays in SessionMenu in the calm header until a share is active or guests wait. */}
            {local && !compact && (!calmHeader || localShare.active || localShare.people.length > 0) && <LocalShareButton sessionId={session.id} />}
            {/* A cloud workspace session's Run, Git and Share (#1289), tucked behind showLegacyHeaderActions (accessible via location chip & Session Overview). */}
            {!calmHeader && cloud && !start && !machine && !compact && <CloudHeaderActions cloud={cloud} runMenuReason={backend.unavailable?.runMenu ?? null} />}
            {/* Terminal view switch (gated behind Experimental handoff; only shown when opted in or returning to chat). */}
            {activeTab && switchInHeader && (
              <WithTooltip label={activeInTerminal ? viewSwitch.toChat : viewSwitch.toTerminal} shortcut="session.toggleTerminalView">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={activeInTerminal ? viewSwitch.toChat : viewSwitch.toTerminal}
                  aria-pressed={activeInTerminal}
                  disabled={switching}
                  onClick={() => void toggleTabView(session, activeTab, viewPlace)}
                  className={cn(calmHeader && HEADER_ICON_BUTTON, activeInTerminal && "bg-veil-strong text-foreground")}
                >
                  {activeInTerminal ? <MessageSquare /> : <SquareTerminal />}
                </Button>
              </WithTooltip>
            )}
            {activeTab && terminalOffer && !terminalOffer.available && !(machine && !compact) && (
              // Not offered here (an older runtime, or an agent with no terminal): the switch stays in its place, off, and says why.
              <WithTooltip label={terminalOffer.reason ?? undefined}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Terminal view is not available"
                  aria-disabled
                  data-testid="terminal-view-unavailable"
                  className={cn(calmHeader && HEADER_ICON_BUTTON, "cursor-not-allowed opacity-40 hover:bg-transparent", cloud && HEADER_TIGHT)}
                  onClick={(event) => event.preventDefault()}
                >
                  <SquareTerminal />
                </Button>
              </WithTooltip>
            )}
            {!calmHeader && splitFrom && (
              <SplitPaneMenuButton
                {...splitFrom}
                className={cn("size-7 px-0", cloud && HEADER_SPLIT_YIELDS)}
              />
            )}
            {/* The bottom terminal, opened and closed from the header (and by its shortcut). */}
            {hasTerminalDrawer && (
              <PanelToggleButton
                side="bottom"
                open={prefs.terminalDrawerOpen}
                label="terminal drawer"
                shortcut="session.toggleTerminalDrawer"
                data-testid="header-terminal-drawer-toggle"
                className={calmLocalHeader ? HEADER_NARROWEST_YIELDS : undefined}
                onToggle={() => setPrefs({ terminalDrawerOpen: !prefs.terminalDrawerOpen })}
              />
            )}
            {!compact && (!calmHeader || prefs.zenMode) && (
              <WithTooltip label="Zen mode" shortcut="app.zenMode">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Zen mode"
                  aria-pressed={prefs.zenMode}
                  className={cn(calmHeader && HEADER_ICON_BUTTON)}
                  onClick={() => setPrefs({ zenMode: !prefs.zenMode })}
                >
                  <ArrowsExpand />
                </Button>
              </WithTooltip>
            )}
            {chrome?.trailing}
            {/* Immediately left of the rightmost panel toggle so the Overview popover hugs the right edge rather than covering chat text. */}
            {!compact && !calmHeader && (
              <SessionOverviewMenu
                session={session}
                activeTabId={panelTab?.id ?? activeTab?.id ?? session.activeTab ?? session.tabs[0]?.id ?? null}
                logSessionId={cloud ? cloud.backend.logSessionId : session.id}
                gitSource={cloud ? cloud.gitSource : undefined}
                isGit={cloud ? !!cloud.gitSource : isGit}
                local={local}
                cloud={!!cloud}
                calmHeader={calmHeader}
                hasBrowser={local && !cloud}
                hasArtifacts={local && !cloud}
                hasComputer={(local && !cloud) || !!desktopScope}
                hasPorts={!!cloud?.ports.offered}
                cloudClient={cloud?.client ?? null}
                cloudTerminals={cloudTerminals}
                onOpenTerminal={hasTerminalDrawer ? () => setPrefs({ terminalDrawerOpen: true }) : undefined}
                // In a tight cloud header it gives way to the title: the open side panel has the same overview.
                className={cn(calmHeader && HEADER_ICON_BUTTON, cloud && HEADER_TIGHT, calmLocalHeader && prefs.panelOpen && HEADER_NARROWEST_YIELDS)}
              />
            )}
            {!prefs.panelOpen && chrome?.bot?.badge}
            {/* Last, and only while the panel is closed: an open panel's own header ends with Hide panel. */}
            {!compact && <HeaderPanelToggle panelOpen={prefs.panelOpen} legacy={!calmHeader} onToggle={() => setPrefs({ panelOpen: !prefs.panelOpen })} />}
          </div>
          {!(!compact && !zenMode && prefs.panelOpen) && <WindowControls />}
        </header>
        )}
        {chrome?.bot?.notices}
        <StarReminderSlot />
        {local && !cloud && <OutsideCodeNotice session={session} />}
        {local && !cloud && !quick && !session.outsideCodeHeld && <FolderCodeNotice sessionId={session.id} moved={`${session.cwd} ${session.branch ?? ""} ${session.tabs.map((tab) => tab.status).join()}`} />}
        {/* Only a session that leads a run, or has its Run view open, has the two views: one with no run looks like any other (#1404). */}
        {runOffered && (!!run || runShown) && <RunStrip runShown={runShown} waiting={run?.state === "awaitingApproval"} paused={run?.state === "needsYou"} onChange={(shown) => showRunView(session.id, shown)} />}
        {runShown && (
          <Suspense fallback={<div className="tx-late flex min-h-0 flex-1 items-center justify-center text-support text-faint">Loading run view…</div>}>
            <RunView session={session} pieceColumn={pieceColumn} onShowChat={() => showRunView(session.id, false)} />
          </Suspense>
        )}
        {machine && cloud && !compact && (
          <MachineSessionStrips
            session={session}
            selected={selected}
            cloud={cloud}
            showLocationBanner={showLegacyHeaderActions}
          />
        )}
        {cloud && !cloud.locked && !machine && <CloudResourceNotice workspaceKey={cloud.workspaceKey} turn={session.tabs.some((t) => t.status === "in_progress")} manage={cloud.manage} />}

        {((local && !cloud) || (machine && cloud)) && <RunRestartOffer session={session} />}
        {continuationSource && (
          <Suspense fallback={null}>
            {machine && cloud
              ? <MachineContinueDialog cloud={cloud} source={continuationSource} onClose={() => setContinuationSource(null)} />
              : cloud && cloud.backend.handoff
                ? (
                  <RemoteHandoffDialog
                    handoff={cloud.backend.handoff}
                    source={continuationSource}
                    agent={continuationSource.harness}
                    agents={cloud.agents.map((candidate) => candidate.id)}
                    modelClient={cloud.client}
                    purpose={{ kind: "continue" }}
                    where={cloud.workspaceName || "the workspace"}
                    onClose={() => setContinuationSource(null)}
                  />
                )
                : <ContinuationDialog session={session} source={continuationSource} onClose={() => setContinuationSource(null)} />}
          </Suspense>
        )}
        {sharedMemoryOpen && (session.projectPath || session.cwd) && (
          <Suspense fallback={null}>
            <ProjectSharedMemoryDialog
              open={sharedMemoryOpen}
              onOpenChange={setSharedMemoryOpen}
              projectPath={session.projectPath || session.cwd}
              projectName={project?.name}
            />
          </Suspense>
        )}
        {/* Fix errors at work, or what it sent. A failure is a toast with Try again (PRO-394, design 05.17). */}
        {(checkFix.busy || checkFix.notice) && <div className="flex items-center gap-2 border-b border-hairline px-3 py-2 text-body" role="status">
          <span className="min-w-0 flex-1 text-muted-foreground">{checkFix.busy ? "Collecting failed check logs…" : checkFix.notice}</span>
          {!checkFix.busy && <Button size="sm" variant="ghost" className="h-6" onClick={checkFix.clear}>Dismiss</Button>}
        </div>}
        {/* Center column is strictly dedicated to the active session's Chat (unified across Local PC & Cloud VM). */}
        <section className={cn("flex min-h-0 flex-1 flex-col", runShown && "hidden")}>
          {canTransfer && cloud && activeTab && transferSessionId && transferRevision && (
            <div className="flex justify-end border-b border-hairline px-2">
              <CloudWorkspaceTransfer key={`${transferRevision}:${transferSessionId}:${activeTab.id}`}
                cloud={cloud} sessionId={transferSessionId} tabId={activeTab.id} accountRevision={transferRevision} />
            </div>
          )}
          <div className="@container/editor-host relative flex min-h-0 flex-1">
            {/* The tab keys, once per window. There is nothing to see: the center has no row of tabs. */}
            {!start && !cloud?.locked && (
              <TabActions key={session.id} session={session} selected={inUse} cloud={cloud} onShowPorts={showPorts} newTabs={!chrome?.noNewTab} keysOnly everything={compact} row={cloud ? undefined : paneLayout.row} />
            )}
            <div
              // Its own stacking context, so the composer does not draw over the editor pane that covers the chat.
              className={cn("relative flex h-full min-h-0 min-w-0 flex-1 flex-col", compact && "isolate")}
              onPointerDownCapture={() => setLastFocused("chat")}
              onFocusCapture={() => setLastFocused("chat")}
            >
              {start ? <CloudStartSession start={start} /> : tabsInPanes ? (
                <WorkspacePanes
                  session={session}
                  selected={selected}
                  strip={false}
                  layout={paneLayout}
                  selectionRequested={selectionShown}
                  continuationOpen={!!continuationSource}
                  emptyState={chrome?.emptyState}
                  remote={remotePanes && cloud ? {
                    cloud,
                    empty: <CloudSessionEmpty cloud={cloud} start={workspaceStart} />,
                  } : undefined}
                />
              ) : <>
              {backToChat && (
                <div className="flex h-9 shrink-0 items-center px-2">
                  <Button variant="ghost" size="xs" onClick={() => void setActiveTab(session.id, backToChat)}>
                    <ArrowLeft /> Back to chat
                  </Button>
                </div>
              )}
              {session.tabs.map((t) => {
                const isActive = selected?.kind === "agent" && t.id === selected.id;
                return (
                <div
                  key={t.id}
                  id={tabPanelId({ kind: "agent", id: t.id })}
                  role="tabpanel"
                  aria-labelledby={labelledBy({ kind: "agent", id: t.id })}
                  aria-hidden={!isActive}
                  className={cn("flex min-h-0 flex-1 flex-col", !isActive && "hidden")}
                >
                  <LazyTabBody active={isActive}>
                    {!cloud && <EnvironmentNotice id={t.pane ?? `tab:${t.id}`} active={isActive && !activeInTerminal} />}
                    <TabView
                      session={session}
                      tab={t}
                      continuationOpen={!!continuationSource}
                      active={isActive}
                      backend={cloud ? backend : undefined}
                      gitSource={cloud?.gitSource}
                      fileSourceKey={cloud?.fileSource?.key}
                      fileRoot={cloud?.root}
                      workspace={cloud ? cloud.removableWorkspace : localWorkspace}
                      emptyState={chrome?.emptyState}
                    />
                  </LazyTabBody>
                </div>
                );
              })}
              {shellPanes.map((pane) => (
                <div
                  key={pane.id}
                  id={tabPanelId({ kind: "terminal", id: pane.id })}
                  role="tabpanel"
                  aria-labelledby={labelledBy({ kind: "terminal", id: pane.id })}
                  aria-hidden={selected?.kind !== "terminal" || pane.id !== selected.id}
                  className={cn("absolute inset-0", backToChat && "top-9", (selected?.kind !== "terminal" || pane.id !== selected.id) && "invisible")}
                >
                  <TerminalView id={pane.id} visible={pane.id === activeShell?.id} moveToDock={!compact} shell />
                  {pane.exited && (
                    <div className="absolute bottom-2 left-3 rounded-md bg-popover px-2 py-1 text-support text-muted-foreground hairline">
                      Process exited{pane.exitCode != null ? ` (${pane.exitCode})` : ""}.
                    </div>
                  )}
                </div>
              ))}
              {cloud && !machine && cloud.client && cloudTerminals.map((terminal) => {
                const isActive = selected?.kind === "terminal" && terminal.id === selected.id;
                return (
                <div
                  key={terminal.id}
                  id={tabPanelId({ kind: "terminal", id: terminal.id })}
                  role="tabpanel"
                  aria-labelledby={`session-terminal-tab-${encodeURIComponent(terminal.id)}`}
                  aria-hidden={!isActive}
                  className={cn("absolute inset-0 flex flex-col", !isActive && "invisible")}
                >
                  <CloudTerminalPane
                    workspace={cloud.workspaceKey}
                    terminal={terminal}
                    client={cloud.client!}
                    connected={cloud.connected}
                    manage={cloud.manage}
                    mayControl={cloud.mayControlTerminals}
                    you={cloud.collab.live ? cloud.collab.you : null}
                    base={cloud.terminalBase}
                    visible={isActive}
                    focused={isActive}
                  />
                </div>
                );
              })}
              {browserPages.map((page) => {
                const isActive = selected?.kind === "browser" && page.id === selected.id;
                return (
                <div
                  key={page.id}
                  id={tabPanelId({ kind: "browser", id: page.id })}
                  role="tabpanel"
                  aria-labelledby={labelledBy({ kind: "browser", id: page.id })}
                  aria-hidden={!isActive}
                  className={cn("absolute inset-0", backToChat && "top-9", !isActive && "invisible")}
                >
                  {isActive && <Suspense fallback={null}><BrowserView session={session} page={page} active /></Suspense>}
                </div>
                );
              })}
              {/* A local session with no tabs of its own on screen has a page of its own; a cloud one says what state its workspace is in.
                  A browser page belongs to the folder, so one another session there opened is listed in this row too, but it is
                  shown only when picked: until then this session's page is, with its closed tabs (#721). */}
              {!session.tabs.length && !shellPanes.length && !selected && !cloud && <EmptySession session={session} />}
              {!session.tabs.length && !cloudTerminals.length && cloud && (
                <CloudSessionEmpty cloud={cloud} start={workspaceStart} />
              )}
              </>}
            </div>
            {!start && hasEditors && <Suspense fallback={null}><EditorSplit sessionId={session.id} active everything selectedTab={selected} /></Suspense>}
          </div>
          {/* The session's terminals, in a drawer under the chat and its composer (Ctrl+`). */}
          {hasTerminalDrawer && <TerminalDrawer sessionId={session.id} cwd={session.cwd} />}
        </section>
      </div>
      {/* The Run view's open piece, full height beside the title bar (18.01–18.04); empty, it takes no room. */}
      {runShown && <div ref={setPieceColumn} data-testid="run-piece-column" className="flex h-full min-h-0 shrink-0 empty:hidden" />}

      <PanelPresence side="right" open={!compact && !zenMode && prefs.panelOpen}>
      {!compact && !zenMode && prefs.panelOpen && cloud && (start ? (
        <CloudPanelPlaceholder testId="cloud-start-panel">
          <div className="flex flex-1 flex-col items-center justify-center gap-1 px-6 text-center">
            <p className="text-body">Nothing to show yet</p>
            <p className="text-support text-muted-foreground">Changes, checks and files appear once the VM is connected.</p>
          </div>
        </CloudPanelPlaceholder>
      ) : <CloudPanelHost session={session} cloud={cloud} tab={activeTab} checkFix={canFixMachineChecks ? checkFix : undefined} cloudDesktop={renderSideBySideDesktop} />)}
      {!compact && !zenMode && prefs.panelOpen && !cloud &&
        (panelTab ? (
          <PanelHost session={session} tab={panelTab} checkFix={checkFix} botPage={chrome?.bot?.page} />
        ) : (
          <Suspense fallback={null}>
            <RightPanel
              cwd={session.cwd}
              isGit={isGit}
              gitNote={quick && !isGit ? noRepositoryNote(session) : undefined}
              branch={session.branch ?? null}
              from={session.worktreeBase?.from}
              workingTree
              sessionId={session.id}
              mentionTabId={fallbackChatTabId}
              onSendCommentsToChat={sendToFallbackChat}
              onSendImageAnnotationsToChat={sendToFallbackChat}
              statusKey={statusKey}
              rootName={quick ? quickChatPlace(session) : (project?.name ?? "project")}
              settleSessionId={workspace ? session.id : undefined}
              workspace={workspace}
              botPage={chrome?.bot?.page}
              terminals
              computer
              browser
            />
          </Suspense>
        ))}
      </PanelPresence>
      {cloud ? (
        cloud.fileSource && <SessionFileDialogs sessionId={session.id} root={session.cwd} source={cloud.fileSource} />
      ) : (
        <SessionFileDialogs sessionId={session.id} root={session.cwd} branch={session.branch} />
      )}
    </div>
    </FileToChatContext>
    </TerminalChatProvider>
  );
});

/**
 * Compact header chat switcher for cloud sessions with multiple chats (A10).
 * Uses cloud-safe tab selection, add, and close handlers without touching local session APIs.
 */
function CloudChatTabMenu({
  session,
  selected,
  cloud,
  harnesses,
  noNewTab = false,
}: {
  session: SessionEntry;
  selected: SelectedSessionTab | null;
  cloud: CloudSessionModel;
  harnesses: readonly { id: string; name: string }[];
  noNewTab?: boolean;
}) {
  if (session.tabs.length <= 1) return null;
  const activeIndex = Math.max(
    0,
    session.tabs.findIndex(
      (tab) =>
        (selected?.kind === "agent" && selected.id === tab.id) ||
        (selected?.kind !== "agent" && tab.id === session.activeTab),
    ),
  );
  const activeTab = session.tabs[activeIndex] ?? session.tabs[0]!;
  const labelOf = (tab: SessionEntry["tabs"][number]) =>
    tab.title?.trim() || harnesses.find((h) => h.id === tab.harness)?.name || tab.harness;
  const otherTabs = session.tabs.filter((tab) => tab.id !== activeTab.id);
  const waitingOtherTabs = otherTabs.filter((tab) => tabNeedsPerson(tab));
  const otherNeedsYou = waitingOtherTabs.length > 0;
  const otherWorking = !otherNeedsYou && otherTabs.some((tab) => tab.status === "in_progress" || goesOnByItself(tab));
  const otherNeedsLabel = otherNeedsYou
    ? `Needs you in ${waitingOtherTabs.map(labelOf).join(", ")}`
    : undefined;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="chat-tab-menu-trigger"
          title={otherNeedsLabel}
          className="tx-control ml-1 inline-flex h-6 max-w-60 shrink-0 items-center gap-1.5 rounded-md px-2 text-support text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {(otherNeedsYou || otherWorking) && (
            <span
              aria-hidden
              className={cn("size-1.5 shrink-0 rounded-full", otherNeedsYou ? "bg-warning" : "bg-accent")}
            />
          )}
          <span className="min-w-0 truncate">{labelOf(activeTab)}</span>
          {otherNeedsYou && <span className="shrink-0 text-warning">Needs you</span>}
          <span className="shrink-0 font-mono text-code tabular-nums text-faint">
            {activeIndex + 1}/{session.tabs.length}
          </span>
          <ChevronDown aria-hidden className="size-3 shrink-0 text-faint" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60">
        {session.tabs.map((tab) => {
          const isActive = tab.id === activeTab.id;
          return (
            <DropdownMenuItem
              key={tab.id}
              onSelect={() => selectSessionTab(session.id, { kind: "agent", id: tab.id })}
            >
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{labelOf(tab)}</span>
                {tabNeedsPerson(tab) && <span className="shrink-0 text-body text-warning">Needs you</span>}
                {tabTurnFailed(tab) && <span className="shrink-0 text-body text-destructive">Failed</span>}
                {(tab.status === "in_progress" || goesOnByItself(tab)) && <span className="shrink-0 text-support text-muted-foreground">Working</span>}
                {isActive && <Check aria-hidden className="size-3.5 shrink-0 text-foreground" />}
              </span>
            </DropdownMenuItem>
          );
        })}
        {!noNewTab && cloud.canAddTabs && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => {
                void cloud.addAgentTab({ agent: activeTab.harness || "claude" }).then((tabId: string | void) => {
                  if (tabId) selectSessionTab(session.id, { kind: "agent", id: tabId });
                });
              }}
            >
              <Plus /> New chat
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
