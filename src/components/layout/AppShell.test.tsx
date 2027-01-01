vi.mock("@/lib/dataPrivacy", () => ({
  getDataPrivacy: () => ({ enabled: false, managed: false, ready: true }),
  PRIVACY_MESSAGE: "Turned off by data privacy mode",
  bootDataPrivacy: () => Promise.resolve(),
  privacyEnabled: () => false,
  privacyBlocksCommand: () => false,
  subscribeDataPrivacy: () => () => {},
  useDataPrivacy: () => ({ enabled: false, managed: false, ready: true }),
}));
import "@testing-library/dom";
import { cloneElement, isValidElement, useLayoutEffect, type ComponentProps, type ReactElement, type ReactNode } from "react";
import type { Project } from "@/types/session";
import type { PairedDevice } from "@/types/pairing";
import { device } from "@/components/pairing/pairingFixtures.test-utils";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { announceProjectAdded, requestProjectSettings } from "@/lib/projectAdded";

// The native side of setting links (PRO-127), through the one link router (PRO-130): the links
// `desktop_link_take` hands out once, and the ping a link arriving while the app runs sends. Every other
// command fails as it does outside the app.
const native = vi.hoisted(() => ({
  pending: [] as unknown[],
  listeners: new Map<string, Set<() => void>>(),
  update: null as { id: string; version: string } | null,
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(async (command: string) => {
    if (command === "desktop_link_take") return native.pending.splice(0).map((link) => ({ kind: "settings", ...(link as object) }));
    if (command === "app_update_check") return native.update;
    throw new Error(`${command} is not available in this test`);
  }),
}));
vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/event")>()),
  listen: vi.fn(async (event: string, handler: () => void) => {
    const set = native.listeners.get(event) ?? new Set();
    set.add(handler);
    native.listeners.set(event, set);
    return () => set.delete(handler);
  }),
}));
const pingSettingsLink = () => { for (const handler of native.listeners.get("desktop_link_requested") ?? []) handler(); };
// Where the app was left is the last-view tests' (lastView.test.ts); this shell starts where each test puts it.
vi.mock("@/lib/lastView", () => ({ bootLastView: vi.fn(), savedPanelTab: () => null, savePanelTab: vi.fn(), resetLastView: vi.fn() }));

// Both stand in `SessionDialogs`: with it on screen, this mark is too.
vi.mock("@/components/session/LocalSectionDialogs", () => ({ LocalSectionDialogs: () => <div data-testid="session-dialogs" /> }));
vi.mock("@/components/session/TabDialogs", () => ({ TabDialogs: () => null }));
vi.mock("@/components/cloud/CloudWorkspaceLinkHost", () => ({ CloudWorkspaceLinkHost: () => null }));
vi.mock("@/components/session/GuestSession", () => ({ GuestSessionHost: () => null }));
vi.mock("@/components/session/ShareSessionDialog", () => ({ ShareSessionDialogHost: () => null }));

const { sessionStore } = vi.hoisted(() => ({
  sessionStore: {
    loaded: true,
    projects: [{ path: "/repo", name: "Raccoon" }] as Project[],
    lastProject: "/repo" as string | null,
    sessions: [],
    harnesses: [],
    selectedSessionId: null,
    selectedAutomationId: null as string | null,
    selectedCloudWorkspace: null as string | null,
    view: "new" as "home" | "welcome" | "new" | "issues" | "agents" | "portfolio" | "automations" | "skills" | "cloud",
    showArchived: false,
    selectedProject: "/repo" as string | null,
    workspaces: {
      "/repo": [
        {
          path: "/outside/feature",
          name: "feature",
          branch: "feature/panel",
          head: "abc123",
          isMain: false,
          managed: false,
          uncommitted: 1,
          additions: 3,
          deletions: 1,
          unpushed: 0,
          ahead: 0,
          behind: 0,
        },
      ],
    },
    workspacesLoading: {},
    newSessionChat: false,
    newSessionPreset: { projectPath: "/repo", cwd: "/outside/feature" } as { projectPath: string; cwd: string | null } | null,
  },
}));

vi.mock("@/lib/sessionListNotice", () => ({ showSessionListNotice: vi.fn(async () => {}) }));
vi.mock("@/lib/sessions", () => ({
  updateProject: scriptSettings.update,
  bootSessions: vi.fn(),
  openHome: vi.fn(() => { sessionStore.view = "home"; sessionStore.selectedSessionId = null; }),
  openAgents: vi.fn(),
  openPortfolio: vi.fn(),
  openAutomations: vi.fn(),
  openIssues: vi.fn(),
  openSkills: vi.fn(),
  selectSession: vi.fn(),
  startIdleArchive: vi.fn(),
  useSessionStore: () => sessionStore,
  getSessionStore: () => sessionStore,
  subscribeSessionStore: () => () => {},
  archiveSession: machineSessions.archiveLocal,
}));
// The latest handler registered for each shortcut, so a test can press one.
const shortcuts = vi.hoisted(() => new Map<string, () => void>());
vi.mock("@/lib/hotkeys", () => ({
  hasEscapeOverlay: () => false,
  keycaps: () => [],
  openOverlays: () => [],
  useHotkey: vi.fn(),
  useShortcut: (id: string, handler: () => void) => void shortcuts.set(id, handler),
  useShortcutKeys: () => [],
  useShortcutKeycaps: () => () => [],
}));
// PRO-362: whether runs are on, and the run each session leads, as the Run view shortcut reads them.
const runShortcut = vi.hoisted(() => ({ orchestratorRuns: false, bots: false, portfolio: false, runs: {} as Record<string, unknown>, showRunView: vi.fn() }));
vi.mock("@/lib/experimentalSettings", () => ({ getExperimentalSettings: () => ({ orchestratorRuns: runShortcut.orchestratorRuns, bots: runShortcut.bots, portfolio: runShortcut.portfolio }), useExperimentalSettings: () => ({ orchestratorRuns: runShortcut.orchestratorRuns, bots: runShortcut.bots, portfolio: runShortcut.portfolio }) }));
// PRO-466: the bots' store is booted only while Settings → Bots is on.
const botStore = vi.hoisted(() => ({ bootBots: vi.fn(async () => {}), shutBots: vi.fn(), listed: [] as { id: string }[] }));
vi.mock("@/lib/bots", () => ({ bootBots: botStore.bootBots, shutBots: botStore.shutBots, useBotStore: () => ({ bots: botStore.listed }) }));
// PRO-468: a bot's view, with the chat it shows.
vi.mock("@/components/bots/BotView", () => ({ BotView: ({ botId, chatId }: { botId: string; chatId: string | null }) => <main data-testid="bot-view" data-bot={botId} data-chat={chatId ?? ""} /> }));
// PRO-345, PRO-360: every paired machine stays attached while the window is open.
const machineConnections = vi.hoisted(() => ({ stop: vi.fn(), start: vi.fn() }));
vi.mock("@/lib/machineConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/machineConnections")>()),
  startMachineConnections: () => (machineConnections.start(), machineConnections.stop),
}));
// PRO-346: Archive on a machine session goes to the machine.
const machineSessions = vi.hoisted(() => ({ update: vi.fn(async () => undefined), archiveLocal: vi.fn(async () => undefined) }));
// The machine sessions' store is the views' business, not the shell's: kept out of these tests.
vi.mock("@/lib/machineDashboard", () => ({}));
vi.mock("@/lib/machineCatalog", () => ({ updateMachineSession: machineSessions.update, findMachineSession: () => null }));
vi.mock("@/components/machines/MachineMain", () => ({ MachineMain: ({ machineKey }: { machineKey: string }) => <main data-testid="machine-main" data-key={machineKey} /> }));
vi.mock("@/components/machines/MachineSessionHost", () => ({ MachineSessionHost: ({ sessionKey }: { sessionKey: string }) => <div data-testid="machine-session" data-key={sessionKey} /> }));
vi.mock("@/components/session/CloudSessionHost", () => ({ CloudSessionHost: ({ sessionKey }: { sessionKey: string }) => <div data-testid="cloud-session" data-key={sessionKey} /> }));
vi.mock("@/components/cloud/CloudWorkspaceMain", () => ({ CloudWorkspaceMain: ({ workspaceKey }: { workspaceKey: string }) => <main data-testid="cloud-workspace-main" data-key={workspaceKey} /> }));
vi.mock("@/components/cloud/CloudVmsView", () => ({ CloudVmsView: () => <div data-testid="cloud-vms-view" /> }));
vi.mock("@/components/portfolio/PortfolioView", () => ({
  default: () => <div data-testid="portfolio-view-stub" />,
  PortfolioView: () => <div data-testid="portfolio-view-stub" />,
}));
vi.mock("@/lib/orchestration", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/orchestration")>()),
  showRunView: runShortcut.showRunView,
  useRun: (sessionId: string | undefined, enabled = true) => (enabled && sessionId ? runShortcut.runs[sessionId] ?? null : undefined),
}));
// The status bar setting (Settings → General → Status bar), as the status store holds it.
const statusBarSetting = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    visible: true,
    listeners,
    set(visible: boolean) { this.visible = visible; for (const listener of listeners) listener(); },
  };
});
vi.mock("@/lib/status", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => { statusBarSetting.listeners.add(listener); return () => { statusBarSetting.listeners.delete(listener); }; };
  const useVisible = () => useSyncExternalStore(subscribe, () => statusBarSetting.visible);
  return {
    bootStatus: vi.fn(),
    useStatus: () => ({ settings: { visible: useVisible() } }),
    useStatusSelector: (selector: (s: { settings: { visible: boolean } }) => unknown) => selector({ settings: { visible: useVisible() } }),
  };
});
vi.mock("@/components/layout/StatusBar", () => ({
  StatusBar: ({ onOpenAgentSettings, onOpenUsageDetails }: { onOpenAgentSettings: () => void; onOpenUsageDetails: () => void }) => (
    <><button type="button" onClick={onOpenAgentSettings}>Agent settings</button><button type="button" onClick={onOpenUsageDetails}>Open usage</button></>
  ),
}));
vi.mock("@/lib/agentEvents", () => ({ applyEvent: vi.fn(), subscribeAgentEvents: vi.fn() }));
const mirrorApi = vi.hoisted(() => ({
  cliToolStatus: vi.fn().mockRejectedValue(new Error("CLI unavailable in test")),
  cloudMirrorStatus: vi.fn(),
  cloudMirrorClaimOwner: vi.fn(),
  cloudAgentPurgeWorkspace: vi.fn().mockResolvedValue({ removed: true, unsentCommands: 0, cachedTabs: 0 }),
}));
// The machine approval host (PRO-342) reads the machine host on mount; with no
// `invoke` here that read fails, and the store reports it with the real errorMessage.
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  agent: { send: vi.fn() },
  api: mirrorApi,
  errorMessage: (await importOriginal<typeof import("@/lib/api")>()).errorMessage,
}));
const { bootCloudSessions, archiveCloudSessionByKey } = vi.hoisted(() => ({ bootCloudSessions: vi.fn(), archiveCloudSessionByKey: vi.fn(async () => undefined) }));
vi.mock("@/lib/cloudSessions", () => ({ bootCloudSessions, archiveCloudSessionByKey }));
// The workspace connections other surfaces open; a test announces one as the connection layer would.
const connectedListeners = vi.hoisted(() => new Set<(target: { orgId: string; workspaceId: string }, client: unknown) => (() => void) | void>());
vi.mock("@/lib/cloudConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cloudConnections")>()),
  onCloudConnected: (listener: (target: { orgId: string; workspaceId: string }, client: unknown) => (() => void) | void) => {
    connectedListeners.add(listener);
    return () => connectedListeners.delete(listener);
  },
}));
const agentSettingsRequests = vi.hoisted(() => new Set<() => void>());
vi.mock("@/lib/models", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/models")>()),
  loadModels: vi.fn(),
  onAgentSettingsRequest: (listener: () => void) => {
    agentSettingsRequests.add(listener);
    return () => agentSettingsRequests.delete(listener);
  },
}));
// It reads every store there is, and says nothing on this page by itself.
vi.mock("@/lib/desk", () => ({ DeskKeeper: () => null }));
vi.mock("@/lib/automations", () => ({ bootAutomations: vi.fn() }));
vi.mock("@/lib/account", () => {
  const account = { status: { state: "signed-out" }, ready: true, busy: false };
  return {
    bootAccount: vi.fn(),
    getAccount: () => account,
    useAccount: () => account,
    subscribeAccount: () => () => {},
    closePasteLink: vi.fn(),
    pasteSignInLink: vi.fn(),
  };
});
vi.mock("@/lib/desktopInbox", () => ({ bootDesktopInbox: vi.fn() }));
vi.mock("@/lib/cloudCatalog", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/cloudCatalog")>()), bootCloudCatalog: vi.fn() }));
vi.mock("@/lib/cloudPresence", () => ({ bootCloudPresence: vi.fn() }));
vi.mock("@/components/layout/WorkspaceReassignedNotices", () => ({ WorkspaceReassignedNotices: () => null }));
vi.mock("@/lib/cloudSelection", () => ({ bootCloudSelection: vi.fn() }));
vi.mock("@/lib/cloudWorkClaims", () => ({ bootCloudWorkClaims: vi.fn() }));
const pairing = vi.hoisted(() => ({ devices: [] as PairedDevice[] }));
vi.mock("@/lib/pairing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/pairing")>();
  return {
    ...actual,
    bootPairing: vi.fn(),
    usePairing: () => {
      const state = actual.usePairing();
      return { ...state, status: { ...state.status, devices: pairing.devices } };
    },
  };
});
vi.mock("@/lib/notify", () => ({ startNotifications: vi.fn(), notePipelinesWaiting: vi.fn() }));
vi.mock("@/lib/tabViews", () => ({ subscribeTabPty: vi.fn() }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children?: unknown }) => children,
  KbdGroup: () => null,
  WithTooltip: ({ label, children }: { label?: string; children: ReactNode }) =>
    isValidElement(children) && label ? cloneElement(children as ReactElement<{ "data-tooltip"?: string }>, { "data-tooltip": label }) : children,
}));
vi.mock("@/components/layout/Sidebar", () => ({
  Sidebar: ({ onToggle, onOpenSettings, onOpenHome }: { onToggle: () => void; onOpenSettings: () => void; onOpenHome: () => void }) => (
    <div data-sidebar="" data-testid="sidebar" className="after:bg-hairline">
      <button type="button" onClick={onToggle}>Hide sidebar</button>
      <button type="button" onClick={onOpenHome}>Home</button>
      <button type="button" onClick={onOpenSettings}>Open settings</button>
    </div>
  ),
}));
vi.mock("@/components/session/NewSessionView", () => ({ NewSessionView: () => <div data-testid="new-session" /> }));
vi.mock("@/components/start/WelcomeScreen", () => ({ WelcomeScreen: () => <div data-testid="welcome" /> }));
vi.mock("@/components/start/StartScreen", () => ({
  StartScreen: ({ onOpenSettings }: { onOpenSettings: (tab?: string) => void }) => (
    <div data-testid="start-screen">
      <button type="button" onClick={() => onOpenSettings("agents")}>Agent settings from start</button>
    </div>
  ),
}));
vi.mock("@/components/start/ProjectStartDialogs", () => ({ ProjectStartDialogHost: () => null }));
vi.mock("@/components/issues/IssuesView", () => ({
  IssuesView: ({ onTargetProjectChange }: { onTargetProjectChange?: (path: string | null) => void }) => (
    <div data-testid="issues">
      <button type="button" onClick={() => onTargetProjectChange?.("/repo")}>Select issue project</button>
    </div>
  ),
}));
vi.mock("@/components/dashboard/AgentDashboard", () => ({ AgentDashboard: () => <div data-testid="agents" /> }));
vi.mock("@/components/automations/AutomationsView", () => ({
  AutomationsView: ({ initialAutomationId }: { initialAutomationId?: string | null }) => (
    <div data-testid="automations" data-automation-id={initialAutomationId ?? ""} />
  ),
}));
vi.mock("@/components/skills/SkillsView", () => ({ SkillsView: () => <div data-testid="skills" /> }));
vi.mock("@/components/session/SessionView", () => ({ SessionView: () => <div data-testid="session" /> }));
vi.mock("@/components/editor/EditorSplit", () => ({ EditorSplit: ({ sessionId }: { sessionId: string }) => <div data-testid="editor-split" data-session-id={sessionId} /> }));
vi.mock("@/components/layout/RightPanel", () => ({
  RightPanel: ({ cwd, branch, onClose }: { cwd: string; branch?: string | null; onClose?: () => void }) => (
    <div data-testid="right-panel" data-cwd={cwd} data-branch={branch ?? ""}>
      {onClose && <button type="button" onClick={onClose}>Close panel</button>}
    </div>
  ),
}));
const scriptSettings = vi.hoisted(() => ({ real: false, blank: false, update: vi.fn(), step: vi.fn(), setup: "npm ci", archive: "" }));
vi.mock("@/lib/sessionNavigation", () => ({ stepVisibleSession: scriptSettings.step, stepAttentionSession: vi.fn() }));
vi.mock("@/lib/configuration", () => ({ configuration: {
  files: async () => [], watch: async () => () => {},
  resolve: async () => ({ values: {
    setupScript: { value: scriptSettings.setup, source: "user" },
    archiveScript: { value: scriptSettings.archive, source: "user" },
  }, warnings: [], registry: [], trust: null }),
} }));
vi.mock("@/components/settings/AccountTab", () => ({ AccountTab: () => <div>Account settings</div> }));
vi.mock("@/components/settings/EnvironmentSettings", () => ({ EnvironmentTable: () => null }));
vi.mock("@/lib/workspaceSetup", () => ({ useWorkspaceSetups: () => ({ runs: [] }) }));
vi.mock("@/components/settings/SettingsPage", () => ({
  SettingsPage: (props: ComponentProps<typeof RealSettingsPage>) => scriptSettings.real
    ? <RealSettingsPage {...props} /> : <StubSettingsPage {...props} />,
}));
const StubSettingsPage = ({ onBack, initialTab, initialProjectPath, openRequest, onDrawn }: { onBack: () => void; initialTab?: unknown; initialProjectPath?: string; openRequest?: number; onDrawn?: (drawn: boolean) => void }) => {
  useLayoutEffect(() => {
    if (scriptSettings.blank) return;
    onDrawn?.(true);
    return () => onDrawn?.(false);
  }, [onDrawn]);
  return (
    <div data-testid="settings-page" data-initial-tab={typeof initialTab === "string" ? initialTab : "not-a-section"} data-project-path={initialProjectPath ?? ""} data-open-request={openRequest}>
      <button type="button" onClick={onBack}>Back to previous page</button>
    </div>
  );
};
vi.mock("@/components/command/CommandPalette", () => ({
  CommandPalette: ({ onOpenSettings }: { onOpenSettings: (tab?: string) => void }) => (
    <button type="button" onClick={() => onOpenSettings("appearance")}>Open Appearance settings</button>
  ),
}));
vi.mock("@/components/ui/StarReminder", () => ({
  StarReminder: () => <div data-testid="star-reminder" />,
  StarReminderSlot: ({ fallback }: { fallback?: boolean }) => <div data-testid="star-reminder-slot" data-fallback={String(!!fallback)} />,
}));
vi.mock("@/components/ui/Toasts", () => ({ Toasts: () => null }));
vi.mock("@/components/session/BypassDialog", () => ({ BypassDialog: () => null }));
vi.mock("@/components/session/WorkspaceRemoveDialog", () => ({ WorkspaceRemoveDialog: () => null }));
vi.mock("@/components/cleanup/WorktreeCleanupDialog", () => ({ WorktreeCleanupDialog: () => null }));
vi.mock("@/components/cleanup/CleanupIndicator", () => ({
  CleanupIndicator: ({ onOpenStorage }: { onOpenStorage: () => void }) => (
    <button type="button" onClick={onOpenStorage}>Show the leftover clean-up</button>
  ),
}));

// Load the real Settings fixture during test setup, not inside the first lazy
// navigation assertion (which otherwise includes its entire module import time).
const { SettingsPage: RealSettingsPage } = await vi.importActual<typeof import("@/components/settings/SettingsPage")>("@/components/settings/SettingsPage");
const { AppShell } = await import("./AppShell");
const { closeAllEditors, openSplitFile } = await import("@/lib/editors");
const { claimCloudMirrorOwner, cloudMirrorState, resetCloudMirrors } = await import("@/lib/cloudMirror");
const { forgetSettingToasts, getSettingToasts } = await import("@/lib/settingsToasts");
const { openSettingRow, openStatsSettings } = await import("@/lib/settingsLinks");
const { dismissUnknownSettingLink } = await import("@/lib/settingsDeepLink");
const dialogs = await import("@/lib/dialogs");
const { closeSectionDialog, openSectionDialog } = await import("@/lib/localSections");

beforeEach(() => {
  statusBarSetting.visible = true;
  pairing.devices = [];
  scriptSettings.real = false;
  scriptSettings.step.mockClear();
  scriptSettings.update.mockReset();
  sessionStore.projects = [{ path: "/repo", name: "Raccoon" }];
  sessionStore.lastProject = "/repo";
  sessionStore.selectedProject = "/repo";
  sessionStore.newSessionChat = false;
  sessionStore.newSessionPreset = { projectPath: "/repo", cwd: "/outside/feature" };
  sessionStore.selectedSessionId = null;
  sessionStore.selectedAutomationId = null;
  sessionStore.selectedCloudWorkspace = null;
  sessionStore.view = "new";
  machineConnections.start.mockClear();
  machineConnections.stop.mockClear();
  setPrefs({ sidebarOpen: true, panelOpen: true, lastProject: "/repo", useWorktree: true });
});

afterEach(async () => {
  cleanup();
  native.pending = [];
  native.listeners.clear();
  native.update = null;
  forgetSettingToasts();
  dismissUnknownSettingLink();
  await closeAllEditors("checkout:/outside/feature");
});

describe("a paired machine in the main slot (PRO-345)", () => {
  it("keeps machines attached while the window is open and shows the selected machine's view", async () => {
    sessionStore.selectedCloudWorkspace = "machine:m1";
    sessionStore.view = "welcome";
    const { unmount } = render(<AppShell />);
    expect((await screen.findByTestId("machine-main")).getAttribute("data-key")).toBe("machine:m1");
    expect(screen.queryByTestId("cloud-workspace-main")).toBeNull();
    expect(machineConnections.start).toHaveBeenCalledTimes(1);
    unmount();
    expect(machineConnections.stop).toHaveBeenCalledTimes(1);
  });

  it("still shows a cloud workspace in the same slot", async () => {
    sessionStore.selectedCloudWorkspace = "cloud:org:w1";
    sessionStore.view = "welcome";
    render(<AppShell />);
    expect((await screen.findByTestId("cloud-workspace-main")).getAttribute("data-key")).toBe("cloud:org:w1");
  });
});

describe("machine sessions (PRO-346)", () => {
  afterEach(() => {
    sessionStore.selectedSessionId = null;
    machineSessions.update.mockClear();
    machineSessions.archiveLocal.mockClear();
  });

  it("opens a machine session as a session, not the machine's workspace view (PRO-347)", async () => {
    sessionStore.selectedSessionId = "machine:m1:P1:s1" as never;
    render(<AppShell />);
    expect((await screen.findByTestId("machine-session")).getAttribute("data-key")).toBe("machine:m1:P1:s1");
    expect(screen.queryByTestId("machine-main")).toBeNull();
  });

  it.each([
    ["a local session", "5d3f0a8e-4b1c-4f7e-9a2d-1c6b8e0f2a91", "local"],
    ["a machine session", "machine:m1:P1:s1", "machine"],
    ["a cloud session", "cloud:org:w1:s1", "none"],
    ["a machine's project", "machine:m1:P1", "none"],
  ])("archive %s where it lives, never a machine key on this Mac", (_name, key, where) => {
    sessionStore.selectedSessionId = key as never;
    render(<AppShell />);
    act(() => shortcuts.get("session.archive")!());
    expect(machineSessions.archiveLocal.mock.calls).toEqual(where === "local" ? [[key, true]] : []);
    expect(machineSessions.update.mock.calls).toEqual(where === "machine" ? [[key, { archived: true }]] : []);
  });
});

it.each([
  ["cloud:org:w1:s1", "cloud-session"],
  ["machine:m1:P1:s1", "machine-session"],
])("shows local phone access while viewing %s with its right panel open", async (key, view) => {
  sessionStore.selectedSessionId = key as never;
  pairing.devices = [device({ connection: { transport: "relay", since: "2026-11-17T00:00:00Z" } })];
  render(<AppShell />);

  expect(await screen.findByTestId(view)).toBeTruthy();
  expect(getPrefs().panelOpen).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Device · 1 connected phone" }));
  const details = screen.getByRole("dialog", { name: "Device" });
  expect(details.textContent).toContain("Connected phones can see and drive sessions on this computer.");
  expect(screen.getByRole("button", { name: "Disconnect Priya's iPhone" })).toBeTruthy();
});

it("shows phone access for a local session unless one of its docks, which have the Device tab, is on screen", async () => {
  sessionStore.sessions = [{ id: "here", projectPath: "/repo", cwd: "/repo", title: "Here", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false, tabs: [] } as never];
  sessionStore.selectedSessionId = "here" as never;
  pairing.devices = [device({ connection: { transport: "relay", since: "2026-11-17T00:00:00Z" } })];
  try {
    // The right panel's dock can be hidden, and then its being open hides nothing here.
    act(() => setPrefs({ panelOpen: true, panelTerminalDock: false, terminalDrawerOpen: false }));
    render(<AppShell />);
    expect(await screen.findByRole("button", { name: "Device · 1 connected phone" })).toBeTruthy();
    act(() => setPrefs({ terminalDrawerOpen: true }));
    expect(screen.queryByRole("button", { name: "Device · 1 connected phone" })).toBeNull();
    act(() => setPrefs({ terminalDrawerOpen: false }));
    expect(screen.getByRole("button", { name: "Device · 1 connected phone" })).toBeTruthy();
    act(() => setPrefs({ panelTerminalDock: true }));
    expect(screen.queryByRole("button", { name: "Device · 1 connected phone" })).toBeNull();
  } finally {
    act(() => setPrefs({ terminalDrawerOpen: false, panelTerminalDock: true }));
    sessionStore.sessions = [];
  }
});

describe("the dialogs about sessions, tabs and sections", () => {
  const section = { id: "release", name: "Release", emoji: null, sessions: [] };
  const all: [string, () => void, () => void][] = [
    ["renaming a session", () => dialogs.openRenameSession("s"), dialogs.closeRenameSession],
    ["moving a chat to a project", () => dialogs.openMoveToProject("s"), dialogs.closeMoveToProject],
    ["linking an issue", () => dialogs.openLinkIssue("s"), dialogs.closeLinkIssue],
    ["linking a pull request", () => dialogs.openLinkPr("s"), dialogs.closeLinkPr],
    ["renaming a tab", () => dialogs.openRenameTab("s", "agent:t"), dialogs.closeRenameTab],
    ["closing several tabs", () => dialogs.openCloseTabs("s", "all", null), dialogs.closeCloseTabs],
    ["handing a chat to another agent", () => dialogs.openAgentHandoff({ id: "s" } as never, { id: "t" } as never, "codex"), dialogs.closeAgentHandoff],
    ["making a section", () => openSectionDialog({ kind: "create" }), closeSectionDialog],
    ["renaming a section", () => openSectionDialog({ kind: "rename", section: section as never }), closeSectionDialog],
    ["deleting a section", () => openSectionDialog({ kind: "delete", section: section as never }), closeSectionDialog],
  ];
  it.each(all)("are there for %s, and gone after it", async (_name, open, close) => {
    render(<AppShell />);
    expect(screen.queryByTestId("session-dialogs")).toBeNull();
    act(open);
    try { expect(await screen.findByTestId("session-dialogs", {}, { timeout: 4_000 })).toBeTruthy(); }
    finally { act(close); }
    expect(screen.queryByTestId("session-dialogs")).toBeNull();
  });
});

describe("new-session right panel", () => {
  it("opens a project-less composer with no projects and no project panel", () => {
    sessionStore.projects = [];
    sessionStore.newSessionChat = true;
    sessionStore.newSessionPreset = null;
    render(<AppShell />);
    expect(screen.getByTestId("new-session")).toBeTruthy();
    expect(screen.queryByTestId("start-screen")).toBeNull();
    expect(screen.queryByTestId("right-panel")).toBeNull();
  });

  it("keeps the right panel closed on entry even when prefs.panelOpen is true", () => {
    setPrefs({ panelOpen: true });
    render(<AppShell />);

    expect(screen.getByTestId("new-session")).toBeTruthy();
    expect(screen.queryByTestId("right-panel")).toBeNull();
    const toggle = screen.getByRole("button", { name: "Show panel" });
    expect(toggle.getAttribute("data-tooltip")).toBe("Show panel");
    expect(getPrefs().panelOpen).toBe(true);
  });

  it("opens the preset checkout panel only when toggled on New session without mutating prefs.panelOpen", async () => {
    setPrefs({ panelOpen: true });
    render(<AppShell />);

    const toggle = screen.getByRole("button", { name: "Show panel" });
    expect(screen.queryByTestId("right-panel")).toBeNull();
    expect(toggle.getAttribute("data-tooltip")).toBe("Show panel");

    fireEvent.click(toggle);
    const panel = await screen.findByTestId("right-panel");
    expect(panel.getAttribute("data-cwd")).toBe("/outside/feature");
    expect(panel.getAttribute("data-branch")).toBe("feature/panel");
    // The open panel's own header has the toggle now: the header's folds away rather than show a second one.
    expect(screen.queryByRole("button", { name: "Show panel" })).toBeNull();
    expect(screen.getByTestId("header-panel-toggle-slot").getAttribute("data-state")).toBe("folded");
    expect(getPrefs().panelOpen).toBe(true);

    // Closing via the panel's own close button closes the New Session panel without changing prefs.panelOpen.
    fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
    await waitFor(() => expect(screen.queryByTestId("right-panel")).toBeNull());
    expect(screen.getByRole("button", { name: "Show panel" }).getAttribute("data-tooltip")).toBe("Show panel");
    expect(getPrefs().panelOpen).toBe(true);

    // The keyboard shortcut also toggles the local New Session panel state without touching prefs.panelOpen.
    act(() => shortcuts.get("app.togglePanel")!());
    await screen.findByTestId("right-panel");
    expect(getPrefs().panelOpen).toBe(true);

    act(() => shortcuts.get("app.togglePanel")!());
    await waitFor(() => expect(screen.queryByTestId("right-panel")).toBeNull());
    expect(getPrefs().panelOpen).toBe(true);
  });

  it("starts closed again after leaving and re-entering New session while preserving prefs.panelOpen for active sessions", async () => {
    const activeSession = { id: "sess-1", projectPath: "/repo", cwd: "/repo", title: "Active", tabs: [], activeTab: null };
    sessionStore.sessions = [activeSession as never];
    setPrefs({ panelOpen: true });
    try {
      const { rerender } = render(<AppShell />);
      expect(screen.queryByTestId("right-panel")).toBeNull();

      // Explicitly open the panel on New session.
      fireEvent.click(screen.getByRole("button", { name: "Show panel" }));
      await screen.findByTestId("right-panel");
      expect(getPrefs().panelOpen).toBe(true);

      // Leave New session for an active session: prefs.panelOpen remains true.
      sessionStore.selectedSessionId = activeSession.id as never;
      rerender(<AppShell />);
      expect(await screen.findByTestId("session")).toBeTruthy();
      expect(getPrefs().panelOpen).toBe(true);

      // Return to New session: panel starts closed again even though prefs.panelOpen is still true.
      sessionStore.selectedSessionId = null;
      sessionStore.view = "new";
      rerender(<AppShell />);
      expect(screen.getByTestId("new-session")).toBeTruthy();
      expect(screen.queryByTestId("right-panel")).toBeNull();
      expect(screen.getByRole("button", { name: "Show panel" }).getAttribute("data-tooltip")).toBe("Show panel");
      expect(getPrefs().panelOpen).toBe(true);
    } finally {
      sessionStore.sessions = [];
      sessionStore.selectedSessionId = null;
    }
  });

  it("keeps prefs.panelOpen driving the right panel on the Issues view", async () => {
    sessionStore.view = "issues";
    setPrefs({ panelOpen: true });
    render(<AppShell />);

    fireEvent.click(await screen.findByRole("button", { name: "Select issue project" }));
    const panel = await screen.findByTestId("right-panel");
    expect(panel.getAttribute("data-cwd")).toBe("/repo");
    // Open, the panel's own header holds the toggle; the header's is gone.
    expect(screen.queryByRole("button", { name: "Show panel" })).toBeNull();

    act(() => shortcuts.get("app.togglePanel")!());
    await waitFor(() => expect(screen.queryByTestId("right-panel")).toBeNull());
    expect(getPrefs().panelOpen).toBe(false);
    expect(screen.getByRole("button", { name: "Show panel" }).getAttribute("data-tooltip")).toBe("Show panel");
  });

  it("ends the new-session header with Show panel, the same 28px button as a session header's, padded like one", () => {
    render(<AppShell />);
    const toggle = screen.getByRole("button", { name: "Show panel" });
    const header = toggle.closest("header")!;
    const slot = screen.getByTestId("header-panel-toggle-slot");
    expect(toggle.className).toContain("size-7");
    expect(toggle.className).toContain("rounded-md");
    expect(toggle.hasAttribute("aria-pressed")).toBe(false);
    // Last in the strip, but for the window's own buttons.
    const after = [...header.children].slice([...header.children].indexOf(slot) + 1);
    expect(after.every((child) => child.getAttribute("data-testid") === "window-controls")).toBe(true);
    // The same 8px each side as a session header, so Back and Forward sit still between the two views.
    expect(header.className).toContain("pl-2");
    expect(header.className).toContain("pr-2");
    expect(header.className).toContain("gap-1");
    expect(header.className).not.toContain("gap-1.5");
    expect(header.style.paddingLeft).toBe("8px");
  });

  it("hides the toggle and panel when there are no projects", () => {
    sessionStore.projects = [];
    sessionStore.lastProject = null;
    sessionStore.selectedProject = null;
    sessionStore.newSessionPreset = null;

    render(<AppShell />);

    expect(screen.queryByRole("button", { name: "Show panel" })).toBeNull();
    expect(screen.queryByTestId("right-panel")).toBeNull();
  });

  it("shows files opened from a pre-session workspace in the editor pane", async () => {
    render(<AppShell />);

    fireEvent.click(screen.getByRole("button", { name: "Show panel" }));
    await screen.findByTestId("right-panel");
    act(() => openSplitFile("checkout:/outside/feature", "/outside/feature", "README.md"));

    const editor = await screen.findByTestId("editor-split");
    expect(editor.getAttribute("data-session-id")).toBe("checkout:/outside/feature");
    expect(screen.getByTestId("right-panel").getAttribute("data-cwd")).toBe("/outside/feature");
  });
});

describe("start screen", () => {
  it("replaces the bare composer while there are no local projects", () => {
    sessionStore.projects = [];
    sessionStore.lastProject = null;
    sessionStore.selectedProject = null;
    sessionStore.newSessionPreset = null;
    render(<AppShell />);

    expect(screen.getByTestId("start-screen")).toBeTruthy();
    expect(screen.queryByTestId("new-session")).toBeNull();
  });

  it("gives way to the new-session view once a project exists", () => {
    sessionStore.projects = [];
    sessionStore.newSessionPreset = null;
    const { rerender } = render(<AppShell />);
    expect(screen.getByTestId("start-screen")).toBeTruthy();

    sessionStore.projects = [{ path: "/repo", name: "Raccoon" }];
    sessionStore.newSessionPreset = { projectPath: "/repo", cwd: null };
    rerender(<AppShell />);

    expect(screen.queryByTestId("start-screen")).toBeNull();
    expect(screen.getByTestId("new-session")).toBeTruthy();
  });

  it("waits for the projects to be read before offering to add the first one", () => {
    sessionStore.projects = [];
    sessionStore.loaded = false;
    try {
      render(<AppShell />);
      expect(screen.queryByTestId("start-screen")).toBeNull();
    } finally {
      sessionStore.loaded = true;
    }
  });

  it("says what became of a damaged session list once the list is read", async () => {
    const { bootSessions } = await import("@/lib/sessions");
    const { showSessionListNotice } = await import("@/lib/sessionListNotice");
    vi.mocked(showSessionListNotice).mockClear();
    let read!: () => void;
    vi.mocked(bootSessions).mockImplementationOnce(() => new Promise<void>((resolve) => { read = resolve; }));
    render(<AppShell />);
    await act(async () => {});
    expect(showSessionListNotice).not.toHaveBeenCalled();
    await act(async () => read());
    await waitFor(() => expect(showSessionListNotice).toHaveBeenCalledOnce());
  });

  it("says so when the chats cannot be listed at the start, and tries again when asked", async () => {
    const { bootSessions } = await import("@/lib/sessions");
    const { getErrorToasts, runErrorAction } = await import("@/lib/errorToasts");
    vi.mocked(bootSessions).mockRejectedValueOnce(new Error("the runtime did not answer"));
    sessionStore.loaded = false;
    try {
      render(<AppShell />);
      await waitFor(() => expect(getErrorToasts().map(({ title }) => title)).toContain("Couldn't list your chats"));
      const toast = getErrorToasts().find(({ title }) => title === "Couldn't list your chats")!;
      const before = vi.mocked(bootSessions).mock.calls.length;
      await act(async () => { await runErrorAction(toast.id, toast.actions![0]); });
      expect(vi.mocked(bootSessions).mock.calls.length).toBe(before + 1);
      expect(getErrorToasts().map(({ title }) => title)).not.toContain("Couldn't list your chats");
    } finally {
      sessionStore.loaded = true;
    }
  });

  it("is not shown over a cloud draft, which needs no local project", () => {
    sessionStore.projects = [];
    (sessionStore as { cloudSessionPreset?: unknown }).cloudSessionPreset = { projectKey: "cloud:org:github.com/acme/api" };
    try {
      render(<AppShell />);
      expect(screen.queryByTestId("start-screen")).toBeNull();
      expect(screen.getByTestId("new-session")).toBeTruthy();
    } finally {
      delete (sessionStore as { cloudSessionPreset?: unknown }).cloudSessionPreset;
    }
  });

  it("stays out of the other destinations", async () => {
    sessionStore.projects = [];
    sessionStore.view = "issues";
    render(<AppShell />);

    expect(screen.queryByTestId("start-screen")).toBeNull();
    expect(await screen.findByTestId("issues")).toBeTruthy();
  });

  it("opens Agent settings from its no-agent notice", async () => {
    sessionStore.projects = [];
    render(<AppShell />);

    fireEvent.click(screen.getByRole("button", { name: "Agent settings from start" }));
    expect((await screen.findByTestId("settings-page")).getAttribute("data-initial-tab")).toBe("agents");
  });

  it("opens Agent settings when the empty model picker asks for them (PRO-292)", async () => {
    render(<AppShell />);
    act(() => agentSettingsRequests.forEach((listener) => listener()));
    expect((await screen.findByTestId("settings-page")).getAttribute("data-initial-tab")).toBe("agents");
  });

  it("opens the added project's scripts from the Project added notice, and no project for other ways in (PRO-285)", async () => {
    render(<AppShell />);
    act(() => announceProjectAdded({ path: "/repo", name: "Raccoon" }));
    fireEvent.click(await screen.findByRole("button", { name: "Project settings" }));
    const page = await screen.findByTestId("settings-page");
    expect(page.getAttribute("data-initial-tab")).toBe("repositories.scripts");
    expect(page.getAttribute("data-project-path")).toBe("/repo");
    fireEvent.click(screen.getByRole("button", { name: "Back to previous page" }));
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
    expect((await screen.findByTestId("settings-page")).getAttribute("data-project-path")).toBe("");
  });
});

describe("automation navigation", () => {
  it("opens the requested automation in the dedicated detail surface without duplicating the Automations titlebar label", async () => {
    sessionStore.view = "automations";
    sessionStore.selectedAutomationId = "automation-99";

    const { container } = render(<AppShell />);

    expect((await screen.findByTestId("automations")).getAttribute("data-automation-id")).toBe("automation-99");
    expect(container.querySelector("header")?.textContent ?? "").not.toContain("Automations");
  });
});

describe("the bots' store (PRO-466)", () => {
  afterEach(() => {
    runShortcut.bots = false;
  });

  it("is not booted while Settings → Bots is off", () => {
    botStore.bootBots.mockClear();
    render(<AppShell />);
    expect(botStore.bootBots).not.toHaveBeenCalled();
  });

  it("is booted when the switch is on, and shut when it goes off", () => {
    botStore.bootBots.mockClear();
    runShortcut.bots = true;
    const { rerender } = render(<AppShell />);
    expect(botStore.bootBots).toHaveBeenCalledTimes(1);
    botStore.shutBots.mockClear();
    runShortcut.bots = false;
    rerender(<AppShell />);
    expect(botStore.shutBots).toHaveBeenCalledTimes(1);
    expect(botStore.bootBots).toHaveBeenCalledTimes(1);
  });
});

describe("a bot's view (PRO-468)", () => {
  const home = { id: "home", kind: "quick", projectPath: "/scratch/home", cwd: "/bots/b1", title: "Home chat", tabs: [], activeTab: null, bot: { id: "b1", home: true } };
  afterEach(() => {
    runShortcut.bots = false;
    botStore.listed = [];
    sessionStore.sessions = [];
    sessionStore.selectedSessionId = null;
    (sessionStore as { selectedBotId?: string | null }).selectedBotId = null;
    sessionStore.view = "new";
  });

  it("shows a selected chat of a listed bot in its bot's view", async () => {
    runShortcut.bots = true;
    botStore.listed = [{ id: "b1" }];
    sessionStore.sessions = [home as never];
    sessionStore.selectedSessionId = "home" as never;
    sessionStore.view = "welcome";
    render(<AppShell />);
    const bot = await screen.findByTestId("bot-view");
    expect(bot.getAttribute("data-bot")).toBe("b1");
    expect(bot.getAttribute("data-chat")).toBe("home");
    expect(screen.queryByTestId("session")).toBeNull();
  });

  it("renders BotView on the exact non-home child session selected from the bot sidebar tree", async () => {
    const slackChat = {
      id: "slack-1",
      kind: "quick",
      projectPath: "/scratch/slack-1",
      cwd: "/bots/b1",
      title: "Investigate deploy flake",
      tabs: [],
      activeTab: null,
      bot: { id: "b1" },
      botChannel: { kind: "slack", label: "#eng-ops", url: "https://slack.example/eng-ops" },
    };
    runShortcut.bots = true;
    botStore.listed = [{ id: "b1" }];
    sessionStore.sessions = [home as never, slackChat as never];
    sessionStore.selectedSessionId = "slack-1" as never;
    sessionStore.view = "welcome";
    render(<AppShell />);
    const bot = await screen.findByTestId("bot-view");
    expect(bot.getAttribute("data-bot")).toBe("b1");
    expect(bot.getAttribute("data-chat")).toBe("slack-1");
    expect(screen.queryByTestId("session")).toBeNull();
  });

  it("opens a bot's view on its home chat from openBot", async () => {
    runShortcut.bots = true;
    botStore.listed = [{ id: "b1" }];
    sessionStore.view = "bot" as never;
    (sessionStore as { selectedBotId?: string | null }).selectedBotId = "b1";
    render(<AppShell />);
    expect((await screen.findByTestId("bot-view")).getAttribute("data-chat")).toBe("");
  });

  it("shows the chat as an ordinary session while Bots is off, or when its bot is not listed", async () => {
    sessionStore.sessions = [home as never];
    sessionStore.selectedSessionId = "home" as never;
    sessionStore.view = "welcome";
    const { unmount } = render(<AppShell />);
    expect(screen.queryByTestId("bot-view")).toBeNull();
    expect(await screen.findByTestId("session")).toBeTruthy();
    unmount();
    runShortcut.bots = true;
    render(<AppShell />);
    expect(screen.queryByTestId("bot-view")).toBeNull();
    expect(await screen.findByTestId("session")).toBeTruthy();
  });
});

describe("the Run view shortcut (PRO-362)", () => {
  const lead = { id: "lead", projectPath: "/repo", cwd: "/repo", title: "Lead", tabs: [], activeTab: null };
  const show = (sessionId: string, runs: boolean, run: unknown) => {
    sessionStore.sessions = [lead as never];
    sessionStore.selectedSessionId = sessionId as never;
    sessionStore.view = "session" as never;
    runShortcut.orchestratorRuns = runs;
    runShortcut.runs = run ? { lead: run } : {};
    runShortcut.showRunView.mockReset();
    render(<AppShell />);
    act(() => shortcuts.get("app.runView")!());
  };
  afterEach(() => {
    sessionStore.sessions = [];
    runShortcut.orchestratorRuns = false;
    runShortcut.runs = {};
  });

  it("opens the open session's Run view when it leads a run", () => {
    show("lead", true, { id: "run-1", state: "running" });
    expect(runShortcut.showRunView).toHaveBeenCalledWith("lead", true);
  });

  it("opens the page that says how to start a run on a session that leads none (#1404)", () => {
    show("lead", true, null);
    expect(runShortcut.showRunView).toHaveBeenCalledWith("lead", true);
  });

  it("opens the run a bot's chat leads with that switch off, and nothing on a chat that leads none", () => {
    const chat = { ...lead, id: "bot-lead", kind: "quick", bot: { id: "b1" } };
    runShortcut.bots = true;
    botStore.listed = [{ id: "b1" }];
    const press = (run: unknown) => {
      sessionStore.sessions = [chat as never];
      sessionStore.selectedSessionId = "bot-lead" as never;
      sessionStore.view = "welcome";
      runShortcut.runs = { "bot-lead": run };
      runShortcut.showRunView.mockReset();
      render(<AppShell />);
      act(() => shortcuts.get("app.runView")!());
      cleanup();
    };
    try {
      press({ id: "run-1", state: "running" });
      expect(runShortcut.showRunView).toHaveBeenCalledWith("bot-lead", true);
      press(null);
      expect(runShortcut.showRunView).not.toHaveBeenCalled();
    } finally {
      runShortcut.bots = false;
      botStore.listed = [];
    }
  });

  it("does nothing while runs are off", () => {
    show("lead", false, { id: "run-1", state: "running" });
    expect(runShortcut.showRunView).not.toHaveBeenCalled();
    cleanup();
    show("lead", false, null);
    expect(runShortcut.showRunView).not.toHaveBeenCalled();
  });
});

describe("settings page navigation", () => {
  it("keeps the workspace mounted behind the Settings modal and restores interaction on close", async () => {
    sessionStore.view = "issues";
    const { container } = render(<AppShell />);

    expect(await screen.findByTestId("issues")).toBeTruthy();
    const workspace = container.querySelector("[data-workspace-shell]");
    expect(workspace?.getAttribute("aria-hidden")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open settings" }));

    expect(await screen.findByTestId("settings-page")).toBeTruthy();
    // Sidebar + inset sheet stay mounted behind the dimmed Settings modal, marked aria-hidden for accessibility.
    expect(screen.getByTestId("issues")).toBeTruthy();
    expect(workspace?.getAttribute("aria-hidden")).toBe("true");
    // Settings draws the window's buttons itself: the ones behind it are out of sight, and keep their room.
    const hidesButtons = "[&_[data-testid='window-controls']]:invisible";
    expect(workspace?.classList.contains(hidesButtons)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Back to previous page" }));
    expect(workspace?.classList.contains(hidesButtons)).toBe(false);

    expect(await screen.findByTestId("issues")).toBeTruthy();
    expect(screen.queryByTestId("settings-page")).toBeNull();
    expect(workspace?.getAttribute("aria-hidden")).toBeNull();
  });

  it("keeps the workspace's window buttons in sight until Settings draws its own", async () => {
    scriptSettings.blank = true;
    try {
      const { container } = render(<AppShell />);
      fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
      expect(await screen.findByTestId("settings-page")).toBeTruthy();
      expect(container.querySelector("[data-workspace-shell]")?.className).not.toContain("window-controls");
    } finally {
      scriptSettings.blank = false;
    }
  });

  // PRO-374: the general ways in open General (Account before, PRO-81); an action that names a section gets that section.
  const section = async () => (await screen.findByTestId("settings-page")).dataset.initialTab;
  const close = () => fireEvent.click(screen.getByRole("button", { name: "Back to previous page" }));
  const pressSettingsShortcut = () => act(() => shortcuts.get("app.settings")!());

  it("opens on General when the sidebar's button hands it the click's event", async () => {
    render(<AppShell />);
    // The mocked sidebar wires the button as `onClick={onOpenSettings}`, so the opener receives the event.
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
    expect(await section()).toBe("general");
  });

  it("opens on General from the Settings shortcut", async () => {
    render(<AppShell />);
    pressSettingsShortcut();
    expect(await section()).toBe("general");
  });

  it("opens the section an action asks for, and General again on the next general open", async () => {
    render(<AppShell />);
    fireEvent.click(await screen.findByRole("button", { name: "Agent settings" }));
    expect(await section()).toBe("agents");
    close();
    expect(screen.queryByTestId("settings-page")).toBeNull();

    // The section that was open last does not replace the default: the button…
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
    expect(await section()).toBe("general");
    close();

    // …and the shortcut, after another section was asked for by name.
    act(() => shortcuts.get("app.commandPalette")!());
    fireEvent.click(await screen.findByRole("button", { name: "Open Appearance settings" }));
    expect(await section()).toBe("appearance");
    close();
    pressSettingsShortcut();
    expect(await section()).toBe("general");
  });

  it("opens Storage from the corner's clean-up indicator, wherever the app is", async () => {
    render(<AppShell />);
    fireEvent.click(screen.getByRole("button", { name: "Show the leftover clean-up" }));
    expect(await section()).toBe("storage");
    // The indicator sits above Settings too: asked again from another section, it comes back to Storage.
    close();
    fireEvent.click(screen.getByRole("button", { name: "Agent settings" }));
    expect(await section()).toBe("agents");
    fireEvent.click(screen.getByRole("button", { name: "Show the leftover clean-up" }));
    await waitFor(() => expect(screen.getByTestId("settings-page").dataset.initialTab).toBe("storage"));
  });

  it("tells Settings each time it is asked for, so a section picked by hand gives way to the one asked for", async () => {
    render(<AppShell />);
    pressSettingsShortcut();
    const first = Number((await screen.findByTestId("settings-page")).dataset.openRequest);
    // Same section as before (General): only the request count tells Settings to go back to it.
    pressSettingsShortcut();
    await waitFor(() => expect(Number(screen.getByTestId("settings-page").dataset.openRequest)).toBe(first + 1));
    expect(screen.getByTestId("settings-page").dataset.initialTab).toBe("general");
    // An action that names a section counts too (Agent settings stays reachable with Settings open).
    fireEvent.click(screen.getByRole("button", { name: "Agent settings", hidden: true }));
    await waitFor(() => expect(Number(screen.getByTestId("settings-page").dataset.openRequest)).toBe(first + 2));
    expect(screen.getByTestId("settings-page").dataset.initialTab).toBe("agents");
  });

  // PRO-463: Stats & usage is a page of Settings; every way in opens it there.
  it("opens Stats & usage in Settings from the usage menu, a session's cost, the shortcut and the palette's entry", async () => {
    render(<AppShell />);
    fireEvent.click(screen.getByRole("button", { name: "Open usage" }));
    expect(await section()).toBe("stats");
    close();
    act(() => openStatsSettings());
    expect(await section()).toBe("stats");
    close();
    // ⌘K's entry runs the same shortcut action.
    act(() => shortcuts.get("app.stats")!());
    expect(await section()).toBe("stats");
  });

  it("goes from a named section straight to General when the shortcut is pressed with Settings open", async () => {
    render(<AppShell />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings" }));
    expect(await section()).toBe("agents");
    pressSettingsShortcut();
    await waitFor(() => expect(screen.getByTestId("settings-page").dataset.initialTab).toBe("general"));
  });
});

describe("setting links (PRO-127)", () => {
  const settings = () => screen.findByTestId("settings-page");
  const opened = async () => {
    const page = await settings();
    return { tab: page.dataset.initialTab, request: Number(page.dataset.openRequest) };
  };

  it("opens Settings on the row a link that launched the app names, once the shell starts", async () => {
    native.pending = [{ id: "general.sounds", enable: false }];
    render(<AppShell />);
    expect((await opened()).tab).toBe("general.sounds");
    expect(native.pending).toEqual([]);
  });

  it("focuses Settings on the row a link names while the app runs, each time one arrives", async () => {
    sessionStore.view = "issues";
    render(<AppShell />);
    expect(await screen.findByTestId("issues")).toBeTruthy();
    await waitFor(() => expect(native.listeners.get("desktop_link_requested")?.size).toBe(1));

    native.pending = [{ id: "general.promptMap", enable: false }];
    act(() => pingSettingsLink());
    const first = await opened();
    expect(first.tab).toBe("general.promptMap");

    // The same row again, with Settings open: a new request, so Settings goes back to it.
    native.pending = [{ id: "general.promptMap", enable: false }];
    act(() => pingSettingsLink());
    await waitFor(() => expect(Number(screen.getByTestId("settings-page").dataset.openRequest)).toBe(first.request + 1));
    expect(screen.getByTestId("settings-page").dataset.initialTab).toBe("general.promptMap");
  });

  it("turns a linkable row on from an enable link and says so", async () => {
    setPrefs({ sounds: false });
    native.pending = [{ id: "general.sounds", enable: true }];
    render(<AppShell />);
    expect((await opened()).tab).toBe("general.sounds");
    await waitFor(() => expect(getPrefs().sounds).toBe(true));
    expect(getSettingToasts().map((toast) => toast.message)).toEqual(["Turned on Sounds"]);
  });

  it("changes nothing for an enable link to a row that is not linkable, and says so", async () => {
    setPrefs({ animations: false });
    const before = getPrefs();
    native.pending = [{ id: "general.animations", enable: true }];
    render(<AppShell />);
    expect((await opened()).tab).toBe("general.animations");
    await waitFor(() => expect(getSettingToasts().map((toast) => toast.message)).toEqual(["That link can’t turn on Pixel raccoon from outside the app"]));
    expect(getPrefs()).toBe(before);
  });

  it("opens Settings at its default page for a link to no row, changes nothing, and says no setting matches", async () => {
    const before = getPrefs();
    native.pending = [{ id: "no.such.row", enable: true }];
    render(<AppShell />);
    expect((await opened()).tab).toBe("general");
    expect(await screen.findByRole("status", { name: "No setting matches that link" })).toBeTruthy();
    expect(getPrefs()).toBe(before);
    expect(getSettingToasts()).toEqual([]);
  });

  it("opens the row a toast's Open setting asks for", async () => {
    render(<AppShell />);
    act(() => openSettingRow("general.sounds"));
    expect((await opened()).tab).toBe("general.sounds");
  });
});

describe("cloud followers at launch", () => {
  afterEach(() => resetCloudMirrors());

  // #498: the mirror's follower was started only by the sidebar's cloud tree; with that gone (#484)
  // nothing followed the connection after a relaunch, and the mirror stayed "paused" while the
  // workspace was live. It has to follow from launch, whatever the window shows.
  it("follows a workspace connection into its local mirror with the sidebar hidden", async () => {
    setPrefs({ sidebarOpen: false });
    mirrorApi.cloudMirrorClaimOwner.mockResolvedValue(0);
    mirrorApi.cloudMirrorStatus.mockResolvedValue({ enabled: true, root: "/mirrors/ws-1", revision: null });
    render(<AppShell />);
    expect(screen.queryByTestId("sidebar")).toBeNull();
    await claimCloudMirrorOwner("ada");

    // Opened for the session (Live): a runtime from before mirrors, so the follower stops at saying so.
    const client = { hasCapability: () => false };
    for (const listener of [...connectedListeners]) listener({ orgId: "org-1", workspaceId: "ws-1" }, client);

    await waitFor(() => expect(cloudMirrorState("cloud:org-1:ws-1").phase).toBe("unsupported"));
    expect(mirrorApi.cloudMirrorStatus).toHaveBeenCalledWith("org-1", "ws-1");
    // Live session lists follow from launch too, for the same reason.
    expect(bootCloudSessions).toHaveBeenCalled();
  });
});


describe("welcome routing", () => {
  it.each(["mouse", "keyboard"])("opens Home from a selected session by %s", async (input) => {
    sessionStore.selectedSessionId = "machine:m1:P1:s1" as never;
    const { rerender } = render(<AppShell />);
    expect(await screen.findByTestId("machine-session")).toBeTruthy();
    if (input === "mouse") fireEvent.click(screen.getByRole("button", { name: "Home" }));
    else act(() => shortcuts.get("app.home")!());
    rerender(<AppShell />);
    expect(screen.getByTestId("start-screen")).toBeTruthy();
    expect(screen.queryByTestId("machine-session")).toBeNull();
  });


  it("shows all start actions on Home after a project exists, without checkout panels", () => {
    sessionStore.view = "home";
    render(<AppShell />);
    expect(screen.getByTestId("start-screen")).toBeTruthy();
    expect(screen.queryByTestId("welcome")).toBeNull();
    expect(screen.queryByTestId("right-panel")).toBeNull();
    expect(screen.queryByTestId("editor-split")).toBeNull();
  });

  it("opens Home from Settings with the sidebar hidden through the palette's action", async () => {
    setPrefs({ sidebarOpen: false });
    render(<AppShell />);
    act(() => shortcuts.get("app.settings")!());
    await screen.findByTestId("settings-page");

    act(() => shortcuts.get("app.home")!());

    expect(screen.getByTestId("start-screen")).toBeTruthy();
    expect(screen.queryByTestId("settings-page")).toBeNull();
    expect(screen.queryByTestId("sidebar")).toBeNull();
  });

  it("shows the resting view without checkout panels and keeps the titlebar draggable", () => {
    sessionStore.view = "welcome";
    shortcuts.clear();
    const { container } = render(<AppShell />);
    expect(shortcuts.has("session.reopenTab")).toBe(true);
    expect(screen.getByTestId("welcome")).toBeTruthy();
    expect(screen.queryByTestId("new-session")).toBeNull();
    expect(screen.queryByTestId("right-panel")).toBeNull();
    expect(container.querySelector('header[data-tauri-drag-region="deep"]')).toBeTruthy();
  });

  it("uses first-run content on welcome with no projects", () => {
    sessionStore.view = "welcome";
    sessionStore.projects = [];
    render(<AppShell />);
    expect(screen.getByTestId("start-screen")).toBeTruthy();
    expect(screen.queryByTestId("welcome")).toBeNull();
  });

  it.each(["issues", "agents", "automations", "skills"] as const)("keeps %s navigation", async (view) => {
    sessionStore.view = view;
    render(<AppShell />);
    expect(await screen.findByTestId(view)).toBeTruthy();
    expect(screen.queryByTestId("welcome")).toBeNull();
  });
});


it("boots the account inbox alongside the catalog after data privacy is ready", async () => {
  const { bootDesktopInbox } = await import("@/lib/desktopInbox");
  const { bootCloudCatalog } = await import("@/lib/cloudCatalog");
  vi.mocked(bootDesktopInbox).mockClear();
  vi.mocked(bootCloudCatalog).mockClear();
  render(<AppShell />);
  await waitFor(() => expect(bootDesktopInbox).toHaveBeenCalledOnce());
  expect(vi.mocked(bootDesktopInbox).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(bootCloudCatalog).mock.invocationCallOrder[0]);
});

it.each(["app.nextSession", "app.previousSession", "app.settings"].flatMap((shortcut) =>
  ["setup", "archive"].map((kind) => ({ shortcut, kind })),
))("protects focused $kind drafts from the AppShell $shortcut shortcut", async ({ shortcut, kind }) => {
  scriptSettings.real = true;
  scriptSettings.setup = "npm ci";
  scriptSettings.archive = "";
  sessionStore.projects[0].scripts = { setup: "npm ci", archive: "" };
  let finishSave: () => void = () => {};
  scriptSettings.update.mockImplementation(async (_path, patch) => {
    await new Promise<void>((resolve) => { finishSave = resolve; });
    sessionStore.projects[0].scripts = patch.scripts;
    scriptSettings.setup = patch.scripts.setup;
    scriptSettings.archive = patch.scripts.archive;
  });
  render(<AppShell />);
  act(() => requestProjectSettings("/repo"));
  const label = kind === "setup" ? "Setup script" : "Archive script";
  const editor = await screen.findByLabelText(label);
  act(() => editor.focus());
  fireEvent.change(editor, { target: { value: "echo preserved" } });
  expect(document.activeElement).toBe(editor);
  act(() => shortcuts.get(shortcut)!());
  expect(screen.getByLabelText(label)).toBe(editor);
  expect((editor as HTMLTextAreaElement).value).toBe("echo preserved");
  expect(screen.getByText(/Save your changes before leaving Settings/)).toBeTruthy();
  expect(scriptSettings.step).not.toHaveBeenCalled();
  expect(scriptSettings.update).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: `Save ${kind} script` }));
  act(() => shortcuts.get(shortcut)!());
  expect(screen.getByLabelText(label)).toBe(editor);
  expect(scriptSettings.step).not.toHaveBeenCalled();
  await act(async () => finishSave());
  await screen.findByText(`${label} saved.`);
  act(() => shortcuts.get(shortcut)!());
  await waitFor(() => expect(screen.queryByLabelText(label)).toBeNull());
  if (shortcut !== "app.settings") expect(scriptSettings.step).toHaveBeenCalledWith(shortcut === "app.nextSession" ? 1 : -1);
  act(() => requestProjectSettings("/repo"));
  await waitFor(() => expect((screen.getByLabelText(label) as HTMLTextAreaElement).value).toBe("echo preserved"));
});

it("docks NotificationsOffCard in-flow above the status bar rather than overlapping the top-right notice column", async () => {
  const { resetNotificationsOffForTest, showNotificationsOff } = await import("@/components/ui/NotificationsOffCard");
  act(() => resetNotificationsOffForTest());
  const { container } = render(<AppShell />);
  const dock = screen.getByTestId("notifications-off-dock");
  expect(dock.className).toContain("empty:hidden");
  expect(dock.children).toHaveLength(0);

  act(() => showNotificationsOff({ sessionId: "s-1", sessionTitle: "Approve canary signing secret" }));
  const card = await screen.findByRole("alert");
  expect(dock.contains(card)).toBe(true);
  expect(container.querySelector('[data-notice-column="top"]')?.contains(card)).toBe(false);
  act(() => resetNotificationsOffForTest());
});

it("renders the update notice inside the bottom-right notice deck rather than the top-right waiting slot", async () => {
  const { checkForUpdate } = await import("@/lib/updates");
  native.update = { id: "upd-placement", version: "9.9.9" };
  try {
    const { container } = render(<AppShell />);
    await act(async () => {
      await checkForUpdate({ quiet: true });
    });

    const notice = await screen.findByTestId("update-notice");
    const bottom = container.querySelector('[data-notice-column="bottom"]');
    const stack = container.querySelector("[data-notice-stack]");
    const top = container.querySelector('[data-notice-column="top"]');

    expect(bottom?.contains(notice)).toBe(true);
    expect(stack?.contains(notice)).toBe(true);
    expect(top?.contains(notice)).toBe(false);
  } finally {
    native.update = null;
    await act(async () => {
      await checkForUpdate();
    });
  }
});

it("renders cloud workspace deletion purge notices inside the bottom-right notice deck", async () => {
  const { dismissCloudNotice, getCloudCatalog, ingestCloudList } = await import("@/lib/cloudCatalog");
  const { resetPurged } = await import("@/lib/cloudLifecycle");
  resetPurged();
  try {
    const { container } = render(<AppShell />);
    await act(async () => {
      await ingestCloudList({ workspaces: [], tombstones: [{ id: "ws-deleted", orgId: "org-1", deletedAt: 1, expiresAt: 2 }] }, "org-1");
    });

    const notice = await screen.findByTestId("cloud-tombstone-notice");
    const bottom = container.querySelector('[data-notice-column="bottom"]');
    const stack = container.querySelector("[data-notice-stack]");

    expect(bottom?.contains(notice)).toBe(true);
    expect(stack?.contains(notice)).toBe(true);
    expect(screen.getByTestId("sidebar").contains(notice)).toBe(false);
  } finally {
    for (const notice of getCloudCatalog().notices) dismissCloudNotice(notice);
    resetPurged();
  }
});

it.each([true, false])("shows the status bar exactly when its setting is on, with the sidebar open: %s", async (sidebarOpen) => {
  setPrefs({ sidebarOpen });
  render(<AppShell />);
  expect(!!screen.queryByTestId("sidebar")).toBe(sidebarOpen);
  expect(screen.getByRole("button", { name: "Agent settings" })).toBeTruthy();

  act(() => statusBarSetting.set(false));
  expect(screen.queryByRole("button", { name: "Agent settings" })).toBeNull();

  act(() => statusBarSetting.set(true));
  expect(await screen.findByRole("button", { name: "Agent settings" })).toBeTruthy();
});

it("draws the main workspace flush with the window, with no frame, gap or rounded corner around it", () => {
  sessionStore.view = "welcome";
  const { container } = render(<AppShell />);
  const frame = container.querySelector("[data-inset-sheet-frame]");
  const sheet = container.querySelector("[data-inset-sheet]");
  expect(frame?.className).not.toMatch(/(^|\s)p[xytblr]?-/);
  expect(sheet?.className).not.toMatch(/rounded|shadow|border/);
  // One hairline, the sidebar's own, is all that parts the two.
  expect(container.querySelector("[data-sidebar]")?.className ?? "after:bg-hairline").toContain("after:bg-hairline");
});

it("deduplicates WindowControls in UnselectedWorkspace when the right panel is open", () => {
  sessionStore.view = "new";
  sessionStore.projects = [{ path: "/repo", name: "repo", kind: "git" }];
  sessionStore.selectedProject = "/repo";
  act(() => setPrefs({ panelOpen: true, zenMode: false }));
  const { container } = render(<AppShell />);
  const header = container.querySelector("main header");
  expect(header?.querySelector('[data-testid="window-controls"]')).toBeNull();
  act(() => setPrefs({ panelOpen: false }));
});

describe("the star reminder", () => {
  it("floats in the main area's inset card, not in the sidebar", () => {
    render(<AppShell />);
    const reminder = screen.getByTestId("star-reminder");
    expect(reminder.closest("[data-inset-sheet]")).toBeTruthy();
    expect(reminder.closest("aside")).toBeNull();
  });

  it("offers a fallback place in the page flow, outside the inset card, for the slim notice", () => {
    render(<AppShell />);
    const slot = screen.getByTestId("star-reminder-slot");
    expect(slot.dataset.fallback).toBe("true");
    expect(slot.closest("[data-inset-sheet]")).toBeNull();
    expect(slot.closest(".absolute, .fixed")).toBeNull();
  });
});

it("routes view === 'cloud' to CloudVmsView with a quiet titlebar", async () => {
  sessionStore.view = "cloud";
  sessionStore.selectedSessionId = null;
  sessionStore.selectedCloudWorkspace = null;
  const { container } = render(<AppShell />);
  expect(await screen.findByTestId("cloud-vms-view")).toBeTruthy();
  const header = container.querySelector("main header");
  expect(header?.textContent).not.toContain("New session");
});

it("routes view === 'portfolio' to PortfolioView only when experimental.portfolio is enabled and handles open-portfolio-workstream events", async () => {
  const { openPortfolio } = await import("@/lib/sessions");
  runShortcut.portfolio = false;
  sessionStore.view = "portfolio";
  sessionStore.selectedSessionId = null;
  sessionStore.selectedCloudWorkspace = null;
  const { unmount } = render(<AppShell />);
  expect(screen.queryByTestId("portfolio-view-stub")).toBeNull();
  act(() => {
    window.dispatchEvent(new CustomEvent("terminalx:open-portfolio-workstream", { detail: { sectionId: "sec-schema" } }));
  });
  expect(openPortfolio).not.toHaveBeenCalled();
  unmount();

  runShortcut.portfolio = true;
  sessionStore.view = "portfolio";
  const { container } = render(<AppShell />);
  expect(await screen.findByTestId("portfolio-view-stub")).toBeTruthy();
  const header = container.querySelector("main header");
  expect(header?.textContent).not.toContain("New session");

  act(() => {
    window.dispatchEvent(new CustomEvent("terminalx:open-portfolio-workstream", { detail: { sectionId: "sec-schema" } }));
  });
  expect(openPortfolio).toHaveBeenCalledWith("sec-schema");
  runShortcut.portfolio = false;
});

it("marks notice and dock regions inert while compact navigation is open, restores focus without triggering its tooltip on dismissal, and avoids stealing focus on navigation", async () => {
  const { resetAppZoom, setAppZoom } = await import("@/lib/appZoom");
  const originalMatchMedia = window.matchMedia;
  const originalRaf = window.requestAnimationFrame;
  const originalCancelRaf = window.cancelAnimationFrame;
  let nextRafId = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  }) as typeof window.requestAnimationFrame;
  window.cancelAnimationFrame = ((id: number) => {
    rafQueue.delete(id);
  }) as typeof window.cancelAnimationFrame;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === "(max-width: 759px)",
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  const flushRaf = () => {
    for (const [id, cb] of [...rafQueue.entries()]) {
      rafQueue.delete(id);
      cb(0);
    }
  };

  try {
    setAppZoom(2, { persist: false });
    sessionStore.view = "new";
    sessionStore.selectedSessionId = null;
    const focusPrevented: boolean[] = [];
    const renderShell = () => (
      <div onFocus={(event) => {
        if ((event.target as HTMLElement | null)?.getAttribute("aria-label") === "Show sidebar") {
          focusPrevented.push(event.isDefaultPrevented());
        }
      }}>
        <AppShell />
      </div>
    );
    const { container, rerender } = render(renderShell());

    fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
    act(() => flushRaf());
    expect(screen.getByTestId("compact-navigation-backdrop")).toBeTruthy();

    // Notice and dock regions must be inert while the modal navigation drawer is open.
    expect(screen.getByTestId("notifications-off-dock").hasAttribute("inert")).toBe(true);
    expect(container.querySelector("[data-testid='notice-column-inert']")?.hasAttribute("inert")).toBe(true);
    expect(container.querySelector("[data-testid='star-reminder-slot-inert']")?.hasAttribute("inert")).toBe(true);

    // Dismissing with Escape restores focus to Show sidebar while suppressing the focus-triggered tooltip.
    fireEvent.keyDown(window, { key: "Escape" });
    act(() => flushRaf());
    const restoredButton = screen.getByRole("button", { name: "Show sidebar" });
    expect(document.activeElement).toBe(restoredButton);
    expect(focusPrevented).toEqual([true]);
    expect(restoredButton.dataset.suppressFocusTooltip).toBeUndefined();

    // Normal keyboard focus on Show sidebar still allows the tooltip to open.
    fireEvent.focus(restoredButton);
    expect(focusPrevented).toEqual([true, false]);

    // Opening again and navigating via the sidebar must NOT steal focus back to Show sidebar.
    fireEvent.click(restoredButton);
    act(() => flushRaf());
    expect(screen.getByTestId("compact-navigation-backdrop")).toBeTruthy();
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Home" }));
      rerender(renderShell());
    });
    const otherTarget = document.createElement("button");
    document.body.appendChild(otherTarget);
    otherTarget.focus();
    act(() => flushRaf());
    expect(document.activeElement).toBe(otherTarget);
    otherTarget.remove();
  } finally {
    window.matchMedia = originalMatchMedia;
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
    resetAppZoom();
  }
});
