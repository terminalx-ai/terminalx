import { beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/types/events";
import type { EventsTailPage } from "@/lib/api";

const mocks = vi.hoisted(() => ({
  sessions: [] as { id: string; tabs: { id: string; status?: string; resetLogId?: string }[] }[],
  loadEvents: vi.fn(),
  loadEventsTail: vi.fn(),
  listSessions: vi.fn(),
  patchTab: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  agent: {
    loadEvents: mocks.loadEvents,
    loadEventsTail: mocks.loadEventsTail,
  },
  api: {
    listSessions: mocks.listSessions,
  },
}));
vi.mock("@/lib/sessions", () => ({
  getSessions: () => ({ sessions: mocks.sessions }),
  patchTab: mocks.patchTab,
}));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

function msg(seq: number, text: string, tabId = "t1"): AgentEvent {
  return {
    id: `ev-${tabId}-${seq}`,
    sessionId: "s1",
    tabId,
    harness: "claude",
    seq,
    ts: "2026-12-25T00:00:00Z",
    payload: { type: "user_message", text, queued: false },
  };
}

beforeEach(() => {
  vi.resetModules();
  mocks.loadEvents.mockReset();
  mocks.loadEventsTail.mockReset();
  mocks.listSessions.mockReset();
  mocks.patchTab.mockReset();
  mocks.sessions = [{ id: "s1", tabs: [{ id: "t1" }] }];
});

it("deduplicates concurrent loadTab calls for the same tab and generation", async () => {
  const store = await import("./agentEvents");
  let resolveTail!: (page: EventsTailPage) => void;
  mocks.loadEventsTail.mockImplementationOnce(
    () => new Promise<EventsTailPage>((resolve) => { resolveTail = resolve; }),
  );

  const first = store.loadTab("s1", "t1");
  const second = store.loadTab("s1", "t1");
  expect(mocks.loadEventsTail).toHaveBeenCalledTimes(1);

  resolveTail({ events: [msg(2, "latest")], hasMoreOlder: true, oldestSeq: 2 });
  await Promise.all([first, second]);
  expect(store.getTabLog("s1", "t1")).toMatchObject({
    loaded: true,
    hasMoreOlder: true,
    oldestLoadedSeq: 2,
  });
});

it("bounds concurrent history reads and prioritizes visible tabs ahead of background reads", async () => {
  const store = await import("./agentEvents");
  mocks.sessions = [
    { id: "s1", tabs: [{ id: "t1" }, { id: "t2" }, { id: "t3" }, { id: "t4" }, { id: "t5" }] },
  ];

  let active = 0;
  let peak = 0;
  const started: string[] = [];
  const resolvers = new Map<string, (page: EventsTailPage) => void>();

  mocks.loadEventsTail.mockImplementation((_sessionId: string, tabId: string) => {
    started.push(tabId);
    active++;
    peak = Math.max(peak, active);
    return new Promise<EventsTailPage>((resolve) => {
      resolvers.set(tabId, (page) => {
        active--;
        resolve(page);
      });
    });
  });

  // Subscribe only to t5 so it gets queued ahead of unsubscribed t4 once the 3 active slots fill.
  const unsubscribe = store.subscribeTabLog("s1", "t5", () => {});
  const loads = ["t1", "t2", "t3", "t4", "t5"].map((tabId) => store.loadTab("s1", tabId));

  expect(peak).toBe(store.MAX_CONCURRENT_HISTORY_READS);
  expect(started).toEqual(["t1", "t2", "t3"]);

  resolvers.get("t1")!({ events: [msg(1, "one", "t1")], hasMoreOlder: false, oldestSeq: 1 });
  await vi.waitFor(() => expect(started[3]).toBe("t5"));

  for (const tabId of ["t2", "t3", "t5"]) {
    resolvers.get(tabId)!({ events: [msg(1, tabId, tabId)], hasMoreOlder: false, oldestSeq: 1 });
  }
  await vi.waitFor(() => expect(resolvers.has("t4")).toBe(true));
  resolvers.get("t4")!({ events: [msg(1, "four", "t4")], hasMoreOlder: false, oldestSeq: 1 });
  await Promise.all(loads);
  unsubscribe();
  expect(peak).toBe(store.MAX_CONCURRENT_HISTORY_READS);
});

it("loads the latest tail first, pages older turns cleanly, and preserves loaded older history across tail reconcile", async () => {
  const store = await import("./agentEvents");
  mocks.listSessions.mockResolvedValue(mocks.sessions);
  const unsubscribe = store.subscribeTabLog("s1", "t1", () => {});

  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(5, "turn 3"), msg(6, "turn 4")],
    hasMoreOlder: true,
    oldestSeq: 5,
  });
  await store.loadTab("s1", "t1");
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([5, 6]);
  expect(store.getTabLog("s1", "t1").hasMoreOlder).toBe(true);
  expect(store.getTabLog("s1", "t1").oldestLoadedSeq).toBe(5);

  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(3, "turn 2"), msg(4, "turn 2b")],
    hasMoreOlder: true,
    oldestSeq: 3,
  });
  const added = await store.loadOlderTabEvents("s1", "t1");
  expect(added).toBe(2);
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([3, 4, 5, 6]);
  expect(store.getTabLog("s1", "t1").oldestLoadedSeq).toBe(3);
  expect(mocks.loadEventsTail).toHaveBeenLastCalledWith("s1", "t1", { before: 5 });

  // A reconcile tail refresh brings in newer seq 7 without losing older seqs 3..4 or resetting oldestLoadedSeq.
  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(5, "turn 3"), msg(6, "turn 4"), msg(7, "turn 5")],
    hasMoreOlder: true,
    oldestSeq: 5,
  });
  await store.reconcileAgentEvents();
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([3, 4, 5, 6, 7]);
  expect(store.getTabLog("s1", "t1").oldestLoadedSeq).toBe(3);
  expect(store.getTabLog("s1", "t1").hasMoreOlder).toBe(true);

  // Loading all remaining older pages stops once hasMoreOlder becomes false.
  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(1, "turn 1"), msg(2, "turn 1b")],
    hasMoreOlder: false,
    oldestSeq: 1,
  });
  await store.loadAllOlderTabEvents("s1", "t1");
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(store.getTabLog("s1", "t1").hasMoreOlder).toBe(false);
  unsubscribe();
});

it("records olderLoadError when loading earlier messages fails and clears it on retry", async () => {
  const store = await import("./agentEvents");
  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(3, "latest")],
    hasMoreOlder: true,
    oldestSeq: 3,
  });
  await store.loadTab("s1", "t1");

  mocks.loadEventsTail.mockRejectedValueOnce(new Error("disk busy"));
  expect(await store.loadOlderTabEvents("s1", "t1")).toBe(0);
  expect(store.getTabLog("s1", "t1")).toMatchObject({
    loadingOlder: false,
    olderLoadError: "disk busy",
    hasMoreOlder: true,
  });

  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(1, "first"), msg(2, "second")],
    hasMoreOlder: false,
    oldestSeq: 1,
  });
  expect(await store.loadOlderTabEvents("s1", "t1")).toBe(2);
  expect(store.getTabLog("s1", "t1").olderLoadError).toBeUndefined();
  expect(store.getTabLog("s1", "t1").hasMoreOlder).toBe(false);
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([1, 2, 3]);
});

it("falls back to loadEvents when loadEventsTail is unsupported by an older runtime", async () => {
  const store = await import("./agentEvents");
  mocks.loadEventsTail.mockRejectedValueOnce(new Error("unsupported local session operation"));
  mocks.loadEvents.mockResolvedValueOnce([msg(1, "legacy")]);
  await store.loadTab("s1", "t1");
  expect(mocks.loadEvents).toHaveBeenCalledWith("s1", "t1");
  expect(store.getTabLog("s1", "t1")).toMatchObject({
    loaded: true,
    hasMoreOlder: false,
  });
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([1]);
});
