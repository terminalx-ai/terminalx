import { beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/types/events";
import type { EventsTailPage } from "@/lib/api";
import { heldQueueFrom } from "@terminalx/portable/heldQueue";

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

it("falls back to loadEvents only when loadEventsTail is unsupported, not on normal tab-not-found errors", async () => {
  const store = await import("./agentEvents");
  mocks.loadEventsTail.mockRejectedValueOnce(new Error("tab t1 not found"));
  await expect(store.loadTab("s1", "t1")).rejects.toThrow("tab t1 not found");
  expect(mocks.loadEvents).not.toHaveBeenCalled();

  mocks.loadEventsTail.mockRejectedValueOnce(new Error("unsupported local session operation"));
  mocks.loadEvents.mockResolvedValueOnce([msg(1, "legacy")]);
  await store.reloadTabHistory("s1", "t1");
  expect(mocks.loadEvents).toHaveBeenCalledWith("s1", "t1");
  expect(store.getTabLog("s1", "t1")).toMatchObject({
    loaded: true,
    hasMoreOlder: false,
  });
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([1]);
});

it("carries leadingConversation into ConversationView so multi-conversation tails render immediately", async () => {
  const store = await import("./agentEvents");
  const { ConversationView } = await import("@/lib/transcript");
  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(10, "latest in conv-2")],
    hasMoreOlder: true,
    oldestSeq: 10,
    leadingConversation: "conv-2",
  });
  await store.loadTab("s1", "t1");
  const tailLog = store.getTabLog("s1", "t1");
  expect(tailLog.leadingConversation).toBe("conv-2");

  const view = new ConversationView("conv-2", true, false, tailLog.leadingConversation ?? null);
  view.update(tailLog.events);
  expect(view.transcript(false).turns).toHaveLength(1);
  expect(view.transcript(false).turns[0]?.prompt?.text).toBe("latest in conv-2");

  // Once older history reaches seq 1, leadingConversation clears to null and the marker takes over.
  const marker: AgentEvent = {
    id: "conv-marker",
    sessionId: "s1",
    tabId: "t1",
    harness: "claude",
    seq: 5,
    ts: "2026-12-25T00:00:00Z",
    payload: { type: "conversation", id: "conv-2", harness: "claude", resumed: false },
  };
  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(1, "first conv"), marker],
    hasMoreOlder: false,
    oldestSeq: 1,
    leadingConversation: null,
  });
  await store.loadOlderTabEvents("s1", "t1");
  const fullLog = store.getTabLog("s1", "t1");
  expect(fullLog.leadingConversation).toBeNull();
  const fullView = new ConversationView("conv-2", true, false, fullLog.leadingConversation ?? null);
  fullView.update(fullLog.events);
  expect(fullView.transcript(false).turns.map((t) => t.prompt?.text)).toEqual(["latest in conv-2"]);
  expect(fullView.conversationsWithMessages().has(null)).toBe(true);
  expect(fullView.conversationsWithMessages().has("conv-2")).toBe(true);
});

it("replaces stale history instead of stitching a middle gap when reconcile returns a non-overlapping tail", async () => {
  const store = await import("./agentEvents");
  mocks.listSessions.mockResolvedValue(mocks.sessions);
  const unsubscribe = store.subscribeTabLog("s1", "t1", () => {});

  // Initial load has seq 1..2 (whole chat so far).
  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(1, "turn 1"), msg(2, "turn 2")],
    hasMoreOlder: false,
    oldestSeq: 1,
  });
  await store.loadTab("s1", "t1");

  // While suspended, many turns happened so reconcile returns only the newest tail (seq 20..21).
  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(20, "turn 20"), msg(21, "turn 21")],
    hasMoreOlder: true,
    oldestSeq: 20,
  });
  await store.reconcileAgentEvents();
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([20, 21]);
  expect(store.getTabLog("s1", "t1").hasMoreOlder).toBe(true);
  expect(store.getTabLog("s1", "t1").oldestLoadedSeq).toBe(20);

  // Loading older recovers the middle events cleanly without any permanent gap.
  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(10, "turn 10"), msg(11, "turn 11")],
    hasMoreOlder: true,
    oldestSeq: 10,
  });
  await store.loadOlderTabEvents("s1", "t1");
  expect(mocks.loadEventsTail).toHaveBeenLastCalledWith("s1", "t1", { before: 20 });
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([10, 11, 20, 21]);
  unsubscribe();
});

it("loadAllOlderTabEvents awaits an in-flight older-page read and retries past a stale olderLoadError", async () => {
  const store = await import("./agentEvents");
  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(5, "latest")],
    hasMoreOlder: true,
    oldestSeq: 5,
  });
  await store.loadTab("s1", "t1");

  // 1. Trigger a stale olderLoadError first.
  mocks.loadEventsTail.mockRejectedValueOnce(new Error("transient io error"));
  expect(await store.loadOlderTabEvents("s1", "t1")).toBe(0);
  expect(store.getTabLog("s1", "t1").olderLoadError).toBe("transient io error");

  // 2. Start an in-flight upward-scroll page fetch, then invoke loadAllOlderTabEvents concurrently.
  let resolvePage2!: (page: EventsTailPage) => void;
  mocks.loadEventsTail
    .mockImplementationOnce(() => new Promise<EventsTailPage>((resolve) => { resolvePage2 = resolve; }))
    .mockResolvedValueOnce({ events: [msg(1, "oldest"), msg(2, "second")], hasMoreOlder: false, oldestSeq: 1 });

  const scrollLoad = store.loadOlderTabEvents("s1", "t1");
  const findLoadAll = store.loadAllOlderTabEvents("s1", "t1");

  resolvePage2({ events: [msg(3, "middle"), msg(4, "fourth")], hasMoreOlder: true, oldestSeq: 3 });
  await Promise.all([scrollLoad, findLoadAll]);

  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  expect(store.getTabLog("s1", "t1").hasMoreOlder).toBe(false);
  expect(store.getTabLog("s1", "t1").olderLoadError).toBeUndefined();
});

it("loadFullTab fetches the tail and drains every older page even when the tail was already loaded", async () => {
  const store = await import("./agentEvents");
  mocks.loadEventsTail
    .mockResolvedValueOnce({ events: [msg(5, "latest")], hasMoreOlder: true, oldestSeq: 5 })
    .mockResolvedValueOnce({ events: [msg(3, "middle")], hasMoreOlder: true, oldestSeq: 3 })
    .mockResolvedValueOnce({ events: [msg(1, "earliest")], hasMoreOlder: false, oldestSeq: 1 });

  await store.loadTab("s1", "t1");
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([5]);

  await store.loadFullTab("s1", "t1");
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([1, 3, 5]);
  expect(store.getTabLog("s1", "t1").hasMoreOlder).toBe(false);
});

it("clears loadingOlder when reconcileAgentEvents invalidates an in-flight older-page read", async () => {
  const store = await import("./agentEvents");
  mocks.listSessions.mockResolvedValue(mocks.sessions);
  const unsubscribe = store.subscribeTabLog("s1", "t1", () => {});

  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(5, "latest")],
    hasMoreOlder: true,
    oldestSeq: 5,
  });
  await store.loadTab("s1", "t1");

  let resolveStaleOlder!: (page: EventsTailPage) => void;
  mocks.loadEventsTail
    .mockImplementationOnce(() => new Promise<EventsTailPage>((resolve) => { resolveStaleOlder = resolve; }))
    .mockResolvedValueOnce({ events: [msg(5, "latest"), msg(6, "newer")], hasMoreOlder: true, oldestSeq: 5 });

  const staleOlder = store.loadOlderTabEvents("s1", "t1");
  expect(store.getTabLog("s1", "t1").loadingOlder).toBe(true);

  await store.reconcileAgentEvents();
  expect(store.getTabLog("s1", "t1").loadingOlder).toBe(false);

  // When the invalidated older-page read later settles, loadingOlder stays false and a fresh older read works.
  resolveStaleOlder({ events: [msg(1, "stale")], hasMoreOlder: false, oldestSeq: 1 });
  expect(await staleOlder).toBe(0);
  expect(store.getTabLog("s1", "t1").loadingOlder).toBe(false);

  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(1, "recovered")],
    hasMoreOlder: false,
    oldestSeq: 1,
  });
  expect(await store.loadOlderTabEvents("s1", "t1")).toBe(1);
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([1, 5, 6]);
  expect(store.getTabLog("s1", "t1").loadingOlder).toBe(false);
  unsubscribe();
});

it("detects a non-overlapping reconcile gap even when a live event arrives before the tail resolves", async () => {
  const store = await import("./agentEvents");
  mocks.listSessions.mockResolvedValue(mocks.sessions);
  const unsubscribe = store.subscribeTabLog("s1", "t1", () => {});

  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(1, "turn 1"), msg(2, "turn 2")],
    hasMoreOlder: false,
    oldestSeq: 1,
  });
  await store.loadTab("s1", "t1");

  let resolveReconcileTail: ((page: EventsTailPage) => void) | undefined;
  mocks.loadEventsTail.mockImplementationOnce(
    () => new Promise<EventsTailPage>((resolve) => { resolveReconcileTail = resolve; }),
  );
  const reconciling = store.reconcileAgentEvents();

  // A live event (seq 22) arrives on wake/reattach before the reconcile tail (seq 10..21) resolves.
  store.applyEvent(msg(22, "live on wake"));
  await vi.waitFor(() => expect(resolveReconcileTail).toBeDefined());

  resolveReconcileTail!({
    events: [msg(10, "turn 10"), msg(21, "turn 21")],
    hasMoreOlder: true,
    oldestSeq: 10,
  });
  await reconciling;

  // Stale pre-gap [1, 2] are dropped, live seq 22 is kept, and older seqs 3..9 remain recoverable.
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([10, 21, 22]);
  expect(store.getTabLog("s1", "t1").hasMoreOlder).toBe(true);
  expect(store.getTabLog("s1", "t1").oldestLoadedSeq).toBe(10);

  mocks.loadEventsTail.mockResolvedValueOnce({
    events: [msg(3, "turn 3"), msg(9, "turn 9")],
    hasMoreOlder: true,
    oldestSeq: 3,
  });
  await store.loadOlderTabEvents("s1", "t1");
  expect(mocks.loadEventsTail).toHaveBeenLastCalledWith("s1", "t1", { before: 10 });
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([3, 9, 10, 21, 22]);
  unsubscribe();
});

function piece(seq: number, text: string, messageId = "m1"): AgentEvent {
  return { ...msg(seq, ""), id: `piece-${seq}`, messageTs: "2026-12-25T00:00:01Z", payload: { type: "delta", delta: "text_delta", block: { messageId, index: 0 }, text } };
}

function answer(seq: number, text: string, messageId = "m1"): AgentEvent {
  return { ...msg(seq, ""), id: `answer-${seq}`, payload: { type: "assistant_text", block: { messageId, index: 0 }, text } };
}

const running = (seq: number, text: string, extra: { cut?: boolean } = {}): NonNullable<EventsTailPage["live"]> =>
  ({ seq, blocks: [{ block: { messageId: "m1", index: 0 }, kind: "text", text, ...extra }] });

/** A tab whose history read is still out. */
async function joining() {
  const store = await import("./agentEvents");
  let resolve!: (page: EventsTailPage) => void;
  mocks.loadEventsTail.mockImplementationOnce(() => new Promise<EventsTailPage>((done) => { resolve = done; }));
  const load = store.loadTab("s1", "t1");
  return {
    store,
    texts: () => store.getTabLog("s1", "t1").stream.map((block) => block.text),
    read: async (page: Partial<EventsTailPage>) => {
      resolve({ events: [msg(1, "go")], hasMoreOlder: false, oldestSeq: 1, ...page });
      await load;
    },
  };
}

it("shows the running text a joining window missed, then each later piece once", async () => {
  const { store, texts, read } = await joining();
  // Sent out while the history is read: 15 to 17 are in the running text too.
  for (const seq of [15, 16, 17, 18]) store.applyEvent(piece(seq, `${seq} `));
  await read({ live: running(17, "begin 15 16 17 ") });
  expect(texts()).toEqual(["begin 15 16 17 18 "]);
  // One of the old ones comes late.
  store.applyEvent(piece(17, "17 "));
  store.applyEvent(piece(19, "19 "));
  store.applyEvent(piece(20, "20"));
  expect(texts()).toEqual(["begin 15 16 17 18 19 20"]);
  store.applyEvent(answer(21, "all of it"));
  expect(texts()).toEqual([]);
});

it("shows the finished text and not the running one when the answer ended during the read", async () => {
  const fromLog = await joining();
  await fromLog.read({ events: [msg(1, "go"), answer(6, "done")], live: running(5, "do") });
  expect(fromLog.texts()).toEqual([]);

  vi.resetModules();
  const sentOut = await joining();
  sentOut.store.applyEvent(answer(6, "done"));
  await sentOut.read({ live: running(5, "do") });
  expect(sentOut.texts()).toEqual([]);
});

it("keeps what it has when nothing was running at the time of the read", async () => {
  const { store, texts, read } = await joining();
  store.applyEvent(piece(4, "new "));
  await read({ live: { seq: 3, blocks: [] } });
  store.applyEvent(piece(5, "answer"));
  expect(texts()).toEqual(["new answer"]);
});

it("reads an older runtime, which sends no running text, as before", async () => {
  const { store, texts, read } = await joining();
  store.applyEvent(piece(4, "four "));
  await read({ events: [msg(1, "go"), { ...msg(2, ""), payload: { type: "turn_started" } }] });
  store.applyEvent(piece(5, "five"));
  expect(texts()).toEqual(["four five"]);
});

it("marks a running text whose beginning the runtime cut, unless the window has it", async () => {
  const joined = await joining();
  await joined.read({ live: running(9, "the end", { cut: true }) });
  expect(joined.texts()).toEqual(["…the end"]);

  vi.resetModules();
  const there = await joining();
  there.store.applyEvent(piece(2, "all from the beginning to the end"));
  await there.read({ live: running(2, "the end", { cut: true }) });
  expect(there.texts()).toEqual(["all from the beginning to the end"]);
});

it("takes the pieces of a restarted runtime, which counts from its last saved event again", async () => {
  const { store, texts, read } = await joining();
  await read({ live: running(50, "half") });
  store.applyEvent({ ...msg(2, "again"), id: "after-restart" });
  store.applyEvent(piece(3, "new", "m2"));
  expect(texts()).toEqual(["new"]);
});

it("joins the running text again when the history is read after a resume", async () => {
  const { store, texts, read } = await joining();
  await read({ live: running(5, "one ") });
  const off = store.subscribeTabLog("s1", "t1", () => {});
  mocks.listSessions.mockResolvedValue(mocks.sessions);
  mocks.loadEventsTail.mockImplementationOnce(async () => {
    store.applyEvent(piece(9, "four"));
    return { events: [msg(1, "go")], hasMoreOlder: false, oldestSeq: 1, live: running(8, "one two three ") };
  });
  await store.reconcileAgentEvents();
  off();
  expect(texts()).toEqual(["one two three four"]);
});

it("keeps the held follow-ups of a page and lets a change of a restarted runtime through", async () => {
  const store = await import("./agentEvents");
  const held = (text: string) => ({ items: [{ id: "h1", text, images: [] }], paused: false, sending: null, next: null, error: null });
  const event = (seq: number, payload: object) => ({ id: `held-${seq}`, sessionId: "s1", tabId: "t1", harness: "claude", seq, ts: "2026-12-11T10:00:00Z", payload }) as unknown as AgentEvent;
  mocks.loadEventsTail.mockResolvedValueOnce({ events: [event(700, { type: "assistant_text", text: "Working" })], hasMoreOlder: true, oldestSeq: 700, held: { seq: 730, held: held("then update the docs") } });
  await store.loadTab("s1", "t1");
  const queue = () => { const log = store.getTabLog("s1", "t1"); return heldQueueFrom(log.events, log.held).items.map((item) => item.text); };
  expect(queue()).toEqual(["then update the docs"]);
  // The runtime starts again and numbers from its last saved event: the page's 730 counted pieces that were never saved.
  await store.reconcileAgentEvents({ runtimeRestarted: true });
  store.applyEvent(event(701, { type: "held_queue", queue: { ...held(""), items: [] } }));
  expect(queue()).toEqual([]);
});

/** `turns` turns of one message each as the runtime pages them: at most `limit` before the cursor, 15 unless asked for more. */
function pagedChat(turns: number) {
  mocks.loadEventsTail.mockImplementation(async (_session: string, _tab: string, options?: { before?: number; limit?: number }) => {
    const end = (options?.before ?? turns + 1) - 1;
    const start = Math.max(1, end - Math.min(options?.limit ?? 15, 50) + 1);
    return { events: Array.from({ length: end - start + 1 }, (_, i) => msg(start + i, `turn ${start + i}`)), hasMoreOlder: start > 1, oldestSeq: start };
  });
}

it("reads all of a long chat with one change to what is shown, however many pages it takes", async () => {
  const store = await import("./agentEvents");
  pagedChat(8_000);
  await store.loadTab("s1", "t1");
  const shown = new Set<number>();
  const unsubscribe = store.subscribeTabLog("s1", "t1", () => { shown.add(store.getTabLog("s1", "t1").events.length); });
  await store.loadAllOlderTabEvents("s1", "t1");
  const log = store.getTabLog("s1", "t1");
  expect(log.events.map((e) => e.seq)).toEqual(Array.from({ length: 8_000 }, (_, i) => i + 1));
  expect(log).toMatchObject({ hasMoreOlder: false, loadingOlder: false, oldestLoadedSeq: 1 });
  expect([...shown]).toEqual([15, 8_000]);
  unsubscribe();
});

it("keeps the pages it got when reading all of a chat fails, and goes on from there", async () => {
  const store = await import("./agentEvents");
  pagedChat(200);
  await store.loadTab("s1", "t1");
  const paged = mocks.loadEventsTail.getMockImplementation()!;
  let left = 2;
  mocks.loadEventsTail.mockImplementation(async (...args: unknown[]) => {
    if (left-- === 0) throw new Error("disk is busy");
    return paged(...args);
  });
  await store.loadAllOlderTabEvents("s1", "t1");
  expect(store.getTabLog("s1", "t1")).toMatchObject({ hasMoreOlder: true, loadingOlder: false, olderLoadError: "disk is busy", oldestLoadedSeq: 86 });
  expect(store.getTabLog("s1", "t1").events[0].seq).toBe(86);
  await store.loadAllOlderTabEvents("s1", "t1");
  expect(store.getTabLog("s1", "t1").events).toHaveLength(200);
  expect(store.getTabLog("s1", "t1").olderLoadError).toBeUndefined();
});

it("starts again when the history is read anew while all of a chat is being read", async () => {
  const store = await import("./agentEvents");
  mocks.listSessions.mockResolvedValue(mocks.sessions);
  const unsubscribe = store.subscribeTabLog("s1", "t1", () => {});
  pagedChat(120);
  await store.loadTab("s1", "t1");
  const paged = mocks.loadEventsTail.getMockImplementation()!;
  let release!: () => void;
  mocks.loadEventsTail.mockImplementationOnce(async (...args: unknown[]) => {
    await new Promise<void>((resolve) => { release = resolve; });
    return paged(...args);
  });
  const all = store.loadAllOlderTabEvents("s1", "t1");
  await store.reconcileAgentEvents();
  release();
  await all;
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
  expect(store.getTabLog("s1", "t1").loadingOlder).toBe(false);
  unsubscribe();
});

it.each([["all of a chat", "loadAllOlderTabEvents"], ["one older page", "loadOlderTabEvents"]] as const)("leaves no gap when a newer tail that does not join on comes while %s is read", async (_, read) => {
  const store = await import("./agentEvents");
  mocks.listSessions.mockResolvedValue(mocks.sessions);
  const unsubscribe = store.subscribeTabLog("s1", "t1", () => {});
  pagedChat(60);
  await store.loadTab("s1", "t1");
  // The chat went on by more than one page while the connection was away.
  pagedChat(210);
  const paged = mocks.loadEventsTail.getMockImplementation()!;
  let tail!: () => void;
  mocks.loadEventsTail.mockImplementationOnce(async (...args: unknown[]) => {
    await new Promise<void>((resolve) => { tail = resolve; });
    return paged(...args);
  });
  const resumed = store.reconcileAgentEvents();
  await vi.waitFor(() => expect(tail).toBeTypeOf("function"));
  let older!: () => void;
  mocks.loadEventsTail.mockImplementationOnce(async (...args: unknown[]) => {
    await new Promise<void>((resolve) => { older = resolve; });
    return paged(...args);
  });
  const reading = store[read]("s1", "t1");
  // Copying the chat meanwhile waits for the same read, and must not take less for all of it.
  const all = store.loadAllOlderTabEvents("s1", "t1");
  tail();
  await resumed;
  older();
  await Promise.all([reading, all]);
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual(Array.from({ length: 210 }, (_, i) => i + 1));
  expect(store.getTabLog("s1", "t1")).toMatchObject({ hasMoreOlder: false, loadingOlder: false });
  unsubscribe();
});

it("loads a chat on screen whose first read a resume overtook", async () => {
  const store = await import("./agentEvents");
  mocks.listSessions.mockResolvedValue(mocks.sessions);
  const unsubscribe = store.subscribeTabLog("s1", "t1", () => {});
  let finish!: (page: EventsTailPage) => void;
  mocks.loadEventsTail
    .mockImplementationOnce(() => new Promise<EventsTailPage>((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce({ events: [msg(1, "hello")], hasMoreOlder: false, oldestSeq: 1 });
  const first = store.loadTab("s1", "t1");
  await store.reconcileAgentEvents();
  finish({ events: [msg(1, "hello")], hasMoreOlder: false, oldestSeq: 1 });
  await first;
  expect(store.getTabLog("s1", "t1")).toMatchObject({ loaded: true, compactionContinuityKnown: true });
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([1]);
  unsubscribe();
});

it("says that such a chat could not be read when that fails too, instead of loading without end", async () => {
  const store = await import("./agentEvents");
  mocks.listSessions.mockResolvedValue(mocks.sessions);
  const unsubscribe = store.subscribeTabLog("s1", "t1", () => {});
  let finish!: (page: EventsTailPage) => void;
  mocks.loadEventsTail
    .mockImplementationOnce(() => new Promise<EventsTailPage>((resolve) => { finish = resolve; }))
    .mockRejectedValueOnce(new Error("runtime is away"));
  const first = store.loadTab("s1", "t1");
  await store.reconcileAgentEvents();
  finish({ events: [], hasMoreOlder: false, oldestSeq: null });
  await first;
  expect(store.getTabLog("s1", "t1")).toMatchObject({ loaded: true, loadError: "runtime is away" });
  unsubscribe();
});

it("reads once more when the runtime is attached again while the history is being read", async () => {
  const store = await import("./agentEvents");
  mocks.listSessions.mockResolvedValue(mocks.sessions);
  const unsubscribe = store.subscribeTabLog("s1", "t1", () => {});
  mocks.loadEventsTail.mockResolvedValueOnce({ events: [msg(1, "before")], hasMoreOlder: false, oldestSeq: 1 });
  await store.loadTab("s1", "t1");
  let finish!: (page: EventsTailPage) => void;
  mocks.loadEventsTail
    .mockImplementationOnce(() => new Promise<EventsTailPage>((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce({ events: [msg(1, "before"), msg(2, "missed")], hasMoreOlder: false, oldestSeq: 1 });
  const resume = store.reconcileAgentEvents();
  await vi.waitFor(() => expect(mocks.loadEventsTail).toHaveBeenCalledTimes(2));
  const attached = store.reconcileAgentEvents({ runtimeRestarted: true });
  finish({ events: [msg(1, "before")], hasMoreOlder: false, oldestSeq: 1 });
  await Promise.all([resume, attached]);
  expect(store.getTabLog("s1", "t1").events.map((e) => e.seq)).toEqual([1, 2]);
  unsubscribe();
});

it("keeps the word that a chat waits to be saved out of the chat itself", async () => {
  const store = await import("./agentEvents");
  mocks.loadEventsTail.mockResolvedValueOnce({ events: [msg(1, "hello")], hasMoreOlder: false, oldestSeq: 1 });
  await store.loadTab("s1", "t1");
  const before = store.getTabLog("s1", "t1");
  const word: AgentEvent = { ...msg(2, ""), payload: { type: "delta", delta: "unsaved", waiting: true, full: true, cut: false } };
  store.applyEvent(word);
  store.holdPieces("s1", "t1");
  store.holdPiece(word);
  store.showLiveText("s1", "t1", { seq: 2, blocks: [] });
  const after = store.getTabLog("s1", "t1");
  expect(after).toMatchObject({ events: before.events, stream: [] });
  expect(after.lastProgressSeq, "and is no sign of work").toBe(before.lastProgressSeq);
  store.applyEvent({ ...word, payload: { type: "delta", delta: "unsaved", waiting: false, full: false, cut: false } });
});
