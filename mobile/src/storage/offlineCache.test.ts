import { describe, expect, it } from "vitest";
import {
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
function createFakeSqliteDriver(): { driver: OfflineSqliteDriver; meta: Map<string, string>; rows: Map<string, { host_id: string; kind: string; id: string; payload: string; updated_at_ms: number }> } {
  const meta = new Map<string, string>();
  const rows = new Map<string, { host_id: string; kind: string; id: string; payload: string; updated_at_ms: number }>();

  const conn: OfflineSqliteConnection = {
    async exec(sql: string) {
      if (/DROP TABLE IF EXISTS rows/i.test(sql)) rows.clear();
    },
    async run(sql: string, params: readonly SqliteValue[] = []) {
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
      const filtered = [...rows.values()].filter((r) => {
        if (r.host_id !== hostId) return false;
        const rest = params.slice(1).map(String);
        if (!rest.includes(r.kind)) return false;
        if (/AND id IN/i.test(sql)) {
          return rest.includes(r.id);
        }
        return true;
      });
      return filtered.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id)) as Row[];
    },
    async transaction(op) {
      await op(conn);
    },
  };

  return {
    driver: { open: async () => conn },
    meta,
    rows,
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
});
