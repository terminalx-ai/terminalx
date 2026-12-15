import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}));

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
});
