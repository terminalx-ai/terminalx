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
  useDictationInto: () => ({ dictating: false, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("./ContinuationDialog", () => ({ ContinuationDialog: () => null }));

import { TabView } from "./TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { refreshHarnesses, upsertSession, useSessionStore } from "@/lib/sessions";
import { refreshModels } from "@/lib/models";
import { resetModelLoadoutsForTest, setModelLoadoutSlot } from "@/lib/modelLoadouts";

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
          permissionMode: "default",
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
          permissionMode: "default",
        },
      });
    });
  });

  it("exposes aggregated available cross-provider models in ModelLoadoutsPicker and launches cross-provider selection", async () => {
    render(<Harness />);

    const modelTrigger = await screen.findByTestId("model-picker");
    mouseClick(modelTrigger);

    const loadoutsSubTrigger = await screen.findByTestId("model-picker-loadouts");
    fireEvent.keyDown(loadoutsSubTrigger, { key: "ArrowRight" });

    // Available providers (claude, codex, opencode) appear; unavailable gemini is filtered out.
    expect(await screen.findByTestId("unified-model-claude-claude-opus-5-5")).toBeTruthy();
    expect(screen.getByTestId("unified-model-codex-gpt-5.4")).toBeTruthy();
    expect(screen.getByTestId("unified-model-opencode-deepseek-r1")).toBeTruthy();
    expect(screen.queryByTestId("unified-model-gemini-gemini-2.5-pro")).toBeNull();

    // Selecting a cross-provider model opens a tab for that provider/model.
    fireEvent.click(screen.getByText("DeepSeek R1"));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("add_tab", {
        sessionId: session.id,
        tab: {
          harness: "opencode",
          model: "deepseek-r1",
          effort: null,
          permissionMode: "default",
        },
      });
    });
  });
});
