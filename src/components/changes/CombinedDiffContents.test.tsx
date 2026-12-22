import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitSource } from "@/lib/gitSource";
import type { ChangedFile } from "@/types/session";
import { COMBINED_READ_CONCURRENCY, CONTENTS_STALL_MS, useCombinedDiffContents, useContentsArriving } from "./CombinedDiffContents";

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
