import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as optimisticSession from "@/lib/optimisticSession";
import type { HarnessInfo, Project, SessionEntry } from "@/types/session";
import type { SwarmSnapshot } from "@/lib/swarmClient";

const { dragDropListener, invoke, openDialog } = vi.hoisted(() => ({
  dragDropListener: vi.fn(),
  invoke: vi.fn(),
  openDialog: vi.fn(),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: dragDropListener }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@/icons", () =>
  new Proxy(
    {},
    {
      has: () => true,
      get: (_, prop) =>
        prop === "then" || typeof prop === "symbol"
          ? undefined
          : prop === "__esModule"
            ? true
            : (props: Record<string, unknown>) => <svg {...props} />,
    },
  ),
);
vi.mock("@/components/ui/tooltip", () => ({
  WithTooltip: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/components/chat/Dictation", () => ({
  DictationStatus: () => null,
  MicButton: () => null,
  NEW_SESSION_TARGET: "new-session",
  useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn() }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("@/lib/dictation", () => ({ stopDictation: vi.fn() }));
vi.mock("@/lib/hotkeys", () => ({
  keycaps: () => [],
  useHotkey: vi.fn(),
  useShortcut: vi.fn(),
  useHeldShortcut: vi.fn(),
  useShortcutKeys: () => [],
  useShortcutKeycaps: () => () => [],
}));
vi.mock("@/lib/models", async (original) => ({
  ...(await original<typeof import("@/lib/models")>()),
  EFFORT_LABEL: {},
  PERMISSION_MODES: [{ id: "bypassPermissions", label: "Bypass", hint: "" }],
  refreshModels: vi.fn(),
  upgradeHint: () => null,
  useModels: () => [
    { id: "claude-sonnet-4-6", label: "Sonnet", harness: "claude", efforts: [], defaultEffort: null },
  ],
}));
vi.mock("@/lib/dialogs", () => ({ chooseMode: vi.fn() }));
vi.mock("@/lib/prefs", () => ({
  usePrefs: () => ({
    useWorktree: false,
    lastAgent: "claude",
    lastModel: { claude: "claude-sonnet-4-6" },
    lastEffort: {},
    lastMode: "bypassPermissions",
    lastProject: "/repos/app",
    panelOpen: false,
  }),
  getPrefs: () => ({ autocorrect: false, panelOpen: false }),
  setPrefs: vi.fn(),
  subscribePrefs: () => () => {},
}));

const project: Project = { path: "/repos/app", name: "app", kind: "git" };
const harness: HarnessInfo = {
  id: "claude",
  name: "Claude",
  available: true,
  installHint: "",
  installUrl: "",
} as HarnessInfo;

const store = {
  projects: [project] as Project[],
  selectedProject: project.path as string | null,
  harnesses: [harness],
  newSessionChat: false,
  newSessionSectionId: null as string | null,
  newSessionPreset: null as { projectPath: string; cwd: string | null; fromBranch?: string } | null,
  chatsPath: "/Users/dev/Chats" as string | null,
  startFromRequest: 0,
};

const { createChat, createQuickChat, selectSession } = vi.hoisted(() => ({
  createChat: vi.fn(),
  createQuickChat: vi.fn(),
  selectSession: vi.fn(),
}));

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ ...store, workspaces: {} }),
  getSessionStore: () => ({ ...store, sessions: [], workspaces: {} }),
  createQuickChat,
  createChat,
  refreshHarnesses: vi.fn(async () => {}),
  refreshWorkspaces: vi.fn(async () => {}),
  addProject: vi.fn(),
  clearNewSessionPreset: vi.fn(() => {
    store.newSessionPreset = null;
  }),
  linkSessionIssue: vi.fn(async () => {}),
  runNewSessionHere: vi.fn(),
  selectProject: vi.fn(),
  selectProjectInSidebar: vi.fn(),
  selectSession,
  startCloudSessionIn: vi.fn(),
  startSessionIn: vi.fn(),
  upsertSession: vi.fn(),
}));

const { NewSessionView } = await import("./NewSessionView");
const { forgetAgentAccounts } = await import("@/lib/useSessionAgent");
const {
  consumePendingSwarmOpen,
  getActiveSwarmId,
  setActiveSwarmId,
  SWARM_LAUNCHED_EVENT,
} = await import("@/lib/swarmCommand");
const { onPanelTab, resetPanelTabs } = await import("@/lib/panelTab");
const {
  clearAllSwarmStickyConfigs,
  clearCachedOrchestratorSettings,
  getSwarmStickyConfig,
  setSwarmStickyConfig,
} = await import("@/lib/swarmConfig");

function makeSession(id: string, tabId: string, cwd: string): SessionEntry {
  return {
    id,
    kind: "project",
    projectPath: cwd,
    cwd,
    worktreeName: null,
    branch: "main",
    baseRef: null,
    worktreeRemoved: false,
    title: "Swarm session",
    created: "2026-12-05T00:00:00Z",
    modified: "2026-12-05T00:00:00Z",
    archived: false,
    pinned: false,
    activeTab: tabId,
    tabs: [
      {
        id: tabId,
        harness: "claude",
        model: "claude-sonnet-4-6",
        permissionMode: "bypassPermissions",
        status: "idle",
        created: "2026-12-05T00:00:00Z",
        modified: "2026-12-05T00:00:00Z",
      },
    ],
  };
}

function makeSnapshot(swarmId: string, goal: string, rootDir = "/repos/app"): SwarmSnapshot {
  return {
    swarmId,
    title: goal,
    goal,
    rootDir,
    workers: [
      {
        id: "coordinator",
        name: "coordinator",
        role: "Coordinator",
        model: "claude-sonnet-4-6",
        state: "working",
        ownedSlice: goal,
        machineTarget: { kind: "local", hostId: "local", label: "Local" },
        workspaceMode: "inherit",
        lastPostSeq: 0,
      },
    ],
    threads: [{ id: "general", title: goal, status: "active", createdAt: "2026-12-05T00:00:00Z" }],
    messages: [],
    tasks: [],
    lastReadSeq: 0,
    createdAt: "2026-12-05T00:00:00Z",
    updatedAt: "2026-12-05T00:00:00Z",
  };
}

beforeEach(() => {
  forgetAgentAccounts();
  clearAllSwarmStickyConfigs();
  clearCachedOrchestratorSettings();
  setActiveSwarmId(null);
  consumePendingSwarmOpen();
  resetPanelTabs();
  dragDropListener.mockReset();
  dragDropListener.mockResolvedValue(vi.fn());
  openDialog.mockReset();
  selectSession.mockReset();
  createChat.mockReset();
  createQuickChat.mockReset();

  store.projects = [project];
  store.selectedProject = project.path;
  store.harnesses = [harness];
  store.newSessionChat = false;
  store.newSessionSectionId = null;
  store.newSessionPreset = null;
  store.chatsPath = "/Users/dev/Chats";

  const createdSession = makeSession("session-swarm-1", "tab-swarm-1", project.path);
  const createdChat = makeSession("chat-swarm-1", "chat-tab-1", "/Users/dev/Chats");
  createChat.mockResolvedValue(createdChat);
  createQuickChat.mockResolvedValue(createdChat);

  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
    if (cmd === "agent_accounts_list") return { agent: "claude", accounts: [] };
    if (cmd === "work_status") return { branch: "main", defaultBranch: "main" };
    if (cmd === "list_snippets") return [];
    if (cmd === "list_slash_commands") {
      return [{ name: "review", description: "Review local changes", source: "project" }];
    }
    if (cmd === "create_session") return createdSession;
    if (cmd === "swarm_create") return makeSnapshot("swarm-title", "Launch", project.path);
    return null;
  });
});

afterEach(() => {
  cleanup();
  clearAllSwarmStickyConfigs();
  clearCachedOrchestratorSettings();
  setActiveSwarmId(null);
  consumePendingSwarmOpen();
  resetPanelTabs();
});

describe("NewSessionView /swarm slash command & bootstrap", () => {
  it("hides the Swarm config button and session provider bar in New Session and Quick Chat", () => {
    const { rerender } = render(<NewSessionView onCreated={vi.fn()} useWorktree={false} onUseWorktreeChange={vi.fn()} />);
    expect(screen.queryByTestId("new-session-swarm-config")).toBeNull();
    expect(screen.queryByTestId("swarm-config-trigger")).toBeNull();
    expect(screen.queryByTestId("session-provider-bar")).toBeNull();

    rerender(<NewSessionView quick onCreated={vi.fn()} />);
    expect(screen.queryByTestId("new-session-swarm-config")).toBeNull();
    expect(screen.queryByTestId("swarm-config-trigger")).toBeNull();
    expect(screen.queryByTestId("session-provider-bar")).toBeNull();
  });

  it("lists /swarm in New Chat's / slash menu and inserts '/swarm ' on selection (including projectless chat)", async () => {
    render(<NewSessionView quick onCreated={vi.fn()} />);
    const box = screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;

    fireEvent.change(box, { target: { value: "/", selectionStart: 1 } });
    const slashOption = await screen.findByRole("option", { name: /\/swarm/ });
    expect(slashOption.textContent).toContain("Launch a multi-agent swarm board for a goal");

    fireEvent.change(box, { target: { value: "/sw", selectionStart: 3 } });
    const filteredOption = await screen.findByRole("option", { name: /\/swarm/ });
    fireEvent.mouseDown(filteredOption);

    await waitFor(() => expect(box.value).toBe("/swarm "));
    const chip = await screen.findByTestId("composer-command-chip");
    expect(chip.querySelector("[data-testid='slash-icon-swarm-bee']")).not.toBeNull();
  });

  it("toggles Swarm from NewSessionView + menu while keeping Swarm toolbar button removed (#1965)", async () => {
    render(<NewSessionView onCreated={vi.fn()} useWorktree={false} onUseWorktreeChange={vi.fn()} />);
    expect(screen.queryByTestId("new-session-swarm-config")).toBeNull();
    expect(screen.queryByTestId("swarm-config-trigger")).toBeNull();

    fireEvent.click(screen.getByTestId("new-session-add-context"));
    const opt = await screen.findByTestId("new-session-option-swarm");
    expect(opt.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(opt);

    // Toolbar button stays removed even after Swarm mode is toggled ON
    expect(screen.queryByTestId("new-session-swarm-config")).toBeNull();
    expect(screen.queryByTestId("swarm-config-trigger")).toBeNull();

    // Reopening + menu shows Swarm mode checked
    fireEvent.click(screen.getByTestId("new-session-add-context"));
    const activeOpt = await screen.findByTestId("new-session-option-swarm");
    expect(activeOpt.getAttribute("aria-checked")).toBe("true");
  });

  it("validates bare /swarm and invalid --workers with an inline alert while preserving the draft", async () => {
    const onCreated = vi.fn();
    render(<NewSessionView onCreated={onCreated} useWorktree={false} onUseWorktreeChange={vi.fn()} />);
    const box = screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;
    const submit = screen.getByTestId("new-session-create");

    fireEvent.change(box, { target: { value: "/swarm", selectionStart: 6 } });
    fireEvent.click(submit);

    const alert = await screen.findByTestId("swarm-problem");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("Type a goal after /swarm");
    expect(box.value).toBe("/swarm");
    expect(onCreated).not.toHaveBeenCalled();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "create_session" || cmd === "swarm_create")).toHaveLength(0);

    fireEvent.change(box, { target: { value: "/swarm Ship it --workers 99", selectionStart: 25 } });
    fireEvent.click(submit);

    const workersAlert = await screen.findByTestId("swarm-problem");
    expect(workersAlert.textContent).toContain("between 1 and 16");
    expect(box.value).toBe("/swarm Ship it --workers 99");
    expect(onCreated).not.toHaveBeenCalled();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "create_session" || cmd === "swarm_create")).toHaveLength(0);

    // Fixing the command clears the inline validation alert.
    fireEvent.change(box, { target: { value: "/swarm Ship it --workers 3", selectionStart: 24 } });
    await waitFor(() => expect(screen.queryByTestId("swarm-problem")).toBeNull());
  });

  it.each([
    ["/swarm --workers 2 fix non-test related CI build on main", "fix non-test related CI build on main"],
    ['/swarm --title "Release readiness" Audit the logs', "Audit the logs"],
    [`/swarm ${"x".repeat(70)}`, "x".repeat(60)],
  ])("uses the same initial and saved session title for %s", async (command, title) => {
    const begin = vi.fn();
    const host = vi.spyOn(optimisticSession, "getOptimisticSessionHost").mockReturnValue({
      begin, reconcile: vi.fn(), rollback: vi.fn(),
    });
    try {
      const onCreated = vi.fn();
      render(<NewSessionView onCreated={onCreated} useWorktree={false} onUseWorktreeChange={vi.fn()} />);
      fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: command } });
      fireEvent.click(screen.getByTestId("new-session-create"));
      expect(begin).toHaveBeenCalledWith(expect.objectContaining({ title }));
      await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
      expect(invoke).toHaveBeenCalledWith("create_session", { req: expect.objectContaining({ title }) });
    } finally {
      host.mockRestore();
    }
  });

  it("creates a project session, bootstraps a live swarm without auto-opening the swarm panel, and dispatches the @coordinator prompt", async () => {
    const snapshot = makeSnapshot("swarm-new-1", "Ship Wave 8", project.path);
    const createdSession = makeSession("session-swarm-1", "tab-swarm-1", project.path);
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
      if (cmd === "agent_accounts_list") return { agent: "claude", accounts: [] };
      if (cmd === "work_status") return { branch: "main", defaultBranch: "main" };
      if (cmd === "list_snippets") return [];
      if (cmd === "list_slash_commands") return [];
      if (cmd === "create_session") return createdSession;
      if (cmd === "swarm_create") return snapshot;
      return null;
    });

    const onCreated = vi.fn();
    const launchedEvents: SwarmSnapshot[] = [];
    const openedPanelTabs: string[] = [];
    const listener = (e: Event) => launchedEvents.push((e as CustomEvent<SwarmSnapshot>).detail);
    const stopPanelListener = onPanelTab((panelTab) => openedPanelTabs.push(panelTab));
    window.addEventListener(SWARM_LAUNCHED_EVENT, listener);

    try {
      render(<NewSessionView onCreated={onCreated} useWorktree={false} onUseWorktreeChange={vi.fn()} />);
      const box = screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;
      fireEvent.change(box, {
        target: {
          value: "/swarm Ship Wave 8 --workers 3 --model worker-fast --workspace branch --target ssh:gpu-1",
          selectionStart: 88,
        },
      });
      fireEvent.click(screen.getByTestId("new-session-create"));

      await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));

      expect(invoke).toHaveBeenCalledWith("create_session", {
        req: expect.objectContaining({ title: "Ship Wave 8" }),
      });
      expect(invoke).toHaveBeenCalledWith(
        "swarm_create",
        expect.objectContaining({
          title: "Ship Wave 8",
          goal: "Ship Wave 8",
          rootDir: project.path,
          coordinatorModel: "claude-sonnet-4-6",
          sessionId: "session-swarm-1",
          tabId: "tab-swarm-1",
        }),
      );
      expect(selectSession).toHaveBeenCalledWith("session-swarm-1");
      expect(openedPanelTabs).toEqual([]);
      expect(getActiveSwarmId()).toBe("swarm-new-1");
      expect(launchedEvents).toHaveLength(1);
      expect(launchedEvents[0]?.swarmId).toBe("swarm-new-1");

      const [sessionId, tabId, dispatchedPrompt] = onCreated.mock.calls[0] as [string, string, string];
      expect(sessionId).toBe("session-swarm-1");
      expect(tabId).toBe("tab-swarm-1");
      expect(dispatchedPrompt).toContain("@coordinator");
      expect(dispatchedPrompt).toContain("swarm-new-1");
      expect(dispatchedPrompt).toContain("manage_swarm");
      expect(dispatchedPrompt).toContain("publish_overview");
      expect(dispatchedPrompt).toContain("[Open Swarm](terminalx://swarm/swarm-new-1)");
      expect(dispatchedPrompt).toContain("Target worker count: 3");
      expect(dispatchedPrompt).toContain("worker-fast");
      expect(dispatchedPrompt).toContain("branch");
      expect(dispatchedPrompt).toContain("ssh:gpu-1");
      expect(box.value).toBe("");
    } finally {
      window.removeEventListener(SWARM_LAUNCHED_EVENT, listener);
      stopPanelListener();
    }
  });

  it.each([false, true])("keeps the board title separate from the generated chat title (quick=%s)", async (quick) => {
    const snapshot = { ...makeSnapshot("swarm-chat-1", "Audit the logs", "/Users/dev/Chats"), title: "Release readiness" };
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
      if (cmd === "agent_accounts_list") return { agent: "claude", accounts: [] };
      if (cmd === "list_snippets") return [];
      if (cmd === "swarm_create") return snapshot;
      return null;
    });

    const onCreated = vi.fn();
    const launchedEvents: SwarmSnapshot[] = [];
    const openedPanelTabs: string[] = [];
    const listener = (e: Event) => launchedEvents.push((e as CustomEvent<SwarmSnapshot>).detail);
    const stopPanelListener = onPanelTab((panelTab) => openedPanelTabs.push(panelTab));
    window.addEventListener(SWARM_LAUNCHED_EVENT, listener);

    try {
      store.newSessionChat = true;
      render(<NewSessionView onCreated={onCreated} quick={quick || undefined} />);
      const box = screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;

      fireEvent.change(box, { target: { value: '/swarm Audit the logs --title "Release readiness" --workers 2' } });
      fireEvent.click(screen.getByTestId("new-session-create"));

      await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
      const create = quick ? createQuickChat : createChat;
      expect(create).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ title: "Audit the logs" }));
      expect(invoke).toHaveBeenCalledWith(
        "swarm_create",
        expect.objectContaining({
          title: "Release readiness",
          goal: "Audit the logs",
          rootDir: "/Users/dev/Chats",
          sessionId: "chat-swarm-1",
          tabId: "chat-tab-1",
        }),
      );
      expect(openedPanelTabs).toEqual([]);
      expect(getActiveSwarmId()).toBe("swarm-chat-1");
      expect(launchedEvents).toHaveLength(1);
      const [sessionId, tabId, dispatchedPrompt] = onCreated.mock.calls[0] as [string, string, string];
      expect(sessionId).toBe("chat-swarm-1");
      expect(tabId).toBe("chat-tab-1");
      expect(dispatchedPrompt).toContain("[Open Swarm](terminalx://swarm/swarm-chat-1)");
      expect(dispatchedPrompt).toContain("Target worker count: 2");
    } finally {
      window.removeEventListener(SWARM_LAUNCHED_EVENT, listener);
      stopPanelListener();
    }
  });

  it("inherits persisted project Swarm defaults on explicit /swarm in a new session and never auto-starts on plain prompts", async () => {
    const snapshot = makeSnapshot("swarm-inherited-1", "Implement payments", "/repos/app");
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
      if (cmd === "agent_accounts_list") return { agent: "claude", accounts: [] };
      if (cmd === "work_status") return { branch: "main", defaultBranch: "main" };
      if (cmd === "list_snippets") return [];
      if (cmd === "create_session") return makeSession("session-swarm-1", "tab-swarm-1", "/repos/app");
      if (cmd === "swarm_create") return snapshot;
      return null;
    });

    setSwarmStickyConfig("new-session:project:/repos/app", {
      enabled: true,
      workers: 4,
      workspaceMode: "branch",
      workerModel: "worker-pref",
    });

    const onCreated = vi.fn();
    render(<NewSessionView onCreated={onCreated} />);
    const box = screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;

    // Plain prompt (no /swarm prefix) never auto-launches a Swarm even if sticky enabled: true was saved.
    fireEvent.change(box, { target: { value: "Implement payments" } });
    fireEvent.click(screen.getByTestId("new-session-create"));

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "swarm_create")).toHaveLength(0);
    expect(onCreated.mock.calls[0]?.[2]).toBe("Implement payments");

    // Explicit /swarm inherits persisted worker/workspace/model defaults and promotes them.
    fireEvent.change(box, { target: { value: "/swarm Implement payments" } });
    fireEvent.click(screen.getByTestId("new-session-create"));

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(2));
    expect(invoke).toHaveBeenCalledWith(
      "swarm_create",
      expect.objectContaining({
        goal: "Implement payments",
        sessionId: "session-swarm-1",
        tabId: "tab-swarm-1",
      }),
    );
    const [, , dispatchedPrompt] = onCreated.mock.calls[1] as [string, string, string];
    expect(dispatchedPrompt).toContain("Target worker count: 4");
    expect(dispatchedPrompt).toContain("Requested worker model: `worker-pref`");
    expect(dispatchedPrompt).toContain("Requested worker workspace mode: `branch`");
    expect(getSwarmStickyConfig("session-swarm-1")).toMatchObject({
      workers: 4,
      workspaceMode: "branch",
      workerModel: "worker-pref",
    });
  });
});
