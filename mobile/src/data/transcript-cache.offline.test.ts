import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import * as ExpoCrypto from "expo-crypto";
import type { AgentEvent } from "@terminalx/portable/events";
import { keepPrefetched } from "./prefetch";
import {
  createAsyncStorageOfflineCache,
  createExpoSqliteDriver,
  createSqliteOfflineCache,
  getSealedCachedJson,
  putSealedCachedJson,
  registerOfflineSqliteDriver,
  type ExpoSqliteDatabaseLike,
  type KeyValueStorageAdapter,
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
  MAX_LAYOUT_CACHE_ENTRIES,
  cacheEpoch,
  clearTranscriptCaches,
  configureTranscriptOfflineCache,
  getActiveTranscriptCacheBackend,
  getLayoutCacheSizeForTests,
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
  const queries: string[] = [];

  const db: ExpoSqliteDatabaseLike = {
    async execAsync(sql: string) {
      queries.push(sql);
      if (/DROP TABLE IF EXISTS rows/i.test(sql)) rows.clear();
    },
    async runAsync(sql: string, ...params: SqliteValue[]) {
      queries.push(sql);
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
      queries.push(sql);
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
      const kinds = kindMatch ? new Set(params.slice(1, 1 + kindCount).map(String)) : null;
      const idValues = /AND id IN/i.test(sql) ? new Set(params.slice(1 + kindCount).map(String)) : null;
      const filtered = [...rows.values()].filter((r) => {
        if (r.host_id !== hostId) return false;
        if (kinds && !kinds.has(r.kind)) return false;
        if (idValues && !idValues.has(r.id)) return false;
        return true;
      });
      const sorted = filtered.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
      if (/^SELECT\s+kind,\s*id\s+FROM\s+rows/i.test(sql.trim())) {
        return sorted.map((r) => ({ kind: r.kind, id: r.id })) as Row[];
      }
      return sorted as Row[];
    },
    async withExclusiveTransactionAsync(task) {
      await task(db);
    },
  };

  const driver: OfflineSqliteDriver = createExpoSqliteDriver(async () => db, "test.db");
  return { db, driver, meta, rows, queries };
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

  it("reclaims orphan chunks via readIds without selecting transcript payloads on SQLite and handles corrupted/partial rows", async () => {
    const { driver, rows, queries } = createFakeExpoSqlite();
    const baseStore = createSqliteOfflineCache(driver);
    const readKinds: string[][] = [];
    const trackedStore: OfflineCacheStore = {
      ...baseStore,
      read: async (hostId, kinds, ids) => {
        readKinds.push([...kinds]);
        return baseStore.read(hostId, kinds, ids);
      },
    };
    configureTranscriptOfflineCache(trackedStore);

    await writeCache("host-r", "s1", "t1", { events: range(1, 80, "s1", "t1"), cursor: cursor(80), hasEarlier: false });
    await writeCache("host-r", "s-corrupt", "t1", { events: range(1, 60, "s-corrupt", "t1"), cursor: cursor(60), hasEarlier: false });
    await writeCache("host-other", "s1", "t1", { events: range(1, 10, "s1", "t1"), cursor: cursor(10), hasEarlier: false });

    // Inject: (1) orphan chunk for s1, (2) corrupt checkpoint for s-corrupt, (3) malformed chunk row id, (4) orphan on another host.
    const orphan1 = `chk:${JSON.stringify(["s1", "t1", "orphan-1"])}`;
    rows.set(`host-r:transcript:${orphan1}`, {
      host_id: "host-r",
      kind: "transcript",
      id: orphan1,
      payload: "orphan-payload",
      updated_at_ms: 1,
    });
    const malformedId = "chk:not-valid-json{";
    rows.set(`host-r:transcript:${malformedId}`, {
      host_id: "host-r",
      kind: "transcript",
      id: malformedId,
      payload: "malformed",
      updated_at_ms: 1,
    });
    const corruptIdxKey = `host-r:checkpoint:idx:${JSON.stringify(["s-corrupt", "t1"])}`;
    rows.set(corruptIdxKey, { ...rows.get(corruptIdxKey)!, payload: "{corrupted-envelope" });
    const otherOrphan = `chk:${JSON.stringify(["s1", "t1", "other-orphan"])}`;
    rows.set(`host-other:transcript:${otherOrphan}`, {
      host_id: "host-other",
      kind: "transcript",
      id: otherOrphan,
      payload: "other-host-orphan",
      updated_at_ms: 1,
    });

    // Simulate cold process restart so in-memory layouts do not mask the corrupt checkpoint.
    configureTranscriptOfflineCache(trackedStore);
    queries.length = 0;
    readKinds.length = 0;

    // 1 orphan from s1 + 2 chunks under corrupted index s-corrupt = 3 reclaimed.
    expect(await reclaimOrphanChunks("host-r")).toBe(3);

    // Must never call store.read with "transcript" or execute SQL selecting payload for transcripts.
    expect(readKinds.some((kinds) => kinds.includes("transcript"))).toBe(false);
    const idQuery = queries.find((sql) => /SELECT\s+kind,\s*id\s+FROM\s+rows/i.test(sql));
    expect(idQuery).toBeTruthy();
    expect(idQuery).not.toMatch(/payload/i);

    // Active chunks for s1 and all rows for host-other remain intact.
    expect(rows.has(`host-r:transcript:${orphan1}`)).toBe(false);
    expect([...rows.values()].some((r) => r.host_id === "host-r" && r.kind === "transcript" && r.id.includes('"s-corrupt"'))).toBe(false);
    expect(rows.has(`host-other:transcript:${otherOrphan}`)).toBe(true);
    expect((await readCache("host-r", "s1", "t1")).events).toEqual(range(1, 80, "s1", "t1"));
    expect((await readCache("host-other", "s1", "t1")).events).toEqual(range(1, 10, "s1", "t1"));
  });

  it("performs zero transcript shard reads during reclaimOrphanChunks and replaceChunksOffline on sharded AsyncStorage", async () => {
    const kv = new Map<string, string>();
    const readKeys: string[] = [];
    const adapter: KeyValueStorageAdapter = {
      getItem: async (key) => {
        readKeys.push(key);
        return kv.get(key) ?? null;
      },
      setItem: async (key, value) => { kv.set(key, value); },
      removeItem: async (key) => { kv.delete(key); },
      multiGet: async (keys) => {
        readKeys.push(...keys);
        return keys.map((k) => [k, kv.get(k) ?? null] as const);
      },
      multiSet: async (pairs) => {
        for (const [k, v] of pairs) kv.set(k, v);
      },
      multiRemove: async (keys) => {
        for (const k of keys) kv.delete(k);
      },
    };

    const seededStore = createAsyncStorageOfflineCache(adapter, { storageKey: "tx:test:sharded" });
    configureTranscriptOfflineCache(seededStore);

    for (let i = 0; i < 6; i++) {
      await writeCache("host-as", `s-${i}`, "t1", {
        events: range(1, 70, `s-${i}`, "t1"),
        cursor: cursor(70),
        hasEarlier: false,
      });
    }
    // Inject an orphan chunk directly into the sharded AsyncStorage store.
    await seededStore.apply({
      deletes: [],
      upserts: [{
        hostId: "host-as",
        kind: "transcript",
        id: `chk:${JSON.stringify(["s-0", "t1", "orphan-as"])}`,
        payload: "sealed-orphan-bytes",
        updatedAtMs: 1,
      }],
    });

    // Cold reopen: empty payloads cache & empty layouts cache.
    const coldStore = createAsyncStorageOfflineCache(adapter, { storageKey: "tx:test:sharded" });
    await coldStore.open();
    configureTranscriptOfflineCache(coldStore);
    readKeys.length = 0;

    expect(await reclaimOrphanChunks("host-as")).toBe(1);
    // Zero transcript chunk shards were read from AsyncStorage!
    expect(readKeys.some((key) => key.includes('"transcript"'))).toBe(false);
    expect((await readCache("host-as", "s-0", "t1")).events).toHaveLength(70);

    // Corrupt s-1's checkpoint so replaceChunksOffline takes the `unreadable = true` cleanup path.
    const s1IdxShardKey = `tx:test:sharded:row:${JSON.stringify(["host-as", "checkpoint", `idx:${JSON.stringify(["s-1", "t1"])}`])}`;
    expect(kv.has(s1IdxShardKey)).toBe(true);
    kv.set(s1IdxShardKey, "{corrupt-checkpoint");

    // Cold reopen again so layouts and payloads are completely empty.
    const coldStore2 = createAsyncStorageOfflineCache(adapter, { storageKey: "tx:test:sharded" });
    await coldStore2.open();
    configureTranscriptOfflineCache(coldStore2);
    readKeys.length = 0;

    const freshS1 = range(100, 110, "s-1", "t1");
    await writeCache("host-as", "s-1", "t1", { events: freshS1, cursor: cursor(110), hasEarlier: false });
    // replaceChunksOffline used readIds -> zero transcript shard reads!
    expect(readKeys.some((key) => key.includes('"transcript"'))).toBe(false);
    // Old chunks for s-1 were deleted, fresh chunk is readable, and s-2 was untouched.
    const s1Chunks = (await coldStore2.readIds!("host-as", ["transcript"])).filter((r) => r.id.includes('"s-1"'));
    expect(s1Chunks).toHaveLength(1);
    expect((await readCache("host-as", "s-1", "t1")).events).toEqual(freshS1);
    expect((await readCache("host-as", "s-2", "t1")).events).toHaveLength(70);
  });

  it("falls back gracefully to readIndex or read for minimal custom OfflineCacheStore mocks without readIds", async () => {
    const { driver, rows } = createFakeExpoSqlite();
    const realStore = createSqliteOfflineCache(driver);

    // 1. Mock omitting `readIds` (uses `readIndex`, never calls `read` for transcripts).
    const readKindsWithoutReadIds: string[][] = [];
    const storeWithoutReadIds: OfflineCacheStore = {
      backend: realStore.backend,
      open: () => realStore.open(),
      read: (hostId, kinds, ids) => {
        readKindsWithoutReadIds.push([...kinds]);
        return realStore.read(hostId, kinds, ids);
      },
      readIndex: () => realStore.readIndex(),
      apply: (changes) => realStore.apply(changes),
      deleteHost: (hostId) => realStore.deleteHost(hostId),
      renameHost: (oldId, newId) => realStore.renameHost(oldId, newId),
      pruneToMaxBytes: (maxBytes) => realStore.pruneToMaxBytes(maxBytes),
      clear: () => realStore.clear(),
    };
    configureTranscriptOfflineCache(storeWithoutReadIds);
    await writeCache("host-fb", "s1", "t1", { events: range(1, 10, "s1", "t1"), cursor: cursor(10), hasEarlier: false });
    const orphanA = `chk:${JSON.stringify(["s1", "t1", "orphan-a"])}`;
    rows.set(`host-fb:transcript:${orphanA}`, {
      host_id: "host-fb",
      kind: "transcript",
      id: orphanA,
      payload: "x",
      updated_at_ms: 1,
    });
    readKindsWithoutReadIds.length = 0;
    expect(await reclaimOrphanChunks("host-fb")).toBe(1);
    expect(readKindsWithoutReadIds.some((kinds) => kinds.includes("transcript"))).toBe(false);

    // 2. Minimal mock omitting both `readIds` and `readIndex` (falls back to `read`).
    const storeMinimal = {
      backend: realStore.backend,
      open: () => realStore.open(),
      read: (hostId: string, kinds: readonly ("session" | "transcript" | "workspace" | "checkpoint")[], ids?: readonly string[]) =>
        realStore.read(hostId, kinds, ids),
      apply: (changes: Parameters<OfflineCacheStore["apply"]>[0]) => realStore.apply(changes),
      deleteHost: (hostId: string) => realStore.deleteHost(hostId),
      renameHost: (oldId: string, newId: string) => realStore.renameHost(oldId, newId),
      pruneToMaxBytes: (maxBytes: number) => realStore.pruneToMaxBytes(maxBytes),
      clear: () => realStore.clear(),
    } as unknown as OfflineCacheStore;
    configureTranscriptOfflineCache(storeMinimal);
    const orphanB = `chk:${JSON.stringify(["s1", "t1", "orphan-b"])}`;
    rows.set(`host-fb:transcript:${orphanB}`, {
      host_id: "host-fb",
      kind: "transcript",
      id: orphanB,
      payload: "y",
      updated_at_ms: 1,
    });
    expect(await reclaimOrphanChunks("host-fb")).toBe(1);
    expect((await readCache("host-fb", "s1", "t1")).events).toEqual(range(1, 10, "s1", "t1"));
  });

  it("caps in-memory layouts LRU and transparently re-hydrates evicted layouts for incremental appends under 250-transcript pressure", async () => {
    const { driver, rows } = createFakeExpoSqlite();
    const baseStore = createSqliteOfflineCache(driver);
    const readChunkIdBatches: string[][] = [];
    const applyUpsertCounts: number[] = [];
    const trackedStore: OfflineCacheStore = {
      ...baseStore,
      read: async (hostId, kinds, ids) => {
        if (kinds.includes("transcript") && ids) readChunkIdBatches.push([...ids]);
        return baseStore.read(hostId, kinds, ids);
      },
      apply: async (changes) => {
        applyUpsertCounts.push(changes.upserts.length);
        return baseStore.apply(changes);
      },
    };
    configureTranscriptOfflineCache(trackedStore);

    // Seed s-0 with 120 events (3 chunks: 50 + 50 + 20) so incremental append is distinguishable from full rewrite.
    await writeCache("host-lru", "s-0", "t1", {
      events: range(1, 120, "s-0", "t1"),
      cursor: cursor(120),
      hasEarlier: false,
    });

    // Write 249 more transcripts (250 total, far exceeding MAX_LAYOUT_CACHE_ENTRIES = 64).
    for (let i = 1; i < 250; i++) {
      const sid = `s-${i}`;
      await writeCache("host-lru", sid, "t1", {
        events: [event(1, sid, "t1", `msg-${i}`)],
        cursor: cursor(1),
        hasEarlier: false,
      });
      if (i % 5 === 0) {
        const orphanId = `chk:${JSON.stringify([sid, "t1", `orphan-${i}`])}`;
        rows.set(`host-lru:transcript:${orphanId}`, {
          host_id: "host-lru",
          kind: "transcript",
          id: orphanId,
          payload: "stale-orphan",
          updated_at_ms: 1,
        });
      }
    }

    // Layout cache stayed strictly bounded at MAX_LAYOUT_CACHE_ENTRIES (64), never 250.
    expect(getLayoutCacheSizeForTests()).toBe(MAX_LAYOUT_CACHE_ENTRIES);

    // Incremental append to evicted s-0 re-hydrates ONLY the 1 last chunk (not all 3)
    // and writes ONLY 1 updated chunk + 1 checkpoint row (2 upserts, not 4).
    readChunkIdBatches.length = 0;
    applyUpsertCounts.length = 0;
    const appendedEvents = range(1, 125, "s-0", "t1");
    await writeCache("host-lru", "s-0", "t1", {
      events: appendedEvents,
      cursor: cursor(125),
      hasEarlier: false,
    }, undefined, 5);

    expect(readChunkIdBatches).toHaveLength(1);
    expect(readChunkIdBatches[0]).toHaveLength(1);
    expect(applyUpsertCounts).toEqual([2]);
    expect(getLayoutCacheSizeForTests()).toBe(MAX_LAYOUT_CACHE_ENTRIES);
    expect((await readCache("host-lru", "s-0", "t1")).events).toEqual(appendedEvents);

    // Sweeping all 250 transcripts reclaims all 49 injected orphans with 0 transcript chunk reads.
    readChunkIdBatches.length = 0;
    expect(await reclaimOrphanChunks("host-lru", undefined, 250)).toBe(49);
    expect(readChunkIdBatches).toEqual([]);
    expect(getLayoutCacheSizeForTests()).toBe(MAX_LAYOUT_CACHE_ENTRIES);
  });

  it("does not reinsert an unpaired host's layout when clearTranscriptCaches runs during rehydrateLayout", async () => {
    const { driver, rows } = createFakeExpoSqlite();
    const baseStore = createSqliteOfflineCache(driver);

    let pauseNextTranscriptRead = false;
    let enteredReadResolve: (() => void) | null = null;
    const enteredRead = new Promise<void>((resolve) => { enteredReadResolve = resolve; });
    let releaseRead: (() => void) | null = null;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    let transcriptReadCount = 0;

    const gatedStore: OfflineCacheStore = {
      ...baseStore,
      read: async (hostId, kinds, ids) => {
        if (kinds.includes("transcript")) {
          transcriptReadCount++;
          if (pauseNextTranscriptRead) {
            pauseNextTranscriptRead = false;
            const result = await baseStore.read(hostId, kinds, ids);
            enteredReadResolve?.();
            await readGate;
            return result;
          }
        }
        return baseStore.read(hostId, kinds, ids);
      },
    };

    configureTranscriptOfflineCache(gatedStore);
    const initial = range(1, 5, "s1", "t1");
    await writeCache("host-race", "s1", "t1", { events: initial, cursor: cursor(5), hasEarlier: false });

    // Cold reopen empties in-memory `layouts` while keeping SQLite rows on disk.
    configureTranscriptOfflineCache(gatedStore);
    expect(getLayoutCacheSizeForTests()).toBe(0);

    // 1. Happy-path no-op append (appended=0) rehydrates and caches the layout so a repeat poll skips disk reads.
    transcriptReadCount = 0;
    await writeCache("host-race", "s1", "t1", { events: initial, cursor: cursor(5), hasEarlier: false }, undefined, 0);
    expect(transcriptReadCount).toBe(1);
    expect(getLayoutCacheSizeForTests()).toBe(1);
    transcriptReadCount = 0;
    await writeCache("host-race", "s1", "t1", { events: initial, cursor: cursor(5), hasEarlier: false }, undefined, 0);
    expect(transcriptReadCount).toBe(0);

    // 2. Cold reopen again and race `clearTranscriptCaches("host-race")` while `rehydrateLayout` awaits disk I/O.
    configureTranscriptOfflineCache(gatedStore);
    expect(getLayoutCacheSizeForTests()).toBe(0);
    pauseNextTranscriptRead = true;
    const epochBeforeClear = cacheEpoch("host-race");
    const pendingWrite = writeCache(
      "host-race",
      "s1",
      "t1",
      { events: [...initial, event(6, "s1", "t1")], cursor: cursor(6), hasEarlier: false },
      epochBeforeClear,
      1,
    );

    await enteredRead;
    const clearing = clearTranscriptCaches("host-race");
    releaseRead!();
    await Promise.all([pendingWrite, clearing]);

    // Unpaired host must not have its layout resurrected in memory or rows left on disk.
    expect(getLayoutCacheSizeForTests()).toBe(0);
    expect(rows.size).toBe(0);
  });
});
