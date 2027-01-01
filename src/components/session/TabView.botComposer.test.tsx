import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionEntry, TabEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  composerProps: [] as Array<Record<string, unknown>>,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/changes", () => ({ changeRange: () => ({}), useChanges: () => ({ files: [] }) }));
vi.mock("@/lib/tabViews", () => ({
  useTabViews: () => ({ views: {}, errors: {}, info: {}, switching: {}, waiting: {} }),
  isPtyFirst: () => false,
  startTabAgent: vi.fn(),
  terminalPaneId: (id: string) => id,
  clearTabViewError: vi.fn(),
  forgetTabView: vi.fn(),
  forgetClosedTabViews: vi.fn(),
  leaveTerminalView: vi.fn(),
}));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: () => null }));
vi.mock("@/components/chat/Dictation", () => ({
  DictationStatus: () => null,
  MicButton: () => null,
  useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("./ContinuationDialog", () => ({ ContinuationDialog: () => null }));
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonScene: () => null, RaccoonRunner: () => null }));
vi.mock("@/lib/vendorCloud", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/vendorCloud")>();
  return { ...actual, vendorCloudSupportedOnHost: () => true };
});
vi.mock("@/lib/models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/models")>();
  return {
    ...actual,
    useModels: () => [
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", harness: "claude" },
      { id: "gpt-5.4", label: "GPT-5.4", harness: "codex" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", harness: "gemini" },
      { id: "opencode-default", label: "OpenCode Default", harness: "opencode" },
    ],
  };
});
vi.mock("@/components/chat/Composer", () => ({
  Composer: (props: Record<string, unknown>) => {
    mocks.composerProps.push(props);
    return <div data-testid="mock-composer" />;
  },
}));

import { TabView } from "./TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { dropTabLog } from "@/lib/agentEvents";
import { bootSessions, upsertSession, useSessionStore } from "@/lib/sessions";

class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeSession(id: string, extra: Partial<SessionEntry> = {}): SessionEntry {
  return {
    id,
    projectPath: "/workspace",
    cwd: "/workspace",
    title: "Chat",
    created: "2026-11-20T09:00:00Z",
    modified: "2026-11-20T09:00:00Z",
    archived: false,
    pinned: false,
    worktreeRemoved: false,
    tabs: [
      {
        id: `${id}-tab`,
        harness: "claude",
        model: "claude-sonnet-4-6",
        permissionMode: "bypassPermissions",
        status: "idle",
        created: "2026-11-20T09:00:00Z",
        modified: "2026-11-20T09:00:00Z",
      } as TabEntry,
    ],
    activeTab: `${id}-tab`,
    ...extra,
  };
}

beforeEach(async () => {
  mocks.composerProps.length = 0;
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "list_harnesses") {
      return [
        { id: "claude", name: "Claude Code", available: true },
        { id: "codex", name: "Codex", available: true },
        { id: "gemini", name: "Gemini CLI", available: true },
        { id: "opencode", name: "OpenCode", available: true },
      ];
    }
    if (command === "list_models") {
      return [
        { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", harness: "claude" },
        { id: "gpt-5.4", label: "GPT-5.4", harness: "codex" },
        { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", harness: "gemini" },
        { id: "opencode-default", label: "OpenCode Default", harness: "opencode" },
      ];
    }
    if (command === "list_projects") return { projects: [], lastSelected: null };
    if (command === "load_tab_events") return [];
    if (command === "load_tab_events_tail") return { events: [], hasMoreOlder: false, oldestSeq: null };
    return command.startsWith("list_") ? [] : null;
  });
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  await bootSessions();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Live({ sessionId }: { sessionId: string }) {
  const live = useSessionStore().sessions.find((candidate) => candidate.id === sessionId)!;
  return (
    <TooltipProvider>
      <TabView session={live} tab={live.tabs[0]} active />
    </TooltipProvider>
  );
}

it("omits vendor-cloud run location switching and unsupported agents in a bot chat composer", async () => {
  const botSession = makeSession("bot-home-1", { kind: "quick", bot: { id: "b1", home: true } });
  upsertSession(botSession);
  render(<Live sessionId={botSession.id} />);

  await waitFor(() => expect(mocks.composerProps.length).toBeGreaterThan(0));
  const latest = mocks.composerProps.at(-1)!;
  expect(latest.onSwitchRunLocation).toBeUndefined();
  const choices = (latest.unifiedModels as Array<{ provider: string }>) ?? [];
  expect(choices.some((c) => c.provider === "claude")).toBe(true);
  expect(choices.some((c) => c.provider === "codex")).toBe(true);
  expect(choices.some((c) => c.provider === "gemini")).toBe(false);
  expect(choices.some((c) => c.provider === "opencode")).toBe(false);

  dropTabLog(botSession.id, botSession.tabs[0].id);
});

it("keeps run location switching and all available agents for an ordinary Claude session", async () => {
  const plainSession = makeSession("plain-1");
  upsertSession(plainSession);
  render(<Live sessionId={plainSession.id} />);

  await waitFor(() => {
    const latest = mocks.composerProps.at(-1);
    expect(latest?.onSwitchRunLocation).toBeTypeOf("function");
    const choices = (latest?.unifiedModels as Array<{ provider: string }>) ?? [];
    expect(choices.some((c) => c.provider === "gemini")).toBe(true);
    expect(choices.some((c) => c.provider === "opencode")).toBe(true);
  });

  dropTabLog(plainSession.id, plainSession.tabs[0].id);
});
