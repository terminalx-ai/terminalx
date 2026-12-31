import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  workspaceConnection: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    workspaceConnection: mocks.workspaceConnection,
  };
});

import {
  SWARM_BOARD_EVENT,
  addSwarmWorker,
  applySwarmBoardEvent,
  createSwarm,
  getSwarmSnapshot,
  killSwarmWorker,
  listSwarms,
  postSwarmMessage,
  readSwarmBoard,
  subscribeSwarmBoardEvents,
  switchSwarmWorkerModel,
  updateSwarmMemberState,
  updateSwarmPlan,
  useLiveSwarmBoard,
  type SwarmBoardEvent,
  type SwarmMember,
  type SwarmSnapshot,
} from "@/lib/swarmClient";

function makeSnapshot(overrides: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
  return {
    swarmId: "swarm-abc",
    title: "Live Swarm Test",
    goal: "Ship live board",
    rootDir: "/repo",
    lastReadSeq: 0,
    createdAt: "2026-12-04T05:00:00Z",
    updatedAt: "2026-12-04T05:00:00Z",
    workers: [
      {
        id: "m-coord",
        name: "coordinator",
        role: "Swarm Coordinator",
        model: "claude-opus-4-6",
        state: "waiting",
        ownedSlice: "Ship live board",
        workspaceMode: "inherit",
        machineTarget: { kind: "local", hostId: "local" },
        lastPostSeq: 0,
      },
    ],
    threads: [
      {
        id: "goal",
        title: "Live Swarm Test",
        goal: "Ship live board",
        status: "active",
        createdAt: "2026-12-04T05:00:00Z",
      },
    ],
    tasks: [],
    messages: [],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.listen.mockReset();
  mocks.workspaceConnection.mockReset();
});

describe("swarmClient IPC wrappers", () => {
  it("invokes all 9 swarm Tauri commands with camelCase payloads", async () => {
    mocks.invoke.mockResolvedValue(makeSnapshot());
    await createSwarm({ title: "Phase 3", goal: "Build board", rootDir: "/repo" });
    expect(mocks.invoke).toHaveBeenLastCalledWith("swarm_create", {
      title: "Phase 3",
      goal: "Build board",
      rootDir: "/repo",
    });

    mocks.invoke.mockResolvedValue([]);
    await listSwarms();
    expect(mocks.invoke).toHaveBeenLastCalledWith("swarm_list");

    mocks.invoke.mockResolvedValue(makeSnapshot());
    await getSwarmSnapshot("swarm-abc");
    expect(mocks.invoke).toHaveBeenLastCalledWith("swarm_get_snapshot", {
      swarmId: "swarm-abc",
    });

    mocks.invoke.mockResolvedValue({ name: "backend" });
    await addSwarmWorker({
      swarmId: "swarm-abc",
      name: "backend",
      role: "Rust",
      model: "claude-sonnet-4-6",
      workspaceMode: "share",
      brief: "Build swarm_board.rs",
      machineTarget: { kind: "ssh", hostId: "build-1" },
    });
    expect(mocks.invoke).toHaveBeenLastCalledWith("swarm_add_worker", {
      swarmId: "swarm-abc",
      name: "backend",
      role: "Rust",
      model: "claude-sonnet-4-6",
      workspaceMode: "share",
      brief: "Build swarm_board.rs",
      machineTarget: { kind: "ssh", hostId: "build-1" },
      ownedSlice: null,
      threadId: null,
    });

    await addSwarmWorker({ swarmId: "swarm-abc", name: "backend", brief: "Build it", machineTarget: { kind: "machine", hostId: "m-1" }, project: "p-2" });
    expect(mocks.invoke).toHaveBeenLastCalledWith("swarm_add_worker", expect.objectContaining({ project: "p-2" }));

    mocks.invoke.mockResolvedValue({ seq: 1 });
    await postSwarmMessage({
      swarmId: "swarm-abc",
      author: "coordinator",
      text: "@backend go",
      threadId: "goal",
      replyToSeq: 1,
      tags: ["brief"],
    });
    expect(mocks.invoke).toHaveBeenLastCalledWith("swarm_post_message", {
      swarmId: "swarm-abc",
      author: "coordinator",
      text: "@backend go",
      threadId: "goal",
      replyToSeq: 1,
      tags: ["brief"],
    });

    mocks.invoke.mockResolvedValue([]);
    await readSwarmBoard("swarm-abc", { since: 2, limit: 10 });
    expect(mocks.invoke).toHaveBeenLastCalledWith("swarm_read_board", {
      swarmId: "swarm-abc",
      since: 2,
      limit: 10,
      seqs: null,
    });

    mocks.invoke.mockResolvedValue({});
    await updateSwarmPlan({
      swarmId: "swarm-abc",
      goal: "Updated goal",
      tasks: [{ id: "t1", title: "Task 1", status: "done", dependsOn: [] }],
    });
    expect(mocks.invoke).toHaveBeenLastCalledWith("swarm_update_plan", {
      swarmId: "swarm-abc",
      goal: "Updated goal",
      tasks: [{ id: "t1", title: "Task 1", status: "done", dependsOn: [] }],
      threads: null,
    });

    mocks.invoke.mockResolvedValue({ name: "backend", state: "waiting" });
    await updateSwarmMemberState("swarm-abc", "backend", "waiting");
    expect(mocks.invoke).toHaveBeenLastCalledWith("swarm_update_member_state", {
      swarmId: "swarm-abc",
      name: "backend",
      state: "waiting",
    });

    mocks.invoke.mockResolvedValue({ name: "backend", state: "killed" });
    await killSwarmWorker("swarm-abc", "backend");
    expect(mocks.invoke).toHaveBeenLastCalledWith("swarm_kill_worker", {
      swarmId: "swarm-abc",
      name: "backend",
    });

    mocks.invoke.mockResolvedValue({ name: "backend", agent: "codex", model: "gpt-5.4", effort: "high" });
    await switchSwarmWorkerModel("swarm-abc", "backend", "gpt-5.4", {
      agent: "codex",
      effort: "high",
    });
    expect(mocks.invoke).toHaveBeenLastCalledWith("swarm_switch_model", {
      swarmId: "swarm-abc",
      name: "backend",
      model: "gpt-5.4",
      agent: "codex",
      effort: "high",
    });
  });

  it("subscribes to swarm_board_event and forwards payloads", async () => {
    const stop = vi.fn();
    let captured: ((e: { payload: SwarmBoardEvent }) => void) | null = null;
    mocks.listen.mockImplementation(async (name, handler) => {
      expect(name).toBe(SWARM_BOARD_EVENT);
      captured = handler;
      return stop;
    });

    const received: SwarmBoardEvent[] = [];
    const unsub = await subscribeSwarmBoardEvents((ev) => received.push(ev));

    captured!({
      payload: {
        kind: "memberKilled",
        swarmId: "swarm-abc",
        name: "worker-1",
      },
    });

    expect(received).toEqual([
      { kind: "memberKilled", swarmId: "swarm-abc", name: "worker-1" },
    ]);
    unsub();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("applySwarmBoardEvent", () => {
  it("applies memberAdded, messagePosted (deduplicated), state changes, kill, and plan updates", () => {
    let state = makeSnapshot();

    // Events for another swarm are ignored.
    const unrelated = applySwarmBoardEvent(state, {
      kind: "memberKilled",
      swarmId: "swarm-other",
      name: "coordinator",
    });
    expect(unrelated).toBe(state);

    const worker: SwarmMember = {
      id: "m-1",
      name: "p3-backend",
      role: "Backend",
      model: "claude-sonnet-4-6",
      state: "working",
      ownedSlice: "Swarm runtime",
      workspaceMode: "share",
      machineTarget: { kind: "cloud-vm", hostId: "vm-1" },
      lastPostSeq: 0,
    };

    state = applySwarmBoardEvent(state, {
      kind: "memberAdded",
      swarmId: "swarm-abc",
      member: worker,
    });
    expect(state.workers.map((w) => w.name)).toEqual(["coordinator", "p3-backend"]);

    const msgEvent: SwarmBoardEvent = {
      kind: "messagePosted",
      swarmId: "swarm-abc",
      message: {
        seq: 1,
        sender: "p3-backend",
        text: "@coordinator [done] Ready.",
        createdAt: "2026-12-04T05:10:00Z",
        mentions: ["coordinator"],
        isDone: true,
      },
    };
    state = applySwarmBoardEvent(state, msgEvent);
    // Re-applying the same seq is idempotent (no duplicates).
    state = applySwarmBoardEvent(state, msgEvent);
    expect(state.messages).toHaveLength(1);
    expect(state.workers.find((w) => w.name === "p3-backend")?.lastPostSeq).toBe(1);

    state = applySwarmBoardEvent(state, {
      kind: "memberStateChanged",
      swarmId: "swarm-abc",
      name: "p3-backend",
      state: "waiting",
    });
    expect(state.workers.find((w) => w.name === "p3-backend")?.state).toBe("waiting");

    state = applySwarmBoardEvent(state, {
      kind: "memberKilled",
      swarmId: "swarm-abc",
      name: "p3-backend",
    });
    expect(state.workers.find((w) => w.name === "p3-backend")?.state).toBe("killed");

    state = applySwarmBoardEvent(state, {
      kind: "planUpdated",
      swarmId: "swarm-abc",
      goal: "Shipped",
      tasks: [{ id: "t-1", title: "Done", status: "done", dependsOn: [] }],
      threads: state.threads,
    });
    expect(state.goal).toBe("Shipped");
    expect(state.tasks).toHaveLength(1);
  });
});

describe("useLiveSwarmBoard startup sync", () => {
  it("subscribes before snapshot fetch and replays events that arrive while loading", async () => {
    let listener: ((event: { payload: SwarmBoardEvent }) => void) | null = null;
    const unlisten = vi.fn();
    mocks.listen.mockImplementation(async (_channel: string, cb: (event: { payload: SwarmBoardEvent }) => void) => {
      listener = cb;
      return unlisten;
    });

    let resolveSnapshot!: (snap: SwarmSnapshot) => void;
    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "swarm_get_snapshot") {
        return new Promise<SwarmSnapshot>((resolve) => {
          resolveSnapshot = resolve;
        });
      }
      return Promise.resolve(null);
    });

    const { result, unmount } = renderHook(() => useLiveSwarmBoard("swarm-abc"));

    await waitFor(() => expect(listener).not.toBeNull());
    expect(mocks.listen).toHaveBeenCalledWith(SWARM_BOARD_EVENT, expect.any(Function));

    // Emit a live message event while the initial snapshot RPC is still in flight.
    act(() => {
      listener?.({
        payload: {
          kind: "messagePosted",
          swarmId: "swarm-abc",
          message: {
            seq: 1,
            sender: "worker-1",
            text: "@coordinator [done] First slice ready.",
            createdAt: "2026-12-04T05:10:00Z",
            mentions: ["coordinator"],
            isDone: true,
          },
        },
      });
    });

    // Now resolve the initial snapshot (which predated seq 1).
    await act(async () => {
      resolveSnapshot(makeSnapshot({ messages: [] }));
    });

    await waitFor(() => expect(result.current.snapshot?.messages).toHaveLength(1));
    expect(result.current.snapshot?.messages[0]?.seq).toBe(1);

    unmount();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("reads a long board newest first, and the older pieces when they are asked for", async () => {
    mocks.listen.mockResolvedValue(() => {});
    const message = (seq: number) => ({ seq, sender: "worker-1", text: `note ${seq}`, createdAt: "2026-12-04T05:10:00Z", mentions: [], isDone: false });
    const pieces: Record<string, SwarmSnapshot> = {
      newest: makeSnapshot({ messages: [message(5), message(6)], earlierMessages: 4 }),
      5: makeSnapshot({ messages: [message(3), message(4)], earlierMessages: 2 }),
      // An older runtime does not know the question and sends all it has.
      3: makeSnapshot({ messages: [1, 2, 3, 4, 5, 6].map(message) }),
    };
    let fails = true;
    mocks.invoke.mockImplementation(async (cmd: string, args?: { before?: number }) => {
      if (cmd !== "swarm_get_snapshot") return null;
      if (args?.before === 5 && fails) throw new Error("The device does not answer.");
      return pieces[args?.before ?? "newest"];
    });
    const { result, unmount } = renderHook(() => useLiveSwarmBoard("swarm-abc"));
    const seqs = () => result.current.snapshot?.messages.map((m) => m.seq);
    await waitFor(() => expect(seqs()).toEqual([5, 6]));

    act(() => result.current.loadEarlier());
    await waitFor(() => expect(result.current.earlierError).toBe("The device does not answer."));
    expect(seqs()).toEqual([5, 6]);

    fails = false;
    act(() => { result.current.loadEarlier(); result.current.loadEarlier(); });
    await waitFor(() => expect(seqs()).toEqual([3, 4, 5, 6]));
    expect(result.current.earlierError).toBeNull();
    act(() => result.current.loadEarlier());
    await waitFor(() => expect(seqs()).toEqual([1, 2, 3, 4, 5, 6]));
    expect(result.current.snapshot?.earlierMessages).toBe(0);

    const asked = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "swarm_get_snapshot").length;
    const before = asked();
    act(() => result.current.loadEarlier());
    expect(asked(), "there is nothing older").toBe(before);
    unmount();
  });
});

describe("another team on the same page", () => {
  it("reads its earlier messages while those of the team before are still on their way, and shows no message of that one", async () => {
    mocks.listen.mockResolvedValue(() => {});
    const message = (seq: number, sender: string) => ({ seq, sender, text: `note ${seq}`, createdAt: "2026-12-04T05:10:00Z", mentions: [], isDone: false });
    let answerFirst: (page: SwarmSnapshot) => void = () => {};
    mocks.invoke.mockImplementation(async (cmd: string, args?: { swarmId?: string; before?: number }) => {
      if (cmd !== "swarm_get_snapshot") return null;
      const { swarmId = "", before } = args ?? {};
      if (before === undefined) return makeSnapshot({ swarmId, messages: [message(5, swarmId)], earlierMessages: 1 });
      if (swarmId === "swarm-one") return new Promise<SwarmSnapshot>((resolve) => { answerFirst = resolve; });
      return makeSnapshot({ swarmId, messages: [message(4, swarmId)] });
    });
    const { result, rerender, unmount } = renderHook(({ id }) => useLiveSwarmBoard(id), { initialProps: { id: "swarm-one" } });
    const senders = () => result.current.snapshot?.messages.map((m) => `${m.seq} ${m.sender}`);
    await waitFor(() => expect(senders()).toEqual(["5 swarm-one"]));
    act(() => result.current.loadEarlier());
    await waitFor(() => expect(result.current.loadingEarlier).toBe(true));

    rerender({ id: "swarm-two" });
    await waitFor(() => expect(senders()).toEqual(["5 swarm-two"]));
    expect(result.current.loadingEarlier).toBe(false);
    act(() => result.current.loadEarlier());
    await waitFor(() => expect(senders()).toEqual(["4 swarm-two", "5 swarm-two"]));
    await act(async () => { answerFirst(makeSnapshot({ swarmId: "swarm-one", messages: [message(4, "swarm-one")] })); });
    expect(senders()).toEqual(["4 swarm-two", "5 swarm-two"]);
    unmount();
  });
});

describe("swarmClient remote swarm/1 RPC routing", () => {
  function makeFakeRemoteClient(capabilities: string[] = ["swarm/1"]) {
    const eventListeners = new Set<(notification: { swarmId?: string; scopeKey?: string; seq?: number; event: unknown }) => void>();
    const client = {
      hasCapability: vi.fn((cap: string) => capabilities.includes(cap)),
      listSwarms: vi.fn(async () => []),
      getSwarmSnapshot: vi.fn(async () => makeSnapshot()),
      createSwarm: vi.fn(async () => makeSnapshot()),
      postSwarmMessage: vi.fn(async () => ({
        seq: 5,
        sender: "coordinator",
        text: "@worker go",
        mentions: ["worker"],
        tags: [],
        timestamp: "2026-12-04T06:00:00Z",
      })),
      addSwarmWorker: vi.fn(async () => ({
        id: "m-remote",
        name: "remote-worker",
        role: "Worker",
        model: "claude-sonnet-4-6",
        state: "working",
        ownedSlice: "API",
        workspaceMode: "share",
        machineTarget: { kind: "cloud-vm", hostId: "ws-1" },
        lastPostSeq: 0,
      })),
      killSwarmWorker: vi.fn(async () => ({
        id: "m-remote",
        name: "remote-worker",
        role: "Worker",
        model: "claude-sonnet-4-6",
        state: "killed",
        ownedSlice: "API",
        workspaceMode: "share",
        machineTarget: { kind: "cloud-vm", hostId: "ws-1" },
        lastPostSeq: 0,
      })),
      onSwarmEvent: vi.fn((listener: (n: { swarmId?: string; scopeKey?: string; seq?: number; event: unknown }) => void) => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      }),
      emitSwarmEvent: (notification: { swarmId?: string; scopeKey?: string; seq?: number; event: unknown }) => {
        for (const l of eventListeners) l(notification);
      },
    };
    return client;
  }

  it("routes createSwarm, listSwarms, getSwarmSnapshot, postSwarmMessage, addSwarmWorker, and killSwarmWorker via remote WorkspaceRpcClient", async () => {
    const remoteClient = makeFakeRemoteClient(["swarm/1"]);
    const target = { kind: "cloud" as const, organizationId: "org-1", workspaceId: "ws-1" };
    mocks.workspaceConnection.mockResolvedValue({ target, client: remoteClient });

    await createSwarm({ title: "Remote", goal: "Sync board", sessionId: "sess-r1" }, target);
    expect(remoteClient.createSwarm).toHaveBeenCalledWith({
      title: "Remote",
      goal: "Sync board",
      sessionId: "sess-r1",
    });

    await listSwarms({ sessionId: "sess-r1" }, target);
    expect(remoteClient.listSwarms).toHaveBeenCalledWith({ sessionId: "sess-r1" });

    await getSwarmSnapshot("swarm-abc", { client: remoteClient as unknown as import("@terminalx/portable/workspace").WorkspaceRpcClient });
    expect(remoteClient.getSwarmSnapshot).toHaveBeenCalledWith("swarm-abc", {});

    const posted = await postSwarmMessage(
      { swarmId: "swarm-abc", author: "coordinator", text: "@worker go", tags: ["brief"] },
      remoteClient as unknown as import("@terminalx/portable/workspace").WorkspaceRpcClient,
    );
    expect(remoteClient.postSwarmMessage).toHaveBeenCalledWith({
      swarmId: "swarm-abc",
      author: "coordinator",
      text: "@worker go",
      tags: ["brief"],
    });
    expect(posted.createdAt).toBe("2026-12-04T06:00:00Z");

    await addSwarmWorker(
      { swarmId: "swarm-abc", name: "remote-worker", brief: "Do API", workspaceMode: "share", project: "p-2" },
      remoteClient as unknown as import("@terminalx/portable/workspace").WorkspaceRpcClient,
    );
    expect(remoteClient.addSwarmWorker).toHaveBeenCalledWith({
      swarmId: "swarm-abc",
      name: "remote-worker",
      brief: "Do API",
      workspaceMode: "share",
      project: "p-2",
    });

    await killSwarmWorker("swarm-abc", "remote-worker", target);
    expect(remoteClient.killSwarmWorker).toHaveBeenCalledWith("swarm-abc", "remote-worker");

    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("streams live swarm.event updates in useLiveSwarmBoard and ignores stickyUpdated board events", async () => {
    const remoteClient = makeFakeRemoteClient(["swarm/1"]);
    const target = { kind: "machine" as const, machineId: "m-1", projectId: "p-1" };
    mocks.workspaceConnection.mockResolvedValue({ target, client: remoteClient });

    const { result, unmount } = renderHook(() =>
      useLiveSwarmBoard("swarm-abc", "coordinator", {
        target,
        client: remoteClient as unknown as import("@terminalx/portable/workspace").WorkspaceRpcClient,
      }),
    );

    await waitFor(() => expect(result.current.snapshot?.swarmId).toBe("swarm-abc"));
    expect(mocks.listen).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();

    act(() => {
      remoteClient.emitSwarmEvent({
        scopeKey: "sess-1",
        seq: 1,
        event: { kind: "stickyUpdated", scopeKey: "sess-1", config: { enabled: true } },
      });
      remoteClient.emitSwarmEvent({
        swarmId: "swarm-abc",
        seq: 2,
        event: {
          kind: "messagePosted",
          swarmId: "swarm-abc",
          message: {
            seq: 9,
            sender: "remote-worker",
            text: "@coordinator [done] Remote pass.",
            mentions: ["coordinator"],
            tags: ["done"],
            timestamp: "2026-12-04T06:12:00Z",
          },
        },
      });
    });

    await waitFor(() => expect(result.current.snapshot?.messages).toHaveLength(1));
    expect(result.current.snapshot?.messages[0]?.createdAt).toBe("2026-12-04T06:12:00Z");

    unmount();
  });

  it("falls back to Tauri invoke for local target and rejects remote clients missing swarm/1", async () => {
    mocks.invoke.mockResolvedValue([]);
    await listSwarms(undefined, { kind: "local" });
    expect(mocks.invoke).toHaveBeenCalledWith("swarm_list");

    const legacyClient = makeFakeRemoteClient(["session/2"]);
    await expect(
      createSwarm(
        { title: "Blocked", goal: "No cap" },
        legacyClient as unknown as import("@terminalx/portable/workspace").WorkspaceRpcClient,
      ),
    ).rejects.toThrow(/swarm\/1/i);
  });

  it("preserves prior loaded snapshot on transient refresh failure and clears error on retry", async () => {
    let failRefresh = false;
    mocks.listen.mockResolvedValue(() => {});
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "swarm_get_snapshot") {
        if (failRefresh) throw new Error("Temporary RPC timeout");
        return makeSnapshot({ title: "Stable Board" });
      }
      return null;
    });

    const { result, unmount } = renderHook(() => useLiveSwarmBoard("swarm-abc", "coordinator"));
    await waitFor(() => expect(result.current.snapshot?.title).toBe("Stable Board"));
    expect(result.current.error).toBeNull();

    failRefresh = true;
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.error).toContain("Temporary RPC timeout");
    expect(result.current.snapshot?.title).toBe("Stable Board");

    failRefresh = false;
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.error).toBeNull();
    expect(result.current.snapshot?.title).toBe("Stable Board");

    unmount();
  });
});
