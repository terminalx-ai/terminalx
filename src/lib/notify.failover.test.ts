import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "@/types/session";
import type { AgentFailoverNotice } from "./notify";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  sendNotification: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(event, handler);
    return () => mocks.listeners.delete(event);
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount: vi.fn(async () => undefined) }) }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(async () => true),
  requestPermission: vi.fn(async () => "granted"),
  sendNotification: mocks.sendNotification,
}));

const session = {
  id: "sess-1",
  kind: "project",
  projectPath: "/repo",
  cwd: "/repo",
  worktreeRemoved: false,
  title: "Ship quota failover",
  created: "x",
  modified: "x",
  archived: false,
  pinned: false,
  tabs: [],
  activeTab: "tab-claude",
} as unknown as SessionEntry;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("noteAgentFailover", () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.invoke.mockReset();
    mocks.sendNotification.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("switches the active tab inside the same session when viewing the exhausted tab", async () => {
    vi.resetModules();
    mocks.listeners.clear();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    (await import("./appWindow")).setAppWindowForTest("main");
    const sessions = await import("./sessions");
    sessions.upsertSession(session);
    sessions.selectSession(session.id);
    const terminal = await import("./terminal");
    terminal.setSelectedAgent(session.id, "tab-claude");
    const notify = await import("./notify");
    notify.startNotifications();
    await settle();

    const notice: AgentFailoverNotice = {
      sessionId: session.id,
      fromTabId: "tab-claude",
      toTabId: "tab-codex",
      fromHarness: "claude",
      toHarness: "codex",
      outcome: "switched",
      text: "Switched automatically from Claude Code to Codex: Claude Code hit its usage limit.",
      notify: true,
    };
    mocks.listeners.get("agent_failover")!({ payload: notice });

    expect(terminal.getTerminalState().selected[session.id]).toEqual({ kind: "agent", id: "tab-codex" });
    // Already viewing the session: no redundant toast.
    const { result } = renderHook(() => notify.useNotices());
    expect(result.current).toHaveLength(0);
  });

  it("keeps the reader's tab selection if they already switched to a different tab, and raises a toast when out of view", async () => {
    vi.resetModules();
    mocks.listeners.clear();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    (await import("./appWindow")).setAppWindowForTest("main");
    const sessions = await import("./sessions");
    sessions.upsertSession(session);
    sessions.selectSession("other-session");
    const terminal = await import("./terminal");
    terminal.setSelectedAgent(session.id, "tab-other");
    const notify = await import("./notify");
    notify.startNotifications();
    await settle();

    const notice: AgentFailoverNotice = {
      sessionId: session.id,
      fromTabId: "tab-claude",
      toTabId: "tab-codex",
      fromHarness: "claude",
      toHarness: "codex",
      outcome: "switched",
      text: "Switched automatically from Claude Code to Codex: Claude Code hit its usage limit.",
      notify: true,
    };
    mocks.listeners.get("agent_failover")!({ payload: notice });

    // Did not hijack tab selection away from tab-other.
    expect(terminal.getTerminalState().selected[session.id]).toEqual({ kind: "agent", id: "tab-other" });
    // Session is out of view: toast is raised.
    const { result } = renderHook(() => notify.useNotices());
    expect(result.current).toHaveLength(1);
    expect(result.current[0].title).toBe("Ship quota failover switched agents");
    expect(result.current[0].tabId).toBe("tab-codex");
  });
});
