import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  events: [] as unknown[],
  showError: vi.fn(),
  views: { views: {} as Record<string, string>, errors: {}, info: {}, switching: {}, waiting: {} },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/changes", () => ({ changeRange: () => ({}), useChanges: () => ({ files: [] }) }));
vi.mock("@/lib/tabViews", () => ({
  useTabViews: () => mocks.views,
  isPtyFirst: () => false,
  startTabAgent: vi.fn(),
  terminalPaneId: (id: string) => id,
  clearTabViewError: vi.fn(),
  forgetTabView: vi.fn(),
  leaveTerminalView: vi.fn(),
}));
vi.mock("@/components/raccoon/Raccoon", () => ({ Raccoon: () => null, RaccoonRunner: () => null, RaccoonScene: () => null }));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: () => null }));
vi.mock("@/components/chat/Dictation", () => ({
  DictationStatus: () => null,
  MicButton: () => null,
  useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("./ContinuationDialog", () => ({ ContinuationDialog: () => null }));
vi.mock("@/lib/errorToasts", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/errorToasts")>()), showError: mocks.showError }));

import { TabView } from "./TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { refreshHarnesses, upsertSession, useSessionStore } from "@/lib/sessions";
import { refreshModels } from "@/lib/models";
import type { FavouriteModel } from "@/lib/favourites";
import { setPrefs } from "@/lib/prefs";
import { OPTIMISTIC_SESSION_PREFIX } from "@/lib/optimisticSession";
import { RECOVERY_PROMPT } from "@/lib/recovery";
import { applyLiveTab } from "@/lib/cloudAgents";
import type { AgentTabInfo } from "@terminalx/portable/workspace";
import type { SessionBackend } from "@/lib/sessionBackend";

class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const MULTI_PROVIDER_MODELS = [
  { harness: "codex", id: "gpt-5.4", label: "GPT-5.4", efforts: ["medium", "high"], defaultEffort: "medium" },
  { harness: "claude", id: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { harness: "claude", id: "claude-sonnet-5-5", label: "Sonnet 5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { harness: "opencode", id: "deepseek-r1", label: "DeepSeek R1", efforts: [], defaultEffort: null },
  { harness: "gemini", id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", efforts: [], defaultEffort: null },
];

const HARNESSES = [
  { id: "claude", name: "Claude Code", available: true },
  { id: "codex", name: "Codex", available: true },
  { id: "opencode", name: "OpenCode", available: true },
  { id: "gemini", name: "Gemini", available: false },
];

let session: SessionEntry;

function Harness() {
  const current = useSessionStore().sessions.find((s) => s.id === session.id)!;
  return (
    <TooltipProvider>
      <TabView session={current} tab={current.tabs[0]} active />
    </TooltipProvider>
  );
}

const fav = (provider: string, model: string, effort: string | null = null): FavouriteModel => ({ provider, model, effort, fast: false });
async function composer() {
  return waitFor(() => {
    const el = document.querySelector<HTMLElement>("[data-composer]");
    expect(el).toBeTruthy();
    return el!;
  });
}

beforeEach(async () => {
  setPrefs({ favourites: [], favouritesMigrated: true });
  mocks.events = [];
  const id = `loadout-${Math.random().toString(36).slice(2)}`;
  session = {
    id,
    projectPath: "/workspace",
    cwd: "/workspace",
    title: "Loadouts test",
    created: "",
    modified: "",
    archived: false,
    pinned: false,
    worktreeRemoved: false,
    tabs: [
      {
        id: `${id}-tab-1`,
        harness: "claude",
        model: "claude-opus-5-5",
        effort: "high",
        permissionMode: "default",
        status: "idle",
        created: "",
        modified: "",
      },
    ],
  };

  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "list_harnesses") return HARNESSES;
    if (command === "list_models") return MULTI_PROVIDER_MODELS;
    if (command === "load_tab_events") return mocks.events;
    if (command === "add_tab") {
      const tab = (args?.tab ?? {}) as Record<string, unknown>;
      return {
        id: `${session.id}-tab-new`,
        harness: String(tab.harness ?? "codex"),
        model: String(tab.model ?? ""),
        effort: (tab.effort as string | null) ?? null,
        permissionMode: String(tab.permissionMode ?? "default"),
        status: "idle",
        created: "",
        modified: "",
      };
    }
    if (command === "set_tab_model" || command === "set_tab_effort") return null;
    return command.startsWith("list_") ? [] : null;
  });

  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduced-motion"),
    addEventListener() {},
    removeEventListener() {},
  }));

  upsertSession(session);
  await refreshHarnesses();
  await refreshModels();
});

afterEach(() => {
  cleanup();
  setPrefs({ favourites: [], favouritesMigrated: true });
  vi.unstubAllGlobals();
});

describe("TabView model switches main's picker requests (P6, G22)", () => {
  it("keeps the favourite's effort when a recovery retry switches to its model (G22)", async () => {
    setPrefs({ favourites: [fav("claude", "claude-sonnet-5-5", "low")], favouritesMigrated: true });
    const tabId = session.tabs[0].id;
    const at = (seq: number, payload: unknown) => ({ id: `e${seq}`, seq, sessionId: session.id, tabId, harness: "claude", ts: "2026-10-01T10:00:00Z", payload });
    mocks.events = [
      at(1, { type: "user_message", text: "fix the parser", queued: false }),
      at(2, { type: "recovery", kind: "usage_limit" }),
    ];
    render(<Harness />);
    await screen.findByLabelText("Session recovery");
    fireEvent.keyDown(await composer(), { key: "1", code: "Digit1", altKey: true });
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("send_message", expect.objectContaining({ tabId, text: RECOVERY_PROMPT })));
    const order = mocks.invoke.mock.calls.map(([command]) => command).filter((command) => ["set_tab_model", "set_tab_effort", "send_message"].includes(command));
    expect(order).toEqual(["set_tab_model", "set_tab_effort", "send_message"]);
    expect(mocks.invoke).toHaveBeenCalledWith("set_tab_model", { sessionId: session.id, tabId, model: "claude-sonnet-5-5" });
    expect(mocks.invoke).toHaveBeenCalledWith("set_tab_effort", { sessionId: session.id, tabId, effort: "low" });
    // No other agent's tab: the retry stays in this chat.
    expect(mocks.invoke).not.toHaveBeenCalledWith("add_tab", expect.anything());
  });

  it.each([["waited for the limit follow", false], ["the person holds stay", true]] as const)("goes on at once on another model picked at a limit, and the messages that %s", async (_, paused) => {
    setPrefs({ favourites: [fav("claude", "claude-sonnet-5-5")], favouritesMigrated: true });
    const tabId = session.tabs[0].id;
    const at = (seq: number, payload: unknown) => ({ id: `e${seq}`, seq, sessionId: session.id, tabId, harness: "claude", ts: "2026-10-01T10:00:00Z", payload });
    mocks.events = [
      at(1, { type: "user_message", text: "fix the parser", queued: false }),
      at(2, { type: "recovery", kind: "usage_limit" }),
      at(3, { type: "held_queue", queue: { items: [{ id: "q1", text: "then the docs", images: [] }], paused, sending: null, next: null, error: null, ...(paused ? {} : { waitsForLimit: { until: Date.now() + 3_600_000 } }) } }),
    ];
    const answer = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) =>
      command === "send_message" || command === "change_held_queue" ? { queued: false, events: [] } : answer(command, args));
    render(<Harness />);
    await screen.findByText("then the docs");
    fireEvent.keyDown(await composer(), { key: "1", code: "Digit1", altKey: true });
    const order = () => mocks.invoke.mock.calls.map(([command]) => command).filter((command) => ["stop_tab", "set_tab_model", "send_message", "change_held_queue"].includes(command));
    const wentOn = ["stop_tab", "set_tab_model", "send_message"];
    // The stop pauses the queue; it is let go once the chat goes on, so it goes out after that turn.
    await waitFor(() => expect(order()).toEqual(paused ? wentOn : [...wentOn, "change_held_queue"]));
    await act(async () => {});
    expect(order()).toHaveLength(paused ? 3 : 4);
    if (!paused) expect(mocks.invoke).toHaveBeenCalledWith("change_held_queue", { sessionId: session.id, tabId, change: { type: "pause", paused: false } });
  });

  it("says why a favourite does nothing while the session is still being created, instead of failing silently (G22)", async () => {
    const id = `${OPTIMISTIC_SESSION_PREFIX}g22`;
    session = { ...session, id, tabs: [{ ...session.tabs[0], id: `${id}-tab-1` }] };
    upsertSession(session);
    mocks.showError.mockReset();
    setPrefs({ favourites: [fav("claude", "claude-sonnet-5-5", "medium")], favouritesMigrated: true });
    render(<Harness />);
    fireEvent.keyDown(await composer(), { key: "1", code: "Digit1", altKey: true });
    await waitFor(() =>
      expect(mocks.showError).toHaveBeenCalledWith("Couldn't switch to Sonnet 5.5 Medium", expect.stringMatching(/still being created/), expect.objectContaining({ tone: "warning" })),
    );
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_tab_model", expect.anything());
  });

  it("offers the AI Editor in any local tab, not only Claude Code's (P9)", async () => {
    session = { ...session, tabs: [{ ...session.tabs[0], harness: "codex", model: "gpt-5.4", effort: "medium" }] };
    upsertSession(session);
    render(<Harness />);
    await composer();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "fix teh prompt" } });
    fireEvent.click(screen.getByTestId("composer-options-menu"));
    fireEvent.click(await screen.findByTestId("composer-plus-more"));
    const button = screen.getByTestId("composer-overflow-ai-editor") as HTMLButtonElement;
    expect(button.title).not.toMatch(/Claude Code tabs/);
    expect(button.disabled).toBe(false);
  });

  it("replaces an empty remote tab in place with another agent's favourite (P6)", async () => {
    const tabId = session.tabs[0].id;
    // The workspace already lists this empty tab.
    applyLiveTab({ organizationId: "org-1", workspaceId: "ws-1" }, { tabId, sessionId: session.id, agent: "claude", status: "idle", history: [] } as unknown as AgentTabInfo);
    const addSessionTab = vi.fn(async () => ({ tabId: "remote-tab-2" }));
    const closeAgentTab = vi.fn(async () => undefined);
    const remoteClient = {
      connection: { state: "connected" },
      onState: () => () => {},
      hasCapability: () => true,
      addSessionTab,
      closeAgentTab,
      listAgentTabs: vi.fn(async () => []),
      listRuntimeAgents: vi.fn(async () => [{ id: "codex", name: "Codex", models: MULTI_PROVIDER_MODELS.filter((m) => m.harness === "codex") }]),
    };
    const remoteBackend = {
      key: "cloud:org-1:ws-1",
      generation: 1,
      logSessionId: session.id,
      caps: { local: false, write: true, files: true, recovery: false, steer: false },
      modelClient: remoteClient,
      openTab: () => () => {},
      send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), setPermissionMode: vi.fn(),
      setTabStatus: vi.fn(), patchTab: vi.fn(), respondPermission: vi.fn(), answerQuestion: vi.fn(), resendUnsent: vi.fn(), markRead: vi.fn(),
    } as unknown as SessionBackend;
    setPrefs({ favourites: [fav("claude", "claude-sonnet-5-5"), fav("codex", "gpt-5.4", "high")], favouritesMigrated: true });
    render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} backend={remoteBackend} active />
      </TooltipProvider>,
    );
    fireEvent.keyDown(await composer(), { key: "2", code: "Digit2", altKey: true });
    await waitFor(() => expect(addSessionTab).toHaveBeenCalledWith(session.id, expect.objectContaining({ agent: "codex", model: "gpt-5.4" })));
    await waitFor(() => expect(closeAgentTab).toHaveBeenCalledWith(session.id, tabId, true));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("asks a remote tab once for its MCP servers while the menu that shows them is open, however often it is drawn", async () => {
    const mcpStatus = vi.fn(async () => ({ harness: "claude", cwd: "/w", servers: [{ name: "github", state: "connected" }], checkedAt: "2026-12-01T10:00:00.000Z", source: "claude mcp list" }));
    const backend = {
      key: "cloud:org-1:ws-1",
      generation: 1,
      logSessionId: session.id,
      caps: { local: false, write: true, files: true, recovery: false, steer: false },
      modelClient: { connection: { state: "connected" }, onState: () => () => {}, hasCapability: () => true, listAgentTabs: vi.fn(async () => []), listRuntimeAgents: vi.fn(async () => []), mcpStatus },
      openTab: () => () => {},
      send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), setPermissionMode: vi.fn(),
      setTabStatus: vi.fn(), patchTab: vi.fn(), respondPermission: vi.fn(), answerQuestion: vi.fn(), resendUnsent: vi.fn(), markRead: vi.fn(),
    } as unknown as SessionBackend;
    const drawn = (title: string) => (
      <TooltipProvider>
        <TabView session={{ ...session, title }} tab={{ ...session.tabs[0], title }} backend={backend} active />
      </TooltipProvider>
    );
    const view = render(drawn("One"));
    await composer();
    // Nothing is asked before the menu is opened.
    expect(mcpStatus).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("composer-options-menu"));
    await waitFor(() => expect(screen.getByTestId("mcp-server-count").textContent).toBe("1"));
    for (const title of ["Two", "Three", "Four"]) view.rerender(drawn(title));
    await act(async () => undefined);
    expect(mcpStatus).toHaveBeenCalledOnce();
    expect(mcpStatus).toHaveBeenCalledWith({ sessionId: session.id, tabId: session.tabs[0].id, harness: "claude", refresh: false });
  });
});
