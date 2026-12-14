// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceRpcError, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { RemoteStatusFile } from "@terminalx/portable/workspaceGit";
import {
  EMPTY_TREE_SHA,
  MAX_COMMIT_MESSAGE_BYTES,
  partitionStatusFiles,
  useGitCommit,
  useRepoChanges,
  validateCommitInput,
  type RepoChangesState,
  type UseGitCommitResult,
} from "./use-repo-changes";
import { VIEWER_FORBIDDEN_MESSAGE } from "./workspace-rpc";

describe("git status partitioning & commit validation helpers", () => {
  it("partitions porcelain status files into staged, unstaged, untracked, and conflicted", () => {
    const files: RemoteStatusFile[] = [
      { path: "staged-only.ts", index: "M", worktree: " " },
      { path: "unstaged-only.ts", index: " ", worktree: "M" },
      { path: "both.ts", index: "M", worktree: "M" },
      { path: "new.ts", index: "?", worktree: "?" },
      { path: "conflict.ts", index: "U", worktree: "U" },
      { path: "renamed.ts", index: "R", worktree: " ", from: "old.ts" },
    ];
    const parts = partitionStatusFiles(files);
    expect(parts.staged.map((f) => f.path)).toEqual(["staged-only.ts", "both.ts", "renamed.ts"]);
    expect(parts.unstaged.map((f) => f.path)).toEqual(["unstaged-only.ts", "both.ts"]);
    expect(parts.untracked.map((f) => f.path)).toEqual(["new.ts"]);
    expect(parts.conflicted.map((f) => f.path)).toEqual(["conflict.ts"]);
  });

  it("validates commit messages, authors, and staged file requirements", () => {
    const author = { name: "Ada Lovelace", email: "ada@example.com" };
    expect(validateCommitInput("   ", author)).toEqual({ valid: false, message: "Enter a commit message." });
    expect(validateCommitInput("x".repeat(MAX_COMMIT_MESSAGE_BYTES + 1), author)).toMatchObject({ valid: false });
    expect(validateCommitInput("ok", { name: "", email: "ada@example.com" })).toMatchObject({ valid: false });
    expect(validateCommitInput("ok", { name: "Ada", email: " " })).toMatchObject({ valid: false });
    expect(validateCommitInput("ok", author, { stagedOnly: true, stagedCount: 0 })).toMatchObject({ valid: false });
    expect(validateCommitInput("ok", author, { paths: [] })).toMatchObject({ valid: false });
    expect(validateCommitInput("feat: wire RPCs", author, { stagedOnly: true, stagedCount: 2 })).toEqual({ valid: true });
  });
});

describe("useRepoChanges & useGitCommit hooks (PRO-627)", () => {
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

  function makeMockClient(overrides: Record<string, (params: Record<string, unknown>) => unknown> = {}) {
    const calls: Array<{ kind: "call" | "mutate"; method: string; params: Record<string, unknown> }> = [];
    const defaults: Record<string, (params: Record<string, unknown>) => unknown> = {
      "git.repositories": () => ({
        repositories: [
          { repo: "apps/mobile", branch: "feat/rpc", head: "head-1", remote: "origin", defaultBranch: "main" },
          { repo: "packages/portable", branch: "main", head: "head-2", remote: "origin", defaultBranch: "main" },
        ],
      }),
      "git.status": (p) => ({
        repository: true,
        repo: p.repo ?? ".",
        branch: "feat/rpc",
        head: "head-1",
        upstream: "origin/feat/rpc",
        ahead: 1,
        behind: 0,
        defaultBranch: "main",
        aheadOfBase: 2,
        dirty: true,
        operation: null,
        conflicted: [],
        files: [
          { path: "src/rpc.ts", index: "M", worktree: " " },
          { path: "src/notes.ts", index: " ", worktree: "M" },
        ],
      }),
      "git.workingChanges": (p) => ({
        repo: p.repo ?? ".",
        head: "tree-head-1",
        files: [{ path: "src/rpc.ts", status: "modified", additions: 5, deletions: 1 }],
        truncated: false,
      }),
      "git.branchBase": () => ({ head: "head-1", aheadOfBase: 2 }),
      "git.branchDiffSize": () => ({ additions: 12, deletions: 3, head: "head-1" }),
      "git.reviewRange": (p) => ({ target: p.target ?? "main", base: "tree-base", head: "tree-snap" }),
      "git.changesBetween": () => ({
        files: [{ path: "src/branch.ts", status: "added", additions: 20, deletions: 0 }],
        truncated: false,
      }),
      "git.branches": () => ({
        repo: "apps/mobile",
        branches: [
          { name: "main", current: false, remote: false },
          { name: "feat/rpc", current: true, remote: false },
        ],
        current: "feat/rpc",
        defaultBranch: "main",
      }),
      "git.log": (p) => {
        if (p.from === "parent-sha") {
          return {
            commits: [
              {
                sha: "parent-sha",
                shortSha: "parent0",
                subject: "Parent commit",
                body: "",
                author: "Ada",
                email: "ada@example.com",
                date: "2026-12-10T00:00:00Z",
                parent: null,
                tree: "tree-parent",
              },
            ],
          };
        }
        return {
          commits: [
            {
              sha: "commit-sha-1",
              shortSha: "commit1",
              subject: "Add RPC layer",
              body: "",
              author: "Ada",
              email: "ada@example.com",
              date: "2026-12-11T00:00:00Z",
              parent: "parent-sha",
              tree: "tree-commit-1",
            },
          ],
        };
      },
      "git.diff": (p) => ({ repo: p.repo, diff: "@@ -1 +1 @@\n-a\n+b\n", truncated: false }),
      "git.mediaContent": () => ({ data: "iVBORw0=", mime: "image/png" }),
      "git.stage": (p) => ({ repo: p.repo, paths: p.paths }),
      "git.unstage": (p) => ({ repo: p.repo, paths: p.paths }),
      "git.commit": (p) => ({ repo: p.repo, commit: "new-sha", branch: "feat/rpc", author: p.author }),
    };

    const dispatch = async (kind: "call" | "mutate", method: string, params: Record<string, unknown> = {}) => {
      calls.push({ kind, method, params });
      const handler = overrides[method] ?? defaults[method];
      if (!handler) throw new WorkspaceRpcError("method_not_found", `unknown ${method}`, method);
      return handler(params);
    };

    const client = {
      call: (method: string, params?: Record<string, unknown>) => dispatch("call", method, params),
      mutate: (method: string, params?: Record<string, unknown>) => dispatch("mutate", method, params),
    } as unknown as WorkspaceRpcClient;

    return { client, calls };
  }

  it("loads multi-repo working changes, switches scopes (branch & commit), and invokes read/stage RPCs", async () => {
    const { client, calls } = makeMockClient();
    let state!: RepoChangesState;

    function Harness() {
      state = useRepoChanges(client, { deviceScope: "driver" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(state.repositories).toHaveLength(2);
    expect(state.repo).toBe("apps/mobile");
    expect(state.partitions.staged.map((f) => f.path)).toEqual(["src/rpc.ts"]);
    expect(state.partitions.unstaged.map((f) => f.path)).toEqual(["src/notes.ts"]);
    expect(state.branchBase).toEqual({ head: "head-1", aheadOfBase: 2 });
    expect(state.branchDiffSize).toEqual({ additions: 12, deletions: 3, head: "head-1" });
    expect(state.capabilities.canStage).toBe(true);

    // Switch to branch scope -> calls git.reviewRange + git.changesBetween
    await act(async () => {
      state.setDiffScope({ kind: "branch", base: "main", uncommitted: true });
    });
    expect(state.baseTree).toBe("tree-base");
    expect(state.headTree).toBe("tree-snap");
    expect(state.files[0]?.path).toBe("src/branch.ts");

    // Switch to commit scope -> resolves parent's tree via git.log + git.changesBetween
    await act(async () => {
      state.setDiffScope({
        kind: "commit",
        sha: "commit-sha-1",
        parent: "parent-sha",
        tree: "tree-commit-1",
        subject: "Add RPC layer",
      });
    });
    expect(state.baseTree).toBe("tree-parent");
    expect(state.headTree).toBe("tree-commit-1");

    // Root commit (parent: null) uses EMPTY_TREE_SHA
    await act(async () => {
      state.setDiffScope({
        kind: "commit",
        sha: "root-sha",
        parent: null,
        tree: "tree-root",
        subject: "Initial commit",
      });
    });
    expect(state.baseTree).toBe(EMPTY_TREE_SHA);
    expect(state.headTree).toBe("tree-root");

    // Branches, paginated commits, diff, and media reads
    await act(async () => {
      await state.loadBranches();
      await state.loadCommits(null, 50);
      await state.loadCommits("parent-sha", 50, { append: true });
    });
    expect(state.branches).toHaveLength(2);
    expect(state.commits.map((c) => c.sha)).toEqual(["commit-sha-1", "parent-sha"]);

    expect(await state.loadDiff({ staged: true, path: "src/rpc.ts" })).toMatchObject({
      repo: "apps/mobile",
      truncated: false,
    });
    expect(await state.loadMedia("logo.png", "tree-root")).toEqual({ data: "iVBORw0=", mime: "image/png" });

    // Driver stage & unstage mutations
    await act(async () => {
      const staged = await state.stage(["src/notes.ts"]);
      expect(staged).toEqual({ repo: "apps/mobile", paths: ["src/notes.ts"] });
      const unstaged = await state.unstage(["src/rpc.ts"]);
      expect(unstaged).toEqual({ repo: "apps/mobile", paths: ["src/rpc.ts"] });
    });
    expect(calls.some((c) => c.kind === "mutate" && c.method === "git.stage")).toBe(true);
    expect(calls.some((c) => c.kind === "mutate" && c.method === "git.unstage")).toBe(true);
  });

  it("blocks stage/unstage on viewer connections with forbidden state and zero mutation calls", async () => {
    const { client, calls } = makeMockClient();
    let state!: RepoChangesState;

    function Harness() {
      state = useRepoChanges(client, { deviceScope: "viewer" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(state.capabilities).toMatchObject({ isDriver: false, canStage: false, canUnstage: false, canCommit: false });

    await act(async () => {
      expect(await state.stage(["src/notes.ts"])).toBeNull();
    });
    expect(state.isForbidden).toBe(true);
    expect(state.error).toBe(VIEWER_FORBIDDEN_MESSAGE);
    expect(calls.filter((c) => c.kind === "mutate")).toHaveLength(0);
  });

  it("submits driver commits via useGitCommit and blocks viewer commits", async () => {
    const { client, calls } = makeMockClient();
    const onCommitted = vi.fn();
    let driverCommit!: UseGitCommitResult;
    let viewerCommit!: UseGitCommitResult;

    function Harness() {
      driverCommit = useGitCommit(client, "apps/mobile", { deviceScope: "driver", onCommitted });
      viewerCommit = useGitCommit(client, "apps/mobile", { deviceScope: "viewer" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(driverCommit.canCommit).toBe(true);
    expect(viewerCommit.canCommit).toBe(false);

    // Viewer blocked locally
    await act(async () => {
      const res = await viewerCommit.commit({
        message: "feat: nope",
        author: { name: "Ada", email: "ada@example.com" },
      });
      expect(res).toMatchObject({ ok: false, code: "forbidden", isForbidden: true });
    });
    expect(calls).toHaveLength(0);

    // Invalid empty message rejected locally
    await act(async () => {
      const res = await driverCommit.commit({
        message: "   ",
        author: { name: "Ada", email: "ada@example.com" },
      });
      expect(res).toMatchObject({ ok: false, code: "invalid_params" });
    });
    expect(calls).toHaveLength(0);

    // Valid driver commit hits git.commit and invokes onCommitted
    await act(async () => {
      const res = await driverCommit.commit({
        message: "feat: wire rpc",
        author: { name: "Ada", email: "ada@example.com" },
        staged: true,
        stagedCount: 1,
      });
      expect(res).toEqual({
        ok: true,
        result: {
          repo: "apps/mobile",
          commit: "new-sha",
          branch: "feat/rpc",
          author: { name: "Ada", email: "ada@example.com" },
        },
      });
    });
    expect(onCommitted).toHaveBeenCalledTimes(1);
    expect(driverCommit.lastCommit?.commit).toBe("new-sha");
    expect(calls[0]).toMatchObject({
      kind: "mutate",
      method: "git.commit",
      params: {
        repo: "apps/mobile",
        message: "feat: wire rpc",
        author: { name: "Ada", email: "ada@example.com" },
        staged: true,
      },
    });
  });

  it("surfaces oversized wire payload errors from git reads cleanly", async () => {
    const { client } = makeMockClient({
      "git.workingChanges": () => {
        throw new WorkspaceRpcError("too_large", "response exceeds relay limit", "git.workingChanges");
      },
    });
    let state!: RepoChangesState;
    function Harness() {
      state = useRepoChanges(client, { deviceScope: "driver", transport: () => "relay" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    expect(state.isPayloadTooLarge).toBe(true);
    expect(state.error).toBe("response exceeds relay limit");
  });
});
