// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi, type GitConflictsResult, type PrReviewThread } from "./host-api";
import {
  formatFixCheckErrorsPrompt,
  formatResolveConflictsPrompt,
  formatUnresolvedReviewThreadsPrompt,
  isProtectedBranch,
  PR_SYNC_FORBIDDEN_MESSAGE,
  PROTECTED_BRANCH_FORCE_PUSH_MESSAGE,
  summarizePrChecks,
  usePrCheckLog,
  usePrSync,
  type PrCheckLogController,
  type PrSyncController,
} from "./use-pr-sync";

vi.mock("expo-crypto", () => ({ randomUUID: () => "pr-sync-client" }));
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

describe("PRO-634 pure helpers", () => {
  it("detects protected branches cleanly", () => {
    expect(isProtectedBranch("main")).toBe(true);
    expect(isProtectedBranch("master")).toBe(true);
    expect(isProtectedBranch("develop", "develop")).toBe(true);
    expect(isProtectedBranch("feat/mobile", "main")).toBe(false);
    expect(isProtectedBranch(null)).toBe(false);
  });

  it("summarizes CI check states accurately", () => {
    expect(
      summarizePrChecks([
        { name: "typecheck", state: "SUCCESS", url: null },
        { name: "unit", state: "FAILURE", url: null },
        { name: "e2e", state: "PENDING", url: null },
        { name: "docs", state: "SKIPPED", url: null },
      ]),
    ).toEqual({ total: 4, passed: 1, failed: 1, pending: 1, skipped: 1 });
  });

  it("formats deterministic prompt for Ask agent to fix errors", () => {
    const prompt = formatFixCheckErrorsPrompt({
      prNumber: 42,
      prUrl: "https://github.com/acme/repo/pull/42",
      checkName: "vitest",
      failedChecks: [
        { name: "vitest", state: "FAILURE", url: null, summary: "2 tests failed" },
        { name: "lint", state: "FAILURE", url: null },
      ],
      logExcerpt: "AssertionError: expected 1 to be 2",
    });
    expect(prompt).toContain("PR #42");
    expect(prompt).toContain("Focused check: vitest");
    // Sorted alphabetically: lint before vitest
    expect(prompt.indexOf("- lint (FAILURE)")).toBeLessThan(prompt.indexOf("- vitest (FAILURE)"));
    expect(prompt).toContain("AssertionError: expected 1 to be 2");
  });

  it("formats deterministic prompt for unresolved review threads only", () => {
    const threads: PrReviewThread[] = [
      {
        id: "t-resolved",
        path: "a.ts",
        line: 5,
        originalLine: 5,
        startLine: null,
        originalStartLine: null,
        diffSide: "RIGHT",
        startDiffSide: null,
        isOutdated: false,
        isResolved: true,
        viewerCanResolve: false,
        viewerCanUnresolve: true,
        viewerCanReply: true,
        comments: [{ id: "c0", author: { login: "alice" }, body: "Already done", url: "", createdAt: "", diffHunk: "" }],
      },
      {
        id: "t-2",
        path: "z.ts",
        line: 20,
        originalLine: 20,
        startLine: null,
        originalStartLine: null,
        diffSide: "RIGHT",
        startDiffSide: null,
        isOutdated: false,
        isResolved: false,
        viewerCanResolve: true,
        viewerCanUnresolve: false,
        viewerCanReply: true,
        comments: [{ id: "c2", author: { login: "bob" }, body: "Handle null case", url: "", createdAt: "", diffHunk: "" }],
      },
      {
        id: "t-1",
        path: "a.ts",
        line: 10,
        originalLine: 10,
        startLine: null,
        originalStartLine: null,
        diffSide: "RIGHT",
        startDiffSide: null,
        isOutdated: true,
        isResolved: false,
        viewerCanResolve: true,
        viewerCanUnresolve: false,
        viewerCanReply: true,
        comments: [{ id: "c1", author: { login: "carol" }, body: "Add unit test", url: "", createdAt: "", diffHunk: "" }],
      },
    ];
    const prompt = formatUnresolvedReviewThreadsPrompt({ prNumber: 99, threads });
    expect(prompt).toContain("2 unresolved review threads on PR #99");
    expect(prompt).not.toContain("Already done");
    expect(prompt.indexOf("`a.ts:10` (outdated)")).toBeLessThan(prompt.indexOf("`z.ts:20`"));
    expect(prompt).toContain("@carol: Add unit test");
    expect(prompt).toContain("@bob: Handle null case");
  });

  it("formats deterministic prompt for Ask agent to resolve conflicts", () => {
    const conflicts: GitConflictsResult = {
      repo: ".",
      operation: "rebase",
      merge: {
        head: "abc",
        mergeHead: "def",
        names: [],
        incoming: 2,
        conflicted: ["src/b.ts", "src/a.ts"],
        changedHere: [],
        fromBase: [],
        branch: "feat/sync",
        conflictCounts: { "src/a.ts": 2, "src/b.ts": 1 },
      },
      conflictFile: null,
    };
    const prompt = formatResolveConflictsPrompt({ conflicts });
    expect(prompt).toContain("Git rebase conflicts on branch `feat/sync`");
    expect(prompt.indexOf("`src/a.ts` (2 conflicts)")).toBeLessThan(prompt.indexOf("`src/b.ts` (1 conflict)"));
  });
});

describe("usePrSync & usePrCheckLog hooks", () => {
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

  it("loads PR/checks/conflicts, blocks Viewer mutations, and blocks protected force-push for Drivers", async () => {
    const { api, request } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { gitNetworkPr: 1 } };
      if (method === "pr.info") {
        return {
          ok: true,
          value: {
            sessionId: "s1",
            forge: "github",
            branch: "main",
            pr: {
              number: 42,
              title: "Phase 2 PR",
              url: "https://github.com/o/r/pull/42",
              state: "OPEN",
              isDraft: false,
              base: "main",
              head: "feat/p2",
              additions: 10,
              deletions: 2,
              mergeable: "MERGEABLE",
              mergeState: "CLEAN",
              headSha: "sha1",
              mergeQueueEnabled: false,
              mergeQueueEntry: null,
              autoMergeEnabled: false,
              requiredChecks: null,
              deployments: [],
              detailsError: null,
              reviewDecision: null,
              checks: [{ name: "ci", state: "FAILURE", url: null }],
              body: "",
              author: "dev",
            },
            prs: [],
          },
        };
      }
      if (method === "pr.checks") {
        return {
          ok: true,
          value: {
            sessionId: "s1",
            prNumber: 42,
            prUrl: "https://github.com/o/r/pull/42",
            headSha: "sha1",
            checks: [{ name: "ci", state: "FAILURE", url: null }],
            deployments: [],
            requiredChecks: null,
            summary: { total: 1, passed: 0, failed: 1, pending: 0, skipped: 0 },
          },
        };
      }
      if (method === "pr.stack") return { ok: true, value: { sessionId: "s1", github: null, graphite: { status: "not_stacked" } } };
      if (method === "git.conflicts") return { ok: true, value: { repo: ".", operation: null, merge: null, conflictFile: null } };
      if (method === "session.send") return { ok: true, value: { status: "sent", queued: false } };
      return { ok: true, value: params ?? {} };
    });

    // Viewer mode: reads succeed, writes blocked client-side
    let viewerCtrl!: PrSyncController;
    function ViewerHarness() {
      viewerCtrl = usePrSync(api, "s1", { deviceScope: "viewer" });
      return null;
    }
    await act(async () => { root.render(<ViewerHarness />); });
    expect(viewerCtrl.pr?.number).toBe(42);
    expect(viewerCtrl.canMutate).toBe(false);

    let mergeRes!: Awaited<ReturnType<PrSyncController["mergePr"]>>;
    await act(async () => { mergeRes = await viewerCtrl.mergePr(42, "squash"); });
    expect(mergeRes).toEqual({ ok: false, message: PR_SYNC_FORBIDDEN_MESSAGE, code: "forbidden" });
    expect(request).not.toHaveBeenCalledWith("pr.merge", expect.anything());

    // Driver mode: protected branch force-push refused locally, askAgentToFixChecks sends formatted prompt
    let driverCtrl!: PrSyncController;
    function DriverHarness() {
      driverCtrl = usePrSync(api, "s1", { deviceScope: "driver", defaultBranch: "main" });
      return null;
    }
    await act(async () => { root.render(<DriverHarness />); });

    let pushRes!: Awaited<ReturnType<PrSyncController["push"]>>;
    await act(async () => { pushRes = await driverCtrl.push({ branch: "main", force: true }); });
    expect(pushRes).toEqual({ ok: false, message: PROTECTED_BRANCH_FORCE_PUSH_MESSAGE, code: "forbidden" });
    expect(request).not.toHaveBeenCalledWith("git.push", expect.anything());

    let sendRes!: Awaited<ReturnType<PrSyncController["askAgentToFixChecks"]>>;
    await act(async () => {
      sendRes = await driverCtrl.askAgentToFixChecks("tab-1", { checkName: "ci", logExcerpt: "ERR! fail" });
    });
    expect(sendRes).toEqual({ sent: true, queued: false });
    expect(request).toHaveBeenCalledWith(
      "session.send",
      expect.objectContaining({
        tabId: "tab-1",
        text: expect.stringContaining("ERR! fail"),
      }),
    );
  });

  it("paginates CI check logs cleanly with usePrCheckLog", async () => {
    const { api } = makeApi(async (method, params) => {
      if (method === "pr.checkLog") {
        const offset = (params?.offsetLines as number | undefined) ?? 0;
        if (offset === 0) {
          return {
            ok: true,
            value: {
              text: "line 1\nline 2",
              lines: ["line 1", "line 2"],
              offsetLines: 0,
              returnedLines: 2,
              totalLines: 4,
              nextOffset: 2,
              truncated: true,
              upstreamTruncated: false,
            },
          };
        }
        return {
          ok: true,
          value: {
            text: "line 3\nline 4",
            lines: ["line 3", "line 4"],
            offsetLines: 2,
            returnedLines: 2,
            totalLines: 4,
            nextOffset: null,
            truncated: false,
            upstreamTruncated: false,
          },
        };
      }
      return { ok: true, value: {} };
    });

    let logCtrl!: PrCheckLogController;
    function LogHarness() {
      logCtrl = usePrCheckLog(api, "s1", "https://github.com/o/r/pull/42", { pageLines: 2 });
      return null;
    }

    await act(async () => { root.render(<LogHarness />); });
    expect(logCtrl.lines).toEqual(["line 1", "line 2"]);
    expect(logCtrl.hasMore).toBe(true);
    expect(logCtrl.totalLines).toBe(4);

    await act(async () => { await logCtrl.loadMore(); });
    expect(logCtrl.lines).toEqual(["line 1", "line 2", "line 3", "line 4"]);
    expect(logCtrl.hasMore).toBe(false);
  });
});
