import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tabPanelId } from "./sessionTabIds";
import type { SessionEntry, TabEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  sendNotification: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(name, cb);
    return () => { mocks.listeners.delete(name); };
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setBadgeCount: vi.fn(async () => undefined) }),
}));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(async () => true),
  requestPermission: vi.fn(async () => "granted"),
  sendNotification: mocks.sendNotification,
}));

const tab: TabEntry = {
  id: "tab-42",
  pane: "pane-7",
  harness: "claude",
  model: "",
  permissionMode: "default",
  status: "in_progress",
  created: "x",
  modified: "x",
};
const session: SessionEntry = {
  id: "session-1",
  kind: "quick",
  projectPath: "/tmp/p",
  cwd: "/tmp/p",
  worktreeRemoved: false,
  title: "Refactor notifications",
  created: "x",
  modified: "x",
  archived: false,
  pinned: false,
  tabs: [tab],
  activeTab: "tab-42",
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  document.body.innerHTML = "";
  mocks.listeners.clear();
  mocks.sendNotification.mockReset();
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "show_native_notification") return true;
    if (cmd === "dismiss_session_notifications") return undefined;
    if (cmd === "get_notifications_enabled") return true;
    if (cmd === "list_workspaces") return [];
    return undefined;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("native click-to-focus, silent audio sync, and pane flash (PRO-607)", () => {
  it("dispatches native notification with structured focus target and silent=true when sounds are enabled", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    (await import("./appWindow")).setAppWindowForTest("main");
    (await import("./prefs")).setPrefs({ sounds: true });
    const sessions = await import("./sessions");
    sessions.upsertSession(session);
    const notify = await import("./notify");
    notify.startNotifications();

    notify.noteStatusChange(session, tab, "in_progress", "waiting");
    await settle();

    expect(mocks.invoke).toHaveBeenCalledWith("show_native_notification", {
      request: {
        title: expect.stringContaining("needs attention"),
        subtitle: "Refactor notifications",
        body: expect.any(String),
        silent: true,
        target: {
          sessionId: "session-1",
          tabId: "tab-42",
          paneId: "pane-7",
        },
      },
    });
    // Native delivery succeeded so tauri-plugin-notification fallback is skipped.
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it("never dispatches a native notification when a turn completes while unfocused, playing only the completion chime", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    (await import("./appWindow")).setAppWindowForTest("main");
    (await import("./prefs")).setPrefs({ sounds: true });
    const audio = vi.fn(function () { throw new Error("No audio device"); });
    vi.stubGlobal("AudioContext", audio);
    const sessions = await import("./sessions");
    sessions.upsertSession(session);
    const notify = await import("./notify");
    notify.startNotifications();

    notify.noteStatusChange(session, tab, "in_progress", "completed");
    await settle();

    expect(mocks.invoke).not.toHaveBeenCalledWith("show_native_notification", expect.anything());
    expect(mocks.sendNotification).not.toHaveBeenCalled();
    expect(audio).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("handles notification_clicked event by selecting session, tab/pane, flashing the pane, and dismissing", async () => {
    vi.useFakeTimers();
    (await import("./appWindow")).setAppWindowForTest("main");
    const sessions = await import("./sessions");
    const terminal = await import("./terminal");
    const paneFlash = await import("./paneFlash");
    sessions.upsertSession(session);

    const panel = document.createElement("div");
    panel.id = tabPanelId({ kind: "terminal", id: "pane-7" });
    panel.setAttribute("role", "tabpanel");
    document.body.appendChild(panel);

    const notify = await import("./notify");
    notify.startNotifications();
    await Promise.resolve();
    await Promise.resolve();

    const handler = mocks.listeners.get("notification_clicked");
    expect(handler).toBeTypeOf("function");

    handler!({
      payload: {
        sessionId: "session-1",
        tabId: "tab-42",
        paneId: "pane-7",
      },
    });

    expect(sessions.getSessions().selectedSessionId).toBe("session-1");
    expect(terminal.getTerminalState().selected["session-1"]).toEqual({
      kind: "terminal",
      id: "pane-7",
    });
    expect(panel.classList.contains(paneFlash.PANE_FLASH_CLASS)).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("dismiss_session_notifications", {
      sessionId: "session-1",
    });

    vi.advanceTimersByTime(paneFlash.PANE_FLASH_MS);
    expect(panel.classList.contains(paneFlash.PANE_FLASH_CLASS)).toBe(false);
    paneFlash.resetPaneFlashForTest();
  });

  it("suppresses desktop banners and completion sounds during the 5s system wake grace window", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    (await import("./appWindow")).setAppWindowForTest("main");
    (await import("./prefs")).setPrefs({ sounds: true });
    const audio = vi.fn(function () { throw new Error("No audio device"); });
    vi.stubGlobal("AudioContext", audio);
    const { systemWakeGrace } = await import("./attentionPolicy");
    const sessions = await import("./sessions");
    sessions.upsertSession(session);
    const notify = await import("./notify");
    notify.startNotifications();

    systemWakeGrace.markWake(Date.now());
    notify.noteStatusChange(session, tab, "in_progress", "waiting");
    notify.noteStatusChange(session, tab, "in_progress", "completed");
    await settle();

    expect(mocks.invoke).not.toHaveBeenCalledWith("show_native_notification", expect.anything());
    expect(mocks.sendNotification).not.toHaveBeenCalled();
    expect(audio).not.toHaveBeenCalled();
    systemWakeGrace.reset();
    vi.unstubAllGlobals();
  });
});
