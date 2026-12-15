import { describe, expect, it } from "vitest";
import {
  createReplicaCache,
  utf8ByteLength,
  type HydrateCallbackMeta,
  type WorkspaceReplicaSnapshot,
} from "./replicaCache";

/** Minimal synchronous-microtask fake IDBFactory to verify the IndexedDB driver deterministically. */
function createFakeIdbFactory(): IDBFactory {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();

  function makeRequest<T>(executor: () => T): IDBRequest<T> {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = executor();
        if (typeof req.onsuccess === "function") {
          (req.onsuccess as () => void)();
        }
      } catch (error) {
        req.error = error;
        if (typeof req.onerror === "function") {
          (req.onerror as () => void)();
        }
      }
    });
    return req as unknown as IDBRequest<T>;
  }

  return {
    open(name: string) {
      const openReq: Record<string, unknown> = {
        result: undefined,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };

      queueMicrotask(() => {
        let dbStores = databases.get(name);
        const needsUpgrade = !dbStores;
        if (!dbStores) {
          dbStores = new Map();
          databases.set(name, dbStores);
        }

        const db = {
          objectStoreNames: {
            contains: (storeName: string) => dbStores!.has(storeName),
          },
          createObjectStore(storeName: string) {
            const storeMap = new Map<string, unknown>();
            dbStores!.set(storeName, storeMap);
            return {};
          },
          close() {},
          transaction(_storeName: string) {
            const tx: Record<string, unknown> = {
              oncomplete: null,
              onabort: null,
              onerror: null,
              error: null,
              objectStore(targetName: string) {
                const table = dbStores!.get(targetName)!;
                return {
                  get(key: string) {
                    return makeRequest(() => table.get(key));
                  },
                  put(value: { workspaceKey: string }) {
                    return makeRequest(() => {
                      table.set(value.workspaceKey, value);
                      return value.workspaceKey;
                    });
                  },
                  delete(key: string) {
                    return makeRequest(() => {
                      table.delete(key);
                    });
                  },
                  getAll() {
                    return makeRequest(() => Array.from(table.values()));
                  },
                  clear() {
                    return makeRequest(() => {
                      table.clear();
                    });
                  },
                };
              },
            };
            queueMicrotask(() => {
              queueMicrotask(() => {
                if (typeof tx.oncomplete === "function") {
                  (tx.oncomplete as () => void)();
                }
              });
            });
            return tx;
          },
        };

        openReq.result = db;
        if (needsUpgrade && typeof openReq.onupgradeneeded === "function") {
          (openReq.onupgradeneeded as () => void)();
        }
        if (typeof openReq.onsuccess === "function") {
          (openReq.onsuccess as () => void)();
        }
      });

      return openReq as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

describe("ReplicaCache", () => {
  it("computes accurate UTF-8 byte lengths for ASCII and multibyte payloads", () => {
    expect(utf8ByteLength("hello")).toBe(5);
    expect(utf8ByteLength("café")).toBe(5);
    expect(utf8ByteLength("🚀")).toBe(4);
  });

  it("falls back automatically to in-memory storage when IndexedDB is absent or fails", async () => {
    const cacheNoIdb = createReplicaCache({ indexedDbFactory: null });
    await cacheNoIdb.put({
      workspaceKey: "local:ws-1",
      sessions: [{ id: "s1", title: "Session 1", status: "idle" }],
      lastSeq: 12,
    });
    const stats = await cacheNoIdb.stats();
    expect(stats.backend).toBe("memory");
    expect(stats.entryCount).toBe(1);

    const failingFactory = {
      open() {
        throw new Error("SecurityError: indexedDB disabled");
      },
    } as unknown as IDBFactory;

    const cacheFallback = createReplicaCache({ indexedDbFactory: failingFactory });
    await cacheFallback.put({
      workspaceKey: "cloud:org:ws-2",
      sessions: [],
      lastSeq: 3,
    });
    expect((await cacheFallback.stats()).backend).toBe("memory");
    expect((await cacheFallback.get("cloud:org:ws-2"))?.lastSeq).toBe(3);
  });

  it("persists snapshots through the IndexedDB backend when available", async () => {
    const fakeIdb = createFakeIdbFactory();
    const cache = createReplicaCache({
      databaseName: "test-replica-db",
      indexedDbFactory: fakeIdb,
    });

    await cache.put({
      workspaceKey: "cloud:org-1:ws-a",
      sessions: [{ id: "s-1", title: "Fix auth", status: "running", branch: "fix/auth" }],
      transcripts: {
        "s-1": {
          sessionId: "s-1",
          lastSeq: 41,
          items: [{ id: "m-1", role: "user", content: "Check login flow", seq: 40 }],
        },
      },
      diffSummaries: {
        "s-1": { sessionId: "s-1", filesChanged: 2, additions: 34, deletions: 8 },
      },
      lastSeq: 41,
      generation: 3,
    });

    const stats = await cache.stats();
    expect(stats.backend).toBe("indexeddb");
    expect(stats.entryCount).toBe(1);
    expect(stats.totalBytes).toBeGreaterThan(0);

    const loaded = await cache.get("cloud:org-1:ws-a");
    expect(loaded?.lastSeq).toBe(41);
    expect(loaded?.generation).toBe(3);
    expect(loaded?.diffSummaries["s-1"]?.additions).toBe(34);
    expect(loaded?.transcripts["s-1"]?.items[0]?.content).toBe("Check login flow");

    await cache.close();
  });

  it("enforces LRU maxEntries and maxBytes eviction while preserving recently accessed workspaces", async () => {
    const cache = createReplicaCache({
      backend: "memory",
      maxEntries: 2,
      maxBytes: 1024 * 1024,
    });

    await cache.put({ workspaceKey: "ws-1", sessions: [], lastSeq: 1 });
    await cache.put({ workspaceKey: "ws-2", sessions: [], lastSeq: 2 });

    // Touch ws-1 so ws-2 becomes the least-recently-used entry
    expect((await cache.get("ws-1"))?.lastSeq).toBe(1);

    await cache.put({ workspaceKey: "ws-3", sessions: [], lastSeq: 3 });

    expect(await cache.get("ws-2")).toBeNull();
    expect((await cache.get("ws-1"))?.lastSeq).toBe(1);
    expect((await cache.get("ws-3"))?.lastSeq).toBe(3);
    expect((await cache.stats()).evictions).toBe(1);

    // Byte-budget eviction test
    const tightCache = createReplicaCache({
      backend: "memory",
      maxEntries: 10,
      maxBytes: 900,
    });

    const payloadA = "a".repeat(250);
    const payloadB = "b".repeat(250);
    const payloadC = "c".repeat(250);

    await tightCache.put({
      workspaceKey: "b-1",
      sessions: [{ id: "s1", title: payloadA, status: "idle" }],
      lastSeq: 1,
    });
    await tightCache.put({
      workspaceKey: "b-2",
      sessions: [{ id: "s2", title: payloadB, status: "idle" }],
      lastSeq: 2,
    });
    // Third write pushes total bytes over 900 -> evicts b-1
    await tightCache.put({
      workspaceKey: "b-3",
      sessions: [{ id: "s3", title: payloadC, status: "idle" }],
      lastSeq: 3,
    });

    const tightStats = await tightCache.stats();
    expect(tightStats.totalBytes).toBeLessThanOrEqual(900);
    expect(tightStats.evictions).toBeGreaterThanOrEqual(1);
    expect(await tightCache.get("b-1")).toBeNull();
    expect(await tightCache.get("b-3")).not.toBeNull();

    // Oversized single entry is not persisted beyond maxBytes
    const oversized = await tightCache.put({
      workspaceKey: "huge",
      sessions: [{ id: "h", title: "x".repeat(2000), status: "idle" }],
      lastSeq: 99,
    });
    expect(oversized).toBeNull();
    expect((await tightCache.stats()).totalBytes).toBeLessThanOrEqual(900);
  });

  it("hydrates immediately stale-while-revalidate before afterSequence catch-up completes", async () => {
    const cache = createReplicaCache({ backend: "memory" });
    await cache.put({
      workspaceKey: "ssh:dev@box:ws-9",
      sessions: [{ id: "s-9", title: "Cached title", status: "idle" }],
      transcripts: {
        "s-9": {
          sessionId: "s-9",
          lastSeq: 10,
          items: [{ id: "m-1", role: "user", content: "hi", seq: 10 }],
        },
      },
      diffSummaries: {
        "s-9": { sessionId: "s-9", filesChanged: 1, additions: 5, deletions: 0 },
      },
      lastSeq: 10,
    });

    const timeline: string[] = [];
    const hydrated: { snapshot: WorkspaceReplicaSnapshot; meta: HydrateCallbackMeta }[] = [];
    let releaseCatchUp!: () => void;
    const catchUpGate = new Promise<void>((resolve) => {
      releaseCatchUp = resolve;
    });

    let requestedAfterSeq = -1;
    const swrPromise = cache.staleWhileRevalidate("ssh:dev@box:ws-9", {
      onHydrate: (snapshot, meta) => {
        timeline.push(meta.stale ? `stale:${snapshot.lastSeq}` : `fresh:${snapshot.lastSeq}`);
        hydrated.push({ snapshot, meta });
      },
      catchUp: async (afterSequence) => {
        requestedAfterSeq = afterSequence;
        await catchUpGate;
        return {
          kind: "delta",
          lastSeq: 12,
          patch: {
            sessions: [{ id: "s-9", title: "Updated title", status: "running" }],
            transcripts: {
              "s-9": {
                sessionId: "s-9",
                lastSeq: 12,
                items: [{ id: "m-2", role: "assistant", content: "hello!", seq: 12 }],
              },
            },
          },
        };
      },
    });

    // Wait a tick for instant cache hydration before catchUp finishes
    await new Promise((r) => setTimeout(r, 10));
    expect(timeline).toEqual(["stale:10"]);
    expect(requestedAfterSeq).toBe(10);
    expect(hydrated[0]?.meta).toEqual({ stale: true, fromCache: true, resynced: false });

    // Now let network catch-up resolve
    releaseCatchUp();
    const result = await swrPromise;

    expect(timeline).toEqual(["stale:10", "fresh:12"]);
    expect(result.fromCache).toBe(true);
    expect(result.resynced).toBe(false);
    expect(result.fresh?.lastSeq).toBe(12);
    expect(result.fresh?.sessions[0]?.title).toBe("Updated title");
    expect(result.fresh?.transcripts["s-9"]?.items.map((m) => m.id)).toEqual(["m-1", "m-2"]);

    // Full snapshot resync path (e.g. after cursorGap)
    const resyncResult = await cache.staleWhileRevalidate("ssh:dev@box:ws-9", {
      catchUp: async () => ({
        kind: "snapshot",
        snapshot: {
          workspaceKey: "ssh:dev@box:ws-9",
          sessions: [{ id: "s-9", title: "Resynced", status: "idle" }],
          transcripts: {},
          diffSummaries: {},
          lastSeq: 50,
          generation: 2,
        },
      }),
    });

    expect(resyncResult.resynced).toBe(true);
    expect(resyncResult.fresh?.lastSeq).toBe(50);
    expect(resyncResult.fresh?.generation).toBe(2);
    expect(resyncResult.fresh?.sessions[0]?.title).toBe("Resynced");
  });

  it("lets go of the cached diffs of repositories the workspace no longer has", async () => {
    const cache = createReplicaCache({ indexedDbFactory: null });
    await cache.put({
      workspaceKey: "cloud:org-1:ws-prune",
      sessions: [],
      transcripts: {},
      diffSummaries: {
        api: { filesChanged: 2, additions: 3, deletions: 1 },
        gone: { filesChanged: 9, additions: 90, deletions: 9 },
      },
      lastSeq: 5,
    });
    const pruned = await cache.pruneDiffSummaries("cloud:org-1:ws-prune", ["api", "new"]);
    expect(Object.keys(pruned?.diffSummaries ?? {})).toEqual(["api"]);
    expect(Object.keys((await cache.get("cloud:org-1:ws-prune"))?.diffSummaries ?? {})).toEqual(["api"]);
    expect((await cache.get("cloud:org-1:ws-prune"))?.lastSeq).toBe(5);
    // Nothing cached for a workspace: nothing is made.
    expect(await cache.pruneDiffSummaries("cloud:org-1:none", ["api"])).toBeNull();
    await cache.close();
  });
});
