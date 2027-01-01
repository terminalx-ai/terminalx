import { describe, expect, it, vi } from "vitest";
import { createViewedStore, viewedStatus, VIEWED_KEY, VIEWED_TTL } from "./viewedChanges";

function memory() {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
}
const file = { path: "src/file.ts", blobHash: "abc" };

describe("viewed changes", () => {
  it("survives a restart, isolates workspaces and paths, and unchecks changed content", () => {
    const storage = memory();
    const store = createViewedStore(storage);
    store.set("repo-a", file.path, file.blobHash);
    const restarted = createViewedStore(storage);
    expect(viewedStatus(restarted.getSnapshot(), "repo-a", file)).toEqual({ viewed: true, changed: false });
    expect(viewedStatus(restarted.getSnapshot(), "repo-b", file)).toEqual({ viewed: false, changed: false });
    expect(viewedStatus(restarted.getSnapshot(), "repo-a", { ...file, path: "other" }).viewed).toBe(false);
    expect(viewedStatus(restarted.getSnapshot(), "repo-a", { ...file, blobHash: "def" })).toEqual({ viewed: false, changed: true });
    restarted.set("repo-a", file.path, "def");
    expect(viewedStatus(restarted.getSnapshot(), "repo-a", { ...file, blobHash: "def" })).toEqual({ viewed: true, changed: false });
    restarted.set("repo-a", file.path, null);
    expect(createViewedStore(storage).getSnapshot()).toEqual({});
  });

  it("keeps marks written by other windows even before their storage event arrives", () => {
    const storage = memory();
    const first = createViewedStore(storage), second = createViewedStore(storage);
    first.set("repo-a", file.path, "a");
    second.set("repo-b", file.path, "b");
    expect(Object.keys(createViewedStore(storage).getSnapshot())).toHaveLength(2);
    first.set("repo-a", file.path, null);
    second.set("repo-b", "another", "c");
    const marks = createViewedStore(storage).getSnapshot();
    expect(Object.keys(marks)).toHaveLength(2);
    expect(viewedStatus(marks, "repo-a", { ...file, blobHash: "a" }).viewed).toBe(false);
    expect(viewedStatus(marks, "repo-b", { ...file, blobHash: "b" }).viewed).toBe(true);
  });

  it("expires exactly 30 days after viewing without extending retention on restart", () => {
    const storage = memory();
    let now = 1_000_000;
    const store = createViewedStore(storage, () => now);
    store.set("repo", file.path, file.blobHash);
    now += VIEWED_TTL - 1;
    const reopened = createViewedStore(storage, () => now);
    expect(viewedStatus(reopened.getSnapshot(), "repo", file, now).viewed).toBe(true);
    now += 1;
    expect(viewedStatus(reopened.getSnapshot(), "repo", file, now)).toEqual({ viewed: false, changed: false });
    reopened.prune();
    expect(reopened.getSnapshot()).toEqual({});
    expect(storage.getItem(VIEWED_KEY)).toBe("{}");
  });

  it("keeps deletion identities distinct from existing files and disables unknown identities", () => {
    const store = createViewedStore(memory());
    store.set("repo", "gone", "deleted:abc");
    expect(viewedStatus(store.getSnapshot(), "repo", { path: "gone", blobHash: "deleted:abc" }).viewed).toBe(true);
    expect(viewedStatus(store.getSnapshot(), "repo", { path: "gone", blobHash: "abc" }).changed).toBe(true);
    expect(viewedStatus(store.getSnapshot(), "repo", { path: "gone" })).toEqual({ viewed: false, changed: false });
  });

  it("drops malformed, expired and future entries without losing valid marks", () => {
    const storage = memory();
    storage.setItem(VIEWED_KEY, JSON.stringify({
      valid: { blobHash: "abc", viewedAt: VIEWED_TTL }, null: null, bad: { viewedAt: 0 },
      old: { blobHash: "abc", viewedAt: 0 }, future: { blobHash: "abc", viewedAt: VIEWED_TTL + 1 },
    }));
    expect(createViewedStore(storage, () => VIEWED_TTL).getSnapshot()).toEqual({ valid: { blobHash: "abc", viewedAt: VIEWED_TTL } });
    storage.setItem(VIEWED_KEY, "{broken");
    expect(createViewedStore(storage).getSnapshot()).toEqual({});
  });

  it("works in memory when storage is unavailable and notifies subscribers", () => {
    const store = createViewedStore({ getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("quota"); } });
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.set("repo", file.path, file.blobHash);
    expect(viewedStatus(store.getSnapshot(), "repo", file).viewed).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    store.set("repo", file.path, null);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("batches setMany updates into a single storage write and single notification", () => {
    const data = new Map<string, string>();
    const getItem = vi.fn((key: string) => data.get(key) ?? null);
    const setItem = vi.fn((key: string, value: string) => { data.set(key, value); });
    const store = createViewedStore({ getItem, setItem }, () => 10_000);
    const listener = vi.fn();
    store.subscribe(listener);
    getItem.mockClear();
    setItem.mockClear();

    // Empty batch performs no reads, writes, or notifications.
    store.setMany("repo-a", []);
    expect(getItem).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();

    const files = Array.from({ length: 120 }, (_, i) => ({
      path: `src/file-${i}.ts`,
      blobHash: `hash-${i}`,
    }));
    store.setMany("repo-a", files);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(viewedStatus(store.getSnapshot(), "repo-a", files[0], 10_000).viewed).toBe(true);
    expect(viewedStatus(store.getSnapshot(), "repo-a", files[119], 10_000).viewed).toBe(true);

    // Partial mixed batch (update some, clear others) still writes once.
    setItem.mockClear();
    listener.mockClear();
    store.setMany("repo-a", [
      { path: "src/file-0.ts", blobHash: null },
      { path: "src/file-1.ts", blobHash: "hash-1-v2" },
    ]);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(viewedStatus(store.getSnapshot(), "repo-a", files[0], 10_000).viewed).toBe(false);
    expect(viewedStatus(store.getSnapshot(), "repo-a", { path: "src/file-1.ts", blobHash: "hash-1-v2" }, 10_000).viewed).toBe(true);
  });

  it("preserves cross-window marks and handles quota failures during setMany", () => {
    const storage = memory();
    const first = createViewedStore(storage, () => 5_000);
    const second = createViewedStore(storage, () => 5_000);
    first.setMany("repo-a", [
      { path: "a.ts", blobHash: "ha" },
      { path: "b.ts", blobHash: "hb" },
    ]);
    // Second window writes before receiving a storage event and must keep first window's marks.
    second.setMany("repo-b", [{ path: "c.ts", blobHash: "hc" }]);
    const combined = createViewedStore(storage, () => 5_000).getSnapshot();
    expect(Object.keys(combined)).toHaveLength(3);
    expect(viewedStatus(combined, "repo-a", { path: "a.ts", blobHash: "ha" }, 5_000).viewed).toBe(true);
    expect(viewedStatus(combined, "repo-b", { path: "c.ts", blobHash: "hc" }, 5_000).viewed).toBe(true);

    // Quota failure during setMany falls back to in-memory tracking without losing updates.
    const failing = createViewedStore({
      getItem: () => null,
      setItem: () => { throw new Error("quota"); },
    }, () => 5_000);
    failing.setMany("repo-c", [{ path: "d.ts", blobHash: "hd" }]);
    expect(viewedStatus(failing.getSnapshot(), "repo-c", { path: "d.ts", blobHash: "hd" }, 5_000).viewed).toBe(true);
  });

  it("skips redundant JSON.parse when storage is unchanged and still prunes expired marks", () => {
    const storage = memory();
    let now = 2_000_000;
    const store = createViewedStore(storage, () => now);
    store.setMany("repo", [
      { path: "a.ts", blobHash: "ha" },
      { path: "b.ts", blobHash: "hb" },
    ]);

    const parseSpy = vi.spyOn(JSON, "parse");
    store.prune();
    store.set("repo", "c.ts", "hc");
    expect(parseSpy).not.toHaveBeenCalled();

    // Advance past TTL and verify prune still expires entries from the cached map.
    now += VIEWED_TTL;
    store.prune();
    expect(store.getSnapshot()).toEqual({});
    expect(storage.getItem(VIEWED_KEY)).toBe("{}");
    parseSpy.mockRestore();
  });
});
