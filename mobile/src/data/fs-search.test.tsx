// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceRpcError, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { RemoteSearchResult, RemoteStat } from "@terminalx/portable/workspaceFiles";
import {
  assessFileSize,
  createFileSearchController,
  formatByteSize,
  LARGE_FILE_WARNING_BYTES,
  MAX_REMOTE_READ_BYTES,
  MAX_SEARCH_QUERY_LENGTH,
  statWithLargeFileGuard,
  useFileSearch,
  type UseFileSearchResult,
} from "./fs-search";

vi.mock("expo-crypto", () => ({ randomUUID: () => "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("fs.stat large-file guard (>512 KB threshold)", () => {
  it("flags files strictly above 512 KB and distinguishes hard 32 MiB limit", () => {
    expect(LARGE_FILE_WARNING_BYTES).toBe(512 * 1024);

    const exactLimit: RemoteStat = { name: "ok.ts", kind: "file", size: LARGE_FILE_WARNING_BYTES, modifiedMs: 1 };
    expect(assessFileSize(exactLimit)).toMatchObject({
      isLarge: false,
      exceedsLimit: false,
      warningMessage: null,
      humanSize: "512.0 KB",
    });

    const justOver: RemoteStat = { name: "big.json", kind: "file", size: LARGE_FILE_WARNING_BYTES + 1, modifiedMs: 1 };
    const overAssessment = assessFileSize(justOver);
    expect(overAssessment.isLarge).toBe(true);
    expect(overAssessment.exceedsLimit).toBe(false);
    expect(overAssessment.warningMessage).toContain("512.0 KB");

    const tooBig: RemoteStat = { name: "dump.bin", kind: "file", size: MAX_REMOTE_READ_BYTES + 1, modifiedMs: 1 };
    const limitAssessment = assessFileSize(tooBig);
    expect(limitAssessment.isLarge).toBe(true);
    expect(limitAssessment.exceedsLimit).toBe(true);
    expect(limitAssessment.warningMessage).toContain("32.0 MB");

    const dirStat: RemoteStat = { name: "src", kind: "directory", size: 999_999, modifiedMs: 1 };
    expect(assessFileSize(dirStat)).toMatchObject({ isLarge: false, exceedsLimit: false, warningMessage: null });
  });

  it("calls fs.stat with normalized path and optional etag via statWithLargeFileGuard", async () => {
    const call = vi.fn(async () => ({
      name: "data/large.csv",
      kind: "file" as const,
      size: 750 * 1024,
      modifiedMs: 1234,
      etag: "deadbeef",
    }));
    const client = { call } as unknown as WorkspaceRpcClient;

    const result = await statWithLargeFileGuard(client, "data/./large.csv", { etag: true });
    expect(call).toHaveBeenCalledWith("fs.stat", { path: "data/large.csv", etag: true });
    expect(result.isLarge).toBe(true);
    expect(result.stat.etag).toBe("deadbeef");
    expect(formatByteSize(500)).toBe("500 B");
  });
});

describe("createFileSearchController (debouncing, fs.cancel, race safety)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces rapid keystrokes and only sends fs.search for the final query", async () => {
    const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "fs.search") {
        return {
          searchId: params?.searchId,
          hits: [{ path: "src/a.ts", line: 1, col: 0, text: "hello world", matches: [[0, 5]] as [number, number][] }],
          files: 1,
          capped: false,
          cancelled: false,
        };
      }
      return { cancelled: true };
    });
    const client = { call } as unknown as WorkspaceRpcClient;
    let idSeq = 0;
    const controller = createFileSearchController(client, {
      debounceMs: 200,
      makeSearchId: () => `search-0000000${++idSeq}`,
    });

    controller.search({ query: "h" });
    expect(controller.getState().status).toBe("debouncing");
    vi.advanceTimersByTime(100);
    controller.search({ query: "he" });
    vi.advanceTimersByTime(100);
    controller.search({ query: "hello", wholeWord: true, caseSensitive: true, path: "src", maxResults: 50 });

    // Still waiting for final debounce window
    expect(call).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(200);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("fs.search", {
      searchId: "search-00000001",
      query: "hello",
      regex: false,
      caseSensitive: true,
      wholeWord: true,
      path: "src",
      maxResults: 50,
    });
    expect(controller.getState()).toMatchObject({
      query: "hello",
      status: "done",
      files: 1,
      capped: false,
      cancelled: false,
      error: null,
    });
    expect(controller.getState().hits).toHaveLength(1);
  });

  it("sends fs.cancel for an in-flight search when a newer query arrives and drops stale responses", async () => {
    const first = deferred<RemoteSearchResult>();
    const second = deferred<RemoteSearchResult>();
    const cancelledIds: string[] = [];

    const call = vi.fn((method: string, params?: Record<string, unknown>) => {
      if (method === "fs.cancel") {
        cancelledIds.push(String(params?.searchId));
        return Promise.resolve({ cancelled: true });
      }
      if (params?.query === "first") return first.promise;
      return second.promise;
    });

    const client = { call } as unknown as WorkspaceRpcClient;
    let seq = 0;
    const controller = createFileSearchController(client, {
      debounceMs: 100,
      makeSearchId: () => `search-0000000${++seq}`,
    });

    // Start first search
    controller.search({ query: "first" });
    await vi.advanceTimersByTimeAsync(100);
    expect(controller.getState().status).toBe("searching");

    // Trigger second search while first is still in flight -> immediately cancels first via fs.cancel
    controller.search({ query: "second" });
    expect(cancelledIds).toEqual(["search-00000001"]);

    await vi.advanceTimersByTimeAsync(100);

    // Resolve second first, then resolve stale first AFTER second -> stale hits must NOT overwrite second!
    second.resolve({
      hits: [{ path: "src/new.ts", line: 5, col: 0, text: "second hit", matches: [[0, 6]] }],
      files: 1,
      capped: false,
      cancelled: false,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().hits[0]?.path).toBe("src/new.ts");

    first.resolve({
      hits: [{ path: "src/stale.ts", line: 1, col: 0, text: "stale hit", matches: [[0, 5]] }],
      files: 1,
      capped: false,
      cancelled: true,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(controller.getState()).toMatchObject({
      query: "second",
      status: "done",
      files: 1,
    });
    expect(controller.getState().hits).toEqual([
      { path: "src/new.ts", line: 5, col: 0, text: "second hit", matches: [[0, 6]] },
    ]);
  });

  it("ignores stale errors from a cancelled in-flight search", async () => {
    const first = deferred<RemoteSearchResult>();
    const call = vi.fn((method: string) => {
      if (method === "fs.cancel") return Promise.resolve({ cancelled: true });
      return first.promise;
    });
    const controller = createFileSearchController({ call } as unknown as WorkspaceRpcClient, {
      debounceMs: 0,
      makeSearchId: () => "search-11111111",
    });

    controller.search({ query: "abc" });
    controller.cancel();
    first.reject(new Error("late failure"));
    await Promise.resolve();
    await Promise.resolve();

    expect(controller.getState()).toMatchObject({
      status: "idle",
      cancelled: true,
      error: null,
    });
    expect(call).toHaveBeenCalledWith("fs.cancel", { searchId: "search-11111111" });
  });

  it("handles empty queries, over-length queries, forbidden traversal paths, and oversized payload errors", async () => {
    const call = vi.fn(async () => {
      throw new WorkspaceRpcError("too_large", "search payload too large", "fs.search");
    });
    const controller = createFileSearchController({ call } as unknown as WorkspaceRpcClient, {
      debounceMs: 0,
      makeSearchId: () => "search-22222222",
    });

    // Whitespace query resets without calling wire
    await controller.searchImmediate({ query: "   " });
    expect(controller.getState().status).toBe("idle");
    expect(call).not.toHaveBeenCalled();

    // Over-length query rejected locally
    await controller.searchImmediate({ query: "x".repeat(MAX_SEARCH_QUERY_LENGTH + 1) });
    expect(controller.getState().status).toBe("error");
    expect(controller.getState().error).toMatch(/1000/);
    expect(call).not.toHaveBeenCalled();

    // Path traversal rejected locally via remoteFilePath
    await controller.searchImmediate({ query: "secret", path: "../../etc" });
    expect(controller.getState().status).toBe("error");
    expect(controller.getState().error).toMatch(/leaves the workspace/);
    expect(call).not.toHaveBeenCalled();

    // Oversized payload error sets isPayloadTooLarge
    await controller.searchImmediate({ query: "huge" });
    expect(controller.getState()).toMatchObject({
      status: "error",
      isPayloadTooLarge: true,
      error: "search payload too large",
    });
  });
});

describe("useFileSearch React hook", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("executes searches and sends fs.cancel on unmount when a search is still in flight", async () => {
    const pending = deferred<RemoteSearchResult>();
    const cancelled: string[] = [];
    const call = vi.fn((method: string, params?: Record<string, unknown>) => {
      if (method === "fs.cancel") {
        cancelled.push(String(params?.searchId));
        return Promise.resolve({ cancelled: true });
      }
      return pending.promise;
    });
    const client = { call } as unknown as WorkspaceRpcClient;

    let latest!: UseFileSearchResult;
    function Harness() {
      latest = useFileSearch(client, { debounceMs: 0 });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    await act(async () => {
      latest.search({ query: "in-flight" });
    });
    expect(latest.status).toBe("searching");

    // Unmount while in flight -> disposes controller and calls fs.cancel
    await act(async () => {
      root.unmount();
    });
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatch(/^search-/);
  });
});
