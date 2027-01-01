// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudSession } from "../auth/protocol";

const fake = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  network: null as null | ((state: unknown) => void),
  start: vi.fn(),
  stop: vi.fn(),
  stoppedHostIds: [] as string[],
  restart: vi.fn(),
  openAuth: vi.fn(),
  unregisterPush: vi.fn(async (..._args: unknown[]) => undefined),
  syncPush: vi.fn(async (..._args: unknown[]) => undefined),
  signOutPairingSpy: vi.fn(),
}));

vi.mock("@react-native-community/netinfo", () => ({
  default: {
    addEventListener: (listener: (state: unknown) => void) => {
      fake.network = listener;
      return () => { fake.network = null; };
    },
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
vi.mock("expo-web-browser", () => ({
  openAuthSessionAsync: (...args: unknown[]) => fake.openAuth(...args),
  dismissAuthSession: vi.fn(),
}));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
  Linking: { getInitialURL: async () => null, addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "ios", constants: { interfaceIdiom: "phone" } },
}));
vi.mock("../notifications/local", () => ({
  handleNotificationEvent: vi.fn(),
  reconcileAllLocalNotifications: vi.fn(),
  restoreLocalNotifications: vi.fn(),
}));
vi.mock("../notifications/cloud-push", () => ({
  subscribeCloudPushTokenRotation: () => () => undefined,
  syncCloudPushRegistration: (...args: unknown[]) => fake.syncPush(...args),
  unregisterCloudPushRegistration: (...args: unknown[]) => fake.unregisterPush(...args),
}));
vi.mock("../notifications/store", () => ({
  loadNotificationSettings: vi.fn(async () => ({ allow: true, lockScreen: { show: true } })),
  onNotificationSettingsChanged: () => () => undefined,
}));
vi.mock("../pairing/account", async (original) => {
  const actual = await original<typeof import("../pairing/account")>();
  return {
    ...actual,
    discoverMachines: vi.fn(async () => ({ hosts: [], installationState: "ready" })),
    pairDiscoveredMachine: vi.fn(),
    signOutPairing: async (session: CloudSession, options?: { remote?: boolean }) => {
      fake.signOutPairingSpy(session, options);
      // Mirror real local behavior: remove only automatic hosts for this user, preserving explicit pairings.
      const { removeAutomaticHosts } = await import("../store/hosts");
      await removeAutomaticHosts(session.user.userId);
    },
  };
});
vi.mock("../pairing/errors", () => ({ pairingStep: (_step: string, work: () => unknown) => work() }));
vi.mock("../pairing/pair", () => ({ recoverPendingPairing: async () => null, pairFromOffer: vi.fn() }));
vi.mock("../transport/connection", () => ({
  CONNECTION_LOG_CAPACITY: 200,
  HostConnection: class {
    private hostId: string | null = null;
    start = (host: { id?: string }, cred: unknown) => {
      this.hostId = host?.id ?? null;
      fake.start(host, cred);
    };
    stop = () => {
      if (this.hostId) fake.stoppedHostIds.push(this.hostId);
      fake.stop();
    };
    restart = fake.restart;
    background() {}
    foreground() { return true; }
    networkChanged() {}
    retryNow() {}
    note() {}
    reportError() {}
    onStage() { return () => undefined; }
    onConnected() { return () => undefined; }
    onLog() { return () => undefined; }
    onEvent() { return () => undefined; }
    transport() { return null; }
  },
}));
vi.mock("../data/host-api", () => ({
  isSessionSummary: (value: unknown) => Boolean(value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string"),
  HostApi: class {
    resetConnection() {}
    describeHost = async () => null;
    summaries = async () => [];
    listVersion = () => null;
    rememberList() {}
  },
}));

const { AppProvider, useApp } = await import("./AppProvider");
const { readSession, refreshStoredSession, resetSessionCacheForTests } = await import("../auth/native");
const { savePairedHost } = await import("../store/hosts");
const { writeSaved } = await import("../data/transcript-cache");

const SESSION_KEY = "secure:terminalx.cloud.session.v1";
const EXPLICIT_HOST = {
  id: "host-explicit-1",
  label: "Work Mac",
  hostName: "Work Mac",
  publicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  endpoint: "ws://192.0.2.10:6768",
  lastConnectedAt: 200,
  provenance: { kind: "explicit" as const },
};
const AUTO_HOST = {
  id: "host-auto-1",
  label: "Studio Mac",
  hostName: "Studio Mac",
  publicKeyB64: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=",
  endpoint: "ws://192.0.2.20:6768",
  lastConnectedAt: 100,
  provenance: { kind: "automatic" as const, userId: "user-1" },
};
const EXPIRED_SESSION: CloudSession = {
  accessToken: "expired-access-token",
  refreshToken: "stored-refresh-token",
  expiresAt: Date.now() - 3_600_000,
  user: { userId: "user-1", email: "dev@example.com" },
};
const FRESH_SESSION: CloudSession = {
  accessToken: "fresh-access-token",
  refreshToken: "fresh-refresh-token",
  expiresAt: Date.now() + 3_600_000,
  user: { userId: "user-1", email: "dev@example.com" },
};
const NEW_USER_SESSION: CloudSession = {
  accessToken: "new-user-access",
  refreshToken: "new-user-refresh",
  expiresAt: Date.now() + 3_600_000,
  user: { userId: "user-2", email: "other@example.com" },
};
const SAVED_SUMMARIES = [
  { id: "s-1", title: "Saved session", project: "repo", worktree: "main", modified: "2026-11-01T00:00:00Z", tabs: [] },
];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const live: { current: ReturnType<typeof useApp> | null } = { current: null };
function Probe() {
  const app = useApp();
  useEffect(() => { live.current = app; });
  return null;
}

let root: Root | null = null;
const app = () => live.current!;
const settle = async (turns = 4) => {
  for (let i = 0; i < turns; i++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
};
const mount = async () => {
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(<AppProvider><Probe /></AppProvider>));
  await settle();
};

beforeEach(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  resetSessionCacheForTests();
  fake.storage.clear();
  fake.network = null;
  fake.start.mockReset();
  fake.stop.mockReset();
  fake.stoppedHostIds.length = 0;
  fake.restart.mockReset();
  fake.openAuth.mockReset();
  fake.unregisterPush.mockClear();
  fake.syncPush.mockClear();
  fake.signOutPairingSpy.mockClear();
  live.current = null;
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("non-blocking mobile cold boot with background cloud OAuth refresh", () => {
  it("reaches ready=true and connects the local paired Mac immediately even while cloud OAuth refresh hangs until the 30s timeout", async () => {
    vi.useFakeTimers();
    fake.storage.set(SESSION_KEY, JSON.stringify(EXPIRED_SESSION));
    await savePairedHost(EXPLICIT_HOST, { v: 1, deviceToken: "local-cred" });
    await writeSaved(EXPLICIT_HOST.id, "summaries", SAVED_SUMMARIES, 0);

    let refreshRequests = 0;
    let refreshAborted = false;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/auth/refresh")) {
        refreshRequests++;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            refreshAborted = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          }, { once: true });
        });
      }
      return Promise.resolve(jsonResponse(200, {}));
    }));

    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<AppProvider><Probe /></AppProvider>));
    // Flush microtasks only — zero wall/fake timer advancement!
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    // Cold boot is already ready and connected to the local Mac while OAuth refresh is still hung.
    expect(app().ready).toBe(true);
    expect(app().activeHost?.id).toBe(EXPLICIT_HOST.id);
    expect(app().sessions).toEqual(SAVED_SUMMARIES);
    expect(app().session).toEqual(EXPIRED_SESSION);
    expect(fake.start).toHaveBeenCalledExactlyOnceWith(EXPLICIT_HOST, { v: 1, deviceToken: "local-cred" });
    expect(refreshRequests).toBe(1);
    expect(refreshAborted).toBe(false);

    // Advance through the real 30s protocol timeout: offline/timeout must NOT sign out or disconnect the local Mac.
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(refreshAborted).toBe(true);
    expect(app().ready).toBe(true);
    expect(app().session).toEqual(EXPIRED_SESSION);
    expect(app().activeHost?.id).toBe(EXPLICIT_HOST.id);
    expect(app().error).toBeNull();
    expect(fake.stop).not.toHaveBeenCalled();
    expect(fake.storage.has(SESSION_KEY)).toBe(true);
  });

  it("updates cloud session state cleanly when background refresh succeeds after cold boot is already ready", async () => {
    fake.storage.set(SESSION_KEY, JSON.stringify(EXPIRED_SESSION));
    await savePairedHost(EXPLICIT_HOST, { v: 1, deviceToken: "local-cred" });

    const refresh = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/v1/auth/refresh")) return refresh.promise;
      return Promise.resolve(jsonResponse(200, {}));
    }));

    await mount();

    expect(app().ready).toBe(true);
    expect(app().activeHost?.id).toBe(EXPLICIT_HOST.id);
    expect(app().session).toEqual(EXPIRED_SESSION);
    expect(fake.start).toHaveBeenCalledTimes(1);

    // Background refresh completes with rotated tokens (e.g. after 400ms cellular or 3.5s slow 3G RTT).
    refresh.resolve(jsonResponse(200, FRESH_SESSION));
    await settle();

    expect(app().session).toEqual(FRESH_SESSION);
    expect(await readSession()).toEqual(FRESH_SESSION);
    expect(app().activeHost?.id).toBe(EXPLICIT_HOST.id);
    expect(fake.stop).not.toHaveBeenCalled();
    expect(app().error).toBeNull();
  });

  it("clears only cloud and automatic-host caches on background rejection while keeping an explicit local Mac and its local encryption key intact", async () => {
    const localCrypto = await import("../data/local-crypto");
    const clearKeySpy = vi.spyOn(localCrypto, "clearLocalStorageKey");
    fake.storage.set(SESSION_KEY, JSON.stringify(EXPIRED_SESSION));
    fake.storage.set("terminalx:connection-log:v1", JSON.stringify([{ id: "1", at: 1, level: "info", message: "boot" }]));
    fake.storage.set("terminalx:draft:host-auto-1:s-1:t-1", "sealed-auto-draft");
    fake.storage.set("terminalx:draft-id:host-auto-1:s-1:t-1", "{}");
    fake.storage.set("terminalx:draft:host-explicit-1:s-2:t-1", "sealed-explicit-draft");
    fake.storage.set("terminalx:draft-id:host-explicit-1:s-2:t-1", "{}");
    fake.storage.set("secure:terminalx.local.storage.key.v1", "key-material");
    await savePairedHost(EXPLICIT_HOST, { v: 1, deviceToken: "local-cred" });
    await savePairedHost(AUTO_HOST, { v: 1, deviceToken: "auto-cred" });
    await writeSaved(EXPLICIT_HOST.id, "summaries", SAVED_SUMMARIES, 0);
    await writeSaved(AUTO_HOST.id, "summaries", SAVED_SUMMARIES, 0);

    const refresh = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/v1/auth/refresh")) return refresh.promise;
      return Promise.resolve(jsonResponse(200, {}));
    }));

    await mount();

    expect(app().ready).toBe(true);
    expect(app().activeHost?.id).toBe(EXPLICIT_HOST.id);
    expect(fake.start).toHaveBeenCalledWith(EXPLICIT_HOST, { v: 1, deviceToken: "local-cred" });

    // Server terminally rejects the cloud refresh token in the background.
    refresh.resolve(jsonResponse(401, { error: "invalid_grant" }));
    await settle(6);

    // Cloud session and automatic account-host caches are cleared.
    expect(app().session).toBeNull();
    expect(fake.storage.has(SESSION_KEY)).toBe(false);
    expect(fake.storage.has("terminalx:draft:host-auto-1:s-1:t-1")).toBe(false);
    expect(fake.storage.has("terminalx:draft-id:host-auto-1:s-1:t-1")).toBe(false);
    expect([...fake.storage.keys()].some((k) => k.includes(AUTO_HOST.id))).toBe(false);
    expect(fake.unregisterPush).toHaveBeenCalledWith({ session: EXPIRED_SESSION, remote: false });
    expect(fake.signOutPairingSpy).toHaveBeenCalledTimes(1);

    // Explicit local paired Mac stays connected and its encryption key + caches are NOT wiped.
    expect(clearKeySpy).not.toHaveBeenCalled();
    expect(fake.storage.get("secure:terminalx.local.storage.key.v1")).toBe("key-material");
    expect(fake.storage.has("terminalx:connection-log:v1")).toBe(true);
    expect(fake.storage.get("terminalx:draft:host-explicit-1:s-2:t-1")).toBe("sealed-explicit-draft");
    expect(fake.storage.get("terminalx:draft-id:host-explicit-1:s-2:t-1")).toBe("{}");
    expect([...fake.storage.keys()].some((k) => k.includes(EXPLICIT_HOST.id) && k.includes("summaries"))).toBe(true);
    expect(fake.stoppedHostIds).not.toContain(EXPLICIT_HOST.id);
    expect(app().activeHost?.id).toBe(EXPLICIT_HOST.id);
    expect(app().hosts.map((host) => host.id)).toEqual([EXPLICIT_HOST.id]);
  });

  it("stops the connection, runs full S-48 purge, and removes the host when background refresh is rejected for an automatic account-paired Mac", async () => {
    fake.storage.set(SESSION_KEY, JSON.stringify(EXPIRED_SESSION));
    fake.storage.set("terminalx:connection-log:v1", JSON.stringify([{ id: "1", at: 1, level: "info", message: "boot" }]));
    fake.storage.set("terminalx:draft:host-auto-1:s-1:t-1", "sealed-auto-draft");
    fake.storage.set("terminalx:draft-id:host-auto-1:s-1:t-1", "{}");
    fake.storage.set("secure:terminalx.local.storage.key.v1", "key-material");
    await savePairedHost(AUTO_HOST, { v: 1, deviceToken: "auto-cred" });

    const refresh = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/v1/auth/refresh")) return refresh.promise;
      return Promise.resolve(jsonResponse(200, {}));
    }));

    await mount();

    expect(app().ready).toBe(true);
    expect(app().activeHost?.id).toBe(AUTO_HOST.id);

    refresh.resolve(jsonResponse(401, { error: "session_revoked" }));
    await settle(6);

    expect(fake.stop).toHaveBeenCalled();
    expect(app().activeHost).toBeNull();
    expect(app().sessions).toEqual([]);
    expect(app().session).toBeNull();
    expect(app().hosts).toEqual([]);
    expect(fake.storage.has("terminalx:connection-log:v1")).toBe(false);
    expect(fake.storage.has("terminalx:draft:host-auto-1:s-1:t-1")).toBe(false);
    expect(fake.storage.has("terminalx:draft-id:host-auto-1:s-1:t-1")).toBe(false);
    expect(fake.storage.has("secure:terminalx.local.storage.key.v1")).toBe(false);
  });

  it("ignores a stale background refresh that resolves refreshed after a manual signOut", async () => {
    fake.storage.set(SESSION_KEY, JSON.stringify(EXPIRED_SESSION));
    await savePairedHost(EXPLICIT_HOST, { v: 1, deviceToken: "local-cred" });

    const refresh = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/v1/auth/refresh")) return refresh.promise;
      return Promise.resolve(jsonResponse(200, {}));
    }));

    await mount();
    expect(app().ready).toBe(true);
    expect(app().session).toEqual(EXPIRED_SESSION);

    // User manually signs out while the cold-boot background refresh is still in flight.
    await act(async () => { await app().signOut(); });
    await settle();
    expect(app().session).toBeNull();
    expect(fake.storage.has(SESSION_KEY)).toBe(false);
    expect(fake.signOutPairingSpy).toHaveBeenCalledTimes(1);

    // Late background refresh returns fresh tokens for the signed-out session: must be ignored.
    refresh.resolve(jsonResponse(200, FRESH_SESSION));
    await settle(6);

    expect(app().session).toBeNull();
    expect(fake.storage.has(SESSION_KEY)).toBe(false);
    expect(fake.signOutPairingSpy).toHaveBeenCalledTimes(1);
  });

  it("does not re-run teardown when a stale background refresh resolves rejected after a manual signOut", async () => {
    fake.storage.set(SESSION_KEY, JSON.stringify(EXPIRED_SESSION));
    const refresh = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/v1/auth/refresh")) return refresh.promise;
      return Promise.resolve(jsonResponse(200, {}));
    }));

    await mount();
    await act(async () => { await app().signOut(); });
    await settle();

    expect(fake.signOutPairingSpy).toHaveBeenCalledTimes(1);
    expect(fake.unregisterPush).toHaveBeenCalledTimes(1);

    refresh.resolve(jsonResponse(401, { error: "invalid_grant" }));
    await settle(6);

    expect(app().session).toBeNull();
    expect(fake.signOutPairingSpy).toHaveBeenCalledTimes(1);
    expect(fake.unregisterPush).toHaveBeenCalledTimes(1);
  });

  it("never overwrites or tears down a newer sign-in when an earlier background refresh settles later", async () => {
    fake.storage.set(SESSION_KEY, JSON.stringify(EXPIRED_SESSION));
    const refresh = deferred<Response>();
    fake.openAuth.mockImplementation(async () => ({
      type: "success",
      url: `terminalx://auth/callback?code=new-code&state=${encodeURIComponent(fake.storage.get("secure:terminalx.cloud.pkce.state") ?? "")}`,
    }));
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/v1/auth/refresh")) return refresh.promise;
      if (url.endsWith("/v1/auth/session")) return Promise.resolve(jsonResponse(200, NEW_USER_SESSION));
      return Promise.resolve(jsonResponse(200, {}));
    }));

    await mount();
    expect(app().session).toEqual(EXPIRED_SESSION);

    // User signs out and immediately signs in as a new account while the original cold-boot refresh is still in flight.
    await act(async () => { await app().signOut(); });
    await act(async () => { await app().signIn(); });
    await settle();
    expect(app().session).toEqual(NEW_USER_SESSION);
    expect(fake.signOutPairingSpy).toHaveBeenCalledTimes(1);

    // Original background refresh now rejects: must NOT clear the newer sign-in.
    refresh.resolve(jsonResponse(401, { error: "invalid_grant" }));
    await settle(6);

    expect(app().session).toEqual(NEW_USER_SESSION);
    expect(await readSession()).toEqual(NEW_USER_SESSION);
    expect(fake.signOutPairingSpy).toHaveBeenCalledTimes(1);
  });

  it("aborts background refresh side effects cleanly if AppProvider unmounts before refresh settles", async () => {
    fake.storage.set(SESSION_KEY, JSON.stringify(EXPIRED_SESSION));
    const refresh = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/v1/auth/refresh")) return refresh.promise;
      return Promise.resolve(jsonResponse(200, {}));
    }));

    await mount();
    expect(app().ready).toBe(true);

    await act(async () => root!.unmount());
    root = null;

    refresh.resolve(jsonResponse(401, { error: "invalid_grant" }));
    await settle(4);

    expect(fake.signOutPairingSpy).not.toHaveBeenCalled();
    expect(fake.unregisterPush).not.toHaveBeenCalled();
  });

  it("survives offline and flapping networks during cold boot, keeping the local Mac connected and refreshing once online", async () => {
    fake.storage.set(SESSION_KEY, JSON.stringify(EXPIRED_SESSION));
    await savePairedHost(EXPLICIT_HOST, { v: 1, deviceToken: "local-cred" });

    let attempt = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/v1/auth/refresh")) {
        attempt++;
        if (attempt === 1) throw new TypeError("Network request failed");
        if (attempt === 2) return jsonResponse(503, { error: "temporarily_unavailable" });
        return jsonResponse(200, FRESH_SESSION);
      }
      return jsonResponse(200, {});
    }));

    await mount();

    // Cold boot succeeded despite offline auth failure; local Mac is connected and cloud session is preserved.
    expect(app().ready).toBe(true);
    expect(app().activeHost?.id).toBe(EXPLICIT_HOST.id);
    expect(app().session).toEqual(EXPIRED_SESSION);
    expect(app().error).toBeNull();
    expect(fake.stop).not.toHaveBeenCalled();
    expect(attempt).toBe(1);

    // Network flaps offline -> online (503) -> offline -> online (200).
    await act(async () => fake.network!({ type: "none", isConnected: false, details: null }));
    await act(async () => fake.network!({ type: "cellular", isConnected: true, details: { cellularGeneration: "3g" } }));
    await settle();
    expect(attempt).toBe(2);
    expect(app().session).toEqual(EXPIRED_SESSION);
    expect(app().activeHost?.id).toBe(EXPLICIT_HOST.id);
    expect(fake.stop).not.toHaveBeenCalled();

    // Next online transition retries via refreshStoredSession() and succeeds; CloudProvider on-demand calls see fresh tokens too.
    await act(async () => fake.network!({ type: "none", isConnected: false, details: null }));
    await act(async () => fake.network!({ type: "wifi", isConnected: true, details: { ipAddress: "192.0.2.50" } }));
    await settle();

    expect(attempt).toBe(3);
    expect(app().session).toEqual(FRESH_SESSION);
    expect(await refreshStoredSession()).toEqual({ status: "fresh", session: FRESH_SESSION });
    expect(app().activeHost?.id).toBe(EXPLICIT_HOST.id);
    expect(fake.stop).not.toHaveBeenCalled();
  });

  it("never lets a stale background refresh overwrite or tear down a newer reauthenticate() session", async () => {
    fake.storage.set(SESSION_KEY, JSON.stringify(EXPIRED_SESSION));
    const reauthed: CloudSession = {
      accessToken: "reauthed-access",
      refreshToken: "reauthed-refresh",
      expiresAt: Date.now() + 3_600_000,
      user: EXPIRED_SESSION.user,
    };
    const refresh = deferred<Response>();
    fake.openAuth.mockImplementation(async () => ({
      type: "success",
      url: `terminalx://auth/callback?code=reauth-code&state=${encodeURIComponent(fake.storage.get("secure:terminalx.cloud.pkce.state") ?? "")}`,
    }));
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/v1/auth/refresh")) return refresh.promise;
      if (url.endsWith("/v1/auth/session")) return Promise.resolve(jsonResponse(200, reauthed));
      return Promise.resolve(jsonResponse(200, {}));
    }));

    await mount();
    expect(app().ready).toBe(true);

    // Start reauthenticate() while cold-boot refresh is in flight; native.ts waits for refreshInFlight before replacing,
    // so resolve the old refresh as rejected right as reauthenticate completes.
    let reauthResult!: Promise<string>;
    await act(async () => { reauthResult = app().reauthenticate(); });
    await settle();
    refresh.resolve(jsonResponse(401, { error: "invalid_grant" }));
    await act(async () => { expect(await reauthResult).toBe("signed-in"); });
    await settle(6);

    expect(app().session).toEqual(reauthed);
    expect(await readSession()).toEqual(reauthed);
    expect(fake.signOutPairingSpy).not.toHaveBeenCalled();
    expect(fake.unregisterPush).not.toHaveBeenCalled();
  });

  it("cancels an in-flight automatic-host cold-boot connection if background refresh rejects before credentials finish loading", async () => {
    fake.storage.set(SESSION_KEY, JSON.stringify(EXPIRED_SESSION));
    await savePairedHost(AUTO_HOST, { v: 1, deviceToken: "auto-cred" });

    // Hold credential read for the automatic host while background refresh immediately rejects.
    const secureStore = await import("expo-secure-store");
    const origGet = secureStore.getItemAsync;
    const credGate = deferred<string | null>();
    vi.spyOn(secureStore, "getItemAsync").mockImplementation((key, options) => {
      if (key === `terminalx.mobile-relay.credentials.${AUTO_HOST.id}`) return credGate.promise;
      return origGet(key, options);
    });
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.endsWith("/v1/auth/refresh")) return Promise.resolve(jsonResponse(401, { error: "invalid_grant" }));
      return Promise.resolve(jsonResponse(200, {}));
    }));

    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<AppProvider><Probe /></AppProvider>));
    await settle(6);

    // Now release the credential read after rejection already ran.
    credGate.resolve(JSON.stringify({ v: 1, deviceToken: "auto-cred" }));
    await settle(4);

    expect(fake.start).not.toHaveBeenCalled();
    expect(app().activeHost).toBeNull();
    expect(app().session).toBeNull();
    expect(app().hosts).toEqual([]);
    expect(app().ready).toBe(true);
  });
});
