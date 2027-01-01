import AsyncStorage from "@react-native-async-storage/async-storage";
import { nativeSha256 } from "./native-seal";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import type { AgentEvent } from "@terminalx/portable/events";
import {
  createSqliteOfflineCache,
  resolveOfflineSqliteDriver,
  type OfflineCacheBackend,
  type OfflineCacheKey,
  type OfflineCacheKind,
  type OfflineCacheRow,
  type OfflineCacheRowId,
  type OfflineCacheStore,
  type OfflineSqliteDriver,
} from "../storage/offlineCache";
import { getLocalStorageKey, isSealedLocalEnvelope, openLocalString, openLocalStringWithKey, openLongStringWithKey, sealLocalString, sealLocalStringWithKey, sealLongStringWithKey } from "./local-crypto";

export interface SyncCursor { offset: number; digest: string }
export interface TranscriptCache { events: AgentEvent[]; cursor?: SyncCursor; hasEarlier: boolean }
export const emptyTranscript = (): TranscriptCache => ({ events: [], hasEarlier: false });
const prefix = "terminalx:transcript:v2:";
const key = (host: string, session: string, tab: string) => prefix + JSON.stringify([host, session, tab]);
const checksum = (value: string) => bytesToHex(sha256(utf8ToBytes(value)));
/** The same, off the JavaScript thread: for a chunk, which is up to megabytes. */
const chunkChecksum = async (value: string) => (await nativeSha256(value)) ?? checksum(value);
let cleanupCounter = 0;
let allHostsEpoch = 0;
const hostEpochs = new Map<string, number>();
export const cacheEpoch = (host: string) => Math.max(allHostsEpoch, hostEpochs.get(host) ?? 0);

export function isAgentEvent(value: unknown): value is AgentEvent {
  if (!value || typeof value !== "object") return false;
  const e = value as AgentEvent;
  return typeof e.id === "string" && typeof e.sessionId === "string" && typeof e.tabId === "string" && typeof e.harness === "string" && Number.isSafeInteger(e.seq) && typeof e.ts === "string" && !!e.payload && typeof e.payload.type === "string";
}
export function isSyncCursor(value: unknown): value is SyncCursor {
  const c = value as SyncCursor | null;
  return !!c && Number.isSafeInteger(c.offset) && c.offset >= 0 && typeof c.digest === "string" && /^[a-f0-9]{64}$/.test(c.digest);
}
/**
 * A transcript is kept as an index and chunks of `CHUNK` events (#1283), so
 * a page that only adds events rewrites the last chunk and the small index,
 * not the whole conversation. Chunks are written under new keys before the
 * index that names them, and dropped after, so an index always names chunks
 * that are there, each checked against the checksum it records. A save cut
 * short between those writes leaves chunks no index names; a sweep on
 * connect removes them (#1340, `reclaimOrphanChunks`).
 *
 * When a SQLite `OfflineCacheStore` (via `offlineCache.ts`) is linked or
 * configured, indexes, chunks, and saved summaries are persisted in SQLite
 * sealed with device-only AES-256-GCM (`local-crypto.ts`), and legacy
 * `AsyncStorage` chunks are migrated once and removed so zero plaintext
 * remains on disk.
 */
const indexPrefix = "terminalx:transcript:v3:";
const chunkPrefix = "terminalx:transcript:v3c:";
const CHUNK = 50;
const LIMIT = 500;
const indexKey = (host: string, session: string, tab: string) => indexPrefix + JSON.stringify([host, session, tab]);
const chunkKey = (host: string, session: string, tab: string, id: string) => chunkPrefix + JSON.stringify([host, session, tab, id]);
interface ChunkRef { id: string; count: number; checksum: string }
interface TranscriptIndex { cursor?: SyncCursor; hasEarlier: boolean; chunks: ChunkRef[]; savedAt: number }
/** Maximum number of transcript layouts kept hot in memory for incremental appends. */
export const MAX_LAYOUT_CACHE_ENTRIES = 64;
/** What was last written or read of each transcript: an append starts from it. */
interface Layout { index: TranscriptIndex; last: AgentEvent[]; lastId: string | null }
const layouts = new Map<string, Layout>();
/** Bumped by each write, so a read that raced one does not leave its older layout behind. */
const generations = new Map<string, number>();

function getLayout(k: string): Layout | undefined {
  const layout = layouts.get(k);
  if (layout === undefined) return undefined;
  // Promote to most-recently-used so active transcripts stay warm.
  layouts.delete(k);
  layouts.set(k, layout);
  return layout;
}

function setLayout(k: string, layout: Layout): void {
  if (layouts.has(k)) layouts.delete(k);
  layouts.set(k, layout);
  while (layouts.size > MAX_LAYOUT_CACHE_ENTRIES) {
    const oldest = layouts.keys().next().value;
    if (oldest === undefined) break;
    layouts.delete(oldest);
  }
}

/** Exposes current in-memory layout cache size for unit tests verifying LRU bounds. */
export function getLayoutCacheSizeForTests(): number {
  return layouts.size;
}

/**
 * Lists row IDs for `host` and `kinds` without loading encrypted payloads.
 * Prefers `readIds` (covering-index scan on SQLite / metadata-only on AsyncStorage),
 * falling back to `readIndex` or `read` for minimal test mocks.
 */
async function readRowIds(
  store: OfflineCacheStore,
  host: string,
  kinds: readonly OfflineCacheKind[],
): Promise<OfflineCacheRowId[]> {
  if (typeof store.readIds === "function") {
    return store.readIds(host, kinds);
  }
  if (typeof store.readIndex === "function") {
    const kindSet = new Set(kinds);
    const hosts = await store.readIndex();
    const entry = hosts.find((item) => item.hostId === host);
    if (!entry) return [];
    return entry.rows
      .filter((row) => kindSet.has(row.kind))
      .map((row) => ({ kind: row.kind, id: row.id }));
  }
  const rows = await store.read(host, kinds);
  return rows.map((row) => ({ kind: row.kind, id: row.id }));
}
let chunkCounter = 0;
const newChunkId = () => `${Date.now().toString(36)}-${(chunkCounter++).toString(36)}`;

// Offline SQLite replica cache bridge (`mobile/src/storage/offlineCache.ts`).
const INDEX_ROW_PREFIX = "idx:";
const CHUNK_ROW_PREFIX = "chk:";
const SAVED_ROW_PREFIX = "saved:";
const MIGRATION_MARKER_ID = "__legacy_asyncstorage_migrated_v1";
const indexRowId = (session: string, tab: string) => INDEX_ROW_PREFIX + JSON.stringify([session, tab]);
const chunkRowId = (session: string, tab: string, id: string) => CHUNK_ROW_PREFIX + JSON.stringify([session, tab, id]);
const savedRowId = (name: string) => SAVED_ROW_PREFIX + name;
const migrationAad = (host: string) => `terminalx:offline-migration:v1:${JSON.stringify([host])}`;

let configuredStore: OfflineCacheStore | null | undefined;
let activeStore: OfflineCacheStore | null = null;
let activeStoreReady: Promise<OfflineCacheStore | null> | null = null;
const migratedHosts = new Set<string>();
const migratingHosts = new Map<string, Promise<void>>();

function isOfflineCacheStore(value: OfflineCacheStore | OfflineSqliteDriver): value is OfflineCacheStore {
  return "backend" in value && typeof value.apply === "function";
}

function resetOfflineRuntimeCaches(): void {
  activeStore = null;
  activeStoreReady = null;
  migratedHosts.clear();
  migratingHosts.clear();
  layouts.clear();
  generations.clear();
  savedSerialized.clear();
}

/**
 * Configures the `OfflineCacheStore` (or `OfflineSqliteDriver`) backing
 * `transcript-cache`. Pass `null` to force the legacy chunked `AsyncStorage`
 * backend.
 */
export function configureTranscriptOfflineCache(storeOrDriver: OfflineCacheStore | OfflineSqliteDriver | null): void {
  resetOfflineRuntimeCaches();
  if (storeOrDriver === null) {
    configuredStore = null;
    return;
  }
  configuredStore = isOfflineCacheStore(storeOrDriver)
    ? storeOrDriver
    : createSqliteOfflineCache(storeOrDriver);
}

/** Resets explicit offline cache configuration so runtime auto-detects via `resolveOfflineSqliteDriver()`. */
export function resetTranscriptOfflineCacheForAutoDetect(): void {
  resetOfflineRuntimeCaches();
  configuredStore = undefined;
}

/** Reports which persistence backend is currently selected for transcript caching. */
export function getActiveTranscriptCacheBackend(): OfflineCacheBackend | "chunked-async-storage" {
  if (activeStore) return activeStore.backend;
  if (configuredStore) return configuredStore.backend;
  if (configuredStore === undefined && resolveOfflineSqliteDriver()) return "sqlite";
  return "chunked-async-storage";
}

async function getOfflineStore(): Promise<OfflineCacheStore | null> {
  if (configuredStore === null) return null;
  if (activeStore) return activeStore;
  if (activeStoreReady) return activeStoreReady;
  const candidate = configuredStore !== undefined
    ? configuredStore
    : (() => {
        const driver = resolveOfflineSqliteDriver();
        return driver ? createSqliteOfflineCache(driver) : null;
      })();
  if (!candidate) return null;
  const opening = candidate.open()
    .then(() => {
      activeStore = candidate;
      return candidate;
    })
    .catch(() => {
      if (activeStoreReady === opening) activeStoreReady = null;
      return null;
    });
  activeStoreReady = opening;
  return opening;
}

function parseIndexRowId(rowId: string): { session: string; tab: string } | null {
  if (!rowId.startsWith(INDEX_ROW_PREFIX)) return null;
  try {
    const parts: unknown = JSON.parse(rowId.slice(INDEX_ROW_PREFIX.length));
    return Array.isArray(parts) && parts.length === 2 && typeof parts[0] === "string" && typeof parts[1] === "string"
      ? { session: parts[0], tab: parts[1] }
      : null;
  } catch { return null; }
}

function parseChunkRowId(rowId: string): { session: string; tab: string; id: string } | null {
  if (!rowId.startsWith(CHUNK_ROW_PREFIX)) return null;
  try {
    const parts: unknown = JSON.parse(rowId.slice(CHUNK_ROW_PREFIX.length));
    return Array.isArray(parts) && parts.length === 3 && typeof parts[0] === "string" && typeof parts[1] === "string" && typeof parts[2] === "string"
      ? { session: parts[0], tab: parts[1], id: parts[2] }
      : null;
  } catch { return null; }
}

function sealIndexEnvelope(localKey: Uint8Array, host: string, session: string, tab: string, index: TranscriptIndex): string {
  const data = JSON.stringify(index);
  const envelope = JSON.stringify({ schema: 3, data, checksum: checksum(data) });
  return sealLocalStringWithKey(localKey, envelope, indexKey(host, session, tab));
}

function openIndexEnvelope(localKey: Uint8Array, host: string, session: string, tab: string, payload: string): TranscriptIndex | null {
  if (!isSealedLocalEnvelope(payload)) return null;
  const opened = openLocalStringWithKey(localKey, payload, indexKey(host, session, tab));
  if (opened === null) return null;
  try { return readIndex(opened); } catch { return null; }
}

function isChunkRef(value: unknown): value is ChunkRef {
  const c = value as ChunkRef | null;
  return !!c && typeof c.id === "string" && /^[a-z0-9-]{1,40}$/.test(c.id) && Number.isSafeInteger(c.count) && c.count > 0 && c.count <= CHUNK && typeof c.checksum === "string";
}

function readIndex(raw: string | null): TranscriptIndex | null {
  if (!raw) return null;
  const envelope = JSON.parse(raw);
  if (envelope?.schema !== 3 || typeof envelope.data !== "string" || checksum(envelope.data) !== envelope.checksum) return null;
  const index = JSON.parse(envelope.data) as TranscriptIndex;
  if (!Array.isArray(index.chunks) || !index.chunks.every(isChunkRef) || index.chunks.reduce((sum, c) => sum + c.count, 0) > LIMIT + CHUNK
    || (index.cursor !== undefined && !isSyncCursor(index.cursor)) || typeof index.hasEarlier !== "boolean" || typeof index.savedAt !== "number") return null;
  return index;
}

/**
 * One-time per-host migration from legacy `AsyncStorage` transcript/saved keys
 * into the sealed `OfflineCacheStore`, followed by removal of migrated legacy
 * `AsyncStorage` keys so zero plaintext or duplicate chunks remain on disk.
 */
async function ensureHostMigrated(store: OfflineCacheStore, host: string, expectedEpoch?: number): Promise<void> {
  if (migratedHosts.has(host)) return;
  const existing = migratingHosts.get(host);
  if (existing) return existing;
  const epoch = expectedEpoch ?? cacheEpoch(host);
  const run = (async () => {
    try {
      const markerRows = await store.read(host, ["checkpoint"], [MIGRATION_MARKER_ID]);
      if (markerRows.length > 0) {
        migratedHosts.add(host);
        return;
      }
      if (typeof AsyncStorage.getAllKeys !== "function") {
        migratedHosts.add(host);
        return;
      }
      const allKeys = await AsyncStorage.getAllKeys();
      const v3IndexKeys: { k: string; session: string; tab: string }[] = [];
      const v2Keys: { k: string; session: string; tab: string }[] = [];
      const v1Keys: string[] = [];
      const legacySavedKeys: { k: string; name: string }[] = [];
      const allLegacyKeys: string[] = [];
      const v1Prefix = `terminalx:transcript:${host}:`;

      for (const stored of allKeys) {
        if (stored.startsWith(indexPrefix)) {
          try {
            const parts = JSON.parse(stored.slice(indexPrefix.length)) as unknown[];
            if (Array.isArray(parts) && parts.length === 3 && parts[0] === host && typeof parts[1] === "string" && typeof parts[2] === "string") {
              v3IndexKeys.push({ k: stored, session: parts[1], tab: parts[2] });
              allLegacyKeys.push(stored);
            }
          } catch { /* ignore malformed key */ }
        } else if (stored.startsWith(chunkPrefix)) {
          try {
            const parts = JSON.parse(stored.slice(chunkPrefix.length)) as unknown[];
            if (Array.isArray(parts) && parts.length === 4 && parts[0] === host) allLegacyKeys.push(stored);
          } catch { /* ignore malformed key */ }
        } else if (stored.startsWith(prefix)) {
          try {
            const parts = JSON.parse(stored.slice(prefix.length)) as unknown[];
            if (Array.isArray(parts) && parts.length === 3 && parts[0] === host && typeof parts[1] === "string" && typeof parts[2] === "string") {
              v2Keys.push({ k: stored, session: parts[1], tab: parts[2] });
              allLegacyKeys.push(stored);
            }
          } catch { /* ignore malformed key */ }
        } else if (stored.startsWith(savedPrefix)) {
          try {
            const parts = JSON.parse(stored.slice(savedPrefix.length)) as unknown[];
            if (Array.isArray(parts) && parts.length === 2 && parts[0] === host && typeof parts[1] === "string") {
              legacySavedKeys.push({ k: stored, name: parts[1] });
              allLegacyKeys.push(stored);
            }
          } catch { /* ignore malformed key */ }
        } else if (stored.startsWith(v1Prefix)) {
          v1Keys.push(stored);
          allLegacyKeys.push(stored);
        }
      }

      const localKey = await getLocalStorageKey();
      const upserts: OfflineCacheRow[] = [];

      if (allLegacyKeys.length > 0) {
        const legacyPairs = await AsyncStorage.multiGet(allLegacyKeys);
        const legacyMap = new Map<string, string | null>(legacyPairs);
        const existingCheckpoints = new Set((await readRowIds(store, host, ["checkpoint"])).map((r) => r.id));
        const existingSaved = new Set((await readRowIds(store, host, ["session"])).map((r) => r.id));
        const migratedTranscripts = new Set<string>();

        const pushTranscript = (session: string, tab: string, events: AgentEvent[], cursor: SyncCursor | undefined, hasEarlier: boolean, savedAt: number) => {
          const idxId = indexRowId(session, tab);
          if (existingCheckpoints.has(idxId) || migratedTranscripts.has(idxId)) return;
          const kept = events.slice(-LIMIT);
          const chunks: ChunkRef[] = [];
          for (let at = 0; at < kept.length; at += CHUNK) {
            const slice = kept.slice(at, at + CHUNK);
            const id = newChunkId();
            const sealed = sealLocalStringWithKey(localKey, JSON.stringify(slice), chunkKey(host, session, tab, id));
            upserts.push({ hostId: host, kind: "transcript", id: chunkRowId(session, tab, id), payload: sealed, updatedAtMs: savedAt });
            chunks.push({ id, count: slice.length, checksum: checksum(sealed) });
          }
          const idx: TranscriptIndex = {
            ...(cursor ? { cursor } : {}),
            hasEarlier: hasEarlier || events.length > LIMIT,
            chunks,
            savedAt,
          };
          upserts.push({
            hostId: host,
            kind: "checkpoint",
            id: idxId,
            payload: sealIndexEnvelope(localKey, host, session, tab, idx),
            updatedAtMs: savedAt,
          });
          migratedTranscripts.add(idxId);
        };

        // 1. Legacy v3 chunked transcripts.
        for (const { k, session, tab } of v3IndexKeys) {
          const idxId = indexRowId(session, tab);
          if (existingCheckpoints.has(idxId) || migratedTranscripts.has(idxId)) continue;
          try {
            const index = readIndex(legacyMap.get(k) ?? null);
            if (!index) continue;
            const rebuiltChunks: ChunkRef[] = [];
            const chunkUpserts: OfflineCacheRow[] = [];
            let valid = true;
            for (const ref of index.chunks) {
              const cKey = chunkKey(host, session, tab, ref.id);
              const rawChunk = legacyMap.get(cKey);
              if (typeof rawChunk !== "string" || checksum(rawChunk) !== ref.checksum) { valid = false; break; }
              const plaintext = isSealedLocalEnvelope(rawChunk) ? openLocalStringWithKey(localKey, rawChunk, cKey) : rawChunk;
              if (plaintext === null) { valid = false; break; }
              const events: unknown = JSON.parse(plaintext);
              if (!Array.isArray(events) || events.length !== ref.count || !events.every((e: unknown) => isAgentEvent(e) && e.sessionId === session && e.tabId === tab)) {
                valid = false;
                break;
              }
              // Always ensure migrated chunks are sealed under the device-only key.
              const sealed = isSealedLocalEnvelope(rawChunk) ? rawChunk : sealLocalStringWithKey(localKey, plaintext, cKey);
              chunkUpserts.push({
                hostId: host,
                kind: "transcript",
                id: chunkRowId(session, tab, ref.id),
                payload: sealed,
                updatedAtMs: index.savedAt,
              });
              rebuiltChunks.push({ id: ref.id, count: ref.count, checksum: checksum(sealed) });
            }
            if (!valid) continue;
            upserts.push(...chunkUpserts);
            upserts.push({
              hostId: host,
              kind: "checkpoint",
              id: idxId,
              payload: sealIndexEnvelope(localKey, host, session, tab, { ...index, chunks: rebuiltChunks }),
              updatedAtMs: index.savedAt,
            });
            migratedTranscripts.add(idxId);
          } catch { /* Drop corrupt legacy entry on cleanup below. */ }
        }

        // 2. Legacy v2 single-value transcripts.
        for (const { k, session, tab } of v2Keys) {
          const idxId = indexRowId(session, tab);
          if (existingCheckpoints.has(idxId) || migratedTranscripts.has(idxId)) continue;
          try {
            const raw = legacyMap.get(k);
            if (!raw) continue;
            const envelope = JSON.parse(raw);
            if (envelope?.schema !== 2 || typeof envelope.data !== "string" || checksum(envelope.data) !== envelope.checksum) continue;
            const data = JSON.parse(envelope.data);
            if (!Array.isArray(data.events) || data.events.length > LIMIT || !data.events.every((e: unknown) => isAgentEvent(e) && e.sessionId === session && e.tabId === tab) || (data.cursor !== undefined && !isSyncCursor(data.cursor)) || typeof data.hasEarlier !== "boolean") continue;
            pushTranscript(session, tab, data.events, data.cursor, data.hasEarlier, Date.now());
          } catch { /* ignore corrupt v2 entry */ }
        }

        // 3. Legacy v1 raw-array transcripts.
        for (const k of v1Keys) {
          try {
            const raw = legacyMap.get(k);
            if (!raw) continue;
            const legacy: unknown = JSON.parse(raw);
            if (!Array.isArray(legacy) || legacy.length === 0 || !legacy.every(isAgentEvent)) continue;
            const first = legacy[0]!;
            if (`terminalx:transcript:${host}:${first.sessionId}:${first.tabId}` !== k) continue;
            if (!legacy.every((e) => e.sessionId === first.sessionId && e.tabId === first.tabId)) continue;
            pushTranscript(first.sessionId, first.tabId, legacy, undefined, true, Date.now());
          } catch { /* ignore corrupt v1 entry */ }
        }

        // 4. Legacy saved values (`readSaved` / `writeSaved`).
        for (const { k, name } of legacySavedKeys) {
          if (name === sweptToName) continue;
          const rowId = savedRowId(name);
          if (existingSaved.has(rowId)) continue;
          try {
            const raw = legacyMap.get(k);
            if (!raw) continue;
            const plaintext = isSealedLocalEnvelope(raw) ? openLocalStringWithKey(localKey, raw, k) : raw;
            if (plaintext === null) continue;
            JSON.parse(plaintext); // validate JSON before migrating
            const sealed = isSealedLocalEnvelope(raw) ? raw : sealLocalStringWithKey(localKey, plaintext, k);
            upserts.push({ hostId: host, kind: "session", id: rowId, payload: sealed, updatedAtMs: Date.now() });
          } catch { /* ignore corrupt saved entry */ }
        }
      }

      if (epoch !== cacheEpoch(host)) return;

      upserts.push({
        hostId: host,
        kind: "checkpoint",
        id: MIGRATION_MARKER_ID,
        payload: sealLocalStringWithKey(localKey, JSON.stringify({ v: 1, migratedAt: Date.now() }), migrationAad(host)),
        updatedAtMs: Date.now(),
      });

      await store.apply({ upserts, deletes: [] });
      if (allLegacyKeys.length > 0 && epoch === cacheEpoch(host)) {
        await AsyncStorage.multiRemove(allLegacyKeys).catch(() => undefined);
      }
      if (epoch === cacheEpoch(host)) migratedHosts.add(host);
    } catch {
      // Migration is best-effort; reads/writes still proceed and can retry later.
    }
  })().finally(() => {
    if (migratingHosts.get(host) === run) migratingHosts.delete(host);
  });
  migratingHosts.set(host, run);
  return run;
}

const sameCursor = (left?: SyncCursor, right?: SyncCursor) => left?.offset === right?.offset && left?.digest === right?.digest;

/**
 * Reads only the cached transcript index's sync cursor without loading or
 * decrypting any transcript chunks. Used by background prefetch to decide
 * whether a reset or forward page applies before touching chunk storage.
 */
export async function readCacheCursor(host: string, session: string, tab: string): Promise<SyncCursor | undefined> {
  const k = indexKey(host, session, tab);
  try {
    const store = await getOfflineStore();
    if (store) {
      await ensureHostMigrated(store, host);
      const idxRows = await store.read(host, ["checkpoint"], [indexRowId(session, tab)]);
      if (idxRows.length === 0) return undefined;
      const localKey = await getLocalStorageKey();
      return openIndexEnvelope(localKey, host, session, tab, idxRows[0].payload)?.cursor;
    }

    const index = readIndex(await AsyncStorage.getItem(k));
    if (index) return index.cursor;
    return (await readCacheV2(host, session, tab)).cursor;
  } catch { return undefined; }
}

async function decodeChunk(
  raw: string,
  ref: ChunkRef,
  cKey: string,
  localKey: Uint8Array | null,
  session: string,
  tab: string,
  requireSealed: boolean,
): Promise<AgentEvent[] | null> {
  // SQLite chunk rows must fail closed if downgraded to unencrypted plaintext;
  // only the legacy AsyncStorage path permits pre-encryption plaintext chunks.
  const plaintextPromise = requireSealed
    ? (localKey ? openLongStringWithKey(localKey, raw, cKey) : Promise.resolve(null))
    : (localKey && isSealedLocalEnvelope(raw) ? openLongStringWithKey(localKey, raw, cKey) : Promise.resolve(raw));
  const [digest, plaintext] = await Promise.all([
    chunkChecksum(raw),
    plaintextPromise,
  ]);
  if (digest !== ref.checksum || plaintext === null) return null;
  let events: unknown;
  try {
    events = JSON.parse(plaintext);
  } catch {
    return null;
  }
  if (!Array.isArray(events) || events.length !== ref.count || !events.every((e: unknown) => isAgentEvent(e) && e.sessionId === session && e.tabId === tab)) {
    return null;
  }
  return events;
}

async function readCacheInternal(host: string, session: string, tab: string, expectedCursor?: SyncCursor): Promise<TranscriptCache | null> {
  const k = indexKey(host, session, tab);
  const generation = generations.get(k) ?? 0;
  try {
    const store = await getOfflineStore();
    if (store) {
      await ensureHostMigrated(store, host);
      const idxRows = await store.read(host, ["checkpoint"], [indexRowId(session, tab)]);
      if (idxRows.length === 0) return expectedCursor ? null : emptyTranscript();
      const localKey = await getLocalStorageKey();
      const index = openIndexEnvelope(localKey, host, session, tab, idxRows[0].payload);
      if (!index) return expectedCursor ? null : emptyTranscript();
      if (expectedCursor && !sameCursor(index.cursor, expectedCursor)) return null;
      const storedRows = index.chunks.length
        ? await store.read(host, ["transcript"], index.chunks.map((c) => chunkRowId(session, tab, c.id)))
        : [];
      const byRowId = new Map(storedRows.map((row) => [row.id, row.payload]));
      const rawChunks: string[] = [];
      for (const ref of index.chunks) {
        const raw = byRowId.get(chunkRowId(session, tab, ref.id));
        if (typeof raw !== "string") return emptyTranscript();
        rawChunks.push(raw);
      }
      // Verify checksums and decrypt all chunks concurrently so native bridge calls overlap.
      const decoded = await Promise.all(
        index.chunks.map((ref, i) => decodeChunk(rawChunks[i], ref, chunkKey(host, session, tab, ref.id), localKey, session, tab, true)),
      );
      if (decoded.some((chunk) => chunk === null)) return emptyTranscript();
      const chunks = decoded as AgentEvent[][];
      const events = chunks.flat();
      if ((generations.get(k) ?? 0) === generation) setLayout(k, { index, last: chunks.at(-1) ?? [], lastId: events.at(-1)?.id ?? null });
      return { events: events.slice(-LIMIT), ...(index.cursor ? { cursor: index.cursor } : {}), hasEarlier: index.hasEarlier || events.length > LIMIT };
    }

    const index = readIndex(await AsyncStorage.getItem(k));
    if (!index) {
      const legacy = await readCacheV2(host, session, tab);
      if (expectedCursor && !sameCursor(legacy.cursor, expectedCursor)) return null;
      return legacy;
    }
    if (expectedCursor && !sameCursor(index.cursor, expectedCursor)) return null;
    const stored = index.chunks.length ? await AsyncStorage.multiGet(index.chunks.map((c) => chunkKey(host, session, tab, c.id))) : [];
    const rawChunks: string[] = [];
    let needsKey = false;
    for (let i = 0; i < index.chunks.length; i++) {
      const raw = stored[i]?.[1];
      if (typeof raw !== "string") return emptyTranscript();
      if (!needsKey && isSealedLocalEnvelope(raw)) needsKey = true;
      rawChunks.push(raw);
    }
    const localKey = needsKey ? await getLocalStorageKey() : null;
    const decoded = await Promise.all(
      index.chunks.map((ref, i) => decodeChunk(rawChunks[i], ref, chunkKey(host, session, tab, ref.id), localKey, session, tab, false)),
    );
    if (decoded.some((chunk) => chunk === null)) return emptyTranscript();
    const chunks = decoded as AgentEvent[][];
    const events = chunks.flat();
    if ((generations.get(k) ?? 0) === generation) setLayout(k, { index, last: chunks.at(-1) ?? [], lastId: events.at(-1)?.id ?? null });
    return { events: events.slice(-LIMIT), ...(index.cursor ? { cursor: index.cursor } : {}), hasEarlier: index.hasEarlier || events.length > LIMIT };
  } catch { return expectedCursor ? null : emptyTranscript(); }
}

export async function readCache(host: string, session: string, tab: string): Promise<TranscriptCache> {
  return (await readCacheInternal(host, session, tab)) ?? emptyTranscript();
}

/**
 * Reads the cached transcript only if its stored index cursor matches `expected`.
 * Returns `null` without fetching or decrypting chunks when the cursor differs.
 */
export async function readCacheIfCursor(host: string, session: string, tab: string, expected: SyncCursor): Promise<TranscriptCache | null> {
  return readCacheInternal(host, session, tab, expected);
}

/** A transcript saved before #1283, as one value; and before that, without a cursor. */
async function readCacheV2(host: string, session: string, tab: string): Promise<TranscriptCache> {
  const raw = await AsyncStorage.getItem(key(host, session, tab));
  if (!raw) {
    // Display the existing v1 cache immediately, but establish a fresh cursor.
    const legacy = JSON.parse(await AsyncStorage.getItem(`terminalx:transcript:${host}:${session}:${tab}`) ?? "null");
    return Array.isArray(legacy) && legacy.every((e) => isAgentEvent(e) && e.sessionId === session && e.tabId === tab)
      ? { events: legacy.slice(-LIMIT), hasEarlier: true } : emptyTranscript();
  }
  const envelope = JSON.parse(raw);
  if (envelope.schema !== 2 || typeof envelope.data !== "string" || checksum(envelope.data) !== envelope.checksum) return emptyTranscript();
  const data = JSON.parse(envelope.data);
  if (!Array.isArray(data.events) || data.events.length > LIMIT || !data.events.every((e: unknown) => isAgentEvent(e) && e.sessionId === session && e.tabId === tab) || (data.cursor !== undefined && !isSyncCursor(data.cursor)) || typeof data.hasEarlier !== "boolean") return emptyTranscript();
  return data;
}

/**
 * The checkpoints of the transcripts kept for a Mac, newest saved first
 * (#1283): a prefetch continues from them. Those of `first`, the
 * conversations the Mac said it would send, come before the rest (#1339), so
 * a kept one is named however long ago it was saved.
 */
export async function savedCursors(host: string, limit: number, first: { sessionId: string; tabId: string }[] = []): Promise<{ sessionId: string; tabId: string; cursor: SyncCursor }[]> {
  const wanted = new Set(first.map(({ sessionId, tabId }) => JSON.stringify([sessionId, tabId])));
  try {
    const store = await getOfflineStore();
    if (store) {
      await ensureHostMigrated(store, host);
      const checkpointRows = await store.read(host, ["checkpoint"]);
      const localKey = checkpointRows.length ? await getLocalStorageKey() : null;
      const found: { sessionId: string; tabId: string; cursor: SyncCursor; savedAt: number }[] = [];
      for (const row of checkpointRows) {
        const parsedId = parseIndexRowId(row.id);
        if (!parsedId || !localKey) continue;
        const index = openIndexEnvelope(localKey, host, parsedId.session, parsedId.tab, row.payload);
        if (index?.cursor) found.push({ sessionId: parsedId.session, tabId: parsedId.tab, cursor: index.cursor, savedAt: index.savedAt });
      }
      const rank = ({ sessionId, tabId }: { sessionId: string; tabId: string }) => wanted.has(JSON.stringify([sessionId, tabId])) ? 0 : 1;
      return found.sort((left, right) => rank(left) - rank(right) || right.savedAt - left.savedAt).slice(0, limit).map(({ sessionId, tabId, cursor }) => ({ sessionId, tabId, cursor }));
    }

    const keys = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith(indexPrefix));
    const found: { sessionId: string; tabId: string; cursor: SyncCursor; savedAt: number }[] = [];
    for (const [k, raw] of await AsyncStorage.multiGet(keys)) {
      try {
        const [owner, sessionId, tabId] = JSON.parse(k.slice(indexPrefix.length)) as unknown[];
        const index = readIndex(raw);
        if (owner === host && typeof sessionId === "string" && typeof tabId === "string" && index?.cursor) found.push({ sessionId, tabId, cursor: index.cursor, savedAt: index.savedAt });
      } catch { /* A broken entry is read again, and replaced, when its conversation opens. */ }
    }
    const rank = ({ sessionId, tabId }: { sessionId: string; tabId: string }) => wanted.has(JSON.stringify([sessionId, tabId])) ? 0 : 1;
    return found.sort((left, right) => rank(left) - rank(right) || right.savedAt - left.savedAt).slice(0, limit).map(({ sessionId, tabId, cursor }) => ({ sessionId, tabId, cursor }));
  } catch { return []; }
}

/**
 * Re-hydrates a transcript's `Layout` after LRU eviction by reading only its
 * index and its last chunk (never the full chunk list), so incremental appends
 * still avoid rewriting untouched chunks.
 */
async function rehydrateLayout(
  store: OfflineCacheStore | null,
  host: string,
  session: string,
  tab: string,
): Promise<Layout | undefined> {
  const k = indexKey(host, session, tab);
  try {
    if (store) {
      const idxRows = await store.read(host, ["checkpoint"], [indexRowId(session, tab)]);
      if (idxRows.length === 0) return undefined;
      const localKey = await getLocalStorageKey();
      const index = openIndexEnvelope(localKey, host, session, tab, idxRows[0].payload);
      if (!index) return undefined;
      const lastRef = index.chunks.at(-1);
      if (!lastRef) {
        return { index, last: [], lastId: null };
      }
      const chunkRows = await store.read(host, ["transcript"], [chunkRowId(session, tab, lastRef.id)]);
      const raw = chunkRows[0]?.payload;
      if (typeof raw !== "string") return undefined;
      const decoded = await decodeChunk(raw, lastRef, chunkKey(host, session, tab, lastRef.id), localKey, session, tab, true);
      if (!decoded) return undefined;
      return { index, last: decoded, lastId: decoded.at(-1)?.id ?? null };
    }

    const index = readIndex(await AsyncStorage.getItem(k));
    if (!index) return undefined;
    const lastRef = index.chunks.at(-1);
    if (!lastRef) {
      return { index, last: [], lastId: null };
    }
    const cKey = chunkKey(host, session, tab, lastRef.id);
    const raw = await AsyncStorage.getItem(cKey);
    if (typeof raw !== "string") return undefined;
    const localKey = isSealedLocalEnvelope(raw) ? await getLocalStorageKey() : null;
    const decoded = await decodeChunk(raw, lastRef, cKey, localKey, session, tab, false);
    if (!decoded) return undefined;
    return { index, last: decoded, lastId: decoded.at(-1)?.id ?? null };
  } catch {
    return undefined;
  }
}

// Serialize writes and deletion, so an in-flight save cannot resurrect an
// unpaired host. An index names its chunks and checkpoint together.
let writes: Promise<unknown> = Promise.resolve();
/**
 * Saves a transcript. `appended`: the last that many of `value.events` are
 * new, and the rest are what was last saved or read here (#1283). Then only
 * the last chunk and the index are written; otherwise, or when that does not
 * hold after all, the whole transcript is.
 */
export function writeCache(host: string, session: string, tab: string, value: TranscriptCache, epoch = cacheEpoch(host), appended?: number): Promise<void> {
  const k = indexKey(host, session, tab);
  const operation = writes.catch(() => undefined).then(async () => {
    if (epoch !== cacheEpoch(host)) return;
    generations.set(k, (generations.get(k) ?? 0) + 1);
    const hasEarlier = value.hasEarlier || value.events.length > LIMIT;
    const store = await getOfflineStore();
    if (store) {
      await ensureHostMigrated(store, host, epoch);
      if (epoch !== cacheEpoch(host)) return;
    }
    const before = appended === undefined ? -1 : value.events.length - appended;
    let layout = getLayout(k);
    let rehydrated = false;
    if (!layout && appended !== undefined && appended < LIMIT && before >= 0) {
      layout = await rehydrateLayout(store, host, session, tab);
      if (epoch !== cacheEpoch(host)) return;
      rehydrated = layout !== undefined;
    }
    if (layout && appended !== undefined && appended < LIMIT && before >= 0 && (value.events[before - 1]?.id ?? null) === layout.lastId
      && (before > 0 || layout.index.chunks.length === 0)) {
      if (appended === 0 && sameCursor(layout.index.cursor, value.cursor) && layout.index.hasEarlier === hasEarlier) {
        if (rehydrated) setLayout(k, layout);
        return;
      }
      if (store) await appendChunksOffline(store, host, session, tab, layout, value.events.slice(before), value.cursor, hasEarlier);
      else await appendChunks(host, session, tab, layout, value.events.slice(before), value.cursor, hasEarlier);
      return;
    }
    if (store) await replaceChunksOffline(store, host, session, tab, value.events.slice(-LIMIT), value.cursor, hasEarlier);
    else await replaceChunks(host, session, tab, value.events.slice(-LIMIT), value.cursor, hasEarlier);
  });
  writes = operation;
  return operation;
}

async function saveIndex(host: string, session: string, tab: string, index: TranscriptIndex, written: [string, string][], dropped: string[], last: AgentEvent[], lastId: string | null): Promise<void> {
  const k = indexKey(host, session, tab);
  if (written.length) await AsyncStorage.multiSet(written);
  const data = JSON.stringify(index);
  await AsyncStorage.setItem(k, JSON.stringify({ schema: 3, data, checksum: checksum(data) }));
  setLayout(k, { index, last, lastId });
  if (dropped.length) await AsyncStorage.multiRemove(dropped.map((id) => chunkKey(host, session, tab, id)));
}

async function saveIndexOffline(
  store: OfflineCacheStore,
  localKey: Uint8Array,
  host: string,
  session: string,
  tab: string,
  index: TranscriptIndex,
  written: OfflineCacheRow[],
  dropped: string[],
  last: AgentEvent[],
  lastId: string | null,
): Promise<void> {
  const k = indexKey(host, session, tab);
  const indexRow: OfflineCacheRow = {
    hostId: host,
    kind: "checkpoint",
    id: indexRowId(session, tab),
    payload: sealIndexEnvelope(localKey, host, session, tab, index),
    updatedAtMs: index.savedAt,
  };
  const deletes: OfflineCacheKey[] = dropped.map((id) => ({
    hostId: host,
    kind: "transcript",
    id: chunkRowId(session, tab, id),
  }));
  await store.apply({
    upserts: [...written, indexRow],
    deletes,
  });
  setLayout(k, { index, last, lastId });
}

async function buildChunk(localKey: Uint8Array, events: AgentEvent[], host: string, session: string, tab: string): Promise<{ ref: ChunkRef; pair: [string, string] }> {
  const id = newChunkId();
  const cKey = chunkKey(host, session, tab, id);
  const sealed = await sealLongStringWithKey(localKey, JSON.stringify(events), cKey);
  return { ref: { id, count: events.length, checksum: await chunkChecksum(sealed) }, pair: [cKey, sealed] };
}

async function buildOfflineChunk(localKey: Uint8Array, events: AgentEvent[], host: string, session: string, tab: string, savedAt: number): Promise<{ ref: ChunkRef; row: OfflineCacheRow }> {
  const id = newChunkId();
  const cKey = chunkKey(host, session, tab, id);
  const sealed = await sealLongStringWithKey(localKey, JSON.stringify(events), cKey);
  return {
    ref: { id, count: events.length, checksum: await chunkChecksum(sealed) },
    row: {
      hostId: host,
      kind: "transcript",
      id: chunkRowId(session, tab, id),
      payload: sealed,
      updatedAtMs: savedAt,
    },
  };
}

async function appendChunks(host: string, session: string, tab: string, layout: Layout, added: AgentEvent[], cursor: SyncCursor | undefined, hasEarlier: boolean): Promise<void> {
  const localKey = await getLocalStorageKey();
  const chunks = [...layout.index.chunks];
  const written: [string, string][] = [];
  const dropped: string[] = [];
  let last = layout.last;
  let rest = added;
  const open = chunks.at(-1);
  const pending: { replaceLast: boolean; events: AgentEvent[] }[] = [];
  if (open && last.length < CHUNK && rest.length) {
    last = [...last, ...rest.slice(0, CHUNK - last.length)];
    rest = rest.slice(CHUNK - layout.last.length);
    dropped.push(open.id);
    pending.push({ replaceLast: true, events: last });
  }
  for (let at = 0; at < rest.length; at += CHUNK) {
    last = rest.slice(at, at + CHUNK);
    pending.push({ replaceLast: false, events: last });
  }
  const built = await Promise.all(pending.map((item) => buildChunk(localKey, item.events, host, session, tab)));
  for (let i = 0; i < pending.length; i++) {
    written.push(built[i].pair);
    if (pending[i].replaceLast) chunks[chunks.length - 1] = built[i].ref;
    else chunks.push(built[i].ref);
  }
  let total = chunks.reduce((sum, c) => sum + c.count, 0);
  while (chunks.length > 1 && total - chunks[0].count >= LIMIT) {
    const first = chunks.shift()!;
    total -= first.count;
    dropped.push(first.id);
  }
  await saveIndex(host, session, tab, { ...(cursor ? { cursor } : {}), hasEarlier: hasEarlier || total > LIMIT, chunks, savedAt: Date.now() }, written, dropped, last, added.at(-1)?.id ?? layout.lastId);
}

async function appendChunksOffline(store: OfflineCacheStore, host: string, session: string, tab: string, layout: Layout, added: AgentEvent[], cursor: SyncCursor | undefined, hasEarlier: boolean): Promise<void> {
  const localKey = await getLocalStorageKey();
  const savedAt = Date.now();
  const chunks = [...layout.index.chunks];
  const written: OfflineCacheRow[] = [];
  const dropped: string[] = [];
  let last = layout.last;
  let rest = added;
  const open = chunks.at(-1);
  const pending: { replaceLast: boolean; events: AgentEvent[] }[] = [];
  if (open && last.length < CHUNK && rest.length) {
    last = [...last, ...rest.slice(0, CHUNK - last.length)];
    rest = rest.slice(CHUNK - layout.last.length);
    dropped.push(open.id);
    pending.push({ replaceLast: true, events: last });
  }
  for (let at = 0; at < rest.length; at += CHUNK) {
    last = rest.slice(at, at + CHUNK);
    pending.push({ replaceLast: false, events: last });
  }
  const built = await Promise.all(pending.map((item) => buildOfflineChunk(localKey, item.events, host, session, tab, savedAt)));
  for (let i = 0; i < pending.length; i++) {
    written.push(built[i].row);
    if (pending[i].replaceLast) chunks[chunks.length - 1] = built[i].ref;
    else chunks.push(built[i].ref);
  }
  let total = chunks.reduce((sum, c) => sum + c.count, 0);
  while (chunks.length > 1 && total - chunks[0].count >= LIMIT) {
    const first = chunks.shift()!;
    total -= first.count;
    dropped.push(first.id);
  }
  await saveIndexOffline(store, localKey, host, session, tab, { ...(cursor ? { cursor } : {}), hasEarlier: hasEarlier || total > LIMIT, chunks, savedAt }, written, dropped, last, added.at(-1)?.id ?? layout.lastId);
}

async function replaceChunks(host: string, session: string, tab: string, events: AgentEvent[], cursor: SyncCursor | undefined, hasEarlier: boolean): Promise<void> {
  const k = indexKey(host, session, tab);
  let previous = layouts.get(k)?.index.chunks.map((c) => c.id);
  // An index that is there but cannot be read no longer names its chunks
  // (#1340): every chunk kept for this transcript is found by its key instead.
  let unreadable = false;
  if (!previous) {
    try {
      const raw = await AsyncStorage.getItem(k);
      try { previous = readIndex(raw)?.chunks.map((c) => c.id); unreadable = raw !== null && !previous; } catch { unreadable = true; }
    } catch { /* Storage failed: nothing known to drop; a sweep reclaims it later. */ }
  }
  const localKey = events.length ? await getLocalStorageKey() : null;
  const written: [string, string][] = [];
  const chunks: ChunkRef[] = [];
  if (localKey) {
    const slices: AgentEvent[][] = [];
    for (let at = 0; at < events.length; at += CHUNK) slices.push(events.slice(at, at + CHUNK));
    const built = await Promise.all(slices.map((slice) => buildChunk(localKey, slice, host, session, tab)));
    for (const entry of built) {
      written.push(entry.pair);
      chunks.push(entry.ref);
    }
  }
  const last = events.length ? events.slice(Math.floor((events.length - 1) / CHUNK) * CHUNK) : [];
  if (unreadable) {
    const kept = new Set(chunks.map((c) => c.id));
    previous = (await AsyncStorage.getAllKeys()).flatMap((stored) => {
      const id = chunkIdOf(stored, host, session, tab);
      return id !== null && !kept.has(id) ? [id] : [];
    });
  }
  await saveIndex(host, session, tab, { ...(cursor ? { cursor } : {}), hasEarlier, chunks, savedAt: Date.now() }, written, previous ?? [], last, events.at(-1)?.id ?? null);
  await AsyncStorage.multiRemove([key(host, session, tab), `terminalx:transcript:${host}:${session}:${tab}`]);
}

async function replaceChunksOffline(store: OfflineCacheStore, host: string, session: string, tab: string, events: AgentEvent[], cursor: SyncCursor | undefined, hasEarlier: boolean): Promise<void> {
  const k = indexKey(host, session, tab);
  const localKey = await getLocalStorageKey();
  const savedAt = Date.now();
  let previous = layouts.get(k)?.index.chunks.map((c) => c.id);
  let unreadable = false;
  if (!previous) {
    try {
      const rows = await store.read(host, ["checkpoint"], [indexRowId(session, tab)]);
      const raw = rows[0]?.payload ?? null;
      if (raw !== null) {
        previous = openIndexEnvelope(localKey, host, session, tab, raw)?.chunks.map((c) => c.id);
        unreadable = !previous;
      }
    } catch { /* Storage failed: nothing known to drop; a sweep reclaims it later. */ }
  }
  const written: OfflineCacheRow[] = [];
  const chunks: ChunkRef[] = [];
  const slices: AgentEvent[][] = [];
  for (let at = 0; at < events.length; at += CHUNK) slices.push(events.slice(at, at + CHUNK));
  const built = await Promise.all(slices.map((slice) => buildOfflineChunk(localKey, slice, host, session, tab, savedAt)));
  for (const entry of built) {
    written.push(entry.row);
    chunks.push(entry.ref);
  }
  const last = events.length ? events.slice(Math.floor((events.length - 1) / CHUNK) * CHUNK) : [];
  if (unreadable) {
    const kept = new Set(chunks.map((c) => c.id));
    const allChunks = await readRowIds(store, host, ["transcript"]);
    previous = allChunks.flatMap((row) => {
      const parsed = parseChunkRowId(row.id);
      return parsed && parsed.session === session && parsed.tab === tab && !kept.has(parsed.id) ? [parsed.id] : [];
    });
  }
  await saveIndexOffline(store, localKey, host, session, tab, { ...(cursor ? { cursor } : {}), hasEarlier, chunks, savedAt }, written, previous ?? [], last, events.at(-1)?.id ?? null);
}

/** The chunk id a stored key names for this transcript, or null when it is another key. */
function chunkIdOf(stored: string, host: string, session: string, tab: string): string | null {
  if (!stored.startsWith(chunkPrefix)) return null;
  try {
    const parts: unknown = JSON.parse(stored.slice(chunkPrefix.length));
    return Array.isArray(parts) && parts.length === 4 && parts[0] === host && parts[1] === session && parts[2] === tab && typeof parts[3] === "string" ? parts[3] : null;
  } catch { return null; }
}

/** Transcripts whose chunks one sweep checks, so a phone holding many does each pass in bounded work. */
export const SWEEP_TRANSCRIPTS = 64;
/**
 * Where the last sweep of each Mac stopped, kept with the Mac's saved values
 * so the next continues after it in a later process too, and is cleared with them.
 */
const sweptToName = "chunk-sweep";

/**
 * Removes a Mac's chunks that no index names (#1340). A save writes its
 * chunks before the index that names them and drops replaced ones after, so
 * a save cut short between those writes leaves chunks nothing reads again.
 * A chunk named by a readable index, or by the last index this process
 * committed, is kept; one under an index that cannot be read is never read
 * either (the transcript reads empty), so it goes. Runs in the same queue as
 * saves and host removal: a save's chunks are never seen before their index,
 * and a forgotten Mac's are already gone. Checks at most `budget`
 * transcripts, continuing where the last pass stopped. Returns how many
 * chunks it removed.
 */
export function reclaimOrphanChunks(host: string, epoch = cacheEpoch(host), budget = SWEEP_TRANSCRIPTS): Promise<number> {
  const operation = writes.catch(() => undefined).then(async () => {
    if (epoch !== cacheEpoch(host)) return 0;
    const store = await getOfflineStore();
    if (store) {
      await ensureHostMigrated(store, host, epoch);
      if (epoch !== cacheEpoch(host)) return 0;
      const chunkRows = await readRowIds(store, host, ["transcript"]);
      const byTranscript = new Map<string, { session: string; tab: string; rowId: string; chunks: { id: string; rowId: string }[] }>();
      for (const row of chunkRows) {
        const parsed = parseChunkRowId(row.id);
        if (!parsed) continue;
        const idxRowId = indexRowId(parsed.session, parsed.tab);
        const entry = byTranscript.get(idxRowId) ?? { session: parsed.session, tab: parsed.tab, rowId: idxRowId, chunks: [] };
        entry.chunks.push({ id: parsed.id, rowId: row.id });
        byTranscript.set(idxRowId, entry);
      }
      const all = [...byTranscript.keys()].sort();
      if (!all.length) return 0;
      const localKey = await getLocalStorageKey();
      let after: string | undefined;
      try {
        const sweepRows = await store.read(host, ["session"], [savedRowId(sweptToName)]);
        const rawSweep = sweepRows[0]?.payload;
        if (rawSweep) {
          const opened = openLocalStringWithKey(localKey, rawSweep, savedKey(host, sweptToName));
          const parsed: unknown = opened ? JSON.parse(opened) : null;
          if (typeof parsed === "string") after = parsed;
        }
      } catch { /* Start from the first. */ }
      const start = after === undefined ? 0 : all.findIndex((id) => id > after);
      const order = start <= 0 ? all : [...all.slice(start), ...all.slice(0, start)];
      const picked = order.slice(0, Math.max(0, budget));
      if (!picked.length) return 0;
      const checkpointRows = await store.read(host, ["checkpoint"], picked);
      const checkpointById = new Map(checkpointRows.map((row) => [row.id, row.payload]));
      const orphaned: OfflineCacheKey[] = [];
      for (const idxRowId of picked) {
        const entry = byTranscript.get(idxRowId)!;
        const raw = checkpointById.get(idxRowId) ?? null;
        const live = new Set<string>();
        if (raw !== null) {
          const index = openIndexEnvelope(localKey, host, entry.session, entry.tab, raw);
          for (const c of index?.chunks ?? []) live.add(c.id);
        }
        for (const c of layouts.get(indexKey(host, entry.session, entry.tab))?.index.chunks ?? []) live.add(c.id);
        for (const chunk of entry.chunks) {
          if (!live.has(chunk.id)) orphaned.push({ hostId: host, kind: "transcript", id: chunk.rowId });
        }
      }
      const sweepPayload = sealLocalStringWithKey(localKey, JSON.stringify(picked.at(-1)!), savedKey(host, sweptToName));
      await store.apply({
        upserts: [{ hostId: host, kind: "session", id: savedRowId(sweptToName), payload: sweepPayload, updatedAtMs: Date.now() }],
        deletes: orphaned,
      });
      return orphaned.length;
    }

    const byTranscript = new Map<string, { session: string; tab: string; chunks: [string, string][] }>();
    for (const stored of await AsyncStorage.getAllKeys()) {
      if (!stored.startsWith(chunkPrefix)) continue;
      let parts: unknown;
      try { parts = JSON.parse(stored.slice(chunkPrefix.length)); } catch { continue; }
      if (!Array.isArray(parts) || parts.length !== 4 || parts[0] !== host || typeof parts[1] !== "string" || typeof parts[2] !== "string" || typeof parts[3] !== "string") continue;
      const k = indexKey(host, parts[1], parts[2]);
      const entry = byTranscript.get(k) ?? { session: parts[1], tab: parts[2], chunks: [] };
      entry.chunks.push([parts[3], stored]);
      byTranscript.set(k, entry);
    }
    const all = [...byTranscript.keys()].sort();
    let after: string | undefined;
    try {
      const stored: unknown = JSON.parse(await AsyncStorage.getItem(savedKey(host, sweptToName)) ?? "null");
      if (typeof stored === "string") after = stored;
    } catch { /* Start from the first. */ }
    const start = after === undefined ? 0 : all.findIndex((k) => k > after);
    const order = start <= 0 ? all : [...all.slice(start), ...all.slice(0, start)];
    const picked = order.slice(0, Math.max(0, budget));
    if (!picked.length) return 0;
    // A read that fails leaves everything: only a missing or unreadable index lets chunks go.
    const indexes = await AsyncStorage.multiGet(picked);
    const orphaned: string[] = [];
    for (const [i, k] of picked.entries()) {
      const raw = indexes[i]?.[1] ?? null;
      let live: Set<string>;
      try { live = new Set(readIndex(raw)?.chunks.map((c) => c.id) ?? []); } catch { live = new Set(); }
      for (const c of layouts.get(k)?.index.chunks ?? []) live.add(c.id);
      for (const [id, stored] of byTranscript.get(k)!.chunks) if (!live.has(id)) orphaned.push(stored);
    }
    if (orphaned.length) await AsyncStorage.multiRemove(orphaned);
    await AsyncStorage.setItem(savedKey(host, sweptToName), JSON.stringify(picked.at(-1)!));
    return orphaned.length;
  });
  writes = operation;
  return operation;
}

/**
 * Enforces a byte budget on the active `OfflineCacheStore` (evicting oldest
 * non-checkpoint rows first). Returns 0 when using the fallback backend.
 */
export function pruneOfflineTranscriptCache(maxBytes: number): Promise<number> {
  const operation = writes.catch(() => undefined).then(async () => {
    const store = await getOfflineStore();
    if (!store) return 0;
    return store.pruneToMaxBytes(maxBytes);
  });
  writes = operation;
  return operation;
}

export function clearTranscriptCaches(host?: string): Promise<void> {
  if (host) {
    hostEpochs.set(host, ++cleanupCounter);
    migratedHosts.delete(host);
  } else {
    allHostsEpoch = ++cleanupCounter;
    hostEpochs.clear();
    migratedHosts.clear();
  }
  for (const k of [...layouts.keys()]) {
    try { if (!host || JSON.parse(k.slice(indexPrefix.length))[0] === host) layouts.delete(k); } catch { layouts.delete(k); }
  }
  for (const k of [...generations.keys()]) {
    try { if (!host || JSON.parse(k.slice(indexPrefix.length))[0] === host) generations.delete(k); } catch { generations.delete(k); }
  }
  for (const k of [...savedSerialized.keys()]) {
    try { if (!host || JSON.parse(k.slice(savedPrefix.length))[0] === host) savedSerialized.delete(k); } catch { savedSerialized.delete(k); }
  }
  const operation = writes.catch(() => undefined).then(async () => {
    const store = await getOfflineStore();
    if (store) {
      if (host) await store.deleteHost(host);
      else await store.clear();
    }
    if (typeof AsyncStorage.getAllKeys !== "function") return;
    const keys = await AsyncStorage.getAllKeys();
    await AsyncStorage.multiRemove(keys.filter((k) => {
      for (const scoped of [indexPrefix, chunkPrefix, prefix, savedPrefix]) if (k.startsWith(scoped)) {
        try { return !host || JSON.parse(k.slice(scoped.length))[0] === host; } catch { return true; }
      }
      return k.startsWith(host ? `terminalx:transcript:${host}:` : "terminalx:transcript:")
        || k.startsWith(host ? `terminalx:draft:${host}:` : "terminalx:draft:")
        || k.startsWith(host ? `terminalx:draft-id:${host}:` : "terminalx:draft-id:");
    }));
  });
  writes = operation;
  return operation;
}

/**
 * What a screen showed last time, kept per Mac so it shows again at once on
 * the next open, before the phone has connected (#983): the session list,
 * what the Mac offers, a tab's model and mode. Cleared with the transcripts,
 * and written in the same order with them, so a forgotten Mac's are not
 * written back by a save still on its way.
 */
const savedPrefix = "terminalx:saved:v1:";
const savedKey = (host: string, name: string) => savedPrefix + JSON.stringify([host, name]);
/** Last serialized value known on disk per saved key, to skip redundant AsyncStorage writes. */
const savedSerialized = new Map<string, string>();

export async function readSaved<T>(host: string, name: string, valid: (value: unknown) => value is T): Promise<T | null> {
  const k = savedKey(host, name);
  const epoch = cacheEpoch(host);
  try {
    const store = await getOfflineStore();
    if (store) {
      await ensureHostMigrated(store, host);
      const rows = await store.read(host, ["session"], [savedRowId(name)]);
      const raw = rows[0]?.payload ?? null;
      if (!raw || !isSealedLocalEnvelope(raw)) {
        if (epoch === cacheEpoch(host)) savedSerialized.delete(k);
        return null;
      }
      const plaintext = await openLocalString(raw, k);
      if (plaintext === null) {
        if (epoch === cacheEpoch(host)) savedSerialized.delete(k);
        return null;
      }
      const value: unknown = JSON.parse(plaintext);
      if (!valid(value)) {
        if (epoch === cacheEpoch(host)) savedSerialized.delete(k);
        return null;
      }
      if (epoch === cacheEpoch(host)) savedSerialized.set(k, plaintext);
      return value;
    }

    const raw = await AsyncStorage.getItem(k);
    if (!raw) {
      if (epoch === cacheEpoch(host)) savedSerialized.delete(k);
      return null;
    }
    const plaintext = isSealedLocalEnvelope(raw) ? await openLocalString(raw, k) : raw;
    if (plaintext === null) {
      if (epoch === cacheEpoch(host)) savedSerialized.delete(k);
      return null;
    }
    const value: unknown = JSON.parse(plaintext);
    if (!valid(value)) {
      if (epoch === cacheEpoch(host)) savedSerialized.delete(k);
      return null;
    }
    if (epoch === cacheEpoch(host)) savedSerialized.set(k, plaintext);
    return value;
  } catch { return null; }
}

/**
 * Saves a value for a Mac. `epoch` is `cacheEpoch(host)` taken before the request that read the value,
 * so a Mac forgotten (or a sign-out) while that request was under way is not written back (#983).
 */
export function writeSaved(host: string, name: string, value: unknown, epoch: number): Promise<void> {
  const k = savedKey(host, name);
  const data = JSON.stringify(value);
  if (epoch !== cacheEpoch(host)) return Promise.resolve();
  if (savedSerialized.get(k) === data) return Promise.resolve();
  const operation = writes.catch(() => undefined).then(async () => {
    if (epoch !== cacheEpoch(host)) return;
    if (savedSerialized.get(k) === data) return;
    const store = await getOfflineStore();
    if (store) {
      await ensureHostMigrated(store, host, epoch);
      if (epoch !== cacheEpoch(host)) return;
      const sealed = await sealLocalString(data, k);
      if (epoch !== cacheEpoch(host)) return;
      await store.apply({
        deletes: [],
        upserts: [{ hostId: host, kind: "session", id: savedRowId(name), payload: sealed, updatedAtMs: Date.now() }],
      });
      if (epoch === cacheEpoch(host)) savedSerialized.set(k, data);
      return;
    }
    const sealed = await sealLocalString(data, k);
    if (epoch !== cacheEpoch(host)) return;
    await AsyncStorage.setItem(k, sealed);
    if (epoch === cacheEpoch(host)) savedSerialized.set(k, data);
  });
  writes = operation;
  return operation.catch(() => undefined);
}
