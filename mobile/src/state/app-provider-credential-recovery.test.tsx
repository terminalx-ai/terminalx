// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_PAIRING_CAPABILITY, hostIdForPublicKey } from "../pairing/contracts";
import type { AccountHost } from "../pairing/account-client";
import type { CloudSession } from "../auth/protocol";

const fake = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  stage: null as null | ((stage: string, attempt: number) => void),
  start: vi.fn(),
  stop: vi.fn(),
  restart: vi.fn(),
  session: null as CloudSession | null,
  signInResult: null as { status: "signed-in"; session: CloudSession } | null,
  discover: vi.fn(),
  pairDiscovered: vi.fn(),
  refreshStored: vi.fn(),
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
  getItemAsync: async (key: string) => fake.storage.get(`secure:${key}`) ?? null,
  setItemAsync: async (key: string, value: string) => void fake.storage.set(`secure:${key}`, value),
  deleteItemAsync: async (key: string) => void fake.storage.delete(`secure:${key}`),
}));
vi.mock("@react-native-community/netinfo", () => ({
  default: {
    addEventListener: () => () => undefined,
    refresh: async () => undefined,
  },
}));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
  Linking: { getInitialURL: async () => null, addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "ios", constants: { interfaceIdiom: "phone" } },
}));
vi.mock("../auth/native", () => ({
  beginSignIn: async () => fake.signInResult,
  finishSignIn: vi.fn(),
  forgetStoredSession: vi.fn(),
  readSession: async () => fake.session,
  redeemHeldAccessCode: vi.fn(),
  refreshStoredSession: () => fake.refreshStored(),
  signOut: vi.fn(),
}));
vi.mock("../auth/protocol", () => ({
  AUTH_CONFIG: {},
  isAuthCallbackUrl: () => false,
  REDEEM_NOT_REACHED: new Set(),
  revokeSession: vi.fn(),
}));
vi.mock("../notifications/local", () => ({ handleNotificationEvent: vi.fn(), restoreLocalNotifications: vi.fn() }));
vi.mock("../notifications/cloud-push", () => ({
  subscribeCloudPushTokenRotation: () => () => undefined,
  syncCloudPushRegistration: vi.fn(async () => undefined),
  unregisterCloudPushRegistration: vi.fn(async () => undefined),
}));
vi.mock("../notifications/store", () => ({
  loadNotificationSettings: vi.fn(async () => ({ allow: false })),
  onNotificationSettingsChanged: () => () => undefined,
}));
vi.mock("../pairing/account", () => ({
  discoverMachines: (...args: unknown[]) => fake.discover(...args),
  pairDiscoveredMachine: (...args: unknown[]) => fake.pairDiscovered(...args),
  signOutPairing: vi.fn(),
}));
vi.mock("../pairing/errors", () => ({ pairingStep: (_step: string, work: () => unknown) => work() }));
vi.mock("../pairing/pair", () => ({ recoverPendingPairing: async () => null, pairFromOffer: vi.fn() }));
vi.mock("../transport/connection", () => ({
  CONNECTION_LOG_CAPACITY: 50,
  HostConnection: class {
    start = fake.start;
    stop = fake.stop;
    restart = fake.restart;
    networkChanged() {}
    onStage(listener: (stage: string, attempt: number) => void) { fake.stage = listener; return () => undefined; }
    onLog() { return () => undefined; }
    onEvent() { return () => undefined; }
    onConnected() { return () => undefined; }
    note() {}
    reportError() {}
    retryNow() {}
  },
}));
vi.mock("../data/host-api", () => ({
  isSessionSummary: () => false,
  HostApi: class {
    resetConnection() {}
    describeHost = vi.fn(async () => null);
    forgetPairing = vi.fn(async () => true);
    summaries = vi.fn(async () => []);
    listVersion = vi.fn(() => null);
    rememberList = vi.fn();
  },
}));

const { AppProvider, useApp } = await import("./AppProvider");
const { savePairedHost } = await import("../store/hosts");

const PUB_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const HOST_ID = hostIdForPublicKey(PUB_KEY)!;
const SESSION: CloudSession = {
  accessToken: "access-token",
  refreshToken: "refresh-token",
  expiresAt: Date.now() + 3_600_000,
  user: { userId: "user-1", email: "paresh@example.com", displayName: "Paresh" },
};
const HOST = {
  id: HOST_ID,
  label: "Paired Mac",
  hostName: "Paresh's MacBook Pro",
  publicKeyB64: PUB_KEY,
  endpoint: "ws://192.0.2.4:6768",
  lastConnectedAt: 100,
  provenance: { kind: "explicit" as const },
};
const makeAccountHost = (overrides: Partial<AccountHost> = {}): AccountHost => ({
  hostId: HOST_ID,
  displayName: "Paresh's MacBook Pro",
  hostPublicKeyB64: PUB_KEY,
  platform: "macos",
  environmentKind: "native",
  bindingGeneration: 1,
  capabilities: [ACCOUNT_PAIRING_CAPABILITY],
  state: "active",
  reachability: "live",
  lastSeenAt: new Date().toISOString(),
  ...overrides,
});

const live: { current: ReturnType<typeof useApp> | null } = { current: null };
const app = new Proxy({} as ReturnType<typeof useApp>, { get: (_target, key) => live.current![key as keyof ReturnType<typeof useApp>] });
function Probe() {
  const value = useApp();
  useEffect(() => { live.current = value; });
  return null;
}

let root: Root | null = null;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const mount = async () => {
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(<AppProvider><Probe /></AppProvider>));
  await settle();
};

beforeEach(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  fake.storage.clear();
  fake.start.mockReset();
  fake.stop.mockReset();
  fake.restart.mockReset();
  fake.discover.mockReset();
  fake.pairDiscovered.mockReset();
  fake.refreshStored.mockReset();
  fake.session = SESSION;
  fake.signInResult = { status: "signed-in", session: SESSION };
  fake.refreshStored.mockImplementation(async () => fake.session ? { status: "fresh", session: fake.session } : { status: "rejected" });
  await savePairedHost(HOST, { v: 1, deviceToken: "old-token" });
  // Simulate Keychain loss (e.g. signing team change or restore onto new phone) while AsyncStorage still lists the host.
  fake.storage.delete(`secure:terminalx.mobile-relay.credentials.${HOST.id}`);
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
});

describe("signed-in missing credential recovery", () => {
  it("automatically re-pairs and connects on launch when signed in and the machine is live on the account", async () => {
    const accountHost = makeAccountHost();
    fake.discover.mockResolvedValue({ hosts: [accountHost], installationState: "ready" });
    fake.pairDiscovered.mockImplementation(async () => {
      await savePairedHost(
        { ...HOST, provenance: { kind: "automatic", userId: SESSION.user.userId } },
        { v: 1, deviceToken: "recovered-token" },
      );
    });

    await mount();

    expect(fake.discover).toHaveBeenCalledWith(SESSION);
    expect(fake.pairDiscovered).toHaveBeenCalledExactlyOnceWith(SESSION, accountHost, expect.any(Function));
    expect(app.error).toBeNull();
    expect(app.activeHost?.id).toBe(HOST.id);
    expect(fake.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: HOST.id, hostName: HOST.hostName }),
      { v: 1, deviceToken: "recovered-token" },
    );
  });

  it("tells the user to open TerminalX instead of QR re-pairing when the account machine is offline, then auto-recovers on Retry/refresh", async () => {
    const offlineHost = makeAccountHost({ reachability: "exited" });
    fake.discover.mockResolvedValueOnce({ hosts: [offlineHost], installationState: "ready" });

    await mount();

    expect(fake.pairDiscovered).not.toHaveBeenCalled();
    expect(app.activeHost).toBeNull();
    expect(app.error).toBe("Open TerminalX on that machine to reconnect it with your account.");

    // Machine comes online and the user taps Retry / refreshes machines.
    const liveHost = makeAccountHost({ reachability: "live" });
    fake.discover.mockResolvedValueOnce({ hosts: [liveHost], installationState: "ready" });
    fake.pairDiscovered.mockImplementation(async () => {
      await savePairedHost(
        { ...HOST, provenance: { kind: "automatic", userId: SESSION.user.userId } },
        { v: 1, deviceToken: "recovered-after-retry" },
      );
    });

    await act(async () => { await app.refreshMachines(); });
    await settle();

    expect(fake.pairDiscovered).toHaveBeenCalledExactlyOnceWith(SESSION, liveHost, expect.any(Function));
    expect(app.error).toBeNull();
    expect(app.activeHost?.id).toBe(HOST.id);
    expect(fake.start).toHaveBeenCalledWith(
      expect.objectContaining({ id: HOST.id }),
      { v: 1, deviceToken: "recovered-after-retry" },
    );
  });

  it("auto-recovers after signing in with Gmail when launch originally failed while signed out", async () => {
    fake.session = null;
    await mount();

    expect(app.error).toBe("The device credential is unavailable. Pair this computer again.");
    expect(app.activeHost).toBeNull();

    // User signs in with Gmail and MachinesScreen refreshes account machines.
    fake.session = SESSION;
    const liveHost = makeAccountHost({ reachability: "live" });
    fake.discover.mockResolvedValue({ hosts: [liveHost], installationState: "ready" });
    fake.pairDiscovered.mockImplementation(async () => {
      await savePairedHost(
        { ...HOST, provenance: { kind: "automatic", userId: SESSION.user.userId } },
        { v: 1, deviceToken: "recovered-after-signin" },
      );
    });

    await act(async () => { await app.signIn(); });
    await act(async () => { await app.refreshMachines(); });
    await settle();

    expect(fake.pairDiscovered).toHaveBeenCalledExactlyOnceWith(SESSION, liveHost, expect.any(Function));
    expect(app.error).toBeNull();
    expect(app.activeHost?.id).toBe(HOST.id);
    expect(fake.start).toHaveBeenCalledWith(
      expect.objectContaining({ id: HOST.id }),
      { v: 1, deviceToken: "recovered-after-signin" },
    );
  });

  it("does not show the QR re-pair error when account installation requires approval or reauthentication", async () => {
    fake.discover.mockResolvedValue({ hosts: [], installationState: "approval-required" });

    await mount();

    expect(fake.pairDiscovered).not.toHaveBeenCalled();
    expect(app.installationState).toBe("approval-required");
    expect(app.error).toBeNull();
    expect(app.activeHost).toBeNull();
  });

  it("refuses auto-recovery and keeps the missing-credential error when the account host identity does not match its public key", async () => {
    const forgedHost = makeAccountHost({ hostId: "00000000000000000000000000000000" });
    fake.discover.mockResolvedValue({ hosts: [forgedHost], installationState: "ready" });

    await mount();

    expect(fake.pairDiscovered).not.toHaveBeenCalled();
    expect(app.activeHost).toBeNull();
    expect(app.error).toBe("The device credential is unavailable. Pair this computer again.");
  });

  it("deduplicates concurrent recovery attempts for the same machine", async () => {
    const liveHost = makeAccountHost();
    fake.discover.mockResolvedValue({ hosts: [liveHost], installationState: "ready" });
    let finishPairing!: () => void;
    fake.pairDiscovered.mockImplementation(() => new Promise<void>((resolve) => {
      finishPairing = () => {
        void savePairedHost(
          { ...HOST, provenance: { kind: "automatic", userId: SESSION.user.userId } },
          { v: 1, deviceToken: "single-grant-token" },
        ).then(resolve);
      };
    }));

    await mount();
    let second!: Promise<boolean>;
    await act(async () => {
      second = app.connectHost(HOST);
    });
    await settle();
    expect(fake.pairDiscovered).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishPairing();
      expect(await second).toBe(true);
    });
    expect(app.error).toBeNull();
    expect(fake.start).toHaveBeenCalledTimes(1);
  });

  it("shows what to compare while the computer asks about this phone, and nothing once it has answered", async () => {
    const asked = { fingerprint: "CEF4\u00B72468\u00B7FE26\u00B79E4B", waitingForApproval: true };
    let answer!: (cause?: Error) => void;
    fake.pairDiscovered.mockImplementation((_session: unknown, _host: unknown, onProgress: (progress: typeof asked) => void) => {
      onProgress(asked);
      return new Promise<void>((resolve, reject) => { answer = (cause) => (cause ? reject(cause) : resolve()); });
    });
    fake.discover.mockResolvedValue({ hosts: [makeAccountHost()], installationState: "ready" });
    await mount();
    let pairing!: Promise<void>;
    await act(async () => { pairing = app.pairAvailable(makeAccountHost()); });
    await settle();
    expect(app.pairingProgress).toEqual(asked);
    await act(async () => { answer(new Error("The computer didn’t let this phone in.")); await pairing; });
    expect(app.pairingProgress).toBeNull();
    expect(app.error).toBe("The computer didn’t let this phone in.");
  });
});
