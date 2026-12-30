import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import * as ExpoCrypto from "expo-crypto";
import type { AgentEvent } from "@terminalx/portable/events";
import { keepPrefetched } from "./prefetch";
import {
  createExpoSqliteDriver,
  createSqliteOfflineCache,
  getSealedCachedJson,
  putSealedCachedJson,
  registerOfflineSqliteDriver,
  type ExpoSqliteDatabaseLike,
  type OfflineCacheStore,
  type OfflineSqliteDriver,
  type SqliteValue,
} from "../storage/offlineCache";
import {
  clearLocalStorageKey,
  isSealedLocalEnvelope,
  resetLocalStorageKeyCacheForTests,
  sealLocalString,
} from "./local-crypto";
import {
  cacheEpoch,
  clearTranscriptCaches,
  configureTranscriptOfflineCache,
  getActiveTranscriptCacheBackend,
  pruneOfflineTranscriptCache,
  readCache,
  readSaved,
  reclaimOrphanChunks,
  resetTranscriptOfflineCacheForAutoDetect,
  savedCursors,
  writeCache,
  writeSaved,
  type SyncCursor,
} from "./transcript-cache";

const asyncStorage = vi.hoisted(() => new Map<string, string>());
const getAllKeysCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => asyncStorage.get(key) ?? null,
    setItem: async (key: string, value: string) => { asyncStorage.set(key, value); },
    removeItem: async (key: string) => { asyncStorage.delete(key); },
    getAllKeys: async () => { getAllKeysCalls.count++; return [...asyncStorage.keys()]; },
    multiGet: async (keys: string[]) => keys.map((key) => [key, asyncStorage.get(key) ?? null]),
    multiSet: async (pairs: [string, string][]) => { for (const [k, v] of pairs) asyncStorage.set(k, v); },
    multiRemove: async (keys: string[]) => { for (const k of keys) asyncStorage.delete(k); },
  },
}));

/** Minimal in-memory SQLite fake matching `expo-sqlite` async methods. */
function createFakeExpoSqlite() {
  const meta = new Map<string, string>();
  const rows = new Map<string, { host_id: string; kind: string; id: string; payload: string; updated_at_ms: number }>();

  const db: ExpoSqliteDatabaseLike = {
    async execAsync(sql: string) {
      if (/DROP TABLE IF EXISTS rows/i.test(sql)) rows.clear();
    },
    async runAsync(sql: string, ...params: SqliteValue[]) {
      if (/DELETE FROM meta/i.test(sql)) {
        meta.clear();
      } else if (/INSERT INTO meta/i.test(sql)) {
        meta.set(String(params[0]), String(params[1]));
      } else if (/DELETE FROM rows WHERE host_id = \? AND kind = \? AND id = \?/i.test(sql)) {
        rows.delete(`${params[0]}:${params[1]}:${params[2]}`);
      } else if (/DELETE FROM rows WHERE host_id = \?/i.test(sql)) {
        for (const [k, v] of rows) {
          if (v.host_id === String(params[0])) rows.delete(k);
        }
      } else if (/DELETE FROM rows$/i.test(sql.trim())) {
        rows.clear();
      } else if (/INSERT INTO rows/i.test(sql)) {
        const [host_id, kind, id, payload, updated_at_ms] = params;
        rows.set(`${host_id}:${kind}:${id}`, {
          host_id: String(host_id),
          kind: String(kind),
          id: String(id),
          payload: String(payload),
          updated_at_ms: Number(updated_at_ms),
        });
      }
    },
    async getAllAsync<Row>(sql: string, ...params: SqliteValue[]): Promise<Row[]> {
      if (/FROM meta/i.test(sql)) {
        const value = meta.get(String(params[0]));
        return (value !== undefined ? [{ value }] : []) as Row[];
      }
      if (/AS bytes/i.test(sql)) {
        return [...rows.values()]
          .sort((a, b) => a.host_id.localeCompare(b.host_id) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
          .map((r) => ({
            host_id: r.host_id,
            kind: r.kind,
            id: r.id,
            bytes: new TextEncoder().encode(r.payload).byteLength,
            updated_at_ms: r.updated_at_ms,
          })) as Row[];
      }
      const hostId = String(params[0]);
      const kindMatch = sql.match(/kind IN \(([^)]+)\)/i);
      const kindCount = kindMatch ? kindMatch[1].split(",").length : 0;
      const kinds = new Set(params.slice(1, 1 + kindCount).map(String));
      const idValues = /AND id IN/i.test(sql) ? new Set(params.slice(1 + kindCount).map(String)) : null;
      const filtered = [...rows.values()].filter((r) => {
        if (r.host_id !== hostId) return false;
        if (!kinds.has(r.kind)) return false;
        if (idValues && !idValues.has(r.id)) return false;
        return true;
      });
      return filtered.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id)) as Row[];
    },
    async withExclusiveTransactionAsync(task) {
      await task(db);
    },
  };

  const driver: OfflineSqliteDriver = createExpoSqliteDriver(async () => db, "test.db");
  return { db, driver, meta, rows };
}

const event = (seq: number, session = "session", tab = "tab", text = `turn ${seq}`): AgentEvent => ({
  id: `event-${seq}`,
  seq,
  sessionId: session,
  tabId: tab,
  harness: "claude",
  ts: "2026-12-11T00:00:00Z",
  payload: { type: "user_message", text },
} as AgentEvent);

const range = (from: number, to: number, session = "session", tab = "tab") =>
  Array.from({ length: to - from + 1 }, (_, i) => event(from + i, session, tab));

const cursor = (offset: number): SyncCursor => ({
  offset,
  digest: createHash("sha256").update(String(offset)).digest("hex"),
});

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

beforeEach(async () => {
  asyncStorage.clear();
  registerOfflineSqliteDriver(null);
  resetTranscriptOfflineCacheForAutoDetect();
  resetLocalStorageKeyCacheForTests();
  await clearTranscriptCaches();
  getAllKeysCalls.count = 0;
});

afterEach(() => {
  registerOfflineSqliteDriver(null);
  resetTranscriptOfflineCacheForAutoDetect();
});

describe("offlineCache encrypted SQLite bridge in transcript-cache", () => {
  it("auto-detects a registered expo-sqlite driver, seals every SQLite row with AES-256-GCM, and detects tampering", async () => {
    const { driver, rows } = createFakeExpoSqlite();
    registerOfflineSqliteDriver(driver);
    resetTranscriptOfflineCacheForAutoDetect();

    expect(getActiveTranscriptCacheBackend()).toBe("sqlite");

    const secretEvents = [
      event(1, "s1", "t1", "TOP_SECRET_SQLITE_PROMPT"),
      event(2, "s1", "t1", "SECOND_CONFIDENTIAL_TURN"),
    ];
    await writeCache("host-a", "s1", "t1", { events: secretEvents, cursor: cursor(2), hasEarlier: false });
    await writeSaved("host-a", "summaries", [{ id: "s1", title: "SECRET_SESSION_TITLE" }], cacheEpoch("host-a"));

    // Verify zero plaintext leakage across all SQLite rows and AsyncStorage.
    expect(rows.size).toBeGreaterThanOrEqual(3);
    for (const row of rows.values()) {
      expect(isSealedLocalEnvelope(row.payload)).toBe(true);
      expect(row.payload).not.toContain("TOP_SECRET_SQLITE_PROMPT");
      expect(row.payload).not.toContain("SECOND_CONFIDENTIAL_TURN");
      expect(row.payload).not.toContain("SECRET_SESSION_TITLE");
      expect(row.payload).not.toContain("chunks");
    }
    expect(asyncStorage.size).toBe(0);

    // Round-trip reads decrypt accurately, including after simulated restart (fresh key cache).
    resetLocalStorageKeyCacheForTests();
    expect(await readCache("host-a", "s1", "t1")).toEqual({
      events: secretEvents,
      cursor: cursor(2),
      hasEarlier: false,
    });
    expect(await savedCursors("host-a", 10)).toEqual([
      { sessionId: "s1", tabId: "t1", cursor: cursor(2) },
    ]);
    expect(await readSaved("host-a", "summaries", (v): v is unknown[] => Array.isArray(v))).toEqual([
      { id: "s1", title: "SECRET_SESSION_TITLE" },
    ]);

    // Incremental append adds to the SQLite transcript chunks cleanly.
    const appended = [...secretEvents, event(3, "s1", "t1", "THIRD_TURN")];
    await writeCache("host-a", "s1", "t1", { events: appended, cursor: cursor(3), hasEarlier: false }, undefined, 1);
    expect((await readCache("host-a", "s1", "t1")).events).toEqual(appended);

    // Tampering a stored chunk ciphertext fails SHA-256 + GCM integrity check.
    const chunkRow = [...rows.values()].find((r) => r.kind === "transcript")!;
    const env = JSON.parse(chunkRow.payload) as { ct: string };
    chunkRow.payload = JSON.stringify({ ...env, ct: (env.ct[0] === "A" ? "B" : "A") + env.ct.slice(1) });
    expect(await readCache("host-a", "s1", "t1")).toEqual({ events: [], hasEarlier: false });

    // Replacing an unreadable transcript cleans up its stale chunk rows.
    await writeCache("host-a", "s1", "t1", { events: [event(10, "s1", "t1", "fresh")], cursor: cursor(10), hasEarlier: false });
    expect((await readCache("host-a", "s1", "t1")).events).toHaveLength(1);

    // After sign-out key purge, previously encrypted SQLite rows cannot be read.
    await clearLocalStorageKey();
    expect(await readCache("host-a", "s1", "t1")).toEqual({ events: [], hasEarlier: false });
    expect(await readSaved("host-a", "summaries", (v): v is unknown[] => Array.isArray(v))).toBeNull();
  });

  it("performs one-time migration from legacy AsyncStorage (v3, v2, v1, saved) into sealed SQLite and removes legacy keys while keeping drafts", async () => {
    // Seed legacy AsyncStorage with:
    // 1. Legacy v3 (pre-S-48 plaintext chunk + sealed chunk)
    const v3PlainChunk = JSON.stringify(range(1, 2, "s-v3", "t1"));
    const v3SealedKey = "terminalx:transcript:v3c:" + JSON.stringify(["host-m", "s-v3", "t1", "c2"]);
    const v3SealedChunk = await sealLocalString(JSON.stringify(range(3, 4, "s-v3", "t1")), v3SealedKey);
    const v3PlainKey = "terminalx:transcript:v3c:" + JSON.stringify(["host-m", "s-v3", "t1", "c1"]);
    const v3IdxData = JSON.stringify({
      cursor: cursor(4),
      hasEarlier: false,
      savedAt: 5000,
      chunks: [
        { id: "c1", count: 2, checksum: sha256Hex(v3PlainChunk) },
        { id: "c2", count: 2, checksum: sha256Hex(v3SealedChunk) },
      ],
    });
    asyncStorage.set(v3PlainKey, v3PlainChunk);
    asyncStorage.set(v3SealedKey, v3SealedChunk);
    asyncStorage.set(
      "terminalx:transcript:v3:" + JSON.stringify(["host-m", "s-v3", "t1"]),
      JSON.stringify({ schema: 3, data: v3IdxData, checksum: sha256Hex(v3IdxData) }),
    );

    // 2. Legacy v2 single-value plaintext transcript
    const v2Data = JSON.stringify({ events: [event(1, "s-v2", "t1", "LEGACY_V2_SECRET")], cursor: cursor(1), hasEarlier: true });
    asyncStorage.set(
      "terminalx:transcript:v2:" + JSON.stringify(["host-m", "s-v2", "t1"]),
      JSON.stringify({ schema: 2, data: v2Data, checksum: sha256Hex(v2Data) }),
    );

    // 3. Legacy v1 raw-array plaintext transcript
    asyncStorage.set(
      "terminalx:transcript:host-m:s-v1:t1",
      JSON.stringify([event(1, "s-v1", "t1", "LEGACY_V1_SECRET")]),
    );

    // 4. Legacy saved summary (plaintext)
    asyncStorage.set(
      "terminalx:saved:v1:" + JSON.stringify(["host-m", "features"]),
      JSON.stringify({ terminal: 1 }),
    );

    // 5. Unsent composer draft (must NOT be removed by migration, only by clearTranscriptCaches)
    const draftKey = "terminalx:draft:host-m:s-v3:t1";
    asyncStorage.set(draftKey, await sealLocalString("unsent prompt", draftKey));

    // Activate SQLite offlineCache backend.
    const { driver, rows } = createFakeExpoSqlite();
    configureTranscriptOfflineCache(driver);

    // First read triggers one-time migration.
    expect(await readCache("host-m", "s-v3", "t1")).toEqual({
      events: range(1, 4, "s-v3", "t1"),
      cursor: cursor(4),
      hasEarlier: false,
    });
    expect(await readCache("host-m", "s-v2", "t1")).toEqual({
      events: [event(1, "s-v2", "t1", "LEGACY_V2_SECRET")],
      cursor: cursor(1),
      hasEarlier: true,
    });
    expect(await readCache("host-m", "s-v1", "t1")).toEqual({
      events: [event(1, "s-v1", "t1", "LEGACY_V1_SECRET")],
      hasEarlier: true,
    });
    expect(await readSaved("host-m", "features", (v): v is { terminal: number } => !!v && typeof v === "object")).toEqual({
      terminal: 1,
    });

    // Migration ran exactly once (only 1 AsyncStorage.getAllKeys scan).
    expect(getAllKeysCalls.count).toBe(1);

    // All legacy transcript & saved keys were deleted from AsyncStorage; only the draft remains.
    expect([...asyncStorage.keys()]).toEqual([draftKey]);

    // Every migrated row in SQLite is AES-256-GCM sealed with zero plaintext leakage.
    for (const row of rows.values()) {
      expect(isSealedLocalEnvelope(row.payload)).toBe(true);
      expect(row.payload).not.toContain("LEGACY_V2_SECRET");
      expect(row.payload).not.toContain("LEGACY_V1_SECRET");
      expect(row.payload).not.toContain("turn 1");
    }

    // Reopening a fresh process (resetting in-memory caches) skips rescanning AsyncStorage because marker exists in SQLite.
    configureTranscriptOfflineCache(driver);
    getAllKeysCalls.count = 0;
    expect((await readCache("host-m", "s-v3", "t1")).events).toHaveLength(4);
    expect(getAllKeysCalls.count).toBe(0);

    // Clearing host purges BOTH SQLite rows and AsyncStorage drafts.
    await clearTranscriptCaches("host-m");
    expect(rows.size).toBe(0);
    expect(asyncStorage.size).toBe(0);
  });

  it("reclaims orphan chunk rows and supports byte-budget pruning in SQLite", async () => {
    const { driver, rows } = createFakeExpoSqlite();
    configureTranscriptOfflineCache(driver);

    await writeCache("host-p", "s1", "t1", { events: range(1, 60, "s1", "t1"), cursor: cursor(60), hasEarlier: false });
    // Inject an orphaned chunk row directly into SQLite.
    const orphanId = `chk:${JSON.stringify(["s1", "t1", "orphan-99"])}`;
    rows.set(`host-p:transcript:${orphanId}`, {
      host_id: "host-p",
      kind: "transcript",
      id: orphanId,
      payload: "stale-orphan",
      updated_at_ms: 1,
    });

    expect(await reclaimOrphanChunks("host-p")).toBe(1);
    expect([...rows.values()].some((r) => r.id.includes("orphan-99"))).toBe(false);
    expect((await readCache("host-p", "s1", "t1")).events).toHaveLength(60);

    // Prune to tiny byte budget evicts transcript rows while preserving checkpoints first.
    const evicted = await pruneOfflineTranscriptCache(256);
    expect(evicted).toBeGreaterThan(0);
  });

  it("falls back cleanly to chunked AsyncStorage if SQLite open fails", async () => {
    configureTranscriptOfflineCache({
      open: async () => { throw new Error("SQLite unavailable"); },
    });

    const events = [event(1, "s1", "t1", "fallback-ok")];
    await writeCache("host-f", "s1", "t1", { events, cursor: cursor(1), hasEarlier: false });
    expect((await readCache("host-f", "s1", "t1")).events).toEqual(events);
    // Stored encrypted in AsyncStorage fallback.
    expect(asyncStorage.size).toBeGreaterThan(0);
    for (const val of asyncStorage.values()) {
      expect(val).not.toContain("fallback-ok");
    }
  });

  it("seals and verifies putSealedCachedJson / getSealedCachedJson directly on OfflineCacheStore", async () => {
    const { driver, rows } = createFakeExpoSqlite();
    const store = createSqliteOfflineCache(driver);
    await store.open();

    await putSealedCachedJson(store, { hostId: "h1", kind: "workspace", id: "ws-1" }, { secret: "AES_SEALED_WORKSPACE" });
    const raw = [...rows.values()][0]!.payload;
    expect(isSealedLocalEnvelope(raw)).toBe(true);
    expect(raw).not.toContain("AES_SEALED_WORKSPACE");

    expect(await getSealedCachedJson<{ secret: string }>(store, { hostId: "h1", kind: "workspace", id: "ws-1" })).toEqual({
      secret: "AES_SEALED_WORKSPACE",
    });

    // Rejects plaintext rows (downgrade protection).
    await store.apply({
      deletes: [],
      upserts: [{ hostId: "h1", kind: "workspace", id: "ws-plain", payload: '{"secret":"plain"}' }],
    });
    expect(await getSealedCachedJson(store, { hostId: "h1", kind: "workspace", id: "ws-plain" })).toBeNull();
  });

  it("verifies and decrypts multi-chunk SQLite transcripts concurrently and skips chunk reads on keepPrefetched reset", async () => {
    const { driver } = createFakeExpoSqlite();
    const store = createSqliteOfflineCache(driver);
    const readKinds: string[][] = [];
    const trackedStore: OfflineCacheStore = {
      ...store,
      read: async (hostId, kinds, ids) => {
        readKinds.push([...kinds]);
        return store.read(hostId, kinds, ids);
      },
    };
    configureTranscriptOfflineCache(trackedStore);

    // Write 500 events (10 chunks of 50 events).
    await writeCache("host-par", "s1", "t1", { events: range(1, 500, "s1", "t1"), cursor: cursor(500), hasEarlier: false });

    // Measure peak concurrent chunk checksum operations during readCache.
    let inFlight = 0;
    let peakInFlight = 0;
    const origDigest = ExpoCrypto.digestStringAsync;
    const digestSpy = vi.spyOn(ExpoCrypto, "digestStringAsync").mockImplementation(async (...args) => {
      inFlight++;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      await new Promise((resolve) => setTimeout(resolve, 5));
      try {
        return await origDigest(...args);
      } finally {
        inFlight--;
      }
    });
    try {
      const read = await readCache("host-par", "s1", "t1");
      expect(read.events).toHaveLength(500);
      // All 10 chunks run concurrently instead of serially (10 > 1).
      expect(peakInFlight).toBe(10);
    } finally {
      digestSpy.mockRestore();
    }

    // Unnamed keepPrefetched with page.reset reads only the checkpoint index and zero transcript chunk rows.
    readKinds.length = 0;
    await keepPrefetched("host-par", {
      sessionId: "s1",
      tabId: "t1",
      page: { events: range(501, 520, "s1", "t1"), cursor: cursor(520), reset: true, hasMore: false, hasEarlier: true },
    });
    expect(readKinds.some((kinds) => kinds.includes("transcript"))).toBe(false);
    expect((await readCache("host-par", "s1", "t1")).cursor).toEqual(cursor(500));
  });

  it("rejects unencrypted plaintext SQLite chunk rows even when their checksum matches the index", async () => {
    const fake = createFakeExpoSqlite();
    registerOfflineSqliteDriver(fake.driver);

    const events = range(1, 5, "s-sec", "t-sec");
    await writeCache("host-sec", "s-sec", "t-sec", {
      events,
      cursor: cursor(5),
      hasEarlier: false,
    });

    // Replace the sealed SQLite chunk row with raw plaintext JSON AND update the sealed index checksum to match it.
    const plaintextPayload = JSON.stringify(events);
    const plaintextChecksum = sha256Hex(plaintextPayload);
    const chunkEntry = [...fake.rows.entries()].find(([k]) => k.startsWith("host-sec:transcript:"));
    const idxEntry = [...fake.rows.entries()].find(([k]) => k.startsWith("host-sec:checkpoint:"));
    expect(chunkEntry).toBeTruthy();
    expect(idxEntry).toBeTruthy();

    const chunkId = chunkEntry![1].id.split(":").at(-1)!;
    fake.rows.set(chunkEntry![0], { ...chunkEntry![1], payload: plaintextPayload });

    const rewrittenIndex = JSON.stringify({
      schema: 3,
      cursor: cursor(5),
      hasEarlier: false,
      chunks: [{ id: chunkId, count: 5, checksum: plaintextChecksum }],
    });
    const sealedIndex = await sealLocalString(rewrittenIndex, 'terminalx:transcript:v3:["host-sec","s-sec","t-sec"]');
    fake.rows.set(idxEntry![0], { ...idxEntry![1], payload: sealedIndex });

    // SQLite readCache must fail closed and reject the downgraded plaintext chunk row.
    const read = await readCache("host-sec", "s-sec", "t-sec");
    expect(read.events).toEqual([]);
  });
});
