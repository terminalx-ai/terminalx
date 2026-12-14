import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "@/types/session";
import { mouseClick } from "@/test/press";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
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

import { TabView } from "./TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { refreshHarnesses, upsertSession, useSessionStore } from "@/lib/sessions";
import { refreshModels } from "@/lib/models";
import { resetModelLoadoutsForTest, setModelLoadoutSlot } from "@/lib/modelLoadouts";
import { getPrefs, setPrefs } from "@/lib/prefs";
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

beforeEach(async () => {
  resetModelLoadoutsForTest(true);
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
    if (command === "load_tab_events") return [];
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
  resetModelLoadoutsForTest(true);
  vi.unstubAllGlobals();
});

describe("TabView cross-provider ModelLoadoutsPicker wiring (PRO-611)", () => {
  it("switches model and effort live when applying a same-provider loadout slot via Alt+1", async () => {
    setModelLoadoutSlot(1, {
      provider: "claude",
      model: "claude-sonnet-5-5",
      effort: "medium",
      label: "Sonnet 5.5",
    });

    render(<Harness />);
    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-composer]");
      expect(el).toBeTruthy();
      return el!;
    });

    fireEvent.keyDown(composer, { key: "1", code: "Digit1", altKey: true });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("set_tab_model", {
        sessionId: session.id,
        tabId: session.tabs[0].id,
        model: "claude-sonnet-5-5",
      });
      expect(mocks.invoke).toHaveBeenCalledWith("set_tab_effort", {
        sessionId: session.id,
        tabId: session.tabs[0].id,
        effort: "medium",
      });
    });
    expect(mocks.invoke).not.toHaveBeenCalledWith("add_tab", expect.anything());
  });

  it("opens a new agent tab when applying a cross-provider loadout slot via Alt+2 and Alt+3", async () => {
    setModelLoadoutSlot(2, {
      provider: "codex",
      model: "gpt-5.4",
      effort: "high",
      label: "GPT-5.4",
    });
    setModelLoadoutSlot(3, {
      provider: "opencode",
      model: "deepseek-r1",
      effort: null,
      label: "DeepSeek R1",
    });

    render(<Harness />);
    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-composer]");
      expect(el).toBeTruthy();
      return el!;
    });

    fireEvent.keyDown(composer, { key: "2", code: "Digit2", altKey: true });
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("add_tab", {
        sessionId: session.id,
        tab: {
          harness: "codex",
          model: "gpt-5.4",
          effort: "high",
          permissionMode: "manual",
        },
      });
    });

    fireEvent.keyDown(composer, { key: "3", code: "Digit3", altKey: true });
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("add_tab", {
        sessionId: session.id,
        tab: {
          harness: "opencode",
          model: "deepseek-r1",
          effort: null,
          permissionMode: "manual",
        },
      });
    });
  });

  it("exposes aggregated available cross-provider models & Favorites in the main Model picker (Option A) and launches cross-provider selection", async () => {
    render(<Harness />);

    const modelTrigger = await screen.findByTestId("model-picker");
    mouseClick(modelTrigger);

    // Expand the collapsible "All providers" section inside the main Model picker.
    const allProvidersToggle = await screen.findByTestId("model-picker-all-providers-toggle");
    fireEvent.click(allProvidersToggle);

    // Available providers (claude, codex, opencode) appear; unavailable gemini is filtered out.
    expect(await screen.findByTestId("unified-model-claude-claude-opus-5-5")).toBeTruthy();
    expect(screen.getByTestId("unified-model-codex-gpt-5.4")).toBeTruthy();
    expect(screen.getByTestId("unified-model-opencode-deepseek-r1")).toBeTruthy();
    expect(screen.queryByTestId("unified-model-gemini-gemini-2.5-pro")).toBeNull();

    // Star Codex GPT-5.4 -> surfaces in the main Model picker Favorites section.
    fireEvent.click(screen.getByTestId("favorite-toggle-codex-gpt-5.4"));
    expect(await screen.findByTestId("model-picker-favorites")).toBeTruthy();
    expect(screen.getByTestId("model-picker-favorite-codex-gpt-5.4")).toBeTruthy();

    // Selecting a cross-provider model opens a tab for that provider/model with normalized permissionMode.
    fireEvent.click(screen.getByTestId("unified-model-opencode-deepseek-r1"));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("add_tab", {
        sessionId: session.id,
        tab: {
          harness: "opencode",
          model: "deepseek-r1",
          effort: null,
          permissionMode: "manual",
        },
      });
    });
  });

  it("auto-expands cross-provider matches during main Model picker search", async () => {
    render(<Harness />);

    const modelTrigger = await screen.findByTestId("model-picker");
    mouseClick(modelTrigger);

    const searchInput = await screen.findByTestId("model-picker-search");
    fireEvent.change(searchInput, { target: { value: "deepseek" } });

    const deepseekBtn = await screen.findByTestId("unified-model-opencode-deepseek-r1");
    fireEvent.click(deepseekBtn);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("add_tab", {
        sessionId: session.id,
        tab: {
          harness: "opencode",
          model: "deepseek-r1",
          effort: null,
          permissionMode: "manual",
        },
      });
    });
  });

  it("refuses local cross-provider loadout slots for unavailable harnesses instead of calling add_tab", async () => {
    setModelLoadoutSlot(4, {
      provider: "gemini",
      model: "gemini-2.5-pro",
      effort: null,
      label: "Gemini 2.5 Pro",
    });

    render(<Harness />);
    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-composer]");
      expect(el).toBeTruthy();
      return el!;
    });

    fireEvent.keyDown(composer, { key: "4", code: "Digit4", altKey: true });

    await waitFor(() => {
      expect(screen.getByText(/Gemini is not installed or available/i)).toBeTruthy();
    });
    expect(mocks.invoke).not.toHaveBeenCalledWith("add_tab", expect.anything());
  });

  it("skips set_tab_effort when applying a same-provider loadout with effort on an effort-unsupported harness", async () => {
    session = {
      ...session,
      tabs: [
        {
          ...session.tabs[0],
          harness: "opencode",
          model: "deepseek-r1",
          effort: null,
        },
      ],
    };
    upsertSession(session);

    setModelLoadoutSlot(1, {
      provider: "opencode",
      model: "qwen-2.5-coder",
      effort: "high",
      label: "Qwen 2.5 Coder",
    });

    render(<Harness />);
    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-composer]");
      expect(el).toBeTruthy();
      return el!;
    });

    fireEvent.keyDown(composer, { key: "1", code: "Digit1", altKey: true });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("set_tab_model", {
        sessionId: session.id,
        tabId: session.tabs[0].id,
        model: "qwen-2.5-coder",
      });
    });
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_tab_effort", expect.anything());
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
    setModelLoadoutSlot(2, {
      provider: "codex",
      model: "gpt-5.4",
      effort: "high",
      label: "GPT-5.4",
    });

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

  it("persists local loadout switches to prefs and skips persistence when blocked by handLock", async () => {
    setPrefs({ lastAgent: "claude", lastAgentChosen: false, lastModel: {}, lastEffort: { claude: "high" } });
    setModelLoadoutSlot(1, {
      provider: "claude",
      model: "claude-sonnet-4-6",
      effort: null,
      label: "Sonnet 4.6",
    });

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
    // Applying a slot with effort: null clears stale lastEffort for that agent.
    expect(getPrefs().lastEffort.claude).toBeUndefined();

    // A hand-started Codex CLI tab (front: "by_hand" -> handLock.model) must not mutate prefs when blocked.
    setModelLoadoutSlot(2, {
      provider: "codex",
      model: "gpt-5.4",
      effort: "high",
      label: "GPT-5.4",
    });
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
