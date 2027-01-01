import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitSource } from "@/lib/gitSource";
import type { ChangedFile } from "@/types/session";
import {
  COMBINED_BATCH_CHUNK_SIZE,
  COMBINED_BATCH_FIRST_CHUNK,
  COMBINED_READ_CONCURRENCY,
  CONTENTS_STALL_MS,
  useCombinedDiffContents,
  useContentsArriving,
} from "./CombinedDiffContents";
import { TOO_LARGE } from "./FileDiff";

afterEach(cleanup);
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const file = (path: string, blobHash = path): ChangedFile => ({ path, blobHash, status: "modified", additions: 1, deletions: 1 });
const makeSource = (read = vi.fn(async (path: string) => ({ before: "old", after: path }))) => ({ key: "local:/repo", fileContentsAt: read, errorMessage: String }) as unknown as GitSource;

describe("Combined diff content reads", () => {
  it("shares resolved and pending immutable pairs and only reads a changed identity", async () => {
    const source = makeSource();
    const files = [file("a.ts"), file("b.ts")];
    const { result, rerender } = renderHook(({ rows, head }) => useCombinedDiffContents(source, rows, BASE, head, true), {
      initialProps: { rows: files, head: HEAD },
    });
    // Before the first effect's results settle, a fresh equivalent list joins it.
    rerender({ rows: files.map((f) => ({ ...f })), head: HEAD });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(source.fileContentsAt).toHaveBeenCalledTimes(2);
    rerender({ rows: files.map((f) => ({ ...f })), head: HEAD });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(source.fileContentsAt).toHaveBeenCalledTimes(2);

    // A new tree from a single edit does not invalidate the unchanged blob.
    rerender({ rows: [file("a.ts", "changed"), file("b.ts")], head: "c".repeat(40) });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(source.fileContentsAt).toHaveBeenCalledTimes(3);
    expect(source.fileContentsAt).toHaveBeenLastCalledWith("a.ts", BASE, "c".repeat(40));
  });

  it("bounds in-flight reads, skips obsolete queued work and rejects stale results", async () => {
    const pending: (() => void)[] = [];
    let active = 0;
    let peak = 0;
    const read = vi.fn((path: string) => new Promise<{ before: string; after: string }>((resolve) => {
      peak = Math.max(peak, ++active);
      pending.push(() => { active--; resolve({ before: "old", after: path }); });
    }));
    const source = makeSource(read);
    const { result, rerender } = renderHook(({ rows, base }) => useCombinedDiffContents(source, rows, base, HEAD, true), {
      initialProps: { rows: Array.from({ length: 100 }, (_, i) => file(`old-${i}.ts`)), base: BASE },
    });
    expect(read).toHaveBeenCalledTimes(COMBINED_READ_CONCURRENCY);
    rerender({ rows: [file("current.ts")], base: "d".repeat(40) });
    await act(async () => { pending.splice(0).forEach((resolve) => resolve()); });
    expect(read).toHaveBeenCalledTimes(COMBINED_READ_CONCURRENCY + 1);
    await act(async () => { pending.splice(0).forEach((resolve) => resolve()); });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(Object.keys(result.current.contents)).toEqual(["current.ts"]);
    expect(peak).toBe(COMBINED_READ_CONCURRENCY);
  });

  it.each([null, "HEAD"])("refreshes mutable head %s even with the same blob metadata", async (head) => {
    let contents = "first";
    const source = makeSource(vi.fn(async () => ({ before: "old", after: contents })));
    const rows = [file("work.ts", "same-metadata")];
    const { result, rerender } = renderHook(({ files }) => useCombinedDiffContents(source, files, BASE, head, true), { initialProps: { files: rows } });
    await waitFor(() => expect(result.current.contents["work.ts"]?.after).toBe("first"));
    contents = "second";
    rerender({ files: [...rows] });
    expect(result.current.contents["work.ts"]).toBeUndefined();
    await waitFor(() => expect(result.current.contents["work.ts"]?.after).toBe("second"));
    expect(source.fileContentsAt).toHaveBeenCalledTimes(2);
  });

  it("reads both rename paths, invalidates a new base, and retries failures", async () => {
    const read = vi.fn(async (path: string) => ({ before: `before:${path}`, after: `after:${path}` }));
    const source = makeSource(read);
    const rows = [{ ...file("new.ts"), oldPath: "old.ts", status: "renamed" as const }];
    const { result, rerender } = renderHook(({ base, files }) => useCombinedDiffContents(source, files, base, HEAD, true), { initialProps: { base: BASE, files: rows } });
    await waitFor(() => expect(result.current.contents["new.ts"]?.before).toBe("before:old.ts"));
    expect(result.current.contents["new.ts"]?.after).toBe("after:new.ts");
    read.mockRejectedValueOnce(new Error("temporary"));
    rerender({ base: "e".repeat(40), files: rows });
    await waitFor(() => expect(result.current.contents["new.ts"]?.error).toContain("temporary"));
    rerender({ base: "e".repeat(40), files: [...rows] });
    await waitFor(() => expect(result.current.contents["new.ts"]?.before).toBe("before:old.ts"));
    expect(result.current.contents["new.ts"]?.error).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("stops queued reads when unmounted", async () => {
    const pending: (() => void)[] = [];
    const read = vi.fn(() => new Promise<{ before: string; after: string }>((resolve) => {
      pending.push(() => resolve({ before: "old", after: "new" }));
    }));
    const source = makeSource(read);
    const files = Array.from({ length: 50 }, (_, i) => file(`${i}.ts`));
    const { unmount } = renderHook(() => useCombinedDiffContents(source, files, BASE, HEAD, true));
    unmount();
    await act(async () => { pending.forEach((resolve) => resolve()); });
    expect(read).toHaveBeenCalledTimes(COMBINED_READ_CONCURRENCY);
  });

  it("does not refetch the current comparison when it exceeds the history cache", async () => {
    const source = makeSource();
    const files = Array.from({ length: 300 }, (_, i) => file(`${i}.ts`));
    const { result, rerender } = renderHook(({ rows }) => useCombinedDiffContents(source, rows, BASE, HEAD, true), { initialProps: { rows: files } });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(source.fileContentsAt).toHaveBeenCalledTimes(300);
    rerender({ rows: files.map((f) => ({ ...f })) });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(source.fileContentsAt).toHaveBeenCalledTimes(300);
  });

  it("does not reuse a previous source's data even when its display key matches", async () => {
    const first = makeSource(vi.fn(async () => ({ before: "old", after: "first source" })));
    const second = makeSource(vi.fn(async () => ({ before: "old", after: "second source" })));
    const files = [file("a.ts")];
    const { result, rerender } = renderHook(({ source }) => useCombinedDiffContents(source, files, BASE, HEAD, true), { initialProps: { source: first } });
    await waitFor(() => expect(result.current.contents["a.ts"]?.after).toBe("first source"));
    rerender({ source: second });
    expect(result.current.contents["a.ts"]).toBeUndefined();
    await waitFor(() => expect(result.current.contents["a.ts"]?.after).toBe("second source"));
    expect(second.fileContentsAt).toHaveBeenCalledTimes(1);
  });

  it("batches file reads including renames and oversized files in a single call", async () => {
    const readSingle = vi.fn(async () => ({ before: "unused", after: "unused" }));
    const readBatch = vi.fn(async (items: readonly { path: string; oldPath?: string | null }[]) =>
      items.map((item) => {
        if (item.path === "big.ts") {
          return { before: "small", after: TOO_LARGE, beforeSize: 5, afterSize: 5 * 1024 * 1024 };
        }
        return {
          before: item.oldPath ? `before:${item.oldPath}` : `before:${item.path}`,
          after: `after:${item.path}`,
          beforeSize: 10,
          afterSize: 12,
        };
      }),
    );
    const source = {
      key: "local:/repo",
      fileContentsAt: readSingle,
      fileContentsBatch: readBatch,
      errorMessage: String,
    } as unknown as GitSource;
    const files: ChangedFile[] = [
      file("mod.ts"),
      { ...file("new.ts"), oldPath: "old.ts", status: "renamed" },
      file("big.ts"),
    ];
    const { result } = renderHook(() => useCombinedDiffContents(source, files, BASE, HEAD, true));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(readBatch).toHaveBeenCalledTimes(1);
    expect(readBatch).toHaveBeenCalledWith(
      [{ path: "mod.ts" }, { path: "new.ts", oldPath: "old.ts" }, { path: "big.ts" }],
      BASE,
      HEAD,
    );
    expect(readSingle).not.toHaveBeenCalled();
    expect(result.current.contents["mod.ts"]).toEqual({ before: "before:mod.ts", after: "after:mod.ts" });
    expect(result.current.contents["new.ts"]).toEqual({ before: "before:old.ts", after: "after:new.ts" });
    expect(result.current.contents["big.ts"]).toEqual({ before: "", after: "", isTooLarge: true, size: 5 * 1024 * 1024 });
  });

  it("loads large diffs in progressive chunks and cancels queued chunks on rerender", async () => {
    const resolvers: (() => void)[] = [];
    const seenChunkSizes: number[] = [];
    const readBatch = vi.fn((items: readonly { path: string; oldPath?: string | null }[]) => {
      seenChunkSizes.push(items.length);
      return new Promise<{ before: string; after: string }[]>((resolve) => {
        resolvers.push(() => resolve(items.map((item) => ({ before: "old", after: item.path }))));
      });
    });
    const source = {
      key: "local:/repo",
      fileContentsAt: vi.fn(),
      fileContentsBatch: readBatch,
      errorMessage: String,
    } as unknown as GitSource;
    const total = COMBINED_BATCH_FIRST_CHUNK + COMBINED_BATCH_CHUNK_SIZE + 12;
    const files = Array.from({ length: total }, (_, i) => file(`f-${i}.ts`));
    const { result, rerender } = renderHook(
      ({ rows, base }) => useCombinedDiffContents(source, rows, base, HEAD, true),
      { initialProps: { rows: files, base: BASE } },
    );

    // Only the first chunk starts immediately so top files paint fast.
    expect(seenChunkSizes).toEqual([COMBINED_BATCH_FIRST_CHUNK]);
    await act(async () => { resolvers.shift()?.(); });
    await waitFor(() => expect(result.current.contents["f-0.ts"]?.after).toBe("f-0.ts"));
    // Second chunk starts after the first settles.
    expect(seenChunkSizes).toEqual([COMBINED_BATCH_FIRST_CHUNK, COMBINED_BATCH_CHUNK_SIZE]);

    // Switching comparisons cancels the still-queued third chunk before it ever runs.
    rerender({ rows: [file("fresh.ts")], base: "d".repeat(40) });
    await act(async () => { resolvers.shift()?.(); });
    await waitFor(() => expect(seenChunkSizes).toEqual([COMBINED_BATCH_FIRST_CHUNK, COMBINED_BATCH_CHUNK_SIZE, 1]));
    await act(async () => { resolvers.shift()?.(); });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(Object.keys(result.current.contents)).toEqual(["fresh.ts"]);
    expect(result.current.contents["fresh.ts"]?.after).toBe("fresh.ts");
  });

  it("deduplicates in-flight and resolved immutable batch reads across rerenders", async () => {
    let release!: () => void;
    const readBatch = vi.fn((items: readonly { path: string; oldPath?: string | null }[]) =>
      new Promise<{ before: string; after: string }[]>((resolve) => {
        release = () => resolve(items.map((item) => ({ before: "old", after: item.path })));
      }),
    );
    const source = {
      key: "local:/repo",
      fileContentsAt: vi.fn(),
      fileContentsBatch: readBatch,
      errorMessage: String,
    } as unknown as GitSource;
    const files = [file("a.ts"), file("b.ts")];
    const { result, rerender } = renderHook(
      ({ rows, head }) => useCombinedDiffContents(source, rows, BASE, head, true),
      { initialProps: { rows: files, head: HEAD } },
    );
    // Rerender before the first batch settles: must join the in-flight batch.
    rerender({ rows: files.map((f) => ({ ...f })), head: HEAD });
    expect(readBatch).toHaveBeenCalledTimes(1);
    await act(async () => { release(); });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(readBatch).toHaveBeenCalledTimes(1);

    // Only the changed blob is requested in a subsequent batch.
    rerender({ rows: [file("a.ts", "changed"), file("b.ts")], head: "c".repeat(40) });
    expect(readBatch).toHaveBeenCalledTimes(2);
    expect(readBatch).toHaveBeenLastCalledWith([{ path: "a.ts" }], BASE, "c".repeat(40));
    await act(async () => { release(); });
    await waitFor(() => expect(result.current.loading).toBe(false));
  });

  it("falls back to fileContentsAt when fileContentsBatch reports method_not_found", async () => {
    const readSingle = vi.fn(async (path: string) => ({ before: `before:${path}`, after: `after:${path}` }));
    const readBatch = vi.fn(async () => {
      const error = Object.assign(new Error("Method not found"), { code: "method_not_found" });
      throw error;
    });
    const source = {
      key: "cloud:org:ws|.",
      cloud: true,
      fileContentsAt: readSingle,
      fileContentsBatch: readBatch,
      errorMessage: String,
    } as unknown as GitSource;
    const files: ChangedFile[] = [file("a.ts"), { ...file("new.ts"), oldPath: "old.ts", status: "renamed" }];
    const { result, rerender } = renderHook(
      ({ base }) => useCombinedDiffContents(source, files, base, HEAD, true),
      { initialProps: { base: BASE } },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(readBatch).toHaveBeenCalledTimes(1);
    expect(result.current.contents["a.ts"]).toEqual({ before: "before:a.ts", after: "after:a.ts" });
    expect(result.current.contents["new.ts"]).toEqual({ before: "before:old.ts", after: "after:new.ts" });

    // Once marked unsupported, subsequent comparisons skip fileContentsBatch directly.
    rerender({ base: "e".repeat(40) });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(readBatch).toHaveBeenCalledTimes(1);
  });

  it("isolates a single-file failure inside a batch by falling back to per-file reads for that chunk", async () => {
    const readSingle = vi.fn(async (path: string) => {
      if (path === "submodule") throw new Error("Not a regular revision blob");
      return { before: "old", after: `ok:${path}` };
    });
    const readBatch = vi.fn(async () => {
      throw new Error("Not a regular revision blob");
    });
    const source = {
      key: "local:/repo",
      fileContentsAt: readSingle,
      fileContentsBatch: readBatch,
      errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
    } as unknown as GitSource;
    const files = [file("good.ts"), file("submodule")];
    const { result } = renderHook(() => useCombinedDiffContents(source, files, BASE, HEAD, true));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.contents["good.ts"]).toEqual({ before: "old", after: "ok:good.ts" });
    expect(result.current.contents["submodule"]?.error).toContain("Not a regular revision blob");
  });
});

describe("waiting for text that is still arriving", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const arriving = (first: { loading: boolean; read: number }) => renderHook((props: { loading: boolean; read: number }) => useContentsArriving(props.loading, props.read), { initialProps: first });

  it("waits longer while files keep arriving, and gives up on one that never answers", () => {
    const view = arriving({ loading: true, read: 0 });
    act(() => void vi.advanceTimersByTime(CONTENTS_STALL_MS - 1));
    view.rerender({ loading: true, read: 1 });
    act(() => void vi.advanceTimersByTime(CONTENTS_STALL_MS - 1));
    expect(view.result.current).toBe(true);
    act(() => void vi.advanceTimersByTime(1));
    expect(view.result.current).toBe(false);
    // The next load is waited for again.
    view.rerender({ loading: false, read: 2 });
    view.rerender({ loading: true, read: 0 });
    expect(view.result.current).toBe(true);
  });

  it("is not kept waiting by status polls that read the same files again", () => {
    const view = arriving({ loading: true, read: 2 });
    for (let poll = 0; poll < 4; poll++) {
      act(() => void vi.advanceTimersByTime(CONTENTS_STALL_MS / 4));
      view.rerender({ loading: true, read: 0 });
      view.rerender({ loading: true, read: 2 });
    }
    expect(view.result.current).toBe(false);
  });

  it("waits for a poll to read again what was there, but not for a file that no longer answers", () => {
    const view = arriving({ loading: true, read: 2 });
    act(() => void vi.advanceTimersByTime(CONTENTS_STALL_MS));
    expect(view.result.current).toBe(false);
    view.rerender({ loading: true, read: 0 });
    expect(view.result.current).toBe(true);
    view.rerender({ loading: true, read: 2 });
    expect(view.result.current).toBe(false);
    // This time only one comes back.
    view.rerender({ loading: true, read: 0 });
    view.rerender({ loading: true, read: 1 });
    act(() => void vi.advanceTimersByTime(CONTENTS_STALL_MS - 1));
    expect(view.result.current).toBe(true);
    act(() => void vi.advanceTimersByTime(1));
    expect(view.result.current).toBe(false);
  });
});
