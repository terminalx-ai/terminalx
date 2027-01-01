import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppWindow } from "./appWindow";

const f = vi.hoisted(() => ({
  permission: vi.fn<() => Promise<boolean>>(),
  request: vi.fn<() => Promise<string>>(),
  send: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: f.permission,
  requestPermission: f.request,
  sendNotification: f.send,
}));

const realAdd = window.addEventListener.bind(window);
const listeners: [string, EventListenerOrEventListenerObject][] = [];
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  f.permission.mockResolvedValue(true);
  f.request.mockResolvedValue("denied");
  window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    listeners.push([type, listener]);
    realAdd(type, listener, options);
  }) as typeof window.addEventListener;
});
afterEach(() => {
  for (const [type, listener] of listeners.splice(0)) window.removeEventListener(type, listener);
  window.addEventListener = realAdd;
  vi.restoreAllMocks();
});

async function boot({ mac = true, focused = false, label = "main" }: { mac?: boolean; focused?: boolean; label?: AppWindow } = {}) {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(mac ? "MacIntel" : "Win32");
  vi.spyOn(document, "hasFocus").mockReturnValue(focused);
  (await import("./appWindow")).setAppWindowForTest(label);
  return (await import("./notify")).notifyOrganizationEvent;
}

describe("organization event banners", () => {
  it("sends generic copy for each authorized event while the main macOS window is away", async () => {
    const notify = await boot();
    await notify("share-added", () => true);
    await notify("reassigned", () => true);
    expect(f.send.mock.calls).toEqual([
      [{ title: "Workspace shared with you", body: "Open TerminalX to view the workspace." }],
      [{ title: "Workspace reassigned to you", body: "Open TerminalX to view the workspace." }],
    ]);
  });

  it.each([
    { mac: false },
    { label: "chat-other" as const },
    { focused: true },
  ])("does not ask for permission or send in %j", async (options) => {
    const notify = await boot(options);
    await notify("share-added", () => true);
    expect(f.permission).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("suppresses banners while another app window is focused", async () => {
    const notify = await boot();
    localStorage.setItem("raccoon.presence.floating", JSON.stringify({ focused: true }));
    await notify("share-added", () => true);
    expect(f.permission).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("honors denied notification permission", async () => {
    const notify = await boot();
    f.permission.mockResolvedValue(false);
    await notify("share-added", () => true);
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each(["focus returned", "access changed"])("rechecks after a permission wait when %s", async (change) => {
    const notify = await boot();
    let grant!: (value: boolean) => void;
    f.permission.mockReturnValueOnce(new Promise((resolve) => { grant = resolve; }));
    let authorized = true;
    const delivery = notify("share-added", () => authorized);
    if (change === "focus returned") window.dispatchEvent(new Event("focus"));
    else authorized = false;
    grant(true);
    await delivery;
    expect(f.send).not.toHaveBeenCalled();
  });
});

describe("an automation's run behind a paused queue", () => {
  it("shows a notice that opens the session where the queue is resumed", async () => {
    await boot({ focused: true });
    const { noteAutomationWaits, useNotices } = await import("./notify");
    const { renderHook, act } = await import("@testing-library/react");
    const { getSessions, upsertSession } = await import("./sessions");
    const { openNotice } = await import("./notify");
    act(() => upsertSession({
      id: "s1", kind: "quick", projectPath: "/p", cwd: "/p", worktreeRemoved: false, title: "Tidy the issues", created: "x", modified: "x", archived: false, pinned: false, activeTab: "t1",
      tabs: [{ id: "t1", harness: "claude", model: "", permissionMode: "default", status: "idle", created: "x", modified: "x" }],
    }));
    const shown = renderHook(() => useNotices());
    act(() => noteAutomationWaits("Issues", { runId: "r1", runNumber: 3, automationId: "a1", trigger: "scheduled", status: "pending", repeatCount: 1, sessionId: "s1", tabId: "t1" }));
    expect(shown.result.current).toMatchObject([{ kind: "waiting", sessionId: "s1", tabId: "t1", title: "Issues is waiting" }]);
    expect(shown.result.current[0].body).toBe("The message queue of “Tidy the issues” is paused. Resume it there and the run goes on.");
    act(() => openNotice(shown.result.current[0]));
    expect(getSessions().selectedSessionId).toBe("s1");
  });
});

describe("an automation's run that did not work", () => {
  const run = { runId: "r1", runNumber: 3, automationId: "a1", trigger: "scheduled" as const, status: "failed" as const, repeatCount: 1, error: "The worktree could not be made." };

  it("shows a notice that opens the automation when the run has no session", async () => {
    await boot({ focused: true });
    const { noteAutomationFailure, openNotice, useNotices } = await import("./notify");
    const { getSessions } = await import("./sessions");
    const { renderHook, act } = await import("@testing-library/react");
    const shown = renderHook(() => useNotices());
    act(() => noteAutomationFailure("Nightly", run));
    expect(shown.result.current.map((notice) => [notice.title, notice.body])).toEqual([["Nightly failed", "The worktree could not be made."]]);
    // The next one takes its place.
    act(() => noteAutomationFailure("Nightly", { ...run, runId: "r2", status: "skippedUnavailable", error: "The selected agent is not available." }));
    expect(shown.result.current.map((notice) => notice.title)).toEqual(["Nightly did not run"]);
    act(() => openNotice(shown.result.current[0]));
    expect([getSessions().view, getSessions().selectedAutomationId]).toEqual(["automations", "a1"]);
    expect(shown.result.current).toEqual([]);
    // It is on screen now: nothing to add.
    act(() => noteAutomationFailure("Nightly", { ...run, runId: "r3", status: "timedOut" }));
    expect(shown.result.current).toEqual([]);
  });
});
