import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessInfo, Project, SessionEntry } from "@/types/session";
import type { Issue, PullRequest } from "@/lib/api";
import type { OptimisticRollback } from "@/lib/optimisticSession";

const { invoke, listen, dragDropListener } = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(async () => () => {}),
  dragDropListener: vi.fn(async () => () => {}),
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
    panelOpen: false,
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
    panelOpen: false,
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
  setPrefs: vi.fn(),
  subscribePrefs: () => () => {},
  forgetSidebarWindow: vi.fn(),
  pruneSidebarWindows: vi.fn(),
  sidebarChatWindowLabels: () => [],
}));


const project: Project = { path: "/repos/demo", name: "demo", kind: "git" } as Project;
const claude: HarnessInfo = { id: "claude", name: "Claude", available: true, installHint: "", path: "/bin/claude" } as HarnessInfo;

const sessionsMod = await import("@/lib/sessions");
const agentEventsMod = await import("@/lib/agentEvents");
const agentReadinessMod = await import("@/lib/agentReadiness");
const optimisticMod = await import("@/lib/optimisticSession");
const startupCacheMod = await import("@/lib/startupCache");
const preloadMod = await import("@/lib/preloadChunks");
const draftsMod = await import("@/lib/drafts");
const experimentalMod = await import("@/lib/experimentalSettings");
const { DEFAULT_PIPELINE_SETTINGS } = await import("@/lib/issuePipeline");
const { NewSessionView } = await import("./NewSessionView");
const { FirstMessage } = await import("@/components/chat/FirstMessage");

/** A project whose sessions start with "Merge when green" on, so Create starts a pipeline. */
const automated: Project = { path: "/repos/auto", name: "auto", kind: "git", issuePipeline: { ...DEFAULT_PIPELINE_SETTINGS, autoMerge: true, resolveConflicts: true } } as Project;

const issue: Issue = {
  provider: "github", id: "I_1", identifier: "#42", number: 42, title: "Fix the flaky login", url: "https://example.test/issues/42",
  state: "OPEN", stateType: "open", labels: [], updatedAt: "2026-12-05T00:00:00Z", body: "Steps",
};
const pr = {
  number: 7, title: "Speed up boot", url: "https://example.test/pull/7", state: "OPEN", isDraft: false, base: "main", head: "speed-boot",
  additions: 1, deletions: 1, mergeable: "MERGEABLE",
} as PullRequest;

/** AppShell's switch: the form while nothing is selected, the chat once a session is. The form unmounts. */
function Shell({ onCreated, quick }: { onCreated: (sessionId: string, tabId: string, text: string) => void; quick?: boolean }) {
  const store = sessionsMod.useSessionStore();
  const selected = store.sessions.find((s) => s.id === store.selectedSessionId) ?? null;
  if (selected) return <ChatStandIn session={selected} />;
  return <NewSessionView onCreated={onCreated} quick={quick} />;
}

function ChatStandIn({ session }: { session: SessionEntry }) {
  const tab = session.tabs[0];
  const log = agentEventsMod.useTabLog(session.id, tab.id);
  return (
    <div data-testid="chat-window" data-session-id={session.id}>
      {log.firstMessage ? <FirstMessage message={log.firstMessage} session={session} agent="Claude" /> : null}
    </div>
  );
}

function realSession(over: Partial<SessionEntry> = {}): SessionEntry {
  return {
    id: "real-1", kind: "project", projectPath: project.path, cwd: `${project.path}/.worktrees/x`, worktreeName: "x", branch: "x", baseRef: "main",
    worktreeRemoved: false, title: "t", created: "2026-12-05T00:00:00Z", modified: "2026-12-05T00:00:00Z", archived: false, pinned: false,
    activeTab: "real-tab-1",
    tabs: [{ id: "real-tab-1", harness: "claude", model: "sonnet", effort: null, permissionMode: "bypassPermissions", status: "in_progress", created: "2026-12-05T00:00:00Z", modified: "2026-12-05T00:00:00Z" }],
    ...over,
  } as SessionEntry;
}

/** Puts a failed start in the store as `rollbackOptimisticSession` does when the backend refuses one. */
function failedStart(over: Partial<OptimisticRollback>) {
  act(() => {
    optimisticMod.saveOptimisticRollback({ text: "", error: "create failed", images: [], files: [], projectPath: project.path, quick: false, modal: false, ...over });
  });
}

const textbox = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const createCalls = () => invoke.mock.calls.filter(([cmd]) => cmd === "create_session").map(([, args]) => (args as { req: Record<string, unknown> }).req);

beforeEach(async () => {
  vi.clearAllMocks();
  agentReadinessMod.forgetReadiness();
  optimisticMod.resetOptimisticSessionsForTests();
  startupCacheMod.resetStartupCachesForTests();
  preloadMod.resetChunkPreloadForTests();
  experimentalMod.resetExperimentalSettingsForTests();
  invoke.mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === "create_session") throw new Error("git worktree add failed");
    if (cmd === "create_quick_chat") throw new Error("scratch folder could not be made");
    return baseAnswer(cmd, args);
  });
  await sessionsMod.bootSessions();
  for (const s of sessionsMod.getSessionStore().sessions) sessionsMod.removeSessions([s.id]);
  sessionsMod.openNewSession();
  sessionsMod.startSessionIn(project.path, null);
  await waitFor(() => expect(sessionsMod.getSessionStore().harnesses.length).toBeGreaterThan(0));
});

afterEach(() => {
  cleanup();
});

async function pressCreate(name = "Create") {
  const create = screen.getByRole("button", { name });
  await waitFor(() => expect(create.hasAttribute("disabled")).toBe(false));
  fireEvent.click(create);
}

describe("a failed optimistic start puts the whole form back", () => {
  it("restores the picked issue after the form was unmounted by the optimistic switch", async () => {
    render(<Shell onCreated={vi.fn()} />);
    failedStart({ text: "Look at this", issue });
    expect(await screen.findByTestId("picked-issue")).toBeTruthy();
    expect(textbox().value).toBe("Look at this");

    await pressCreate();
    // The form is gone while the session is being created.
    await waitFor(() => expect(screen.queryByTestId("picked-issue")).toBeNull());
    // create_session refused: the form comes back with the issue, prompt and error.
    expect(await screen.findByTestId("picked-issue")).toBeTruthy();
    expect(screen.getByTestId("picked-issue").textContent).toContain("#42 Fix the flaky login");
    expect(textbox().value).toBe("Look at this");
    expect(await screen.findByText(/git worktree add failed/)).toBeTruthy();
    expect(sessionsMod.getSessionStore().sessions).toEqual([]);
  });

  it("restores the picked pull request and the checkout branch", async () => {
    render(<Shell onCreated={vi.fn()} />);
    failedStart({ text: "Carry on", pullRequest: pr });
    expect(await screen.findByTestId("picked-pr")).toBeTruthy();

    await pressCreate();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(createCalls()[0]).toMatchObject({ checkoutPr: 7, useWorktree: true });
    expect(await screen.findByTestId("picked-pr")).toBeTruthy();
    expect(screen.getByTestId("picked-pr").textContent).toContain("#7 Speed up boot");

    cleanup();
    optimisticMod.resetOptimisticSessionsForTests();
    render(<Shell onCreated={vi.fn()} />);
    failedStart({ text: "On that branch", checkoutBranch: "feature/login" });
    expect(await screen.findByTestId("picked-branch")).toBeTruthy();
    await pressCreate();
    await waitFor(() => expect(createCalls()).toHaveLength(2));
    expect(createCalls()[1]).toMatchObject({ checkoutBranch: "feature/login", useWorktree: true });
    expect(await screen.findByTestId("picked-branch")).toBeTruthy();
  });

  it("restores Orchestrate, and the next Create orchestrates again", async () => {
    experimentalMod.noteExperimentalSettings({ nativeCodex: false, orchestratorRuns: true, localVmTasks: false, experimentalChatTerminalHandoff: false, experimentalLegacyPtyAgent: false });
    render(<Shell onCreated={vi.fn()} />);
    failedStart({ text: "Plan the run", orchestrate: true });
    expect(await screen.findByTestId("picked-orchestrate")).toBeTruthy();

    await pressCreate();
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(createCalls()[0]).toMatchObject({ orchestrate: true });
    // Refused again: Orchestrate is still chosen.
    expect(await screen.findByTestId("picked-orchestrate")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove Orchestrate" }));
    expect(screen.queryByTestId("picked-orchestrate")).toBeNull();
  });

  it("restores the automation switches as they were", async () => {
    act(() => sessionsMod.startSessionIn(automated.path, null));
    invoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "create_session") return realSession({ projectPath: automated.path });
      if (cmd === "issue_pipeline_start") throw new Error("pipeline should not start");
      return baseAnswer(cmd, args);
    });
    const onCreated = vi.fn();
    render(<Shell onCreated={onCreated} />);
    failedStart({ text: "No automation this time", projectPath: automated.path, pipeline: { autoMerge: false, resolveConflicts: false } });
    await waitFor(() => expect(textbox().value).toBe("No automation this time"));

    await pressCreate();
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(invoke.mock.calls.some(([cmd]) => cmd === "issue_pipeline_start")).toBe(false);
  });

  it("restores a chat's folder", async () => {
    render(<Shell onCreated={vi.fn()} quick />);
    failedStart({ text: "In my notes", projectPath: null, quick: true, quickCwd: "/Users/me/notes" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Working directory" }).textContent).toContain("notes"));

    await pressCreate("Ask");
    await waitFor(() => expect(invoke.mock.calls.some(([cmd]) => cmd === "create_quick_chat")).toBe(true));
    expect((invoke.mock.calls.find(([cmd]) => cmd === "create_quick_chat")![1] as { req: { cwd: string } }).req.cwd).toBe("/Users/me/notes");
    expect(await screen.findByText(/scratch folder could not be made/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Working directory" }).textContent).toContain("notes");
    expect(textbox().value).toBe("In my notes");
  });
});

describe("a failed start goes only to its own form", () => {
  it("is not taken by another project's form", async () => {
    render(<Shell onCreated={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeTruthy());
    failedStart({ text: "For the other project", projectPath: "/repos/other" });
    expect(textbox().value).toBe("");
    expect(screen.queryByText(/create failed/)).toBeNull();
    expect(optimisticMod.peekOptimisticRollback({ kind: "project", projectPath: "/repos/other" })?.text).toBe("For the other project");
  });

  it("never overwrites a draft: it comes back once the box is empty", async () => {
    render(<Shell onCreated={vi.fn()} />);
    fireEvent.change(textbox(), { target: { value: "A new draft" } });
    failedStart({ text: "The prompt that failed", error: "worktree busy" });
    expect(textbox().value).toBe("A new draft");
    expect(await screen.findByText(/worktree busy The prompt that did not start comes back here once this box is empty/)).toBeTruthy();

    fireEvent.change(textbox(), { target: { value: "" } });
    await waitFor(() => expect(textbox().value).toBe("The prompt that failed"));
    expect(optimisticMod.peekOptimisticRollback({ kind: "project", projectPath: project.path })).toBeNull();
  });
});

describe("a failure after the session exists", () => {
  it("keeps the real session and says on it that automation did not start, never orphaning it", async () => {
    act(() => sessionsMod.startSessionIn(automated.path, null));
    const real = realSession({ id: "real-auto", projectPath: automated.path, activeTab: "real-auto-tab", tabs: [{ ...realSession().tabs[0], id: "real-auto-tab" }] });
    invoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "create_session") return real;
      if (cmd === "issue_pipeline_start") throw new Error("pipelines are switched off for this repository");
      return baseAnswer(cmd, args);
    });
    const onCreated = vi.fn();
    render(<Shell onCreated={onCreated} />);
    fireEvent.change(textbox(), { target: { value: "Ship the fix" } });
    await pressCreate();

    await waitFor(() => expect(screen.getByTestId("chat-window").getAttribute("data-session-id")).toBe("real-auto"));
    expect(screen.getByTestId("first-message").textContent).toContain("Automation did not start: pipelines are switched off for this repository");
    expect(sessionsMod.getSessionStore().sessions.map((s) => s.id)).toEqual(["real-auto"]);
    expect(sessionsMod.getSessionStore().selectedSessionId).toBe("real-auto");
    // The prompt is in the session's composer, to send without automation.
    expect(draftsMod.getDraft("real-auto-tab")).toBe("Ship the fix");
    expect(onCreated).not.toHaveBeenCalled();
    // Nothing went back to the New Session form.
    expect(optimisticMod.peekOptimisticRollback({ kind: "project", projectPath: automated.path })).toBeNull();
  });
});

/** The answers every test starts with, for tests that override a few commands. */
function baseAnswer(cmd: string, _args?: unknown): unknown {
  if (cmd === "list_projects") return { projects: [project, automated], lastSelected: project.path };
  if (cmd === "list_sessions") return [];
  if (cmd === "list_harnesses") return [claude];
  if (cmd === "chats_dir") return "/tmp/chats";
  if (cmd === "list_workspaces") return [];
  if (cmd === "check_agent_readiness") return { state: "ready", checkedAt: "2026-12-05T00:00:00Z", version: "1.0.0" };
  if (cmd === "work_status") return { isRepo: true, branch: "main", defaultBranch: "main" };
  if (cmd === "preview_workspace_name") return "swift-owl";
  if (cmd === "list_branches") return [{ name: "main", remote: false, current: true }];
  if (cmd === "agent_accounts_list") return { agent: "claude", accounts: [], defaultAccount: "local", projectDefaults: {} };
  return null;
}
