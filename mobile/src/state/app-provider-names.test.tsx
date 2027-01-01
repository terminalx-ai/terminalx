// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The app's wiring of saved hosts, names, reconnect and unpair, over a fake connection and real storage.
const fake = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  credentialRead: null as null | (() => Promise<string | null>),
  stage: null as null | ((stage: string, attempt: number) => void),
  connected: null as null | ((kind: "new" | "resumed") => void),
  describeHost: vi.fn(),
  summaries: vi.fn(),
  listVersion: vi.fn(),
  rememberList: vi.fn(),
  forgetPairing: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  restart: vi.fn(),
  reportError: vi.fn(),
  network: null as null | ((state: unknown) => void),
  retryNow: vi.fn(),
  paired: null as any,
  session: null as any,
  discover: vi.fn(),
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getAllKeys: async () => [...fake.storage.keys()],
    multiRemove: async (keys: string[]) => { for (const key of keys) fake.storage.delete(key); },
    getItem: async (key: string) => fake.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => void fake.storage.set(key, value),
    removeItem: async (key: string) => void fake.storage.delete(key),
  },
}));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (key: string) => fake.credentialRead ? fake.credentialRead() : fake.storage.get(`secure:${key}`) ?? null,
  setItemAsync: async (key: string, value: string) => void fake.storage.set(`secure:${key}`, value),
  deleteItemAsync: async (key: string) => void fake.storage.delete(`secure:${key}`),
}));
vi.mock("@react-native-community/netinfo", () => ({ default: { addEventListener: (listener: (state: unknown) => void) => { fake.network = listener; return () => undefined; } } }));
vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  Linking: { getInitialURL: async () => null, addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "ios", constants: { interfaceIdiom: "phone" } },
}));
vi.mock("../auth/native", () => ({ beginSignIn: vi.fn(), finishSignIn: vi.fn(), readSession: async () => fake.session, refreshStoredSession: async () => ({ status: "fresh", session: fake.session }), signOut: vi.fn() }));
vi.mock("../auth/protocol", () => ({ isAuthCallbackUrl: () => false }));
vi.mock("../notifications/local", () => ({ handleNotificationEvent: vi.fn(), restoreLocalNotifications: vi.fn() }));
vi.mock("../pairing/account", () => ({ discoverMachines: fake.discover, pairDiscoveredMachine: vi.fn(), signOutPairing: vi.fn() }));
vi.mock("../pairing/errors", () => ({ pairingStep: (_step: string, work: () => unknown) => work() }));
vi.mock("../pairing/parse", async (original) => ({ ...(await original<typeof import("../pairing/parse")>()), parsePairingCodeOrThrow: () => ({}) }));
vi.mock("../pairing/pair", () => ({
  recoverPendingPairing: async () => null,
  pairFromOffer: async ({ label }: { label: string }) => {
    const { savePairedHost } = await import("../store/hosts");
    const host = { ...fake.paired, label };
    await savePairedHost(host, { v: 1, deviceToken: "token" });
    return host;
  },
}));
vi.mock("../transport/connection", () => ({
  HostConnection: class {
    start = fake.start;
    stop = fake.stop;
    restart = fake.restart;
    networkChanged() {}
    onStage(listener: (stage: string, attempt: number) => void) { fake.stage = listener; return () => undefined; }
    onLog() { return () => undefined; }
    onEvent() { return () => undefined; }
    onConnected(listener: (kind: "new" | "resumed") => void) { fake.connected = listener; return () => undefined; }
    note() {}
    reportError = fake.reportError;
    retryNow = fake.retryNow;
    transport() { return null; }
    subscribe() { return () => undefined; }
    foreground() { return false; }
    background() {}
  },
}));
vi.mock("../data/host-api", () => ({
  isSessionSummary: (value: any) => typeof value?.id === "string" && Array.isArray(value.tabs),
  HostApi: class { resetConnection() {}
    describeHost = fake.describeHost;
    forgetPairing = fake.forgetPairing;
    summaries = fake.summaries;
    listVersion = fake.listVersion;
    rememberList = fake.rememberList;
  },
}));

const { AppProvider, useApp } = await import("./AppProvider");
const { hostDisplayName } = await import("../store/host-name");
const { readHosts, savePairedHost, updateStoredHost } = await import("../store/hosts");

const HOST = { id: "host-aaaa1111", label: "Paired Mac", publicKeyB64: "key-a", endpoint: "ws://192.0.2.4:6768", lastConnectedAt: 1, provenance: { kind: "explicit" as const } };
// The provider's current value, kept by an effect (a render must not write outside itself) and read through `app`.
const live: { current: ReturnType<typeof useApp> | null } = { current: null };
const app = new Proxy({} as ReturnType<typeof useApp>, { get: (_target, key) => live.current![key as keyof ReturnType<typeof useApp>] });
function Probe() {
  const value = useApp();
  useEffect(() => { live.current = value; });
  return null;
}
let root: Root;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const connected = async () => { await act(async () => fake.stage!("connected", 0)); await settle(); };
const shown = () => app.hosts.map((host) => hostDisplayName(host));
// A desktop's answer before PRO-359: a name, nothing about a window.
const named = (name: string) => ({ name, hasWindow: null, platform: null });

beforeEach(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  fake.storage.clear();
  fake.credentialRead = null;
  for (const mock of [fake.summaries, fake.listVersion, fake.rememberList, fake.describeHost, fake.forgetPairing, fake.start, fake.stop, fake.restart, fake.reportError, fake.retryNow]) mock.mockReset();
  fake.describeHost.mockResolvedValue(null);
  fake.summaries.mockResolvedValue([]);
  fake.forgetPairing.mockResolvedValue(true);
  fake.paired = HOST;
  fake.session = null;
  fake.discover.mockReset();
  await savePairedHost(HOST, { v: 1, deviceToken: "token" });
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<AppProvider><Probe /></AppProvider>));
  await settle();
});
afterEach(async () => { await act(async () => root.unmount()); });

it("reconnects a saved LAN pairing on launch without an account or another code", () => {
  expect(app.ready).toBe(true);
  expect(app.session).toBeNull();
  expect(app.activeHost?.id).toBe(HOST.id);
  expect(fake.start).toHaveBeenCalledExactlyOnceWith(HOST, { v: 1, deviceToken: "token" });
});

it("restores the most recently connected Mac when more than one is paired", async () => {
  const recent = { ...HOST, id: "host-bbbb2222", publicKeyB64: "key-b", lastConnectedAt: 20 };
  await savePairedHost(recent, { v: 1, deviceToken: "other-token" });
  await act(async () => root.unmount());
  fake.start.mockClear();
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<AppProvider><Probe /></AppProvider>));
  await settle();
  expect(app.activeHost?.id).toBe(recent.id);
  // It is the one in use; the other is connected to after it, because with several machines all of them are shown.
  expect(fake.start.mock.calls[0]).toEqual([recent, { v: 1, deviceToken: "other-token" }]);
});

describe("which machines the phone is connected to", () => {
  const OTHER = { ...HOST, id: "host-bbbb2222", publicKeyB64: "key-b", lastConnectedAt: 20 };
  const launch = async () => {
    await act(async () => root.unmount());
    fake.start.mockClear();
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(<AppProvider><Probe /></AppProvider>));
    await settle();
  };
  const reached = () => [...new Set(fake.start.mock.calls.map(([host]) => host.id))].sort();
  const pooled = () => Object.keys(app.hostPool.getSnapshot().hosts).sort();

  it("shows one machine where there is one, and all of them where there are several", async () => {
    expect(app.dashboardMode).toBe("host");
    await savePairedHost(OTHER, { v: 1, deviceToken: "other-token" });
    await launch();
    expect(app.dashboardMode).toBe("all");
    expect(reached()).toEqual([HOST.id, OTHER.id]);
  });

  it("still shows all machines after a second one is paired, whatever was pressed while there was one", async () => {
    await act(async () => app.setDashboardMode("host"));
    await savePairedHost(OTHER, { v: 1, deviceToken: "other-token" });
    await launch();
    expect(app.dashboardMode).toBe("all");
  });

  it("keeps what the person chose to look at after a restart", async () => {
    await savePairedHost(OTHER, { v: 1, deviceToken: "other-token" });
    await launch();
    await act(async () => app.setDashboardMode("host"));
    await launch();
    expect(app.dashboardMode).toBe("host");
    expect(reached()).toEqual([OTHER.id]);
  });

  it("connects to the others while a screen about every machine is open, and lets them go after the last one closes", async () => {
    await savePairedHost(OTHER, { v: 1, deviceToken: "other-token" });
    await launch();
    await act(async () => app.setDashboardMode("host"));
    expect(pooled()).toEqual([OTHER.id]);
    let first!: () => void; let second!: () => void;
    await act(async () => { first = app.watchMachines(); second = app.watchMachines(); });
    expect(pooled()).toEqual([HOST.id, OTHER.id]);
    await act(async () => { first(); first(); });
    expect(pooled()).toEqual([HOST.id, OTHER.id]);
    await act(async () => second());
    expect(pooled()).toEqual([OTHER.id]);
    expect(app.dashboardMode).toBe("host");
  });

  it("connects to a machine that was forgotten and paired again", async () => {
    await savePairedHost(OTHER, { v: 1, deviceToken: "other-token" });
    await launch();
    await act(async () => app.forgetHost(OTHER.id));
    expect(app.hosts.map(({ id }) => id)).toEqual([HOST.id]);
    fake.paired = OTHER;
    await act(async () => app.pairCode("code"));
    await settle();
    expect(pooled()).toEqual([HOST.id, OTHER.id]);
  });

  it("does not bring back machines the person disconnected until each is chosen again", async () => {
    await savePairedHost(OTHER, { v: 1, deviceToken: "other-token" });
    await launch();
    await act(async () => app.disconnectHost());
    expect(pooled()).toEqual([HOST.id]);
    await act(async () => { await app.connectHost(HOST); });
    await act(async () => app.disconnectHost());
    expect(pooled()).toEqual([]);
    await act(async () => { await app.connectHost(OTHER); });
    expect(pooled()).toEqual([OTHER.id]);
  });
});

// PRO-314: Disconnect on the Mac keeps the pairing; the phone connects again only when the person asks.
it("does not reconnect on launch to a Mac that disconnected this phone, and does once it is chosen", async () => {
  await act(async () => root.unmount());
  fake.storage.clear();
  const held = { ...HOST, disconnectedOnMacAt: 5 };
  await savePairedHost(held, { v: 1, deviceToken: "token" });
  fake.start.mockClear();
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<AppProvider><Probe /></AppProvider>));
  await settle();
  expect(app.ready).toBe(true);
  expect(app.activeHost).toBeNull();
  expect(fake.start).not.toHaveBeenCalled();
  await act(async () => { await app.connectHost(app.hosts[0]!); });
  expect(fake.start).toHaveBeenCalledExactlyOnceWith(held, { v: 1, deviceToken: "token" });
});

it("leaves launch usable when there are no saved Macs or the saved credential is missing", async () => {
  for (const hasHost of [false, true]) {
    await act(async () => root.unmount());
    fake.storage.clear();
    if (hasHost) await savePairedHost(HOST, { v: 1, deviceToken: "token" });
    fake.storage.delete(`secure:terminalx.mobile-relay.credentials.${HOST.id}`);
    fake.start.mockClear();
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(<AppProvider><Probe /></AppProvider>));
    await settle();
    expect(app.ready).toBe(true);
    expect(app.activeHost).toBeNull();
    expect(fake.start).not.toHaveBeenCalled();
    expect(app.error).toBe(hasHost ? "The device credential is unavailable. Pair this computer again." : null);
  }
});

it("does not start a connection after launch is cancelled while reading the credential", async () => {
  await act(async () => root.unmount());
  fake.start.mockClear();
  let resolve!: (credential: string) => void;
  const pending = new Promise<string>((done) => { resolve = done; });
  fake.credentialRead = () => pending;
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<AppProvider><Probe /></AppProvider>));
  await settle();
  await act(async () => root.unmount());
  await act(async () => resolve(JSON.stringify({ v: 1, deviceToken: "token" })));
  expect(fake.start).not.toHaveBeenCalled();
});

it("refreshes the machine row and active host after the connection records a newer timestamp", async () => {
  await act(async () => app.connectHost(app.hosts[0]!));
  // The real transport saves the successful connection before announcing onConnected.
  await updateStoredHost({ ...HOST, lastConnectedAt: 100 });
  await act(async () => fake.connected!("new"));
  await settle();
  expect(app.hosts[0]?.lastConnectedAt).toBe(100);
  expect(app.activeHost?.lastConnectedAt).toBe(100);
  await updateStoredHost({ ...HOST, lastConnectedAt: 200 });
  await act(async () => fake.connected!("new"));
  await settle();
  expect(app.hosts[0]?.lastConnectedAt).toBe(200);
  expect(app.activeHost?.lastConnectedAt).toBe(200);
});

it("gives an entry paired as Paired Mac its real name on the next connection, and follows a rename of the computer", async () => {
  // A label stored by older pairing ("Paired Mac") is not shown for a computer of any system.
  expect(shown()).toEqual(["Paired computer"]);
  fake.describeHost.mockResolvedValue(named("  Paresh’s Mac mini\u0000 "));
  await act(async () => app.connectHost(app.hosts[0]!));
  await connected();
  expect(shown()).toEqual(["Paresh’s Mac mini"]);
  expect(hostDisplayName(app.activeHost!)).toBe("Paresh’s Mac mini");
  // Renamed in System Settings: picked up on the next connection.
  fake.describeHost.mockResolvedValue(named("Studio Mac"));
  await connected();
  expect(shown()).toEqual(["Studio Mac"]);
  expect((await readHosts())[0]!.hostName).toBe("Studio Mac");
});

it("keeps a name typed on the phone through reconnects and a rename of the computer, until it is cleared", async () => {
  fake.describeHost.mockResolvedValue(named("Paresh’s Mac mini"));
  await act(async () => app.connectHost(app.hosts[0]!));
  await connected();
  await act(async () => app.renameHost(HOST.id, "  My desk  "));
  expect(shown()).toEqual(["My desk"]);
  fake.describeHost.mockResolvedValue(named("Renamed Mac"));
  await connected();
  expect(shown()).toEqual(["My desk"]);
  expect(await readHosts()).toMatchObject([{ customName: "My desk", hostName: "Renamed Mac" }]);
  await act(async () => app.renameHost(HOST.id, ""));
  expect(shown()).toEqual(["Renamed Mac"]);
});

it("marks a computer with no TerminalX window as a headless server, and keeps it through reconnects (PRO-359)", async () => {
  fake.describeHost.mockResolvedValue({ name: "build-01", hasWindow: false, platform: "linux" });
  await act(async () => app.connectHost(app.hosts[0]!));
  await connected();
  expect(app.activeHost).toMatchObject({ hostName: "build-01", headless: true, platform: "linux" });
  expect((await readHosts())[0]).toMatchObject({ headless: true, platform: "linux" });
  // The connection saves its own copy of the host on reconnect: what the computer said stays.
  await act(async () => updateStoredHost({ ...HOST, lastConnectedAt: 300 }));
  expect((await readHosts())[0]).toMatchObject({ headless: true, platform: "linux", hostName: "build-01", lastConnectedAt: 300 });
  // An older runtime that does not say leaves it as it was.
  fake.describeHost.mockResolvedValue(named("build-01"));
  await connected();
  expect((await readHosts())[0]).toMatchObject({ headless: true });
  // A Mac whose window opens again is no server.
  fake.describeHost.mockResolvedValue({ name: "build-01", hasWindow: true, platform: "macos" });
  await connected();
  expect((await readHosts())[0]).toMatchObject({ headless: false, platform: "macos" });
});

it("keeps the fallback when an older desktop does not say its name", async () => {
  await act(async () => app.connectHost(app.hosts[0]!));
  await connected();
  expect(fake.describeHost).toHaveBeenCalled();
  expect(shown()).toEqual(["Paired computer"]);
});

it("takes the name from the pairing link at once, and falls back for a bare code", async () => {
  fake.storage.clear();
  await act(async () => app.pairCode("terminalx://pair?code=abc&name=Paresh%E2%80%99s+Mac+mini"));
  expect(shown()).toEqual(["Paresh’s Mac mini"]);
  expect((await readHosts())[0]).toMatchObject({ label: "Paired computer", hostName: "Paresh’s Mac mini" });
  fake.storage.clear();
  await act(async () => app.pairCode("abc"));
  expect(shown()).toEqual(["Paired computer"]);
});

it("reconnects the active computer in place, and connects another one", async () => {
  fake.start.mockClear();
  await connected();
  await act(async () => app.connectHost(app.hosts[0]!));
  await act(async () => app.reconnectHost(HOST.id));
  expect(fake.restart).toHaveBeenCalledTimes(1);
  expect(fake.start).not.toHaveBeenCalled();
  await act(async () => app.disconnectHost());
  await act(async () => app.reconnectHost(HOST.id));
  expect(fake.start).toHaveBeenCalledTimes(1);
});

it("asks the connected computer to drop this phone before forgetting it, and forgets it either way", async () => {
  await act(async () => app.connectHost(app.hosts[0]!));
  await connected();
  fake.forgetPairing.mockRejectedValue(new Error("gone"));
  await act(async () => app.forgetHost(HOST.id));
  expect(fake.forgetPairing).toHaveBeenCalledTimes(1);
  expect(app.hosts).toEqual([]);
  expect(app.activeHost).toBeNull();
  expect(await readHosts()).toEqual([]);

  // Not connected to it: there is nobody to ask, and it is still forgotten here.
  await savePairedHost(HOST, { v: 1, deviceToken: "token" });
  fake.forgetPairing.mockClear();
  await act(async () => app.forgetHost(HOST.id));
  expect(fake.forgetPairing).not.toHaveBeenCalled();
  expect(await readHosts()).toEqual([]);
});

const summary = (id: string) => ({ id, title: id, project: "project", worktree: "worktree", modified: "now", tabs: [] });

it("selects the connected Mac without clearing its sessions or restarting it (#633)", async () => {
  await connected();
  fake.summaries.mockResolvedValue([summary("existing")]);
  await act(async () => app.refreshSessions());
  fake.start.mockClear();
  fake.restart.mockClear();
  let finish!: (values: unknown[]) => void;
  fake.summaries.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await act(async () => { expect(await app.connectHost(app.hosts[0]!)).toBe(true); });
  expect(app.sessions).toEqual([summary("existing")]);
  expect(fake.start).not.toHaveBeenCalled();
  expect(fake.restart).not.toHaveBeenCalled();
  await act(async () => finish([summary("fresh")]));
  expect(app.sessions).toEqual([summary("fresh")]);
});

it.each(["connecting", "reconnecting", "cant-connect", "unreachable"])("loads sessions after selecting a %s Mac", async (stage) => {
  await act(async () => fake.stage!(stage, 3));
  fake.restart.mockClear();
  await act(async () => { expect(await app.connectHost(app.hosts[0]!)).toBe(true); });
  expect(fake.restart).toHaveBeenCalledTimes(stage === "connecting" || stage === "reconnecting" ? 0 : 1);
  expect(fake.summaries).not.toHaveBeenCalled();
  fake.summaries.mockResolvedValue([summary("resumed")]);
  await connected();
  await act(async () => fake.connected!("new"));
  expect(app.sessions).toEqual([summary("resumed")]);
});

it("drains the reconnect refresh even when the previous summary request rejects", async () => {
  let fail!: (cause: Error) => void;
  fake.summaries.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  let pending!: Promise<void>;
  await act(async () => { pending = app.refreshSessions(); });
  fake.summaries.mockResolvedValue([summary("after-reconnect")]);
  await connected();
  await act(async () => fake.connected!("new"));
  await act(async () => { fail(new Error("old connection closed")); await pending; });
  expect(app.sessions).toEqual([summary("after-reconnect")]);
  expect(app.error).toBeNull();
});

it("keeps current summary failures visible", async () => {
  fake.summaries.mockRejectedValueOnce(new Error("Could not read sessions"));
  await act(async () => app.refreshSessions());
  expect(app.error).toBe("Could not read sessions");
});

it("ignores late credentials after another selection or disconnect", async () => {
  const other = { ...HOST, id: "host-bbbb2222" };
  for (const cancel of [() => app.connectHost(HOST), () => app.disconnectHost()]) {
    let finish!: (value: string) => void;
    fake.credentialRead = () => new Promise((resolve) => { finish = resolve; });
    let pending!: Promise<boolean>;
    await act(async () => { pending = app.connectHost(other); });
    await act(async () => { await cancel(); });
    fake.start.mockClear();
    await act(async () => { finish(JSON.stringify({ v: 1, deviceToken: "token" })); expect(await pending).toBe(false); });
    expect(fake.start).not.toHaveBeenCalled();
  }
});

it("rejects late summaries and errors from a previous selection", async () => {
  const other = { ...HOST, id: "host-bbbb2222" };
  await savePairedHost(other, { v: 1, deviceToken: "other-token" });
  for (const reject of [false, true]) {
    await act(async () => app.connectHost(HOST));
    let finish!: (value: unknown) => void;
    fake.summaries.mockImplementationOnce(() => new Promise((resolve, fail) => { finish = reject ? fail : resolve; }));
    let pending!: Promise<void>;
    await act(async () => { pending = app.refreshSessions(); });
    await act(async () => app.connectHost(other));
    await act(async () => { finish(reject ? new Error("old host failed") : [summary("old")]); await pending; });
    expect(app.sessions).toEqual([]);
    expect(app.error).toBeNull();
  }
});

it("starts the transport as soon as credentials arrive while the saved session list loads", async () => {
  const other = { ...HOST, id: "host-bbbb2222" };
  const storage = (await import("@react-native-async-storage/async-storage")).default;
  const getItem = storage.getItem;
  const saved = [summary("saved")];
  vi.useFakeTimers();
  const read = vi.spyOn(storage, "getItem").mockImplementation(async (key) => {
    if (!key.endsWith('"summaries"]') && !key.endsWith('"summariesVersion"]')) return getItem(key);
    const version = key.endsWith('"summariesVersion"]');
    await new Promise((done) => setTimeout(done, version ? 120 : 100));
    return JSON.stringify(version ? { version: "v1", count: 1 } : saved);
  });
  try {
    fake.credentialRead = async () => {
      await new Promise((done) => setTimeout(done, 40));
      return JSON.stringify({ v: 1, deviceToken: "token" });
    };
    const started = performance.now();
    let transportAt: number | undefined;
    fake.start.mockImplementationOnce(() => { transportAt = performance.now() - started; });
    let selected!: Promise<boolean>;
    await act(async () => { selected = app.connectHost(other); });
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    expect(transportAt).toBe(40);
    fake.credentialRead = null;
    await act(async () => fake.stage!("connected", 0));
    expect(fake.summaries).not.toHaveBeenCalled();
    let finish!: (values: unknown) => void;
    fake.summaries.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    expect(await selected).toBe(true);
    expect(app.sessions).toEqual(saved);
    expect(app.loadingSessions).toBe(false);
    expect(fake.summaries).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(fake.rememberList).toHaveBeenCalledWith("sessions.summaries", {}, "v1", { sessions: saved });
    expect(fake.summaries).toHaveBeenCalledTimes(1);
    await act(async () => finish([summary("latest")]));
    expect(app.sessions).toEqual([summary("latest")]);
  } finally {
    read.mockRestore();
    vi.useRealTimers();
  }
});

it("ignores a saved list that arrives after switching computers", async () => {
  const other = { ...HOST, id: "host-bbbb2222" };
  await savePairedHost(other, { v: 1, deviceToken: "token" });
  const storage = (await import("@react-native-async-storage/async-storage")).default;
  const getItem = storage.getItem;
  let finish!: (value: string) => void;
  const read = vi.spyOn(storage, "getItem").mockImplementation((key) =>
    key.endsWith(JSON.stringify([other.id, "summaries"]))
      ? new Promise((resolve) => { finish = resolve; })
      : getItem(key));
  try {
    let selecting!: Promise<boolean>;
    await act(async () => { selecting = app.connectHost(other); });
    expect(app.activeHost?.id).toBe(other.id);
    await act(async () => { await app.connectHost(HOST); });
    await act(async () => { finish(JSON.stringify([summary("other session")])); expect(await selecting).toBe(false); });
    expect(app.activeHost?.id).toBe(HOST.id);
    expect(app.sessions).toEqual([]);
  } finally { read.mockRestore(); }
});

it("loads the newly selected computer only when its connection becomes usable", async () => {
  const other = { ...HOST, id: "host-bbbb2222" };
  await savePairedHost(other, { v: 1, deviceToken: "other-token" });
  await connected();
  fake.summaries.mockResolvedValue([summary("old")]);
  await act(async () => app.refreshSessions());
  fake.summaries.mockClear();
  await act(async () => { expect(await app.connectHost(other)).toBe(true); });
  expect(app.activeHost?.id).toBe(other.id);
  expect(app.sessions).toEqual([]);
  expect(fake.summaries).not.toHaveBeenCalled();
  fake.summaries.mockResolvedValue([summary("new")]);
  await connected();
  await act(async () => fake.connected!("new"));
  expect(app.sessions).toEqual([summary("new")]);
});

it.each([null, new Error("Credential storage unavailable")])("keeps credential failures on the current selection: %s", async (failure) => {
  fake.credentialRead = async () => { if (failure) throw failure; return null; };
  fake.start.mockClear();
  await act(async () => { expect(await app.connectHost({ ...HOST, id: "host-bbbb2222" })).toBe(false); });
  expect(app.activeHost?.id).toBe(HOST.id);
  // readHostCredential deliberately treats secure-store failures as unavailable credentials.
  expect(app.error).toBe("The device credential is unavailable. Pair this computer again.");
  expect(fake.start).not.toHaveBeenCalled();
});

it("reports malformed stored credentials without leaving an unhandled selection rejection", async () => {
  fake.credentialRead = async () => "{";
  fake.start.mockClear();
  await act(async () => { expect(await app.connectHost({ ...HOST, id: "host-bbbb2222" })).toBe(false); });
  // A damaged credential reads as none: the person is asked to pair again instead of seeing a JSON error.
  expect(app.error).toBe("The device credential is unavailable. Pair this computer again.");
  expect(app.activeHost?.id).toBe(HOST.id);
  expect(fake.start).not.toHaveBeenCalled();
});

describe("the connection state's facts (#983)", () => {
  it("counts the wait from when the phone starts trying, and not while connected or held on the computer", async () => {
    const before = Date.now();
    await act(async () => fake.stage!("connecting", 0));
    expect(app.connectionSince).toBeGreaterThanOrEqual(before);
    const since = app.connectionSince;
    // Later attempts of the same try keep its start.
    await act(async () => fake.stage!("cant-connect", 4));
    expect(app.connectionSince).toBe(since);
    expect(app.connectionWaiting).toBe(false);
    await connected();
    expect(app.connectionSince).toBeNull();
    await act(async () => fake.stage!("disconnected-on-mac", 0));
    expect(app.connectionSince).toBeNull();
  });

  it("starts the count again on Try again, and tries at once", async () => {
    await act(async () => fake.stage!("unreachable", 12));
    const since = app.connectionSince!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await act(async () => app.retryConnection());
    expect(app.connectionSince).toBeGreaterThan(since);
    expect(fake.retryNow).toHaveBeenCalledTimes(1);
  });

  it("sends the messages held for the computer in use when it connects, once, and not those for another Mac (#983)", async () => {
    const { holdSend, showConversation } = await import("./conversation-state");
    const host = app.activeHost!.id;
    const left = vi.fn(async () => undefined);
    const open = vi.fn(async () => undefined);
    const other = vi.fn(async () => undefined);
    await act(async () => fake.stage!("reconnecting", 1));
    holdSend(JSON.stringify([host, "left"]), host, left);
    // A chat on screen sends its own: it knows whether the conversation is still on the Mac.
    const hide = showConversation(JSON.stringify([host, "open"]));
    holdSend(JSON.stringify([host, "open"]), host, open);
    holdSend(JSON.stringify(["another-mac", "x"]), "another-mac", other);
    expect(left).not.toHaveBeenCalled();
    await connected();
    expect(left).toHaveBeenCalledTimes(1);
    expect([open, other].map((send) => send.mock.calls.length)).toEqual([0, 0]);
    await act(async () => fake.stage!("reconnecting", 1));
    await connected();
    expect(left).toHaveBeenCalledTimes(1);
    hide();
  });

  it("knows when the phone itself is offline", async () => {
    expect(app.online).toBe(true);
    await act(async () => fake.network!({ type: "none", isConnected: false, details: null }));
    expect(app.online).toBe(false);
    await act(async () => fake.network!({ type: "wifi", isConnected: true, details: { ipAddress: "192.0.2.9" } }));
    expect(app.online).toBe(true);
  });

  it("shows the initial list load locally while the connection is already usable", async () => {
    let finish!: (value: unknown) => void;
    fake.summaries.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await connected();
    await act(async () => fake.connected!("new"));
    expect(app.connectionStage).toBe("connected");
    expect(app.loadingSessions).toBe(true);
    await act(async () => { finish([summary("caught-up")]); });
    await settle();
    expect(app.loadingSessions).toBe(false);
    // Later reads leave this list usable.
    fake.summaries.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    let pending!: Promise<void>;
    await act(async () => { pending = app.refreshSessions(); });
    expect(app.loadingSessions).toBe(false);
    await act(async () => { finish([summary("again")]); await pending; });
  });

  it("does not report the connection's own failure as an error to show", async () => {
    fake.summaries.mockRejectedValueOnce(new Error("Host is disconnected"));
    await act(async () => app.refreshSessions());
    expect(app.error).toBeNull();
    expect(fake.reportError).toHaveBeenCalledWith("Session list refresh failed", expect.any(Error));
  });

  it("shows the session list saved last time at once on the next open, before the computer answers", async () => {
    fake.summaries.mockResolvedValue([summary("kept")]);
    await connected();
    await act(async () => fake.connected!("new"));
    await settle();
    expect(app.sessions).toEqual([summary("kept")]);
    await act(async () => root.unmount());
    // The next open: the Mac does not answer yet.
    fake.summaries.mockImplementation(() => new Promise(() => undefined));
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(<AppProvider><Probe /></AppProvider>));
    await settle();
    expect(app.activeHost?.id).toBe(HOST.id);
    expect(app.sessions).toEqual([summary("kept")]);
  });

  it("asks for the saved list again by the version it was read at, so an unchanged one is not sent again (#1283)", async () => {
    fake.summaries.mockResolvedValue([summary("kept")]);
    fake.listVersion.mockReturnValue("v-kept");
    await connected();
    await act(async () => fake.connected!("new"));
    await settle();
    await act(async () => root.unmount());
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(<AppProvider><Probe /></AppProvider>));
    await settle();
    expect(fake.rememberList).toHaveBeenCalledWith("sessions.summaries", {}, "v-kept", { sessions: [summary("kept")] });
  });

  it("keeps no version for a list it was not read with", async () => {
    fake.summaries.mockResolvedValue([summary("kept")]);
    fake.listVersion.mockReturnValue(null);
    await connected();
    await act(async () => fake.connected!("new"));
    await settle();
    await act(async () => root.unmount());
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(<AppProvider><Probe /></AppProvider>));
    await settle();
    expect(fake.rememberList).not.toHaveBeenCalled();
  });
});

// Review of #994 (#987): a machine forgotten here that is still on the account is hidden on this phone, not offered again at once.
it("hides a forgotten machine that is still on the account, and only that one", async () => {
  const { ACCOUNT_PAIRING_CAPABILITY, hostIdForPublicKey } = await import("../pairing/contracts");
  const record = (seed: number) => {
    const hostPublicKeyB64 = btoa(String.fromCharCode(...new Uint8Array(32).fill(seed)));
    return { hostId: hostIdForPublicKey(hostPublicKeyB64)!, hostPublicKeyB64, bindingGeneration: 1, displayName: `Machine ${seed}`, capabilities: [ACCOUNT_PAIRING_CAPABILITY], state: "active" as const, reachability: "exited" as const };
  };
  const onAccount = record(1);
  const forged = { ...record(2), hostId: "not-its-id" };
  const paired = { ...HOST, id: onAccount.hostId, publicKeyB64: onAccount.hostPublicKeyB64, provenance: { kind: "automatic" as const, userId: "u" } };
  const other = { ...HOST, id: "host-forged", publicKeyB64: forged.hostPublicKeyB64 };
  await savePairedHost(paired, { v: 1, deviceToken: "token" });
  await savePairedHost(other, { v: 1, deviceToken: "token" });
  fake.session = { user: { userId: "u", email: "a@b.c" }, expiresAt: Date.now() + 3_600_000 };
  fake.discover.mockResolvedValue({ hosts: [onAccount, forged], installationState: "ready" });
  await act(async () => root.unmount());
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<AppProvider><Probe /></AppProvider>));
  await settle();
  await act(async () => app.refreshMachines());
  expect(app.availableHosts).toEqual([]);

  await act(async () => app.forgetHost(paired.id));
  expect(app.availableHosts).toEqual([onAccount]);
  expect(app.accountMachinePrefs).toEqual({ [onAccount.hostId]: { hidden: true } });
  // Kept on the phone: still hidden after a restart.
  const { readAccountMachinePrefs } = await import("../store/account-machines");
  expect(await readAccountMachinePrefs()).toEqual({ [onAccount.hostId]: { hidden: true } });

  // A record that does not match its key is not acted on.
  await act(async () => app.forgetHost(other.id));
  expect(app.accountMachinePrefs).toEqual({ [onAccount.hostId]: { hidden: true } });
});

it("says that the list was read only for the connection there is now: what was kept, or read before it broke, is not that", async () => {
  expect(app.sessionsRead).toBe(false);
  let finish!: (values: unknown) => void;
  fake.summaries.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  await connected();
  expect(app.sessionsRead).toBe(false);
  await act(async () => finish([]));
  expect(app.sessionsRead).toBe(true);
  await act(async () => fake.stage!("reconnecting", 1));
  expect(app.sessionsRead).toBe(false);
  await connected();
  expect(app.sessionsRead).toBe(false);
  await act(async () => finish([]));
  expect(app.sessionsRead).toBe(true);
});
