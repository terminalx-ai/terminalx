import { beforeEach, describe, expect, it, vi } from "vitest";

// The window's half of a remote swarm worker: it creates the tab on the paired
// machine, follows its events, and tells the runtime when a turn there ends.
const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  connections: {} as Record<string, { client: unknown }>,
  machineListeners: new Set<() => void>(),
  swarms: [] as unknown[],
  listFails: 0,
  snapshot: null as unknown,
  vm: null as null | { client: unknown; state: "asleep" | "running"; connected: boolean; leases: number; asked: string[] },
  vms: [] as unknown[],
  cloudListeners: new Set<() => void>(),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@/lib/api", () => ({ invoke: mocks.invoke }));
// One cloud VM. As in the app, its connection is there only while somebody holds it, and `connect` wakes nothing.
vi.mock("@/lib/cloudConnections", () => ({
  connectedCloudClient: (key: string) => (key === "cloud:acme:ws-1" && mocks.vm?.connected ? mocks.vm.client : null),
  subscribeCloudConnections: (listener: () => void) => {
    mocks.cloudListeners.add(listener);
    return () => mocks.cloudListeners.delete(listener);
  },
  retainCloudConnection: async (_target: unknown, activation: string) => {
    const vm = mocks.vm!;
    vm.asked.push(activation);
    vm.leases += 1;
    if (vm.state === "running" && !vm.connected) {
      vm.connected = true;
      queueMicrotask(() => mocks.cloudListeners.forEach((listener) => listener()));
    }
    let released = false;
    return {
      ended: () => false,
      state: () => ({ state: vm.connected ? "connected" : "suspended" }),
      release: () => {
        if (released) return;
        released = true;
        vm.leases -= 1;
      },
    };
  },
  waitCloudConnected: async () => {
    if (!mocks.vm?.connected) throw new Error("cloud_workspace_stopped");
    return mocks.vm.client;
  },
}));
vi.mock("@/lib/cloudCatalog", () => ({
  getCloudCatalog: () => ({ orgs: { acme: { workspaces: mocks.vms } } }),
  findCloudWorkspace: (_catalog: unknown, _org: string, id: string) => (mocks.vms as { workspace: { id: string } }[]).find((item) => item.workspace.id === id) ?? null,
}));
vi.mock("@/lib/cloudLifecycle", () => ({ isArchived: (workspace: { state: string }) => workspace.state === "archived" }));
vi.mock("@/lib/fleetPlacement", () => ({ buildClientFallbackPreview: vi.fn() }));
vi.mock("@/lib/swarmClient", () => ({
  listSwarms: async () => {
    if (mocks.listFails-- > 0) throw new Error("the runtime is starting");
    return mocks.swarms;
  },
  getSwarmSnapshot: async () => mocks.snapshot,
}));
vi.mock("@/lib/machineConnections", () => ({
  getMachineConnections: () => ({ connections: mocks.connections, machines: [{ machineId: "m1", name: "dev-server" }] }),
  subscribeMachineConnections: (listener: () => void) => {
    mocks.machineListeners.add(listener);
    return () => mocks.machineListeners.delete(listener);
  },
}));

interface Options {
  onReplayed?(): void;
  onStatus?(change: { status: string }): void;
}
type Listener = (event: unknown) => void;
interface Event {
  seq: number;
  payload: Record<string, unknown>;
}

/** A connected machine with one tab, which replays its history to each new subscription as the runtime does. */
function machine(history: Event[] = []) {
  const listeners: { listener: Listener; options?: Options }[] = [];
  const client = {
    connection: { state: "connected" },
    hasCapability: () => true,
    machineProjects: vi.fn(async () => [{ projectId: "p1", name: "alpha", path: "/work/alpha" }]),
    createAgentTab: vi.fn(async (_input: Record<string, unknown>) => ({ sessionId: "s1", tabId: "t1", session: { cwd: "/work/alpha" } })),
    subscribeSession: vi.fn(async (_session: string, _tab: string, listener: Listener, options?: Options) => {
      const entry = { listener, options };
      for (const event of history) listener(event);
      options?.onReplayed?.();
      listeners.push(entry);
      return () => void listeners.splice(listeners.indexOf(entry), 1);
    }),
    mutate: vi.fn(async (_method: string, _params: Record<string, unknown>, _id?: string) => ({})),
    listAgentTabs: vi.fn(async (): Promise<{ sessionId: string; tabId: string; status: string }[]> => []),
    closeAgentTab: vi.fn(async () => ({})),
  };
  const send = (payload: Record<string, unknown>, more: Record<string, unknown> = {}) => {
    const event = { seq: history.length + 1, payload, ...more };
    history.push(event);
    for (const { listener } of [...listeners]) listener(event);
  };
  const status = (value: string) => {
    for (const { options } of [...listeners]) options?.onStatus?.({ status: value });
  };
  const replay = () => {
    for (const { listener, options } of [...listeners]) {
      for (const event of history) listener(event);
      options?.onReplayed?.();
    }
  };
  return { client, send, status, replay, listeners, history };
}

/** The window as it is after a start or a reload: nothing in memory. */
async function load() {
  vi.resetModules();
  mocks.machineListeners.clear();
  return import("./fleetControl");
}

const rpc = (method: string, params: Record<string, unknown>) => ({ targetToken: "machine:m1", method, params });
const called = (command: string) => mocks.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args as Record<string, unknown>);
const reports = () => called("swarm_remote_turn_completed");
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
/** One swarm with a coordinator here and `worker` on the machine. */
function swarmWith(worker: Record<string, unknown>) {
  mocks.swarms = [{ swarmId: "swarm-1", workerCount: 2 }];
  mocks.snapshot = {
    workers: [
      { name: "coordinator", state: "working", machineTarget: { kind: "local", hostId: "local" }, sessionId: "s0", tabId: "t0" },
      { name: "w1", state: "working", machineTarget: { kind: "machine", hostId: "m1" }, sessionId: "s1", tabId: "t1", ...worker },
    ],
  };
}
async function createWorker(fleet: { answerFleetControl(action: string, params: Record<string, unknown>): Promise<unknown> }, params: Record<string, unknown> = {}) {
  await fleet.answerFleetControl("rpc", rpc("machine.sessions.create", { agent: "claude", prompt: "go", ...params }));
}

beforeEach(() => {
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  mocks.connections = {};
  mocks.swarms = [];
  mocks.listFails = 0;
  mocks.snapshot = null;
  mocks.vm = null;
  mocks.vms = [];
  mocks.cloudListeners.clear();
  localStorage.clear();
});

describe("a swarm worker on a paired machine", () => {
  it("reports the whole answer, so a [done] at its end reaches the board", async () => {
    const { client, send } = machine();
    mocks.connections.m1 = { client };
    await createWorker(await load());

    const answer = `${"x".repeat(600)} [done] @coordinator`;
    send({ type: "assistant_text", text: answer });
    send({ type: "turn_completed", status: "ok" });
    await settle();

    expect(reports()).toHaveLength(1);
    expect(reports()[0].summary).toBe(answer);
  });

  it("keeps the end of a report too long to send whole, and says how much is missing", async () => {
    const { client, send } = machine();
    mocks.connections.m1 = { client };
    await createWorker(await load());

    send({ type: "turn_completed", status: "ok", finalText: `${"x".repeat(20_000)} [done]` });
    await settle();

    const summary = String(reports()[0].summary);
    expect(summary.endsWith("[done]")).toBe(true);
    expect(summary).toContain("[4007 characters left out]");
    expect(summary.length).toBeLessThan(16_100);
  });

  it("does not repeat the last turn's report for a turn that said nothing", async () => {
    const { client, send } = machine();
    mocks.connections.m1 = { client };
    await createWorker(await load());

    send({ type: "assistant_text", text: "[done] first task" });
    send({ type: "turn_completed", status: "ok" });
    send({ type: "turn_completed", status: "error", detail: "the agent exited" });
    await settle();

    expect(reports()).toHaveLength(2);
    expect(reports()[1]).toMatchObject({ summary: null, failed: true, error: "the agent exited" });
  });

  it("says that a turn was stopped on the machine: not a failure, and its last words are no report", async () => {
    const { client, send } = machine();
    mocks.connections.m1 = { client };
    await createWorker(await load());

    send({ type: "assistant_text", text: "Half way" });
    send({ type: "turn_completed", status: "aborted" });
    await settle();

    expect(reports()).toEqual([
      { sessionId: "s1", tabId: "t1", summary: "@coordinator My turn was stopped on the device before it finished.", failed: false, error: null, turnSeq: 2 },
    ]);
  });

  describe("a turn cut off because the machine restarted", () => {
    const CUT_OFF = "@coordinator My turn was cut off before it finished: my agent on the device no longer runs. Send me a message and I go on.";
    const tabs = (client: ReturnType<typeof machine>["client"], process: string) => client.listAgentTabs.mockImplementation(async () => [{ sessionId: "s1", tabId: "t1", status: "waiting", process }] as never);
    const cutOff = (send: ReturnType<typeof machine>["send"], kind = "disconnected") => {
      send({ type: "user_message", text: "go on" });
      send({ type: "recovery", kind });
    };
    /** A followed worker on a machine that says `process` of its agent. */
    const worker = async (process: string) => {
      const m = machine();
      tabs(m.client, process);
      mocks.connections.m1 = { client: m.client };
      const fleet = await load();
      await createWorker(fleet);
      return { ...m, fleet };
    };
    const summaries = () => reports().map((report) => report.summary);

    // What the machine writes depends on what the turn was at: a question that lapsed, a silence it had warned of.
    it.each(["disconnected", "permission_expired", "timeout", "delivery_unconfirmed"])("is told whatever the machine calls it (%s), when no agent runs any more", async (kind) => {
      const { send } = await worker("exited");
      cutOff(send, kind);
      await settle();
      expect(summaries()).toEqual([CUT_OFF]);
    });

    it.each(["permission_expired", "timeout"])("is not told while the agent runs (%s)", async (kind) => {
      const { send } = await worker("running");
      cutOff(send, kind);
      await settle();
      expect(summaries()).toEqual([]);
    });

    it("is told once when the machine restarts again before the next message", async () => {
      const first = await worker("exited");
      cutOff(first.send);
      await settle();
      first.send({ type: "recovery", kind: "disconnected" });
      await settle();
      expect(summaries()).toEqual([CUT_OFF]);

      // The same found in a replay, after a reload of the window.
      first.send({ type: "recovery", kind: "disconnected" });
      const again = machine(first.history);
      tabs(again.client, "exited");
      mocks.connections.m1 = { client: again.client };
      swarmWith({ state: "waiting" });
      await (await load()).followRemoteWorkers();
      await settle();
      again.send({ type: "recovery", kind: "disconnected" });
      await settle();
      expect(summaries()).toEqual([CUT_OFF]);
    });

    it.each([
      ["does not answer", async () => { throw new Error("timed out"); }],
      ["still counts the agent as running", async () => [{ sessionId: "s1", tabId: "t1", status: "waiting", process: "running" }]],
    ])("asks again when the machine %s at first, and not without end", async (_when, first) => {
      vi.useFakeTimers();
      try {
        const { client, send } = await worker("exited");
        client.listAgentTabs.mockImplementationOnce(first as never).mockImplementationOnce(first as never);
        cutOff(send);
        await vi.advanceTimersByTimeAsync(500);
        expect(summaries()).toEqual([]);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(summaries()).toEqual([CUT_OFF]);

        client.listAgentTabs.mockClear().mockImplementation(first as never);
        cutOff(send);
        await vi.advanceTimersByTimeAsync(600_000);
        expect(client.listAgentTabs).toHaveBeenCalledTimes(5);
      } finally {
        vi.useRealTimers();
      }
    });

    it("stops asking once the turn ends by itself", async () => {
      vi.useFakeTimers();
      try {
        const { client, send } = await worker("running");
        cutOff(send);
        await vi.advanceTimersByTimeAsync(500);
        send({ type: "turn_completed", status: "ok", finalText: "[done] it went on" });
        client.listAgentTabs.mockClear();
        await vi.advanceTimersByTimeAsync(600_000);
        expect(client.listAgentTabs).not.toHaveBeenCalled();
        expect(summaries()).toEqual(["[done] it went on"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("is told before the next message is sent there", async () => {
      const { client, send, fleet } = await worker("exited");
      let answer = () => {};
      client.listAgentTabs.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve([{ sessionId: "s1", tabId: "t1", status: "waiting", process: "exited" }] as never); }));
      cutOff(send);
      const order: string[] = [];
      mocks.invoke.mockImplementation(async (command: string) => void (command === "swarm_remote_turn_completed" && order.push("told")));
      client.mutate.mockImplementation(async () => { order.push("sent"); return {}; });
      const sent = fleet.answerFleetControl("rpc", rpc("machine.send", { sessionId: "s1", tabId: "t1", prompt: "next" }));
      await settle();
      answer();
      await sent;
      expect(order).toEqual(["told", "sent"]);
    });

    it.each<[string, string, Record<string, unknown>[]]>([
      ["a silence it warned of was none, and the person went on", "timeout", [{ type: "recovery", kind: null }, { type: "user_message", text: "continue" }, { type: "turn_started" }]],
      ["it could not confirm a prompt that was taken after all", "delivery_unconfirmed", [{ type: "turn_started" }, { type: "recovery", kind: null }]],
      ["a lapsed question was none", "permission_expired", [{ type: "recovery", kind: null }]],
      ["it takes the next message before it was asked", "disconnected", [{ type: "recovery", kind: null }, { type: "user_message", text: "kept meanwhile" }, { type: "turn_started" }]],
    ])("is not told when %s", async (_when, kind, next) => {
      const { send } = await worker("exited");
      cutOff(send, kind);
      for (const event of next) send(event);
      await settle();
      expect(summaries()).toEqual([]);
      send({ type: "turn_completed", status: "ok", finalText: "[done] it went on" });
      await settle();
      expect(summaries()).toEqual(["[done] it went on"]);
    });

    it("does not hold the next message back when the board does not take the report", async () => {
      vi.useFakeTimers();
      try {
        const { client, send, fleet } = await worker("exited");
        mocks.invoke.mockImplementation((command: string) => (command === "swarm_remote_turn_completed" ? new Promise(() => {}) : Promise.resolve()));
        cutOff(send);
        void fleet.answerFleetControl("rpc", rpc("machine.send", { sessionId: "s1", tabId: "t1", prompt: "next" }));
        await vi.advanceTimersByTimeAsync(4_000);
        expect(client.mutate).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("is told once, as no failure, also after a replay and a reload", async () => {
      const first = machine();
      tabs(first.client, "exited");
      mocks.connections.m1 = { client: first.client };
      await createWorker(await load());
      cutOff(first.send);
      await settle();
      expect(called("swarm_resume_remote_workers").length).toBeGreaterThan(0);
      first.replay();
      await settle();
      expect(reports()).toEqual([{ sessionId: "s1", tabId: "t1", summary: CUT_OFF, failed: false, error: null, turnSeq: 2 }]);

      const again = machine(first.history);
      tabs(again.client, "exited");
      mocks.connections.m1 = { client: again.client };
      swarmWith({ state: "waiting" });
      await (await load()).followRemoteWorkers();
      await settle();
      expect(reports()).toHaveLength(1);
    });

    it.each([
      ["with its last report known", true],
      ["with none known, while its swarm still waits for it", false],
    ])("is told after the window was away meanwhile, %s", async (_when, known) => {
      const first = machine();
      mocks.connections.m1 = { client: first.client };
      await createWorker(await load());
      first.listeners.length = 0;
      cutOff(first.send);
      const again = machine(first.history);
      tabs(again.client, "exited");
      mocks.connections.m1 = { client: again.client };
      if (!known) localStorage.clear();
      swarmWith({});
      await (await load()).followRemoteWorkers();
      await settle();
      expect(reports().map((report) => report.summary)).toEqual([CUT_OFF]);
    });

    it("does not pass on what the turn had said as its report", async () => {
      const { client, send } = machine();
      tabs(client, "exited");
      mocks.connections.m1 = { client };
      await createWorker(await load());
      send({ type: "turn_started" });
      send({ type: "assistant_text", text: "[done] half of it" });
      send({ type: "recovery", kind: "disconnected" });
      await settle();
      expect(reports().map((report) => report.summary)).toEqual([CUT_OFF]);
    });

    it.each<[string, Record<string, unknown>[], (string | null)[]]>([
      ["the turn had ended before", [{ type: "user_message" }, { type: "turn_completed", status: "ok", finalText: "done" }, { type: "recovery", kind: "disconnected" }], ["done"]],
      ["the turn had failed before", [{ type: "user_message" }, { type: "turn_completed", status: "error", detail: "connection closed" }, { type: "recovery", kind: "disconnected" }], [null]],
      ["the turn ends by itself after it", [{ type: "user_message" }, { type: "recovery", kind: "disconnected" }, { type: "turn_completed", status: "ok", finalText: "[done] after all" }], ["[done] after all"]],
      ["the machine takes a warning back", [{ type: "user_message" }, { type: "recovery", kind: null }], []],
      ["the warning was a helper's", [{ type: "user_message" }, { type: "recovery", kind: "disconnected", helper: true }], []],
    ])("says nothing more when %s", async (_when, events, expected) => {
      const { client, send } = machine();
      tabs(client, "exited");
      mocks.connections.m1 = { client };
      await createWorker(await load());
      for (const { helper, ...event } of events) send(event, helper ? { subagent: "a1" } : {});
      await settle();
      expect(reports().map((report) => report.summary)).toEqual(expected);
    });

    it("waits for the real end while the agent still runs", async () => {
      const { client, send } = machine();
      tabs(client, "running");
      mocks.connections.m1 = { client };
      await createWorker(await load());
      cutOff(send);
      await settle();
      expect(reports()).toHaveLength(0);
      send({ type: "turn_completed", status: "ok", finalText: "[done] it went on" });
      await settle();
      expect(reports().map((report) => report.summary)).toEqual(["[done] it went on"]);
    });

    it("reports the next turn as usual", async () => {
      const { client, send } = machine();
      tabs(client, "exited");
      mocks.connections.m1 = { client };
      await createWorker(await load());
      cutOff(send);
      await settle();
      send({ type: "user_message", text: "again" });
      send({ type: "turn_started" });
      send({ type: "turn_completed", status: "ok", finalText: "[done] now" });
      await settle();
      expect(reports().map((report) => report.summary)).toEqual([CUT_OFF, "[done] now"]);
    });

    it.each([
      ["running", [], true],
      ["exited", [{ requestId: "r1" }], true],
      ["exited", [], false],
    ])("counts a waiting chat as busy unless its agent is gone and nothing is asked (%s, %j)", async (process, pendingPermissions, busy) => {
      const { client } = machine();
      mocks.connections.m1 = { client };
      client.listAgentTabs.mockResolvedValueOnce([{ sessionId: "s1", tabId: "t1", status: "waiting", process, pendingPermissions } as never]);
      expect(await (await load()).answerFleetControl("rpc", rpc("machine.tabs.status", { sessionId: "s1", tabId: "t1" }))).toMatchObject({ ok: true, result: { busy } });
    });
  });

  it("leaves no session behind for a worker that did not start", async () => {
    const { client } = machine();
    mocks.connections.m1 = { client };
    const fleet = await load();
    client.createAgentTab.mockResolvedValueOnce({ sessionId: "s1", tabId: "t1", session: { cwd: "/work/alpha" }, startError: "the agent did not start" } as never);
    expect(await fleet.answerFleetControl("rpc", rpc("machine.sessions.create", { agent: "claude" }))).toMatchObject({ ok: false, error: { message: "the agent did not start" } });
    expect(client.closeAgentTab).toHaveBeenCalledWith("s1", "t1");
  });

  it("stops a worker the device made after the runtime had given up on it", async () => {
    vi.useFakeTimers();
    try {
      const { client } = machine();
      mocks.connections.m1 = { client };
      const fleet = await load();
      client.createAgentTab.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 121_000));
        return { sessionId: "s1", tabId: "t1", session: { cwd: "/work/alpha" } };
      });
      const answer = fleet.answerFleetControl("rpc", rpc("machine.sessions.create", { agent: "claude" }));
      await vi.advanceTimersByTimeAsync(122_000);

      expect(await answer).toMatchObject({ ok: false });
      expect(client.closeAgentTab).toHaveBeenCalledWith("s1", "t1");
      expect(client.subscribeSession).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts in the coordinator's permission mode", async () => {
    const { client } = machine();
    mocks.connections.m1 = { client };
    await createWorker(await load(), { mode: "acceptEdits" });

    expect(client.createAgentTab).toHaveBeenCalledWith(expect.objectContaining({ mode: "acceptEdits" }));
  });

  it("follows a worker again after the window was reloaded, when it is next sent to", async () => {
    const { client, send } = machine();
    mocks.connections.m1 = { client };
    const fleet = await load();
    await fleet.answerFleetControl("rpc", rpc("machine.send", { sessionId: "s1", tabId: "t1", prompt: "next" }));

    send({ type: "assistant_text", text: "[done] second task" });
    send({ type: "turn_completed", status: "ok" });
    await settle();

    expect(reports()).toHaveLength(1);
  });

  it("reports after a restart the turn that ended meanwhile, once, and not the ones before", async () => {
    const first = machine();
    mocks.connections.m1 = { client: first.client };
    await createWorker(await load());
    first.send({ type: "assistant_text", text: "first" });
    first.send({ type: "turn_completed", status: "ok" });
    await settle();
    expect(reports()).toHaveLength(1);

    // The window is gone while the second turn ends.
    first.listeners.length = 0;
    first.send({ type: "assistant_text", text: "[done] second" });
    first.send({ type: "turn_completed", status: "ok" });
    const again = machine(first.history);
    mocks.connections.m1 = { client: again.client };
    swarmWith({});
    const fleet = await load();
    await fleet.followRemoteWorkers();
    await fleet.followRemoteWorkers();
    await settle();

    expect(reports().map((report) => report.summary)).toEqual(["first", "[done] second"]);
  });

  it("does not report the past of a worker it knows nothing about", async () => {
    const { client, send, replay } = machine([
      { seq: 1, payload: { type: "assistant_text", text: "old" } },
      { seq: 2, payload: { type: "turn_completed", status: "error" } },
    ]);
    mocks.connections.m1 = { client };
    swarmWith({ state: "waiting" });
    await (await load()).followRemoteWorkers();
    await settle();
    expect(reports()).toHaveLength(0);

    // Its runtime starts again and replays everything once more.
    replay();
    await settle();
    expect(reports()).toHaveLength(0);

    send({ type: "assistant_text", text: "new" });
    send({ type: "turn_completed", status: "ok" });
    await settle();
    expect(reports().map((report) => report.summary)).toEqual(["new"]);
  });

  it.each([
    [2, ["last"]],
    [3, []],
  ])("reports the last turn of a worker its swarm still waits for, unless the next one runs (%i turns begun)", async (begun, expected) => {
    const past: Event[] = [];
    for (let turn = 1; turn <= begun; turn++) {
      past.push({ seq: past.length + 1, payload: { type: "turn_started" } });
      if (turn < 3) past.push({ seq: past.length + 1, payload: { type: "turn_completed", status: "ok", finalText: turn === 2 ? "last" : "first" } });
    }
    const { client } = machine(past);
    mocks.connections.m1 = { client };
    swarmWith({ state: "working" });
    await (await load()).followRemoteWorkers();
    await settle();

    expect(reports().map((report) => report.summary)).toEqual(expected);
  });

  it.each([
    ["fails", () => mocks.invoke.mockRejectedValueOnce(new Error("the runtime is restarting"))],
    ["does not know the worker yet", () => mocks.invoke.mockResolvedValueOnce({ relayed: false })],
  ])("sends a report again by itself when the runtime %s", async (_when, refuse) => {
    vi.useFakeTimers();
    try {
      const { client, send } = machine();
      mocks.connections.m1 = { client };
      swarmWith({});
      await createWorker(await load());
      refuse();
      send({ type: "assistant_text", text: "[done] kept" });
      send({ type: "turn_completed", status: "ok" });
      await vi.advanceTimersByTimeAsync(500);
      expect(reports()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(reports().map((report) => report.summary)).toEqual(["[done] kept", "[done] kept"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows its workers once the runtime answers, when it did not at the start", async () => {
    vi.useFakeTimers();
    try {
      const { client } = machine();
      mocks.connections.m1 = { client };
      swarmWith({});
      mocks.listFails = 2;
      await (await load()).bootFleetControl();
      await vi.advanceTimersByTimeAsync(500);
      expect(client.subscribeSession).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(client.subscribeSession).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not take a session the machine does not find for a stopped one", async () => {
    // It says the same of a session whose project it no longer shares, where the agent can still run.
    const { client } = machine();
    mocks.connections.m1 = { client };
    const fleet = await load();
    client.closeAgentTab.mockRejectedValueOnce(Object.assign(new Error("no such session"), { code: "not_found" }));

    expect(await fleet.answerFleetControl("rpc", rpc("machine.stop", { sessionId: "s1", tabId: "t1" }))).toMatchObject({ ok: false });
  });

  it("reports a turn that ended before its swarm had the worker's tab", async () => {
    vi.useFakeTimers();
    try {
      const { client, send } = machine();
      mocks.connections.m1 = { client };
      swarmWith({ sessionId: undefined, tabId: undefined });
      await createWorker(await load());
      mocks.invoke.mockResolvedValueOnce({ relayed: false });
      send({ type: "turn_completed", status: "ok", finalText: "[done] quick" });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(reports()).toHaveLength(1);

      swarmWith({});
      await vi.advanceTimersByTimeAsync(5_000);
      expect(reports()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a killed worker alone", async () => {
    const { client } = machine();
    mocks.connections.m1 = { client };
    swarmWith({ state: "killed" });
    await (await load()).followRemoteWorkers();

    expect(client.subscribeSession).not.toHaveBeenCalled();
    expect(called("swarm_resume_remote_workers")).toHaveLength(1);
  });

  it("asks for what waited once the tab is free after its turn", async () => {
    const { client, send, status } = machine();
    mocks.connections.m1 = { client };
    await createWorker(await load());

    status("in_progress");
    send({ type: "turn_completed", status: "ok", finalText: "ready" });
    await settle();
    expect(called("swarm_resume_remote_workers")).toHaveLength(0);
    status("completed");
    status("idle");
    await settle();

    expect(called("swarm_resume_remote_workers")).toHaveLength(1);
  });

  it.each([["in_progress", true], ["waiting", true], ["idle", false], ["completed", false]])("takes a worker that is %s for busy: %s", async (status, busy) => {
    // A message must not land in the question it waits on, as on this computer.
    const { client } = machine();
    mocks.connections.m1 = { client };
    client.listAgentTabs.mockResolvedValue([{ sessionId: "s1", tabId: "t1", status }]);
    expect(await (await load()).answerFleetControl("rpc", rpc("machine.tabs.status", { sessionId: "s1", tabId: "t1" }))).toMatchObject({ ok: true, result: { busy } });
  });

  it("says when the machine no longer has the worker's chat, so nobody waits for it", async () => {
    const { client } = machine();
    mocks.connections.m1 = { client };
    expect(await (await load()).answerFleetControl("rpc", rpc("machine.tabs.status", { sessionId: "s1", tabId: "t1" }))).toMatchObject({ ok: true, result: { gone: true } });
  });

  it("asks for what waited once a worker's question is answered, also when that starts no turn", async () => {
    const { client, status } = machine();
    mocks.connections.m1 = { client };
    await createWorker(await load());
    status("waiting");
    await settle();
    expect(called("swarm_resume_remote_workers")).toHaveLength(0);
    status("idle");
    await settle();
    expect(called("swarm_resume_remote_workers")).toHaveLength(1);
  });

  describe("a folder asked for on a machine too old to take one", () => {
    const old = () => {
      const made = machine();
      made.client.hasCapability = () => false;
      mocks.connections.m1 = { client: made.client };
      return made;
    };
    const create = async (params: Record<string, unknown>) => (await load()).answerFleetControl("rpc", rpc("machine.sessions.create", { agent: "claude", prompt: "go", ...params })) as Promise<{ ok: boolean; error?: { message: string } }>;

    it("is refused, with the machine, the folder and the way out", async () => {
      const { client } = old();
      const answer = await create({ cwd: "/work/alpha/packages/web" });
      expect(answer.ok).toBe(false);
      expect(answer.error!.message).toMatch(/dev-server.*\/work\/alpha\/packages\/web.*Update TerminalX on dev-server/);
      expect(client.createAgentTab).not.toHaveBeenCalled();
    });

    it.each([["no folder", {}], ["the project's own folder", { cwd: "/work/alpha" }]])("starts the worker when it was asked for %s", async (_what, params) => {
      const { client } = old();
      expect((await create(params)).ok).toBe(true);
      expect(client.createAgentTab).toHaveBeenCalledTimes(1);
    });
  });

  it("does not say a project is missing when the machine did not answer", async () => {
    const { client } = machine();
    mocks.connections.m1 = { client };
    client.machineProjects.mockRejectedValue(new Error("Workspace connection dropped"));
    const answer = await (await load()).answerFleetControl("rpc", rpc("machine.sessions.create", { agent: "claude", project: "alpha" }));
    expect(JSON.stringify(answer)).toContain("connection dropped");
  });

  it("asks which project, by name, where a machine has several", async () => {
    const { client } = machine();
    mocks.connections.m1 = { client };
    client.machineProjects.mockResolvedValue([{ projectId: "p1", name: "alpha", path: "/work/alpha" }, { projectId: "p2", name: "beta", path: "C:\\work\\beta" }]);
    const fleet = await load();
    expect(JSON.stringify(await fleet.answerFleetControl("rpc", rpc("machine.sessions.create", { agent: "claude" })))).toMatch(/dev-server has several projects.*alpha, beta/);
    expect(client.createAgentTab).not.toHaveBeenCalled();
    // A folder names its project, on Windows too.
    await fleet.answerFleetControl("rpc", rpc("machine.sessions.create", { agent: "claude", cwd: "C:\\work\\beta\\web" }));
    expect(client.createAgentTab).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p2" }));
  });

  describe("a message whose answer did not come", () => {
    const send = (fleet: Awaited<ReturnType<typeof load>>, requestId = "fleet-wake-0001") => fleet.answerFleetControl("rpc", rpc("machine.send", { sessionId: "s1", tabId: "t1", prompt: "next", requestId }));
    const ids = (client: ReturnType<typeof machine>["client"]) => client.mutate.mock.calls.map(([, , id]) => id);

    it("is sent again under the id it had, after a reload too, so the machine knows it", async () => {
      const { client } = machine();
      mocks.connections.m1 = { client };
      client.mutate.mockRejectedValueOnce(new Error("Workspace connection dropped"));
      expect(await send(await load())).toMatchObject({ ok: false });
      expect(await send(await load())).toMatchObject({ ok: true });
      expect(ids(client)).toEqual(["fleet-wake-0001", "fleet-wake-0001"]);
    });

    it("is not sent beside a first try that still waits for its answer", async () => {
      const { client } = machine();
      mocks.connections.m1 = { client };
      let answer!: (value: object) => void;
      client.mutate.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      const fleet = await load();
      const both = [send(fleet), send(fleet)];
      await settle();
      expect(client.mutate).toHaveBeenCalledTimes(1);
      answer({});
      expect(await Promise.all(both)).toMatchObject([{ ok: true }, { ok: true }]);
    });

    it.each(["outcome_unknown", "internal", "conflict"])("goes out under a new id when the machine only repeats an old failure (%s)", async (code) => {
      // The machine keeps a failure for a day: under the same id the message would never arrive.
      const { client } = machine();
      mocks.connections.m1 = { client };
      client.mutate.mockRejectedValueOnce(Object.assign(new Error("kept"), { code, data: { reason: "id-reused" } }));
      expect(await send(await load())).toMatchObject({ ok: true });
      expect(client.mutate).toHaveBeenCalledTimes(2);
      expect(ids(client)[1]).not.toBe(ids(client)[0]);
    });

    it("is not pushed on a machine that refused it", async () => {
      const { client } = machine();
      mocks.connections.m1 = { client };
      client.mutate.mockRejectedValue(Object.assign(new Error("not yours"), { code: "forbidden" }));
      expect(await send(await load())).toMatchObject({ ok: false });
      expect(client.mutate).toHaveBeenCalledTimes(1);
    });

    it("keeps two messages apart, whatever they say", async () => {
      const { client } = machine();
      mocks.connections.m1 = { client };
      const fleet = await load();
      await send(fleet, "fleet-wake-0001");
      await send(fleet, "fleet-wake-0002");
      expect(ids(client)).toEqual(["fleet-wake-0001", "fleet-wake-0002"]);
    });
  });

  it("follows its worker and asks for what waited when the machine connects again", async () => {
    const { client } = machine();
    swarmWith({});
    const fleet = await load();
    await fleet.bootFleetControl();
    await settle();
    expect(client.subscribeSession).not.toHaveBeenCalled();
    mocks.invoke.mockClear();

    const change = () => mocks.machineListeners.forEach((listener) => listener());
    mocks.connections = { m1: { client } };
    change();
    await settle();
    expect(client.subscribeSession).toHaveBeenCalledTimes(1);
    expect(called("swarm_resume_remote_workers")).toHaveLength(1);

    // The same client drops and comes back: it is still followed, and what waited goes out.
    client.connection.state = "reconnecting";
    change();
    await settle();
    client.connection.state = "connected";
    change();
    await settle();
    expect(client.subscribeSession).toHaveBeenCalledTimes(1);
    expect(called("swarm_resume_remote_workers")).toHaveLength(2);
  });

  it("does nothing on a start with no worker on another device", async () => {
    mocks.swarms = [{ swarmId: "swarm-1", workerCount: 1 }];
    const fleet = await load();
    await fleet.bootFleetControl();
    await settle();

    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});

describe("a swarm worker on a cloud VM", () => {
  const repository = (fullName: string, primary = false) => ({ identity: `github.com/${fullName}`, fullName, cloneUrl: null, targetDirectory: fullName.split("/")[1], primary });
  const listed = (more: Record<string, unknown> = {}) => ({ workspace: { id: "ws-1", orgId: "acme", name: "Orders VM", state: "ready", repositories: [repository("acme/orders", true)], ...more } });
  /** A VM no page has open. */
  function vm(state: "asleep" | "running" = "running", history: Event[] = []) {
    const made = machine(history);
    mocks.vm = { client: made.client, state, connected: false, leases: 0, asked: [] };
    mocks.vms = [listed()];
    return made;
  }
  const vmRpc = (method: string, params: Record<string, unknown>, targetToken = "cloud:acme:ws-1") => ({ targetToken, method, params });
  const onVm = (state = "working") => swarmWith({ state, machineTarget: { kind: "cloud-vm", hostId: "acme:ws-1" } });

  it("starts, though no page has the VM open, and is listened to until it has reported", async () => {
    const { client, send } = vm();
    const fleet = await load();
    expect(await fleet.answerFleetControl("rpc", vmRpc("cloud.sessions.create", { agent: "claude", prompt: "go" }))).toMatchObject({ ok: true });
    expect(client.createAgentTab).toHaveBeenCalledTimes(1);
    await settle();
    expect(mocks.vm!.leases).toBe(1);

    send({ type: "turn_started" });
    send({ type: "assistant_text", text: "[done] @coordinator" });
    await settle();
    expect(mocks.vm!.leases).toBe(1);
    send({ type: "turn_completed", status: "ok" });
    await settle();
    expect(reports()).toHaveLength(1);
    // A held connection keeps a VM awake, which costs compute.
    expect(mocks.vm!.leases).toBe(0);
  });

  it("is listened to again after a restart of the app, for a report that is still owed", async () => {
    const { client } = vm("running", [{ seq: 1, payload: { type: "turn_started" } }, { seq: 2, payload: { type: "assistant_text", text: "[done] @coordinator" } }, { seq: 3, payload: { type: "turn_completed", status: "ok" } }]);
    onVm();
    await (await load()).bootFleetControl();
    await settle();
    await vi.waitFor(() => expect(client.subscribeSession).toHaveBeenCalled());
    await settle();
    expect(reports()).toHaveLength(1);
    expect(mocks.vm!.leases).toBe(0);

    // A connection changes, and the list of workers still says "working": it is older than the report.
    const asked = mocks.vm!.asked.length;
    mocks.cloudListeners.forEach((listener) => listener());
    await settle();
    expect(mocks.vm!.asked).toHaveLength(asked);
    expect(mocks.vm!.leases).toBe(0);
  });

  it("does not open the VM for a worker that owes nothing", async () => {
    vm();
    onVm("waiting");
    await (await load()).bootFleetControl();
    await settle();
    expect(mocks.vm!.asked).toEqual([]);
  });

  it("is let go when it is taken off the team", async () => {
    const { client } = vm();
    const fleet = await load();
    await fleet.answerFleetControl("rpc", vmRpc("cloud.sessions.create", { agent: "claude", prompt: "go" }));
    await fleet.answerFleetControl("rpc", vmRpc("cloud.stop", { sessionId: "s1", tabId: "t1" }));
    await settle();
    expect(client.closeAgentTab).toHaveBeenCalled();
    expect(mocks.vm!.leases).toBe(0);
  });

  it("does not wake a VM that sleeps, and says so by the VM's name", async () => {
    const { client } = vm("asleep");
    const answer = await (await load()).answerFleetControl("rpc", vmRpc("cloud.sessions.create", { agent: "claude" }));
    expect(answer).toMatchObject({ ok: false, error: { message: "Orders VM is asleep. Wake it on the Cloud VMs page, then try again." } });
    expect(client.createAgentTab).not.toHaveBeenCalled();
    expect(mocks.vm!.asked).toEqual(["connect"]);
    expect(mocks.vm!.leases).toBe(0);
  });

  it("says that the VM sleeps when a message waits for its worker, and sends it once somebody starts the VM", async () => {
    const { client } = vm("asleep");
    onVm("waiting");
    const fleet = await load();
    await fleet.bootFleetControl();
    const status = await fleet.answerFleetControl("rpc", vmRpc("cloud.tabs.status", { sessionId: "s1", tabId: "t1" }));
    expect(status).toMatchObject({ ok: true, result: { asleep: true, busy: true, gone: false } });
    await settle();
    expect(mocks.vm!.asked.every((activation) => activation === "connect")).toBe(true);
    expect(client.subscribeSession).not.toHaveBeenCalled();
    mocks.invoke.mockClear();

    mocks.vm!.state = "running";
    mocks.vm!.connected = true;
    mocks.cloudListeners.forEach((listener) => listener());
    await vi.waitFor(() => expect(called("swarm_resume_remote_workers").length).toBeGreaterThan(0));
    expect(client.subscribeSession).toHaveBeenCalledTimes(1);
  });

  it("lets go of a worker that is silent for an hour, so that a hung turn does not keep the VM awake", async () => {
    const { send } = vm();
    const fleet = await load();
    vi.useFakeTimers();
    try {
      await fleet.answerFleetControl("rpc", vmRpc("cloud.sessions.create", { agent: "claude", prompt: "go" }));
      await vi.advanceTimersByTimeAsync(50 * 60_000);
      send({ type: "turn_started" });
      await vi.advanceTimersByTimeAsync(50 * 60_000);
      expect(mocks.vm!.leases).toBe(1);
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      expect(mocks.vm!.leases).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is found by the VM's name, when only one VM has it", async () => {
    const { client } = vm();
    const fleet = await load();
    expect(await fleet.answerFleetControl("rpc", vmRpc("cloud.sessions.create", { agent: "claude" }, "cloud:orders vm"))).toMatchObject({ ok: true });
    expect(client.createAgentTab).toHaveBeenCalledTimes(1);

    expect(JSON.stringify(await fleet.answerFleetControl("rpc", vmRpc("cloud.sessions.create", { agent: "claude" }, "cloud:Billing")))).toContain("There is no cloud VM called");
    mocks.vms = [listed(), listed({ id: "ws-2" })];
    expect(JSON.stringify(await fleet.answerFleetControl("rpc", vmRpc("cloud.sessions.create", { agent: "claude" }, "cloud:Orders VM")))).toContain("Several cloud VMs are called");
    expect(client.createAgentTab).toHaveBeenCalledTimes(1);
  });

  it("starts in the project it is for, or not at all", async () => {
    const { client } = vm();
    mocks.vms = [listed({ repositories: [repository("acme/orders", true), repository("acme/billing")] })];
    const fleet = await load();
    await fleet.answerFleetControl("rpc", vmRpc("cloud.sessions.create", { agent: "claude", project: "billing" }));
    expect(client.createAgentTab).toHaveBeenLastCalledWith(expect.objectContaining({ repository: { identity: "github.com/acme/billing", directory: "billing" } }));

    const missing = await fleet.answerFleetControl("rpc", vmRpc("cloud.sessions.create", { agent: "claude", project: "website" }));
    expect(JSON.stringify(missing)).toMatch(/Orders VM does not have the project.*acme\/orders, acme\/billing/);
    expect(client.createAgentTab).toHaveBeenCalledTimes(1);
  });
});

it("says by its name that a paired machine is not connected", async () => {
  expect(await (await load()).answerFleetControl("rpc", rpc("machine.sessions.create", { agent: "claude" }))).toMatchObject({
    ok: false,
    error: { message: "dev-server is not connected. Check that it is on and that TerminalX runs there." },
  });
});

describe("letting a phone in (machine/11)", () => {
  it("is no swarm's to ask: refused by name, whatever the machine grants", async () => {
    const { client } = machine();
    const call = vi.fn();
    mocks.connections = { m1: { client: { ...client, call } } };
    const fleet = await load();
    for (const method of ["machine.phoneCode", "machine.phoneStatus", "machine.phoneAllow", "machine.phoneDecline", "machine.phones", "machine.phoneRemove"]) {
      const answered = await fleet.answerFleetControl("rpc", rpc(method, { codeId: "c", requestId: "r", fingerprint: "f" }));
      expect(answered).toMatchObject({ ok: false, error: { message: `Unsupported fleet RPC method '${method}'.` } });
      expect(await fleet.answerFleetControl(method, {})).toMatchObject({ ok: false, error: { code: "fleet_unsupported" } });
    }
    expect(call).not.toHaveBeenCalled();
    expect(mocks.invoke.mock.calls.filter(([command]) => String(command).startsWith("machine_phone"))).toEqual([]);
  });
});
