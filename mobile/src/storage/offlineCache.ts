/**
 * Offline transcript, session, and workspace replica cache for TerminalX Mobile.
 *
 * MIT License — Ported and adapted from Orca (`stablyai/orca`, Copyright (c)
 * 2026 Lovecast Inc., MIT License; see THIRD-PARTY-NOTICES.md) SQLite row-store
 * replica cache patterns. Supports a native SQLite driver (`expo-sqlite` compatible)
 * with automatic AsyncStorage and in-memory fallbacks so Vitest, Expo Go, and
 * web work seamlessly without native SQLite binaries.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { isSealedLocalEnvelope, openLocalString, sealLocalString } from "../data/local-crypto";

export type OfflineCacheKind = "session" | "transcript" | "workspace" | "checkpoint";

export const OFFLINE_CACHE_SCHEMA_VERSION = 1;
const DEFAULT_STORAGE_PREFIX = "terminalx:offline-cache:v1";

export interface OfflineCacheKey {
  hostId: string;
  kind: OfflineCacheKind;
  id: string;
}

export interface OfflineCacheRowId {
  kind: OfflineCacheKind;
  id: string;
}

export interface OfflineCacheRow extends OfflineCacheKey {
  payload: string;
  updatedAtMs?: number;
}

export interface OfflineCacheRowSize extends OfflineCacheKey {
  bytes: number;
  updatedAtMs: number;
}

export interface OfflineCacheHostIndex {
  hostId: string;
  rows: OfflineCacheRowSize[];
}

export interface OfflineCacheChanges {
  upserts: readonly OfflineCacheRow[];
  deletes: readonly OfflineCacheKey[];
}

export type OfflineCacheBackend = "sqlite" | "async-storage" | "memory";

export interface OfflineCacheStore {
  readonly backend: OfflineCacheBackend;
  open(): Promise<void>;
  read(
    hostId: string,
    kinds: readonly OfflineCacheKind[],
    ids?: readonly string[],
  ): Promise<OfflineCacheRow[]>;
  readIds?(
    hostId: string,
    kinds?: readonly OfflineCacheKind[],
  ): Promise<OfflineCacheRowId[]>;
  readIndex(): Promise<OfflineCacheHostIndex[]>;
  apply(changes: OfflineCacheChanges): Promise<void>;
  deleteHost(hostId: string): Promise<void>;
  renameHost(oldHostId: string, newHostId: string): Promise<void>;
  pruneToMaxBytes(maxBytes: number): Promise<number>;
  clear(): Promise<void>;
}

export type SqliteValue = string | number | null;

export interface OfflineSqliteConnection {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: readonly SqliteValue[]): Promise<void>;
  all<Row>(sql: string, params?: readonly SqliteValue[]): Promise<Row[]>;
  transaction(operation: (connection: OfflineSqliteConnection) => Promise<void>): Promise<void>;
}

export interface OfflineSqliteDriver {
  open(): Promise<OfflineSqliteConnection>;
}

export interface KeyValueStorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  multiGet?(keys: readonly string[]): Promise<readonly (readonly [string, string | null])[]>;
  multiSet?(keyValuePairs: ReadonlyArray<readonly [string, string]>): Promise<void>;
  multiRemove?(keys: readonly string[]): Promise<void>;
}

const CREATE_META_SQL = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  )
`;

const CREATE_ROWS_SQL = `
  CREATE TABLE IF NOT EXISTS rows (
    host_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('session', 'transcript', 'workspace', 'checkpoint')),
    id TEXT NOT NULL,
    payload TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (host_id, kind, id)
  )
`;

const textEncoder = new TextEncoder();
const VALID_KINDS = new Set<OfflineCacheKind>(["session", "transcript", "workspace", "checkpoint"]);

function isOfflineCacheKind(value: unknown): value is OfflineCacheKind {
  return typeof value === "string" && VALID_KINDS.has(value as OfflineCacheKind);
}

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function rowCompositeKey(key: OfflineCacheKey): string {
  return `${key.hostId}\u0000${key.kind}\u0000${key.id}`;
}

function sortRowsForIndex(rows: OfflineCacheRowSize[]): OfflineCacheRowSize[] {
  return rows.sort((a, b) =>
    a.hostId.localeCompare(b.hostId) ||
    a.kind.localeCompare(b.kind) ||
    a.id.localeCompare(b.id),
  );
}

/**
 * SQLite-backed replica row store (works with `expo-sqlite` or any driver
 * implementing `OfflineSqliteDriver`).
 */
export function createSqliteOfflineCache(
  driver: OfflineSqliteDriver,
  options: { schemaVersion?: number; now?: () => number } = {},
): OfflineCacheStore {
  const schemaVersion = options.schemaVersion ?? OFFLINE_CACHE_SCHEMA_VERSION;
  const now = options.now ?? (() => Date.now());
  let connection: OfflineSqliteConnection | null = null;
  let opening: Promise<void> | null = null;

  function requireConnection(): OfflineSqliteConnection {
    if (!connection) {
      throw new Error("Offline cache has not been opened. Call open() first.");
    }
    return connection;
  }

  async function open(): Promise<void> {
    opening ??= (async () => {
      const conn = await driver.open();
      await conn.exec(CREATE_META_SQL);
      const metaRows = await conn.all<{ value: string }>(
        "SELECT value FROM meta WHERE key = ?",
        ["schema_version"],
      );
      if (metaRows[0]?.value !== String(schemaVersion)) {
        await conn.transaction(async (tx) => {
          await tx.exec("DROP TABLE IF EXISTS rows");
          await tx.exec(CREATE_ROWS_SQL);
          await tx.run("DELETE FROM meta");
          await tx.run("INSERT INTO meta (key, value) VALUES (?, ?)", [
            "schema_version",
            String(schemaVersion),
          ]);
        });
      } else {
        await conn.exec(CREATE_ROWS_SQL);
      }
      connection = conn;
    })();

    try {
      await opening;
    } catch (error) {
      opening = null;
      throw error;
    }
  }

  async function readIndex(): Promise<OfflineCacheHostIndex[]> {
    const stored = await requireConnection().all<{
      host_id: string;
      kind: OfflineCacheKind;
      id: string;
      bytes: number;
      updated_at_ms: number;
    }>(
      `SELECT host_id, kind, id, length(CAST(payload AS BLOB)) AS bytes, updated_at_ms
       FROM rows
       ORDER BY host_id, kind, id`,
    );
    const hosts = new Map<string, OfflineCacheRowSize[]>();
    for (const row of stored) {
      const list = hosts.get(row.host_id) ?? [];
      list.push({
        hostId: row.host_id,
        kind: row.kind,
        id: row.id,
        bytes: row.bytes,
        updatedAtMs: row.updated_at_ms,
      });
      hosts.set(row.host_id, list);
    }
    return Array.from(hosts, ([hostId, rows]) => ({ hostId, rows }));
  }

  async function read(
    hostId: string,
    kinds: readonly OfflineCacheKind[],
    ids?: readonly string[],
  ): Promise<OfflineCacheRow[]> {
    if (kinds.length === 0 || ids?.length === 0) return [];
    const kindPlaceholders = kinds.map(() => "?").join(", ");
    const idClause = ids ? ` AND id IN (${ids.map(() => "?").join(", ")})` : "";
    const stored = await requireConnection().all<{
      host_id: string;
      kind: OfflineCacheKind;
      id: string;
      payload: string;
      updated_at_ms: number;
    }>(
      `SELECT host_id, kind, id, payload, updated_at_ms FROM rows
       WHERE host_id = ? AND kind IN (${kindPlaceholders})${idClause}
       ORDER BY kind, id`,
      [hostId, ...kinds, ...(ids ?? [])],
    );
    return stored.map((row) => ({
      hostId: row.host_id,
      kind: row.kind,
      id: row.id,
      payload: row.payload,
      updatedAtMs: row.updated_at_ms,
    }));
  }

  async function readIds(
    hostId: string,
    kinds?: readonly OfflineCacheKind[],
  ): Promise<OfflineCacheRowId[]> {
    if (kinds && kinds.length === 0) return [];
    const kindClause = kinds
      ? ` AND kind IN (${kinds.map(() => "?").join(", ")})`
      : "";
    // Covering-index query on PRIMARY KEY (host_id, kind, id): never reads payload pages.
    const stored = await requireConnection().all<{
      kind: OfflineCacheKind;
      id: string;
    }>(
      `SELECT kind, id FROM rows
       WHERE host_id = ?${kindClause}
       ORDER BY kind, id`,
      [hostId, ...(kinds ?? [])],
    );
    return stored.map((row) => ({
      kind: row.kind,
      id: row.id,
    }));
  }

  async function apply(changes: OfflineCacheChanges): Promise<void> {
    if (changes.deletes.length === 0 && changes.upserts.length === 0) return;
    await requireConnection().transaction(async (tx) => {
      for (const key of changes.deletes) {
        await tx.run("DELETE FROM rows WHERE host_id = ? AND kind = ? AND id = ?", [
          key.hostId,
          key.kind,
          key.id,
        ]);
      }
      for (const row of changes.upserts) {
        await tx.run(
          `INSERT INTO rows (host_id, kind, id, payload, updated_at_ms) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (host_id, kind, id) DO UPDATE
           SET payload = excluded.payload, updated_at_ms = excluded.updated_at_ms`,
          [row.hostId, row.kind, row.id, row.payload, row.updatedAtMs ?? now()],
        );
      }
    });
  }

  async function deleteHost(hostId: string): Promise<void> {
    await requireConnection().run("DELETE FROM rows WHERE host_id = ?", [hostId]);
  }

  async function renameHost(oldHostId: string, newHostId: string): Promise<void> {
    if (oldHostId === newHostId) return;
    await requireConnection().transaction(async (tx) => {
      await tx.run(
        `INSERT INTO rows (host_id, kind, id, payload, updated_at_ms)
         SELECT ?, kind, id, payload, updated_at_ms FROM rows WHERE host_id = ?
         ON CONFLICT (host_id, kind, id) DO UPDATE
         SET payload = excluded.payload, updated_at_ms = excluded.updated_at_ms`,
        [newHostId, oldHostId],
      );
      await tx.run("DELETE FROM rows WHERE host_id = ?", [oldHostId]);
    });
  }

  async function pruneToMaxBytes(maxBytes: number): Promise<number> {
    const index = await readIndex();
    const all = index.flatMap((host) => host.rows);
    let total = all.reduce((sum, item) => sum + item.bytes, 0);
    if (total <= maxBytes) return 0;

    // Evict oldest rows first while preserving checkpoints when possible.
    const candidates = [...all].sort((a, b) => {
      const aWeight = a.kind === "checkpoint" ? 1 : 0;
      const bWeight = b.kind === "checkpoint" ? 1 : 0;
      if (aWeight !== bWeight) return aWeight - bWeight;
      return a.updatedAtMs - b.updatedAtMs;
    });

    const toDelete: OfflineCacheKey[] = [];
    for (const row of candidates) {
      if (total <= maxBytes) break;
      toDelete.push({ hostId: row.hostId, kind: row.kind, id: row.id });
      total -= row.bytes;
    }
    if (toDelete.length > 0) {
      await apply({ upserts: [], deletes: toDelete });
    }
    return toDelete.length;
  }

  async function clear(): Promise<void> {
    await requireConnection().run("DELETE FROM rows");
  }

  return {
    backend: "sqlite",
    open,
    read,
    readIds,
    readIndex,
    apply,
    deleteHost,
    renameHost,
    pruneToMaxBytes,
    clear,
  };
}

interface SerializedFallbackStore {
  schemaVersion: number;
  rows: (OfflineCacheRow & { updatedAtMs: number })[];
}

const SHARDED_INDEX_FORMAT = 2;

interface ShardedFallbackIndex {
  format: typeof SHARDED_INDEX_FORMAT;
  schemaVersion: number;
  entries: OfflineCacheRowSize[];
}

function indexStorageKey(prefix: string): string {
  return `${prefix}:index`;
}

function rowStorageKey(prefix: string, key: OfflineCacheKey): string {
  return `${prefix}:row:${JSON.stringify([key.hostId, key.kind, key.id])}`;
}

function isValidIndexEntry(entry: unknown): entry is OfflineCacheRowSize {
  if (!entry || typeof entry !== "object") return false;
  const candidate = entry as Partial<OfflineCacheRowSize>;
  return (
    typeof candidate.hostId === "string" &&
    isOfflineCacheKind(candidate.kind) &&
    typeof candidate.id === "string" &&
    typeof candidate.bytes === "number" &&
    Number.isFinite(candidate.bytes) &&
    candidate.bytes >= 0 &&
    typeof candidate.updatedAtMs === "number" &&
    Number.isFinite(candidate.updatedAtMs)
  );
}

async function storageMultiGet(
  storage: KeyValueStorageAdapter,
  keys: readonly string[],
): Promise<readonly (readonly [string, string | null])[]> {
  if (keys.length === 0) return [];
  if (keys.length === 1) {
    return [[keys[0], await storage.getItem(keys[0])]];
  }
  if (typeof storage.multiGet === "function") {
    return storage.multiGet(keys);
  }
  return Promise.all(keys.map(async (key) => [key, await storage.getItem(key)] as const));
}

async function storageMultiSet(
  storage: KeyValueStorageAdapter,
  pairs: ReadonlyArray<readonly [string, string]>,
): Promise<void> {
  if (pairs.length === 0) return;
  if (pairs.length === 1) {
    await storage.setItem(pairs[0][0], pairs[0][1]);
    return;
  }
  if (typeof storage.multiSet === "function") {
    await storage.multiSet(pairs);
    return;
  }
  await Promise.all(pairs.map(([key, value]) => storage.setItem(key, value)));
}

async function storageMultiRemove(
  storage: KeyValueStorageAdapter,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 0) return;
  if (keys.length === 1) {
    await storage.removeItem(keys[0]);
    return;
  }
  if (typeof storage.multiRemove === "function") {
    await storage.multiRemove(keys);
    return;
  }
  await Promise.all(keys.map((key) => storage.removeItem(key)));
}

/** Default entry cap for the in-memory payload LRU in front of sharded AsyncStorage. */
export const DEFAULT_MAX_CACHED_PAYLOAD_ENTRIES = 128;
/** Default UTF-16 byte cap (8 MiB) for the in-memory payload LRU in front of sharded AsyncStorage. */
export const DEFAULT_MAX_CACHED_PAYLOAD_BYTES = 8 * 1024 * 1024;

/**
 * In-memory or sharded AsyncStorage-backed offline cache implementing the exact
 * same `OfflineCacheStore` contract as SQLite.
 *
 * When backed by `KeyValueStorageAdapter`, each cached row payload is stored
 * under its own shard key and tracked by a small metadata index key so single
 * updates, reads, and evictions never serialize or parse untouched entries.
 * Legacy monolithic blobs are transparently migrated once on `open()`.
 */
function createMapOfflineCache(options: {
  backend: "async-storage" | "memory";
  storage?: KeyValueStorageAdapter;
  storageKey?: string;
  schemaVersion?: number;
  now?: () => number;
  maxCachedPayloadEntries?: number;
  maxCachedPayloadBytes?: number;
}): OfflineCacheStore {
  const schemaVersion = options.schemaVersion ?? OFFLINE_CACHE_SCHEMA_VERSION;
  const storageKey = options.storageKey ?? DEFAULT_STORAGE_PREFIX;
  const idxKey = indexStorageKey(storageKey);
  const now = options.now ?? (() => Date.now());
  const storage = options.storage;
  const maxCachedPayloadEntries = Math.max(
    0,
    options.maxCachedPayloadEntries ?? DEFAULT_MAX_CACHED_PAYLOAD_ENTRIES,
  );
  const maxCachedPayloadBytes = Math.max(
    0,
    options.maxCachedPayloadBytes ?? DEFAULT_MAX_CACHED_PAYLOAD_BYTES,
  );
  const index = new Map<string, OfflineCacheRowSize>();
  const payloads = new Map<string, string>();
  const generations = new Map<string, number>();
  let cachedPayloadBytes = 0;
  let storeEpoch = 0;
  let opened = false;
  let opening: Promise<void> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  function payloadUtf16Bytes(value: string): number {
    return value.length * 2;
  }

  function getCachedPayload(compositeKey: string): string | undefined {
    const existing = payloads.get(compositeKey);
    if (existing === undefined) return undefined;
    if (storage) {
      // Promote to most-recently-used so hot rows stay resident under eviction pressure.
      payloads.delete(compositeKey);
      payloads.set(compositeKey, existing);
    }
    return existing;
  }

  function deleteCachedPayload(compositeKey: string): void {
    const existing = payloads.get(compositeKey);
    if (existing === undefined) return;
    payloads.delete(compositeKey);
    if (storage) {
      cachedPayloadBytes = Math.max(0, cachedPayloadBytes - payloadUtf16Bytes(existing));
    }
  }

  function clearCachedPayloads(): void {
    payloads.clear();
    cachedPayloadBytes = 0;
  }

  function setCachedPayload(compositeKey: string, value: string): void {
    if (!storage) {
      // Without backing storage, `payloads` is the authoritative store and must not evict entries.
      payloads.set(compositeKey, value);
      return;
    }
    deleteCachedPayload(compositeKey);
    const bytes = payloadUtf16Bytes(value);
    if (
      maxCachedPayloadEntries === 0 ||
      maxCachedPayloadBytes === 0 ||
      bytes > maxCachedPayloadBytes
    ) {
      return;
    }
    payloads.set(compositeKey, value);
    cachedPayloadBytes += bytes;
    while (payloads.size > maxCachedPayloadEntries || cachedPayloadBytes > maxCachedPayloadBytes) {
      const oldestKey = payloads.keys().next().value;
      if (oldestKey === undefined) break;
      deleteCachedPayload(oldestKey);
    }
  }

  function bumpGeneration(compositeKey: string): void {
    generations.set(compositeKey, (generations.get(compositeKey) ?? 0) + 1);
  }

  function enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const next = writeChain.then(operation, operation);
    writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function persistIndex(entries: OfflineCacheRowSize[]): Promise<void> {
    if (!storage) return;
    const serialized: ShardedFallbackIndex = {
      format: SHARDED_INDEX_FORMAT,
      schemaVersion,
      entries,
    };
    await storage.setItem(idxKey, JSON.stringify(serialized));
  }

  async function bestEffortRemove(keys: readonly string[]): Promise<void> {
    if (!storage || keys.length === 0) return;
    try {
      await storageMultiRemove(storage, keys);
    } catch {
      // Cleanup of stale shards or legacy keys must not mask recovery or committed state.
    }
  }

  async function migrateLegacyBlob(): Promise<void> {
    if (!storage) return;
    let rawLegacy: string | null = null;
    try {
      rawLegacy = await storage.getItem(storageKey);
    } catch {
      return;
    }
    if (!rawLegacy) return;

    let parsed: Partial<SerializedFallbackStore>;
    try {
      parsed = JSON.parse(rawLegacy) as Partial<SerializedFallbackStore>;
    } catch {
      index.clear();
      clearCachedPayloads();
      await bestEffortRemove([storageKey]);
      return;
    }

    if (parsed.schemaVersion !== schemaVersion || !Array.isArray(parsed.rows)) {
      index.clear();
      clearCachedPayloads();
      await bestEffortRemove([storageKey]);
      try {
        await persistIndex([]);
      } catch {
        // Leave empty in-memory state if storage is full during reset.
      }
      return;
    }

    const migratedEntries: OfflineCacheRowSize[] = [];
    const migratedPayloads = new Map<string, string>();
    const shardPairs: [string, string][] = [];
    index.clear();
    clearCachedPayloads();
    for (const row of parsed.rows) {
      if (
        row &&
        typeof row.hostId === "string" &&
        isOfflineCacheKind(row.kind) &&
        typeof row.id === "string" &&
        typeof row.payload === "string"
      ) {
        const entry: OfflineCacheRowSize = {
          hostId: row.hostId,
          kind: row.kind,
          id: row.id,
          bytes: utf8ByteLength(row.payload),
          updatedAtMs:
            typeof row.updatedAtMs === "number" && Number.isFinite(row.updatedAtMs)
              ? row.updatedAtMs
              : now(),
        };
        const compositeKey = rowCompositeKey(entry);
        index.set(compositeKey, entry);
        migratedPayloads.set(compositeKey, row.payload);
        setCachedPayload(compositeKey, row.payload);
      }
    }
    for (const [compositeKey, entry] of index.entries()) {
      migratedEntries.push(entry);
      shardPairs.push([rowStorageKey(storageKey, entry), migratedPayloads.get(compositeKey)!]);
    }

    try {
      await storageMultiSet(storage, shardPairs);
      await persistIndex(migratedEntries);
      // Only remove the legacy monolithic blob once every shard and the index are persisted.
      await bestEffortRemove([storageKey]);
    } catch {
      // Preserve the legacy blob on storage failure so cached data is never lost.
    }
  }

  async function open(): Promise<void> {
    if (opened) return;
    opening ??= (async () => {
      if (storage) {
        let loadedFromShardedIndex = false;
        try {
          const rawIndex = await storage.getItem(idxKey);
          if (rawIndex !== null) {
            const parsed = JSON.parse(rawIndex) as Partial<ShardedFallbackIndex>;
            if (parsed.format === SHARDED_INDEX_FORMAT && Array.isArray(parsed.entries)) {
              loadedFromShardedIndex = true;
              if (parsed.schemaVersion === schemaVersion) {
                index.clear();
                clearCachedPayloads();
                for (const entry of parsed.entries) {
                  if (isValidIndexEntry(entry)) {
                    index.set(rowCompositeKey(entry), {
                      hostId: entry.hostId,
                      kind: entry.kind,
                      id: entry.id,
                      bytes: entry.bytes,
                      updatedAtMs: entry.updatedAtMs,
                    });
                  }
                }
              } else {
                const staleShardKeys: string[] = [];
                for (const entry of parsed.entries) {
                  if (
                    entry &&
                    typeof entry.hostId === "string" &&
                    isOfflineCacheKind(entry.kind) &&
                    typeof entry.id === "string"
                  ) {
                    staleShardKeys.push(rowStorageKey(storageKey, entry));
                  }
                }
                staleShardKeys.push(storageKey);
                index.clear();
                clearCachedPayloads();
                await bestEffortRemove(staleShardKeys);
                try {
                  await persistIndex([]);
                } catch {
                  // Leave clean empty in-memory state if storage rejects the empty index write.
                }
              }
            } else {
              index.clear();
              clearCachedPayloads();
              await bestEffortRemove([idxKey]);
            }
          }
        } catch {
          index.clear();
          clearCachedPayloads();
          await bestEffortRemove([idxKey]);
        }

        if (!loadedFromShardedIndex) {
          await migrateLegacyBlob();
        }
      }
      opened = true;
    })();

    try {
      await opening;
    } catch (error) {
      opening = null;
      throw error;
    }
  }

  function ensureOpen(): void {
    if (!opened) {
      throw new Error("Offline cache has not been opened. Call open() first.");
    }
  }

  async function read(
    hostId: string,
    kinds: readonly OfflineCacheKind[],
    ids?: readonly string[],
  ): Promise<OfflineCacheRow[]> {
    ensureOpen();
    if (kinds.length === 0 || ids?.length === 0) return [];
    const kindSet = new Set(kinds);
    const idSet = ids ? new Set(ids) : null;
    const matched: OfflineCacheRow[] = [];
    const missing: { compositeKey: string; entry: OfflineCacheRowSize; generation: number; epoch: number }[] = [];

    for (const [compositeKey, entry] of index.entries()) {
      if (entry.hostId !== hostId) continue;
      if (!kindSet.has(entry.kind)) continue;
      if (idSet && !idSet.has(entry.id)) continue;
      const cachedPayload = getCachedPayload(compositeKey);
      if (cachedPayload !== undefined) {
        matched.push({
          hostId: entry.hostId,
          kind: entry.kind,
          id: entry.id,
          payload: cachedPayload,
          updatedAtMs: entry.updatedAtMs,
        });
      } else if (storage) {
        missing.push({
          compositeKey,
          entry: { ...entry },
          generation: generations.get(compositeKey) ?? 0,
          epoch: storeEpoch,
        });
      }
    }

    if (missing.length > 0 && storage) {
      const shardKeys = missing.map((item) => rowStorageKey(storageKey, item.entry));
      const fetched = await storageMultiGet(storage, shardKeys);
      const valueByKey = new Map<string, string | null>();
      for (const [key, value] of fetched) {
        valueByKey.set(key, value);
      }
      for (let i = 0; i < missing.length; i++) {
        const item = missing[i];
        const value = valueByKey.get(shardKeys[i]) ?? null;
        const stillCurrent =
          storeEpoch === item.epoch &&
          (generations.get(item.compositeKey) ?? 0) === item.generation &&
          index.has(item.compositeKey);
        if (value === null) {
          if (stillCurrent) {
            index.delete(item.compositeKey);
            deleteCachedPayload(item.compositeKey);
          }
          continue;
        }
        if (stillCurrent) {
          setCachedPayload(item.compositeKey, value);
        }
        matched.push({
          hostId: item.entry.hostId,
          kind: item.entry.kind,
          id: item.entry.id,
          payload: value,
          updatedAtMs: item.entry.updatedAtMs,
        });
      }
    }

    return matched.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  }

  async function readIds(
    hostId: string,
    kinds?: readonly OfflineCacheKind[],
  ): Promise<OfflineCacheRowId[]> {
    ensureOpen();
    if (kinds && kinds.length === 0) return [];
    const kindSet = kinds ? new Set(kinds) : null;
    const matched: OfflineCacheRowId[] = [];
    // Iterate metadata index directly without touching storage shards or `payloads`.
    for (const entry of index.values()) {
      if (entry.hostId !== hostId) continue;
      if (kindSet && !kindSet.has(entry.kind)) continue;
      matched.push({ kind: entry.kind, id: entry.id });
    }
    return matched.sort((a, b) =>
      a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
  }

  async function readIndex(): Promise<OfflineCacheHostIndex[]> {
    ensureOpen();
    const byHost = new Map<string, OfflineCacheRowSize[]>();
    for (const entry of index.values()) {
      const list = byHost.get(entry.hostId) ?? [];
      list.push({ ...entry });
      byHost.set(entry.hostId, list);
    }
    return Array.from(byHost.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([hostId, list]) => ({ hostId, rows: sortRowsForIndex(list) }));
  }

  async function apply(changes: OfflineCacheChanges): Promise<void> {
    ensureOpen();
    if (changes.deletes.length === 0 && changes.upserts.length === 0) return;
    await enqueueWrite(async () => {
      const upsertsByKey = new Map<string, { entry: OfflineCacheRowSize; payload: string }>();
      for (const row of changes.upserts) {
        const compositeKey = rowCompositeKey(row);
        upsertsByKey.set(compositeKey, {
          entry: {
            hostId: row.hostId,
            kind: row.kind,
            id: row.id,
            bytes: utf8ByteLength(row.payload),
            updatedAtMs: row.updatedAtMs ?? now(),
          },
          payload: row.payload,
        });
      }

      const deletesByKey = new Map<string, OfflineCacheKey>();
      for (const key of changes.deletes) {
        const compositeKey = rowCompositeKey(key);
        if (!upsertsByKey.has(compositeKey) && index.has(compositeKey)) {
          deletesByKey.set(compositeKey, key);
        }
      }

      if (upsertsByKey.size === 0 && deletesByKey.size === 0) return;

      const nextEntries: OfflineCacheRowSize[] = [];
      for (const [compositeKey, entry] of index.entries()) {
        if (!deletesByKey.has(compositeKey) && !upsertsByKey.has(compositeKey)) {
          nextEntries.push(entry);
        }
      }
      for (const { entry } of upsertsByKey.values()) {
        nextEntries.push(entry);
      }

      if (storage) {
        const shardPairs: [string, string][] = [];
        const newShardKeys: string[] = [];
        for (const [compositeKey, { entry, payload }] of upsertsByKey.entries()) {
          const shardKey = rowStorageKey(storageKey, entry);
          shardPairs.push([shardKey, payload]);
          if (!index.has(compositeKey)) {
            newShardKeys.push(shardKey);
          }
        }

        // Write changed shards before updating the index so the index never points to missing shards.
        await storageMultiSet(storage, shardPairs);
        try {
          await persistIndex(nextEntries);
        } catch (error) {
          await bestEffortRemove(newShardKeys);
          throw error;
        }
      }

      for (const compositeKey of deletesByKey.keys()) {
        index.delete(compositeKey);
        deleteCachedPayload(compositeKey);
        bumpGeneration(compositeKey);
      }
      for (const [compositeKey, { entry, payload }] of upsertsByKey.entries()) {
        index.set(compositeKey, entry);
        setCachedPayload(compositeKey, payload);
        bumpGeneration(compositeKey);
      }

      if (storage && deletesByKey.size > 0) {
        const removedShardKeys = Array.from(deletesByKey.values(), (key) =>
          rowStorageKey(storageKey, key),
        );
        await bestEffortRemove(removedShardKeys);
      }
    });
  }

  async function deleteHost(hostId: string): Promise<void> {
    ensureOpen();
    await enqueueWrite(async () => {
      const removed: { compositeKey: string; entry: OfflineCacheRowSize }[] = [];
      const nextEntries: OfflineCacheRowSize[] = [];
      for (const [compositeKey, entry] of index.entries()) {
        if (entry.hostId === hostId) {
          removed.push({ compositeKey, entry });
        } else {
          nextEntries.push(entry);
        }
      }
      if (removed.length === 0) return;

      if (storage) {
        await persistIndex(nextEntries);
      }
      for (const { compositeKey } of removed) {
        index.delete(compositeKey);
        deleteCachedPayload(compositeKey);
        bumpGeneration(compositeKey);
      }
      if (storage) {
        await bestEffortRemove(removed.map(({ entry }) => rowStorageKey(storageKey, entry)));
      }
    });
  }

  async function renameHost(oldHostId: string, newHostId: string): Promise<void> {
    ensureOpen();
    if (oldHostId === newHostId) return;
    await enqueueWrite(async () => {
      const toMove: { oldCompositeKey: string; entry: OfflineCacheRowSize }[] = [];
      for (const [compositeKey, entry] of index.entries()) {
        if (entry.hostId === oldHostId) {
          toMove.push({ oldCompositeKey: compositeKey, entry });
        }
      }
      if (toMove.length === 0) return;

      const missing = toMove.filter(({ oldCompositeKey }) => !payloads.has(oldCompositeKey));
      const loadedPayloads = new Map<string, string>();
      if (missing.length > 0 && storage) {
        const missingShardKeys = missing.map(({ entry }) => rowStorageKey(storageKey, entry));
        const fetched = await storageMultiGet(storage, missingShardKeys);
        const valueByKey = new Map<string, string | null>();
        for (const [key, value] of fetched) {
          valueByKey.set(key, value);
        }
        for (let i = 0; i < missing.length; i++) {
          const value = valueByKey.get(missingShardKeys[i]);
          if (typeof value === "string") {
            loadedPayloads.set(missing[i].oldCompositeKey, value);
          }
        }
      }

      const moved: {
        oldCompositeKey: string;
        oldEntry: OfflineCacheRowSize;
        newCompositeKey: string;
        newEntry: OfflineCacheRowSize;
        payload: string;
      }[] = [];
      const oldKeysToRemove = new Set<string>();
      const newEntriesByKey = new Map<string, OfflineCacheRowSize>();

      for (const { oldCompositeKey, entry } of toMove) {
        oldKeysToRemove.add(oldCompositeKey);
        const payload = payloads.get(oldCompositeKey) ?? loadedPayloads.get(oldCompositeKey);
        if (payload === undefined) continue;
        const newEntry: OfflineCacheRowSize = { ...entry, hostId: newHostId };
        const newCompositeKey = rowCompositeKey(newEntry);
        moved.push({
          oldCompositeKey,
          oldEntry: entry,
          newCompositeKey,
          newEntry,
          payload,
        });
        newEntriesByKey.set(newCompositeKey, newEntry);
      }

      const nextEntries: OfflineCacheRowSize[] = [];
      for (const [compositeKey, entry] of index.entries()) {
        if (!oldKeysToRemove.has(compositeKey) && !newEntriesByKey.has(compositeKey)) {
          nextEntries.push(entry);
        }
      }
      for (const newEntry of newEntriesByKey.values()) {
        nextEntries.push(newEntry);
      }

      if (storage) {
        const newShardPairs: [string, string][] = moved.map(({ newEntry, payload }) => [
          rowStorageKey(storageKey, newEntry),
          payload,
        ]);
        const brandNewShardKeys = moved
          .filter(({ newCompositeKey }) => !index.has(newCompositeKey))
          .map(({ newEntry }) => rowStorageKey(storageKey, newEntry));

        await storageMultiSet(storage, newShardPairs);
        try {
          await persistIndex(nextEntries);
        } catch (error) {
          await bestEffortRemove(brandNewShardKeys);
          throw error;
        }
      }

      for (const oldCompositeKey of oldKeysToRemove) {
        index.delete(oldCompositeKey);
        deleteCachedPayload(oldCompositeKey);
        bumpGeneration(oldCompositeKey);
      }
      for (const { newCompositeKey, newEntry, payload } of moved) {
        index.set(newCompositeKey, newEntry);
        setCachedPayload(newCompositeKey, payload);
        bumpGeneration(newCompositeKey);
      }

      if (storage) {
        const staleShardKeys = toMove.map(({ entry }) => rowStorageKey(storageKey, entry));
        await bestEffortRemove(staleShardKeys);
      }
    });
  }

  async function pruneToMaxBytes(maxBytes: number): Promise<number> {
    ensureOpen();
    const hostIndex = await readIndex();
    const all = hostIndex.flatMap((host) => host.rows);
    let total = all.reduce((sum, item) => sum + item.bytes, 0);
    if (total <= maxBytes) return 0;

    const candidates = [...all].sort((a, b) => {
      const aWeight = a.kind === "checkpoint" ? 1 : 0;
      const bWeight = b.kind === "checkpoint" ? 1 : 0;
      if (aWeight !== bWeight) return aWeight - bWeight;
      return a.updatedAtMs - b.updatedAtMs;
    });

    const toDelete: OfflineCacheKey[] = [];
    for (const row of candidates) {
      if (total <= maxBytes) break;
      toDelete.push({ hostId: row.hostId, kind: row.kind, id: row.id });
      total -= row.bytes;
    }
    if (toDelete.length > 0) {
      await apply({ upserts: [], deletes: toDelete });
    }
    return toDelete.length;
  }

  async function clear(): Promise<void> {
    ensureOpen();
    await enqueueWrite(async () => {
      const keysToRemove: string[] = [];
      for (const entry of index.values()) {
        keysToRemove.push(rowStorageKey(storageKey, entry));
      }
      keysToRemove.push(idxKey, storageKey);
      index.clear();
      clearCachedPayloads();
      generations.clear();
      storeEpoch++;
      if (storage) {
        await storageMultiRemove(storage, keysToRemove);
      }
    });
  }

  return {
    backend: options.backend,
    open,
    read,
    readIds,
    readIndex,
    apply,
    deleteHost,
    renameHost,
    pruneToMaxBytes,
    clear,
  };
}

export function createAsyncStorageOfflineCache(
  storage: KeyValueStorageAdapter = AsyncStorage,
  options: {
    storageKey?: string;
    schemaVersion?: number;
    now?: () => number;
    maxCachedPayloadEntries?: number;
    maxCachedPayloadBytes?: number;
  } = {},
): OfflineCacheStore {
  return createMapOfflineCache({
    backend: "async-storage",
    storage,
    ...options,
  });
}

export function createMemoryOfflineCache(
  options: { schemaVersion?: number; now?: () => number } = {},
): OfflineCacheStore {
  return createMapOfflineCache({
    backend: "memory",
    ...options,
  });
}

/**
 * Creates the best available offline cache store for the current runtime:
 * 1. SQLite when a native `sqliteDriver` is provided.
 * 2. AsyncStorage when `storage` (or React Native AsyncStorage) is available.
 * 3. In-memory fallback otherwise.
 */
export function createOfflineCache(options: {
  sqliteDriver?: OfflineSqliteDriver | null;
  storage?: KeyValueStorageAdapter | null;
  storageKey?: string;
  schemaVersion?: number;
  now?: () => number;
  maxCachedPayloadEntries?: number;
  maxCachedPayloadBytes?: number;
} = {}): OfflineCacheStore {
  if (options.sqliteDriver) {
    return createSqliteOfflineCache(options.sqliteDriver, {
      schemaVersion: options.schemaVersion,
      now: options.now,
    });
  }
  if (options.storage !== null) {
    const adapter = options.storage ?? AsyncStorage;
    if (adapter && typeof adapter.getItem === "function") {
      return createAsyncStorageOfflineCache(adapter, {
        storageKey: options.storageKey,
        schemaVersion: options.schemaVersion,
        now: options.now,
        maxCachedPayloadEntries: options.maxCachedPayloadEntries,
        maxCachedPayloadBytes: options.maxCachedPayloadBytes,
      });
    }
  }
  return createMemoryOfflineCache({
    schemaVersion: options.schemaVersion,
    now: options.now,
  });
}

/** Typed JSON helper for storing a session snapshot, transcript, or checkpoint. */
export async function putCachedJson<T>(
  store: OfflineCacheStore,
  key: OfflineCacheKey,
  value: T,
  updatedAtMs?: number,
): Promise<void> {
  await store.apply({
    deletes: [],
    upserts: [{ ...key, payload: JSON.stringify(value), updatedAtMs }],
  });
}

/** Typed JSON helper for reading a single cached record, returning null if missing or corrupt. */
export async function getCachedJson<T>(
  store: OfflineCacheStore,
  key: OfflineCacheKey,
): Promise<T | null> {
  const rows = await store.read(key.hostId, [key.kind], [key.id]);
  if (rows.length === 0) return null;
  try {
    return JSON.parse(rows[0].payload) as T;
  } catch {
    return null;
  }
}

const sealedPurpose = (key: OfflineCacheKey) =>
  `terminalx:offline-cache:v1:${JSON.stringify([key.hostId, key.kind, key.id])}`;

/**
 * Typed JSON helper that encrypts the value with device-only AES-256-GCM
 * (`local-crypto.ts`) bound to `(hostId, kind, id)` before storing in `store`.
 */
export async function putSealedCachedJson<T>(
  store: OfflineCacheStore,
  key: OfflineCacheKey,
  value: T,
  updatedAtMs?: number,
): Promise<void> {
  const sealed = await sealLocalString(JSON.stringify(value), sealedPurpose(key));
  await store.apply({
    deletes: [],
    upserts: [{ ...key, payload: sealed, updatedAtMs }],
  });
}

/**
 * Typed JSON helper that reads and decrypts a device-sealed record from `store`.
 * Rejects unsealed plaintext or tampered envelopes by returning `null`.
 */
export async function getSealedCachedJson<T>(
  store: OfflineCacheStore,
  key: OfflineCacheKey,
): Promise<T | null> {
  const rows = await store.read(key.hostId, [key.kind], [key.id]);
  if (rows.length === 0) return null;
  const raw = rows[0].payload;
  if (!isSealedLocalEnvelope(raw)) return null;
  const plaintext = await openLocalString(raw, sealedPurpose(key));
  if (plaintext === null) return null;
  try {
    return JSON.parse(plaintext) as T;
  } catch {
    return null;
  }
}

/** Minimal `expo-sqlite` async database surface adapted into `OfflineSqliteDriver`. */
export interface ExpoSqliteDatabaseLike {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: SqliteValue[]): Promise<unknown>;
  getAllAsync<Row>(sql: string, ...params: SqliteValue[]): Promise<Row[]>;
  withExclusiveTransactionAsync?(task: (tx: ExpoSqliteDatabaseLike) => Promise<void>): Promise<void>;
  withTransactionAsync?(task: () => Promise<void>): Promise<void>;
}

/**
 * Adapts an `expo-sqlite` `openDatabaseAsync` function into an `OfflineSqliteDriver`
 * without statically importing `expo-sqlite` (safe when `expo-sqlite` is not installed).
 */
export function createExpoSqliteDriver(
  openDatabaseAsync: (databaseName: string) => Promise<ExpoSqliteDatabaseLike>,
  databaseName = "terminalx-offline-cache.db",
): OfflineSqliteDriver {
  const wrap = (db: ExpoSqliteDatabaseLike): OfflineSqliteConnection => {
    const conn: OfflineSqliteConnection = {
      exec: (sql) => db.execAsync(sql),
      run: async (sql, params = []) => {
        await db.runAsync(sql, ...params);
      },
      all: <Row>(sql: string, params: readonly SqliteValue[] = []) => db.getAllAsync<Row>(sql, ...params),
      transaction: async (operation) => {
        if (typeof db.withExclusiveTransactionAsync === "function") {
          await db.withExclusiveTransactionAsync(async (tx) => operation(wrap(tx)));
          return;
        }
        if (typeof db.withTransactionAsync === "function") {
          await db.withTransactionAsync(async () => operation(conn));
          return;
        }
        await operation(conn);
      },
    };
    return conn;
  };
  return {
    open: async () => wrap(await openDatabaseAsync(databaseName)),
  };
}

let registeredSqliteDriver: OfflineSqliteDriver | null = null;

/** Registers a native SQLite driver (e.g. from `expo-sqlite`) for runtime offline caching. */
export function registerOfflineSqliteDriver(driver: OfflineSqliteDriver | null): void {
  registeredSqliteDriver = driver;
}

/** Returns the registered native SQLite driver, or `null` when unavailable. */
export function resolveOfflineSqliteDriver(): OfflineSqliteDriver | null {
  return registeredSqliteDriver;
}
