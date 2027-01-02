import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
  sessions: [{ id: "s1", tabs: [{ id: "t1" }, { id: "t2" }] }],
  loaded: true,
  patchTab: vi.fn(),
  loadEvents: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ agent: { loadEvents: mocks.loadEvents } }));
vi.mock("@/lib/sessions", () => ({ getSessions: () => ({ loaded: mocks.loaded, sessions: mocks.sessions }), patchTab: mocks.patchTab }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (name, handler) => { mocks.handlers.set(name, handler); return () => {}; }) }));

beforeEach(() => {
  vi.resetModules();
  mocks.handlers.clear();
  mocks.loaded = true;
  mocks.patchTab.mockClear();
  mocks.sessions = [{ id: "s1", tabs: [{ id: "t1" }, { id: "t2" }] }];
});

it("drops closed local tab and session transcripts, and ignores their late events", async () => {
  const events = await import("./agentEvents");
  await events.subscribeAgentEvents();
  events.setTabStatus("s1", "t1", "idle");
  events.setTabStatus("s1", "t2", "idle");
  mocks.sessions[0].tabs = [{ id: "t2" }];
  mocks.handlers.get("session_updated")!({ payload: mocks.sessions[0] });
  expect(events.getTabLog("s1", "t1").version).toBe(0);
  expect(events.getTabLog("s1", "t2").version).toBeGreaterThan(0);
  mocks.handlers.get("tab_status")!({ payload: { sessionId: "s1", tabId: "t1", status: "completed" } });
  expect(events.getTabLog("s1", "t1").version).toBe(0);
  mocks.sessions = [];
  mocks.handlers.get("session_deleted")!({ payload: "s1" });
  expect(events.getTabLog("s1", "t2").version).toBe(0);
});

it("passes on a status it hears before the first list, and no other of a tab it does not know", async () => {
  const events = await import("./agentEvents");
  await events.subscribeAgentEvents();
  mocks.sessions = [];
  const told = () => mocks.handlers.get("tab_status")!({ payload: { sessionId: "s1", tabId: "t1", status: "waiting", goesOnAt: 5_000, cutOffByRestart: true } });
  told();
  expect(mocks.patchTab).not.toHaveBeenCalled();
  mocks.loaded = false;
  told();
  expect(mocks.patchTab.mock.calls).toEqual([["s1", "t1", { status: "waiting", turnFailed: false, goesOnAt: 5_000, cutOffByRestart: true }]]);
});

it("hears with a tab's status whether a restart cut it off, and keeps that until it is told otherwise or the chat goes on", async () => {
  const events = await import("./agentEvents");
  await events.subscribeAgentEvents();
  const hears = (told: object, was: object) => {
    mocks.sessions = [{ id: "s1", tabs: [{ id: "t1", ...was } as { id: string }] }];
    mocks.handlers.get("tab_status")!({ payload: { sessionId: "s1", tabId: "t1", ...told } });
    return (mocks.patchTab.mock.lastCall![2] as { cutOffByRestart?: boolean }).cutOffByRestart;
  };
  const noted = { status: "waiting", cutOffByRestart: true };
  expect(hears(noted, { status: "idle" })).toBe(true);
  expect(hears(noted, { status: "waiting" }), "it waited already").toBe(true);
  expect(hears({ status: "waiting" }, noted), "not said").toBe(true);
  expect(hears({ status: "waiting", cutOffByRestart: false }, noted)).toBeUndefined();
  expect(hears({ status: "in_progress" }, noted)).toBeUndefined();
});

it("keeps a closed tab's transcript while a chat that goes on from it still shows it", async () => {
  const events = await import("./agentEvents");
  await events.subscribeAgentEvents();
  events.setTabStatus("s1", "t1", "idle");
  const stop = events.subscribeTabLog("s1", "t1", () => {});
  mocks.sessions[0].tabs = [{ id: "t2" }];
  // Closed, then anything else changes in the session: a turn, a new title, a status.
  for (let i = 0; i < 3; i++) mocks.handlers.get("session_updated")!({ payload: mocks.sessions[0] });
  expect(events.getTabLog("s1", "t1").version).toBeGreaterThan(0);
  stop();
  mocks.handlers.get("session_updated")!({ payload: mocks.sessions[0] });
  expect(events.getTabLog("s1", "t1").version).toBe(0);
});

it("does not empty a closed tab's transcript when it is read again, even one that was reset", async () => {
  const events = await import("./agentEvents");
  mocks.sessions = [{ id: "s1", tabs: [{ id: "t1", resetLogId: "reset-1" } as { id: string }, { id: "t2" }] }];
  const said = { id: "e1", sessionId: "s1", tabId: "t1", harness: "claude", seq: 1, ts: "now", payload: { type: "assistant_text" as const, text: "kept" } };
  mocks.loadEvents.mockResolvedValue([said]);
  await events.loadTab("s1", "t1");
  mocks.sessions = [{ id: "s1", tabs: [{ id: "t2" }] }];
  const reading = events.loadTab("s1", "t1");
  expect(events.getTabLog("s1", "t1").events).toEqual([said]);
  await reading;
  expect(events.getTabLog("s1", "t1").events).toEqual([said]);
});

it("does not resurrect a transcript whose history finishes loading after it closed", async () => {
  const events = await import("./agentEvents");
  let finish!: (value: unknown[]) => void;
  mocks.loadEvents.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const loading = events.loadTab("s1", "t1");
  events.dropTabLog("s1", "t1");
  finish([]);
  await loading;
  expect(events.getTabLog("s1", "t1").loaded).toBe(false);
});

it("replaces reset history and rejects a read started before the reset", async () => {
  const store = await import("./agentEvents");
  await store.subscribeAgentEvents();
  let finish!: (value: unknown[]) => void;
  mocks.loadEvents.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const loading = store.loadTab("s1", "t1");
  const first = { id: "first", sessionId: "s1", tabId: "t1", harness: "claude", seq: 1, ts: "now", payload: { type: "assistant_text" as const, text: "retained" } };
  const later = { ...first, id: "later", seq: 2, payload: { type: "assistant_text" as const, text: "removed" } };
  store.mergeTabEvents("s1", "t1", [first, later]);
  mocks.loadEvents.mockResolvedValueOnce([first]);
  mocks.handlers.get("tab_history_reset")!({ payload: { sessionId: "s1", tabId: "t1" } });
  await vi.waitFor(() => expect(store.getTabLog("s1", "t1").events).toEqual([first]));
  finish([first, later]);
  await loading;
  expect(store.getTabLog("s1", "t1").events).toEqual([first]);
});

it("records why history could not be read, and a retry reads it again and clears the error", async () => {
  const store = await import("./agentEvents");
  mocks.loadEvents.mockRejectedValueOnce(new Error("database is locked"));
  await expect(store.loadTab("s1", "t1")).rejects.toThrow("database is locked");
  expect(store.getTabLog("s1", "t1")).toMatchObject({ loaded: true, loadError: "database is locked" });

  let finish!: (value: unknown[]) => void;
  mocks.loadEvents.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const retrying = store.retryLoadTab("s1", "t1");
  // While the retry reads, the tab is loading again, with no error standing.
  expect(store.getTabLog("s1", "t1").loaded).toBe(false);
  expect(store.getTabLog("s1", "t1").loadError).toBeUndefined();
  const event = { id: "e1", sessionId: "s1", tabId: "t1", harness: "claude", seq: 1, ts: "now", payload: { type: "assistant_text" as const, text: "back" } };
  finish([event]);
  await retrying;
  expect(store.getTabLog("s1", "t1")).toMatchObject({ loaded: true, events: [event] });
  expect(store.getTabLog("s1", "t1").loadError).toBeUndefined();
});

it("clears a standing load error once a later read succeeds", async () => {
  const store = await import("./agentEvents");
  mocks.loadEvents.mockRejectedValueOnce("unreadable");
  await expect(store.loadTab("s1", "t1")).rejects.toBe("unreadable");
  expect(store.getTabLog("s1", "t1").loadError).toBe("unreadable");
  mocks.loadEvents.mockResolvedValueOnce([]);
  await store.loadTab("s1", "t1");
  expect(store.getTabLog("s1", "t1").loadError).toBeUndefined();
});
