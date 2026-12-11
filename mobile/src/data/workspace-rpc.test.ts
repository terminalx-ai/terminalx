import { describe, expect, it, vi } from "vitest";
import { WorkspaceRpcError } from "@terminalx/portable/workspace";
import { RelayOuterError } from "../transport/relay-client";
import { HostRefusal } from "./host-refusal";
import {
  canExecuteMethod,
  createPhoneWorkspaceRpc,
  driverCapabilities,
  formatWorkspaceRpcError,
  hostWorkspaceRpcClient,
  isDriverOnlyMethod,
  isForbiddenError,
  isPayloadTooLargeError,
  PHONE_DRIVER_WRITE_METHODS,
  PHONE_VIEWER_READ_METHODS,
  VIEWER_FORBIDDEN_MESSAGE,
} from "./workspace-rpc";

vi.mock("expo-crypto", () => ({ randomUUID: () => "11111111-2222-3333-4444-555555555555" }));

describe("workspace-rpc scope classification & gating (PRO-627)", () => {
  it("classifies all 4 driver writes and all 12 viewer reads accurately", () => {
    expect(PHONE_DRIVER_WRITE_METHODS).toEqual([
      "git.stage",
      "git.unstage",
      "git.commit",
      "chat.promoteToAgent",
    ]);
    expect(PHONE_VIEWER_READ_METHODS).toEqual([
      "git.status",
      "git.diff",
      "git.mediaContent",
      "git.reviewRange",
      "git.changesBetween",
      "git.log",
      "git.branches",
      "git.branchBase",
      "git.branchDiffSize",
      "fs.stat",
      "fs.search",
      "fs.cancel",
    ]);

    for (const method of PHONE_DRIVER_WRITE_METHODS) {
      expect(isDriverOnlyMethod(method)).toBe(true);
      expect(canExecuteMethod(method, "driver")).toBe(true);
      expect(canExecuteMethod(method, "viewer")).toBe(false);
      expect(canExecuteMethod(method, "session")).toBe(false);
      expect(canExecuteMethod(method, null)).toBe(false);
    }

    for (const method of PHONE_VIEWER_READ_METHODS) {
      expect(isDriverOnlyMethod(method)).toBe(false);
      expect(canExecuteMethod(method, "driver")).toBe(true);
      expect(canExecuteMethod(method, "viewer")).toBe(true);
      expect(canExecuteMethod(method, "session")).toBe(true);
      expect(canExecuteMethod(method, null)).toBe(true);
    }
  });

  it("computes UI driverCapabilities flags cleanly for driver, viewer, and unknown scopes", () => {
    expect(driverCapabilities("driver")).toEqual({
      scope: "driver",
      isDriver: true,
      canStage: true,
      canUnstage: true,
      canCommit: true,
      canPromoteNotes: true,
    });
    expect(driverCapabilities("viewer")).toEqual({
      scope: "viewer",
      isDriver: false,
      canStage: false,
      canUnstage: false,
      canCommit: false,
      canPromoteNotes: false,
    });
    expect(driverCapabilities(undefined)).toEqual({
      scope: null,
      isDriver: false,
      canStage: false,
      canUnstage: false,
      canCommit: false,
      canPromoteNotes: false,
    });
  });

  it("blocks all 4 driver writes locally on viewer connections without sending frames, while allowing reads", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "git.status") {
        return {
          ok: true as const,
          value: {
            repository: true,
            repo: ".",
            branch: "main",
            head: "abc1234",
            upstream: "origin/main",
            ahead: 0,
            behind: 0,
            defaultBranch: "main",
            aheadOfBase: 0,
            dirty: false,
            operation: null,
            conflicted: [],
            files: [],
          },
        };
      }
      return { ok: true as const, value: {} };
    });

    const client = hostWorkspaceRpcClient({ request }, { sessionId: "sess-1", scope: "viewer" });
    const rpc = createPhoneWorkspaceRpc(client, { scope: "viewer" });

    expect(rpc.capabilities().isDriver).toBe(false);

    // Viewer read goes through with sessionId attached
    await expect(rpc.gitStatus(".")).resolves.toMatchObject({ repository: true, branch: "main" });
    expect(request).toHaveBeenCalledWith("git.status", { repo: ".", sessionId: "sess-1" });

    // All 3 git driver writes fail fast locally with WorkspaceRpcError("forbidden")
    await expect(rpc.gitStage({ repo: ".", paths: ["a.ts"] })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof WorkspaceRpcError &&
        err.code === "forbidden" &&
        err.message === VIEWER_FORBIDDEN_MESSAGE,
    );
    await expect(rpc.gitUnstage({ repo: ".", paths: ["a.ts"] })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      rpc.gitCommit({ repo: ".", message: "feat: x", author: { name: "Ada", email: "ada@example.com" } }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // 4th driver write (chat.promoteToAgent) returns structured forbidden result
    await expect(
      rpc.promoteToAgent({ sessionId: "sess-1", tabId: "tab-1", messageIds: ["n1"] }),
    ).resolves.toEqual({
      sent: false,
      code: "forbidden",
      message: VIEWER_FORBIDDEN_MESSAGE,
    });

    // Only the initial viewer read hit the wire
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("respects dynamic getScope() changes", async () => {
    let scope: "viewer" | "driver" = "viewer";
    const request = vi.fn(async () => ({ ok: true as const, value: { repo: ".", paths: ["a.ts"] } }));
    const client = hostWorkspaceRpcClient({ request }, { getScope: () => scope });

    await expect(client.mutate("git.stage", { repo: ".", paths: ["a.ts"] })).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(request).not.toHaveBeenCalled();

    scope = "driver";
    await expect(client.mutate("git.stage", { repo: ".", paths: ["a.ts"] })).resolves.toEqual({
      repo: ".",
      paths: ["a.ts"],
    });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("workspace-rpc full 16-method wire serialization (PRO-627)", () => {
  it("serializes requests and parses responses accurately for all 16 RPC methods", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const handlers: Record<string, (params: Record<string, unknown>) => unknown> = {
      "git.status": () => ({
        repository: true,
        repo: "apps/web",
        branch: "feat/rpc",
        head: "deadbeef",
        upstream: "origin/feat/rpc",
        ahead: 2,
        behind: 1,
        defaultBranch: "main",
        aheadOfBase: 3,
        dirty: true,
        operation: null,
        conflicted: [],
        files: [{ path: "src/app.ts", index: "M", worktree: " " }],
      }),
      "git.diff": () => ({ repo: "apps/web", diff: "diff --git a/a b/a\n+hi\n", truncated: false }),
      "git.mediaContent": () => ({ data: "iVBORw0KGgo=", mime: "image/png" }),
      "git.reviewRange": () => ({ target: "main", base: "1111111", head: "2222222" }),
      "git.changesBetween": () => ({
        repo: "apps/web",
        files: [{ path: "src/app.ts", status: "modified", additions: 10, deletions: 2 }],
        truncated: false,
      }),
      "git.log": () => ({
        repo: "apps/web",
        commits: [
          {
            sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            shortSha: "aaaaaaa",
            subject: "Add RPC wiring",
            body: "",
            author: "Ada",
            email: "ada@example.com",
            date: "2026-12-11T10:00:00Z",
            parent: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            tree: "cccccccccccccccccccccccccccccccccccccccc",
          },
        ],
      }),
      "git.branches": () => ({
        repo: "apps/web",
        branches: [
          { name: "main", current: false, remote: false, updated: "2026-12-10T00:00:00Z", author: "Ada" },
          { name: "feat/rpc", current: true, remote: false },
        ],
        current: "feat/rpc",
        defaultBranch: "main",
      }),
      "git.branchBase": () => ({ head: "deadbeef", aheadOfBase: 3 }),
      "git.branchDiffSize": () => ({ additions: 42, deletions: 7, head: "deadbeef" }),
      "git.stage": (p) => ({ repo: p.repo, paths: p.paths }),
      "git.unstage": (p) => ({ repo: p.repo, paths: p.paths }),
      "git.commit": (p) => ({
        repo: p.repo,
        commit: "fedcba9",
        branch: "feat/rpc",
        author: p.author,
      }),
      "fs.stat": () => ({
        name: "assets/logo.png",
        kind: "file",
        size: 620_000,
        modifiedMs: 1_700_000_000_000,
        version: "975e0-1-2-3",
        mediaType: "image/png",
        etag: "0123456789abcdef0123456789abcdef",
      }),
      "fs.search": (p) => ({
        searchId: p.searchId,
        hits: [{ path: "src/app.ts", line: 12, col: 4, text: "export const rpc = 1;", matches: [[13, 16]] }],
        files: 1,
        capped: false,
        cancelled: false,
      }),
      "fs.cancel": () => ({ cancelled: true }),
      "chat.promoteToAgent": () => ({ status: "sent", queued: true }),
    };

    const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return { ok: true as const, value: handlers[method]!(params) };
    });

    const client = hostWorkspaceRpcClient({ request }, { sessionId: "session-9", scope: "driver" });
    const rpc = createPhoneWorkspaceRpc(client, { scope: "driver" });

    // 1. git.status
    expect(await rpc.gitStatus("apps/web")).toMatchObject({ repository: true, repo: "apps/web", dirty: true });
    // 2. git.diff
    expect(await rpc.gitDiff({ repo: "apps/web", staged: true, path: "src/app.ts" })).toEqual({
      repo: "apps/web",
      diff: "diff --git a/a b/a\n+hi\n",
      truncated: false,
    });
    // 3. git.mediaContent
    expect(await rpc.gitMediaContent({ repo: "apps/web", path: "assets/logo.png", tree: "1111111" })).toEqual({
      data: "iVBORw0KGgo=",
      mime: "image/png",
    });
    // 4. git.reviewRange
    expect(await rpc.gitReviewRange({ repo: "apps/web", target: "main", uncommitted: true })).toEqual({
      target: "main",
      base: "1111111",
      head: "2222222",
    });
    // 5. git.changesBetween
    expect(
      await rpc.gitChangesBetween({ repo: "apps/web", base: "1111111", head: "2222222", hideWhitespace: true }),
    ).toMatchObject({ repo: "apps/web", truncated: false });
    // 6. git.log
    const log = await rpc.gitLog({ repo: "apps/web", limit: 25, from: "main..HEAD" });
    expect(log.commits).toHaveLength(1);
    // 7. git.branches
    expect(await rpc.gitBranches("apps/web")).toMatchObject({ current: "feat/rpc", defaultBranch: "main" });
    // 8. git.branchBase
    expect(await rpc.gitBranchBase("main", "apps/web")).toEqual({ head: "deadbeef", aheadOfBase: 3 });
    // 9. git.branchDiffSize
    expect(await rpc.gitBranchDiffSize("main", "apps/web")).toEqual({ additions: 42, deletions: 7, head: "deadbeef" });
    // 10. git.stage
    expect(await rpc.gitStage({ repo: "apps/web", paths: ["src/app.ts"] })).toEqual({
      repo: "apps/web",
      paths: ["src/app.ts"],
    });
    // 11. git.unstage
    expect(await rpc.gitUnstage({ repo: "apps/web", paths: ["src/app.ts"] })).toEqual({
      repo: "apps/web",
      paths: ["src/app.ts"],
    });
    // 12. git.commit
    expect(
      await rpc.gitCommit({
        repo: "apps/web",
        message: "feat: wire rpc",
        author: { name: "Ada", email: "ada@example.com" },
        staged: true,
      }),
    ).toEqual({
      repo: "apps/web",
      commit: "fedcba9",
      branch: "feat/rpc",
      author: { name: "Ada", email: "ada@example.com" },
    });
    // 13. fs.stat
    expect(await rpc.fsStat({ path: "assets/logo.png", etag: true })).toMatchObject({
      name: "assets/logo.png",
      size: 620_000,
    });
    // 14. fs.search
    const searchResult = await rpc.fsSearch({
      query: "rpc",
      wholeWord: true,
      caseSensitive: true,
      path: "src",
      maxResults: 100,
    });
    expect(searchResult.hits).toHaveLength(1);
    // 15. fs.cancel
    expect(await rpc.fsCancel("search-12345678")).toEqual({ cancelled: true });
    // 16. chat.promoteToAgent
    expect(
      await rpc.promoteToAgent({ sessionId: "session-9", tabId: "tab-1", messageIds: ["m1", "m2"] }),
    ).toEqual({ sent: true, queued: true });

    // Verify wire parameters for every single call
    expect(calls.map((c) => c.method)).toEqual([
      "git.status",
      "git.diff",
      "git.mediaContent",
      "git.reviewRange",
      "git.changesBetween",
      "git.log",
      "git.branches",
      "git.branchBase",
      "git.branchDiffSize",
      "git.stage",
      "git.unstage",
      "git.commit",
      "fs.stat",
      "fs.search",
      "fs.cancel",
      "chat.promoteToAgent",
    ]);

    // Every git.* and fs.* call gets sessionId attached; chat.promoteToAgent uses worktreeId instead
    for (const call of calls.slice(0, 15)) {
      expect(call.params.sessionId).toBe("session-9");
    }
    expect(calls[1]!.params).toEqual({ sessionId: "session-9", repo: "apps/web", staged: true, path: "src/app.ts" });
    expect(calls[5]!.params).toEqual({ sessionId: "session-9", repo: "apps/web", limit: 25, from: "main..HEAD" });
    expect(calls[15]!.params).toEqual({ worktreeId: "session-9", tabId: "tab-1", messageIds: ["m1", "m2"] });
  });
});

describe("workspace-rpc error & oversized wire payload handling (PRO-627)", () => {
  it("detects and formats oversized payload errors across Relay 4413, too_large RPC codes, and transport limits", () => {
    const relay4413 = new RelayOuterError(4413, "message exceeds maxPayloadLength");
    expect(isPayloadTooLargeError(relay4413)).toBe(true);
    const relayFormatted = formatWorkspaceRpcError(relay4413, { transport: "relay", fragmented: false });
    expect(relayFormatted).toMatchObject({
      code: "too_large",
      isPayloadTooLarge: true,
      isForbidden: false,
    });
    expect(relayFormatted.message).toMatch(/1\.0 MB Relay/);

    const fragmentedFormatted = formatWorkspaceRpcError(relay4413, { transport: "relay", fragmented: true });
    expect(fragmentedFormatted.message).toMatch(/10\.5 MB|10\.0 MB|transport/);

    const rpcTooLarge = new WorkspaceRpcError("too_large", "files over 33554432 bytes cannot be read remotely", "fs.read");
    expect(isPayloadTooLargeError(rpcTooLarge)).toBe(true);
    expect(formatWorkspaceRpcError(rpcTooLarge)).toMatchObject({
      code: "too_large",
      isPayloadTooLarge: true,
      message: "files over 33554432 bytes cannot be read remotely",
    });

    const hostRefusalTooLarge = new HostRefusal("oversized", "payload_too_large");
    expect(isPayloadTooLargeError(hostRefusalTooLarge)).toBe(true);
  });

  it("normalizes Relay 4413 throws in hostWorkspaceRpcClient to WorkspaceRpcError('too_large')", async () => {
    const request = vi.fn(async () => {
      throw new RelayOuterError(4413, "frame too big");
    });
    const client = hostWorkspaceRpcClient({ request, transport: () => "relay" });

    await expect(client.call("git.diff", { repo: "." })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof WorkspaceRpcError &&
        err.code === "too_large" &&
        err.method === "git.diff",
    );
  });

  it("preserves host refusal codes and identifies forbidden errors", async () => {
    const request = vi.fn(async () => ({
      ok: false as const,
      refusal: { code: "ambiguous_repository", message: "choose a repository" },
    }));
    const client = hostWorkspaceRpcClient({ request });

    let caught: unknown;
    try {
      await client.call("git.status");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WorkspaceRpcError);
    expect(formatWorkspaceRpcError(caught)).toMatchObject({
      code: "ambiguous_repository",
      message: "This workspace has several repositories. Choose one first.",
      isForbidden: false,
      isPayloadTooLarge: false,
    });

    const forbidden = new WorkspaceRpcError("forbidden", "Method 'git.commit' is not available", "git.commit");
    expect(isForbiddenError(forbidden)).toBe(true);
    expect(formatWorkspaceRpcError(forbidden)).toMatchObject({
      code: "forbidden",
      isForbidden: true,
      message: VIEWER_FORBIDDEN_MESSAGE,
    });
  });
});
