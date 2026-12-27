/**
 * First launch on a Mac with no agent (PRO-152): from the unified Home / Start
 * screen to a signed-in agent without leaving it, against a stubbed installer.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { HarnessInfo } from "@/types/session";
import type { AgentReadiness } from "@/lib/agentReadiness";

const { invoke, listen, store, sessions, setup, pty } = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  store: {
    harnesses: [] as HarnessInfo[],
    projects: [],
    sessions: [],
    workspaces: {},
    loaded: true,
    selectedProject: null,
    newSessionPreset: null,
    newSessionChat: false,
    newSessionSectionId: null,
    startFromRequest: 0,
    cloudSessionPreset: null,
    machineSessionPreset: null,
  },
  sessions: {
    addProject: vi.fn(),
    openNewSession: vi.fn(),
    startSessionIn: vi.fn(),
    refreshHarnesses: vi.fn(),
  },
  setup: { start: vi.fn() },
  pty: { kill: vi.fn(async () => {}), resize: vi.fn(async () => {}) },
}));

vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    errorMessage: String,
    files: { ...actual.files, droppedText: vi.fn(async () => null) },
    agentSetup: setup,
    pty,
  };
});
vi.mock("@/lib/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/account")>();
  const state = { ready: true, busy: false, status: { state: "signed-in" as const } };
  return { ...actual, signIn: vi.fn(), getAccount: () => state, useAccount: () => state };
});
vi.mock("@/lib/prefs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/prefs")>();
  const prefs = { ...actual.getPrefs(), projectsDir: null, lastMode: "manual", lastAgent: "claude", bypassConfirmed: false, useWorktree: true, onboardingStatus: "dismissed" as const };
  return { ...actual, setPrefs: vi.fn(), getPrefs: () => prefs, usePrefs: () => prefs };
});
vi.mock("@/lib/sessions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sessions")>();
  return { ...actual, ...sessions, useSessionStore: () => store };
});
vi.mock("@/lib/terminal", () => ({ disposeInstance: vi.fn(), peekInstance: () => undefined }));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: ({ id }: { id: string }) => <div data-testid="terminal-view" data-pane={id} /> }));

const { StartScreen } = await import("./StartScreen");
const { resetAgentSetupFlows } = await import("@/lib/agentSetupFlow");
const { forgetReadiness } = await import("@/lib/agentReadiness");

const caps = { images: true, steer: true, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: true, resume: true };
const agent = (id: string, name: string): HarnessInfo => ({
  id,
  name,
  binary: id,
  available: false,
  installable: true,
  installHint: `install ${id}`,
  installUrl: `https://example.com/${id}`,
  caps,
});

let installed: Record<string, AgentReadiness["state"]> = {};
const handlers = new Set<(event: { payload: unknown }) => void>();
const exit = (id: string, code: number) => act(async () => handlers.forEach((handler) => handler({ payload: { id, code } })));

beforeEach(() => {
  vi.clearAllMocks();
  forgetReadiness();
  resetAgentSetupFlows();
  handlers.clear();
  installed = { claude: "missing", codex: "missing" };
  store.harnesses = [agent("claude", "Claude Code"), agent("codex", "Codex")];
  sessions.refreshHarnesses.mockImplementation(async () => {
    store.harnesses = store.harnesses.map((harness) => ({ ...harness, available: installed[harness.id] !== "missing" }));
  });
  listen.mockImplementation(async (event: string, handler: (event: { payload: unknown }) => void) => {
    if (event === "pty_exit") handlers.add(handler);
    return () => handlers.delete(handler);
  });
  invoke.mockImplementation(async (command: string, args: { harness?: string }) => {
    if (command === "check_agent_readiness" && args?.harness) {
      return { state: installed[args.harness], checkedAt: "2026-11-06T09:00:00Z", version: installed[args.harness] === "missing" ? null : "2.1.318" };
    }
    return null;
  });
  setup.start.mockResolvedValue(undefined);
});
afterEach(cleanup);

const notice = () => screen.getByTestId("new-session-notices");

describe("first run with no agent installed (PRO-152)", () => {
  it("installs, signs in and clears the setup notice once ready", async () => {
    render(<TooltipProvider><StartScreen onOpenSettings={vi.fn()} /></TooltipProvider>);
    const installBtn = await screen.findByRole("button", { name: "Install Claude Code and sign in" });
    fireEvent.click(installBtn);

    await waitFor(() => expect(setup.start).toHaveBeenCalledTimes(1));
    const [pane, harness, step] = setup.start.mock.calls[0];
    expect([harness, step]).toEqual(["claude", "install"]);
    expect(within(notice()).getByTestId("terminal-view").getAttribute("data-pane")).toBe(pane);

    installed.claude = "signed_out";
    await exit(pane, 0);
    await waitFor(() => expect(setup.start).toHaveBeenCalledTimes(2));
    expect(setup.start.mock.calls[1].slice(0, 3)).toEqual([pane, "claude", "login"]);
    expect(store.harnesses[0].available).toBe(true);

    installed.claude = "ready";
    await exit(pane, 0);
    await waitFor(() => expect(within(notice()).queryByTestId("terminal-view")).toBeNull());
    expect(pty.kill).toHaveBeenCalledWith(pane);
  });

  it("offers a retry when the network is down, and finishes once it is back", async () => {
    render(<TooltipProvider><StartScreen onOpenSettings={vi.fn()} /></TooltipProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Install Claude Code and sign in" }));
    await waitFor(() => expect(setup.start).toHaveBeenCalledTimes(1));
    const pane = setup.start.mock.calls[0][0];

    await exit(pane, 71);
    expect(within(notice()).getByRole("alert").textContent).toMatch(/Could not reach the provider/);

    fireEvent.click(within(notice()).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(setup.start).toHaveBeenCalledTimes(2));
    installed.claude = "signed_out";
    await exit(pane, 0);
    await waitFor(() => expect(setup.start).toHaveBeenCalledTimes(3));
    installed.claude = "ready";
    await exit(pane, 0);
    await waitFor(() => expect(within(notice()).queryByRole("alert")).toBeNull());
  });
});
