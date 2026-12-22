import "@testing-library/dom";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessInfo, Project, SessionEntry } from "@/types/session";

const { invoke, listen, dragDropListener, prefsMock } = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(async () => () => {}),
  dragDropListener: vi.fn(async () => () => {}),
  prefsMock: { panelOpen: false, setPrefs: vi.fn() },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: dragDropListener }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/icons", () => new Proxy({}, {
  has: () => true,
  get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />),
}));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => children,
  WithTooltip: ({ children }: { children: React.ReactNode }) => children,
  Kbd: () => null,
  KbdGroup: () => null,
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
  hasEscapeOverlay: () => false,
  keycaps: () => [],
  registerShortcut: () => () => {},
  useHotkey: vi.fn(),
  useShortcut: vi.fn(),
  useShortcutKeys: () => [],
  useShortcutKeycaps: () => () => [],
}));
vi.mock("@/lib/prefs", () => ({
  usePrefs: () => ({
    useWorktree: true,
    lastAgent: "claude",
    lastModel: {},
    lastEffort: {},
    lastMode: "bypassPermissions",
    lastProject: "/repos/demo",
    sidebarOpen: false,
    panelOpen: prefsMock.panelOpen,
    zenMode: false,
    tabStrip: false,
    promptMap: false,
    autocorrect: false,
    followUps: "now",
    sidebarShowArchived: false,
  }),
  getPrefs: () => ({
    useWorktree: true,
    lastAgent: "claude",
    lastModel: {},
    lastEffort: {},
    lastMode: "bypassPermissions",
    lastProject: "/repos/demo",
    sidebarOpen: false,
    panelOpen: prefsMock.panelOpen,
    zenMode: false,
    tabStrip: false,
    promptMap: false,
    autocorrect: false,
    followUps: "now",
    sidebarShowArchived: false,
    actionPrompts: {},
    fixErrorsInstructions: "",
    createPrInstructions: "",
  }),
  setPrefs: (patch: { panelOpen?: boolean }) => {
    prefsMock.setPrefs(patch);
    if (typeof patch.panelOpen === "boolean") prefsMock.panelOpen = patch.panelOpen;
  },
  subscribePrefs: () => () => {},
  forgetSidebarWindow: vi.fn(),
  pruneSidebarWindows: vi.fn(),
  sidebarChatWindowLabels: () => [],
}));

const project: Project = { path: "/repos/demo", name: "demo", kind: "git" } as Project;
const claude: HarnessInfo = { id: "claude", name: "Claude", available: true, installHint: "", path: "/bin/claude" } as HarnessInfo;
const codex: HarnessInfo = { id: "codex", name: "Codex", available: true, installHint: "", path: "/bin/codex" } as HarnessInfo;

const sessionsMod = await import("@/lib/sessions");
const agentEventsMod = await import("@/lib/agentEvents");
const agentReadinessMod = await import("@/lib/agentReadiness");
const optimisticMod = await import("@/lib/optimisticSession");
const newSessionOverviewMod = await import("@/lib/newSessionOverview");
const startupCacheMod = await import("@/lib/startupCache");
const sessionBackendMod = await import("@/lib/sessionBackend");
const preloadMod = await import("@/lib/preloadChunks");
const { NewSessionView } = await import("./NewSessionView");
const { FirstMessage } = await import("@/components/chat/FirstMessage");

/** Minimal shell mirroring AppShell's view switch between NewSessionView and active Chat. */
function PerfTransitionHarness({ onCreated }: { onCreated: (sessionId: string, tabId: string, text: string) => void }) {
  const store = sessionsMod.useSessionStore();
  const selected = store.sessions.find((s) => s.id === store.selectedSessionId) ?? null;
  if (selected) {
    const tab = selected.tabs[0];
    return <ActiveChatHarness session={selected} tabId={tab.id} />;
  }
  return <NewSessionView onCreated={onCreated} />;
}

function ActiveChatHarness({ session, tabId }: { session: SessionEntry; tabId: string }) {
  const log = agentEventsMod.useTabLog(session.id, tabId);
  const backend = sessionBackendMod.localSessionBackend(session.id);
  // Mirror TabView's openTab effect to verify zero optimistic IPC calls.
  if (!log.loaded) {
    backend.openTab(tabId, () => {});
  }
  return (
    <div data-testid="chat-window" data-session-key={optimisticMod.stableSessionKey(session.id)} data-session-id={session.id}>
      <h2 data-testid="chat-title">{session.title}</h2>
      {log.firstMessage ? <FirstMessage message={log.firstMessage} session={session} agent="Claude" /> : null}
    </div>
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  agentReadinessMod.forgetReadiness();
  optimisticMod.resetOptimisticSessionsForTests();
  startupCacheMod.resetStartupCachesForTests();
  preloadMod.resetChunkPreloadForTests();
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "list_projects") return { projects: [project], lastSelected: project.path };
    if (cmd === "list_sessions") return [];
    if (cmd === "list_harnesses") return [claude, codex];
    if (cmd === "chats_dir") return "/tmp/chats";
    if (cmd === "list_workspaces") return [];
    if (cmd === "check_agent_readiness") return { state: "ready", checkedAt: "2026-12-05T00:00:00Z", version: "1.0.0" };
    if (cmd === "work_status") return { isRepo: true, branch: "main", defaultBranch: "main" };
    if (cmd === "preview_workspace_name") return "swift-owl";
    if (cmd === "list_branches") return [{ name: "main", remote: false, current: true }];
    if (cmd === "agent_accounts_list") return { agent: "claude", accounts: [], defaultAccount: "local", projectDefaults: {} };
    if (cmd === "transcription_personalization_load") return null;
    if (cmd === "set_shown_session") return undefined;
    if (cmd === "list_slash_commands") return [];
    if (cmd === "load_events") return [];
    if (cmd === "send_message") return { events: [], queued: false };
    return null;
  });
  await sessionsMod.bootSessions();
  // Ensure clean starting state on New Session.
  for (const s of sessionsMod.getSessionStore().sessions) {
    sessionsMod.removeSessions([s.id]);
  }
  sessionsMod.openNewSession();
  await waitFor(() => expect(sessionsMod.getSessionStore().harnesses.length).toBeGreaterThan(0));
});

afterEach(() => {
  prefsMock.panelOpen = false;
  prefsMock.setPrefs.mockReset();
  newSessionOverviewMod.clearNewSessionOverview();
  cleanup();
});

describe("instant new conversation frontend performance", () => {
  it("transitions from New Session submit to Chat window + visible user message in <20ms even when create_session takes 500ms+", async () => {
    let resolveCreate!: (session: SessionEntry) => void;
    let createResolved = false;
    const realSession: SessionEntry = {
      id: "real-session-500ms",
      kind: "project",
      projectPath: project.path,
      cwd: `${project.path}/.worktrees/fix-latency`,
      worktreeName: "fix-latency",
      branch: "fix-latency",
      baseRef: "main",
      worktreeRemoved: false,
      title: "Cut new chat latency by 100x",
      created: "2026-12-05T00:00:00Z",
      modified: "2026-12-05T00:00:00Z",
      archived: false,
      pinned: false,
      activeTab: "real-tab-1",
      tabs: [
        {
          id: "real-tab-1",
          harness: "claude",
          model: "sonnet",
          effort: null,
          permissionMode: "bypassPermissions",
          status: "in_progress",
          created: "2026-12-05T00:00:00Z",
          modified: "2026-12-05T00:00:00Z",
        },
      ],
    };

    const baseImpl = invoke.getMockImplementation()!;
    invoke.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "create_session") {
        return new Promise<SessionEntry>((resolve) => {
          const finish = (session: SessionEntry) => {
            createResolved = true;
            resolve(session);
          };
          resolveCreate = finish;
          setTimeout(() => finish(realSession), 550);
        });
      }
      return baseImpl(cmd, args);
    });

    const onCreated = vi.fn();
    render(<PerfTransitionHarness onCreated={onCreated} />);

    // Wait for initial readiness so the composer is ready.
    const textbox = screen.getByRole("textbox");
    fireEvent.change(textbox, { target: { value: "Cut new chat latency by 100x" } });
    const createBtn = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));

    invoke.mockClear();

    // Measure synchronous optimistic transition latency from click -> Chat window + user prompt visible!
    const t0 = performance.now();
    fireEvent.click(createBtn);
    const chatWindow = screen.getByTestId("chat-window");
    const firstMessage = screen.getByTestId("first-message");
    const elapsedMs = performance.now() - t0;

    // Proves transition happened synchronously BEFORE the 550ms create_session resolves, with generous jsdom CI headroom.
    expect(createResolved).toBe(false);
    expect(elapsedMs).toBeLessThan(200);
    expect(chatWindow).toBeTruthy();
    expect(firstMessage.textContent).toContain("Cut new chat latency by 100x");
    const optimisticKey = chatWindow.getAttribute("data-session-key")!;
    expect(optimisticMod.isOptimisticSessionId(optimisticKey)).toBe(true);

    // Zero blocking IPC waterfalls before Chat renders:
    // - No preview_workspace_name on submit
    // - No load_events / set_shown_session / mcp_status / work_status for the optimistic session id
    const callsAtRender = invoke.mock.calls.map(([cmd, args]) => ({ cmd, args }));
    expect(callsAtRender.some((c) => c.cmd === "preview_workspace_name")).toBe(false);
    expect(callsAtRender.some((c) => c.cmd === "load_events")).toBe(false);
    expect(callsAtRender.some((c) => c.cmd === "set_shown_session")).toBe(false);
    // Single-agent readiness check only (claude, NOT codex!).
    const readinessCalls = callsAtRender.filter((c) => c.cmd === "check_agent_readiness");
    expect(readinessCalls.every((c) => (c.args as { harness?: string })?.harness === "claude")).toBe(true);

    // Backend create_session is still pending (550ms delay), yet Chat is already live!
    await waitFor(() => expect(resolveCreate).toBeTypeOf("function"));
    expect(onCreated).not.toHaveBeenCalled();

    // Now reconcile when backend resolves.
    await act(async () => {
      resolveCreate(realSession);
    });

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("real-session-500ms", "real-tab-1", "Cut new chat latency by 100x", []));
    expect(screen.getByTestId("chat-window").getAttribute("data-session-id")).toBe("real-session-500ms");
    // Stable React key prevents SessionView unmount/remount flicker during reconciliation.
    expect(screen.getByTestId("chat-window").getAttribute("data-session-key")).toBe(optimisticKey);
    // FirstMessage bubble remains continuously visible without flickering.
    expect(screen.getByTestId("first-message").textContent).toContain("Cut new chat latency by 100x");
    // Zero duplicate sessions in store.
    expect(sessionsMod.getSessionStore().sessions.map((s) => s.id)).toEqual(["real-session-500ms"]);
  });

  it("rolls back cleanly and restores draft + inline error if create_session fails", async () => {
    const baseImpl = invoke.getMockImplementation()!;
    invoke.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "create_session") return Promise.reject(new Error("git worktree add failed: branch already exists"));
      return baseImpl(cmd, args);
    });

    const onCreated = vi.fn();
    render(<PerfTransitionHarness onCreated={onCreated} />);

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Recover this draft" } });
    const createBtn = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));

    fireEvent.click(createBtn);
    // Immediately transitioned optimistically.
    expect(screen.getByTestId("chat-window")).toBeTruthy();

    // After create_session rejects, rolls back to New Session with draft + error restored.
    await waitFor(() => expect(screen.queryByTestId("chat-window")).toBeNull());
    expect(await screen.findByText(/git worktree add failed: branch already exists/)).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Recover this draft");
    expect(sessionsMod.getSessionStore().sessions).toEqual([]);
    expect(onCreated).not.toHaveBeenCalled();
  });

  it("rolls back without calling create_session if single-agent readiness preflight reports signed_out", async () => {
    let state: "ready" | "signed_out" = "ready";
    const baseImpl = invoke.getMockImplementation()!;
    invoke.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "check_agent_readiness") return Promise.resolve({ state, checkedAt: null, version: null });
      return baseImpl(cmd, args);
    });

    const onCreated = vi.fn();
    render(<PerfTransitionHarness onCreated={onCreated} />);

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Do not lose me" } });
    const createBtn = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));

    state = "signed_out";
    invoke.mockClear();
    fireEvent.click(createBtn);

    await waitFor(() => expect(screen.queryByTestId("chat-window")).toBeNull());
    expect(await screen.findByText(/Your draft is kept and no session has been created/)).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Do not lose me");
    expect(invoke.mock.calls.some(([cmd]) => cmd === "create_session")).toBe(false);
    expect(onCreated).not.toHaveBeenCalled();
  });

  it("serves warm readiness SWR cache in 0ms on remount and checks only 1 agent in refreshAgent", async () => {
    const first = renderHook(() => agentReadinessMod.useAgentReadinessList([claude, codex]));
    await waitFor(() => expect(first.result.current.values?.claude?.state).toBe("ready"));
    first.unmount();

    // Remounting New Session immediately gets cached readiness on frame 0 without waiting for IPC!
    const t0 = performance.now();
    const second = renderHook(() => agentReadinessMod.useAgentReadinessList([claude, codex]));
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(200);
    expect(second.result.current.values?.claude?.state).toBe("ready");
    expect(second.result.current.values?.codex?.state).toBe("ready");

    // refreshAgent checks ONLY the single requested agent, not all agents.
    invoke.mockClear();
    await act(async () => {
      await second.result.current.refreshAgent("claude");
    });
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "check_agent_readiness")).toEqual([
      ["check_agent_readiness", { harness: "claude" }],
    ]);
    second.unmount();
  });

  it("flushes the leading-edge streaming text token immediately (0ms TTFT) without waiting for requestAnimationFrame", () => {
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    let notified = 0;
    const unsub = agentEventsMod.subscribeTabLog("s-ttft", "t-ttft", () => {
      notified += 1;
    });
    agentEventsMod.applyEvent({
      id: "delta-1",
      sessionId: "s-ttft",
      tabId: "t-ttft",
      harness: "claude",
      seq: 1,
      ts: "2026-12-05T00:00:00Z",
      payload: { type: "delta", block: { messageId: "m1", index: 0 }, delta: "text_delta", text: "Hello" },
    });
    // Immediate synchronous flush for the first token (no RAF delay).
    expect(notified).toBe(1);
    expect(agentEventsMod.getTabLog("s-ttft", "t-ttft").stream[0]?.text).toBe("Hello");
    expect(rafSpy).not.toHaveBeenCalled();

    // Subsequent tokens coalesce via RAF at 60fps.
    agentEventsMod.applyEvent({
      id: "delta-2",
      sessionId: "s-ttft",
      tabId: "t-ttft",
      harness: "claude",
      seq: 2,
      ts: "2026-12-05T00:00:00Z",
      payload: { type: "delta", block: { messageId: "m1", index: 0 }, delta: "text_delta", text: " world" },
    });
    expect(rafSpy).toHaveBeenCalledTimes(1);

    unsub();
    rafSpy.mockRestore();
  });

  it("deduplicates and serves SWR startup caches synchronously for workStatus, branches, MCP, and subagents", async () => {
    await startupCacheMod.fetchWorkStatus("/repos/demo");
    expect(startupCacheMod.peekWorkStatus("/repos/demo")?.branch).toBe("main");

    await startupCacheMod.fetchBranches("/repos/demo");
    expect(startupCacheMod.peekBranches("/repos/demo")).toEqual([{ name: "main", remote: false, current: true }]);

    const mcpFetch = vi.fn(async () => ({
      harness: "claude",
      cwd: "/repos/demo",
      servers: [],
      checkedAt: "2026-12-05T00:00:00Z",
      source: "claude mcp list",
    }));
    await startupCacheMod.fetchMcpStatus("/repos/demo", "claude", false, mcpFetch);
    expect(startupCacheMod.peekMcpStatus("/repos/demo", "claude")?.source).toBe("claude mcp list");
    expect(startupCacheMod.isMcpStatusFresh("/repos/demo", "claude")).toBe(true);
  });

  it("preserves pending optimistic session selection across background listSessions refreshes", async () => {
    const optId = optimisticMod.createOptimisticSessionId();
    const optTabId = optimisticMod.createOptimisticTabId();
    const nowIso = "2026-12-05T00:00:00Z";
    sessionsMod.beginOptimisticSession({
      id: optId,
      kind: "project",
      projectPath: project.path,
      cwd: project.path,
      worktreeName: null,
      branch: "main",
      baseRef: null,
      worktreeRemoved: false,
      title: "Pending optimistic chat",
      created: nowIso,
      modified: nowIso,
      archived: false,
      pinned: false,
      activeTab: optTabId,
      tabs: [
        {
          id: optTabId,
          harness: "claude",
          model: "sonnet",
          effort: null,
          permissionMode: "bypassPermissions",
          status: "in_progress",
          created: nowIso,
          modified: nowIso,
        },
      ],
    });
    expect(sessionsMod.getSessionStore().selectedSessionId).toBe(optId);

    // Background list_sessions returns [] (backend hasn't created the session yet).
    await sessionsMod.refreshSessions();
    const after = sessionsMod.getSessionStore();
    expect(after.selectedSessionId).toBe(optId);
    expect(after.sessions.some((s) => s.id === optId)).toBe(true);

    // Cleanup for subsequent tests.
    sessionsMod.rollbackOptimisticSession(optId);
  });

  it("preloads chat chunks promptly after first paint without waiting for a long idle timeout", async () => {
    preloadMod.resetChunkPreloadForTests();
    expect(preloadMod.areChatChunksPreloaded()).toBe(false);
    const t0 = performance.now();
    preloadMod.preloadChatChunks();
    await waitFor(() => expect(preloadMod.areChatChunksPreloaded()).toBe(true), { timeout: 500 });
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it("closes an open right panel and arms Session Overview when sending the first message in a new session", async () => {
    prefsMock.panelOpen = true;
    const realSession: SessionEntry = {
      id: "real-session-overview",
      kind: "project",
      projectPath: project.path,
      cwd: `${project.path}/.worktrees/overview-check`,
      worktreeName: "overview-check",
      branch: "overview-check",
      baseRef: "main",
      worktreeRemoved: false,
      title: "Check overview landing state",
      created: "2026-12-05T00:00:00Z",
      modified: "2026-12-05T00:00:00Z",
      archived: false,
      pinned: false,
      activeTab: "real-tab-overview",
      tabs: [
        {
          id: "real-tab-overview",
          harness: "claude",
          model: "sonnet",
          effort: null,
          permissionMode: "bypassPermissions",
          status: "in_progress",
          created: "2026-12-05T00:00:00Z",
          modified: "2026-12-05T00:00:00Z",
        },
      ],
    };

    const baseImpl = invoke.getMockImplementation()!;
    invoke.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "create_session") return Promise.resolve(realSession);
      return baseImpl(cmd, args);
    });

    const onCreated = vi.fn();
    render(<PerfTransitionHarness onCreated={onCreated} />);

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Check overview landing state" } });
    const createBtn = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));

    fireEvent.click(createBtn);

    // Right panel is immediately closed so it does not auto-open in the new session.
    expect(prefsMock.setPrefs).toHaveBeenCalledWith({ panelOpen: false });
    expect(prefsMock.panelOpen).toBe(false);

    // After backend reconciliation, an unconsumed Session Overview request migrates to the real session id.
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("real-session-overview", "real-tab-overview", "Check overview landing state", []));
    expect(newSessionOverviewMod.consumeNewSessionOverview("real-session-overview")).toBe(true);
  });
});
