import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "@/types/session";
import { mouseClick } from "@/test/press";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  events: [] as unknown[],
  openAgentHandoff: vi.fn(),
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
vi.mock("@/lib/dialogs", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/dialogs")>()), openAgentHandoff: mocks.openAgentHandoff }));

import { TabView } from "./TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { refreshHarnesses, upsertSession, useSessionStore } from "@/lib/sessions";
import { refreshModels } from "@/lib/models";
import { setFavourites, type Favourite } from "@/lib/favouriteModels";
import { getPrefs, setPrefs } from "@/lib/prefs";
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

const fav = (provider: string, model: string, effort: string | null = null): Favourite => ({ provider, model, effort, fast: false });
/** A tab with one sent prompt: it has history. */
const withHistory = () => {
  mocks.events = [{ id: "e1", seq: 1, sessionId: session.id, tabId: session.tabs[0].id, harness: "claude", ts: "2026-10-01T10:00:00Z", payload: { type: "user_message", text: "fix the parser", queued: false } }];
};
async function composer() {
  return waitFor(() => {
    const el = document.querySelector<HTMLElement>("[data-composer]");
    expect(el).toBeTruthy();
    return el!;
  });
}

beforeEach(async () => {
  setFavourites([]);
  mocks.events = [];
  mocks.openAgentHandoff.mockReset();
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
  setFavourites([]);
  vi.unstubAllGlobals();
});

describe("TabView Favourites and other agents' models (P6, P7)", () => {
  it("switches model and effort live when applying a same-agent favourite via Alt+1", async () => {
    setFavourites([fav("claude", "claude-sonnet-5-5", "medium")]);
    render(<Harness />);
    fireEvent.keyDown(await composer(), { key: "1", code: "Digit1", altKey: true });
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("set_tab_model", { sessionId: session.id, tabId: session.tabs[0].id, model: "claude-sonnet-5-5" });
      expect(mocks.invoke).toHaveBeenCalledWith("set_tab_effort", { sessionId: session.id, tabId: session.tabs[0].id, effort: "medium" });
    });
    expect(mocks.invoke).not.toHaveBeenCalledWith("add_tab", expect.anything());
  });

  it("keeps the favourite's effort when a recovery retry switches to its model (G22)", async () => {
    setFavourites([fav("claude", "claude-sonnet-5-5", "low")]);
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

  it("replaces an empty tab in place with another agent's favourite (Alt+2)", async () => {
    setFavourites([fav("claude", "claude-sonnet-5-5"), fav("codex", "gpt-5.4", "high")]);
    render(<Harness />);
    fireEvent.keyDown(await composer(), { key: "2", code: "Digit2", altKey: true });
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("add_tab", { sessionId: session.id, tab: { harness: "codex", model: "gpt-5.4", effort: "high", permissionMode: "manual" } });
      expect(mocks.invoke).toHaveBeenCalledWith("remove_tab", { sessionId: session.id, tabId: `${session.id}-tab-1` });
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("offers Continue / New empty tab / Cancel for another agent's model when the chat has history", async () => {
    withHistory();
    setFavourites([fav("codex", "gpt-5.4", "high")]);
    render(<Harness />);
    await screen.findByText("fix the parser");
    fireEvent.keyDown(await composer(), { key: "1", code: "Digit1", altKey: true });
    const choice = await screen.findByRole("alertdialog");
    expect(choice.textContent).toContain("GPT-5.4 runs in Codex");
    // Cancel leaves everything as it was.
    fireEvent.click(within(choice).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(mocks.invoke).not.toHaveBeenCalledWith("add_tab", expect.anything());

    // Continue hands this chat to Codex with the picked model and effort preselected.
    fireEvent.keyDown(await composer(), { key: "1", code: "Digit1", altKey: true });
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Continue this chat in Codex · GPT-5.4" }));
    expect(mocks.openAgentHandoff).toHaveBeenCalledWith(
      expect.objectContaining({ id: session.id }),
      expect.objectContaining({ id: session.tabs[0].id }),
      "codex",
      undefined,
      undefined,
      undefined,
      { model: "gpt-5.4", effort: "high" },
    );

    // New empty tab opens beside this one and keeps the chat.
    fireEvent.keyDown(await composer(), { key: "1", code: "Digit1", altKey: true });
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "New empty Codex tab" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("add_tab", { sessionId: session.id, tab: { harness: "codex", model: "gpt-5.4", effort: "high", permissionMode: "manual" } }));
    expect(mocks.invoke).not.toHaveBeenCalledWith("remove_tab", expect.anything());
  });

  it("lists every available provider in All providers and picks another agent's model the same way", async () => {
    render(<Harness />);
    mouseClick(await screen.findByTestId("model-picker"));
    fireEvent.click(await screen.findByTestId("model-picker-all-providers-toggle"));
    expect(await screen.findByTestId("unified-model-claude-claude-opus-5-5")).toBeTruthy();
    expect(screen.getByTestId("unified-model-codex-gpt-5.4")).toBeTruthy();
    expect(screen.getByTestId("unified-model-opencode-deepseek-r1")).toBeTruthy();
    expect(screen.queryByTestId("unified-model-gemini-gemini-2.5-pro")).toBeNull();

    fireEvent.click(screen.getByTestId("favorite-toggle-codex-gpt-5.4"));
    expect(within(screen.getByTestId("favourites-section")).getByTestId("favourite-row-0").textContent).toContain("GPT-5.4");

    fireEvent.click(screen.getByTestId("unified-model-opencode-deepseek-r1"));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("add_tab", { sessionId: session.id, tab: { harness: "opencode", model: "deepseek-r1", effort: null, permissionMode: "manual" } });
    });
  });

  it("finds other providers' models by search", async () => {
    render(<Harness />);
    mouseClick(await screen.findByTestId("model-picker"));
    fireEvent.change(await screen.findByTestId("model-picker-search"), { target: { value: "deepseek" } });
    fireEvent.click(await screen.findByTestId("unified-model-opencode-deepseek-r1"));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("add_tab", { sessionId: session.id, tab: { harness: "opencode", model: "deepseek-r1", effort: null, permissionMode: "manual" } });
    });
  });

  it("says why another agent's favourite cannot open when that agent is not installed", async () => {
    setFavourites([fav("claude", "claude-sonnet-5-5"), fav("claude", "claude-opus-5-5"), fav("codex", "gpt-5.4"), fav("gemini", "gemini-2.5-pro")]);
    render(<Harness />);
    fireEvent.keyDown(await composer(), { key: "4", code: "Digit4", altKey: true });
    await waitFor(() => expect(screen.getByText(/Gemini is not installed or available/i)).toBeTruthy());
    expect(mocks.invoke).not.toHaveBeenCalledWith("add_tab", expect.anything());
  });

  it("says why a favourite does nothing while the session is still being created, instead of failing silently (G22)", async () => {
    const id = `${OPTIMISTIC_SESSION_PREFIX}g22`;
    session = { ...session, id, tabs: [{ ...session.tabs[0], id: `${id}-tab-1` }] };
    upsertSession(session);
    mocks.showError.mockReset();
    setFavourites([fav("claude", "claude-sonnet-5-5", "medium")]);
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
    const button = await screen.findByTestId("ai-editor");
    expect(button.getAttribute("title") ?? "").not.toMatch(/Claude Code tabs/);
    expect(button.getAttribute("aria-disabled")).toBeNull();
  });

  it("skips set_tab_effort when applying a same-agent favourite with effort on an effort-unsupported harness", async () => {
    session = { ...session, tabs: [{ ...session.tabs[0], harness: "opencode", model: "deepseek-r1", effort: null }] };
    upsertSession(session);
    setFavourites([fav("opencode", "qwen-2.5-coder", "high")]);
    render(<Harness />);
    fireEvent.keyDown(await composer(), { key: "1", code: "Digit1", altKey: true });
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("set_tab_model", { sessionId: session.id, tabId: session.tabs[0].id, model: "qwen-2.5-coder" });
    });
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_tab_effort", expect.anything());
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
    setFavourites([fav("claude", "claude-sonnet-5-5"), fav("codex", "gpt-5.4", "high")]);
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

  it("normalizes remote permissionMode ('default' / 'dontAsk') before calling openRemoteAgentTab", async () => {
    setPrefs({ lastAgent: "claude", lastAgentChosen: false, lastModel: {}, lastEffort: {}, lastMode: "acceptEdits" });
    const addSessionTab = vi.fn(async () => ({ tabId: "remote-tab-2" }));
    const remoteClient = {
      connection: { state: "connected" },
      onState: () => () => {},
      hasCapability: () => true,
      addSessionTab,
      listRuntimeAgents: vi.fn(async () => [
        {
          id: "claude",
          name: "Claude Code",
          models: MULTI_PROVIDER_MODELS.filter((m) => m.harness === "claude"),
        },
        {
          id: "codex",
          name: "Codex",
          models: MULTI_PROVIDER_MODELS.filter((m) => m.harness === "codex"),
        },
      ]),
    };
    const remoteBackend = {
      key: "cloud:org-1:ws-1",
      generation: 1,
      logSessionId: session.id,
      caps: { local: false, write: true, files: true, recovery: false, steer: false },
      modelClient: remoteClient,
      openTab: () => () => {},
      send: vi.fn(),
      stop: vi.fn(),
      interrupt: vi.fn(),
      setModel: vi.fn(),
      setEffort: vi.fn(),
      setPermissionMode: vi.fn(),
      setTabStatus: vi.fn(),
      patchTab: vi.fn(),
      respondPermission: vi.fn(),
      answerQuestion: vi.fn(),
      resendUnsent: vi.fn(),
      markRead: vi.fn(),
    } as unknown as SessionBackend;

    // Test 1: tab.permissionMode === "default" -> normalized to "manual".
    setFavourites([fav("claude", "claude-sonnet-5-5"), fav("codex", "gpt-5.4", "high")]);

    const { rerender } = render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} backend={remoteBackend} active />
      </TooltipProvider>,
    );

    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-composer]");
      expect(el).toBeTruthy();
      return el!;
    });

    fireEvent.keyDown(composer, { key: "2", code: "Digit2", altKey: true });
    await waitFor(() => {
      expect(addSessionTab).toHaveBeenCalledWith(
        session.id,
        expect.objectContaining({
          agent: "codex",
          model: "gpt-5.4",
          effort: "high",
          mode: "manual",
        }),
      );
    });

    // Test 2: tab.permissionMode === "dontAsk" -> falls back to getPrefs().lastMode ("acceptEdits").
    addSessionTab.mockClear();
    const dontAskTab = { ...session.tabs[0], permissionMode: "dontAsk" };
    rerender(
      <TooltipProvider>
        <TabView session={{ ...session, tabs: [dontAskTab] }} tab={dontAskTab} backend={remoteBackend} active />
      </TooltipProvider>,
    );

    fireEvent.keyDown(composer, { key: "2", code: "Digit2", altKey: true });
    await waitFor(() => {
      expect(addSessionTab).toHaveBeenCalledWith(
        session.id,
        expect.objectContaining({
          agent: "codex",
          model: "gpt-5.4",
          mode: "acceptEdits",
        }),
      );
    });
    // Remote loadout switches must not overwrite local new-session defaults.
    expect(getPrefs().lastModel.codex).toBeUndefined();
  });

  it("persists local favourite switches to prefs and skips persistence when blocked by handLock", async () => {
    setFavourites([fav("claude", "claude-sonnet-4-6")]);
    // Saving the list already makes the first favourite the default; start from other defaults so the switch is what writes them.
    setPrefs({ lastAgent: "claude", lastAgentChosen: false, lastModel: {}, lastEffort: { claude: "high" } });

    const { rerender } = render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} active />
      </TooltipProvider>,
    );

    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-composer]");
      expect(el).toBeTruthy();
      return el!;
    });

    fireEvent.keyDown(composer, { key: "1", code: "Digit1", altKey: true });
    await waitFor(() => {
      expect(getPrefs()).toMatchObject({
        lastAgent: "claude",
        lastAgentChosen: true,
        lastModel: { claude: "claude-sonnet-4-6" },
      });
    });
    // A favourite with no effort clears a stale saved effort for that agent.
    expect(getPrefs().lastEffort.claude).toBeUndefined();

    // A hand-started Codex CLI tab (front: "by_hand" -> handLock.model) must not mutate prefs when blocked.
    setFavourites([fav("claude", "claude-sonnet-4-6"), fav("codex", "gpt-5.4", "high")]);
    const byHandTab = { ...session.tabs[0], harness: "codex", model: "gpt-5.6-sol", front: "by_hand" as const };
    rerender(
      <TooltipProvider>
        <TabView session={{ ...session, tabs: [byHandTab] }} tab={byHandTab} active />
      </TooltipProvider>,
    );
    fireEvent.keyDown(composer, { key: "2", code: "Digit2", altKey: true });
    expect(getPrefs().lastAgent).toBe("claude");
    expect(getPrefs().lastModel.claude).toBe("claude-sonnet-4-6");
    expect(getPrefs().lastModel.codex).toBeUndefined();
    expect(getPrefs().lastEffort.claude).toBeUndefined();
  });
});
