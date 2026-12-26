import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceRpcError, type WorkspaceConnectionState } from "@terminalx/portable/workspace";

// CS-7 (PRO-61): the cloud connection manager. One connection per workspace
// however many surfaces hold it, one wake however many ask, idle close after
// five minutes, and at most four live connections, never closing the
// selected one.

const mocks = vi.hoisted(() => ({
  workspaceConnection: vi.fn(),
  hasWorkspaceConnection: vi.fn(() => true),
  detachCloudTerminals: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  workspaceConnection: mocks.workspaceConnection,
  hasWorkspaceConnection: mocks.hasWorkspaceConnection,
}));
vi.mock("@/lib/cloudTerminals", () => ({ detachCloudTerminals: mocks.detachCloudTerminals }));

const manager = await import("./cloudConnections");

/** A fake native connection: a client whose state the test drives. */
function fakeConnection(workspaceId: string) {
  const listeners = new Set<(state: WorkspaceConnectionState) => void>();
  let current: WorkspaceConnectionState = { state: "connecting", attempt: 1 };
  const client = {
    get connection() {
      return current;
    },
    onState: (listener: (state: WorkspaceConnectionState) => void) => {
      listeners.add(listener);
      listener(current);
      return () => listeners.delete(listener);
    },
    /** What the runtime answers a read with; a test replaces it to make the transport dead or silent. */
    call: vi.fn(async (_method: string): Promise<unknown> => ({ tabs: [] })),
  };
  return {
    target: { kind: "cloud", organizationId: "org", workspaceId },
    client,
    activate: vi.fn(async () => undefined),
    close: vi.fn(),
    emit(state: WorkspaceConnectionState) {
      current = state;
      for (const listener of [...listeners]) listener(state);
    },
  };
}

const connected: WorkspaceConnectionState = { state: "connected", runtimeGeneration: 1, runtimeVersion: "1", capabilities: ["session/1", "session/2"], authority: "manage" };
const opened = new Map<string, ReturnType<typeof fakeConnection>>();

beforeEach(() => {
  opened.clear();
  mocks.workspaceConnection.mockReset().mockImplementation(async (target: { workspaceId: string }) => {
    let connection = opened.get(target.workspaceId);
    if (!connection) opened.set(target.workspaceId, (connection = fakeConnection(target.workspaceId)));
    return connection;
  });
  mocks.hasWorkspaceConnection.mockReset().mockReturnValue(true);
});

afterEach(() => {
  manager.resetCloudConnections();
  manager.setCloudConnectionClock(null);
  vi.useRealTimers();
});

const target = (workspaceId: string) => ({ orgId: "org", workspaceId });

describe("leases", () => {
  it("shares one connection among every surface that holds it", async () => {
    const [a, b] = await Promise.all([manager.retainCloudConnection(target("w1")), manager.retainCloudConnection(target("w1"))]);
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);
    expect(mocks.workspaceConnection).toHaveBeenCalledWith({ kind: "cloud", organizationId: "org", workspaceId: "w1" }, "connect");
    expect(a.client).toBe(b.client);
    expect(manager.cloudConnectionInfo("cloud:org:w1").refs).toBe(2);
    a.release();
    a.release();
    expect(manager.cloudConnectionInfo("cloud:org:w1").refs).toBe(1);
  });

  it("closes a connection five minutes after the last release, and keeps it when retained again in time", async () => {
    vi.useFakeTimers();
    const lease = await manager.retainCloudConnection(target("w1"));
    lease.release();
    vi.advanceTimersByTime(manager.IDLE_CLOSE_MS - 1);
    expect(opened.get("w1")!.close).not.toHaveBeenCalled();
    const again = await manager.retainCloudConnection(target("w1"));
    vi.advanceTimersByTime(manager.IDLE_CLOSE_MS * 2);
    expect(opened.get("w1")!.close).not.toHaveBeenCalled();
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);
    again.release();
    vi.advanceTimersByTime(manager.IDLE_CLOSE_MS);
    expect(opened.get("w1")!.close).toHaveBeenCalledTimes(1);
    expect(mocks.detachCloudTerminals).toHaveBeenCalledWith("cloud:org:w1");
    expect(manager.liveCloudConnections()).toEqual([]);
  });

  it("beyond four live connections closes the least recently used unheld one, never the selected one", async () => {
    let now = 0;
    manager.setCloudConnectionClock(() => now);
    const leases = [];
    for (const id of ["w1", "w2", "w3", "w4"]) {
      now += 10;
      leases.push(await manager.retainCloudConnection(target(id)));
    }
    // w1 is the oldest, but it is what the main slot shows.
    manager.setSelectedCloudConnection("cloud:org:w1");
    for (const lease of leases) {
      now += 10;
      lease.release();
    }
    now += 10;
    await manager.retainCloudConnection(target("w5"));
    expect(opened.get("w1")!.close).not.toHaveBeenCalled();
    expect(opened.get("w2")!.close).toHaveBeenCalledTimes(1);
    expect(manager.liveCloudConnections().sort()).toEqual(["cloud:org:w1", "cloud:org:w3", "cloud:org:w4", "cloud:org:w5"]);
  });

  it("never silently evicts held connections (refs > 0) when opening beyond MAX_CONNECTIONS", async () => {
    let now = 0;
    manager.setCloudConnectionClock(() => now);
    const leases = [];
    for (const id of ["w1", "w2", "w3", "w4", "w5"]) {
      now += 10;
      leases.push(await manager.retainCloudConnection(target(id)));
    }
    for (const id of ["w1", "w2", "w3", "w4", "w5"]) {
      expect(opened.get(id)!.close).not.toHaveBeenCalled();
    }
    expect(manager.liveCloudConnections().sort()).toEqual(["cloud:org:w1", "cloud:org:w2", "cloud:org:w3", "cloud:org:w4", "cloud:org:w5"]);
    for (const lease of leases) lease.release();
  });
});

describe("wake", () => {
  it("two surfaces asking to wake produce exactly one wake", async () => {
    const [a, b, c] = await Promise.all([
      manager.wakeCloudConnection(target("w1")),
      manager.wakeCloudConnection(target("w1")),
      manager.wakeCloudConnection(target("w1")),
    ]);
    const wakes = mocks.workspaceConnection.mock.calls.filter((call) => call[1] === "wake").length + opened.get("w1")!.activate.mock.calls.length;
    expect(wakes).toBe(1);
    expect(a.client).toBe(b.client);
    expect(c.client).toBe(a.client);
    // A later wake of the same connection does not ask again.
    await manager.wakeCloudConnection(target("w1"));
    expect(mocks.workspaceConnection.mock.calls.filter((call) => call[1] === "wake").length + opened.get("w1")!.activate.mock.calls.length).toBe(1);
  });

  it("raises a connection opened to look (connect) to wake once", async () => {
    const looking = await manager.retainCloudConnection(target("w1"));
    await Promise.all([manager.wakeCloudConnection(target("w1")), manager.wakeCloudConnection(target("w1"))]);
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);
    expect(opened.get("w1")!.activate).toHaveBeenCalledTimes(1);
    expect(opened.get("w1")!.activate).toHaveBeenCalledWith("wake");
    looking.release();
  });

  it("looking never wakes: retaining with connect makes no wake", async () => {
    await manager.retainCloudConnection(target("w1"));
    await manager.retainCloudConnection(target("w1"));
    expect(mocks.workspaceConnection.mock.calls.every((call) => call[1] === "connect")).toBe(true);
    expect(opened.get("w1")!.activate).not.toHaveBeenCalled();
  });
});

describe("connected listeners", () => {
  it("run on every connect and are undone when it goes away", async () => {
    const undo = vi.fn();
    const seen = vi.fn(() => undo);
    const stop = manager.onCloudConnected(seen);
    const lease = await manager.retainCloudConnection(target("w1"));
    const connection = opened.get("w1")!;
    connection.emit(connected);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(manager.cloudConnectionInfo("cloud:org:w1").capabilities).toEqual(["session/1", "session/2"]);
    connection.emit({ state: "suspended" });
    expect(undo).toHaveBeenCalledTimes(1);
    connection.emit(connected);
    expect(seen).toHaveBeenCalledTimes(2);
    lease.release();
    stop();
  });

  it("waits for connected, and refuses a stopped workspace only when asked to", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    const connection = opened.get("w1")!;
    connection.emit({ state: "suspended" });
    await expect(manager.waitCloudConnected(lease, 1000, { stoppedIsError: true })).rejects.toThrow("cloud_workspace_stopped");
    const waiting = manager.waitCloudConnected(lease, 1000);
    connection.emit(connected);
    await expect(waiting).resolves.toBe(connection.client);
  });
});

describe("waiting for a workspace that is slow to start", () => {
  const MINUTE = 60_000;
  const listed = (starting: boolean, running = false) => manager.noteCloudWorkspaceListed(target("w1"), { running, starting, reachable: true, at: Date.now() });
  /** The wait's outcome so far: "waiting" until it settles. */
  const follow = (wait: Promise<unknown>) => {
    const seen = { outcome: "waiting" };
    wait.then(() => { seen.outcome = "connected"; }, (error: Error) => { seen.outcome = error.message; });
    return seen;
  };
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("goes on past its limit while the list says the machine is starting", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    listed(true);
    const seen = follow(manager.waitCloudConnected(lease, 5 * MINUTE, { whileStarting: true }));
    await vi.advanceTimersByTimeAsync(7 * MINUTE);
    expect(seen.outcome).toBe("waiting");
    opened.get("w1")!.emit(connected);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.outcome).toBe("connected");
  });

  it("gives a machine that has just finished starting a minute to connect, then says it can't be reached", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    listed(true);
    const seen = follow(manager.waitCloudConnected(lease, 5 * MINUTE, { whileStarting: true }));
    // Whenever in the wait it finishes: before the limit is up, or just short of a minute after a look at the list.
    await vi.advanceTimersByTimeAsync(5 * MINUTE + 50_000);
    listed(false, true);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(seen.outcome).toBe("waiting");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen.outcome).toBe("cloud_workspace_unreachable");
  });

  it("gives that minute to one that finished just before the limit, too", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    listed(true);
    const seen = follow(manager.waitCloudConnected(lease, 5 * MINUTE, { whileStarting: true }));
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 10_000);
    listed(false, true);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(seen.outcome).toBe("waiting");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(seen.outcome).toBe("cloud_workspace_unreachable");
  });

  it("stops at fifteen minutes and says the machine is still starting", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    listed(true);
    const seen = follow(manager.waitCloudConnected(lease, 5 * MINUTE, { whileStarting: true }));
    await vi.advanceTimersByTimeAsync(15 * MINUTE - 1000);
    expect(seen.outcome).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1000);
    expect(seen.outcome).toBe("cloud_workspace_still_starting");
  });

  it("keeps its limit when nothing says the machine is starting, or the caller did not ask to go on", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    const plain = follow(manager.waitCloudConnected(lease, 5 * MINUTE, { whileStarting: true }));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(plain.outcome).toBe("cloud_workspace_unreachable");
    listed(true);
    const short = follow(manager.waitCloudConnected(lease, 15_000));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(short.outcome).toBe("cloud_workspace_unreachable");
  });

  describe("when the start fails", () => {
    const failed = (failedStart: string | null, starting = false) =>
      manager.noteCloudWorkspaceListed(target("w1"), { running: false, starting, reachable: true, failedStart, at: Date.now() });
    const wake = async () => {
      const lease = await manager.wakeCloudConnection(target("w1"));
      return { lease, seen: follow(manager.waitCloudConnected(lease, 5 * MINUTE, { whileStarting: true })), woke: () => manager.cloudConnectionInfo("cloud:org:w1").woke };
    };

    it("ends every wait at once, and the wake with it", async () => {
      const { lease, seen, woke } = await wake();
      const terminal = follow(manager.waitCloudConnected(lease, 5 * MINUTE, { whileStarting: true }));
      failed(null, true);
      expect(woke()).toBe(true);
      failed("op-1");
      await vi.advanceTimersByTimeAsync(0);
      expect([seen.outcome, terminal.outcome]).toEqual(Array(2).fill("The cloud workspace did not start. Try again."));
      expect(woke()).toBe(false);
    });

    it("is not taken from a failure the list already had when the wake began", async () => {
      failed("op-old");
      const { seen, woke } = await wake();
      failed("op-old");
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(seen.outcome).toBe("waiting");
      expect(woke()).toBe(true);
      failed("op-new");
      await vi.advanceTimersByTimeAsync(0);
      expect(seen.outcome).toBe("The cloud workspace did not start. Try again.");
    });

    it("is told when the server takes up the same start again and it fails again", async () => {
      failed("op-1");
      const { seen } = await wake();
      failed(null, true);
      failed("op-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(seen.outcome).toBe("The cloud workspace did not start. Try again.");
    });

    it("is over once the machine runs or starts again, whoever started it", async () => {
      const { lease } = await wake();
      failed("op-1");
      listed(false, true);
      opened.get("w1")!.emit(connected);
      const next = follow(manager.waitCloudConnected(lease, 5 * MINUTE, { whileStarting: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(next.outcome).toBe("connected");
    });

    it("is not read from a list asked for before the wake", async () => {
      const before = Date.now();
      await vi.advanceTimersByTimeAsync(1000);
      const { seen, woke } = await wake();
      manager.noteCloudWorkspaceListed(target("w1"), { running: false, starting: false, reachable: true, failedStart: "op-elsewhere", at: before });
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(seen.outcome).toBe("waiting");
      expect(woke()).toBe(true);
    });

    it("is told with the server's code when the start is refused, and is not asked for again", async () => {
      const { seen, woke, lease } = await wake();
      const connection = opened.get("w1")!;
      connection.emit({ state: "reconnecting", attempt: 1, reason: "network unreachable", retryInMs: 500 });
      await vi.advanceTimersByTimeAsync(0);
      expect(seen.outcome).toBe("waiting");
      const caught = manager.waitCloudConnected(lease, 5 * MINUTE, { whileStarting: true }).catch((error: unknown) => error);
      connection.emit({ state: "reconnecting", attempt: 2, reason: "COMPUTE_QUOTA_EXCEEDED", retryInMs: 500 });
      expect(await caught).toMatchObject({ refused: "COMPUTE_QUOTA_EXCEEDED" });
      expect(woke()).toBe(false);
      expect(connection.activate).toHaveBeenLastCalledWith("connect");
    });

    it("leaves the next wake a clean start, and one that only connects alone", async () => {
      await wake();
      failed("op-1");
      const again = await wake();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(again.seen.outcome).toBe("waiting");
      expect(again.woke()).toBe(true);
      const other = await manager.retainCloudConnection(target("w2"));
      const looking = follow(manager.waitCloudConnected(other, 5 * MINUTE));
      manager.noteCloudWorkspaceListed(target("w2"), { running: false, starting: false, reachable: true, failedStart: "op-9", at: Date.now() });
      await vi.advanceTimersByTimeAsync(0);
      expect(looking.outcome).toBe("waiting");
    });
  });

  it("ends when the person stops waiting", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    listed(true);
    const stop = new AbortController();
    const seen = follow(manager.waitCloudConnected(lease, 5 * MINUTE, { whileStarting: true, signal: stop.signal }));
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.outcome).toBe("cloud_wait_stopped");
    await expect(manager.waitCloudConnected(lease, MINUTE, { signal: stop.signal })).rejects.toThrow("cloud_wait_stopped");
  });
});

describe("every organization live (CS-18)", () => {
  it("holds sessions from two organizations open at the same time", async () => {
    const a = await manager.retainCloudConnection({ orgId: "org-a", workspaceId: "wa" });
    const b = await manager.retainCloudConnection({ orgId: "org-b", workspaceId: "wb" });
    opened.get("wa")!.emit(connected);
    opened.get("wb")!.emit(connected);
    expect(mocks.workspaceConnection).toHaveBeenCalledWith({ kind: "cloud", organizationId: "org-a", workspaceId: "wa" }, "connect");
    expect(mocks.workspaceConnection).toHaveBeenCalledWith({ kind: "cloud", organizationId: "org-b", workspaceId: "wb" }, "connect");
    expect(manager.liveCloudConnections().sort()).toEqual(["cloud:org-a:wa", "cloud:org-b:wb"]);
    expect(manager.cloudConnectionInfo("cloud:org-a:wa").state).toBe("connected");
    expect(manager.cloudConnectionInfo("cloud:org-b:wb").state).toBe("connected");
    a.release();
    b.release();
  });

  it("leaving an organization closes only its connections", async () => {
    await manager.retainCloudConnection({ orgId: "org-a", workspaceId: "wa" });
    await manager.retainCloudConnection({ orgId: "org-b", workspaceId: "wb" });
    manager.closeCloudConnectionsIn("org-b");
    expect(opened.get("wb")!.close).toHaveBeenCalled();
    expect(opened.get("wa")!.close).not.toHaveBeenCalled();
    expect(manager.liveCloudConnections()).toEqual(["cloud:org-a:wa"]);
  });
});

// Found in a live two-user test: the owner stopped the workspace with its
// session open, someone else woke it, and the owner's pane stayed on a dead
// client ("RPC transport unavailable") until the app was restarted.
describe("a workspace that stops and comes back", () => {
  /** Every attach is a new native connection, as in the app; closing one ends it. */
  let attached: ReturnType<typeof fakeConnection>[];
  let now: number;
  const key = "cloud:org:w1";
  const flush = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  const activations = (connection: ReturnType<typeof fakeConnection>, level: string) => (connection.activate.mock.calls as unknown[][]).filter((call) => call[0] === level).length;
  const wakes = () => mocks.workspaceConnection.mock.calls.filter((call) => call[1] === "wake").length + attached.reduce((sum, connection) => sum + activations(connection, "wake"), 0);
  /** The parked transport cannot be told to open again: the manager attaches anew instead. */
  const refuseFollow = (connection: ReturnType<typeof fakeConnection>) => connection.activate.mockRejectedValue(new Error("cloud_remote_not_found"));

  beforeEach(() => {
    vi.useFakeTimers();
    attached = [];
    now = 1_000;
    manager.setCloudConnectionClock(() => now);
    mocks.workspaceConnection.mockReset().mockImplementation(async (connectionTarget: { workspaceId: string }) => {
      const connection = fakeConnection(connectionTarget.workspaceId);
      attached.push(connection);
      return connection;
    });
  });

  /** Held and connected, then stopped: the list said so, and the transport parked. */
  async function heldThenStopped() {
    const lease = await manager.retainCloudConnection(target("w1"));
    attached[0]!.emit(connected);
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: false, at: now });
    now += 100;
    attached[0]!.emit({ state: "suspended" });
    await flush();
    return lease;
  }

  // #1288: tearing the parked connection down blanked every view of it and
  // ran a whole new attach; its own supervisor opens again on the same one.
  it("tells a held parked connection to open again with connect when a newer list says it runs, without a teardown, and never wakes", async () => {
    const undo = vi.fn();
    const seen = vi.fn(() => undo);
    const stop = manager.onCloudConnected(seen);
    const lease = await heldThenStopped();
    expect(lease.state()).toEqual({ state: "suspended" });
    mocks.detachCloudTerminals.mockClear();

    // Someone else woke it: a list asked for after the transport parked says it runs.
    now += 5_000;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    await flush();
    expect(attached).toHaveLength(1);
    expect(attached[0]!.close).not.toHaveBeenCalled();
    expect(attached[0]!.activate).toHaveBeenCalledTimes(1);
    expect(attached[0]!.activate).toHaveBeenCalledWith("connect");
    expect(mocks.detachCloudTerminals).not.toHaveBeenCalled();
    expect(lease.current()).toBe(attached[0]);
    expect(manager.cloudConnectionInfo(key)).toMatchObject({ reattaching: false, refs: 1, woke: false });
    // Later lists while it opens ask nothing more of it.
    attached[0]!.emit({ state: "opening" });
    now += 10;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    await flush(60_000);
    expect(attached[0]!.activate).toHaveBeenCalledTimes(1);

    attached[0]!.emit({ ...connected, runtimeGeneration: 2 });
    expect(lease.state()).toMatchObject({ state: "connected", runtimeGeneration: 2 });
    expect(manager.cloudConnectionInfo(key)).toMatchObject({ state: "connected", reattaching: false, connects: 2 });
    expect(manager.connectedCloudClient(key)).toBe(attached[0]!.client);
    expect(seen).toHaveBeenCalledTimes(2);
    expect(wakes()).toBe(0);
    lease.release();
    stop();
  });

  // #1582: a workspace whose machine is gone parks its transport as unavailable; nothing is retried until the list says it runs.
  it("keeps an unavailable connection parked, ends a wait on it, and opens it again with connect once a newer list says it runs", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    manager.noteCloudWorkspaceListed(target("w1"), { running: false, at: now });
    now += 100;
    attached[0]!.emit({ state: "unavailable", reason: "attention-required" });
    await flush();
    expect(lease.state()).toEqual({ state: "unavailable", reason: "attention-required" });
    await expect(manager.waitCloudConnected(lease, 60_000)).rejects.toThrow("cloud_workspace_not_reachable");

    // Lists that still say it needs attention ask nothing of it, however long it stays so.
    for (let i = 0; i < 5; i++) {
      now += 30_000;
      manager.noteCloudWorkspaceListed(target("w1"), { running: false, reachable: false, at: now });
      await flush(30_000);
    }
    expect(attached).toHaveLength(1);
    expect(attached[0]!.activate).not.toHaveBeenCalled();

    // Repaired: a newer list says it runs, and the same transport opens again.
    now += 1_000;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    await flush();
    expect(attached).toHaveLength(1);
    expect(attached[0]!.activate).toHaveBeenCalledTimes(1);
    expect(attached[0]!.activate).toHaveBeenCalledWith("connect");
    expect(wakes()).toBe(0);
    lease.release();
  });

  // #1582 review: repaired into stopped, not running. The parked connection opens again, finds it stopped, and parks there.
  it("opens an unavailable connection again with connect once a newer list says it is stopped or coming up, not only running", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    now += 100;
    attached[0]!.emit({ state: "unavailable", reason: "attention-required" });
    await flush();
    // A list from before the park says nothing.
    manager.noteCloudWorkspaceListed(target("w1"), { running: false, reachable: true, at: now - 50 });
    await flush(60_000);
    expect(attached[0]!.activate).not.toHaveBeenCalled();

    now += 30_000;
    manager.noteCloudWorkspaceListed(target("w1"), { running: false, reachable: true, at: now });
    await flush();
    expect(attached).toHaveLength(1);
    expect(attached[0]!.activate).toHaveBeenCalledTimes(1);
    expect(attached[0]!.activate).toHaveBeenCalledWith("connect");

    // Its supervisor finds the workspace stopped and parks there: more lists of a stopped workspace ask nothing more of it.
    attached[0]!.emit({ state: "opening" });
    attached[0]!.emit({ state: "suspended" });
    for (let i = 0; i < 3; i++) {
      now += 30_000;
      manager.noteCloudWorkspaceListed(target("w1"), { running: false, reachable: true, at: now });
      await flush(30_000);
    }
    expect(attached[0]!.activate).toHaveBeenCalledTimes(1);
    expect(lease.state()).toEqual({ state: "suspended" });
    expect(wakes()).toBe(0);
    lease.release();
  });

  it("attaches a held connection fresh with connect when its transport cannot open again, and never wakes", async () => {
    const undo = vi.fn();
    const seen = vi.fn(() => undo);
    const stop = manager.onCloudConnected(seen);
    const lease = await heldThenStopped();
    refuseFollow(attached[0]!);

    now += 5_000;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    await flush();
    expect(attached).toHaveLength(2);
    expect(attached[0]!.close).toHaveBeenCalledTimes(1);
    expect(mocks.workspaceConnection.mock.calls.map((call) => call[1])).toEqual(["connect", "connect"]);
    expect(mocks.detachCloudTerminals).toHaveBeenCalledWith(key);
    // The lease follows to the new connection, which is not live yet.
    expect(lease.current()).toBe(attached[1]);
    expect(lease.state().state).toBe("connecting");
    expect(manager.cloudConnectionInfo(key)).toMatchObject({ reattaching: true, refs: 1, woke: false });
    expect(manager.connectedCloudClient(key)).toBeNull();

    attached[1]!.emit({ ...connected, runtimeGeneration: 2 });
    expect(lease.state()).toMatchObject({ state: "connected", runtimeGeneration: 2 });
    expect(manager.cloudConnectionInfo(key)).toMatchObject({ state: "connected", reattaching: false, connects: 2 });
    expect(manager.connectedCloudClient(key)).toBe(attached[1]!.client);
    // Whoever follows connections reads everything again from the new client.
    expect(seen).toHaveBeenCalledTimes(2);
    expect(seen).toHaveBeenLastCalledWith(target("w1"), attached[1]!.client);
    expect(wakes()).toBe(0);
    lease.release();
    stop();
  });

  it("does nothing on a list that was asked for before the transport parked", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    attached[0]!.emit(connected);
    const asked = now;
    now += 100;
    // Stopped by someone else: this desktop's list still says ready.
    attached[0]!.emit({ state: "suspended" });
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: asked });
    await flush(60_000);
    expect(attached).toHaveLength(1);
    expect(lease.state()).toEqual({ state: "suspended" });
    lease.release();
  });

  /** Connected, then a list says the machine is down, then a later one says it runs: the transport never dropped. */
  async function connectedThroughAStop() {
    const lease = await manager.retainCloudConnection(target("w1"));
    attached[0]!.emit(connected);
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: false, at: now });
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    return lease;
  }

  it("never tears down a connection that still answers (a stop that failed or was cancelled)", async () => {
    const lease = await connectedThroughAStop();
    await flush(manager.PROBE_WITHIN_MS * 2);
    expect(attached[0]!.client.call).toHaveBeenCalledTimes(1);
    expect(attached[0]!.client.call).toHaveBeenCalledWith("session.tabs");
    expect(attached).toHaveLength(1);
    expect(attached[0]!.close).not.toHaveBeenCalled();
    expect(lease.current()).toBe(attached[0]);
    expect(lease.state().state).toBe("connected");
    expect(manager.cloudConnectionInfo(key)).toMatchObject({ state: "connected", reattaching: false, connects: 1 });
    // It answered after the stop: later lists do not ask again.
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    await flush(manager.PROBE_WITHIN_MS * 2);
    expect(attached[0]!.client.call).toHaveBeenCalledTimes(1);
    expect(attached).toHaveLength(1);
    lease.release();
  });

  it("takes the runtime's own refusal as an answer", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    attached[0]!.client.call.mockRejectedValue(new WorkspaceRpcError("forbidden", "not shared", "session.tabs"));
    attached[0]!.emit(connected);
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: false, at: now });
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    await flush(manager.PROBE_WITHIN_MS * 2);
    expect(attached).toHaveLength(1);
    expect(lease.current()).toBe(attached[0]);
    lease.release();
  });

  it("replaces a connection that reads connected but whose transport refuses the frame", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    attached[0]!.client.call.mockRejectedValue(new Error("RPC transport unavailable: session.tabs"));
    attached[0]!.emit(connected);
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: false, at: now });
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    await flush();
    expect(attached).toHaveLength(2);
    expect(attached[0]!.close).toHaveBeenCalledTimes(1);
    expect(lease.current()).toBe(attached[1]);
    expect(wakes()).toBe(0);
    lease.release();
  });

  it("replaces a connection that reads connected but never answers, only after the wait", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    attached[0]!.client.call.mockImplementation(() => new Promise(() => undefined));
    attached[0]!.emit(connected);
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: false, at: now });
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    // Asked once, however many lists arrive while it waits.
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now + 1 });
    await flush(manager.PROBE_WITHIN_MS - 100);
    expect(attached).toHaveLength(1);
    expect(attached[0]!.client.call).toHaveBeenCalledTimes(1);
    await flush(200);
    expect(attached).toHaveLength(2);
    expect(lease.current()).toBe(attached[1]);
    expect(wakes()).toBe(0);
    lease.release();
  });

  it("follows one client through a new runtime generation without attaching again", async () => {
    const undo = vi.fn();
    const seen = vi.fn(() => undo);
    const stop = manager.onCloudConnected(seen);
    const lease = await manager.retainCloudConnection(target("w1"));
    attached[0]!.emit({ ...connected, runtimeGeneration: 1 });
    // The supervisor's own reconnect: the relay closed the old generation's socket and it attached to the new one.
    attached[0]!.emit({ state: "reconnecting", attempt: 1, reason: "4101 stale generation", retryInMs: 250 });
    expect(lease.state().state).toBe("reconnecting");
    attached[0]!.emit({ ...connected, runtimeGeneration: 2 });
    await flush(60_000);
    expect(attached).toHaveLength(1);
    expect(attached[0]!.close).not.toHaveBeenCalled();
    expect(lease.current()).toBe(attached[0]);
    expect(lease.state()).toMatchObject({ state: "connected", runtimeGeneration: 2 });
    // Every connect is counted, so a view reads and subscribes again on the new generation.
    expect(manager.cloudConnectionInfo(key).connects).toBe(2);
    expect(seen).toHaveBeenCalledTimes(2);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(wakes()).toBe(0);
    lease.release();
    stop();
  });

  it("tries an attach that is refused again, backing off, and connects once it goes through", async () => {
    const lease = await heldThenStopped();
    refuseFollow(attached[0]!);
    let refuse = 2;
    mocks.workspaceConnection.mockImplementation(async (connectionTarget: { workspaceId: string }) => {
      if (refuse-- > 0) throw new Error("cloud_workspace_network_unavailable");
      const connection = fakeConnection(connectionTarget.workspaceId);
      attached.push(connection);
      return connection;
    });
    const attempts = () => mocks.workspaceConnection.mock.calls.length;
    now += 10;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    await flush();
    // The first try was refused: the lease has no connection, and never reads connected.
    expect(attempts()).toBe(2);
    expect(attached[0]!.close).toHaveBeenCalledTimes(1);
    expect(lease.current()).toBeNull();
    expect(lease.state()).toEqual({ state: "idle" });
    expect(manager.cloudConnectionInfo(key)).toMatchObject({ reattaching: true, refs: 1 });
    // The clock the backoff reads moves with the timers.
    const pass = async (ms: number) => {
      now += ms;
      await flush(ms);
    };
    await pass(manager.REATTACH_FIRST_MS - 100);
    expect(attempts()).toBe(2);
    await pass(200);
    expect(attempts()).toBe(3);
    await pass(manager.REATTACH_FIRST_MS * 2 - 300);
    expect(attempts()).toBe(3);
    await pass(400);
    expect(attempts()).toBe(4);
    expect(lease.current()).toBe(attached[1]);
    attached[1]!.emit(connected);
    expect(lease.state().state).toBe("connected");
    expect(mocks.workspaceConnection.mock.calls.every((call) => call[1] === "connect")).toBe(true);
    expect(wakes()).toBe(0);
    lease.release();
  });

  it("a wait follows the lease to the new connection, and ends at once when it is closed for good", async () => {
    const lease = await heldThenStopped();
    refuseFollow(attached[0]!);
    const waiting = manager.waitCloudConnected(lease, 60_000);
    now += 10;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    await flush();
    attached[1]!.emit(connected);
    // The client of now, not the one the lease was taken with.
    await expect(waiting).resolves.toBe(attached[1]!.client);
    expect(lease.client).toBe(attached[0]!.client);

    attached[1]!.emit({ state: "reconnecting", attempt: 1, reason: "dropped", retryInMs: 250 });
    const closed = manager.waitCloudConnected(lease, 60_000);
    const failed = expect(closed).rejects.toThrow("cloud_connection_closed");
    manager.closeCloudConnection(target("w1"));
    await failed;
    await expect(manager.waitCloudConnected(lease, 60_000)).rejects.toThrow("cloud_connection_closed");
  });

  it("leaves alone a connection made after the stop (this desktop woke it)", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: false, at: now });
    attached[0]!.emit({ state: "waitingForRuntime" });
    now += 100;
    attached[0]!.emit(connected);
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    await flush(60_000);
    expect(attached).toHaveLength(1);
    expect(lease.state().state).toBe("connected");
    lease.release();
  });

  it("backs off while an open keeps ending stopped, and only tries again on a newer list", async () => {
    const lease = await heldThenStopped();
    const follows = () => activations(attached[0]!, "connect");
    const relist = () => {
      now += 10;
      manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    };
    relist();
    await flush();
    expect(follows()).toBe(1);
    // Its open finds it stopped as well.
    attached[0]!.emit({ state: "opening" });
    now += 10;
    attached[0]!.emit({ state: "suspended" });
    await flush(manager.REATTACH_MAX_MS);
    expect(follows()).toBe(1);
    relist();
    await flush(manager.REATTACH_FIRST_MS - 100);
    expect(follows()).toBe(1);
    await flush(200);
    expect(follows()).toBe(2);
    attached[0]!.emit({ state: "opening" });
    now += 10;
    attached[0]!.emit({ state: "suspended" });
    relist();
    await flush(manager.REATTACH_FIRST_MS * 2 - 100);
    expect(follows()).toBe(2);
    await flush(200);
    expect(follows()).toBe(3);
    expect(attached).toHaveLength(1);
    expect(wakes()).toBe(0);
    lease.release();
  });

  // #1288: a list that says the machine is coming up (provisioned or resumed) is not a stop.
  it("never probes a connection made while the list said the machine was still coming up", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    attached[0]!.emit(connected);
    now += 100;
    // The list lags the runtime: still provisioning, though the runtime already answered.
    manager.noteCloudWorkspaceListed(target("w1"), { running: false, starting: true, at: now });
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    await flush(manager.PROBE_WITHIN_MS * 2);
    expect(attached[0]!.client.call).not.toHaveBeenCalled();
    expect(attached).toHaveLength(1);
    expect(lease.state().state).toBe("connected");
    lease.release();
  });

  it("closes a parked connection nobody holds, so the next lease attaches fresh", async () => {
    const lease = await heldThenStopped();
    lease.release();
    now += 1_000;
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    await flush();
    expect(attached[0]!.close).toHaveBeenCalledTimes(1);
    expect(attached).toHaveLength(1);
    expect(manager.liveCloudConnections()).toEqual([]);
    const again = await manager.retainCloudConnection(target("w1"));
    expect(again.current()).toBe(attached[1]);
    again.release();
  });

  it("forgets the wake that started it once the list says it stopped: the next action wakes anew", async () => {
    const lease = await manager.wakeCloudConnection(target("w1"));
    attached[0]!.emit(connected);
    manager.noteCloudWorkspaceListed(target("w1"), { running: true, at: now });
    expect(manager.cloudConnectionInfo(key).woke).toBe(true);
    now += 100;
    manager.noteCloudWorkspaceListed(target("w1"), { running: false, at: now });
    expect(manager.cloudConnectionInfo(key).woke).toBe(false);
    const again = await manager.wakeCloudConnection(target("w1"));
    expect(attached[0]!.activate).toHaveBeenCalledTimes(1);
    expect(attached[0]!.activate).toHaveBeenCalledWith("wake");
    lease.release();
    again.release();
  });

  it("a lease never reads connected once its connection was closed for good", async () => {
    const lease = await manager.retainCloudConnection(target("w1"));
    attached[0]!.emit(connected);
    expect(lease.state().state).toBe("connected");
    manager.closeCloudConnection(target("w1"));
    expect(lease.current()).toBeNull();
    expect(lease.state()).toEqual({ state: "idle" });
    // Another surface's later connection is not this lease's.
    const other = await manager.retainCloudConnection(target("w1"));
    attached[1]!.emit(connected);
    expect(lease.current()).toBeNull();
    expect(lease.state()).toEqual({ state: "idle" });
    other.release();
  });
});
