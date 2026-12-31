import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, Payload } from "@/types/events";
import type { EventsTailPage } from "@/lib/api";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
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
  refreshWorkspaces: vi.fn(),
}));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/appResume", () => ({ onAppResume: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    mocks.handlers.set(name, handler);
    return () => {};
  }),
}));

function makeEvent(
  seq: number,
  payload: Payload = { type: "assistant_text", text: `msg-${seq}` },
  overrides: Partial<AgentEvent> = {},
): AgentEvent {
  return {
    id: `ev-${seq}`,
    sessionId: "s1",
    tabId: "t1",
    harness: "claude",
    seq,
    ts: "2026-12-25T00:00:00Z",
    payload,
    ...overrides,
  };
}

function isTransient(ev: AgentEvent): boolean {
  return ev.payload.type === "usage_update"
    || ev.payload.type === "model_request_started"
    || (ev.payload.type === "context_compaction_lifecycle" && !ev.payload.persisted);
}

/** Reference implementation of the canonical slow-path merge for equivalence checks. */
function canonicalMerge(existing: AgentEvent[], incoming: AgentEvent[]): AgentEvent[] {
  const committed = incoming.filter((ev) => ev.payload.type !== "delta");
  const byId = new Map(existing.map((ev) => [ev.id, ev]));
  for (const ev of committed) byId.set(ev.id, ev);
  const savedSeqs = new Set([...byId.values()].filter((ev) => !isTransient(ev)).map((ev) => ev.seq));
  return [...byId.values()]
    .filter((ev) => !(isTransient(ev) && savedSeqs.has(ev.seq)))
    .sort((a, b) => a.seq - b.seq);
}

beforeEach(() => {
  vi.resetModules();
  mocks.handlers.clear();
  mocks.loadEvents.mockReset();
  mocks.loadEventsTail.mockReset();
  mocks.listSessions.mockReset();
  mocks.patchTab.mockReset();
  mocks.sessions = [{ id: "s1", tabs: [{ id: "t1" }] }];
});

describe("mergeTabEvents fastPrepend and slow-path equivalence", () => {
  it("prepends monotonic backward pages identically to the canonical slow path", async () => {
    const store = await import("./agentEvents");
    const page3 = [makeEvent(7), makeEvent(8), makeEvent(9)];
    const page2 = [makeEvent(4), makeEvent(5), makeEvent(6)];
    const page1 = [makeEvent(1), makeEvent(2), makeEvent(3)];

    let expected: AgentEvent[] = [];
    for (const page of [page3, page2, page1]) {
      store.mergeTabEvents("s1", "t1", page);
      expected = canonicalMerge(expected, page);
      expect(store.getTabLog("s1", "t1").events).toEqual(expected);
    }
    expect(store.getTabLog("s1", "t1").events.map((ev) => ev.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("falls back to canonical merge when a backward page overlaps existing events", async () => {
    const store = await import("./agentEvents");
    const tail = [makeEvent(4), makeEvent(5), makeEvent(6)];
    const overlapping = [
      makeEvent(2),
      makeEvent(3),
      makeEvent(4, { type: "assistant_text", text: "updated-4" }),
    ];

    store.mergeTabEvents("s1", "t1", tail);
    store.mergeTabEvents("s1", "t1", overlapping);

    expect(store.getTabLog("s1", "t1").events).toEqual(canonicalMerge(tail, overlapping));
    expect(store.getTabLog("s1", "t1").events.find((ev) => ev.seq === 4)?.payload).toEqual({
      type: "assistant_text",
      text: "updated-4",
    });
  });

  it("falls back to canonical merge when an incoming backward page has out-of-order sequences", async () => {
    const store = await import("./agentEvents");
    const tail = [makeEvent(10), makeEvent(11)];
    const outOfOrder = [makeEvent(5), makeEvent(3), makeEvent(4)];

    store.mergeTabEvents("s1", "t1", tail);
    store.mergeTabEvents("s1", "t1", outOfOrder);

    expect(store.getTabLog("s1", "t1").events).toEqual(canonicalMerge(tail, outOfOrder));
  });

  it("falls back to canonical merge when an incoming page has duplicate ids within itself or against existing events", async () => {
    const store = await import("./agentEvents");
    const tail = [makeEvent(10, { type: "assistant_text", text: "original-10" }, { id: "shared-id" }), makeEvent(11)];
    const withExistingDup = [
      makeEvent(2, { type: "assistant_text", text: "rewritten-earlier" }, { id: "shared-id" }),
      makeEvent(3),
    ];

    store.mergeTabEvents("s1", "t1", tail);
    store.mergeTabEvents("s1", "t1", withExistingDup);

    const afterFirst = canonicalMerge(tail, withExistingDup);
    expect(store.getTabLog("s1", "t1").events).toEqual(afterFirst);
    expect(store.getTabLog("s1", "t1").events.filter((ev) => ev.id === "shared-id")).toHaveLength(1);

    // Duplicate id within a single incoming backward page (even with strictly increasing seqs).
    const withInternalDup = [
      makeEvent(0, { type: "assistant_text", text: "first" }, { id: "dup-in-page" }),
      makeEvent(1, { type: "assistant_text", text: "winner" }, { id: "dup-in-page" }),
    ];
    store.mergeTabEvents("s1", "t1", withInternalDup);
    expect(store.getTabLog("s1", "t1").events).toEqual(canonicalMerge(afterFirst, withInternalDup));
  });

  it("falls back to canonical merge for transient events and preserves transient/saved seq precedence", async () => {
    const store = await import("./agentEvents");
    const existing = [
      makeEvent(5, { type: "usage_update", contextUsed: 100 } as Payload, { id: "u5" }),
      makeEvent(6),
    ];
    store.mergeTabEvents("s1", "t1", existing);

    // Incoming backward page contains a transient event at seq 2 (distinct) and saved events at 1, 3.
    const olderWithTransient = [
      makeEvent(1),
      makeEvent(2, { type: "model_request_started" } as Payload, { id: "m2" }),
      makeEvent(3),
    ];
    store.mergeTabEvents("s1", "t1", olderWithTransient);
    let expected = canonicalMerge(existing, olderWithTransient);
    expect(store.getTabLog("s1", "t1").events).toEqual(expected);

    // A saved event reusing transient seq 5 replaces the transient indicator.
    const savedAt5 = [makeEvent(5, { type: "assistant_text", text: "persisted-5" }, { id: "s5" })];
    store.mergeTabEvents("s1", "t1", savedAt5);
    expected = canonicalMerge(expected, savedAt5);
    expect(store.getTabLog("s1", "t1").events).toEqual(expected);
    expect(store.getTabLog("s1", "t1").events.find((ev) => ev.id === "u5")).toBeUndefined();
  });

  it("re-sorts via canonical merge when in-place usage_update coalescing moved a seq out of order", async () => {
    const store = await import("./agentEvents");
    // Apply usage_update at seq 2, then assistant_text at seq 3, then another usage_update at seq 5
    // which coalesces into index 0 with seq 5 (so events[0].seq === 5 > events[1].seq === 3).
    store.applyEvent(makeEvent(2, { type: "usage_update", contextUsed: 10 } as Payload, { id: "u2" }));
    store.applyEvent(makeEvent(3, { type: "assistant_text", text: "mid" }, { id: "a3" }));
    store.applyEvent(makeEvent(5, { type: "usage_update", contextUsed: 20 } as Payload, { id: "u5" }));

    const beforeMerge = [...store.getTabLog("s1", "t1").events];
    const incoming = [makeEvent(4, { type: "assistant_text", text: "seq-4" }, { id: "a4" })];
    store.mergeTabEvents("s1", "t1", incoming);

    expect(store.getTabLog("s1", "t1").events).toEqual(canonicalMerge(beforeMerge, incoming));
    expect(store.getTabLog("s1", "t1").events.map((ev) => ev.seq)).toEqual([3, 4, 5]);
  });

  it("strips delta events and clears optimistic firstMessage previews identically on fastPrepend", async () => {
    const store = await import("./agentEvents");
    store.showFirstMessage("s1", "t1", {
      requestId: "req-1",
      text: "Hello",
      images: [],
      files: [],
      startedAt: 1234,
      error: null,
    });
    store.mergeTabEvents("s1", "t1", [makeEvent(5)]);
    const delta: AgentEvent = {
      ...makeEvent(2),
      id: "d2",
      payload: { type: "delta", delta: "text_delta", block: { messageId: "m1", index: 0 }, text: "hi" },
    };
    const recordedPrompt = makeEvent(
      1,
      { type: "user_message", text: "Hello", queued: false },
      { id: "prompt-1", promptRequestId: "req-1" },
    );
    store.mergeTabEvents("s1", "t1", [recordedPrompt, delta, makeEvent(3)]);

    const log = store.getTabLog("s1", "t1");
    expect(log.firstMessage).toBeUndefined();
    expect(log.firstTurnStartedAt).toBe(1234);
    expect(log.events.map((ev) => ev.seq)).toEqual([1, 3, 5]);
  });
});

describe("loadAllOlderTabEvents batching and edge cases", () => {
  it("accumulates multiple backward pages and commits them in a single merge and notification", async () => {
    const store = await import("./agentEvents");
    const pageCount = 10;
    const pageSize = 5;
    const pages: AgentEvent[][] = [];
    for (let p = 0; p < pageCount; p++) {
      const start = p * pageSize + 1;
      pages.push(Array.from({ length: pageSize }, (_, i) => makeEvent(start + i)));
    }
    const pageByBefore = new Map<number, EventsTailPage>();
    for (let p = 0; p < pageCount - 1; p++) {
      pageByBefore.set(pages[p + 1][0].seq, {
        events: pages[p],
        hasMoreOlder: p > 0,
        oldestSeq: pages[p][0].seq,
        leadingConversation: p > 0 ? "conv-1" : null,
      });
    }
    mocks.loadEventsTail.mockImplementation(async (_s: string, _t: string, opts?: { before?: number }) => {
      if (opts?.before === undefined) {
        const last = pages[pageCount - 1];
        return { events: last, hasMoreOlder: true, oldestSeq: last[0].seq, leadingConversation: "conv-1" };
      }
      return pageByBefore.get(opts.before) ?? { events: [], hasMoreOlder: false, oldestSeq: null };
    });

    let notifications = 0;
    const unsub = store.subscribeTabLog("s1", "t1", () => { notifications++; });
    await store.loadTab("s1", "t1");
    notifications = 0;

    await store.loadAllOlderTabEvents("s1", "t1");

    const log = store.getTabLog("s1", "t1");
    expect(log.events.map((ev) => ev.seq)).toEqual(
      Array.from({ length: pageCount * pageSize }, (_, i) => i + 1),
    );
    expect(log.hasMoreOlder).toBe(false);
    expect(log.loadingOlder).toBe(false);
    expect(log.oldestLoadedSeq).toBe(1);
    expect(log.leadingConversation).toBeNull();
    // Exactly two notifications: loadingOlder=true at start and one batched commit at finish.
    expect(notifications).toBe(2);
    unsub();
  });

  it("commits pages fetched before an I/O failure, records olderLoadError, and recovers on retry", async () => {
    const store = await import("./agentEvents");
    mocks.loadEventsTail
      .mockResolvedValueOnce({ events: [makeEvent(7), makeEvent(8)], hasMoreOlder: true, oldestSeq: 7 })
      .mockResolvedValueOnce({ events: [makeEvent(5), makeEvent(6)], hasMoreOlder: true, oldestSeq: 5 })
      .mockRejectedValueOnce(new Error("storage unavailable"));

    await store.loadTab("s1", "t1");
    await store.loadAllOlderTabEvents("s1", "t1");

    expect(store.getTabLog("s1", "t1")).toMatchObject({
      hasMoreOlder: true,
      loadingOlder: false,
      olderLoadError: "storage unavailable",
      oldestLoadedSeq: 5,
    });
    expect(store.getTabLog("s1", "t1").events.map((ev) => ev.seq)).toEqual([5, 6, 7, 8]);

    // Retrying clears the error and fetches the remaining pages.
    mocks.loadEventsTail
      .mockResolvedValueOnce({ events: [makeEvent(3), makeEvent(4)], hasMoreOlder: true, oldestSeq: 3 })
      .mockResolvedValueOnce({ events: [makeEvent(1), makeEvent(2)], hasMoreOlder: false, oldestSeq: 1 });

    await store.loadAllOlderTabEvents("s1", "t1");
    expect(store.getTabLog("s1", "t1")).toMatchObject({
      hasMoreOlder: false,
      loadingOlder: false,
      olderLoadError: undefined,
      oldestLoadedSeq: 1,
    });
    expect(store.getTabLog("s1", "t1").events.map((ev) => ev.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("deduplicates concurrent loadAllOlderTabEvents and loadOlderTabEvents calls", async () => {
    const store = await import("./agentEvents");
    let resolvePage2!: (page: EventsTailPage) => void;
    mocks.loadEventsTail
      .mockResolvedValueOnce({ events: [makeEvent(5), makeEvent(6)], hasMoreOlder: true, oldestSeq: 5 })
      .mockImplementationOnce(() => new Promise<EventsTailPage>((resolve) => { resolvePage2 = resolve; }))
      .mockResolvedValueOnce({ events: [makeEvent(1), makeEvent(2)], hasMoreOlder: false, oldestSeq: 1 });

    await store.loadTab("s1", "t1");

    const loadAllA = store.loadAllOlderTabEvents("s1", "t1");
    const loadAllB = store.loadAllOlderTabEvents("s1", "t1");
    const singleOlder = store.loadOlderTabEvents("s1", "t1");

    resolvePage2({ events: [makeEvent(3), makeEvent(4)], hasMoreOlder: true, oldestSeq: 3 });
    const [, , added] = await Promise.all([loadAllA, loadAllB, singleOlder]);

    expect(added).toBe(4);
    expect(mocks.loadEventsTail).toHaveBeenCalledTimes(3);
    expect(store.getTabLog("s1", "t1").events.map((ev) => ev.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("discards buffered older pages if reconcileAgentEvents invalidates the tab mid-load", async () => {
    const store = await import("./agentEvents");
    mocks.listSessions.mockResolvedValue(mocks.sessions);
    const unsub = store.subscribeTabLog("s1", "t1", () => {});

    let resolveOlder!: (page: EventsTailPage) => void;
    mocks.loadEventsTail
      .mockResolvedValueOnce({ events: [makeEvent(5)], hasMoreOlder: true, oldestSeq: 5 })
      .mockImplementationOnce(() => new Promise<EventsTailPage>((resolve) => { resolveOlder = resolve; }))
      .mockResolvedValueOnce({ events: [makeEvent(20), makeEvent(21)], hasMoreOlder: true, oldestSeq: 20 })
      // Whoever asked for all of the chat still gets it: it is read on from the newer tail.
      .mockResolvedValueOnce({ events: [makeEvent(10)], hasMoreOlder: false, oldestSeq: 10 });

    await store.loadTab("s1", "t1");
    const loadingAll = store.loadAllOlderTabEvents("s1", "t1");
    expect(store.getTabLog("s1", "t1").loadingOlder).toBe(true);

    // Reconcile brings a non-overlapping newer tail (gap page) and increments admission generation.
    await store.reconcileAgentEvents();
    expect(store.getTabLog("s1", "t1").events.map((ev) => ev.seq)).toEqual([20, 21]);
    expect(store.getTabLog("s1", "t1").loadingOlder).toBe(false);

    // Late resolution from the invalidated loadAllOlderTabEvents must be discarded.
    resolveOlder({ events: [makeEvent(1), makeEvent(2)], hasMoreOlder: false, oldestSeq: 1 });
    await loadingAll;
    expect(store.getTabLog("s1", "t1").events.map((ev) => ev.seq)).toEqual([10, 20, 21]);
    expect(store.getTabLog("s1", "t1").hasMoreOlder).toBe(false);
    unsub();
  });
});

describe("liveTab O(1) cache invalidation", () => {
  it("admits events for live tabs and invalidates when sessions or tabs are added or removed mid-stream", async () => {
    const store = await import("./agentEvents");
    mocks.sessions = [
      { id: "s1", tabs: [{ id: "t1" }] },
      { id: "s2", tabs: [{ id: "t2" }] },
    ];
    await store.subscribeAgentEvents();
    const onEvent = mocks.handlers.get("agent_event")!;

    // Initial live tab admits events; unknown tab is ignored.
    onEvent({ payload: makeEvent(1, { type: "assistant_text", text: "live-1" }, { sessionId: "s1", tabId: "t1" }) });
    onEvent({ payload: makeEvent(1, { type: "assistant_text", text: "ghost" }, { sessionId: "s3", tabId: "t3" }) });
    expect(store.getTabLog("s1", "t1").events).toHaveLength(1);
    expect(store.getTabLog("s3", "t3").events).toHaveLength(0);

    // Adding a new session/tab via immutable sessions array replacement invalidates the cache immediately.
    mocks.sessions = [
      ...mocks.sessions,
      { id: "s3", tabs: [{ id: "t3" }] },
    ];
    onEvent({ payload: makeEvent(2, { type: "assistant_text", text: "now-live" }, { sessionId: "s3", tabId: "t3" }) });
    expect(store.getTabLog("s3", "t3").events).toHaveLength(1);

    // Removing s1/t1 mid-stream stops admitting new events for s1/t1 while keeping s2/t2 and s3/t3 live.
    mocks.sessions = [
      { id: "s2", tabs: [{ id: "t2" }] },
      { id: "s3", tabs: [{ id: "t3" }] },
    ];
    onEvent({ payload: makeEvent(3, { type: "assistant_text", text: "after-delete" }, { sessionId: "s1", tabId: "t1" }) });
    onEvent({ payload: makeEvent(3, { type: "assistant_text", text: "still-live" }, { sessionId: "s2", tabId: "t2" }) });
    expect(store.getTabLog("s1", "t1").events).toHaveLength(1);
    expect(store.getTabLog("s2", "t2").events).toHaveLength(1);
  });

  it("invalidates liveTab cache on session_updated and session_deleted even if session tabs are mutated in place", async () => {
    const store = await import("./agentEvents");
    mocks.sessions = [{ id: "s1", tabs: [{ id: "t1" }, { id: "t2" }] }];
    await store.subscribeAgentEvents();
    const onEvent = mocks.handlers.get("agent_event")!;
    const onSessionUpdated = mocks.handlers.get("session_updated")!;
    const onSessionDeleted = mocks.handlers.get("session_deleted")!;

    // Populate the liveTab cache first.
    onEvent({ payload: makeEvent(1, { type: "assistant_text", text: "t1-ok" }, { sessionId: "s1", tabId: "t1" }) });
    expect(store.getTabLog("s1", "t1").events).toHaveLength(1);

    // Mutate tabs in place (same mocks.sessions array reference) and emit session_updated.
    mocks.sessions[0].tabs = [{ id: "t2" }];
    onSessionUpdated({ payload: mocks.sessions[0] });
    onEvent({ payload: makeEvent(2, { type: "assistant_text", text: "t1-late" }, { sessionId: "s1", tabId: "t1" }) });
    expect(store.getTabLog("s1", "t1").events).toHaveLength(0);

    // Mutate sessions array in place and emit session_deleted.
    mocks.sessions.length = 0;
    onSessionDeleted({ payload: "s1" });
    onEvent({ payload: makeEvent(3, { type: "assistant_text", text: "t2-late" }, { sessionId: "s1", tabId: "t2" }) });
    expect(store.getTabLog("s1", "t2").events).toHaveLength(0);
  });

  it("does not collide session and tab ids containing slashes", async () => {
    const store = await import("./agentEvents");
    mocks.sessions = [{ id: "a/b", tabs: [{ id: "c" }] }];
    await store.subscribeAgentEvents();
    const onEvent = mocks.handlers.get("agent_event")!;

    onEvent({ payload: makeEvent(1, { type: "assistant_text", text: "wrong" }, { sessionId: "a", tabId: "b/c" }) });
    expect(store.getTabLog("a", "b/c").events).toHaveLength(0);

    onEvent({ payload: makeEvent(1, { type: "assistant_text", text: "right" }, { sessionId: "a/b", tabId: "c" }) });
    expect(store.getTabLog("a/b", "c").events).toHaveLength(1);
    expect(store.getTabLog("a/b", "c").events[0].payload).toEqual({ type: "assistant_text", text: "right" });
  });

  it("gates tab_status and tab_history_reset using the same cached liveTab lookup", async () => {
    const store = await import("./agentEvents");
    mocks.sessions = [{ id: "s1", tabs: [{ id: "t1" }] }];
    mocks.loadEventsTail.mockResolvedValue({ events: [makeEvent(1)], hasMoreOlder: false, oldestSeq: 1 });
    await store.subscribeAgentEvents();
    const onStatus = mocks.handlers.get("tab_status")!;
    const onReset = mocks.handlers.get("tab_history_reset")!;

    onStatus({ payload: { sessionId: "s1", tabId: "missing", status: "in_progress" } });
    expect(store.getTabLog("s1", "missing").version).toBe(0);

    onStatus({ payload: { sessionId: "s1", tabId: "t1", status: "in_progress" } });
    expect(store.getTabLog("s1", "t1").status).toBe("in_progress");

    onReset({ payload: { sessionId: "s1", tabId: "missing", generation: "g2" } });
    expect(mocks.loadEventsTail).not.toHaveBeenCalled();

    onReset({ payload: { sessionId: "s1", tabId: "t1", generation: "g2" } });
    await vi.waitFor(() => expect(mocks.loadEventsTail).toHaveBeenCalledWith("s1", "t1", undefined));
  });
});
