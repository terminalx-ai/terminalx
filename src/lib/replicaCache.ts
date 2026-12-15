/**
 * Client-side per-workspace local replica cache (`ReplicaCache`).
 *
 * Stores workspace snapshots (sessions, transcripts, diff summaries, and
 * `lastSeq` watermark) in IndexedDB when available in browser/WebView
 * environments, automatically falling back to an in-memory store in Node,
 * Vitest, or restricted WebViews where IndexedDB is unavailable.
 *
 * Supports LRU + byte-budget eviction and instant stale-while-revalidate
 * hydration prior to `afterSequence` catch-up completion.
 */

export const REPLICA_CACHE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_REPLICA_DB_NAME = "terminalx-workspace-replica-cache";
export const DEFAULT_REPLICA_MAX_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_REPLICA_MAX_ENTRIES = 64;

const STORE_NAME = "workspace_snapshots";
const NON_ASCII_RUNS = /[\u0080-\uffff]+/g;

export interface ReplicaSessionRecord {
  id: string;
  title: string;
  status: string;
  branch?: string;
  cwd?: string;
  updatedAt?: number;
  unreadCount?: number;
}

export interface ReplicaTranscriptMessage {
  id: string;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  seq: number;
  timestampMs?: number;
  toolName?: string;
  status?: string;
}

export interface ReplicaTranscriptRecord {
  sessionId: string;
  tabId?: string;
  items: ReplicaTranscriptMessage[];
  lastSeq: number;
  updatedAt?: number;
}

export interface ReplicaDiffSummary {
  sessionId?: string;
  branch?: string;
  filesChanged: number;
  additions: number;
  deletions: number;
  files?: { path: string; status: string; additions?: number; deletions?: number }[];
  updatedAt?: number;
}

export interface WorkspaceReplicaSnapshot {
  workspaceKey: string;
  sessions: ReplicaSessionRecord[];
  transcripts: Record<string, ReplicaTranscriptRecord>;
  diffSummaries: Record<string, ReplicaDiffSummary>;
  lastSeq: number;
  generation?: number;
  updatedAt: number;
  lastAccessedAt: number;
  byteSize: number;
  schemaVersion: number;
}

export interface WorkspaceReplicaInput {
  workspaceKey: string;
  sessions: ReplicaSessionRecord[];
  transcripts?: Record<string, ReplicaTranscriptRecord>;
  diffSummaries?: Record<string, ReplicaDiffSummary>;
  lastSeq: number;
  generation?: number;
  updatedAt?: number;
}

export interface WorkspaceReplicaPatch {
  sessions?: ReplicaSessionRecord[];
  transcripts?: Record<string, ReplicaTranscriptRecord>;
  diffSummaries?: Record<string, ReplicaDiffSummary>;
  lastSeq?: number;
  generation?: number;
  updatedAt?: number;
}

export interface ReplicaCacheStats {
  backend: "indexeddb" | "memory";
  entryCount: number;
  totalBytes: number;
  maxBytes: number;
  maxEntries: number;
  evictions: number;
  hits: number;
  misses: number;
}

export interface ReplicaCacheOptions {
  databaseName?: string;
  maxBytes?: number;
  maxEntries?: number;
  backend?: "auto" | "indexeddb" | "memory";
  /** Optional custom IndexedDB factory (primarily for deterministic testing). */
  indexedDbFactory?: IDBFactory | null;
  now?: () => number;
}

export type CatchUpResult =
  | {
      kind: "delta";
      patch: WorkspaceReplicaPatch;
      lastSeq: number;
    }
  | {
      kind: "snapshot";
      snapshot: WorkspaceReplicaInput;
    }
  | {
      kind: "unchanged";
      lastSeq?: number;
    };

export interface HydrateCallbackMeta {
  stale: boolean;
  fromCache: boolean;
  resynced: boolean;
}

export interface StaleWhileRevalidateOptions {
  onHydrate?: (snapshot: WorkspaceReplicaSnapshot, meta: HydrateCallbackMeta) => void;
  catchUp: (
    afterSequence: number,
    cached: WorkspaceReplicaSnapshot | null,
  ) => Promise<CatchUpResult>;
}

export interface StaleWhileRevalidateResult {
  cached: WorkspaceReplicaSnapshot | null;
  fresh: WorkspaceReplicaSnapshot | null;
  fromCache: boolean;
  resynced: boolean;
}

/**
 * Exact UTF-8 byte length of a JS string without allocating a Uint8Array/Buffer.
 */
export function utf8ByteLength(value: string): number {
  let bytes = value.length;
  const runs = value.match(NON_ASCII_RUNS);
  if (!runs) return bytes;
  for (const run of runs) {
    for (let i = 0; i < run.length; i += 1) {
      const code = run.charCodeAt(i);
      if (code < 0x800) {
        bytes += 1;
      } else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        i + 1 < run.length &&
        run.charCodeAt(i + 1) >= 0xdc00 &&
        run.charCodeAt(i + 1) <= 0xdfff
      ) {
        bytes += 2;
        i += 1;
      } else {
        bytes += 2;
      }
    }
  }
  return bytes;
}

export function estimateSnapshotBytes(snapshot: Omit<WorkspaceReplicaSnapshot, "byteSize">): number {
  return utf8ByteLength(JSON.stringify(snapshot));
}

function cloneSnapshot(snapshot: WorkspaceReplicaSnapshot): WorkspaceReplicaSnapshot {
  if (typeof structuredClone === "function") {
    return structuredClone(snapshot);
  }
  return JSON.parse(JSON.stringify(snapshot)) as WorkspaceReplicaSnapshot;
}

// ---------------------------------------------------------------------------
// Storage backends (IndexedDB + in-memory fallback)
// ---------------------------------------------------------------------------

interface ReplicaBackingStore {
  readonly kind: "indexeddb" | "memory";
  get(key: string): Promise<WorkspaceReplicaSnapshot | null>;
  put(snapshot: WorkspaceReplicaSnapshot): Promise<void>;
  delete(key: string): Promise<boolean>;
  getAll(): Promise<WorkspaceReplicaSnapshot[]>;
  clear(): Promise<void>;
  close(): Promise<void>;
}

class MemoryReplicaStore implements ReplicaBackingStore {
  readonly kind = "memory" as const;
  private readonly rows = new Map<string, WorkspaceReplicaSnapshot>();

  async get(key: string): Promise<WorkspaceReplicaSnapshot | null> {
    const row = this.rows.get(key);
    return row ? cloneSnapshot(row) : null;
  }

  async put(snapshot: WorkspaceReplicaSnapshot): Promise<void> {
    this.rows.set(snapshot.workspaceKey, cloneSnapshot(snapshot));
  }

  async delete(key: string): Promise<boolean> {
    return this.rows.delete(key);
  }

  async getAll(): Promise<WorkspaceReplicaSnapshot[]> {
    return Array.from(this.rows.values(), (row) => cloneSnapshot(row));
  }

  async clear(): Promise<void> {
    this.rows.clear();
  }

  async close(): Promise<void> {
    // Keep memory store clean on close.
  }
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
  });
}

class IndexedDbReplicaStore implements ReplicaBackingStore {
  readonly kind = "indexeddb" as const;

  constructor(private readonly db: IDBDatabase) {}

  static open(factory: IDBFactory, dbName: string): Promise<IndexedDbReplicaStore> {
    return new Promise((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = factory.open(dbName, REPLICA_CACHE_SCHEMA_VERSION);
      } catch (error) {
        reject(error);
        return;
      }

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "workspaceKey" });
        }
      };
      request.onsuccess = () => {
        resolve(new IndexedDbReplicaStore(request.result));
      };
      request.onerror = () => {
        reject(request.error ?? new Error("Failed to open replica cache IndexedDB"));
      };
      request.onblocked = () => {
        reject(new Error("Replica cache IndexedDB open blocked"));
      };
    });
  }

  async get(key: string): Promise<WorkspaceReplicaSnapshot | null> {
    const tx = this.db.transaction(STORE_NAME, "readonly");
    const done = idbTransactionDone(tx);
    const store = tx.objectStore(STORE_NAME);
    const result = await idbRequest<WorkspaceReplicaSnapshot | undefined>(store.get(key));
    await done;
    return result ? cloneSnapshot(result) : null;
  }

  async put(snapshot: WorkspaceReplicaSnapshot): Promise<void> {
    const tx = this.db.transaction(STORE_NAME, "readwrite");
    const done = idbTransactionDone(tx);
    const store = tx.objectStore(STORE_NAME);
    store.put(snapshot);
    await done;
  }

  async delete(key: string): Promise<boolean> {
    const existing = await this.get(key);
    if (!existing) return false;
    const tx = this.db.transaction(STORE_NAME, "readwrite");
    const done = idbTransactionDone(tx);
    const store = tx.objectStore(STORE_NAME);
    store.delete(key);
    await done;
    return true;
  }

  async getAll(): Promise<WorkspaceReplicaSnapshot[]> {
    const tx = this.db.transaction(STORE_NAME, "readonly");
    const done = idbTransactionDone(tx);
    const store = tx.objectStore(STORE_NAME);
    const results = await idbRequest<WorkspaceReplicaSnapshot[]>(store.getAll());
    await done;
    return (results ?? []).map((row) => cloneSnapshot(row));
  }

  async clear(): Promise<void> {
    const tx = this.db.transaction(STORE_NAME, "readwrite");
    const done = idbTransactionDone(tx);
    tx.objectStore(STORE_NAME).clear();
    await done;
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

function detectIndexedDb(custom?: IDBFactory | null): IDBFactory | null {
  if (custom !== undefined) return custom;
  try {
    if (typeof globalThis !== "undefined" && "indexedDB" in globalThis && globalThis.indexedDB) {
      return globalThis.indexedDB;
    }
  } catch {
    // Accessing indexedDB in restricted sandboxes can throw SecurityError.
  }
  return null;
}

// ---------------------------------------------------------------------------
// ReplicaCache
// ---------------------------------------------------------------------------

export class ReplicaCache {
  private readonly databaseName: string;
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly backendPreference: "auto" | "indexeddb" | "memory";
  private readonly indexedDbFactory: IDBFactory | null | undefined;
  private readonly now: () => number;

  private storePromise: Promise<ReplicaBackingStore> | null = null;
  private resolvedBackend: "indexeddb" | "memory" = "memory";
  private evictions = 0;
  private hits = 0;
  private misses = 0;
  private accessTick = 0;

  constructor(options: ReplicaCacheOptions = {}) {
    this.databaseName = options.databaseName ?? DEFAULT_REPLICA_DB_NAME;
    this.maxBytes = Math.max(256, options.maxBytes ?? DEFAULT_REPLICA_MAX_BYTES);
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_REPLICA_MAX_ENTRIES);
    this.backendPreference = options.backend ?? "auto";
    this.indexedDbFactory = options.indexedDbFactory;
    this.now = options.now ?? (() => Date.now());
  }

  private nextTimestamp(): number {
    const wall = this.now();
    // Ensure strictly increasing timestamps for deterministic LRU ordering even
    // when multiple operations occur inside the same millisecond.
    this.accessTick = Math.max(this.accessTick + 1, wall);
    return this.accessTick;
  }

  private async getStore(): Promise<ReplicaBackingStore> {
    if (this.storePromise) return this.storePromise;

    this.storePromise = (async () => {
      if (this.backendPreference === "memory") {
        this.resolvedBackend = "memory";
        return new MemoryReplicaStore();
      }

      const factory = detectIndexedDb(this.indexedDbFactory);
      if (factory) {
        try {
          const idbStore = await IndexedDbReplicaStore.open(factory, this.databaseName);
          this.resolvedBackend = "indexeddb";
          return idbStore;
        } catch {
          // Automatic graceful fallback to in-memory store.
        }
      }

      this.resolvedBackend = "memory";
      return new MemoryReplicaStore();
    })();

    return this.storePromise;
  }

  async get(workspaceKey: string): Promise<WorkspaceReplicaSnapshot | null> {
    const store = await this.getStore();
    const record = await store.get(workspaceKey);
    if (!record || record.schemaVersion !== REPLICA_CACHE_SCHEMA_VERSION) {
      if (record) {
        await store.delete(workspaceKey);
      }
      this.misses += 1;
      return null;
    }

    this.hits += 1;
    // Update LRU access timestamp.
    const touched: WorkspaceReplicaSnapshot = {
      ...record,
      lastAccessedAt: this.nextTimestamp(),
    };
    await store.put(touched);
    return touched;
  }

  async put(input: WorkspaceReplicaInput): Promise<WorkspaceReplicaSnapshot | null> {
    const store = await this.getStore();
    const timestamp = this.nextTimestamp();
    const base: Omit<WorkspaceReplicaSnapshot, "byteSize"> = {
      workspaceKey: input.workspaceKey,
      sessions: input.sessions,
      transcripts: input.transcripts ?? {},
      diffSummaries: input.diffSummaries ?? {},
      lastSeq: Math.max(0, Math.floor(input.lastSeq)),
      ...(input.generation !== undefined ? { generation: input.generation } : {}),
      updatedAt: input.updatedAt ?? timestamp,
      lastAccessedAt: timestamp,
      schemaVersion: REPLICA_CACHE_SCHEMA_VERSION,
    };

    const byteSize = estimateSnapshotBytes(base);
    const snapshot: WorkspaceReplicaSnapshot = { ...base, byteSize };

    // If a single snapshot alone exceeds maxBytes, evict existing copy and skip caching
    // so the global byte budget invariant is strictly maintained.
    if (snapshot.byteSize > this.maxBytes) {
      const removed = await store.delete(snapshot.workspaceKey);
      if (removed) this.evictions += 1;
      return null;
    }

    await store.put(snapshot);
    await this.enforceBudgets(store, snapshot.workspaceKey);
    return snapshot;
  }

  /**
   * Keep only the cached diff summaries of `repositories` (what the workspace
   * has now): a removed repository's counts never stand in later. `null` when
   * nothing is cached for the workspace.
   */
  async pruneDiffSummaries(
    workspaceKey: string,
    repositories: Iterable<string>,
  ): Promise<WorkspaceReplicaSnapshot | null> {
    const existing = await this.get(workspaceKey);
    if (!existing) return null;
    const keep = new Set(repositories);
    const kept = Object.fromEntries(Object.entries(existing.diffSummaries ?? {}).filter(([repo]) => keep.has(repo)));
    if (Object.keys(kept).length === Object.keys(existing.diffSummaries ?? {}).length) return existing;
    return this.put({ ...existing, diffSummaries: kept });
  }

  async patch(
    workspaceKey: string,
    patch: WorkspaceReplicaPatch,
  ): Promise<WorkspaceReplicaSnapshot | null> {
    const existing = await this.get(workspaceKey);
    const mergedTranscripts: Record<string, ReplicaTranscriptRecord> = {
      ...(existing?.transcripts ?? {}),
    };
    if (patch.transcripts) {
      for (const [key, nextTranscript] of Object.entries(patch.transcripts)) {
        const prev = mergedTranscripts[key];
        if (prev && nextTranscript.items.length > 0 && prev.items.length > 0) {
          const byId = new Map<string, ReplicaTranscriptMessage>();
          for (const item of prev.items) byId.set(item.id, item);
          for (const item of nextTranscript.items) byId.set(item.id, item);
          const mergedItems = Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
          mergedTranscripts[key] = {
            ...prev,
            ...nextTranscript,
            items: mergedItems,
            lastSeq: Math.max(prev.lastSeq, nextTranscript.lastSeq),
          };
        } else {
          mergedTranscripts[key] = nextTranscript;
        }
      }
    }

    const mergedDiffs: Record<string, ReplicaDiffSummary> = {
      ...(existing?.diffSummaries ?? {}),
      ...(patch.diffSummaries ?? {}),
    };

    const nextSeq =
      patch.lastSeq !== undefined
        ? Math.max(existing?.lastSeq ?? 0, patch.lastSeq)
        : (existing?.lastSeq ?? 0);

    return this.put({
      workspaceKey,
      sessions: patch.sessions ?? existing?.sessions ?? [],
      transcripts: mergedTranscripts,
      diffSummaries: mergedDiffs,
      lastSeq: nextSeq,
      generation: patch.generation ?? existing?.generation,
      updatedAt: patch.updatedAt,
    });
  }

  /**
   * Instant stale-while-revalidate hydration:
   * 1. Immediately reads any cached snapshot and invokes `onHydrate(cached, { stale: true, fromCache: true })`.
   * 2. Runs `catchUp(cached?.lastSeq ?? 0, cached)` to fetch incremental deltas or a full snapshot resync.
   * 3. Persists the updated snapshot + `lastSeq` watermark and invokes `onHydrate(fresh, { stale: false, fromCache: false })`.
   */
  async staleWhileRevalidate(
    workspaceKey: string,
    options: StaleWhileRevalidateOptions,
  ): Promise<StaleWhileRevalidateResult> {
    const cached = await this.get(workspaceKey);
    if (cached) {
      options.onHydrate?.(cached, {
        stale: true,
        fromCache: true,
        resynced: false,
      });
    }

    const afterSequence = cached?.lastSeq ?? 0;
    const outcome = await options.catchUp(afterSequence, cached);

    if (outcome.kind === "unchanged") {
      const updated =
        cached && outcome.lastSeq !== undefined && outcome.lastSeq > cached.lastSeq
          ? await this.patch(workspaceKey, { lastSeq: outcome.lastSeq })
          : cached;
      if (updated) {
        options.onHydrate?.(updated, {
          stale: false,
          fromCache: cached !== null,
          resynced: false,
        });
      }
      return {
        cached,
        fresh: updated,
        fromCache: cached !== null,
        resynced: false,
      };
    }

    if (outcome.kind === "snapshot") {
      const fresh = await this.put({
        ...outcome.snapshot,
        workspaceKey,
      });
      if (fresh) {
        options.onHydrate?.(fresh, {
          stale: false,
          fromCache: false,
          resynced: true,
        });
      }
      return {
        cached,
        fresh,
        fromCache: cached !== null,
        resynced: true,
      };
    }

    const fresh = await this.patch(workspaceKey, {
      ...outcome.patch,
      lastSeq: outcome.lastSeq,
    });
    if (fresh) {
      options.onHydrate?.(fresh, {
        stale: false,
        fromCache: false,
        resynced: false,
      });
    }
    return {
      cached,
      fresh,
      fromCache: cached !== null,
      resynced: false,
    };
  }

  async delete(workspaceKey: string): Promise<boolean> {
    const store = await this.getStore();
    return store.delete(workspaceKey);
  }

  async list(): Promise<WorkspaceReplicaSnapshot[]> {
    const store = await this.getStore();
    const rows = await store.getAll();
    return rows.sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
  }

  async clear(): Promise<void> {
    const store = await this.getStore();
    await store.clear();
  }

  async stats(): Promise<ReplicaCacheStats> {
    const store = await this.getStore();
    const rows = await store.getAll();
    let totalBytes = 0;
    for (const row of rows) {
      totalBytes += row.byteSize;
    }
    return {
      backend: this.resolvedBackend,
      entryCount: rows.length,
      totalBytes,
      maxBytes: this.maxBytes,
      maxEntries: this.maxEntries,
      evictions: this.evictions,
      hits: this.hits,
      misses: this.misses,
    };
  }

  async close(): Promise<void> {
    if (!this.storePromise) return;
    const store = await this.storePromise;
    await store.close();
    this.storePromise = null;
  }

  private async enforceBudgets(store: ReplicaBackingStore, protectedKey: string): Promise<void> {
    const all = await store.getAll();
    let totalBytes = 0;
    for (const row of all) totalBytes += row.byteSize;

    if (all.length <= this.maxEntries && totalBytes <= this.maxBytes) {
      return;
    }

    // Oldest accessed first; never evict the key just written unless no other choice.
    const candidates = all
      .filter((row) => row.workspaceKey !== protectedKey)
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt || a.workspaceKey.localeCompare(b.workspaceKey));

    let remainingCount = all.length;
    for (const victim of candidates) {
      if (remainingCount <= this.maxEntries && totalBytes <= this.maxBytes) {
        break;
      }
      const deleted = await store.delete(victim.workspaceKey);
      if (deleted) {
        this.evictions += 1;
        remainingCount -= 1;
        totalBytes -= victim.byteSize;
      }
    }
  }
}

export function createReplicaCache(options: ReplicaCacheOptions = {}): ReplicaCache {
  return new ReplicaCache(options);
}
