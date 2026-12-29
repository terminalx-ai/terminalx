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
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@/lib/api", () => ({ invoke: mocks.invoke }));
vi.mock("@/lib/cloudConnections", () => ({ connectedCloudClient: () => null, subscribeCloudConnections: () => () => undefined }));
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
  const send = (payload: Record<string, unknown>) => {
    const event = { seq: history.length + 1, payload };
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
