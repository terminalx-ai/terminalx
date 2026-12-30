import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@terminalx/portable/events";

const mocks = vi.hoisted(() => ({
  asyncStorage: new Map<string, string>(),
  secureStore: new Map<string, string>(),
  secureSetOpts: [] as unknown[],
  secureGetError: null as Error | null,
  secureSetError: null as Error | null,
  secureGetHook: null as ((key: string, next: () => Promise<string | null>) => Promise<string | null>) | null,
  secureSetHook: null as ((key: string, value: string, opts: unknown, next: () => Promise<void>) => Promise<void>) | null,
  secureDeleteHook: null as ((key: string, next: () => Promise<void>) => Promise<void>) | null,
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => mocks.asyncStorage.get(key) ?? null,
    setItem: async (key: string, value: string) => { mocks.asyncStorage.set(key, value); },
    removeItem: async (key: string) => { mocks.asyncStorage.delete(key); },
    getAllKeys: async () => [...mocks.asyncStorage.keys()],
    multiGet: async (keys: string[]) => keys.map((key) => [key, mocks.asyncStorage.get(key) ?? null]),
    multiSet: async (pairs: [string, string][]) => { for (const [k, v] of pairs) mocks.asyncStorage.set(k, v); },
    multiRemove: async (keys: string[]) => { for (const k of keys) mocks.asyncStorage.delete(k); },
  },
}));

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async (key: string) => {
    const run = async () => {
      if (mocks.secureGetError) throw mocks.secureGetError;
      return mocks.secureStore.get(key) ?? null;
    };
    return mocks.secureGetHook ? mocks.secureGetHook(key, run) : run();
  },
  setItemAsync: async (key: string, value: string, opts?: unknown) => {
    const run = async () => {
      if (mocks.secureSetError) throw mocks.secureSetError;
      mocks.secureSetOpts.push(opts);
      mocks.secureStore.set(key, value);
    };
    return mocks.secureSetHook ? mocks.secureSetHook(key, value, opts, run) : run();
  },
  deleteItemAsync: async (key: string) => {
    const run = async () => { mocks.secureStore.delete(key); };
    return mocks.secureDeleteHook ? mocks.secureDeleteHook(key, run) : run();
  },
}));

const {
  clearLocalStorageKey,
  getLocalStorageKey,
  isSealedLocalEnvelope,
  LOCAL_STORAGE_KEY,
  openLocalString,
  resetLocalStorageKeyCacheForTests,
  sealLocalString,
} = await import("./local-crypto");
const { cacheEpoch, clearTranscriptCaches, readCache, readSaved, writeCache, writeSaved } = await import("./transcript-cache");

beforeEach(async () => {
  mocks.asyncStorage.clear();
  mocks.secureStore.clear();
  mocks.secureSetOpts.length = 0;
  mocks.secureGetError = null;
  mocks.secureSetError = null;
  mocks.secureGetHook = null;
  mocks.secureSetHook = null;
  mocks.secureDeleteHook = null;
  resetLocalStorageKeyCacheForTests();
  await clearTranscriptCaches();
});

describe("S-48: encrypted local-host transcripts, saved summaries, drafts, and sign-out purge", () => {
  it("encrypts local strings with AES-256-GCM under a device-bound SecureStore key and binds AAD to purpose", async () => {
    const secretDraft = "Fix the production API key rotation in billing.ts";
    const purpose = "terminalx:draft:host-1:s-1:t-1";
    const sealed = await sealLocalString(secretDraft, purpose);

    expect(isSealedLocalEnvelope(sealed)).toBe(true);
    expect(sealed).not.toContain("production API key");
    expect(mocks.secureStore.has(LOCAL_STORAGE_KEY)).toBe(true);
    expect(mocks.secureSetOpts[0]).toEqual({ keychainAccessible: 1 });

    // Same purpose decrypts cleanly (even after process restart / cache clear).
    resetLocalStorageKeyCacheForTests();
    expect(await openLocalString(sealed, purpose)).toBe(secretDraft);

    // Wrong purpose (AAD mismatch) fails to decrypt.
    expect(await openLocalString(sealed, "terminalx:draft:host-1:s-2:t-1")).toBeNull();

    // After key deletion on sign-out, previously encrypted blobs cannot be decrypted.
    await clearLocalStorageKey();
    expect(mocks.secureStore.has(LOCAL_STORAGE_KEY)).toBe(false);
    expect(await openLocalString(sealed, purpose)).toBeNull();
  });

  it("stores transcript chunks and saved summaries encrypted in AsyncStorage and purges drafts + draft-ids on clearTranscriptCaches", async () => {
    const events: AgentEvent[] = [{
      id: "ev-1",
      seq: 1,
      sessionId: "s-1",
      tabId: "t-1",
      harness: "claude",
      ts: "2026-11-28T00:00:00Z",
      payload: { type: "user_message", text: "TOP_SECRET_PROMPT_CONTENT" },
    } as AgentEvent];

    await writeCache("host-1", "s-1", "t-1", { events, hasEarlier: false });
    await writeSaved("host-1", "summaries", [{ id: "s-1", lastPrompt: "TOP_SECRET_SUMMARY" }], cacheEpoch("host-1"));

    // No raw AsyncStorage value contains plaintext conversation or summary content.
    for (const value of mocks.asyncStorage.values()) {
      expect(value).not.toContain("TOP_SECRET_PROMPT_CONTENT");
      expect(value).not.toContain("TOP_SECRET_SUMMARY");
    }

    // Round-trip reads still return exact decrypted data.
    expect((await readCache("host-1", "s-1", "t-1")).events).toEqual(events);
    expect(await readSaved("host-1", "summaries", (v): v is unknown[] => Array.isArray(v))).toEqual([
      { id: "s-1", lastPrompt: "TOP_SECRET_SUMMARY" },
    ]);

    // Drafts and draft-ids are purged along with transcripts on clearTranscriptCaches().
    mocks.asyncStorage.set("terminalx:draft:host-1:s-1:t-1", await sealLocalString("unsent", "terminalx:draft:host-1:s-1:t-1"));
    mocks.asyncStorage.set("terminalx:draft-id:host-1:s-1:t-1", JSON.stringify({ id: "1", content: "abc" }));
    await clearTranscriptCaches();
    expect(mocks.asyncStorage.size).toBe(0);
  });

  it("migrates an existing Keychain entry to AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY without rotating the key", async () => {
    const purpose = "terminalx:draft:host-1:s-1:t-1";
    const sealed = await sealLocalString("keep-me", purpose);
    const originalRaw = mocks.secureStore.get(LOCAL_STORAGE_KEY)!;

    // Simulate process restart with an existing Keychain entry written under the older accessibility.
    resetLocalStorageKeyCacheForTests();
    mocks.secureSetOpts.length = 0;

    expect(await openLocalString(sealed, purpose)).toBe("keep-me");
    expect(mocks.secureStore.get(LOCAL_STORAGE_KEY)).toBe(originalRaw);
    expect(mocks.secureSetOpts).toEqual([{ keychainAccessible: 1 }]);

    // Even if the in-place accessibility upgrade write fails, reading the existing key still succeeds.
    resetLocalStorageKeyCacheForTests();
    mocks.secureSetError = new Error("Calling the 'setValueWithKeyAsync' function has failed\n→ Caused by: User interaction is not allowed.");
    expect(await openLocalString(sealed, purpose)).toBe("keep-me");
  });

  it("does not rotate or overwrite the key when Keychain refuses reads while locked", async () => {
    const purpose = "terminalx:draft:host-1:s-1:t-1";
    const sealed = await sealLocalString("preserved", purpose);
    const originalRaw = mocks.secureStore.get(LOCAL_STORAGE_KEY)!;

    resetLocalStorageKeyCacheForTests();
    mocks.secureGetError = new Error("Calling the 'getValueWithKeyAsync' function has failed\n→ Caused by: User interaction is not allowed.");
    await expect(openLocalString(sealed, purpose)).rejects.toThrow("User interaction is not allowed.");
    expect(mocks.secureStore.get(LOCAL_STORAGE_KEY)).toBe(originalRaw);

    // Once unlocked, the original key still decrypts existing data.
    mocks.secureGetError = null;
    expect(await openLocalString(sealed, purpose)).toBe("preserved");
  });

  it("never resurrects a deleted pre-sign-out key when clearLocalStorageKey races with getLocalStorageKey", async () => {
    const purpose = "terminalx:draft:host-1:s-1:t-1";
    const sealed = await sealLocalString("secret-before-signout", purpose);
    const originalRaw = mocks.secureStore.get(LOCAL_STORAGE_KEY)!;

    // Case 1: clearLocalStorageKey() runs while getItemAsync() is pending for an existing key.
    // The stale read must not run the migration setItemAsync() after sign-out.
    resetLocalStorageKeyCacheForTests();
    mocks.secureSetOpts.length = 0;
    let releaseGet!: () => void;
    mocks.secureGetHook = async (_key, next) => {
      const value = await next();
      await new Promise<void>((resolve) => { releaseGet = resolve; });
      return value;
    };
    const pendingRead = getLocalStorageKey();
    await Promise.resolve();
    const clearDuringGet = clearLocalStorageKey();
    releaseGet();
    await Promise.all([pendingRead, clearDuringGet]);
    mocks.secureGetHook = null;
    expect(mocks.secureSetOpts).toEqual([]);
    expect(mocks.secureStore.has(LOCAL_STORAGE_KEY)).toBe(false);
    expect(await openLocalString(sealed, purpose)).toBeNull();

    // Case 2: clearLocalStorageKey() runs while an accessibility migration setItemAsync() is already in flight.
    // clearLocalStorageKey() must wait for setItemAsync() to finish before deleting the key.
    resetLocalStorageKeyCacheForTests();
    mocks.secureStore.set(LOCAL_STORAGE_KEY, originalRaw);
    let setStarted!: () => void;
    const setEntered = new Promise<void>((resolve) => { setStarted = resolve; });
    let releaseSet!: () => void;
    mocks.secureSetHook = async (_key, _value, _opts, next) => {
      setStarted();
      await new Promise<void>((resolve) => { releaseSet = resolve; });
      await next();
    };
    const migratingRead = getLocalStorageKey();
    await setEntered;
    const clearDuringSet = clearLocalStorageKey();
    releaseSet();
    await Promise.all([migratingRead, clearDuringSet]);
    mocks.secureSetHook = null;
    expect(mocks.secureStore.has(LOCAL_STORAGE_KEY)).toBe(false);
    expect(await openLocalString(sealed, purpose)).toBeNull();

    // Case 3: clearLocalStorageKey() runs while fresh key creation setItemAsync() is in flight,
    // and a new getLocalStorageKey() starts before deleteItemAsync() finishes.
    resetLocalStorageKeyCacheForTests();
    mocks.secureStore.clear();
    let createSetStarted!: () => void;
    const createSetEntered = new Promise<void>((resolve) => { createSetStarted = resolve; });
    let releaseCreateSet!: () => void;
    mocks.secureSetHook = async (_key, _value, _opts, next) => {
      createSetStarted();
      await new Promise<void>((resolve) => { releaseCreateSet = resolve; });
      await next();
    };
    let deleteStarted!: () => void;
    const deleteEntered = new Promise<void>((resolve) => { deleteStarted = resolve; });
    let releaseDelete!: () => void;
    mocks.secureDeleteHook = async (_key, next) => {
      deleteStarted();
      await new Promise<void>((resolve) => { releaseDelete = resolve; });
      await next();
    };
    const creating = getLocalStorageKey();
    await createSetEntered;
    const clearDuringCreate = clearLocalStorageKey();
    releaseCreateSet();
    await deleteEntered;
    mocks.secureSetHook = null;
    const afterSignOut = getLocalStorageKey();
    releaseDelete();
    const [preKey, postKey] = await Promise.all([creating, afterSignOut, clearDuringCreate]);
    mocks.secureDeleteHook = null;
    expect(Buffer.from(postKey).equals(Buffer.from(preKey))).toBe(false);
    expect(mocks.secureStore.has(LOCAL_STORAGE_KEY)).toBe(true);
  });
});
