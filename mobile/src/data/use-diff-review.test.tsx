// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi, MAX_FS_WRITE_BYTES, type ReviewComment } from "./host-api";
import {
  computeReviewedProgress,
  DIFF_REVIEW_FORBIDDEN_MESSAGE,
  filterReviewedFiles,
  FS_PATH_FORBIDDEN_MESSAGE,
  isFsWriteConflict,
  isPathSafeRelative,
  useDiffReview,
  useWorktreeFileMutations,
  validateFsWriteText,
  type DiffReviewController,
  type WorktreeFileMutationsController,
} from "./use-diff-review";

vi.mock("expo-crypto", () => ({ randomUUID: () => "diff-review-client" }));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

function makeApi(
  handler: (method: string, params?: Record<string, unknown>) => Promise<{ ok: true; value: unknown } | { ok: false; refusal: { code?: string; message: string } }>,
) {
  const request = vi.fn(handler);
  const api = new HostApi({
    request,
    onEvent: () => () => {},
    reassemblesFragments: async () => true,
  } as unknown as HostConnection);
  return { api, request };
}

function makeComment(overrides: Partial<ReviewComment> & { id: string }): ReviewComment {
  return {
    revision: 1,
    path: "src/app.ts",
    side: "after",
    startLine: 12,
    endLine: 12,
    lineText: "const x = 1;",
    contextBefore: [],
    contextAfter: [],
    textHash: "th",
    anchorHash: "ah",
    author: { kind: "user" },
    createdAt: "2026-12-11T17:00:00Z",
    note: "Clarify variable name",
    sent: false,
    outdated: false,
    ...overrides,
  };
}

describe("PRO-635 pure helpers", () => {
  it("computes reviewed progress and filters reviewed files", () => {
    const reviewed = [
      { path: "a.ts", reviewed: true, reviewedAt: "2026-12-11T17:00:00Z" },
      { path: "b.ts", reviewed: false, reviewedAt: "2026-12-11T17:00:00Z" },
    ];
    const progress = computeReviewedProgress(["a.ts", "b.ts", "c.ts", "d.ts"], reviewed);
    expect(progress.reviewedCount).toBe(1);
    expect(progress.totalCount).toBe(4);
    expect(progress.percent).toBe(25);

    const files = [{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }];
    expect(filterReviewedFiles(files, reviewed, false)).toHaveLength(3);
    expect(filterReviewedFiles(files, reviewed, true).map((f) => f.path)).toEqual(["b.ts", "c.ts"]);
  });

  it("validates relative paths and 384 KiB payload size guard", () => {
    expect(isPathSafeRelative("src/app.ts")).toBe(true);
    expect(isPathSafeRelative("../etc/passwd")).toBe(false);
    expect(isPathSafeRelative("src/../../secret")).toBe(false);
    expect(isPathSafeRelative("/etc/passwd")).toBe(false);
    expect(isPathSafeRelative("C:\\Windows\\win.ini")).toBe(false);
    expect(isPathSafeRelative("bad\0path")).toBe(false);

    expect(validateFsWriteText("hello").ok).toBe(true);
    expect(validateFsWriteText("a".repeat(MAX_FS_WRITE_BYTES + 1)).ok).toBe(false);
    expect(isFsWriteConflict({ ok: false, code: "conflict", message: "stale" })).toBe(true);
    expect(isFsWriteConflict({ ok: false, code: "forbidden", message: "denied" })).toBe(false);
  });
});

describe("useDiffReview & useWorktreeFileMutations hooks", () => {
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

  it("supports inline comments CRUD, batch submit to agent, and reviewed-files tracking", async () => {
    const c1 = makeComment({ id: "c1" });
    const c1Updated = { ...c1, revision: 2, note: "Use descriptive name" };
    const c1Sent = { ...c1Updated, sent: true };

    const { api } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { diffReview: 1 } };
      if (method === "review.listComments") return { ok: true, value: { sessionId: "s1", comments: [], pendingCount: 0 } };
      if (method === "review.reviewedFiles") return { ok: true, value: { sessionId: "s1", files: [] } };
      if (method === "review.addComment") return { ok: true, value: { sessionId: "s1", comment: c1, comments: [c1], pendingCount: 1 } };
      if (method === "review.updateComment") return { ok: true, value: { sessionId: "s1", comment: c1Updated, comments: [c1Updated], pendingCount: 1 } };
      if (method === "review.submitToAgent") {
        return {
          ok: true,
          value: { sessionId: "s1", tabId: "t1", submittedCount: 1, submittedIds: ["c1"], queued: false, comments: [c1Sent], pendingCount: 0 },
        };
      }
      if (method === "review.setFileReviewed") {
        return {
          ok: true,
          value: { sessionId: "s1", path: "src/app.ts", reviewed: true, files: [{ path: "src/app.ts", reviewed: true, reviewedAt: "2026-12-11T17:00:00Z" }] },
        };
      }
      return { ok: true, value: {} };
    });

    let ctrl!: DiffReviewController;
    function Harness() {
      ctrl = useDiffReview(api, "s1", { deviceScope: "driver" });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    expect(ctrl.supported).toBe(true);
    expect(ctrl.pendingCount).toBe(0);

    await act(async () => {
      await ctrl.addComment({ path: "src/app.ts", side: "after", startLine: 12, endLine: 12, lineText: "const x = 1;", note: "Clarify variable name" });
    });
    expect(ctrl.pendingCount).toBe(1);
    expect(ctrl.comments).toHaveLength(1);

    await act(async () => { await ctrl.updateComment("c1", 1, "Use descriptive name"); });
    expect(ctrl.comments[0].note).toBe("Use descriptive name");

    await act(async () => { await ctrl.submitToAgent("t1"); });
    expect(ctrl.pendingCount).toBe(0);
    expect(ctrl.comments[0].sent).toBe(true);

    await act(async () => { await ctrl.setFileReviewed("src/app.ts", true); });
    expect(ctrl.reviewedProgress(["src/app.ts", "src/b.ts"])).toMatchObject({ reviewedCount: 1, totalCount: 2, percent: 50 });

    await act(async () => { ctrl.setHideReviewed(true); });
    expect(ctrl.filterFiles([{ path: "src/app.ts" }, { path: "src/b.ts" }]).map((f) => f.path)).toEqual(["src/b.ts"]);
  });

  it("blocks review mutations for Viewer scope", async () => {
    const { api, request } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { diffReview: 1 } };
      if (method === "review.listComments") return { ok: true, value: { sessionId: "s1", comments: [], pendingCount: 0 } };
      if (method === "review.reviewedFiles") return { ok: true, value: { sessionId: "s1", files: [] } };
      return { ok: true, value: {} };
    });

    let ctrl!: DiffReviewController;
    function Harness() {
      ctrl = useDiffReview(api, "s1", { deviceScope: "viewer" });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    let res!: Awaited<ReturnType<DiffReviewController["submitToAgent"]>>;
    await act(async () => { res = await ctrl.submitToAgent("t1"); });
    expect(res).toEqual({ ok: false, message: DIFF_REVIEW_FORBIDDEN_MESSAGE, code: "forbidden" });
    expect(request).not.toHaveBeenCalledWith("review.submitToAgent", expect.anything());
  });

  it("handles optimistic-mtime fs.write conflicts, path traversal rejection, and overwrite confirmation", async () => {
    let conflictOnce = true;
    const { api, request } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { fsWrite: 1 } };
      if (method === "fs.write") {
        if (conflictOnce && params?.expectedMtimeMs !== undefined) {
          conflictOnce = false;
          return { ok: false, refusal: { code: "conflict", message: "File changed externally on disk" } };
        }
        return { ok: true, value: { path: params?.path, etag: "e2", size: 12, mtimeMs: 9999, version: "v2" } };
      }
      return { ok: true, value: {} };
    });

    let ctrl!: WorktreeFileMutationsController;
    function Harness() {
      ctrl = useWorktreeFileMutations(api, "s1", { deviceScope: "driver" });
      return null;
    }

    await act(async () => { root.render(<Harness />); });

    // Path traversal blocked client-side before hitting host
    let badRes!: Awaited<ReturnType<WorktreeFileMutationsController["writeFile"]>>;
    await act(async () => { badRes = await ctrl.writeFile({ path: "../outside.txt", text: "nope" }); });
    expect(badRes).toEqual({ ok: false, message: FS_PATH_FORBIDDEN_MESSAGE, code: "path_forbidden" });
    expect(request).not.toHaveBeenCalledWith("fs.write", expect.anything());

    // Optimistic mtime conflict surfaced cleanly
    await act(async () => {
      await ctrl.writeFile({ path: "src/app.ts", text: "updated", expectedMtimeMs: 1000 });
    });
    expect(ctrl.conflict).toEqual({ path: "src/app.ts", message: "File changed externally on disk" });

    // User-confirmed overwrite succeeds and clears conflict
    let overwriteRes!: Awaited<ReturnType<WorktreeFileMutationsController["overwriteFile"]>>;
    await act(async () => { overwriteRes = await ctrl.overwriteFile("src/app.ts", "updated"); });
    expect(overwriteRes.ok).toBe(true);
    expect(ctrl.conflict).toBeNull();
  });
});
