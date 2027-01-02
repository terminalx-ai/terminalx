import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_CACHED_PAYLOAD_ENTRIES,
  createAsyncStorageOfflineCache,
  createMemoryOfflineCache,
  createOfflineCache,
  createSqliteOfflineCache,
  getCachedJson,
  putCachedJson,
  type KeyValueStorageAdapter,
  type OfflineSqliteConnection,
  type OfflineSqliteDriver,
  type SqliteValue,
} from "./offlineCache";

function createFakeStorage(): KeyValueStorageAdapter & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: async (key) => data.get(key) ?? null,
    setItem: async (key, value) => { data.set(key, value); },
    removeItem: async (key) => { data.delete(key); },
  };
}

/** Minimal SQLite driver test double supporting meta/rows schema and CRUD SQL. */
function createFakeSqliteDriver(): {
  driver: OfflineSqliteDriver;
  meta: Map<string, string>;
  rows: Map<string, { host_id: string; kind: string; id: string; payload: string; updated_at_ms: number }>;
  queries: string[];
} {
  const meta = new Map<string, string>();
  const rows = new Map<string, { host_id: string; kind: string; id: string; payload: string; updated_at_ms: number }>();
  const queries: string[] = [];

  const conn: OfflineSqliteConnection = {
    async exec(sql: string) {
      queries.push(sql);
      if (/DROP TABLE IF EXISTS rows/i.test(sql)) rows.clear();
    },
    async run(sql: string, params: readonly SqliteValue[] = []) {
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
      } else if (/INSERT INTO rows[\s\S]*SELECT \?/i.test(sql)) {
        const [newHost, oldHost] = [String(params[0]), String(params[1])];
        for (const v of [...rows.values()]) {
          if (v.host_id === oldHost) {
            rows.set(`${newHost}:${v.kind}:${v.id}`, { ...v, host_id: newHost });
          }
        }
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
    async all<Row>(sql: string, params: readonly SqliteValue[] = []): Promise<Row[]> {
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
    async transaction(op) {
      await op(conn);
    },
  };

  return {
    driver: { open: async () => conn },
    meta,
    rows,
    queries,
  };
}

describe("offlineCache (memory, AsyncStorage, and SQLite driver)", () => {
  it("stores, reads, renames, deletes, and byte-prunes cached sessions/transcripts in memory", async () => {
    let clock = 1_000;
    const store = createMemoryOfflineCache({ now: () => (clock += 100) });
    await store.open();
    expect(store.backend).toBe("memory");

    await putCachedJson(store, { hostId: "mac-1", kind: "session", id: "s-1" }, { title: "Session 1" });
    await putCachedJson(store, { hostId: "mac-1", kind: "transcript", id: "s-1" }, { text: "a".repeat(200) });
    await putCachedJson(store, { hostId: "mac-1", kind: "checkpoint", id: "s-1" }, { seq: 12 });

    expect(await getCachedJson<{ title: string }>(store, { hostId: "mac-1", kind: "session", id: "s-1" })).toEqual({
      title: "Session 1",
    });

    await store.renameHost("mac-1", "mac-renamed");
    expect(await store.read("mac-1", ["session"])).toEqual([]);
    expect(await store.read("mac-renamed", ["session", "checkpoint"])).toHaveLength(2);

    // Prune to small budget: evicts non-checkpoint rows first.
    const evicted = await store.pruneToMaxBytes(30);
    expect(evicted).toBeGreaterThanOrEqual(2);
    expect(await getCachedJson<{ seq: number }>(store, { hostId: "mac-renamed", kind: "checkpoint", id: "s-1" })).toEqual({
      seq: 12,
    });

    await store.deleteHost("mac-renamed");
    expect(await store.readIndex()).toEqual([]);
  });

  it("persists to AsyncStorage and automatically resets on schemaVersion mismatch", async () => {
    const storage = createFakeStorage();
    const v1 = createAsyncStorageOfflineCache(storage, { schemaVersion: 1 });
    await v1.open();
    await putCachedJson(v1, { hostId: "mac-1", kind: "transcript", id: "t-1" }, { messages: ["hi"] });

    // Reopen at same schema version -> data preserved
    const v1Reopened = createAsyncStorageOfflineCache(storage, { schemaVersion: 1 });
    await v1Reopened.open();
    expect(await getCachedJson(v1Reopened, { hostId: "mac-1", kind: "transcript", id: "t-1" })).toEqual({
      messages: ["hi"],
    });

    // Reopen at bumped schema version -> cleanly reset
    const v2 = createAsyncStorageOfflineCache(storage, { schemaVersion: 2 });
    await v2.open();
    expect(await getCachedJson(v2, { hostId: "mac-1", kind: "transcript", id: "t-1" })).toBeNull();
  });

  it("executes full SQLite driver lifecycle including schema migration and host rename", async () => {
    const { driver, meta } = createFakeSqliteDriver();
    const store = createOfflineCache({ sqliteDriver: driver, schemaVersion: 1 });
    expect(store.backend).toBe("sqlite");
    await store.open();
    expect(meta.get("schema_version")).toBe("1");

    await store.apply({
      deletes: [],
      upserts: [
        { hostId: "h1", kind: "session", id: "s1", payload: '{"title":"One"}', updatedAtMs: 10 },
        { hostId: "h1", kind: "transcript", id: "s1", payload: '{"turns":[]}', updatedAtMs: 20 },
      ],
    });
    expect(await store.read("h1", ["session", "transcript"])).toHaveLength(2);
    const index = await store.readIndex();
    expect(index).toHaveLength(1);
    expect(index[0].rows[0].bytes).toBeGreaterThan(0);

    await store.renameHost("h1", "h2");
    expect(await store.read("h2", ["session"])).toHaveLength(1);

    // Schema bump drops stale rows
    const migrated = createSqliteOfflineCache(driver, { schemaVersion: 2 });
    await migrated.open();
    expect(meta.get("schema_version")).toBe("2");
    expect(await migrated.readIndex()).toEqual([]);
  });

  it("shards AsyncStorage rows so single writes, cold reads, and LRU evictions never touch unrelated entries", async () => {
    const writes: { key: string; bytes: number }[] = [];
    const reads: { key: string; bytes: number }[] = [];
    const data = new Map<string, string>();
    const storage: KeyValueStorageAdapter = {
      async getItem(key) {
        const value = data.get(key) ?? null;
        reads.push({ key, bytes: value?.length ?? 0 });
        return value;
      },
      async setItem(key, value) {
        writes.push({ key, bytes: value.length });
        data.set(key, value);
      },
      async removeItem(key) {
        data.delete(key);
      },
    };

    let clock = 1_000;
    const store = createAsyncStorageOfflineCache(storage, { now: () => (clock += 100) });
    await store.open();

    // Seed 20 large transcripts (~20 KB each => ~400 KB total).
    const big = "x".repeat(20_000);
    for (let i = 0; i < 20; i++) {
      await putCachedJson(store, { hostId: "h1", kind: "transcript", id: `t-${i}` }, { i, big });
    }
    await putCachedJson(store, { hostId: "h1", kind: "checkpoint", id: "cp-1" }, { seq: 42 });

    // Single-key write writes ONLY that 1 shard + the tiny metadata index, never untouched entries.
    writes.length = 0;
    await putCachedJson(store, { hostId: "h1", kind: "transcript", id: "t-5" }, { i: 5, big: "y".repeat(20_000) });
    expect(writes).toHaveLength(2);
    const totalWriteBytes = writes.reduce((sum, w) => sum + w.bytes, 0);
    expect(totalWriteBytes).toBeLessThan(30_000); // ~20 KB shard + ~2 KB index, vs ~400 KB monolithic
    expect(writes.some((w) => w.key.includes('"t-0"'))).toBe(false);

    // Cold reopen + single-key read reads ONLY the index + that 1 shard.
    reads.length = 0;
    const reopened = createAsyncStorageOfflineCache(storage);
    await reopened.open();
    const t5 = await getCachedJson<{ i: number; big: string }>(reopened, { hostId: "h1", kind: "transcript", id: "t-5" });
    expect(t5?.i).toBe(5);
    expect(t5?.big.startsWith("yyy")).toBe(true);
    expect(reads).toHaveLength(2);
    expect(reads.reduce((sum, r) => sum + r.bytes, 0)).toBeLessThan(30_000);

    // Prune to small budget: evicts non-checkpoints oldest-first and writes ONLY the small index.
    writes.length = 0;
    const evicted = await reopened.pruneToMaxBytes(50_000);
    expect(evicted).toBeGreaterThanOrEqual(18);
    expect(writes).toHaveLength(1); // index only; surviving shards untouched
    expect(writes[0].bytes).toBeLessThan(2_000);
    expect(await getCachedJson<{ seq: number }>(reopened, { hostId: "h1", kind: "checkpoint", id: "cp-1" })).toEqual({ seq: 42 });
  });

  it("migrates legacy monolithic AsyncStorage blobs cleanly and preserves legacy data if migration storage fails", async () => {
    const storage = createFakeStorage();
    const legacyKey = "terminalx:offline-cache:v1";
    const legacyBlob = JSON.stringify({
      schemaVersion: 1,
      rows: [
        { hostId: "h1", kind: "session", id: "s-1", payload: JSON.stringify({ title: "Legacy 1" }), updatedAtMs: 100 },
        { hostId: "h1", kind: "transcript", id: "t-1", payload: JSON.stringify({ text: "hello" }), updatedAtMs: 200 },
      ],
    });

    // If storage fails during migration, legacy blob stays intact so zero cached data is lost.
    storage.data.set(legacyKey, legacyBlob);
    const failingStorage: KeyValueStorageAdapter = {
      getItem: (key) => storage.getItem(key),
      setItem: async () => { throw new Error("QuotaExceededError"); },
      removeItem: (key) => storage.removeItem(key),
    };
    const failedOpen = createAsyncStorageOfflineCache(failingStorage);
    await failedOpen.open();
    expect(storage.data.has(legacyKey)).toBe(true);
    expect(await getCachedJson(failedOpen, { hostId: "h1", kind: "session", id: "s-1" })).toEqual({ title: "Legacy 1" });

    // Succeeding open migrates to sharded keys + index and deletes the legacy monolithic blob.
    const migrated = createAsyncStorageOfflineCache(storage);
    await migrated.open();
    expect(storage.data.has(legacyKey)).toBe(false);
    expect(storage.data.has(`${legacyKey}:index`)).toBe(true);
    expect(await getCachedJson(migrated, { hostId: "h1", kind: "session", id: "s-1" })).toEqual({ title: "Legacy 1" });
    expect(await getCachedJson(migrated, { hostId: "h1", kind: "transcript", id: "t-1" })).toEqual({ text: "hello" });

    // Subsequent reopen reads directly from the sharded index and shards.
    const reopened = createAsyncStorageOfflineCache(storage);
    await reopened.open();
    expect(await getCachedJson(reopened, { hostId: "h1", kind: "transcript", id: "t-1" })).toEqual({ text: "hello" });
  });

  it("recovers from corrupt index JSON, corrupt legacy blobs, missing shards, and corrupt entry JSON", async () => {
    const storage = createFakeStorage();
    const prefix = "terminalx:offline-cache:v1";

    // Corrupt index JSON recovers cleanly.
    storage.data.set(`${prefix}:index`, "{not valid json");
    const store1 = createAsyncStorageOfflineCache(storage);
    await store1.open();
    expect(await store1.readIndex()).toEqual([]);

    // Corrupt legacy blob recovers cleanly.
    storage.data.clear();
    storage.data.set(prefix, "corrupt-legacy{{{");
    const store2 = createAsyncStorageOfflineCache(storage);
    await store2.open();
    expect(await store2.readIndex()).toEqual([]);

    // Write two entries, corrupt one shard payload, delete the other shard externally.
    await putCachedJson(store2, { hostId: "h1", kind: "session", id: "bad-json" }, { ok: true });
    await putCachedJson(store2, { hostId: "h1", kind: "session", id: "missing-shard" }, { ok: true });
    await putCachedJson(store2, { hostId: "h1", kind: "session", id: "good" }, { ok: true });

    storage.data.set(`${prefix}:row:${JSON.stringify(["h1", "session", "bad-json"])}`, "{corrupt-entry");
    storage.data.delete(`${prefix}:row:${JSON.stringify(["h1", "session", "missing-shard"])}`);

    const reopened = createAsyncStorageOfflineCache(storage);
    await reopened.open();
    expect(await getCachedJson(reopened, { hostId: "h1", kind: "session", id: "bad-json" })).toBeNull();
    expect(await getCachedJson(reopened, { hostId: "h1", kind: "session", id: "missing-shard" })).toBeNull();
    expect(await getCachedJson(reopened, { hostId: "h1", kind: "session", id: "good" })).toEqual({ ok: true });
    // Missing shard was dropped from the in-memory index after detection.
    const idx = await reopened.readIndex();
    expect(idx[0].rows.map((r) => r.id)).toEqual(["bad-json", "good"]);
  });

  it("keeps in-memory and persisted state consistent on quota failure and concurrent writes", async () => {
    const storage = createFakeStorage();
    let failWrites = false;
    const flakyStorage: KeyValueStorageAdapter = {
      getItem: (key) => storage.getItem(key),
      setItem: async (key, value) => {
        if (failWrites) throw new Error("QuotaExceededError");
        await storage.setItem(key, value);
      },
      removeItem: (key) => storage.removeItem(key),
    };

    const store = createAsyncStorageOfflineCache(flakyStorage);
    await Promise.all([store.open(), store.open()]);
    await putCachedJson(store, { hostId: "h1", kind: "session", id: "s1" }, { v: 1 });

    // Quota failure rejects and leaves in-memory state unchanged.
    failWrites = true;
    await expect(putCachedJson(store, { hostId: "h1", kind: "session", id: "s2" }, { v: 2 })).rejects.toThrow("QuotaExceededError");
    failWrites = false;
    expect(await getCachedJson(store, { hostId: "h1", kind: "session", id: "s1" })).toEqual({ v: 1 });
    expect(await getCachedJson(store, { hostId: "h1", kind: "session", id: "s2" })).toBeNull();

    // Concurrent applies serialize without clobbering index entries.
    await Promise.all([
      putCachedJson(store, { hostId: "h1", kind: "session", id: "c1" }, { n: 1 }),
      putCachedJson(store, { hostId: "h1", kind: "session", id: "c2" }, { n: 2 }),
      putCachedJson(store, { hostId: "h1", kind: "session", id: "c3" }, { n: 3 }),
    ]);

    // Same key in deletes + upserts keeps the upserted value.
    await store.apply({
      deletes: [{ hostId: "h1", kind: "session", id: "c2" }],
      upserts: [{ hostId: "h1", kind: "session", id: "c2", payload: JSON.stringify({ n: 22 }), updatedAtMs: 500 }],
    });

    // Rename host moves shards and cleans up old shard keys.
    await store.renameHost("h1", "h2");
    expect(await store.read("h1", ["session"])).toEqual([]);
    const reopened = createAsyncStorageOfflineCache(storage);
    await reopened.open();
    const rows = await reopened.read("h2", ["session"]);
    expect(rows.map((r) => r.id)).toEqual(["c1", "c2", "c3", "s1"]);
    expect(JSON.parse(rows.find((r) => r.id === "c2")!.payload)).toEqual({ n: 22 });

    // Clear removes all shards and index keys.
    await reopened.clear();
    expect(storage.data.size).toBe(0);
  });

  it("reads only row IDs via readIds on SQLite (covering index, never selecting payload) and sharded AsyncStorage (0 shard reads)", async () => {
    // 1. Real SQLite (`node:sqlite`) verifies covering-index execution plan and exact results.
    const db = new DatabaseSync(":memory:");
    const executedSql: string[] = [];
    const nodeSqliteConn: OfflineSqliteConnection = {
      exec: async (sql) => { executedSql.push(sql); db.exec(sql); },
      run: async (sql, params = []) => { executedSql.push(sql); db.prepare(sql).run(...params); },
      all: async <Row>(sql: string, params: readonly SqliteValue[] = []) => {
        executedSql.push(sql);
        return db.prepare(sql).all(...params) as Row[];
      },
      transaction: async (op) => {
        db.exec("BEGIN");
        try {
          await op(nodeSqliteConn);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    };
    try {
      const sqliteStore = createSqliteOfflineCache({ open: async () => nodeSqliteConn });
      await sqliteStore.open();
      await sqliteStore.apply({
        deletes: [],
        upserts: [
          { hostId: "h1", kind: "transcript", id: "chk-b", payload: "B".repeat(50_000), updatedAtMs: 1 },
          { hostId: "h1", kind: "transcript", id: "chk-a", payload: "A".repeat(50_000), updatedAtMs: 2 },
          { hostId: "h1", kind: "checkpoint", id: "idx-1", payload: "{}", updatedAtMs: 3 },
          { hostId: "h2", kind: "transcript", id: "chk-other", payload: "C".repeat(50_000), updatedAtMs: 4 },
        ],
      });

      executedSql.length = 0;
      const transcriptIds = await sqliteStore.readIds!("h1", ["transcript"]);
      expect(transcriptIds).toEqual([
        { kind: "transcript", id: "chk-a" },
        { kind: "transcript", id: "chk-b" },
      ]);
      expect(executedSql).toHaveLength(1);
      expect(executedSql[0]).not.toMatch(/payload/i);
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${executedSql[0]}`)
        .all("h1", "transcript") as Array<{ detail: string }>;
      expect(plan.some((step) => /COVERING INDEX/i.test(step.detail))).toBe(true);

      // Omitting `kinds` returns all kinds for that host only.
      expect(await sqliteStore.readIds!("h1")).toEqual([
        { kind: "checkpoint", id: "idx-1" },
        { kind: "transcript", id: "chk-a" },
        { kind: "transcript", id: "chk-b" },
      ]);
      // Empty `kinds` returns [] without issuing any SQL query.
      executedSql.length = 0;
      expect(await sqliteStore.readIds!("h1", [])).toEqual([]);
      expect(executedSql).toHaveLength(0);
    } finally {
      db.close();
    }

    // 2. Sharded AsyncStorage: readIds iterates metadata index with zero shard reads.
    const data = new Map<string, string>();
    const shardReads: string[] = [];
    const storage: KeyValueStorageAdapter = {
      getItem: async (key) => {
        shardReads.push(key);
        return data.get(key) ?? null;
      },
      setItem: async (key, value) => { data.set(key, value); },
      removeItem: async (key) => { data.delete(key); },
      multiGet: async (keys) => {
        shardReads.push(...keys);
        return keys.map((k) => [k, data.get(k) ?? null] as const);
      },
    };
    const seeded = createAsyncStorageOfflineCache(storage);
    await seeded.open();
    await seeded.apply({
      deletes: [],
      upserts: [
        { hostId: "h1", kind: "transcript", id: "chk-2", payload: "X".repeat(20_000), updatedAtMs: 1 },
        { hostId: "h1", kind: "transcript", id: "chk-1", payload: "Y".repeat(20_000), updatedAtMs: 2 },
        { hostId: "h1", kind: "checkpoint", id: "idx-1", payload: "{}", updatedAtMs: 3 },
        { hostId: "h2", kind: "transcript", id: "chk-h2", payload: "Z".repeat(20_000), updatedAtMs: 4 },
      ],
    });

    const reopened = createAsyncStorageOfflineCache(storage);
    await reopened.open();
    shardReads.length = 0;

    expect(await reopened.readIds!("h1", ["transcript"])).toEqual([
      { kind: "transcript", id: "chk-1" },
      { kind: "transcript", id: "chk-2" },
    ]);
    expect(await reopened.readIds!("h1")).toEqual([
      { kind: "checkpoint", id: "idx-1" },
      { kind: "transcript", id: "chk-1" },
      { kind: "transcript", id: "chk-2" },
    ]);
    expect(await reopened.readIds!("h1", [])).toEqual([]);
    expect(shardReads).toEqual([]);

    // 3. Memory backend supports identical readIds filtering.
    const mem = createMemoryOfflineCache();
    await mem.open();
    await putCachedJson(mem, { hostId: "h1", kind: "transcript", id: "t-1" }, { ok: 1 });
    await putCachedJson(mem, { hostId: "h1", kind: "session", id: "s-1" }, { ok: 2 });
    expect(await mem.readIds!("h1", ["transcript"])).toEqual([{ kind: "transcript", id: "t-1" }]);
  });

  it("bounds AsyncStorage in-memory payload LRU by entry count and UTF-16 byte budget and transparently re-reads evicted shards", async () => {
    const data = new Map<string, string>();
    const reads: string[] = [];
    const storage: KeyValueStorageAdapter = {
      getItem: async (key) => {
        reads.push(key);
        return data.get(key) ?? null;
      },
      setItem: async (key, value) => { data.set(key, value); },
      removeItem: async (key) => { data.delete(key); },
      multiGet: async (keys) => {
        reads.push(...keys);
        return keys.map((k) => [k, data.get(k) ?? null] as const);
      },
    };

    // Entry-count LRU + MRU promotion on read hit.
    const byCount = createAsyncStorageOfflineCache(storage, {
      storageKey: "test:lru:count",
      maxCachedPayloadEntries: 3,
      maxCachedPayloadBytes: 1024 * 1024,
    });
    await byCount.open();
    await putCachedJson(byCount, { hostId: "h1", kind: "transcript", id: "k1" }, { v: 1 });
    await putCachedJson(byCount, { hostId: "h1", kind: "transcript", id: "k2" }, { v: 2 });
    await putCachedJson(byCount, { hostId: "h1", kind: "transcript", id: "k3" }, { v: 3 });

    // Reading k1 hits memory (0 storage reads) and promotes k1 ahead of k2.
    reads.length = 0;
    expect(await getCachedJson(byCount, { hostId: "h1", kind: "transcript", id: "k1" })).toEqual({ v: 1 });
    expect(reads).toEqual([]);

    // Adding k4 evicts k2 (the least recently used entry), keeping k1, k3, k4 resident.
    await putCachedJson(byCount, { hostId: "h1", kind: "transcript", id: "k4" }, { v: 4 });
    reads.length = 0;
    expect(await getCachedJson(byCount, { hostId: "h1", kind: "transcript", id: "k1" })).toEqual({ v: 1 });
    expect(await getCachedJson(byCount, { hostId: "h1", kind: "transcript", id: "k3" })).toEqual({ v: 3 });
    expect(await getCachedJson(byCount, { hostId: "h1", kind: "transcript", id: "k4" })).toEqual({ v: 4 });
    expect(reads).toEqual([]);

    // Reading evicted k2 transparently re-fetches from AsyncStorage shard.
    expect(await getCachedJson(byCount, { hostId: "h1", kind: "transcript", id: "k2" })).toEqual({ v: 2 });
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain('"k2"');

    // UTF-16 byte-budget LRU + single payload larger than byte budget.
    const byBytes = createAsyncStorageOfflineCache(storage, {
      storageKey: "test:lru:bytes",
      maxCachedPayloadEntries: 100,
      maxCachedPayloadBytes: 2_000, // 1,000 UTF-16 code units max
    });
    await byBytes.open();
    const p400 = "a".repeat(400); // 800 UTF-16 bytes
    await byBytes.apply({
      deletes: [],
      upserts: [
        { hostId: "h1", kind: "transcript", id: "b1", payload: p400 },
        { hostId: "h1", kind: "transcript", id: "b2", payload: p400 },
      ],
    });
    reads.length = 0;
    expect((await byBytes.read("h1", ["transcript"], ["b1"]))[0]?.payload).toBe(p400);
    expect((await byBytes.read("h1", ["transcript"], ["b2"]))[0]?.payload).toBe(p400);
    expect(reads).toEqual([]);

    // Third 800-byte entry pushes total to 2,400 > 2,000, evicting b1 (oldest).
    await byBytes.apply({
      deletes: [],
      upserts: [{ hostId: "h1", kind: "transcript", id: "b3", payload: p400 }],
    });
    reads.length = 0;
    expect((await byBytes.read("h1", ["transcript"], ["b2", "b3"])).map((r) => r.id)).toEqual(["b2", "b3"]);
    expect(reads).toEqual([]);
    expect((await byBytes.read("h1", ["transcript"], ["b1"]))[0]?.payload).toBe(p400);
    expect(reads).toHaveLength(1);

    // Oversized payload (> 2,000 bytes) persists to disk without being pinned in memory.
    const oversized = "z".repeat(1_500); // 3,000 UTF-16 bytes
    await byBytes.apply({
      deletes: [],
      upserts: [{ hostId: "h1", kind: "transcript", id: "huge", payload: oversized }],
    });
    reads.length = 0;
    expect((await byBytes.read("h1", ["transcript"], ["huge"]))[0]?.payload).toBe(oversized);
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain('"huge"');

    // Pure in-memory backend (no backing storage) never drops entries past the AsyncStorage entry cap.
    const mem = createMemoryOfflineCache();
    await mem.open();
    const totalMemEntries = DEFAULT_MAX_CACHED_PAYLOAD_ENTRIES + 25;
    await mem.apply({
      deletes: [],
      upserts: Array.from({ length: totalMemEntries }, (_, i) => ({
        hostId: "h1",
        kind: "transcript" as const,
        id: `m-${i}`,
        payload: `payload-${i}`,
      })),
    });
    expect((await mem.read("h1", ["transcript"], ["m-0"]))[0]?.payload).toBe("payload-0");
    expect((await mem.read("h1", ["transcript"], [`m-${totalMemEntries - 1}`]))[0]?.payload).toBe(
      `payload-${totalMemEntries - 1}`,
    );
  });

  it("handles 250-transcript old-phone pressure on sharded AsyncStorage with 0 shard reads on readIds and bounded payload retention", async () => {
    const data = new Map<string, string>();
    const shardReads: string[] = [];
    const storage: KeyValueStorageAdapter = {
      getItem: async (key) => {
        shardReads.push(key);
        return data.get(key) ?? null;
      },
      setItem: async (key, value) => { data.set(key, value); },
      removeItem: async (key) => { data.delete(key); },
      multiGet: async (keys) => {
        shardReads.push(...keys);
        return keys.map((k) => [k, data.get(k) ?? null] as const);
      },
      multiSet: async (pairs) => {
        for (const [k, v] of pairs) data.set(k, v);
      },
    };

    const seed = createAsyncStorageOfflineCache(storage, {
      storageKey: "test:oldphone",
      maxCachedPayloadEntries: 32,
      maxCachedPayloadBytes: 256 * 1024,
    });
    await seed.open();

    // 250 transcripts x 4 chunks = 1,000 chunks (~8 KB each).
    const upserts = [];
    for (let t = 0; t < 250; t++) {
      for (let c = 0; c < 4; c++) {
        upserts.push({
          hostId: "h1",
          kind: "transcript" as const,
          id: `chk:["s-${t}","tab","c-${c}"]`,
          payload: `t${t}-c${c}:` + "P".repeat(8_000),
          updatedAtMs: 1_000 + t,
        });
      }
    }
    await seed.apply({ deletes: [], upserts });

    // Cold reopen simulates app restart on an old phone.
    const cold = createAsyncStorageOfflineCache(storage, {
      storageKey: "test:oldphone",
      maxCachedPayloadEntries: 32,
      maxCachedPayloadBytes: 256 * 1024,
    });
    await cold.open();
    shardReads.length = 0;

    // Listing all 1,000 transcript IDs reads ZERO shards.
    const ids = await cold.readIds!("h1", ["transcript"]);
    expect(ids).toHaveLength(1_000);
    expect(shardReads).toEqual([]);

    // Reading 60 chunks sequentially exceeds the 256 KB / 32-entry budget;
    // oldest chunks evict from RAM and re-read transparently from AsyncStorage.
    for (let t = 0; t < 15; t++) {
      const chunkIds = [0, 1, 2, 3].map((c) => `chk:["s-${t}","tab","c-${c}"]`);
      const rows = await cold.read("h1", ["transcript"], chunkIds);
      expect(rows).toHaveLength(4);
      expect(rows[0].payload.startsWith(`t${t}-c0:`)).toBe(true);
    }
    shardReads.length = 0;
    // Oldest transcript (s-0) was evicted from the 256 KB LRU, so reading it fetches from AsyncStorage.
    const reloaded = await cold.read("h1", ["transcript"], ['chk:["s-0","tab","c-0"]']);
    expect(reloaded[0]?.payload.startsWith("t0-c0:")).toBe(true);
    expect(shardReads).toHaveLength(1);
  });
});
