// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudSession } from "../auth/protocol";
import type { AccountHost } from "../pairing/account-client";
import { ACCOUNT_PAIRING_CAPABILITY, HEADLESS_PHONE_PAIRING_CAPABILITY, hostIdForPublicKey } from "../pairing/contracts";
import type { PairingProgress } from "../pairing/pair";
import { eligibleAutoPairHosts } from "./account-auto-pair";

const KEY_A = Buffer.alloc(32, 1).toString("base64");
const KEY_B = Buffer.alloc(32, 2).toString("base64");
const KEY_C = Buffer.alloc(32, 3).toString("base64");
const KEY_D = Buffer.alloc(32, 4).toString("base64");

function makeAccountHost(
  publicKeyB64: string,
  displayName: string,
  overrides: Partial<AccountHost> = {},
): AccountHost {
  return {
    hostId: hostIdForPublicKey(publicKeyB64)!,
    hostPublicKeyB64: publicKeyB64,
    bindingGeneration: 1,
    displayName,
    platform: "darwin",
    capabilities: [ACCOUNT_PAIRING_CAPABILITY],
    state: "active",
    reachability: "live",
    ...overrides,
  };
}

const HOST_A = makeAccountHost(KEY_A, "Work Mac");
const HOST_B = makeAccountHost(KEY_B, "Studio Mac");
const HOST_OFFLINE = makeAccountHost(KEY_C, "Home Mac", { reachability: "exited" });
const HOST_SERVER = makeAccountHost(KEY_D, "Build Box", {
  platform: "linux",
  environmentKind: "ssh",
  capabilities: [ACCOUNT_PAIRING_CAPABILITY, HEADLESS_PHONE_PAIRING_CAPABILITY],
});

const SIGNED_IN_SESSION: CloudSession = {
  accessToken: "fresh-access",
  refreshToken: "fresh-refresh",
  expiresAt: Date.now() + 3_600_000,
  user: { userId: "user-1", email: "dev@example.com" },
};

const fake = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  start: vi.fn(),
  stop: vi.fn(),
  beginSignIn: vi.fn(),
  discoverMachines: vi.fn(),
  pairDiscoveredMachine: vi.fn(),
  signOutPairing: vi.fn(async (..._args: unknown[]) => undefined),
  stageListeners: new Set<(stage: string, attempt: number) => void>(),
  refusedListeners: new Set<(hostId: string, transport: "direct" | "relay") => void>(),
  summaries: [] as unknown[],
}));

vi.mock("@react-native-community/netinfo", () => ({
  default: {
    addEventListener: () => () => undefined,
    refresh: async () => undefined,
  },
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => fake.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => void fake.storage.set(key, value),
    removeItem: async (key: string) => void fake.storage.delete(key),
    getAllKeys: async () => [...fake.storage.keys()].filter((key) => !key.startsWith("secure:")),
    multiGet: async (keys: string[]) => keys.map((key) => [key, fake.storage.get(key) ?? null]),
    multiSet: async (pairs: [string, string][]) => { for (const [key, value] of pairs) fake.storage.set(key, value); },
    multiRemove: async (keys: string[]) => { for (const key of keys) fake.storage.delete(key); },
  },
}));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (key: string) => fake.storage.get(`secure:${key}`) ?? null,
  setItemAsync: async (key: string, value: string) => void fake.storage.set(`secure:${key}`, value),
  deleteItemAsync: async (key: string) => void fake.storage.delete(`secure:${key}`),
}));
vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  CryptoEncoding: { BASE64: "base64" },
  getRandomBytesAsync: async (n: number) => Uint8Array.from({ length: n }, (_, i) => i + 1),
  digestStringAsync: async () => "Y2hhbGxlbmdl",
}));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
  Linking: { getInitialURL: async () => null, addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "android", constants: { interfaceIdiom: "phone" } },
}));
vi.mock("../auth/native", () => ({
  beginSignIn: (...args: unknown[]) => fake.beginSignIn(...args),
  finishSignIn: vi.fn(),
  forgetStoredSession: vi.fn(async () => undefined),
  readSession: async () => {
    const raw = fake.storage.get("secure:terminalx.cloud.session.v1");
    return raw ? JSON.parse(raw) as CloudSession : null;
  },
  redeemHeldAccessCode: vi.fn(),
  refreshStoredSession: async () => {
    const raw = fake.storage.get("secure:terminalx.cloud.session.v1");
    return raw ? { status: "fresh" as const, session: JSON.parse(raw) as CloudSession } : { status: "unavailable" as const, session: null };
  },
  signOut: vi.fn(async () => undefined),
}));
vi.mock("../notifications/local", () => ({
  handleNotificationEvent: vi.fn(),
  reconcileAllLocalNotifications: vi.fn(),
  restoreLocalNotifications: vi.fn(),
}));
vi.mock("../notifications/cloud-push", () => ({
  subscribeCloudPushTokenRotation: () => () => undefined,
  syncCloudPushRegistration: vi.fn(async () => undefined),
  unregisterCloudPushRegistration: vi.fn(async () => undefined),
}));
vi.mock("../notifications/store", () => ({
  loadNotificationSettings: vi.fn(async () => ({ allow: false, lockScreen: { show: false } })),
  onNotificationSettingsChanged: () => () => undefined,
}));
vi.mock("../pairing/account", () => ({
  NOT_LET_IN: "The computer didn’t let this phone in, or nobody answered there within 2 minutes. Pair again, and approve it in TerminalX on the computer when the fingerprints match. If it was declined there, scan a code from the computer instead.",
  discoverMachines: (...args: unknown[]) => fake.discoverMachines(...args),
  pairDiscoveredMachine: (...args: unknown[]) => fake.pairDiscoveredMachine(...args),
  signOutPairing: (...args: unknown[]) => fake.signOutPairing(...args),
}));
vi.mock("../pairing/errors", () => ({
  PairingFailure: class extends Error {
    constructor(readonly category: string) { super(category); }
  },
  pairingStep: (_step: string, work: () => unknown) => work(),
}));
vi.mock("../pairing/pair", () => ({ recoverPendingPairing: async () => null, pairFromOffer: vi.fn() }));
vi.mock("../transport/connection", () => ({
  CONNECTION_LOG_CAPACITY: 200,
  HostConnection: class {
    start = fake.start;
    stop = fake.stop;
    restart = vi.fn();
    background() {}
    foreground() { return true; }
    networkChanged() {}
    retryNow() {}
    note() {}
    reportError() {}
    onStage(listener: (stage: string, attempt: number) => void) {
      fake.stageListeners.add(listener);
      return () => { fake.stageListeners.delete(listener); };
    }
    onConnected() { return () => undefined; }
    onLog() { return () => undefined; }
    onEvent() { return () => undefined; }
    onRefused(listener: (hostId: string, transport: "direct" | "relay") => void) {
      fake.refusedListeners.add(listener);
      return () => { fake.refusedListeners.delete(listener); };
    }
    transport() { return null; }
  },
}));
vi.mock("../data/host-api", () => ({
  isSessionSummary: () => true,
  HostApi: class {
    resetConnection() {}
    describeHost = async () => null;
    summaries = async () => fake.summaries;
    listVersion = () => null;
    rememberList() {}
  },
}));

const { AppProvider, useApp } = await import("./AppProvider");
const { savePairedHost } = await import("../store/hosts");
const { readAccountMachinePrefs, setAccountMachineAutoPairDisabled, setAccountMachineHidden } = await import("../store/account-machines");
const { NOT_LET_IN } = await import("../pairing/account");

const live: { current: ReturnType<typeof useApp> | null } = { current: null };
function Probe() {
  const value = useApp();
  useEffect(() => { live.current = value; });
  return null;
}

let root: Root | null = null;
const app = () => live.current!;
const settle = async (turns = 6) => {
  for (let i = 0; i < turns; i++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
};
const mount = async () => {
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(<AppProvider><Probe /></AppProvider>));
  await settle();
};

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  fake.storage.clear();
  fake.start.mockReset();
  fake.stop.mockReset();
  fake.beginSignIn.mockReset();
  fake.discoverMachines.mockReset();
  fake.pairDiscoveredMachine.mockReset();
  fake.signOutPairing.mockClear();
  fake.stageListeners.clear();
  fake.refusedListeners.clear();
  fake.summaries = [];
  live.current = null;
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
});

describe("eligibleAutoPairHosts", () => {
  it("selects only live, verified, unhidden, non-headless desktop hosts when installation is ready", () => {
    const tampered = { ...HOST_B, hostId: "host-wrong-id" };
    const eligible = eligibleAutoPairHosts({
      accountHosts: [HOST_A, tampered, HOST_OFFLINE, HOST_SERVER],
      pairedHosts: [],
      prefs: {},
      installationState: "ready",
    });
    expect(eligible.map((h) => h.hostId)).toEqual([HOST_A.hostId]);

    expect(eligibleAutoPairHosts({
      accountHosts: [HOST_A],
      pairedHosts: [{ publicKeyB64: HOST_A.hostPublicKeyB64 }],
      prefs: {},
      installationState: "ready",
    })).toEqual([]);

    expect(eligibleAutoPairHosts({
      accountHosts: [HOST_A],
      pairedHosts: [],
      prefs: { [HOST_A.hostId]: { hidden: true } },
      installationState: "ready",
    })).toEqual([]);

    expect(eligibleAutoPairHosts({
      accountHosts: [HOST_A],
      pairedHosts: [],
      prefs: { [HOST_A.hostId]: { autoPairDisabled: true } },
      installationState: "ready",
    })).toEqual([]);

    expect(eligibleAutoPairHosts({
      accountHosts: [HOST_A],
      pairedHosts: [],
      prefs: {},
      installationState: "approval-required",
    })).toEqual([]);
  });
});

describe("AppProvider same-account auto-sync on sign-in", () => {
  it("discovers account computers on sign-in, auto-pairs live desktops, connects the first, and switches to All mode for multiple", async () => {
    fake.beginSignIn.mockResolvedValue({ status: "signed-in", session: SIGNED_IN_SESSION });
    fake.discoverMachines.mockResolvedValue({
      hosts: [HOST_A, HOST_B, HOST_OFFLINE, HOST_SERVER],
      installationState: "ready",
    });
    const progressEvents: PairingProgress[] = [];
    fake.pairDiscoveredMachine.mockImplementation(
      async (_session: CloudSession, host: AccountHost, onProgress?: (p: PairingProgress) => void) => {
        const p: PairingProgress = { fingerprint: "CEF4\u00B72468\u00B7FE26\u00B79E4B", waitingForApproval: true, hostName: host.displayName };
        progressEvents.push(p);
        onProgress?.(p);
        await savePairedHost(
          {
            id: host.hostId,
            label: host.displayName,
            hostName: host.displayName,
            publicKeyB64: host.hostPublicKeyB64,
            endpoint: "ws://192.0.2.10:6768",
            lastConnectedAt: Date.now(),
            provenance: { kind: "automatic", userId: SIGNED_IN_SESSION.user.userId },
          },
          { v: 1, deviceToken: `token-${host.hostId}` },
        );
      },
    );

    await mount();
    expect(fake.discoverMachines).not.toHaveBeenCalled();

    await act(async () => { await app().signIn(); });
    await settle(10);

    expect(fake.discoverMachines).toHaveBeenCalledTimes(1);
    expect(fake.pairDiscoveredMachine.mock.calls.map(([, host]) => (host as AccountHost).hostId)).toEqual([
      HOST_A.hostId,
      HOST_B.hostId,
    ]);
    expect(progressEvents.map((p) => p.hostName)).toEqual(["Work Mac", "Studio Mac"]);
    expect(app().hosts.map((h) => h.id)).toEqual([HOST_A.hostId, HOST_B.hostId]);
    expect(app().activeHost?.id).toBe(HOST_A.hostId);
    expect(app().dashboardMode).toBe("all");
    expect(app().pairingProgress).toBeNull();
  });

  it("continues pairing remaining live computers if one declines or times out", async () => {
    fake.beginSignIn.mockResolvedValue({ status: "signed-in", session: SIGNED_IN_SESSION });
    fake.discoverMachines.mockResolvedValue({
      hosts: [HOST_A, HOST_B],
      installationState: "ready",
    });
    fake.pairDiscoveredMachine
      .mockRejectedValueOnce(new Error("declined"))
      .mockImplementationOnce(async (_session: CloudSession, host: AccountHost) => {
        await savePairedHost(
          {
            id: host.hostId,
            label: host.displayName,
            hostName: host.displayName,
            publicKeyB64: host.hostPublicKeyB64,
            endpoint: "ws://192.0.2.20:6768",
            lastConnectedAt: Date.now(),
            provenance: { kind: "automatic", userId: SIGNED_IN_SESSION.user.userId },
          },
          { v: 1, deviceToken: `token-${host.hostId}` },
        );
      });

    await mount();
    await act(async () => { await app().signIn(); });
    await settle(10);

    expect(app().activeHost?.id).toBe(HOST_B.hostId);
    expect(app().error).toBeNull();
  });

  it("skips hidden (previously forgotten) computers during auto-pair on sign-in", async () => {
    await setAccountMachineHidden(HOST_A.hostId, true);
    fake.beginSignIn.mockResolvedValue({ status: "signed-in", session: SIGNED_IN_SESSION });
    fake.discoverMachines.mockResolvedValue({
      hosts: [HOST_A, HOST_B],
      installationState: "ready",
    });
    fake.pairDiscoveredMachine.mockImplementation(async (_session: CloudSession, host: AccountHost) => {
      await savePairedHost(
        {
          id: host.hostId,
          label: host.displayName,
          hostName: host.displayName,
          publicKeyB64: host.hostPublicKeyB64,
          endpoint: "ws://192.0.2.20:6768",
          lastConnectedAt: Date.now(),
          provenance: { kind: "automatic", userId: SIGNED_IN_SESSION.user.userId },
        },
        { v: 1, deviceToken: `token-${host.hostId}` },
      );
    });

    await mount();
    await act(async () => { await app().signIn(); });
    await settle(10);

    expect(fake.pairDiscoveredMachine).toHaveBeenCalledTimes(1);
    expect((fake.pairDiscoveredMachine.mock.calls[0]![1] as AccountHost).hostId).toBe(HOST_B.hostId);
    expect(app().activeHost?.id).toBe(HOST_B.hostId);
  });

  it("does not trigger auto-pair on cold boot when a session is already stored", async () => {
    fake.storage.set("secure:terminalx.cloud.session.v1", JSON.stringify(SIGNED_IN_SESSION));
    fake.discoverMachines.mockResolvedValue({ hosts: [HOST_A], installationState: "ready" });

    await mount();
    await settle(6);

    expect(fake.discoverMachines).not.toHaveBeenCalled();
    expect(fake.pairDiscoveredMachine).not.toHaveBeenCalled();
  });

  it("clears sessions and removes an automatic host when desktop refuses its credential, without looping on refresh", async () => {
    fake.storage.set("secure:terminalx.cloud.session.v1", JSON.stringify(SIGNED_IN_SESSION));
    fake.summaries = [{ id: "sess-1", title: "Local chat", status: "idle", updatedAt: Date.now() }];
    await savePairedHost(
      {
        id: HOST_A.hostId,
        label: HOST_A.displayName,
        hostName: HOST_A.displayName,
        publicKeyB64: HOST_A.hostPublicKeyB64,
        endpoint: "ws://192.0.2.10:6768",
        lastConnectedAt: Date.now(),
        provenance: { kind: "automatic", userId: SIGNED_IN_SESSION.user.userId },
      },
      { v: 1, deviceToken: `token-${HOST_A.hostId}` },
    );
    fake.discoverMachines.mockResolvedValue({ hosts: [HOST_A], installationState: "ready" });

    await mount();
    expect(app().activeHost?.id).toBe(HOST_A.hostId);

    // Simulate live connection loading local sessions.
    await act(async () => {
      for (const listener of fake.stageListeners) listener("connected", 0);
    });
    await settle(6);
    expect(app().sessions).toHaveLength(1);

    // Desktop toggles "Auto-connect devices on my account" OFF -> 4401 credential refusal over Relay.
    await act(async () => {
      for (const listener of fake.refusedListeners) listener(HOST_A.hostId, "relay");
    });
    await settle(8);

    expect(fake.stop).toHaveBeenCalledWith("credential refused by host");
    expect(app().activeHost).toBeNull();
    expect(app().sessions).toEqual([]);
    expect(app().hosts).toEqual([]);
    const prefs = await readAccountMachinePrefs();
    expect(prefs[HOST_A.hostId]?.autoPairDisabled).toBe(true);
    expect(prefs[HOST_A.hostId]?.hidden).toBeUndefined();

    // Refreshing machines afterwards must NOT auto-re-pair the revoked host.
    await act(async () => { await app().refreshMachines({ force: true }); });
    await settle(8);
    expect(fake.pairDiscoveredMachine).not.toHaveBeenCalled();
  });

  it("ignores unauthenticated direct LAN 4401 refusals when an automatic host has Relay configured", async () => {
    fake.storage.set("secure:terminalx.cloud.session.v1", JSON.stringify(SIGNED_IN_SESSION));
    await savePairedHost(
      {
        id: HOST_A.hostId,
        label: HOST_A.displayName,
        hostName: HOST_A.displayName,
        publicKeyB64: HOST_A.hostPublicKeyB64,
        endpoint: "ws://192.0.2.10:6768",
        relay: {
          v: 1,
          directorUrl: "https://relay.example",
          cellUrl: "https://cell.relay.example",
          assignmentEpoch: 1,
          relayHostId: "1234567890123456",
          e2eeFraming: 2,
        },
        lastConnectedAt: Date.now(),
        provenance: { kind: "automatic", userId: SIGNED_IN_SESSION.user.userId },
      },
      { v: 1, deviceToken: `token-${HOST_A.hostId}` },
    );

    await mount();
    expect(app().activeHost?.id).toBe(HOST_A.hostId);

    // Simulated spoofed LAN ws:// 4401 close must NOT wipe the Relay-backed host.
    await act(async () => {
      for (const listener of fake.refusedListeners) listener(HOST_A.hostId, "direct");
    });
    await settle(6);

    expect(fake.stop).not.toHaveBeenCalled();
    expect(app().activeHost?.id).toBe(HOST_A.hostId);
    expect(app().hosts.map((h) => h.id)).toEqual([HOST_A.hostId]);
  });

  it("persists autoPairDisabled when desktop declines/times out with NOT_LET_IN, and serializes concurrent flag writes", async () => {
    fake.beginSignIn.mockResolvedValue({ status: "signed-in", session: SIGNED_IN_SESSION });
    fake.discoverMachines.mockResolvedValue({ hosts: [HOST_A], installationState: "ready" });
    fake.pairDiscoveredMachine.mockRejectedValueOnce(new Error(NOT_LET_IN));

    await mount();
    await act(async () => { await app().signIn(); });
    await settle(10);

    const prefsAfterDecline = await readAccountMachinePrefs();
    expect(prefsAfterDecline[HOST_A.hostId]?.autoPairDisabled).toBe(true);

    // Concurrent writes across multiple hosts must not drop any flag.
    await Promise.all([
      setAccountMachineAutoPairDisabled(HOST_B.hostId, true),
      setAccountMachineAutoPairDisabled(HOST_OFFLINE.hostId, true),
      setAccountMachineAutoPairDisabled(HOST_SERVER.hostId, true),
    ]);
    const finalPrefs = await readAccountMachinePrefs();
    expect(finalPrefs[HOST_A.hostId]?.autoPairDisabled).toBe(true);
    expect(finalPrefs[HOST_B.hostId]?.autoPairDisabled).toBe(true);
    expect(finalPrefs[HOST_OFFLINE.hostId]?.autoPairDisabled).toBe(true);
    expect(finalPrefs[HOST_SERVER.hostId]?.autoPairDisabled).toBe(true);
  });

  it("keeps an explicit QR-paired host intact on credential refusal", async () => {
    fake.summaries = [{ id: "sess-qr", title: "QR chat", status: "idle", updatedAt: Date.now() }];
    await savePairedHost(
      {
        id: HOST_A.hostId,
        label: HOST_A.displayName,
        hostName: HOST_A.displayName,
        publicKeyB64: HOST_A.hostPublicKeyB64,
        endpoint: "ws://192.0.2.10:6768",
        lastConnectedAt: Date.now(),
        provenance: { kind: "explicit" },
      },
      { v: 1, deviceToken: `token-${HOST_A.hostId}` },
    );

    await mount();
    expect(app().activeHost?.id).toBe(HOST_A.hostId);

    await act(async () => {
      for (const listener of fake.refusedListeners) listener(HOST_A.hostId, "relay");
    });
    await settle(6);

    expect(app().activeHost?.id).toBe(HOST_A.hostId);
    expect(app().hosts.map((h) => h.id)).toEqual([HOST_A.hostId]);
  });
});
