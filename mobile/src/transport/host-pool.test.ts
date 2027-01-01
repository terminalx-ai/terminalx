import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostApi, SessionSummary } from "../data/host-api";
import type { AccountHost } from "../pairing/account-client";
import type { HostCredential, StoredHost } from "../store/hosts";
import type { ConnectionStage } from "./connection";
import {
  clampMaxSecondaryHosts,
  DEFAULT_MAX_SECONDARY_HOSTS,
  HostConnectionPool,
  MAX_SECONDARY_HOSTS_LIMIT,
  selectSecondaryHosts,
  type PoolableConnection,
} from "./host-pool";
import type { RelayEvent } from "./relay-client";

vi.mock("expo-crypto", () => ({ randomUUID: () => "pool-client-id" }));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined),
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
}));

function makeHost(id: string, overrides: Partial<StoredHost> = {}): StoredHost {
  return {
    id,
    label: `Host ${id}`,
    hostName: `Mac ${id}`,
    publicKeyB64: `pk-${id}`,
    endpoint: `ws://192.168.1.${id.replace(/\D/g, "") || "10"}:4321`,
    lastConnectedAt: 1_000,
    provenance: { kind: "explicit" },
    ...overrides,
  };
}

function makeCredential(id: string): HostCredential {
  return { v: 1, deviceToken: `token-${id}` };
}

function makeAccountHost(host: StoredHost, reachability: AccountHost["reachability"]): AccountHost {
  // accountHostIdentityMatches derives hostId from publicKeyB64; we keep simple mock via helper below
  return {
    hostId: host.id,
    displayName: host.hostName ?? host.label,
    platform: "darwin",
    hostPublicKeyB64: host.publicKeyB64,
    capabilities: [],
    reachability,
    lastSeenAt: "2026-12-11T17:00:00Z",
  } as unknown as AccountHost;
}

function makeSession(id: string, title = `Session ${id}`): SessionSummary {
  return {
    id,
    title,
    project: "terminalx",
    worktree: `wt-${id}`,
    modified: "2026-12-11T17:00:00Z",
    tabs: [{ id: `tab-${id}`, harness: "claude", status: "idle" }],
  };
}

class FakePoolConnection implements PoolableConnection {
  readonly started: { host: StoredHost; credential: HostCredential }[] = [];
  readonly stoppedReasons: string[] = [];
  readonly subscribedMethods: string[] = [];
  readonly requestedMethods: string[] = [];
  backgroundCalls = 0;
  foregroundCalls = 0;
  restartCalls = 0;
  networkChanges = 0;

  private stageListeners = new Set<(stage: ConnectionStage, attempt: number) => void>();
  private eventListeners = new Set<(event: RelayEvent) => void>();
  private connectedListeners = new Set<(kind: "new" | "resumed") => void>();
  private streamListeners = new Map<string, Set<(result: unknown) => void>>();
  private currentTransport: "direct" | "relay" | null = null;
  private summaries: SessionSummary[] = [];
  private version = "v1";

  setSummaries(sessions: SessionSummary[], version = "v1"): void {
    this.summaries = sessions;
    this.version = version;
  }

  start(host: StoredHost, credential: HostCredential): void {
    this.started.push({ host, credential });
  }

  stop(reason = "stopped"): void {
    this.stoppedReasons.push(reason);
    this.currentTransport = null;
    this.emitStage("idle", 0);
  }

  restart(): void {
    this.restartCalls += 1;
  }

  background(): void {
    this.backgroundCalls += 1;
  }

  foreground(): boolean {
    this.foregroundCalls += 1;
    return true;
  }

  networkChanged(): void {
    this.networkChanges += 1;
  }

  transport(): "direct" | "relay" | null {
    return this.currentTransport;
  }

  onStage(listener: (stage: ConnectionStage, attempt: number) => void): () => void {
    this.stageListeners.add(listener);
    return () => this.stageListeners.delete(listener);
  }

  onEvent(listener: (event: RelayEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onConnected(listener: (kind: "new" | "resumed") => void): () => void {
    this.connectedListeners.add(listener);
    return () => this.connectedListeners.delete(listener);
  }

  subscribe(method: string, _params: unknown, listener: (result: unknown) => void): () => void {
    this.subscribedMethods.push(method);
    const set = this.streamListeners.get(method) ?? new Set();
    set.add(listener);
    this.streamListeners.set(method, set);
    return () => {
      set.delete(listener);
    };
  }

  async request<T>(method: string, params?: unknown): Promise<{ ok: true; value: T } | { ok: false; refusal: { code: string; message: string } }> {
    this.requestedMethods.push(method);
    if (method === "sync.capabilities") {
      return { ok: true, value: { conditionalLists: 1, multiMachineTransfer: 1 } as unknown as T };
    }
    if (method === "sessions.summaries") {
      const reqVersion = (params as { version?: string } | undefined)?.version;
      if (reqVersion && reqVersion === this.version) {
        return { ok: true, value: { notModified: true, version: this.version } as unknown as T };
      }
      return { ok: true, value: { sessions: this.summaries, version: this.version } as unknown as T };
    }
    return { ok: false, refusal: { code: "unavailable", message: `Unsupported ${method}` } };
  }

  async reassemblesFragments(): Promise<boolean> {
    return true;
  }

  async awaitConnected(): Promise<boolean> {
    return this.currentTransport !== null;
  }

  emitStage(stage: ConnectionStage, attempt = 0): void {
    if (stage === "connected") this.currentTransport = "direct";
    for (const listener of [...this.stageListeners]) listener(stage, attempt);
  }

  emitEvent(method: string, params?: unknown): void {
    for (const listener of [...this.eventListeners]) listener({ method, params } as RelayEvent);
  }

  emitStream(method: string, payload: unknown): void {
    for (const listener of [...(this.streamListeners.get(method) ?? [])]) listener(payload);
  }

  emitConnected(kind: "new" | "resumed"): void {
    for (const listener of [...this.connectedListeners]) listener(kind);
  }
}

describe("HostConnectionPool helpers", () => {
  it("clamps maxSecondaryHosts safely", () => {
    expect(clampMaxSecondaryHosts(undefined)).toBe(DEFAULT_MAX_SECONDARY_HOSTS);
    expect(clampMaxSecondaryHosts(Number.NaN)).toBe(DEFAULT_MAX_SECONDARY_HOSTS);
    expect(clampMaxSecondaryHosts(-5)).toBe(0);
    expect(clampMaxSecondaryHosts(2.9)).toBe(2);
    expect(clampMaxSecondaryHosts(99)).toBe(MAX_SECONDARY_HOSTS_LIMIT);
  });

  it("selects up to maxSecondaryHosts eligible hosts, skipping foreground and held hosts", () => {
    const hosts = [
      makeHost("fg", { lastConnectedAt: 9_000 }),
      makeHost("h1", { lastConnectedAt: 5_000 }),
      makeHost("h2", { lastConnectedAt: 8_000 }),
      makeHost("h3", { lastConnectedAt: 7_000, disconnectedOnMacAt: 1234 }),
      makeHost("h4", { lastConnectedAt: 6_000 }),
      makeHost("h5", { lastConnectedAt: 4_000 }),
      makeHost("h6", { lastConnectedAt: 3_000 }),
    ];

    const selected = selectSecondaryHosts(hosts, [], "fg", 4);
    expect(selected.map((h) => h.id)).toEqual(["h2", "h4", "h1", "h5"]);
    expect(selected.some((h) => h.id === "fg")).toBe(false);
    expect(selected.some((h) => h.id === "h3")).toBe(false);
  });
});

describe("HostConnectionPool", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("caps secondary connections at maxSecondaryHosts and uses lightweight subscriptions only", async () => {
    vi.useFakeTimers();
    const connections = new Map<string, FakePoolConnection>();
    const notifications: unknown[] = [];

    const pool = new HostConnectionPool({
      maxSecondaryHosts: 2,
      coalesceMs: 100,
      secondaryPollMs: 0,
      createConnection: (host) => {
        const conn = new FakePoolConnection();
        conn.setSummaries([makeSession(`s-${host.id}`)], `v-${host.id}`);
        connections.set(host.id, conn);
        return conn;
      },
      loadCredential: async (hostId) => makeCredential(hostId),
      onSecondaryNotification: (payload) => notifications.push(payload),
    });

    const hosts = [
      makeHost("fg", { lastConnectedAt: 10_000 }),
      makeHost("s1", { lastConnectedAt: 9_000 }),
      makeHost("s2", { lastConnectedAt: 8_000 }),
      makeHost("s3", { lastConnectedAt: 7_000 }),
    ];

    pool.syncHosts({ hosts, foregroundHostId: "fg" });
    await vi.runAllTimersAsync();

    expect(pool.getSnapshot().foregroundHostId).toBe("fg");
    expect(pool.getSnapshot().secondaryCount).toBe(2);
    expect(pool.getSnapshot().orderedHostIds).toEqual(["fg", "s1", "s2"]);
    expect(connections.has("s3")).toBe(false);

    // Connect secondary hosts and verify lightweight-only RPCs/streams
    connections.get("s1")!.emitStage("connected");
    connections.get("s2")!.emitStage("connected");
    await vi.advanceTimersByTimeAsync(200);

    const s1Conn = connections.get("s1")!;
    expect(s1Conn.subscribedMethods).toEqual(["notifications.subscribe"]);
    expect(s1Conn.subscribedMethods).not.toContain("session.subscribe");
    expect(s1Conn.subscribedMethods).not.toContain("terminal.subscribe");
    expect(s1Conn.requestedMethods).toContain("sessions.summaries");
    expect(s1Conn.requestedMethods).not.toContain("sync.prefetch");

    const snap = pool.getSnapshot();
    expect(snap.hosts.s1.lightweight).toBe(true);
    expect(snap.hosts.s1.sessions.map((s) => s.id)).toEqual(["s-s1"]);
    expect(snap.hosts.s2.sessions.map((s) => s.id)).toEqual(["s-s2"]);

    // Verify notification delivery from secondary host
    s1Conn.emitStream("notifications.subscribe", { event: { seq: 1, title: "Done" } });
    expect(notifications).toEqual([{ hostId: "s1", event: { seq: 1, title: "Done" } }]);

    pool.dispose();
  });

  it("coalesces burst sessions.changed updates from secondary hosts", async () => {
    vi.useFakeTimers();
    const connections = new Map<string, FakePoolConnection>();

    const pool = new HostConnectionPool({
      maxSecondaryHosts: 4,
      coalesceMs: 250,
      secondaryPollMs: 0,
      createConnection: (host) => {
        const conn = new FakePoolConnection();
        conn.setSummaries([makeSession("initial")], "v1");
        connections.set(host.id, conn);
        return conn;
      },
      loadCredential: async (hostId) => makeCredential(hostId),
    });

    pool.syncHosts({
      hosts: [makeHost("fg"), makeHost("sec")],
      foregroundHostId: "fg",
    });
    await vi.advanceTimersByTimeAsync(50);

    const sec = connections.get("sec")!;
    sec.emitStage("connected");
    await vi.advanceTimersByTimeAsync(300);

    const callsBeforeBurst = sec.requestedMethods.filter((m) => m === "sessions.summaries").length;
    sec.setSummaries([makeSession("initial"), makeSession("updated")], "v2");

    // Fire 5 rapid sessions.changed events within the 250ms coalesce window
    for (let i = 0; i < 5; i++) {
      sec.emitEvent("sessions.changed");
    }
    await vi.advanceTimersByTimeAsync(249);
    expect(sec.requestedMethods.filter((m) => m === "sessions.summaries").length).toBe(callsBeforeBurst);

    await vi.advanceTimersByTimeAsync(300);
    expect(sec.requestedMethods.filter((m) => m === "sessions.summaries").length).toBe(callsBeforeBurst + 1);
    expect(pool.getSnapshot().hosts.sec.sessions.map((s) => s.id)).toEqual(["initial", "updated"]);

    pool.dispose();
  });

  it("tells that a list was read on a new connection also when nothing in it changed, and cures a failed read", async () => {
    vi.useFakeTimers();
    const conn = new FakePoolConnection();
    conn.setSummaries([makeSession("a")], "v1");
    const pool = new HostConnectionPool({ maxSecondaryHosts: 4, coalesceMs: 250, secondaryPollMs: 0, createConnection: () => conn, loadCredential: async (hostId) => makeCredential(hostId) });
    pool.syncHosts({ hosts: [makeHost("fg"), makeHost("sec")], foregroundHostId: "fg" });
    await vi.advanceTimersByTimeAsync(50);
    const sec = () => pool.getSnapshot().hosts.sec;
    conn.emitStage("connected");
    await vi.advanceTimersByTimeAsync(300);
    expect(sec().listed).toBe(true);
    conn.emitStage("reconnecting");
    await vi.advanceTimersByTimeAsync(300);
    expect(sec()).toMatchObject({ listed: false, stage: "reconnecting" });
    // The computer answers "not modified" to the list the phone holds.
    conn.emitStage("connected");
    await vi.advanceTimersByTimeAsync(300);
    expect(sec()).toMatchObject({ listed: true, error: null });
    expect(sec().sessions.map((item) => item.id)).toEqual(["a"]);

    const request = conn.request.bind(conn);
    conn.request = async <T,>(method: string, params?: unknown) => { if (method === "sessions.summaries") throw new Error("timed out"); return request<T>(method, params); };
    await pool.refreshAllSecondaries();
    await vi.advanceTimersByTimeAsync(300);
    expect(sec()).toMatchObject({ listed: false, error: "timed out" });
    // "Look again", with an unchanged list as the answer.
    conn.request = request;
    await pool.refreshAllSecondaries();
    await vi.advanceTimersByTimeAsync(300);
    expect(sec()).toMatchObject({ listed: true, error: null });
    pool.dispose();
  });

  it("counts a new connection also when it was lost and found again before anybody was told, and asks what it offers now", async () => {
    vi.useFakeTimers();
    const conn = new FakePoolConnection();
    const pool = new HostConnectionPool({ maxSecondaryHosts: 4, coalesceMs: 250, secondaryPollMs: 0, createConnection: () => conn, loadCredential: async (hostId) => makeCredential(hostId) });
    pool.syncHosts({ hosts: [makeHost("fg"), makeHost("sec")], foregroundHostId: "fg" });
    await vi.advanceTimersByTimeAsync(50);
    conn.emitStage("connected");
    await vi.advanceTimersByTimeAsync(300);
    const before = pool.getSnapshot().hosts.sec.epoch;
    const seen: string[] = [];
    pool.subscribe(() => { seen.push(pool.getSnapshot().hosts.sec.stage); });
    const offers = vi.fn();
    pool.getApi("sec")!.onFeaturesChanged(offers);
    conn.emitStage("reconnecting");
    conn.emitStage("connected");
    await vi.advanceTimersByTimeAsync(300);
    expect(seen).not.toContain("reconnecting");
    expect(pool.getSnapshot().hosts.sec.epoch).toBe(before + 1);
    expect(offers).toHaveBeenCalledTimes(1);
    conn.emitConnected("resumed");
    await vi.advanceTimersByTimeAsync(300);
    expect(pool.getSnapshot().hosts.sec.epoch).toBe(before + 2);
    pool.dispose();
  });

  it("passes on each answer of another computer, also that nothing changed, and tells when it lets go of one", async () => {
    vi.useFakeTimers();
    const conn = new FakePoolConnection();
    conn.setSummaries([makeSession("a")], "v1");
    const heard: string[] = [];
    const pool = new HostConnectionPool({
      maxSecondaryHosts: 4, coalesceMs: 250, secondaryPollMs: 0, createConnection: () => conn, loadCredential: async (hostId) => makeCredential(hostId),
      onSecondarySessions: ({ host, sessions }) => { heard.push(`${host.id}: ${sessions.map((item) => item.id).join()}`); },
      onSecondaryGone: (hostId) => { heard.push(`${hostId} gone`); },
    });
    pool.syncHosts({ hosts: [makeHost("fg"), makeHost("sec")], foregroundHostId: "fg" });
    await vi.advanceTimersByTimeAsync(50);
    expect(heard).toEqual([]);
    conn.emitStage("connected");
    await vi.advanceTimersByTimeAsync(300);
    await pool.refreshAllSecondaries();
    expect(heard).toEqual(["sec: a", "sec: a"]);
    pool.syncHosts({ hosts: [makeHost("fg")], foregroundHostId: "fg" });
    expect(heard.at(-1)).toBe("sec gone");
    pool.dispose();
  });

  it("pauses secondary connections and polling when backgrounded and resumes on foreground", async () => {
    vi.useFakeTimers();
    const connections = new Map<string, FakePoolConnection>();

    const pool = new HostConnectionPool({
      maxSecondaryHosts: 4,
      coalesceMs: 100,
      secondaryPollMs: 5_000,
      idlePollMs: 15_000,
      createConnection: (host) => {
        const conn = new FakePoolConnection();
        conn.setSummaries([makeSession(`s-${host.id}`)], "v1");
        connections.set(host.id, conn);
        return conn;
      },
      loadCredential: async (hostId) => makeCredential(hostId),
    });

    pool.syncHosts({
      hosts: [makeHost("fg"), makeHost("sec")],
      foregroundHostId: "fg",
    });
    await vi.advanceTimersByTimeAsync(50);

    const sec = connections.get("sec")!;
    sec.emitStage("connected");
    await vi.advanceTimersByTimeAsync(200);

    const countBeforeBg = sec.requestedMethods.filter((m) => m === "sessions.summaries").length;

    // Background the app
    pool.background();
    expect(pool.getSnapshot().appState).toBe("background");
    expect(sec.backgroundCalls).toBe(1);

    // Events & long time passage in background must NOT trigger secondary RPCs
    sec.emitEvent("sessions.changed");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sec.requestedMethods.filter((m) => m === "sessions.summaries").length).toBe(countBeforeBg);

    // Foreground resumes and refreshes summaries
    sec.setSummaries([makeSession("after-resume")], "v2");
    pool.foreground();
    expect(pool.getSnapshot().appState).toBe("active");
    expect(sec.foregroundCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(200);
    expect(sec.requestedMethods.filter((m) => m === "sessions.summaries").length).toBeGreaterThan(countBeforeBg);
    expect(pool.getSnapshot().hosts.sec.sessions.map((s) => s.id)).toEqual(["after-resume"]);

    // Verify idle throttling slows poll interval from 5s to 15s
    pool.setIdle(true);
    const countAtIdle = sec.requestedMethods.filter((m) => m === "sessions.summaries").length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sec.requestedMethods.filter((m) => m === "sessions.summaries").length).toBe(countAtIdle);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(sec.requestedMethods.filter((m) => m === "sessions.summaries").length).toBe(countAtIdle + 1);

    pool.dispose();
  });

  it("supports external foreground connection without stopping it on dispose", async () => {
    vi.useFakeTimers();
    const externalConn = new FakePoolConnection();
    const externalApi = {
      features: vi.fn(async () => ({})),
      summariesWithStatus: vi.fn(async () => ({ notModified: false as const, sessions: [] })),
    } as unknown as HostApi;

    const secondaryConns = new Map<string, FakePoolConnection>();
    const pool = new HostConnectionPool({
      maxSecondaryHosts: 4,
      coalesceMs: 0,
      secondaryPollMs: 0,
      foreground: { connection: externalConn, api: externalApi },
      createConnection: (host) => {
        const conn = new FakePoolConnection();
        secondaryConns.set(host.id, conn);
        return conn;
      },
      loadCredential: async (hostId) => makeCredential(hostId),
    });

    pool.syncHosts({
      hosts: [makeHost("fg"), makeHost("sec")],
      foregroundHostId: "fg",
    });
    await vi.advanceTimersByTimeAsync(50);

    pool.updateForegroundSessions("fg", [makeSession("fg-1")], "connected");
    expect(pool.getSnapshot().hosts.fg.sessions.map((s) => s.id)).toEqual(["fg-1"]);
    expect(pool.getSnapshot().hosts.fg.lightweight).toBe(false);
    expect(pool.getApi("fg")).toBe(externalApi);

    pool.dispose();
    expect(externalConn.stoppedReasons).toEqual([]);
    expect(secondaryConns.get("sec")!.stoppedReasons.length).toBe(1);
  });

  it("reconciles removed hosts by stopping their secondary connections", async () => {
    vi.useFakeTimers();
    const conns = new Map<string, FakePoolConnection>();
    const pool = new HostConnectionPool({
      coalesceMs: 0,
      secondaryPollMs: 0,
      createConnection: (host) => {
        const conn = new FakePoolConnection();
        conns.set(host.id, conn);
        return conn;
      },
      loadCredential: async (hostId) => makeCredential(hostId),
    });

    const fg = makeHost("fg");
    const sec = makeHost("sec");
    pool.syncHosts({ hosts: [fg, sec], foregroundHostId: "fg" });
    await vi.advanceTimersByTimeAsync(20);
    expect(pool.getSnapshot().secondaryCount).toBe(1);

    // Remove sec from hosts
    pool.syncHosts({ hosts: [fg], foregroundHostId: "fg" });
    expect(pool.getSnapshot().secondaryCount).toBe(0);
    expect(conns.get("sec")!.stoppedReasons.length).toBe(1);

    // Unused helper check to ensure types stay valid
    expect(makeAccountHost(fg, "live").reachability).toBe("live");
    pool.dispose();
  });
});
