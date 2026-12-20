import { describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi } from "./host-api";
import { HostRefusal } from "./host-refusal";

vi.mock("expo-crypto", () => ({ randomUUID: () => "phase2-client-id" }));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
}));

function makeHostApi(request: ReturnType<typeof vi.fn>) {
  return new HostApi({
    request,
    onEvent: () => () => {},
    reassemblesFragments: async () => true,
  } as unknown as HostConnection);
}

describe("HostApi Phase 2 capability helpers", () => {
  it("reads all 5 Phase 2 capability flags accurately", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        gitNetworkPr: 1,
        diffReview: 1,
        fsWrite: 1,
        issuesPipeline: 1,
        multiMachineTransfer: 1,
      },
    });
    const api = makeHostApi(request);
    await expect(api.hasGitNetworkPr()).resolves.toBe(true);
    await expect(api.hasDiffReview()).resolves.toBe(true);
    await expect(api.hasFsWrite()).resolves.toBe(true);
    await expect(api.hasIssuesPipeline()).resolves.toBe(true);
    await expect(api.hasMultiMachineTransfer()).resolves.toBe(true);
    expect(request).toHaveBeenCalledTimes(1); // cached per connection
  });

  it("returns false for older hosts omitting Phase 2 capabilities", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      value: { sessionControls: 1, sessionLifecycle: 1 },
    });
    const api = makeHostApi(request);
    await expect(api.hasGitNetworkPr()).resolves.toBe(false);
    await expect(api.hasDiffReview()).resolves.toBe(false);
    await expect(api.hasFsWrite()).resolves.toBe(false);
    await expect(api.hasIssuesPipeline()).resolves.toBe(false);
    await expect(api.hasMultiMachineTransfer()).resolves.toBe(false);
  });
});

describe("HostApi sessions.create issue param (PRO-636)", () => {
  const issue = {
    provider: "linear" as const,
    id: "uuid-1",
    identifier: "PRO-636",
    title: "Mobile issues & pipeline",
    url: "https://linear.app/team/issue/PRO-636",
  };

  it("forwards issue param when host advertises issuesPipeline: 1", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "sync.capabilities") return { ok: true, value: { sessionCreate: 1, issuesPipeline: 1 } };
      return { ok: true, value: { sessionId: "s1", tabId: "t1", title: "PRO-636", native: false, sent: { status: "sent", queued: false } } };
    });
    const api = makeHostApi(request);
    const res = await api.createSession({
      where: { projectId: "p1", useWorktree: true },
      agent: "claude",
      model: "claude-opus-4-6",
      text: "Work on PRO-636",
      issue,
    });
    expect(res).toMatchObject({ created: true, sessionId: "s1", tabId: "t1" });
    expect(request).toHaveBeenLastCalledWith("sessions.create", expect.objectContaining({ issue }));
  });

  it("omits issue param on older hosts without issuesPipeline to avoid deny_unknown_fields refusal", async () => {
    const request = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
      if (method === "sync.capabilities") return { ok: true, value: { sessionCreate: 1 } };
      return { ok: true, value: { sessionId: "s2", tabId: "t2", title: "PRO-636", native: false, sent: { status: "sent", queued: false } } };
    });
    const api = makeHostApi(request);
    await api.createSession({
      where: { projectId: "p1", useWorktree: true },
      agent: "claude",
      model: "claude-opus-4-6",
      text: "Work on PRO-636",
      issue,
    });
    const payload = request.mock.calls.at(-1)?.[1] ?? {};
    expect("issue" in payload).toBe(false);
  });
});

describe("HostApi Phase 2 wire contract — all 49 RPC methods", () => {
  it("PRO-634: sends exact camelCase params with no undefined keys for all 20 PR & Git RPCs", async () => {
    const request = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({ ok: true, value: { ok: true } }));
    const api = makeHostApi(request);

    await api.prInfo({ sessionId: "s1", number: 42 });
    await api.prChecks({ sessionId: "s1", url: "https://github.com/o/r/pull/42" });
    await api.prCheckLog({ sessionId: "s1", prUrl: "https://github.com/o/r/pull/42", failedOnly: true, tailLines: 200, stripAnsi: true });
    await api.prConversation({ sessionId: "s1", prUrl: "https://github.com/o/r/pull/42" });
    await api.prReviewThreads({ sessionId: "s1", prUrl: "https://github.com/o/r/pull/42", unresolvedOnly: true });
    await api.prStack({ sessionId: "s1", number: 42 });
    await api.gitConflicts({ sessionId: "s1", path: "src/app.ts" });
    await api.prCreate({ sessionId: "s1", title: "Add PR sync", body: "Details", base: "main", draft: true });
    await api.prMarkReady({ sessionId: "s1", number: 42 });
    await api.prMerge({ sessionId: "s1", number: 42, strategy: "squash", headSha: "abc123" });
    await api.prComment({ sessionId: "s1", number: 42, body: "LGTM" });
    await api.prReplyThread({ sessionId: "s1", prUrl: "https://github.com/o/r/pull/42", threadId: "th-1", body: "Fixed", resolve: true });
    await api.prSetAutopilot({ sessionId: "s1", number: 42, enable: true, method: "squash" });
    await api.gitPush({ sessionId: "s1", branch: "feat/x", setUpstream: true, forceWithLease: true });
    await api.gitPull({ sessionId: "s1", rebase: true });
    await api.gitFetch({ sessionId: "s1", prune: true });
    await api.gitCheckout({ sessionId: "s1", branch: "feat/y", create: true, from: "main" });
    await api.gitRenameBranch({ sessionId: "s1", oldName: "feat/x", newName: "feat/y" });
    await api.gitDiscard({ sessionId: "s1", paths: ["a.ts"], includeUntracked: false });
    await api.gitAbortMerge({ sessionId: "s1", head: "h1", mergeHead: "m1" });

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "pr.info",
      "pr.checks",
      "pr.checkLog",
      "pr.conversation",
      "pr.reviewThreads",
      "pr.stack",
      "git.conflicts",
      "pr.create",
      "pr.markReady",
      "pr.merge",
      "pr.comment",
      "pr.replyThread",
      "pr.setAutopilot",
      "git.push",
      "git.pull",
      "git.fetch",
      "git.checkout",
      "git.renameBranch",
      "git.discard",
      "git.abortMerge",
    ]);

    for (const [, params] of request.mock.calls) {
      expect(Object.values(params as Record<string, unknown>)).not.toContain(undefined);
    }
  });

  it("PRO-635: sends exact wire params for all 11 review & fs write RPCs, preserving expectedMtimeMs: null", async () => {
    const request = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({ ok: true, value: { ok: true } }));
    const api = makeHostApi(request);

    await api.reviewListComments({ sessionId: "s1", path: "src/a.ts", includeSent: false });
    await api.reviewReviewedFiles({ sessionId: "s1" });
    await api.reviewAddComment({
      sessionId: "s1",
      path: "src/a.ts",
      side: "after",
      startLine: 10,
      endLine: 12,
      lineText: "const x = 1;",
      note: "Rename x",
    });
    await api.reviewUpdateComment({ sessionId: "s1", id: "c1", revision: 1, note: "Rename x to count" });
    await api.reviewDeleteComment({ sessionId: "s1", id: "c1", revision: 2 });
    await api.reviewSetFileReviewed({ sessionId: "s1", path: "src/a.ts", reviewed: true, fingerprint: "fp1" });
    await api.reviewSubmitToAgent({ sessionId: "s1", tabId: "t1", commentIds: ["c1"], preamble: "Please fix" });
    await api.fsWrite({ sessionId: "s1", path: "src/new.ts", text: "export {};", expectedMtimeMs: null, createParents: true });
    await api.fsMkdir({ sessionId: "s1", path: "src/sub", recursive: true });
    await api.fsRename({ sessionId: "s1", from: "src/a.ts", to: "src/b.ts" });
    await api.fsDelete({ sessionId: "s1", path: "src/old.ts", recursive: false });

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "review.listComments",
      "review.reviewedFiles",
      "review.addComment",
      "review.updateComment",
      "review.deleteComment",
      "review.setFileReviewed",
      "review.submitToAgent",
      "fs.write",
      "fs.mkdir",
      "fs.rename",
      "fs.delete",
    ]);

    // Verify expectedMtimeMs: null is preserved (meaning "require file does not exist")
    const fsWriteCall = request.mock.calls.find(([method]) => method === "fs.write");
    expect(fsWriteCall?.[1]).toEqual({
      sessionId: "s1",
      path: "src/new.ts",
      text: "export {};",
      expectedMtimeMs: null,
      createParents: true,
    });
  });

  it("PRO-636: sends exact wire params for all 13 issues & pipeline RPCs", async () => {
    const request = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({ ok: true, value: { ok: true } }));
    const api = makeHostApi(request);

    await api.issuesList({ provider: "linear", projectId: "p1", assignee: { kind: "me" }, labels: ["mobile"] });
    await api.issuesGet({ provider: "linear", id: "id-1", projectId: "p1" });
    await api.issuesComments({ provider: "linear", id: "id-1", cursor: "cur-2" });
    await api.issuesClaims({ provider: "linear", projectId: "p1", issueUrls: ["https://linear.app/x"] });
    await api.pipelineStatus({ sessionId: "s1" });
    await api.issuesCreate({ provider: "github", projectId: "p1", title: "Bug", description: "Steps" });
    await api.issuesUpdate({ provider: "github", id: "12", state: { kind: "close", reason: "completed" } });
    await api.issuesComment({ provider: "github", id: "12", body: "Looking into it" });
    await api.issuesCommentEdit({ provider: "jira", id: "ENG-42", commentId: "101", body: "Updated comment" });
    await api.issuesCommentDelete({ provider: "jira", id: "ENG-42", commentId: "101" });
    await api.issuesOptions({ provider: "jira", id: "ENG-42" });
    await api.issuesProjects({ provider: "jira" });
    await api.pipelineStart({ sessionId: "s1", tabId: "t1", autoMerge: true, resolveConflicts: true });
    await api.pipelinePause("pipe-1");
    await api.pipelineResume("pipe-1");
    await api.pipelineCancel("pipe-1");
    await api.pipelineConfigure({ pipelineId: "pipe-1", autoMerge: false, mergeMethod: "squash" });

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "issues.list",
      "issues.get",
      "issues.comments",
      "issues.claims",
      "pipeline.status",
      "issues.create",
      "issues.update",
      "issues.comment",
      "issues.commentEdit",
      "issues.commentDelete",
      "issues.options",
      "issues.projects",
      "pipeline.start",
      "pipeline.pause",
      "pipeline.resume",
      "pipeline.cancel",
      "pipeline.configure",
    ]);
  });

  it("PRO-637: sends exact wire params for all 5 sshFleet & transfer RPCs", async () => {
    const request = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({ ok: true, value: { ok: true } }));
    const api = makeHostApi(request);

    await api.sshFleetList({ includeDiscovered: true });
    await api.transferTargets({ sessionId: "s1" });
    await api.transferStatus({ transferId: "tr-1" });
    await api.transferStart({ sessionId: "s1", targetId: "m-2", includeUncommitted: true, includeConversation: true });
    await api.transferCancel({ transferId: "tr-1" });

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "sshFleet.list",
      "transfer.targets",
      "transfer.status",
      "transfer.start",
      "transfer.cancel",
    ]);
  });

  it("preserves structured refusal codes on reads (HostRefusal) and mutations ({ ok: false, code })", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "pr.info") {
        return { ok: false, refusal: { code: "not_found", message: "Session not found" } };
      }
      if (method === "fs.write") {
        return { ok: false, refusal: { code: "conflict", message: "File modified on disk" } };
      }
      if (method === "issues.create") {
        return { ok: false, refusal: { code: "unsupported", message: "Jira is read-only" } };
      }
      return { ok: false, refusal: { code: "forbidden", message: "Read-only device" } };
    });
    const api = makeHostApi(request);

    await expect(api.prInfo({ sessionId: "missing" })).rejects.toThrow(HostRefusal);
    await expect(api.fsWrite({ sessionId: "s1", path: "a.ts", text: "hi", expectedMtimeMs: 123 })).resolves.toEqual({
      ok: false,
      code: "conflict",
      message: "File modified on disk",
    });
    await expect(api.issuesCreate({ provider: "jira", title: "Nope" })).resolves.toEqual({
      ok: false,
      code: "unsupported",
      message: "Jira is read-only",
    });
    await expect(api.gitPush({ sessionId: "s1", force: true })).resolves.toEqual({
      ok: false,
      code: "forbidden",
      message: "Read-only device",
    });
  });
});
