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

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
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

/**
 * In-memory or AsyncStorage-backed offline cache implementing the exact same
 * `OfflineCacheStore` contract as SQLite.
 */
function createMapOfflineCache(options: {
  backend: "async-storage" | "memory";
  storage?: KeyValueStorageAdapter;
  storageKey?: string;
  schemaVersion?: number;
  now?: () => number;
}): OfflineCacheStore {
  const schemaVersion = options.schemaVersion ?? OFFLINE_CACHE_SCHEMA_VERSION;
  const storageKey = options.storageKey ?? DEFAULT_STORAGE_PREFIX;
  const now = options.now ?? (() => Date.now());
  const rows = new Map<string, OfflineCacheRow & { updatedAtMs: number }>();
  let opened = false;

  async function persist(): Promise<void> {
    if (!options.storage) return;
    const serialized: SerializedFallbackStore = {
      schemaVersion,
      rows: Array.from(rows.values()),
    };
    await options.storage.setItem(storageKey, JSON.stringify(serialized));
  }

  async function open(): Promise<void> {
    if (opened) return;
    if (options.storage) {
      try {
        const raw = await options.storage.getItem(storageKey);
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<SerializedFallbackStore>;
          if (parsed.schemaVersion === schemaVersion && Array.isArray(parsed.rows)) {
            rows.clear();
            for (const row of parsed.rows) {
              if (row && typeof row.hostId === "string" && typeof row.kind === "string" && typeof row.id === "string" && typeof row.payload === "string") {
                rows.set(rowCompositeKey(row), {
                  hostId: row.hostId,
                  kind: row.kind,
                  id: row.id,
                  payload: row.payload,
                  updatedAtMs: typeof row.updatedAtMs === "number" ? row.updatedAtMs : now(),
                });
              }
            }
          } else {
            rows.clear();
            await persist();
          }
        }
      } catch {
        rows.clear();
      }
    }
    opened = true;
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
    for (const row of rows.values()) {
      if (row.hostId !== hostId) continue;
      if (!kindSet.has(row.kind)) continue;
      if (idSet && !idSet.has(row.id)) continue;
      matched.push({ ...row });
    }
    return matched.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  }

  async function readIndex(): Promise<OfflineCacheHostIndex[]> {
    ensureOpen();
    const byHost = new Map<string, OfflineCacheRowSize[]>();
    for (const row of rows.values()) {
      const list = byHost.get(row.hostId) ?? [];
      list.push({
        hostId: row.hostId,
        kind: row.kind,
        id: row.id,
        bytes: utf8ByteLength(row.payload),
        updatedAtMs: row.updatedAtMs,
      });
      byHost.set(row.hostId, list);
    }
    return Array.from(byHost.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([hostId, list]) => ({ hostId, rows: sortRowsForIndex(list) }));
  }

  async function apply(changes: OfflineCacheChanges): Promise<void> {
    ensureOpen();
    if (changes.deletes.length === 0 && changes.upserts.length === 0) return;
    for (const key of changes.deletes) {
      rows.delete(rowCompositeKey(key));
    }
    for (const row of changes.upserts) {
      rows.set(rowCompositeKey(row), {
        hostId: row.hostId,
        kind: row.kind,
        id: row.id,
        payload: row.payload,
        updatedAtMs: row.updatedAtMs ?? now(),
      });
    }
    await persist();
  }

  async function deleteHost(hostId: string): Promise<void> {
    ensureOpen();
    let changed = false;
    for (const [key, row] of rows.entries()) {
      if (row.hostId === hostId) {
        rows.delete(key);
        changed = true;
      }
    }
    if (changed) await persist();
  }

  async function renameHost(oldHostId: string, newHostId: string): Promise<void> {
    ensureOpen();
    if (oldHostId === newHostId) return;
    const moved: (OfflineCacheRow & { updatedAtMs: number })[] = [];
    for (const [key, row] of rows.entries()) {
      if (row.hostId === oldHostId) {
        moved.push({ ...row, hostId: newHostId });
        rows.delete(key);
      }
    }
    for (const row of moved) {
      rows.set(rowCompositeKey(row), row);
    }
    if (moved.length > 0) await persist();
  }

  async function pruneToMaxBytes(maxBytes: number): Promise<number> {
    ensureOpen();
    const index = await readIndex();
    const all = index.flatMap((host) => host.rows);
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
    rows.clear();
    if (options.storage) {
      await options.storage.removeItem(storageKey);
    }
  }

  return {
    backend: options.backend,
    open,
    read,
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
  options: { storageKey?: string; schemaVersion?: number; now?: () => number } = {},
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
