import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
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
import { addFavourite } from "@/lib/favourites";
import { getDraft, setDraft } from "@/lib/drafts";
import { getErrorToasts, dismissError } from "@/lib/errorToasts";
import { onOpenSettingRow } from "@/lib/settingsLinks";
import { continuationPrompt } from "@/lib/continuation";
import { holdHandoff, pendingHandoff, resetPendingHandoffs } from "@/lib/pendingHandoffs";
import { applyLiveTab, resetCloudAgents } from "@/lib/cloudAgents";
import { useRef } from "react";
import { useAttachmentDraft, useAttachments } from "@/components/chat/useImageAttachments";
import { closeAgentHandoff, useDialogs } from "@/lib/dialogs";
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
  { harness: "antigravity", id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: [], defaultEffort: null },
  { harness: "opencode", id: "deepseek-r1", label: "DeepSeek R1", efforts: [], defaultEffort: null },
  { harness: "gemini", id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", efforts: [], defaultEffort: null },
];

const HARNESSES = [
  { id: "claude", name: "Claude Code", available: true },
  { id: "codex", name: "Codex", available: true },
  { id: "antigravity", name: "Antigravity", available: true },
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
  setPrefs({ favourites: [], favouritesMigrated: true });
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

  it("says that no favourite is saved under a key, once, and changes no model", async () => {
    addFavourite({ provider: "claude", model: "claude-sonnet-5-5", effort: "medium", fast: false });
    render(<Harness />);
    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-composer]");
      expect(el).toBeTruthy();
      return el!;
    });
    const opened = vi.fn();
    const off = onOpenSettingRow(opened);
    fireEvent.keyDown(composer, { key: "3", code: "Digit3", altKey: true });
    fireEvent.keyDown(composer, { key: "3", code: "Digit3", altKey: true });
    const notices = getErrorToasts().filter((toast) => toast.key === "no-favourite");
    expect(notices.map((toast) => toast.title)).toEqual(["No favourite 3 yet"]);
    expect(mocks.invoke).not.toHaveBeenCalledWith("set_tab_model", expect.anything());
    await notices[0].actions![0].run();
    expect(opened).toHaveBeenCalledWith("defaultModels.slots");
    off();
    dismissError(notices[0].id);

    fireEvent.keyDown(composer, { key: "1", code: "Digit1", altKey: true });
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("set_tab_model", expect.objectContaining({ model: "claude-sonnet-5-5" })));
    expect(getErrorToasts().filter((toast) => toast.key === "no-favourite")).toEqual([]);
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

  it("exposes aggregated available cross-provider models via search & unified Favourites and replaces an empty tab in place (P7/P8/P6)", async () => {
    setPrefs({ favourites: [], favouritesMigrated: true });
    render(<Harness />);

    const modelTrigger = await screen.findByTestId("model-picker");
    mouseClick(modelTrigger);

    // No All providers expander; search surfaces visible available providers (claude, codex, antigravity) and hides unavailable gemini.
    expect(screen.queryByTestId("model-picker-all-providers-toggle")).toBeNull();
    const searchInput = await screen.findByTestId("model-picker-search");
    fireEvent.change(searchInput, { target: { value: "gpt" } });
    expect(await screen.findByTestId("unified-model-codex-gpt-5.4")).toBeTruthy();

    // Star Codex GPT-5.4 -> surfaces in unified Favourites section once search clears.
    fireEvent.click(screen.getByTestId("favorite-toggle-codex-gpt-5.4"));
    fireEvent.change(searchInput, { target: { value: "" } });
    expect(await screen.findByTestId("model-picker-favourites")).toBeTruthy();
    expect(screen.getByTestId("model-picker-favorite-codex-gpt-5.4")).toBeTruthy();

    // Unavailable gemini does not appear in search.
    fireEvent.change(searchInput, { target: { value: "gemini-2.5" } });
    expect(screen.queryByTestId("unified-model-gemini-gemini-2.5-pro")).toBeNull();

    // Selecting a cross-provider model in an empty tab opens the new tab and replaces the empty one in place.
    fireEvent.change(searchInput, { target: { value: "neon" } });
    fireEvent.click(await screen.findByTestId("unified-model-antigravity-gemini-4-neon"));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("add_tab", {
        sessionId: session.id,
        tab: {
          harness: "antigravity",
          model: "gemini-4-neon",
          effort: null,
          permissionMode: "manual",
        },
      });
    });
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("remove_tab", {
        sessionId: session.id,
        tabId: session.tabs[0].id,
      });
    });
  });

  it("auto-expands cross-provider matches during main Model picker search", async () => {
    render(<Harness />);

    const modelTrigger = await screen.findByTestId("model-picker");
    mouseClick(modelTrigger);

    const searchInput = await screen.findByTestId("model-picker-search");
    fireEvent.change(searchInput, { target: { value: "neon" } });

    const neonBtn = await screen.findByTestId("unified-model-antigravity-gemini-4-neon");
    fireEvent.click(neonBtn);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("add_tab", {
        sessionId: session.id,
        tab: {
          harness: "antigravity",
          model: "gemini-4-neon",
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

  function historyInvoke(overrides: Record<string, (args?: Record<string, unknown>) => unknown> = {}) {
    const baseInvoke = mocks.invoke.getMockImplementation();
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (overrides[cmd]) return overrides[cmd](args);
      if (cmd === "load_tab_events") {
        return [
          {
            id: "ev-1",
            seq: 1,
            ts: "2026-12-01T10:00:00.000Z",
            sessionId: session.id,
            tabId: session.tabs[0].id,
            harness: "claude",
            payload: { type: "user_message", text: "Hello there", queued: false },
          },
        ];
      }
      if (cmd === "prepare_continuation") {
        return {
          sessionId: session.id,
          tabId: session.tabs[0].id,
          title: session.title,
          cwd: session.cwd,
          provider: "claude",
          providerSessionId: null,
          sourceActive: false,
          transcriptPath: "/workspace/.raccoon/transcript.jsonl",
          fullUnavailableReason: null,
          lastPrompt: "Hello there",
          lastUpdate: null,
          partialCapture: null,
        };
      }
      if (cmd === "ensure_tab_started") return null;
      if (cmd === "send_message") return { events: [], inInput: false };
      return baseInvoke ? baseInvoke(cmd, args) : null;
    });
  }

  const codexTab = () => ({ sessionId: session.id, tab: { harness: "codex", model: "gpt-5.4", effort: "high", permissionMode: "manual" } });

  const newCodexTab = () => ({ ...session.tabs[0], id: "tab-codex", harness: "codex", model: "gpt-5.4", effort: "high" });

  it("switches to another agent at once and waits: nothing runs until the next message, which carries the history", async () => {
    closeAgentHandoff();
    resetPendingHandoffs();
    setPrefs({ favourites: [], favouritesMigrated: true });
    addFavourite({ provider: "claude", model: "claude-opus-5-5", effort: "high", fast: false });
    addFavourite({ provider: "codex", model: "gpt-5.4", effort: "high", fast: false });
    historyInvoke({ add_tab: newCodexTab });

    function DialogProbe() {
      const dialogs = useDialogs();
      return <output data-testid="handoff-probe">{dialogs.agentHandoff ? dialogs.agentHandoff.harness : "none"}</output>;
    }
    render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} active />
        <DialogProbe />
      </TooltipProvider>,
    );
    await screen.findByText("Hello there");

    fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("prepare_continuation", { sessionId: session.id, tabId: session.tabs[0].id });
      expect(mocks.invoke).toHaveBeenCalledWith("add_tab", codexTab());
      expect(pendingHandoff("tab-codex")).toContain("Continue work from the prior TerminalX conversation");
    });
    // Switching starts nothing: no message, no agent turn.
    expect(mocks.invoke).not.toHaveBeenCalledWith("send_message", expect.anything());
    expect(mocks.invoke).not.toHaveBeenCalledWith("ensure_tab_started", expect.anything());
    expect(screen.queryByTestId("cross-agent-switch-dialog")).toBeNull();
    expect(screen.getByTestId("handoff-probe").textContent).toBe("none");
    expect(mocks.invoke).not.toHaveBeenCalledWith("remove_tab", expect.anything());
  });

  it("asks only when a switch could not open the new agent, and a retry opens it once", async () => {
    resetPendingHandoffs();
    setPrefs({ favourites: [], favouritesMigrated: true });
    addFavourite({ provider: "claude", model: "claude-opus-5-5", effort: "high", fast: false });
    addFavourite({ provider: "codex", model: "gpt-5.4", effort: "high", fast: false });
    let reads = 0;
    historyInvoke({
      add_tab: newCodexTab,
      prepare_continuation: (args) => {
        reads += 1;
        if (reads === 1) throw new Error("The chat's history could not be read.");
        return { sessionId: args?.sessionId, tabId: args?.tabId, title: session.title, cwd: session.cwd, provider: "claude", providerSessionId: null, sourceActive: false, transcriptPath: "/workspace/.raccoon/transcript.jsonl", fullUnavailableReason: null, lastPrompt: "Hello there", lastUpdate: null, partialCapture: null };
      },
    });
    render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} active />
      </TooltipProvider>,
    );
    await screen.findByText("Hello there");

    fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
    const dialog = await screen.findByTestId("cross-agent-switch-dialog");
    expect(within(dialog).getByRole("alert").textContent).toContain("could not be read");
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "add_tab")).toHaveLength(0);

    fireEvent.click(within(dialog).getByTestId("cross-agent-continue"));
    await waitFor(() => expect(screen.queryByTestId("cross-agent-switch-dialog")).toBeNull());
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "add_tab")).toHaveLength(1);
    expect(pendingHandoff("tab-codex")).toBeTruthy();
    expect(mocks.invoke).not.toHaveBeenCalledWith("send_message", expect.anything());
  });

  it("sends the history the switch held with the reader's first message, once, and a command on its own", async () => {
    resetPendingHandoffs();
    holdHandoff(session.tabs[0].id, "Continue work from the prior TerminalX conversation using the context below.\n\nHISTORY");
    historyInvoke({ load_tab_events: () => [] });
    render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} active />
      </TooltipProvider>,
    );
    await waitFor(() => expect(document.querySelector("textarea")).toBeTruthy());
    const sendText = async (text: string) => {
      fireEvent.change(document.querySelector("textarea")!, { target: { value: text } });
      fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    };
    await sendText("/compact");
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("send_message", expect.objectContaining({ text: "/compact" })));
    expect(pendingHandoff(session.tabs[0].id)).toBeTruthy();
    await sendText("Now add tests.");
    await waitFor(() => {
      const sent = mocks.invoke.mock.calls.filter(([cmd]) => cmd === "send_message").map(([, args]) => (args as { text: string }).text);
      expect(sent.at(-1)).toContain("HISTORY");
      expect(sent.at(-1)?.endsWith("Now add tests.")).toBe(true);
    });
    expect(pendingHandoff(session.tabs[0].id)).toBeUndefined();
  });

  describe("switching again before the first message", () => {
    const HELD = "Continue work from the prior TerminalX conversation using the context below.\n\nHISTORY";

    beforeEach(() => {
      resetPendingHandoffs();
      setPrefs({ favourites: [], favouritesMigrated: true });
      addFavourite({ provider: "claude", model: "claude-opus-5-5", effort: "high", fast: false });
      addFavourite({ provider: "codex", model: "gpt-5.4", effort: "high", fast: false });
      holdHandoff(session.tabs[0].id, HELD);
    });

    const renderTab = () => render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} active />
      </TooltipProvider>,
    );

    it("hands the held history to the next agent before the waiting tab is closed", async () => {
      let heldAtRemoval: string | undefined;
      historyInvoke({
        load_tab_events: () => [],
        add_tab: newCodexTab,
        remove_tab: () => {
          heldAtRemoval = pendingHandoff("tab-codex");
          return null;
        },
      });
      renderTab();
      await waitFor(() => expect(document.querySelector("[data-composer]")).toBeTruthy());

      fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
      await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("remove_tab", { sessionId: session.id, tabId: session.tabs[0].id }));
      expect(heldAtRemoval).toBe(HELD);
      expect(pendingHandoff("tab-codex")).toBe(HELD);
      expect(mocks.invoke).not.toHaveBeenCalledWith("send_message", expect.anything());
    });

    it("hands on the held history, not the command, when only a command was sent", async () => {
      historyInvoke({
        load_tab_events: () => [
          { id: "ev-1", seq: 1, ts: "2026-12-01T10:00:00.000Z", sessionId: session.id, tabId: session.tabs[0].id, harness: "claude", payload: { type: "user_message", text: "/compact", queued: false } },
        ],
        add_tab: newCodexTab,
      });
      renderTab();
      await screen.findByText("/compact");

      fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
      await waitFor(() => expect(pendingHandoff("tab-codex")).toBeTruthy());
      expect(pendingHandoff("tab-codex")).toBe(HELD);
      // The tab the command ran in stays, and still has its own history to send.
      expect(mocks.invoke).not.toHaveBeenCalledWith("remove_tab", expect.anything());
      expect(pendingHandoff(session.tabs[0].id)).toBe(HELD);
    });

    it("reads the chat again once the message carrying the held history is in it", async () => {
      historyInvoke({
        load_tab_events: () => [
          { id: "ev-1", seq: 1, ts: "2026-12-01T10:00:00.000Z", sessionId: session.id, tabId: session.tabs[0].id, harness: "claude", payload: { type: "user_message", text: HELD, queued: false } },
          { id: "ev-2", seq: 2, ts: "2026-12-01T10:00:01.000Z", sessionId: session.id, tabId: session.tabs[0].id, harness: "claude", payload: { type: "assistant_text", text: "Picking it up." } },
        ],
        add_tab: newCodexTab,
      });
      renderTab();
      await screen.findByText("Picking it up.");

      fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
      await waitFor(() => expect(pendingHandoff("tab-codex")).toBeTruthy());
      expect(mocks.invoke).toHaveBeenCalledWith("prepare_continuation", { sessionId: session.id, tabId: session.tabs[0].id });
      expect(pendingHandoff("tab-codex")).not.toBe(HELD);
    });
  });

  describe("switching before the conversation has been read", () => {
    beforeEach(() => {
      resetPendingHandoffs();
      setPrefs({ favourites: [], favouritesMigrated: true });
      addFavourite({ provider: "claude", model: "claude-opus-5-5", effort: "high", fast: false });
      addFavourite({ provider: "codex", model: "gpt-5.4", effort: "high", fast: false });
    });
    const pickCodex = async () => {
      await waitFor(() => expect(document.querySelector("[data-composer]")).toBeTruthy());
      fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
    };
    const said = () => [{ id: "ev-1", seq: 1, ts: "2026-12-01T10:00:00.000Z", sessionId: session.id, tabId: session.tabs[0].id, harness: "claude", payload: { type: "user_message", text: "Hello there", queued: false } }];

    it("waits for a local chat still loading, then continues it and leaves its tab open", async () => {
      let read!: (events: unknown[]) => void;
      const loading = new Promise<unknown[]>((resolve) => { read = resolve; });
      historyInvoke({ load_tab_events: () => loading, add_tab: newCodexTab, remove_tab: () => null });
      render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active /></TooltipProvider>);
      await pickCodex();
      expect(mocks.invoke).not.toHaveBeenCalledWith("add_tab", expect.anything());
      await act(async () => read(said()));
      await waitFor(() => expect(pendingHandoff("tab-codex")).toContain("Continue work from the prior TerminalX conversation"));
      expect(mocks.invoke).not.toHaveBeenCalledWith("remove_tab", expect.anything());
    });

    it("continues a local chat that could not be read, and leaves its tab open", async () => {
      historyInvoke({ load_tab_events: () => { throw new Error("log is locked"); }, add_tab: newCodexTab, remove_tab: () => null });
      render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active /></TooltipProvider>);
      await screen.findAllByText(/log is locked/);
      await pickCodex();
      await waitFor(() => expect(pendingHandoff("tab-codex")).toBeTruthy());
      expect(mocks.invoke).not.toHaveBeenCalledWith("remove_tab", expect.anything());
    });

    it("leaves a tab open while its first message is still being sent", async () => {
      let sent!: (outcome: unknown) => void;
      historyInvoke({ load_tab_events: () => [], add_tab: newCodexTab, remove_tab: () => null, send_message: () => new Promise((resolve) => { sent = resolve; }) });
      render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active /></TooltipProvider>);
      await waitFor(() => expect(document.querySelector("textarea")).toBeTruthy());
      fireEvent.change(document.querySelector("textarea")!, { target: { value: "Fix the build" } });
      fireEvent.click(await screen.findByRole("button", { name: "Send" }));
      await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("send_message", expect.anything()));
      await pickCodex();
      await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("add_tab", expect.anything()));
      await act(async () => sent({ events: [], inInput: false }));
      expect(mocks.invoke).not.toHaveBeenCalledWith("remove_tab", expect.anything());
    });

    const remoteTab = (tab: Partial<SessionEntry["tabs"][number]>, historyError: string | null = null) => {
      const addSessionTab = vi.fn(async (_sessionId: string, _: { agent: string }) => ({ tabId: "remote-tab-2" }));
      const closeAgentTab = vi.fn(async () => {});
      const open = vi.fn(async (_: { agent: string; prompt: string }) => ({ tabId: "remote-tab-2", startError: null }));
      const agent = (id: string, name: string) => ({ id, name, models: MULTI_PROVIDER_MODELS.filter((m) => m.harness === id) });
      const backend = {
        key: "cloud:org-1:ws-1", generation: 1, logSessionId: session.id,
        caps: { local: false, write: true, files: true, recovery: false, steer: false },
        modelClient: { connection: { state: "connected" }, onState: () => () => {}, hasCapability: () => true, addSessionTab, closeAgentTab, listRuntimeAgents: async () => [agent("claude", "Claude Code"), agent("codex", "Codex")] },
        handoff: { open, context: async () => ({ sessionId: session.id, tabId: session.tabs[0].id, title: "Work", cwd: "/w", provider: "claude", providerSessionId: null, sourceActive: false, transcriptPath: "/w/t.jsonl", fullUnavailableReason: null, lastPrompt: "Hello there", lastUpdate: null, partialCapture: null }) },
        historyError: () => historyError,
        openTab: () => () => {}, send: vi.fn(), stop: vi.fn(), interrupt: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), setPermissionMode: vi.fn(), setTabStatus: vi.fn(),
        patchTab: vi.fn(), respondPermission: vi.fn(), answerQuestion: vi.fn(), resendUnsent: vi.fn(), markRead: vi.fn(),
      } as unknown as SessionBackend;
      const shown = { ...session.tabs[0], ...tab };
      // The runtime lists the tab, so that replacing it really closes it there.
      resetCloudAgents();
      applyLiveTab({ organizationId: "org-1", workspaceId: "ws-1" }, { sessionId: session.id, tabId: shown.id, title: null, harness: "claude", model: "claude-opus-5-5", effort: "high", permissionMode: "default", status: "idle", process: "running", pendingPermissions: [], followUps: [], lastSeq: 1, created: session.created, modified: session.modified });
      render(<TooltipProvider><TabView session={{ ...session, tabs: [shown] }} tab={shown} backend={backend} active /></TooltipProvider>);
      return { addSessionTab, closeAgentTab, open };
    };

    it.each([
      ["still connecting", { historyRead: false, loadingHistory: true, hasMessages: true }, null],
      ["that does not say whether it has messages", { historyRead: false, loadingHistory: true }, null],
      ["that could not be read", { historyRead: false, hasMessages: true }, "connection lost"],
      ["whose saved copy came without its messages", { historyRead: true, hasMessages: true }, null],
    ])("continues a VM chat %s instead of replacing its tab", async (_, tab, error) => {
      setDraft("remote-tab-2", "");
      setDraft(session.tabs[0].id, "One more thing");
      const { addSessionTab, closeAgentTab, open } = remoteTab(tab, error);
      await pickCodex();
      // The history is held for the new agent and goes with the next message, as in a local chat.
      await waitFor(() => expect(pendingHandoff("remote-tab-2")).toContain("/w/t.jsonl"));
      expect(addSessionTab).toHaveBeenCalledOnce();
      expect(addSessionTab.mock.calls[0][1]).toMatchObject({ agent: "codex" });
      await waitFor(() => expect(getDraft("remote-tab-2")).toBe("One more thing"));
      expect(getDraft(session.tabs[0].id)).toBe("");
      expect(open).not.toHaveBeenCalled();
      expect(closeAgentTab).not.toHaveBeenCalled();
    });

    it.each([
      ["read and empty", { historyRead: true }],
      ["new, with nothing in it by the runtime's word", { historyRead: false, loadingHistory: true, hasMessages: false }],
    ])("still replaces a VM tab that is %s", async (_, tab) => {
      const { addSessionTab, closeAgentTab, open } = remoteTab(tab);
      await pickCodex();
      await waitFor(() => expect(closeAgentTab).toHaveBeenCalledWith(session.id, session.tabs[0].id, true));
      expect(addSessionTab).toHaveBeenCalledOnce();
      expect(pendingHandoff("remote-tab-2")).toBeUndefined();
      expect(open).not.toHaveBeenCalled();
    });
  });

  describe("what is typed and attached but not sent", () => {
    beforeEach(() => {
      resetPendingHandoffs();
      setPrefs({ favourites: [], favouritesMigrated: true });
      addFavourite({ provider: "claude", model: "claude-opus-5-5", effort: "high", fast: false });
      addFavourite({ provider: "codex", model: "gpt-5.4", effort: "high", fast: false });
      vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:preview"), revokeObjectURL: vi.fn() }));
    });
    const said = (events: number) => Array.from({ length: events }, () => ({ id: "ev-1", seq: 1, ts: "2026-12-01T10:00:00.000Z", sessionId: session.id, tabId: session.tabs[0].id, harness: "claude", payload: { type: "user_message", text: "Hello there", queued: false } }));
    const cards = (tab: number) => [...screen.getByTestId(`view-${tab}`).querySelectorAll("*")].filter((node) => /shot\.png/.test(node.getAttribute("aria-label") ?? "") || node.textContent === "shot.png").length;

    it.each([["a chat with history", 1], ["an empty chat", 0]])("goes with the reader from %s to the agent they switch to", async (_, events) => {
      setDraft("tab-codex", "");
      historyInvoke({ load_tab_events: (args) => (args?.tabId === "tab-codex" ? [] : said(events)), add_tab: newCodexTab, remove_tab: () => null });
      function Both({ next }: { next: boolean }) {
        return <TooltipProvider>
          <div data-testid="view-1"><TabView session={session} tab={session.tabs[0]} active={!next} /></div>
          {next && <div data-testid="view-2"><TabView session={session} tab={newCodexTab()} active /></div>}
        </TooltipProvider>;
      }
      const view = render(<Both next={false} />);
      if (events) await screen.findByText("Hello there");
      const composer = await waitFor(() => {
        const el = document.querySelector<HTMLElement>("[data-composer]");
        expect(el).toBeTruthy();
        return el!;
      });
      const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
      await act(async () => { fireEvent.paste(composer.querySelector("textarea") ?? composer, { clipboardData: { files: [file], items: [{ kind: "file", type: "image/png", getAsFile: () => file }], types: ["Files"], getData: () => "" } }); });
      await waitFor(() => expect(cards(1)).toBeGreaterThan(0));
      act(() => { setDraft(session.tabs[0].id, "Also update the readme"); });

      fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
      await waitFor(() => expect(getDraft("tab-codex")).toBe("Also update the readme"));
      expect(getDraft(session.tabs[0].id)).toBe("");
      view.rerender(<Both next />);
      await waitFor(() => expect(cards(2)).toBeGreaterThan(0));
      expect(cards(1)).toBe(0);
    });
  });

  it("takes a file still being read along to the agent switched to", async () => {
    const { result } = renderHook(() => {
      const from = useAttachmentDraft(false, "from-tab");
      const textareaRef = useRef<HTMLTextAreaElement | null>(null);
      return { from, to: useAttachmentDraft(false, "to-tab"), inputs: useAttachments({ sharedDraft: from, textareaRef, draft: "", onDraftChange: () => {} }) };
    });
    let adding!: Promise<unknown>;
    act(() => { adding = Promise.resolve(result.current.inputs.addInputs([{ name: "late.txt", data: "aGk=", mediaType: "text/plain" }])); result.current.from.moveTo("to-tab"); });
    await act(async () => { await adding; });
    expect(result.current.to.attachments.map((item) => item.name)).toEqual(["late.txt"]);
    expect(result.current.from.attachments).toEqual([]);
  });

  it("keeps showing the earlier chat after its tab is closed", async () => {
    resetPendingHandoffs();
    const earlier = { ...session.tabs[0], id: "closed-tab" };
    historyInvoke({ load_tab_events: (args) => args?.tabId === "closed-tab" ? [{ id: "ev-1", seq: 1, ts: "2026-12-01T10:00:00.000Z", sessionId: session.id, tabId: "closed-tab", harness: "claude", payload: { type: "user_message", text: "Where are the scripts?", queued: false } }] : [] });
    holdHandoff(session.tabs[0].id, continuationPrompt({ sessionId: session.id, tabId: earlier.id, title: "Work", cwd: "/workspace", provider: "claude", providerSessionId: null, sourceActive: false, transcriptPath: "/t.jsonl", fullUnavailableReason: null, lastPrompt: "Where are the scripts?", lastUpdate: null, partialCapture: null } as never, "full"));
    render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active /></TooltipProvider>);
    await screen.findByText("Where are the scripts?");
  });

  it("preserves unsent composer draft when switching provider on an empty tab (local and Cloud VM)", async () => {
    setPrefs({ favourites: [], favouritesMigrated: true });
    addFavourite({ provider: "claude", model: "claude-opus-5-5", effort: "high", fast: false });
    addFavourite({ provider: "codex", model: "gpt-5.4", effort: "high", fast: false });

    const baseInvoke = mocks.invoke.getMockImplementation();
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "add_tab") {
        return {
          ...session.tabs[0],
          id: "tab-new-codex",
          harness: "codex",
          model: "gpt-5.4",
          effort: "high",
        };
      }
      return baseInvoke ? baseInvoke(cmd, args) : null;
    });

    setDraft(session.tabs[0].id, "Keep this carefully written prompt");
    render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} active />
      </TooltipProvider>,
    );

    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-composer]");
      expect(el).toBeTruthy();
      return el!;
    });

    fireEvent.keyDown(composer, { key: "2", code: "Digit2", altKey: true });
    await waitFor(() => {
      expect(getDraft("tab-new-codex")).toBe("Keep this carefully written prompt");
    });
    expect(getDraft(session.tabs[0].id)).toBe("");
  });

  it("blocks unavailable remote providers before opening CrossAgentSwitchDialog on Cloud VM", async () => {
    setPrefs({ favourites: [], favouritesMigrated: true });
    addFavourite({ provider: "antigravity", model: "gemini-3.1-pro-high", effort: "high", fast: false });

    const addSessionTab = vi.fn(async () => ({ tabId: "remote-tab-x" }));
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
      ]),
    };
    const remoteBackend = {
      key: "cloud:org-1:ws-unavail",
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

    render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} backend={remoteBackend} active />
      </TooltipProvider>,
    );

    // Wait for remote runtime agents to finish loading.
    await waitFor(() => expect(remoteClient.listRuntimeAgents).toHaveBeenCalled());

    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-composer]");
      expect(el).toBeTruthy();
      return el!;
    });

    fireEvent.keyDown(composer, { key: "1", code: "Digit1", altKey: true });
    await waitFor(() => {
      expect(screen.getByText(/Antigravity is not installed or available on this workspace\./)).toBeTruthy();
    });
    expect(screen.queryByTestId("cross-agent-switch-dialog")).toBeNull();
    expect(addSessionTab).not.toHaveBeenCalled();
  });
});
