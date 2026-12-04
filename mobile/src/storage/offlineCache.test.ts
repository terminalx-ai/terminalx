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
});
