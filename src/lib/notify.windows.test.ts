import type { AppWindow } from "./appWindow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry, TabEntry } from "@/types/session";

/**
 * One reader, two windows. Every window hears a tab finish; exactly one of
 * them says so, and a banner about the floating window's session brings that
 * window back.
 */
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), sendNotification: vi.fn(), setBadgeCount: vi.fn(async (_count?: number) => undefined) }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount: mocks.setBadgeCount }) }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(async () => true),
  requestPermission: vi.fn(async () => "granted"),
  sendNotification: mocks.sendNotification,
}));

const tab: TabEntry = { id: "t1", harness: "claude", model: "", permissionMode: "bypassPermissions", status: "completed", created: "x", modified: "x" };
const chat: SessionEntry = {
  id: "chat-1",
  kind: "quick",
  projectPath: "/home/.raccoon/quick/chat-1",
  cwd: "/home/.raccoon/quick/chat-1",
  worktreeRemoved: false,
  title: "What is a monad?",
  created: "x",
  modified: "x",
  archived: false,
  pinned: false,
  tabs: [tab],
  activeTab: "t1",
};

async function openWindow(label: AppWindow, focused: boolean) {
  vi.resetModules();
  vi.spyOn(document, "hasFocus").mockReturnValue(focused);
  (await import("./appWindow")).setAppWindowForTest(label);
  const sessions = await import("./sessions");
  sessions.upsertSession(chat);
  const notify = await import("./notify");
  const floating = await import("./floating");
  notify.startNotifications();
  return { sessions, notify, floating };
}

/** What the other window last wrote about itself. */
function elsewhere(label: AppWindow, presence: { focused: boolean; sessionId: string | null }) {
  localStorage.setItem(`raccoon.presence.${label}`, JSON.stringify(presence));
  window.dispatchEvent(new StorageEvent("storage", { key: `raccoon.presence.${label}`, newValue: JSON.stringify(presence), storageArea: localStorage }));
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  localStorage.clear();
  mocks.sendNotification.mockReset();
  mocks.setBadgeCount.mockClear();
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "list_workspaces") return [];
    if (command === "floating_show") return null;
    throw new Error(`Unexpected command: ${command}`);
  });
});

/**
 * Each window opened here is a fresh copy of the modules, and each copy
 * listens on the one test `window`. A copy left listening after its test
 * would answer the next test's focus and storage events as a window that
 * does not exist any more, so every listener a test adds is taken off again.
 */
const added: [string, EventListenerOrEventListenerObject][] = [];
const realAdd = window.addEventListener.bind(window);
beforeEach(() => {
  window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    added.push([type, listener]);
    realAdd(type, listener, options);
  }) as typeof window.addEventListener;
});

afterEach(() => {
  for (const [type, listener] of added.splice(0)) window.removeEventListener(type, listener);
  window.addEventListener = realAdd;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("helper session attention", () => {
  it.each([true, false])("silences workers, retries and verifier tabs (focused: %s)", async (focused) => {
    const { notify } = await openWindow("main", focused);
    (await import("./prefs")).setPrefs({ sounds: true });
    const audio = vi.fn(function () { throw new Error("No audio device"); });
    vi.stubGlobal("AudioContext", audio);
    const worker = { ...chat, id: "worker", parent: { sessionId: "lead", tabId: "lead-tab" } };
    const retry = { ...worker, id: "retry" };
    // Verifiers are fresh tabs in the worker's session. No run or lead needs
    // to be loaded for the persisted parent relationship to keep them quiet.
    for (const [session, agentTab] of [[worker, tab], [retry, tab], [worker, { ...tab, id: "verifier" }]] as const) {
      for (const next of ["completed", "waiting"] as const) {
        notify.noteStatusChange(session, agentTab, "in_progress", next);
      }
    }
    await settle();
    const { renderHook } = await import("@testing-library/react");
    expect(renderHook(() => notify.useNotices()).result.current).toEqual([]);
    expect(audio).not.toHaveBeenCalled();
    expect(mocks.sendNotification).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith("notification_permission");
  });

  it.each([undefined, null])("keeps personal and lead session attention with parent %s", async (parent) => {
    const { notify } = await openWindow("main", true);
    (await import("./prefs")).setPrefs({ sounds: true });
    const audio = vi.fn(function () { throw new Error("No audio device"); });
    vi.stubGlobal("AudioContext", audio);
    const { renderHook } = await import("@testing-library/react");
    // Completion plays the sound without raising an in-app bottom-right toast.
    notify.noteStatusChange({ ...chat, parent }, tab, "in_progress", "completed");
    expect(renderHook(() => notify.useNotices()).result.current).toEqual([]);
    // Waiting still raises an in-app bottom-right toast and plays the sound.
    notify.noteStatusChange({ ...chat, parent }, tab, "in_progress", "waiting");
    const notices = renderHook(() => notify.useNotices()).result.current;
    expect(notices).toHaveLength(1);
    expect(notices[0].kind).toBe("waiting");
    notify.dismissNotice(notices[0].id);
    expect(audio).toHaveBeenCalledTimes(2);
  });

  it("plays the completion sound and updates unread/badge state without an in-app toast when focused on another session", async () => {
    const { notify, sessions } = await openWindow("main", true);
    const otherChat: SessionEntry = { ...chat, id: "chat-2", title: "Active conversation", tabs: [{ ...tab, id: "t2", status: "idle" }], activeTab: "t2" };
    sessions.upsertSession({ ...chat, tabs: [{ ...tab, status: "in_progress" }] });
    sessions.upsertSession(otherChat);
    sessions.selectSession("chat-2");
    (await import("./prefs")).setPrefs({ sounds: true });
    const audio = vi.fn(function () { throw new Error("No audio device"); });
    vi.stubGlobal("AudioContext", audio);
    const { renderHook } = await import("@testing-library/react");
    const { isUnread } = await import("./dashboard");

    // Transition another session's tab from in_progress -> completed while focused on chat-2.
    sessions.patchTab(chat.id, tab.id, { status: "completed" });
    notify.noteStatusChange(chat, { ...tab, status: "completed" }, "in_progress", "completed");
    await settle();

    expect(audio).toHaveBeenCalledTimes(1);
    expect(renderHook(() => notify.useNotices()).result.current).toEqual([]);
    expect(isUnread(sessions.getSessions().sessions.find((s) => s.id === chat.id)!)).toBe(true);
    expect(mocks.setBadgeCount.mock.calls.at(-1)?.[0]).toBe(1);

    // Waiting on that same session still shows an in-app toast.
    notify.noteStatusChange(chat, { ...tab, status: "waiting" }, "in_progress", "waiting");
    const notices = renderHook(() => notify.useNotices()).result.current;
    expect(notices).toHaveLength(1);
    expect(notices[0].kind).toBe("waiting");
    expect(audio).toHaveBeenCalledTimes(2);
  });

  it("suppresses cloud completion toasts and OS banners while keeping completion sound and waiting/failed alerts", async () => {
    const { notify } = await openWindow("main", true);
    (await import("./prefs")).setPrefs({ sounds: true });
    const audio = vi.fn(function () { throw new Error("No audio device"); });
    vi.stubGlobal("AudioContext", audio);
    const { renderHook } = await import("@testing-library/react");
    const cloudSession = { key: "cloud:org:ws:s1", title: "Cloud work", orgName: "Acme" };
    const cloudTab = { tabId: "ct1", harness: "claude" };

    notify.noteSessionStarted(cloudSession.key, cloudTab.tabId, "claude", "Cloud work started");
    expect(renderHook(() => notify.useNotices()).result.current).toHaveLength(1);

    notify.raiseCloudAttention({
      kind: "done",
      session: cloudSession,
      tab: cloudTab,
    } as unknown as Parameters<typeof notify.raiseCloudAttention>[0]);
    expect(audio).toHaveBeenCalledTimes(1);
    expect(renderHook(() => notify.useNotices()).result.current).toEqual([]);

    notify.raiseCloudAttention({
      kind: "waiting",
      session: cloudSession,
      tab: cloudTab,
    } as unknown as Parameters<typeof notify.raiseCloudAttention>[0]);
    expect(renderHook(() => notify.useNotices()).result.current).toEqual([
      expect.objectContaining({ sessionId: cloudSession.key, kind: "waiting" }),
    ]);

    notify.raiseCloudAttention({
      kind: "failed",
      session: cloudSession,
      tab: { tabId: "ct2", harness: "claude" },
    } as unknown as Parameters<typeof notify.raiseCloudAttention>[0]);
    expect(renderHook(() => notify.useNotices()).result.current).toHaveLength(2);
    expect(renderHook(() => notify.useNotices()).result.current[1].kind).toBe("failed");

    // Unfocused cloud completion sends ZERO OS desktop banners, plays the chime once, and clears stale notices.
    const away = await openWindow("main", false);
    (await import("./prefs")).setPrefs({ sounds: true });
    audio.mockClear();
    away.notify.noteSessionStarted(cloudSession.key, cloudTab.tabId, "claude", "Stale cloud start");
    away.notify.raiseCloudAttention({
      kind: "done",
      session: cloudSession,
      tab: cloudTab,
    } as unknown as Parameters<typeof away.notify.raiseCloudAttention>[0]);
    await settle();
    expect(mocks.sendNotification).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith("show_native_notification", expect.anything());
    expect(audio).toHaveBeenCalledTimes(1);
    expect(renderHook(() => away.notify.useNotices()).result.current).toEqual([]);

    // Unfocused secondary window never duplicates the cloud completion chime or sends a banner.
    const awayFloating = await openWindow("floating", false);
    (await import("./prefs")).setPrefs({ sounds: true });
    audio.mockClear();
    awayFloating.notify.raiseCloudAttention({
      kind: "done",
      session: cloudSession,
      tab: cloudTab,
    } as unknown as Parameters<typeof awayFloating.notify.raiseCloudAttention>[0]);
    await settle();
    expect(mocks.sendNotification).not.toHaveBeenCalled();
    expect(audio).not.toHaveBeenCalled();

    // Unfocused cloud waiting and failed STILL send OS desktop banners.
    const awayAlerts = await openWindow("main", false);
    awayAlerts.notify.raiseCloudAttention({
      kind: "waiting",
      session: cloudSession,
      tab: cloudTab,
    } as unknown as Parameters<typeof awayAlerts.notify.raiseCloudAttention>[0]);
    awayAlerts.notify.raiseCloudAttention({
      kind: "failed",
      session: cloudSession,
      tab: { tabId: "ct2", harness: "claude" },
    } as unknown as Parameters<typeof awayAlerts.notify.raiseCloudAttention>[0]);
    await settle();
    expect(mocks.sendNotification).toHaveBeenCalledTimes(2);
    expect(mocks.sendNotification.mock.calls[0][0].title).toContain("needs attention");
    expect(mocks.sendNotification.mock.calls[1][0].title).toContain("hit a problem");
  });

  it("keeps unfocused local completion free of OS banners while playing completion sound once, updating unread/badge, and clearing stale notices", async () => {
    const main = await openWindow("main", false);
    main.sessions.upsertSession({ ...chat, tabs: [{ ...tab, status: "in_progress" }] });
    (await import("./prefs")).setPrefs({ sounds: true });
    const audio = vi.fn(function () { throw new Error("No audio device"); });
    vi.stubGlobal("AudioContext", audio);
    const { renderHook } = await import("@testing-library/react");
    const { isUnread } = await import("./dashboard");

    main.notify.noteSessionStarted(chat.id, tab.id, "claude", "Started work");
    expect(renderHook(() => main.notify.useNotices()).result.current).toHaveLength(1);

    main.sessions.patchTab(chat.id, tab.id, { status: "completed" });
    main.notify.noteStatusChange(chat, { ...tab, status: "completed" }, "in_progress", "completed");
    await settle();

    expect(mocks.sendNotification).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith("show_native_notification", expect.anything());
    expect(audio).toHaveBeenCalledTimes(1);
    expect(renderHook(() => main.notify.useNotices()).result.current).toEqual([]);
    expect(isUnread(main.sessions.getSessions().sessions.find((s) => s.id === chat.id)!)).toBe(true);
    expect(mocks.setBadgeCount.mock.calls.at(-1)?.[0]).toBe(1);

    // Unfocused secondary window does not double-play the completion chime or send a banner.
    const floating = await openWindow("floating", false);
    (await import("./prefs")).setPrefs({ sounds: true });
    audio.mockClear();
    floating.notify.noteStatusChange(chat, tab, "in_progress", "completed");
    await settle();
    expect(mocks.sendNotification).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith("show_native_notification", expect.anything());
    expect(audio).not.toHaveBeenCalled();

    // Unfocused main window stays quiet while another app window is focused (that window plays the chime).
    const backgroundMain = await openWindow("main", false);
    (await import("./prefs")).setPrefs({ sounds: true });
    audio.mockClear();
    elsewhere("floating", { focused: true, sessionId: "chat-1" });
    backgroundMain.notify.noteStatusChange(chat, tab, "in_progress", "completed");
    await settle();
    expect(mocks.sendNotification).not.toHaveBeenCalled();
    expect(audio).not.toHaveBeenCalled();
  });
});

describe("attention across windows", () => {
  it("stays quiet while any independent chat window is focused", async () => {
    const main = await openWindow("main", false);
    elsewhere("floating", { focused: false, sessionId: null });
    elsewhere("chat-one", { focused: false, sessionId: "chat-1" });
    elsewhere("chat-two", { focused: true, sessionId: "chat-1" });
    main.notify.noteStatusChange(chat, { ...tab, status: "waiting" }, "in_progress", "waiting");
    await settle();
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it("tracks independent windows separately, ignoring Quick Chat's visibility and clearing presence on close", async () => {
    const window = await openWindow("chat-one", true);
    window.sessions.selectSession("chat-1");
    window.floating.resetFloating({ visible: false });
    expect(JSON.parse(localStorage.getItem("raccoon.presence.chat-one")!)).toEqual({ focused: true, sessionId: "chat-1" });
    expect(mocks.setBadgeCount).not.toHaveBeenCalled();
    globalThis.window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.getItem("raccoon.presence.chat-one")).toBeNull();
  });

  it("never redirects an independent chat's notification to Quick Chat", async () => {
    const main = await openWindow("main", false);
    elsewhere("chat-one", { focused: false, sessionId: "chat-1" });
    main.notify.noteStatusChange(chat, { ...tab, status: "waiting" }, "in_progress", "waiting");
    await settle();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(mocks.invoke).not.toHaveBeenCalledWith("floating_show", expect.anything());
  });

  it("sends one desktop banner, from the main window, when nobody is looking", async () => {
    const main = await openWindow("main", false);
    main.notify.noteStatusChange(chat, { ...tab, status: "waiting" }, "in_progress", "waiting");
    await settle();
    expect(mocks.sendNotification).toHaveBeenCalledTimes(1);
    expect(mocks.sendNotification.mock.calls[0][0].title).toContain("needs attention");

    // The floating window heard the same change. It never sends one of its own.
    mocks.sendNotification.mockClear();
    const floating = await openWindow("floating", false);
    floating.notify.noteStatusChange(chat, { ...tab, status: "waiting" }, "in_progress", "waiting");
    await settle();
    expect(mocks.sendNotification).not.toHaveBeenCalled();
    expect(floating.notify.useNotices).toBeDefined();
  });

  it("stays quiet in the main window while the reader is in the floating one", async () => {
    const main = await openWindow("main", false);
    elsewhere("floating", { focused: true, sessionId: "chat-1" });
    main.notify.noteStatusChange(chat, { ...tab, status: "waiting" }, "in_progress", "waiting");
    await settle();
    // No banner over a window the reader is typing in.
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it("ignores what an earlier run of the app left written for the floating window", async () => {
    // The app quit with the floating window focused; this run has not made one.
    localStorage.setItem("raccoon.presence.floating", JSON.stringify({ focused: true, sessionId: "chat-1" }));
    localStorage.setItem("raccoon.presence.chat-old", JSON.stringify({ focused: true, sessionId: "chat-1" }));
    const main = await openWindow("main", false);
    main.notify.noteStatusChange(chat, { ...tab, status: "waiting" }, "in_progress", "waiting");
    await settle();
    expect(mocks.sendNotification).toHaveBeenCalledTimes(1);
  });

  it("says where the reader is: the session on screen, and nothing while a floating window is hidden", async () => {
    const floating = await openWindow("floating", true);
    floating.sessions.selectSession("chat-1");
    expect(JSON.parse(localStorage.getItem("raccoon.presence.floating")!)).toEqual({ focused: true, sessionId: "chat-1" });
    // Hidden by the shortcut: its page still runs, but nobody sees it.
    floating.floating.resetFloating({ visible: false, sessionId: "chat-1" });
    expect(JSON.parse(localStorage.getItem("raccoon.presence.floating")!).focused).toBe(false);
  });

  it("brings the floating window back on the session a banner was about", async () => {
    const main = await openWindow("main", false);
    // The floating window shows this chat, and is hidden.
    elsewhere("floating", { focused: false, sessionId: "chat-1" });
    main.notify.noteStatusChange(chat, { ...tab, status: "waiting" }, "in_progress", "waiting");
    await settle();
    expect(mocks.sendNotification).toHaveBeenCalledTimes(1);

    // The reader clicks the banner: the app comes forward.
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(mocks.invoke).toHaveBeenCalledWith("floating_show", { sessionId: "chat-1", tabId: "t1" });

    // Once, not on every later return.
    mocks.invoke.mockClear();
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(mocks.invoke).not.toHaveBeenCalledWith("floating_show", expect.anything());
  });

  it("leaves the main window where it was for a banner about one of its own sessions", async () => {
    const main = await openWindow("main", false);
    main.floating.resetFloating({ visible: true, sessionId: null });
    main.notify.noteStatusChange(chat, { ...tab, status: "waiting" }, "in_progress", "waiting");
    await settle();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(mocks.invoke).not.toHaveBeenCalledWith("floating_show", expect.anything());
    expect(main.sessions.getSessionStore().selectedSessionId).toBeNull();
  });

  it("does not raise the floating window again when the reader already came back through it", async () => {
    const main = await openWindow("main", false);
    elsewhere("floating", { focused: false, sessionId: "chat-1" });
    main.notify.noteStatusChange(chat, { ...tab, status: "waiting" }, "in_progress", "waiting");
    await settle();
    // They press the shortcut: the floating window takes the focus and shows the chat.
    elsewhere("floating", { focused: true, sessionId: "chat-1" });
    // Later they click the main window.
    elsewhere("floating", { focused: false, sessionId: "chat-1" });
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(mocks.invoke).not.toHaveBeenCalledWith("floating_show", expect.anything());
  });

  it("does not raise the floating window over a main window that already shows the session", async () => {
    const main = await openWindow("main", false);
    // "Open in main window": the floating window still has the chat selected, and is hidden.
    elsewhere("floating", { focused: false, sessionId: "chat-1" });
    main.sessions.selectSession("chat-1");
    main.notify.noteStatusChange(chat, { ...tab, status: "waiting" }, "in_progress", "waiting");
    await settle();
    expect(mocks.sendNotification).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(mocks.invoke).not.toHaveBeenCalledWith("floating_show", expect.anything());
  });

  it("does not raise a floating window that only showed the session in an earlier run", async () => {
    // Remembered from last week; no floating window has been opened in this run.
    localStorage.setItem("raccoon.floating.session", "chat-1");
    const main = await openWindow("main", false);
    main.notify.noteStatusChange(chat, { ...tab, status: "waiting" }, "in_progress", "waiting");
    await settle();
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(mocks.invoke).not.toHaveBeenCalledWith("floating_show", expect.anything());
  });

  it("keeps the dock badge in the main window only", async () => {
    await openWindow("floating", true);
    await settle();
    expect(mocks.setBadgeCount).not.toHaveBeenCalled();
    await openWindow("main", true);
    await settle();
    expect(mocks.setBadgeCount).toHaveBeenCalled();
  });
});
