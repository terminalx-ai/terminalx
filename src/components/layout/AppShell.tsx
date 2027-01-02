import { openSupportReport } from "@/lib/supportReportDialog";
import { openSendFeedback } from "@/lib/localDiagnostics";
import { CloudPurgeNotices } from "./CloudPurgeNotices";
import { WorkspaceReassignedNotices } from "./WorkspaceReassignedNotices";
import { MentionNotices } from "./MentionNotices";
import { SettingsLeaveBoundaryContext, useSettingsLeaveBoundary } from "@/components/settings/settingsLeaveGuard";
import { bootDataPrivacy } from "@/lib/dataPrivacy";
import { bootSelfUi } from "@/lib/selfUi";
import { SelfUiAccess } from "@/components/computer/SelfUiAccess";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { WorktreeCopyNotices } from "@/components/ui/WorktreeCopyNotices";
import { onOpenOrganizationSettings, onOpenSettingRow, onStatsSettingsRequest, type OrganizationSettingsRow } from "@/lib/settingsLinks";
import { onOpenCloudSetup, type CloudSetupTarget } from "@/lib/cloudSetupFlow";
import { getAccount, useAccount } from "@/lib/account";
import { phase2Ready } from "@/lib/phase2Readiness";
import { useUnknownSettingLink } from "@/lib/settingsDeepLink";
import { bootDesktopLinks } from "@/lib/desktopLinks";
import { SlotsLinkHost } from "@/components/people/EquipSlotsDialog";
import { useSharedSetupsSync } from "@/lib/sharedSetups";
import { bootLastView } from "@/lib/lastView";
import type { SettingId } from "@/components/settings/settingsRegistry";
import { onProjectSettingsRequest } from "@/lib/projectAdded";
import { onOrchestratorSettingsRequest, showRunView, useRun } from "@/lib/orchestration";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { ProjectAddedNotice } from "@/components/ui/ProjectAddedNotice";
import { AlertCircle, PanelLeft } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import type { SettingsTab } from "@/components/settings/SettingsPage";
import { Sidebar } from "@/components/layout/Sidebar";
import { WelcomeTabActions } from "@/components/start/WelcomeTabActions";
import { WelcomeScreen } from "@/components/start/WelcomeScreen";
import { StartScreen } from "@/components/start/StartScreen";
import { introDue, showIntro, useIntroOpen } from "@/lib/intro";
import { closeQuickSetup, openQuickSetup, useQuickSetupOpen } from "@/lib/quickSetup";

const DeskKeeper = lazy(() => import("@/lib/desk").then((m) => ({ default: m.DeskKeeper })));
const NewSessionView = lazy(() => import("@/components/session/NewSessionView").then((m) => ({ default: m.NewSessionView })));
const IntroScreen = lazy(() => import("@/components/start/IntroScreen").then((m) => ({ default: m.IntroScreen })));
const SetupGuideDialog = lazy(() => import("@/components/start/SetupGuide").then((m) => ({ default: m.SetupGuideDialog })));
const PlansView = lazy(() => import("@/components/account/PlansView").then((m) => ({ default: m.PlansView })));
import { cn } from "@/lib/cn";
import { isCloudKey, isLocalKey, isMachineKey, machineKeyKind } from "@/types/target";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { registerShortcut, useShortcut } from "@/lib/hotkeys";
import { ORGANIZATION_SHORTCUTS } from "@/lib/shortcuts";
import { organizationSwitchTargets, switchOrganization } from "@/lib/organizationVisibility";
import { useOrganizationSwitchingEnabled } from "@/lib/organizationVisibilityGate";
import { toggleMode } from "@/lib/theme";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { AgentUpdateDialogHost, AgentUpdatesCard } from "./AgentUpdates";
import { startAgentUpdateChecks } from "@/lib/agentUpdates";
import { UnsavedSessionsNotice } from "./UnsavedSessionsNotice";
import { UpdateNotice } from "./UpdateNotice";
import { checkForUpdate, startUpdateChecks } from "@/lib/updates";
import { getSessionStore, bootSessions, closeNewSession, openNewSession, openHome, openAgents, openPortfolio, openAutomations, openIssues, openSkills, startIdleArchive, useSessionStore } from "@/lib/sessions";
import { subscribeAgentEvents } from "@/lib/agentEvents";
import type { FileInput, ImageInput } from "@/lib/api";
import { sendHeldFirstMessage } from "@/lib/sessionBackend";
import { loadModels, onAgentSettingsRequest } from "@/lib/models";
import { startNotifications } from "@/lib/notify";
import { bootCloudWorkClaims } from "@/lib/cloudWorkClaims";
import { subscribeTabPty } from "@/lib/tabViews";
import { subscribeTerminals } from "@/lib/terminal";
import { initSimulatorEvents, useSimulator } from "@/lib/simulator";
import { useDialogs } from "@/lib/dialogs";
import { useLocalSections } from "@/lib/localSections";
import { useImageViewer } from "@/lib/imageViewer";
import { useLinkSessionRequest } from "@/lib/linkSessionStart";
import { useProjectStartDialog } from "@/lib/projectStart";
import { useSchedulesTarget } from "@/components/cloud/cloudSchedulesStore";
import { useShareTarget } from "@/components/cloud/cloudShareStore";
import { useAntigravitySignInTarget } from "@/components/cloud/cloudAntigravityStore";
import { useNewCloudWorkspaceDialog } from "@/components/cloud/newCloudWorkspaceStore";
import { MergedCleanupNotices } from "@/components/ui/MergedCleanupNotices";
import { CloseUndoNotices } from "@/components/ui/CloseUndoNotices";
import { Toasts } from "@/components/ui/Toasts";
import { NoticeColumn } from "@/components/ui/NoticeColumn";
import { CornerNotice } from "@/components/ui/CornerNotice";
const InviteWelcome = lazy(() => import("@/components/invites/InviteWelcome").then((module) => ({ default: module.InviteWelcome })));
import { InviteNotices } from "@/components/invites/InviteNotices";
import { openInvite, registerInviteLeaveGuard, useInvites, watchInvites } from "@/lib/myInvites";
import { ArchiveNotices } from "@/components/ui/ArchiveNotices";
import { archiveWithUndo } from "@/lib/archiveNotices";
import { reportError, showError } from "@/lib/errorToasts";
import { showSessionListNotice } from "@/lib/sessionListNotice";
import { NotificationsOffCard } from "@/components/ui/NotificationsOffCard";
import { StarReminder, StarReminderSlot } from "@/components/ui/StarReminder";
import { CloudEditorOpenHost } from "@/components/cloud/CloudEditorOpen";
import { startMachineConnections } from "@/lib/machineConnections";
import { setMachineSessionArchived } from "@/lib/machineSessionActions";
import { archiveCloudSessionByKey } from "@/lib/cloudSessions";
import { liveCloudOrgIds } from "@/lib/cloudCatalog";
import { startAppUpdateResponder } from "@/lib/machineUpdate";
const BypassDialog = lazy(() => import("@/components/session/BypassDialog").then((module) => ({ default: module.BypassDialog })));
const SessionDialogs = lazy(() => import("@/components/session/SessionDialogs").then((module) => ({ default: module.SessionDialogs })));
import { bootFloating, showFloatingWindow } from "@/lib/floating";
import { bootMergedCleanup } from "@/lib/mergedCleanup";
import { CleanupIndicator } from "@/components/cleanup/CleanupIndicator";
import { bootStatus, useStatusSelector } from "@/lib/status";
import { scheduleIdle } from "@/lib/idle";
import { stableSessionKey } from "@/lib/optimisticSession";
import { lazyView } from "@/lib/lazyView";
import { NewSessionDialog, preloadChatChunks, RightPanel, SessionView } from "@/lib/preloadChunks";
import { useRuntimeSwitch } from "@/lib/localRuntime";
import { bootAutomations } from "@/lib/automations";
import { bootBots, pauseAllBots, shutBots, useBotStore } from "@/lib/bots";
import { bootBotPause, noteBotsForPause, noteSessionsForPause, shutBotPause } from "@/lib/botPause";
import { bootBotItems, noteBotSessions, shutBotItems } from "@/lib/botItems";
import { botViewFor } from "@/lib/botChats";
import { useStayOnBot } from "@/components/bots/useStayOnBot";
import { closeNewBotModal, setGlobalNewBotModalHost, showBotsTeam, useLeaveBotsWhenOff, useNewBotModal } from "@/lib/botsPage";
import { bootIssuePipelines } from "@/lib/issuePipeline";
import { PanelPresence } from "./PanelPresence";
import { bootAccount } from "@/lib/account";
import { bootCloudPresence } from "@/lib/cloudPresence";
import { bootDesktopInbox } from "@/lib/desktopInbox";
import { bootCloudCatalog } from "@/lib/cloudCatalog";
import { bootCloudSelection } from "@/lib/cloudSelection";
import { bootCloudMirrors } from "@/lib/cloudMirror";
import { bootCloudSessions } from "@/lib/cloudSessions";
import { bootCloudPipelines } from "@/lib/cloudPipelines";
import { bootMachineAutomations } from "@/lib/machineAutomations";
import { bootPairing } from "@/lib/pairing";
import { bootKeepAwake } from "@/lib/keepAwake";
import { DeviceStatus } from "@/components/pairing/DeviceStatus";
import { bootTerminalPerf } from "@/lib/terminalPerf";
import { bootCloudControl } from "@/lib/cloudControl";
import { bootMachineControl } from "@/lib/machineControl";
import { bootFleetControl } from "@/lib/fleetControl";
import { isPanelEditor, useEditors } from "@/lib/editors";
import { onTemplateSettingsRequest, openLocalProject } from "@/lib/projectStart";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { repoFile } from "@/lib/repo";
import { workspaceKey, branchSessionsAsTabs } from "@/lib/tabLayouts";
import { conversationBranch } from "@/lib/checkout";
import { stepAttentionSession, stepVisibleSession } from "@/lib/sessionNavigation";
import { WindowControls } from "./WindowControls";
import { HEADER_ICON_BUTTON, HeaderPanelToggle } from "./HeaderChrome";
import { AppMenu } from "./AppMenu";
import { unscaledTitlebarInset, useAppZoom } from "@/lib/appZoom";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { NavigationButtons } from "./NavigationButtons";
import { ZenModeBar } from "./ZenModeHint";
import { bootNavigationHistory, recordSettingsClosed, recordSettingsNavigation, registerSettingsNavigation } from "@/lib/navigationHistory";
import { useNavigationShortcuts } from "@/lib/useNavigationShortcuts";
import { isMac } from "@/lib/platform";
// Loaded with the shell, not lazily: a lazy bar would hold its row while it loads, then drop it when it has nothing to show,
// moving the sidebar footer and every column's bottom edge.
import { StatusBar } from "@/components/layout/StatusBar";

const CloudWorkspaceMain = lazy(() => import("@/components/cloud/CloudWorkspaceMain").then((module) => ({ default: module.CloudWorkspaceMain })));
const CloudVmsView = lazy(() => import("@/components/cloud/CloudVmsView").then((module) => ({ default: module.CloudVmsView })));
const MachineMain = lazy(() => import("@/components/machines/MachineMain").then((module) => ({ default: module.MachineMain })));
const CloudSetupFlow = lazy(() => import("@/components/cloudSetup/CloudSetupFlow").then((module) => ({ default: module.CloudSetupFlow })));
const IssuesView = lazy(() => import("@/components/issues/IssuesView").then((module) => ({ default: module.IssuesView })));
const ProjectOverview = lazy(() => import("@/components/project/ProjectOverview").then((module) => ({ default: module.ProjectOverview })));
const RepoSetupView = lazy(() => import("@/components/project/RepoSetupView").then((module) => ({ default: module.RepoSetupView })));
const AgentDashboard = lazy(() => import("@/components/dashboard/AgentDashboard").then((module) => ({ default: module.AgentDashboard })));
const PortfolioView = lazy(() => import("@/components/portfolio/PortfolioView"));
const SkillsView = lazy(() => import("@/components/skills/SkillsView").then((module) => ({ default: module.SkillsView })));
const AutomationsView = lazy(() => import("@/components/automations/AutomationsView").then((module) => ({ default: module.AutomationsView })));
const BotsView = lazy(() => import("@/components/bots/BotsView").then((module) => ({ default: module.BotsView })));
const BotView = lazyView(() => import("@/components/bots/BotView").then((module) => ({ default: module.BotView })));
const NewBotModal = lazy(() => import("@/components/bots/NewBotModal").then((module) => ({ default: module.NewBotModal })));
const CommandPalette = lazy(() => import("@/components/command/CommandPalette").then((module) => ({ default: module.CommandPalette })));
const ShortcutCheatSheet = lazy(() => import("@/components/shortcuts/ShortcutCheatSheet").then((module) => ({ default: module.ShortcutCheatSheet })));
const MachineSessionHost = lazy(() => import("@/components/machines/MachineSessionHost").then((module) => ({ default: module.MachineSessionHost })));
const CloudSessionHost = lazy(() => import("@/components/session/CloudSessionHost").then((module) => ({ default: module.CloudSessionHost })));
const SimulatorFloatingDock = lazy(() =>
  import("@/components/simulator/SimulatorFloatingDock").then((module) => ({
    default: module.SimulatorFloatingDock,
  })),
);
const EditorSplit = lazy(() => import("@/components/editor/EditorSplit").then((module) => ({ default: module.EditorSplit })));
const SignInLinkDialog = lazy(() => import("@/components/account/PasteSignInLink").then((module) => ({ default: module.SignInLinkDialog })));
const LinkSessionDialog = lazy(() => import("@/components/start/LinkSessionDialog").then((module) => ({ default: module.LinkSessionDialog })));
const ProjectStartDialogHost = lazy(() => import("@/components/start/ProjectStartDialogs").then((module) => ({ default: module.ProjectStartDialogHost })));
const ShareSessionDialogHost = lazy(() => import("@/components/session/ShareSessionDialog").then((module) => ({ default: module.ShareSessionDialogHost })));
const GuestSessionHost = lazy(() => import("@/components/session/GuestSession").then((module) => ({ default: module.GuestSessionHost })));
const CloudAntigravitySignInDialogHost = lazy(() => import("@/components/cloud/CloudAntigravitySignInDialog").then((module) => ({ default: module.CloudAntigravitySignInDialogHost })));
const CloudSchedulesDialogHost = lazy(() => import("@/components/cloud/CloudSchedulesDialog").then((module) => ({ default: module.CloudSchedulesDialogHost })));
const CloudShareDialogHost = lazy(() => import("@/components/cloud/CloudShareDialog").then((module) => ({ default: module.CloudShareDialogHost })));
const CloudWorkspaceLinkHost = lazy(() => import("@/components/cloud/CloudWorkspaceLinkHost").then((module) => ({ default: module.CloudWorkspaceLinkHost })));
const NewCloudWorkspaceDialogHost = lazy(() => import("@/components/cloud/NewCloudWorkspaceDialog").then((module) => ({ default: module.NewCloudWorkspaceDialogHost })));
const WorkspaceRestoreDialog = lazy(() => import("@/components/session/WorkspaceRestoreDialog").then((module) => ({ default: module.WorkspaceRestoreDialog })));
const WorkspaceRemoveDialog = lazy(() => import("@/components/session/WorkspaceRemoveDialog").then((module) => ({ default: module.WorkspaceRemoveDialog })));
const WorktreeCleanupDialog = lazy(() => import("@/components/cleanup/WorktreeCleanupDialog").then((module) => ({ default: module.WorktreeCleanupDialog })));
const PairPhoneDialogHost = lazy(() => import("@/components/pairing/PairPhoneDialog").then((module) => ({ default: module.PairPhoneDialogHost })));
const MachineApprovalHost = lazy(() => import("@/components/machines/MachineApprovalDialog").then((module) => ({ default: module.MachineApprovalHost })));
const ImageViewerHost = lazy(() => import("@/components/ui/ImageViewer").then((module) => ({ default: module.ImageViewerHost })));
/** Where Settings opens when no section is asked for: General (PRO-374; it was Account, PRO-81). SettingsPage falls back to the same one. */
const GENERAL_SETTINGS_TAB: SettingsTab = "general";
const SettingsPage = lazy(() => import("@/components/settings/SettingsPage").then((module) => ({ default: module.SettingsPage })));
const statusBarFallback = <div aria-hidden className="h-(--chrome-bar-h) shrink-0 bg-transparent" />;
const viewFallback = <div className="tx-late flex min-h-0 flex-1 select-none items-center justify-center text-support text-faint">Loading…</div>;
const settingsModalFallback = <div className="fixed inset-0 z-(--z-dialog) flex select-none items-center justify-center bg-(--scrim)"><span className="tx-late text-support text-faint">Loading…</span></div>;

/**
 * The main slot: as tall as the window row it sits in and never taller. What
 * a view draws past it is clipped, not scrolled into: only a view's own
 * scroller (a transcript, a list) scrolls.
 */
const MAIN = "flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-clip";

/** Room on the left of the top strip: the traffic lights on a Mac; elsewhere the window's buttons are the app's, at the right (`WindowControls`). */
export const TITLEBAR_INSET = isMac ? 78 : 8;

/**
 * Main content between one navigation sidebar and the optional right panel.
 * The title bar is ours (overlay style), so every column draws its own strip of
 * height --titlebar-h and the whole strip is a deep drag region.
 */
/** Reads the sessions for the first time. What kept them from being listed is said, with a way to try again. */
async function startSessions(): Promise<boolean> {
  try {
    await bootSessions();
    return true;
  } catch (cause) {
    // Listed meanwhile, over a connection that came back.
    if (getSessionStore().loaded) return true;
    showError("Nothing was deleted. Try again, or restart TerminalX", cause, {
      title: "Couldn't list your chats",
      key: "sessions-unreadable",
      actions: [{ label: "Try again", icon: "retry", primary: true, run: startSessions }],
    });
    return false;
  }
}

export function AppShell() {
  const prefs = usePrefs();
  // Settings → General → Status bar (and View → Status bar) is the one switch for the bottom bar.
  const statusBarVisible = useStatusSelector((s) => s.settings.visible);
  // PRO-154: the organization's shared prompts and snippets, kept current.
  useSharedSetupsSync();
  // A runtime the app is moving to shows in the status bar, even a hidden one (#766).
  const runtimeSwitch = useRuntimeSwitch();
  const store = useSessionStore();
  const account = useAccount();
  const activeOrgId = account.status.identity?.organizationId;
  const automationOrgId = activeOrgId && phase2Ready(account.status, activeOrgId, "organizationAutomations") ? activeOrgId : undefined;
  const settingsBoundary = useSettingsLeaveBoundary();
  const { canLeave } = settingsBoundary;
  // PRO-241: the first-run intro beside sign-in takes the whole window, behind its switch.
  const introOpen = useIntroOpen();
  const quickSetupOpen = useQuickSetupOpen();
  const intro = prefs.introSlides && (introOpen || introDue(prefs, account));
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Not the same as open: while it loads, or when it cannot, the window's buttons are still the workspace's.
  const [settingsDrawn, setSettingsDrawn] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>(GENERAL_SETTINGS_TAB);
  // The repository Settings opens on, for a request that names one; every other way in names none.
  const [settingsProjectPath, setSettingsProjectPath] = useState<string | undefined>(undefined);
  // Every request for Settings, so asking again with it open still lands on the section asked for.
  const [settingsRequest, setSettingsRequest] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [cheatSheetOpen, setCheatSheetOpen] = useState(false);
  const [newSessionPanelOpen, setNewSessionPanelOpen] = useState(false);
  // A menu/palette selection navigates away from Settings just like the sidebar.
  useEffect(() => { if (canLeave()) setSettingsOpen(false); }, [store.navigationVersion, canLeave]);
  // The full-window cloud setup (PRO-370), opened from Settings → Organizations in Settings' place.
  // Any other request for Settings, or any navigation, ends it: its progress is already saved.
  const [cloudSetup, setCloudSetup] = useState<CloudSetupTarget | null>(null);
  // PRO-175: invitations are read in the background and only ever told about in a notice; the card opens on a
  // click, as a layer over the app, and only when what is open (unsaved Settings edits) can be left.
  useEffect(() => watchInvites(), []);
  useEffect(() => registerInviteLeaveGuard(canLeave), [canLeave]);
  const invites = useInvites();
  const welcomeInvite = invites.enabled && invites.open ? (invites.invites.find((invite) => invite.id === invites.open) ?? null) : null;
  useEffect(() => setCloudSetup(null), [settingsRequest, store.navigationVersion]);
  useEffect(() => onOpenCloudSetup((target) => {
    if (!canLeave()) return;
    setCloudSetup(target);
    setSettingsOpen(true);
  }), [canLeave]);

  // Critical interactive subscriptions run immediately; non-critical background services stagger into idle time.
  useEffect(() => {
    void subscribeAgentEvents();
    void subscribeTabPty();
    void subscribeTerminals();
    initSimulatorEvents();
    // Reading the list is what finds it damaged, and puts its last good copy back.
    void startSessions().finally(() => showSessionListNotice());
    // Launch where the app was left (PRO-130): the session and its panel tab, or the page.
    bootLastView();
    bootNavigationHistory();
    void loadModels();
    void bootStatus();
    void bootDataPrivacy().then(() => {
      void bootAccount();
      bootDesktopInbox();
      bootCloudCatalog();
    });
    bootCloudSelection();
    // Live session lists and local mirrors (PRO-25) follow the connections other surfaces open,
    // from launch and whatever is on screen: hidden sidebar or Settings included (#498).
    bootCloudSessions();
    bootCloudMirrors();
    // Warm SessionView / TurnBlock / RightPanel chunks right after first paint so the first new chat opens with 0ms chunk stall.
    preloadChatChunks();

    const cancelIdle = scheduleIdle(() => {
      void bootDataPrivacy().then(() => {
        startUpdateChecks();
        startAgentUpdateChecks();
        bootCloudPresence();
      });
      // Conversations nobody has written in for the limit in Settings go to the archive (#718).
      startIdleArchive();
      void bootAutomations();
      void bootIssuePipelines();
      void bootSelfUi();
      startNotifications();
      bootCloudPipelines();
      bootMachineAutomations();
      // The reader's cloud sessions say which issues they work on, as this Mac's do (#441).
      bootCloudWorkClaims();
      void bootPairing();
      void bootKeepAwake();
      void bootTerminalPerf();
      void bootCloudControl();
      // `terminalx … --machine` (PRO-356): native code has checked the switch and the machine first.
      void bootMachineControl();
      void bootFleetControl();
      void bootFloating();
      void bootMergedCleanup();
    });
    return cancelIdle;
  }, []);

  // The first prompt of a new session is sent right after the worktree exists.
  const onCreated = useCallback((sessionId: string, tabId: string, text: string, images?: ImageInput[], files?: FileInput[]) => {
    // Files attached on the new-session screen are stored now that the session exists (PRO-290).
    void sendHeldFirstMessage(sessionId, tabId, text, images, files)
      .catch((e) => console.error("first send failed", e));
  }, []);

  // Native zoom reduces the viewport in CSS pixels. Don't spend most of
  // a magnified window on navigation, or rewrite the user's normal layout.
  const zoom = useAppZoom();
  const narrowWindow = useMediaQuery("(max-width: 759px)");
  const compactNavigation = zoom > 1 && narrowWindow;
  const [navigationShown, setNavigationShown] = useState(false);
  const compactDrawerOpen = compactNavigation && navigationShown && !prefs.zenMode;
  const wasCompactDrawerOpen = useRef(false);
  const restoreSidebarFocusRef = useRef(false);
  const dismissCompactDrawer = useCallback(() => {
    restoreSidebarFocusRef.current = true;
    setNavigationShown(false);
  }, []);
  useEffect(() => {
    restoreSidebarFocusRef.current = false;
    setNavigationShown(false);
  }, [compactNavigation, store.view, store.selectedSessionId, settingsOpen]);
  useEffect(() => {
    if (!compactDrawerOpen) {
      if (wasCompactDrawerOpen.current) {
        wasCompactDrawerOpen.current = false;
        const shouldRestore = restoreSidebarFocusRef.current;
        restoreSidebarFocusRef.current = false;
        if (shouldRestore) {
          requestAnimationFrame(() => {
            const button = document.querySelector<HTMLElement>("[data-inset-sheet-frame] [aria-label='Show sidebar']");
            if (!button) return;
            button.dataset.suppressFocusTooltip = "1";
            button.focus();
            delete button.dataset.suppressFocusTooltip;
          });
        }
      }
      return;
    }
    wasCompactDrawerOpen.current = true;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dismissCompactDrawer();
    };
    window.addEventListener("keydown", onKeyDown);
    const frame = requestAnimationFrame(() => {
      const aside = document.querySelector<HTMLElement>("[data-workspace-shell] [data-side='left'] [data-sidebar]");
      const target = aside?.querySelector<HTMLElement>("button:not(:disabled), a[href], input:not(:disabled), [tabindex]:not([tabindex='-1'])");
      target?.focus();
    });
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      cancelAnimationFrame(frame);
    };
  }, [compactDrawerOpen, dismissCompactDrawer]);
  const toggleSidebar = useCallback(() => {
    if (compactNavigation) {
      setNavigationShown((shown) => {
        if (shown) restoreSidebarFocusRef.current = true;
        return !shown;
      });
    } else setPrefs({ sidebarOpen: !prefs.sidebarOpen });
  }, [compactNavigation, prefs.sidebarOpen]);
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  // The general way in (the Settings button, the shortcut) names no section and opens Account,
  // whichever section was open last; an action that names one (Agent settings, the palette) gets it.
  // Also a click handler, which is handed the click's event: anything that is not a section's
  // name opens Account too, never a blank page.
  const openSettings = useCallback((tab?: unknown) => {
    if (!canLeave()) return;
    setSettingsTab(typeof tab === "string" ? (tab as SettingsTab) : GENERAL_SETTINGS_TAB);
    setSettingsProjectPath(undefined);
    setSettingsOpen(true);
    setSettingsRequest((count) => count + 1);
  }, [canLeave]);
  // A setting's row (PRO-127): a toast's Open setting, and a terminalx://settings/<row-id> link from
  // another app, which focuses the app on that row (Settings scrolls to it and highlights it). A link
  // naming no row opens Settings at its default page.
  useEffect(() => onOpenSettingRow((id) => openSettings(id)), [openSettings]);
  const openSettingAt = useCallback((row: SettingId | null) => openSettings(row ?? undefined), [openSettings]);
  // Every terminalx:// link goes through one router (PRO-130): setting rows, chat tabs (PRO-381, the tab
  // menu's "Copy link to this tab"), sessions, new sessions (asked about first) and browser pages.
  useEffect(() => bootDesktopLinks({ openSettingsAt: openSettingAt }), [openSettingAt]);
  // A project's own settings, from the "Project added" notice: its Scripts, where the setup script lives.
  // Or from a project's menu: its general page (Project settings) or its Scripts (Scripts and actions).
  useEffect(() => onProjectSettingsRequest((projectPath, page) => {
    if (!canLeave()) return;
    setSettingsTab(page === "general" ? "repositories.rootPath" : "repositories.scripts");
    setSettingsProjectPath(projectPath);
    setSettingsOpen(true);
    setSettingsRequest((count) => count + 1);
  }), [canLeave]);
  // A run's limits, from a session's Run view.
  useEffect(() => onOrchestratorSettingsRequest(() => {
    if (!canLeave()) return;
    setSettingsTab("orchestrator");
    setSettingsProjectPath(undefined);
    setSettingsOpen(true);
    setSettingsRequest((count) => count + 1);
  }), [canLeave]);
  // "Add your own templates in Settings → Project templates", from Create a project.
  useEffect(() => onTemplateSettingsRequest(() => openSettings("projects.templates")), [openSettings]);
  // The empty model picker's way out: Settings → Agents, where the agent's sign-in is checked.
  useEffect(() => onAgentSettingsRequest(() => openSettings("agents")), [openSettings]);
  const openAccountSettings = useCallback(() => {
    if (!canLeave()) return;
    setSettingsTab("account");
    setSettingsOpen(true);
    setSettingsRequest((count) => count + 1);
  }, [canLeave]);
  // An organization's page (PRO-107): a message that names its Agent logins offers the way there, with the
  // organization it is about. The Organizations section opens that page, and the logins scroll themselves into view.
  const openOrganizationsSettings = useCallback((row: OrganizationSettingsRow) => {
    if (!canLeave()) return;
    setSettingsTab(row);
    setSettingsOpen(true);
    setSettingsRequest((count) => count + 1);
  }, [canLeave]);
  useEffect(() => onOpenOrganizationSettings(openOrganizationsSettings), [openOrganizationsSettings]);
  const openAgentSettings = useCallback(() => {
    if (!canLeave()) return;
    setSettingsTab("agents");
    setSettingsOpen(true);
    setSettingsRequest((count) => count + 1);
  }, [canLeave]);
  const openStorageSettings = useCallback(() => {
    if (!canLeave()) return;
    setSettingsTab("storage");
    setSettingsOpen(true);
    setSettingsRequest((count) => count + 1);
  }, [canLeave]);
  const newSession = useCallback(() => { if (canLeave()) openNewSession(); }, [canLeave]);
  const showHome = useCallback(() => {
    if (!canLeave()) return;
    setSettingsOpen(false);
    openHome();
  }, [canLeave]);
  const showIssues = useCallback(() => { if (!canLeave()) return; setSettingsOpen(false); openIssues(); }, [canLeave]);
  const showAgents = useCallback(() => { if (!canLeave()) return; setSettingsOpen(false); openAgents(); }, [canLeave]);
  const showPortfolio = useCallback(() => { if (!canLeave()) return; setSettingsOpen(false); openPortfolio(); }, [canLeave]);
  // Stats & usage is a page of Settings (PRO-463): the status bar's usage menu, a session's cost, the shortcut and ⌘K open it there.
  const showStats = useCallback(() => openSettings("stats"), [openSettings]);
  useEffect(() => onStatsSettingsRequest(showStats), [showStats]);
  const showSkills = useCallback(() => { if (!canLeave()) return; setSettingsOpen(false); openSkills(); }, [canLeave]);
  const showAutomations = useCallback(() => { if (!canLeave()) return; setSettingsOpen(false); openAutomations(); }, [canLeave]);
  const showQuickChat = useCallback(() => void showFloatingWindow().catch((e) => console.error("floating window", e)), []);

  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  useEffect(() => registerSettingsNavigation({
    open: (tab, path) => {
      setSettingsTab(tab);
      setSettingsProjectPath(path);
      setSettingsOpen(true);
      setSettingsRequest((count) => count + 1);
    },
    close: closeSettings,
    canLeave,
  }), [canLeave, closeSettings]);
  useEffect(() => {
    if (settingsOpen) recordSettingsNavigation(settingsTab, settingsProjectPath);
  }, [settingsOpen, settingsTab, settingsProjectPath, settingsRequest]);
  useNavigationShortcuts({ canLeave, closeSettings });

  useShortcut("app.about", () => openSettings("about"));
  useShortcut("app.checkUpdates", () => { openSettings("about"); void checkForUpdate(); });
  useShortcut("app.shortcuts", () => openSettings("shortcuts"));
  useShortcut("app.shortcutCheatSheet", () => setCheatSheetOpen((open) => !open), { global: true });
  useShortcut("app.showIntro", showIntro, { enabled: prefs.introSlides });
  useShortcut("app.addProject", () => { if (!canLeave()) return; setSettingsOpen(false); void openLocalProject().catch((error) => console.error("add project", error)); });
  useShortcut("app.openRecent", () => setPaletteOpen(true));
  useShortcut("app.nextSession", () => { if (!canLeave()) return; setSettingsOpen(false); stepVisibleSession(1); });
  useShortcut("app.nextAttention", () => { if (!canLeave()) return; setSettingsOpen(false); stepAttentionSession(); });
  useShortcut("session.archive", () => {
    const id = getSessionStore().selectedSessionId;
    if (id && isLocalKey(id)) void archiveWithUndo(id).catch(reportError("Couldn't archive the session"));
    else if (id && isCloudKey(id)) void archiveCloudSessionByKey(id).catch(reportError("Couldn't archive the session"));
    else if (machineKeyKind(id) === "session") void setMachineSessionArchived(id as string, true).catch(reportError("Couldn't archive the session"));
  });
  useShortcut("app.previousSession", () => { if (!canLeave()) return; setSettingsOpen(false); stepVisibleSession(-1); });
  useShortcut("app.docs", () => { void openExternalWebUrl(repoFile("README.md")).catch(console.error); });
  useShortcut("app.supportReport", openSupportReport);
  useShortcut("app.reportIssue", openSendFeedback);
  useShortcut("app.toggleSidebar", toggleSidebar);
  useShortcut("app.toggleMode", toggleMode);
  useShortcut("app.settings", () => openSettings());
  useShortcut("app.newSession", newSession);
  useShortcut("app.startFrom", () => { if (!canLeave()) return; setSettingsOpen(false); openNewSession(true); });
  useShortcut("app.home", showHome);
  useShortcut("app.issues", showIssues);
  useShortcut("app.agentDashboard", showAgents);
  useShortcut("app.stats", showStats);
  useShortcut("app.skills", showSkills);
  useShortcut("app.automations", showAutomations);
  useShortcut("app.quickChat", showQuickChat);
  const organizationSwitching = useOrganizationSwitchingEnabled();
  useEffect(() => {
    if (!organizationSwitching) return;
    const unbind = ORGANIZATION_SHORTCUTS.map(({ id }, index) => registerShortcut(id, (event) => {
      const target = organizationSwitchTargets(getAccount().status)[index];
      if (!target) return false;
      return event.repeat || switchOrganization(target.id);
    }, { global: true }));
    return () => unbind.forEach((dispose) => dispose());
  }, [organizationSwitching]);
  useShortcut("app.commandPalette", () => setPaletteOpen(true), { global: true });

  const zenMode = prefs.zenMode;
  const sidebarOpen = (compactNavigation ? navigationShown : prefs.sidebarOpen) && !zenMode;
  const selected = store.sessions.find((s) => s.id === store.selectedSessionId) ?? null;
  const { bots } = useBotStore();
  // Every paired machine stays attached while the window is open (PRO-345). With none paired this reads
  // the empty list and connects to nothing (PRO-360).
  const experimentalSwitches = useExperimentalSettings();
  // Bots (PRO-466) are read and listened for only while Settings → Bots is on.
  const newBotModal = useNewBotModal();
  useEffect(() => {
    setGlobalNewBotModalHost(true);
    return () => setGlobalNewBotModalHost(false);
  }, []);
  const botsOn = experimentalSwitches?.bots === true;
  const portfolioOn = experimentalSwitches?.portfolio === true;
  useEffect(() => {
    if (!portfolioOn) return;
    const onOpenPortfolioWorkstream = (event: Event) => {
      const detail = (event as CustomEvent<{ sectionId?: string | null }>).detail;
      if (!canLeave()) return;
      setSettingsOpen(false);
      openPortfolio(detail?.sectionId ?? null);
    };
    window.addEventListener("terminalx:open-portfolio-workstream", onOpenPortfolioWorkstream);
    return () => window.removeEventListener("terminalx:open-portfolio-workstream", onOpenPortfolioWorkstream);
  }, [canLeave, portfolioOn]);
  useEffect(() => {
    if (experimentalSwitches && !portfolioOn && store.view === "portfolio") {
      openAgents();
    }
  }, [experimentalSwitches, portfolioOn, store.view]);
  const botView = botViewFor(botsOn, bots, selected, store);
  useStayOnBot(botsOn, bots, botView);
  useEffect(() => {
    if (botsOn) {
      void bootBots();
      // Its code at hand before a bot is first opened; a failure is met again, and shown, then.
      BotView.preload().catch(() => {});
      void bootBotItems();
      void bootBotPause();
    } else {
      shutBots();
      shutBotItems();
      shutBotPause();
    }
  }, [botsOn]);
  // A question card opening or closing in a bot's session changes what needs the owner (PRO-469), and a worker
  // ending the step it was on changes what a pause holds (PRO-474). Nothing while off.
  useEffect(() => {
    if (!botsOn) return;
    noteBotSessions(store.sessions);
    noteSessionsForPause(store.sessions);
  }, [botsOn, store.sessions]);
  useEffect(() => {
    if (botsOn) noteBotsForPause(bots);
  }, [botsOn, bots]);
  // Registered only while the switch is on, so with it off ⇧⌘J reaches whatever else has it.
  useShortcut("app.bots", () => { if (!canLeave()) return; setSettingsOpen(false); showBotsTeam(); }, { enabled: botsOn });
  // Pause all from anywhere (PRO-474, 23.12), then the Bots page says what it stopped. A page with unsaved work stays
  // open; the pause happens all the same.
  useShortcut("app.pauseAllBots", () => {
    void pauseAllBots("shortcut").catch((error) => console.warn("Pause all bots:", error));
    if (!canLeave()) return;
    setSettingsOpen(false);
    showBotsTeam();
  }, { enabled: botsOn });
  useLeaveBotsWhenOff();
  useEffect(() => startMachineConnections(), []);
  // Another computer may ask this Mac's app to update (PRO-354): the runtime only asks while this Mac lets others operate it.
  useEffect(() => {
    void startAppUpdateResponder();
  }, []);
  // A cloud workspace, or a paired machine, in the main slot (PRO-23, PRO-345).
  const cloudWorkspace = store.selectedCloudWorkspace ?? null;
  // A cloud session (`cloud:…`) renders in the same slot, with the sidebar kept.
  const cloudKey = isCloudKey(store.selectedSessionId) ? store.selectedSessionId : null;
  // A session on a paired machine (`machine:<m>:<p>:<s>`, PRO-346) opens as a session (PRO-347).
  const machineSession = machineKeyKind(store.selectedSessionId) === "session" ? store.selectedSessionId : null;
  // "New session" from a session: a dialog over it, which goes back to it when closed.
  const opening = store.view === "new" && !store.selectedSessionId ? store.newSessionReturn : null;
  const behind = opening?.sessionId ? (store.sessions.find((s) => s.id === opening.sessionId && !s.archived) ?? null) : null;
  // Both of a session's docks have the Device tab: the drawer's, and the right panel's unless it is hidden there.
  const localDockVisible = (prefs.terminalDrawerOpen || (prefs.panelOpen && prefs.panelTerminalDock !== false)) && !zenMode && !settingsOpen && !machineSession && !cloudKey && !!(selected || behind);
  // Keep the full-screen New Session composer clean on entry: its right panel uses local state so entering
  // New Session never inherits `prefs.panelOpen` from active sessions, while toggling still works locally.
  const newSessionScreen = !machineSession && !cloudKey && !botView && !selected && !behind && !cloudWorkspace && !opening && store.view === "new";
  useEffect(() => {
    if (!newSessionScreen) setNewSessionPanelOpen(false);
  }, [newSessionScreen]);
  const togglePanel = useCallback(() => {
    if (newSessionScreen) setNewSessionPanelOpen((open) => !open);
    else setPrefs({ panelOpen: !prefs.panelOpen });
  }, [newSessionScreen, prefs.panelOpen]);
  const closeNewSessionPanel = useCallback(() => setNewSessionPanelOpen(false), []);
  useShortcut("app.togglePanel", togglePanel);
  // Go → Run View (18.01): the open session's run, while runs are on (Settings → Experimental). On a session that
  // leads none it opens the page that says how to start one (18.08), which nothing else in the session offers
  // (#1404). A cloud session, or one whose run is still being read, has none to open: the keys do nothing there.
  const orchestrating = experimentalSwitches?.orchestratorRuns === true;
  // A bot's chat leads runs whether or not that switch is on, and has no page to start one from.
  const botLead = !!botView && !!selected?.bot;
  const selectedRun = useRun(selected && !cloudKey ? selected.id : undefined, orchestrating || botLead);
  useShortcut("app.runView", () => {
    if (!selected || selectedRun === undefined || (botLead && !selectedRun)) return;
    if (!canLeave()) return;
    setSettingsOpen(false);
    showRunView(selected.id, true);
  });

  const activeWorkspaceView = opening && !behind ? opening.view : store.view;
  const homeOpen = !intro && !settingsOpen && !machineSession && !cloudKey && !botView && !selected && !behind && !cloudWorkspace && (activeWorkspaceView === "home" || activeWorkspaceView === "welcome");
  const deskNeeded = !intro && (homeOpen || sidebarOpen || (isMac && prefs.island !== "off"));

  return (
    <SettingsLeaveBoundaryContext.Provider value={settingsBoundary}>
    <div data-app-shell className="flex h-full w-full flex-col bg-(--surface-shell,var(--surface-chrome))">
      <SelfUiAccess />
      {deskNeeded && <Suspense fallback={null}><DeskKeeper withReady={homeOpen} /></Suspense>}
      {/* All in-app notices and toasts (including update notices, merged-workspace clean-up, archive undo,
          close undo, errors, and status notices) club together into the bottom-right deck and expand upward
          on hover. Update notices come first so newer transient/urgent toasts stack in front of them; the
          clean-up indicator is last, so the toasts stack with it. */}
      <div data-testid="notice-column-inert" inert={compactDrawerOpen || undefined} className="contents">
      <NoticeColumn>
        <UpdateNotice />
        <UnsavedSessionsNotice />
        <AgentUpdatesCard />
        <MergedCleanupNotices />
        <CloseUndoNotices />
        <ArchiveNotices />
        <Toasts />
        <SlotsLinkHost />
        <UnknownSettingLinkToast />
        <ProjectAddedNotice />
        <InviteNotices />
        <WorktreeCopyNotices />
        <CloudPurgeNotices />
        <WorkspaceReassignedNotices />
        <MentionNotices />
        <CleanupIndicator onOpenStorage={openStorageSettings} />
      </NoticeColumn>
      </div>
      <AgentUpdateDialogHost />
      <AppShellDialogHosts />
      {/* PRO-175: opened only by a click (the invitation notice, Settings → Review), as a layer: what is under it stays mounted. */}
      {welcomeInvite && !intro && (
        <Suspense fallback={null}>
          <InviteWelcome key={welcomeInvite.id} invite={welcomeInvite} onClose={() => openInvite(null)} />
        </Suspense>
      )}
      <div className="flex min-h-0 flex-1">
        {intro ? (
          <ErrorBoundary label="the welcome intro">
            <Suspense fallback={viewFallback}>
              <IntroScreen />
            </Suspense>
          </ErrorBoundary>
        ) : settingsOpen && cloudSetup ? (
          <ErrorBoundary label="cloud setup">
            <Suspense fallback={viewFallback}>
              <CloudSetupFlow
                key={`${account.status.identity?.email ?? ""}:${cloudSetup.kind === "resume" ? cloudSetup.organizationId : "create"}`}
                target={cloudSetup}
                onExit={() => setCloudSetup(null)}
                onDone={() => {
                  if (!canLeave()) return;
                  setCloudSetup(null);
                  setSettingsOpen(false);
                }}
              />
            </Suspense>
          </ErrorBoundary>
        ) : (
          <>
            <div
              data-workspace-shell
              data-compact-navigation={compactNavigation || undefined}
              aria-hidden={settingsOpen || undefined}
              inert={settingsOpen || undefined}
              // Settings has the window's buttons in its own corner. The scrim is see-through, so these would show as a second set.
              className={cn("flex min-h-0 min-w-0 flex-1", settingsDrawn && "[&_[data-testid='window-controls']]:invisible")}
            >
            {compactDrawerOpen && (
              <div
                aria-hidden="true"
                data-testid="compact-navigation-backdrop"
                onClick={dismissCompactDrawer}
                className="absolute inset-0 z-15 bg-black/25"
              />
            )}
            <PanelPresence side="left" open={sidebarOpen} modalLabel={compactDrawerOpen ? "Navigation" : undefined}>
            {sidebarOpen && (
              <ErrorBoundary label="the sidebar">
                <Sidebar
                  onToggle={toggleSidebar}
                  onOpenSettings={openSettings}
                  onOpenAccount={openAccountSettings}
                  onOpenHome={showHome}
                  onNewSession={newSession}
                  onOpenIssues={showIssues}
                  onOpenAgents={showAgents}
                  onOpenPortfolio={showPortfolio}
                  onOpenAutomations={showAutomations}
                  onOpenSkills={showSkills}
                  onSearch={openPalette}
                />
              </ErrorBoundary>
            )}
            </PanelPresence>

            <div
              data-inset-sheet-frame
              inert={(compactNavigation && sidebarOpen) || undefined}
              className="flex min-h-0 min-w-0 flex-1"
            >
              <div
                data-inset-sheet
                className="relative flex min-h-0 min-w-0 flex-1 overflow-clip bg-background"
              >
            {machineSession ? (
              // A machine's session in the same SessionView as a local or cloud one (PRO-347, 21.08).
              <main className={MAIN}>
                <ErrorBoundary key={machineSession} label="the session">
                  <Suspense fallback={viewFallback}>
                    <MachineSessionHost sessionKey={machineSession} sidebarOpen={sidebarOpen} onToggleSidebar={toggleSidebar} />
                  </Suspense>
                </ErrorBoundary>
              </main>
            ) : cloudKey ? (
              <main className={MAIN}>
                <ErrorBoundary key={cloudKey} label="the session">
                  <Suspense fallback={viewFallback}>
                    <CloudSessionHost sessionKey={cloudKey} sidebarOpen={sidebarOpen} onToggleSidebar={toggleSidebar} />
                  </Suspense>
                </ErrorBoundary>
              </main>
            ) : botView ? (
              // A bot's view (PRO-468): the ordinary session view of the chat selected, with what the bot adds to it.
              <ErrorBoundary key={botView.botId} label="the bot">
                <Suspense fallback={viewFallback}>
                  <BotView botId={botView.botId} chatId={botView.chatId} sidebarOpen={sidebarOpen} onToggleSidebar={toggleSidebar} titlebarInset={TITLEBAR_INSET} />
                </Suspense>
              </ErrorBoundary>
            ) : selected ? (
              <main className={MAIN}>
                <ErrorBoundary key={branchSessionsAsTabs(prefs) ? `${workspaceKey(selected, store.chatsPath)}:${conversationBranch(selected, store.chatsPath, store.workspaces)}` : stableSessionKey(selected.id)} label="the session">
                  <Suspense fallback={viewFallback}>
                    <SessionView session={selected} sidebarOpen={sidebarOpen} onToggleSidebar={toggleSidebar} />
                  </Suspense>
                </ErrorBoundary>
              </main> ) : behind ? (
              <main className={MAIN}>
                <ErrorBoundary key={behind.id} label="the session">
                  <Suspense fallback={viewFallback}>
                    <SessionView session={behind} sidebarOpen={sidebarOpen} onToggleSidebar={toggleSidebar} />
                  </Suspense>
                </ErrorBoundary>
                <Suspense fallback={null}>
                  <NewSessionDialog onClose={closeNewSession} onCreated={onCreated} />
                </Suspense>
              </main>
            ) : cloudWorkspace ? (
              <ErrorBoundary key={cloudWorkspace} label="the cloud VM">
                <Suspense fallback={viewFallback}>
                  {isMachineKey(cloudWorkspace) ? (
                    <MachineMain machineKey={cloudWorkspace} sidebarOpen={sidebarOpen} onToggleSidebar={toggleSidebar} />
                  ) : (
                    <CloudWorkspaceMain workspaceKey={cloudWorkspace} sidebarOpen={sidebarOpen} onToggleSidebar={toggleSidebar} />
                  )}
                </Suspense>
              </ErrorBoundary>
            ) : (
              <ErrorBoundary label="the workspace">
                <UnselectedWorkspace
                  automationOrgId={automationOrgId}
                  key={opening ? `${opening.view}:new` : store.view}
                  underDialog={opening && !behind ? opening.view : undefined}
                  sidebarOpen={sidebarOpen}
                  newSessionPanelOpen={newSessionPanelOpen}
                  onToggleSidebar={toggleSidebar}
                  onTogglePanel={togglePanel}
                  onCloseNewSessionPanel={closeNewSessionPanel}
                  onOpenSettings={openSettings}
                  onCreated={onCreated}
                />
              </ErrorBoundary>
            )}
                {/* Floats beside the conversation, clear of the composer, taking no space; with no room beside it, it
                    shows as a notice in a view's own slot, or in the shell's fallback slot above the status bar. */}
                <StarReminder />
              </div>
            </div>
            </div>
            {settingsOpen && (
              <ErrorBoundary label="settings">
                <Suspense fallback={settingsModalFallback}>
                  <SettingsPage
                    initialTab={settingsTab}
                    initialProjectPath={settingsProjectPath}
                    openRequest={settingsRequest}
                    onDrawn={setSettingsDrawn}
                    onBack={() => {
                      if (!canLeave()) return;
                      setSettingsOpen(false);
                      recordSettingsClosed();
                    }}
                    onOpenSkills={() => {
                      if (!canLeave()) return;
                      setSettingsOpen(false);
                      showSkills();
                    }}
                  />
                </Suspense>
              </ErrorBoundary>
            )}
            <GatedSimulatorFloatingDock />
          </>
        )}
      </div>

      {/* The star reminder's notice when no card fits beside the conversation and the view has no slot of its own. */}
      <div data-testid="star-reminder-slot-inert" inert={compactDrawerOpen || undefined} className="contents">
        <StarReminderSlot fallback />
      </div>

      {/* Notifications-off prompt (PRO-327): docked in-flow right above the status bar so it never overlaps
          centered approval cards (e.g. SecretRequestCard) or the composer's Send/Stop controls at any viewport.
          Collapses to display:none via empty:hidden whenever NotificationsOffCard returns null. */}
      <div
        data-testid="notifications-off-dock"
        inert={compactDrawerOpen || undefined}
        className="flex shrink-0 justify-end px-3 py-1.5 empty:hidden [&>[data-notifications-off]]:w-full [&>[data-notifications-off]]:max-w-[420px]"
      >
        <NotificationsOffCard />
      </div>

      <div
        inert={compactDrawerOpen || undefined}
        className="flex shrink-0 items-center justify-end px-2 pb-1 empty:hidden"
      >
        {((statusBarVisible && !zenMode) || runtimeSwitch) && !(settingsOpen && cloudSetup) ? (
          <div className="min-w-0 flex-1">
            <ErrorBoundary label="the status bar" fallback={null}>
              <Suspense fallback={statusBarFallback}>
                <StatusBar onOpenAgentSettings={openAgentSettings} onOpenUsageDetails={showStats} />
              </Suspense>
            </ErrorBoundary>
          </div>
        ) : null}
        {!localDockVisible && <DeviceStatus />}
      </div>

      {paletteOpen ? (
        <ErrorBoundary label="the command palette" fallback={null}>
          <Suspense fallback={null}>
            <CommandPalette open onOpenChange={setPaletteOpen} onOpenSettings={openSettings} onCreated={onCreated} />
          </Suspense>
        </ErrorBoundary>
      ) : null}
      {cheatSheetOpen ? (
        <Suspense fallback={null}>
          <ShortcutCheatSheet
            open
            onOpenChange={setCheatSheetOpen}
            onOpenSettings={() => openSettings("shortcuts")}
          />
        </Suspense>
      ) : null}
      {newBotModal.open ? (
        <ErrorBoundary label="the new bot modal" fallback={null}>
          <Suspense fallback={null}>
            <NewBotModal
              open
              initialRoleId={newBotModal.roleId}
              onClose={closeNewBotModal}
              onManageHosts={() => {
                closeNewBotModal();
                openSettings("machines");
              }}
              onManageProjects={() => {
                closeNewBotModal();
                openSettings("repositories");
              }}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}
      {quickSetupOpen ? (
        <ErrorBoundary label="the setup guide" fallback={null}>
          <Suspense fallback={null}>
            <SetupGuideDialog
              open
              onOpenChange={(next) => {
                if (next) openQuickSetup();
                else closeQuickSetup();
              }}
              onOpenSettings={(tab) => openSettings(tab)}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}
    </div>
    </SettingsLeaveBoundaryContext.Provider>
  );
}

/** A pre-session checkout has the same full-height panel frame as a session. */
function UnselectedWorkspace({
  underDialog,
  automationOrgId,
  sidebarOpen,
  newSessionPanelOpen,
  onToggleSidebar,
  onTogglePanel,
  onCloseNewSessionPanel,
  onOpenSettings,
  onCreated,
}: {
  /** The view the new-session dialog was opened over: drawn behind it in place of the form's own page. */
  underDialog?: ReturnType<typeof useSessionStore>["view"];
  automationOrgId?: string;
  sidebarOpen: boolean;
  newSessionPanelOpen: boolean;
  onToggleSidebar: () => void;
  onTogglePanel: () => void;
  onCloseNewSessionPanel: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onCreated: (sessionId: string, tabId: string, text: string, images?: ImageInput[]) => void;
}) {
  const prefs = usePrefs();
  const zenMode = prefs.zenMode;
  const store = useSessionStore();
  const view = underDialog ?? store.view;
  const editors = useEditors();
  const botsOn = useExperimentalSettings()?.bots === true;
  const portfolioOn = useExperimentalSettings()?.portfolio === true;
  const [useWorktree, setUseWorktree] = useState(prefs.useWorktree);
  const [issueProjectPath, setIssueProjectPath] = useState<string | null>(null);

  const preset = store.newSessionPreset;
  const wanted = preset?.projectPath ?? store.selectedProject ?? prefs.lastProject ?? store.lastProject;
  const newProject = store.projects.find((project) => project.path === wanted) ?? (preset ? null : store.projects[0]) ?? null;
  const issueProject = store.projects.find((project) => project.path === issueProjectPath) ?? null;
  const project = view === "new" ? (store.newSessionChat ? null : newProject) : view === "issues" ? issueProject : null;
  const cwd = view === "new" ? (preset?.cwd ?? project?.path ?? null) : project?.path ?? null;
  const workspace = cwd && project ? (store.workspaces[project.path] ?? []).find((item) => item.path === cwd) : null;
  // A cloud or project-less draft has no local checkout to show.
  const panelAvailable = !!cwd && !!project && !(view === "new" && (store.cloudSessionPreset || store.machineSessionPreset || store.newSessionChat));
  const checkoutEditorId = cwd ? `checkout:${cwd}` : null;
  const hasCheckoutEditors = !!checkoutEditorId && editors.editors.some((editor) => editor.sessionId === checkoutEditorId && !isPanelEditor(editor));
  const labelMode = preset?.cwd && view === "new" ? "branch" : useWorktree ? "base" : "branch";
  // Home always offers the welcome actions, including after a project has been added.
  // With no local project there is nothing to start a session in: the start screen offers the ways to get one.
  // Not before the projects are read, or over a cloud or project-less draft.
  // A machine draft (PRO-348) has a project there, whatever this Mac has.
  const { status: accountStatus } = useAccount();
  const hasCloudOrgs = liveCloudOrgIds(accountStatus).length > 0;
  const startScreen = view === "home" || ((view === "new" || view === "welcome") && store.loaded && store.projects.length === 0 && !store.cloudSessionPreset && !store.machineSessionPreset && !(view === "new" && (store.newSessionChat || hasCloudOrgs)));
  const panelOpen = view === "new" ? newSessionPanelOpen : prefs.panelOpen;
  const rightPanelOpen = !zenMode && panelOpen && panelAvailable && !!cwd && !!project;

  return (
    <>
      {/* The project overview is one dark surface, top bar included, like the chat. */}
      <main className={cn(MAIN, (view === "project" || view === "projectSetup") && "bg-chat")}>
        {zenMode ? (
          <ZenModeBar />
        ) : (
        <header
          data-tauri-drag-region="deep"
          className="flex h-(--titlebar-h) shrink-0 items-center gap-1 pl-2 pr-2"
          style={{ paddingLeft: sidebarOpen ? 8 : unscaledTitlebarInset(TITLEBAR_INSET) }}
        >
          {!sidebarOpen && <AppMenu />}
          {!sidebarOpen && (
            <WithTooltip label="Show sidebar" shortcut="app.toggleSidebar">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Show sidebar"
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
                className={HEADER_ICON_BUTTON}
              >
                <PanelLeft />
              </Button>
            </WithTooltip>
          )}
          {(!sidebarOpen || (!startScreen && view !== "welcome")) && <NavigationButtons />}
          {/* The dashboard draws its own title, so the strip stays quiet for it. */}
          <span className="min-w-0 flex-1 truncate px-1 text-body font-medium tracking-tight text-muted-foreground/90">
            {view === "issues"
              ? "Issues"
              : view === "agents" || view === "portfolio" || view === "skills" || view === "project" || view === "projectSetup" || view === "bots" || view === "plans" || view === "automations" || view === "cloud"
                ? ""
                : startScreen || view === "welcome"
                  ? ""
                  : "New session"}
          </span>
          {/* Last, and only while the panel is closed: an open panel's own header ends with Hide panel. */}
          {panelAvailable && <HeaderPanelToggle panelOpen={rightPanelOpen} onToggle={onTogglePanel} />}
          {!rightPanelOpen && <WindowControls />}
        </header>
        )}
        <section className="@container/editor-host relative flex min-h-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {view === "welcome" && <WelcomeTabActions />}
            {view === "issues" ? (
              <Suspense fallback={viewFallback}>
                <IssuesView
                  onCreated={onCreated}
                  useWorktree={useWorktree}
                  onUseWorktreeChange={setUseWorktree}
                  onTargetProjectChange={setIssueProjectPath}
                />
              </Suspense>
            ) : view === "project" && store.selectedProject ? (
              <Suspense fallback={viewFallback}>
                <ProjectOverview key={store.selectedProject} path={store.selectedProject} />
              </Suspense>
            ) : view === "projectSetup" && store.selectedProject ? (
              <Suspense fallback={viewFallback}>
                <RepoSetupView key={store.selectedProject} path={store.selectedProject} />
              </Suspense>
            ) : view === "agents" ? (
              <Suspense fallback={viewFallback}>
                <AgentDashboard />
              </Suspense>
            ) : view === "portfolio" ? (
              portfolioOn ? (
                <Suspense fallback={viewFallback}>
                  <PortfolioView />
                </Suspense>
              ) : null
            ) : view === "bots" ? (
              // Nothing until the switch is read on: off, AppShell sends the view back to the welcome screen.
              botsOn ? <Suspense fallback={viewFallback}><BotsView /></Suspense> : null
            ) : view === "cloud" ? (
              <Suspense fallback={viewFallback}>
                <CloudVmsView onOpenSettings={onOpenSettings} />
              </Suspense>
            ) : view === "plans" ? (
              <Suspense fallback={viewFallback}>
                <PlansView />
              </Suspense>
            ) : view === "automations" ? (
              <Suspense fallback={viewFallback}>
                <AutomationsView initialAutomationId={store.selectedAutomationId} organizationId={automationOrgId} />
              </Suspense>
            ) : view === "skills" ? (
              <Suspense fallback={viewFallback}>
                <SkillsView
                  key={`${store.skillsFilter?.projectPath ?? store.selectedProject ?? "home"}:${store.skillsFilter?.agent ?? "all"}`}
                  projectPath={store.skillsFilter?.projectPath ?? store.selectedProject}
                  initialAgent={store.skillsFilter?.agent ?? null}
                />
              </Suspense>
            ) : startScreen ? (
              <StartScreen onOpenSettings={onOpenSettings} hasCloud={hasCloudOrgs} />
            ) : view === "welcome" ? (
              <WelcomeScreen onOpenSettings={onOpenSettings} />
            ) : (
              <Suspense fallback={viewFallback}>
                <NewSessionView onCreated={onCreated} useWorktree={useWorktree} onUseWorktreeChange={setUseWorktree} />
              </Suspense>
            )}
          </div>
          {checkoutEditorId && hasCheckoutEditors ? <Suspense fallback={null}><EditorSplit sessionId={checkoutEditorId} active /></Suspense> : null}
        </section>
      </main>
      <PanelPresence side="right" open={rightPanelOpen}>
      {rightPanelOpen && cwd && project && (
        <Suspense fallback={null}>
          <RightPanel
            key={cwd}
            cwd={cwd}
            isGit={project.kind !== "folder"}
            branch={workspace?.branch}
            workingTree
            rootName={project.name}
            labelMode={labelMode}
            workspace={workspace?.managed && !workspace.isMain ? { projectPath: project.path, name: workspace.name } : undefined}
            onClose={view === "new" ? onCloseNewSessionPanel : undefined}
          />
        </Suspense>
      )}
      </PanelPresence>
      {underDialog && <Suspense fallback={null}><NewSessionDialog onClose={closeNewSession} onCreated={onCreated} /></Suspense>}
    </>
  );
}

/**
 * Mounts lazy dialog hosts only when their store has an active request so
 * cold boot never fetches, parses, or evaluates closed modal chunks.
 */
function AppShellDialogHosts() {
  const dialogs = useDialogs();
  const { dialog: sectionDialog } = useLocalSections();
  const linkRequest = useLinkSessionRequest();
  const imageViewer = useImageViewer();
  const projectStart = useProjectStartDialog();
  const account = useAccount();
  const shareTarget = useShareTarget();
  const schedulesTarget = useSchedulesTarget();
  const antigravityTarget = useAntigravitySignInTarget();
  const newCloudWorkspace = useNewCloudWorkspaceDialog();
  const signInLinkOpen = !!account.pasteLink && account.status.state === "signing-in";

  // `SessionDialogs` holds the dialogs about tabs and about sections too: one that is not named here never opens.
  const sessionDialogsOpen = !!(
    dialogs.renameSession || dialogs.moveToProject || dialogs.linkIssue || dialogs.linkPr ||
    dialogs.renameTab || dialogs.closeTabs || dialogs.agentHandoff ||
    sectionDialog
  );

  return (
    <>
      <Suspense fallback={null}>
        {dialogs.bypass && <BypassDialog />}
        {sessionDialogsOpen && <SessionDialogs />}
        {linkRequest && <LinkSessionDialog />}
        {imageViewer && <ImageViewerHost />}
        {shareTarget && <CloudShareDialogHost />}
        <CloudWorkspaceLinkHost />
        <CloudEditorOpenHost />
        {schedulesTarget && <CloudSchedulesDialogHost />}
      </Suspense>
      <Suspense fallback={null}>
        {antigravityTarget && <CloudAntigravitySignInDialogHost />}
        <ShareSessionDialogHost />
        {signInLinkOpen && <SignInLinkDialog />}
        <GuestSessionHost />
        {newCloudWorkspace.open && <NewCloudWorkspaceDialogHost />}
        {dialogs.workspaceRemove && <WorkspaceRemoveDialog />}
        {dialogs.workspaceRestore && <WorkspaceRestoreDialog />}
        {dialogs.worktreeCleanup && <WorktreeCleanupDialog />}
        {projectStart && <ProjectStartDialogHost />}
        <PairPhoneDialogHost />
        <MachineApprovalHost />
      </Suspense>
    </>
  );
}

function GatedSimulatorFloatingDock() {
  const { floating } = useSimulator();
  if (!floating.open || !floating.primary) return null;
  return (
    <Suspense fallback={null}>
      <SimulatorFloatingDock />
    </Suspense>
  );
}

/** "No setting matches that link": a terminalx://settings link named a row this app has not got (PRO-127). */
function UnknownSettingLinkToast() {
  const notice = useUnknownSettingLink();
  if (!notice) return null;
  return <CornerNotice compact label={notice.message} icon={AlertCircle} tone="attention" title={notice.message} />;
}
