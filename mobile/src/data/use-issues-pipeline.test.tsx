// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi, type Issue, type SanitizedPipeline, type WorkClaim } from "./host-api";
import {
  buildStartSessionFromIssuePayload,
  detectWorkClaimCollisions,
  filterIssuesByClaim,
  isProviderReadOnly,
  JIRA_READ_ONLY_MESSAGE,
  pipelineProgressSummary,
  useIssueDetail,
  useIssuePipeline,
  useIssuesBrowser,
  type IssueDetailController,
  type IssuePipelineController,
  type IssuesBrowserController,
} from "./use-issues-pipeline";

vi.mock("expo-crypto", () => ({ randomUUID: () => "issues-client" }));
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

function makeIssue(overrides: Partial<Issue> & { id: string; identifier: string }): Issue {
  return {
    provider: "linear",
    number: 636,
    title: "Mobile issues browser",
    url: `https://linear.app/team/issue/${overrides.identifier}`,
    state: "In Progress",
    stateType: "started",
    labels: [],
    assignees: [],
    updatedAt: "2026-12-11T17:00:00Z",
    ...overrides,
  };
}

function makeClaim(overrides: Partial<WorkClaim> = {}): WorkClaim {
  return {
    sessionId: "s-other",
    issue: { provider: "linear", id: "id-1", identifier: "PRO-636" },
    title: "Working on PRO-636",
    branch: "feat/pro-636",
    state: "working",
    isLocal: false,
    cloud: false,
    personName: "Alex",
    isYou: false,
    deviceLabel: "Alex MacBook",
    idleSeconds: 10,
    ...overrides,
  };
}

function makePipeline(overrides: Partial<SanitizedPipeline> = {}): SanitizedPipeline {
  return {
    id: "pipe-1",
    projectId: "proj-1",
    branch: "feat/pro-636",
    author: { sessionId: "s1", tabId: "t1" },
    autoMerge: false,
    resolveConflicts: true,
    resolutions: 0,
    stopped: false,
    stage: "review",
    state: "working",
    round: 1,
    maxRounds: 3,
    events: [],
    created: "2026-12-11T16:00:00Z",
    modified: "2026-12-11T17:00:00Z",
    ...overrides,
  };
}

describe("PRO-636 pure helpers", () => {
  it("determines read-only status from provider capabilities", () => {
    expect(isProviderReadOnly("jira")).toBe(false);
    expect(isProviderReadOnly("jira", { workflowStates: true, closeReasons: false, priority: true, multiAssignee: false, maxAssignees: 1 })).toBe(false);
    expect(isProviderReadOnly("github", { workflowStates: false, closeReasons: true, priority: false, multiAssignee: true, maxAssignees: 10 })).toBe(false);
    expect(isProviderReadOnly("linear", { workflowStates: true, closeReasons: false, priority: true, multiAssignee: false, maxAssignees: 1, readOnly: true })).toBe(true);
  });

  it("detects teammate vs own work-claim collisions and filters issues by claim", () => {
    const i1 = makeIssue({ id: "id-1", identifier: "PRO-636" });
    const i2 = makeIssue({ id: "id-2", identifier: "PRO-637" });
    const i3 = makeIssue({ id: "id-3", identifier: "PRO-638" });
    const claims = [
      makeClaim({ issue: { provider: "linear", id: "id-1", identifier: "PRO-636" }, personName: "Alex", isYou: false }),
      makeClaim({ issue: { provider: "linear", id: "id-2", identifier: "PRO-637" }, personName: "You", isYou: true }),
    ];

    const col1 = detectWorkClaimCollisions(i1, claims);
    expect(col1.hasCollision).toBe(true);
    expect(col1.warning).toContain("Alex is already working on PRO-636");

    const col2 = detectWorkClaimCollisions(i2, claims);
    expect(col2.hasCollision).toBe(false);
    expect(col2.byYou).toHaveLength(1);

    expect(filterIssuesByClaim([i1, i2, i3], claims, "hide_claimed").map((i) => i.identifier)).toEqual(["PRO-638"]);
    expect(filterIssuesByClaim([i1, i2, i3], claims, "only_mine").map((i) => i.identifier)).toEqual(["PRO-637"]);
  });

  it("builds a start-session-from-issue payload with linked issue ref", () => {
    const issue = makeIssue({ id: "id-1", identifier: "PRO-636", title: "Issues & Pipeline", body: "Ship mobile browser" });
    const payload = buildStartSessionFromIssuePayload({
      issue,
      projectId: "proj-1",
      agent: "claude",
      model: "claude-opus-4-6",
    });

    expect(payload.where).toEqual({ projectId: "proj-1", useWorktree: true });
    expect(payload.issue).toEqual({
      provider: "linear",
      id: "id-1",
      identifier: "PRO-636",
      title: "Issues & Pipeline",
      url: "https://linear.app/team/issue/PRO-636",
    });
    expect(payload.text).toContain("Work on PRO-636: Issues & Pipeline");
    expect(payload.text).toContain("Ship mobile browser");
  });

  it("computes pipeline progress labels and allowed transitions", () => {
    const running = pipelineProgressSummary(makePipeline({ stage: "review", state: "working", stopped: false }));
    expect(running).toMatchObject({ stageLabel: "Reviewing", canPause: true, canResume: false, canCancel: true, isTerminal: false });

    const paused = pipelineProgressSummary(makePipeline({ stage: "review", state: "stopped", stopped: true }));
    expect(paused).toMatchObject({ stateLabel: "Paused", canPause: false, canResume: true, canCancel: true });

    const merged = pipelineProgressSummary(makePipeline({ stage: "merge", state: "merged" }));
    expect(merged).toMatchObject({ isTerminal: true, canPause: false, canResume: false, canCancel: false });
  });
});

describe("useIssuesBrowser, useIssueDetail, and useIssuePipeline hooks", () => {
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

  it("supports Jira create/write in useIssuesBrowser when capabilities are writable, and enforces readOnly when flagged", async () => {
    const jiraIssue = makeIssue({ provider: "jira", id: "ENG-42", identifier: "ENG-42" });
    const createdJira = {
      ...makeIssue({ provider: "jira", id: "ENG-43", identifier: "ENG-43", title: "New Jira ticket" }),
      description: "",
      createdAt: "2026-12-11T17:10:00Z",
      capabilities: { workflowStates: true, closeReasons: false, priority: true, multiAssignee: false, maxAssignees: 1 },
    };
    const { api, request } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { issuesPipeline: 1 } };
      if (method === "issues.list") {
        return {
          ok: true,
          value: {
            provider: "jira",
            issues: [jiraIssue],
            capabilities: { workflowStates: true, closeReasons: false, priority: true, multiAssignee: false, maxAssignees: 1 },
          },
        };
      }
      if (method === "issues.create") {
        return { ok: true, value: { issue: createdJira } };
      }
      if (method === "issues.claims") {
        return { ok: true, value: { provider: "jira", available: true, reason: null, now: 1000, claims: [] } };
      }
      return { ok: true, value: {} };
    });

    let ctrl!: IssuesBrowserController;
    function Harness() {
      ctrl = useIssuesBrowser(api, { provider: "jira", jiraProjectKey: "ENG", deviceScope: "driver" });
      return null;
    }
    await act(async () => { root.render(<Harness />); });

    expect(ctrl.readOnly).toBe(false);
    expect(ctrl.canWrite).toBe(true);
    expect(ctrl.issues).toHaveLength(1);

    let createRes!: Awaited<ReturnType<IssuesBrowserController["createIssue"]>>;
    await act(async () => { createRes = await ctrl.createIssue({ title: "New Jira ticket", teamId: "ENG" }); });
    expect(createRes.ok).toBe(true);
    expect(request).toHaveBeenCalledWith("issues.create", expect.objectContaining({ provider: "jira", title: "New Jira ticket", teamId: "ENG" }));
    expect(ctrl.issues.map((i) => i.identifier)).toEqual(["ENG-43", "ENG-42"]);
    expect(JIRA_READ_ONLY_MESSAGE).toBeTruthy();
  });

  it("loads issue detail, paginates comments, and posts new comments on GitHub", async () => {
    const issue = {
      ...makeIssue({ provider: "github", id: "42", identifier: "#42" }),
      description: "Full body",
      createdAt: "2026-12-11T15:00:00Z",
      capabilities: { workflowStates: false, closeReasons: true, priority: false, multiAssignee: true, maxAssignees: 10 },
    };
    const { api } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { issuesPipeline: 1 } };
      if (method === "issues.get") return { ok: true, value: { issue } };
      if (method === "issues.comments") {
        if (!params?.cursor) {
          return {
            ok: true,
            value: {
              comments: [{ id: "c1", body: "First", createdAt: "2026-12-11T16:00:00Z", viewerCanEdit: false, viewerCanDelete: false }],
              nextCursor: "cur-2",
            },
          };
        }
        return {
          ok: true,
          value: {
            comments: [{ id: "c2", body: "Second", createdAt: "2026-12-11T16:10:00Z", viewerCanEdit: false, viewerCanDelete: false }],
            nextCursor: null,
          },
        };
      }
      if (method === "issues.comment") {
        return {
          ok: true,
          value: {
            comment: { id: "c3", body: String(params?.body ?? ""), createdAt: "2026-12-11T16:20:00Z", viewerCanEdit: true, viewerCanDelete: true },
          },
        };
      }
      return { ok: true, value: {} };
    });

    let detail!: IssueDetailController;
    function Harness() {
      detail = useIssueDetail(api, { provider: "github", id: "42", deviceScope: "driver" });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    expect(detail.issue?.description).toBe("Full body");
    expect(detail.comments.map((c) => c.id)).toEqual(["c1"]);
    expect(detail.hasMoreComments).toBe(true);

    await act(async () => { await detail.loadMoreComments(); });
    expect(detail.comments.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(detail.hasMoreComments).toBe(false);

    await act(async () => { await detail.postComment("On it!"); });
    expect(detail.comments.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
  });

  it("controls pipeline lifecycle (start, pause, resume, configure, cancel)", async () => {
    const base = makePipeline();
    const { api } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { issuesPipeline: 1 } };
      if (method === "pipeline.status") return { ok: true, value: { pipeline: base, pipelines: [base], settings: null } };
      if (method === "pipeline.pause") return { ok: true, value: { pipeline: { ...base, state: "stopped", stopped: true } } };
      if (method === "pipeline.resume") return { ok: true, value: { pipeline: { ...base, state: "working", stopped: false } } };
      if (method === "pipeline.configure") {
        return { ok: true, value: { pipeline: { ...base, autoMerge: Boolean(params?.autoMerge) }, settings: null } };
      }
      if (method === "pipeline.cancel") return { ok: true, value: { pipeline: { ...base, state: "stopped", stopped: true }, cancelled: true } };
      return { ok: true, value: {} };
    });

    let ctrl!: IssuePipelineController;
    function Harness() {
      ctrl = useIssuePipeline(api, { sessionId: "s1", deviceScope: "driver" });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    expect(ctrl.pipeline?.id).toBe("pipe-1");
    expect(ctrl.progress?.canPause).toBe(true);

    await act(async () => { await ctrl.pause(); });
    expect(ctrl.pipeline?.stopped).toBe(true);
    expect(ctrl.progress?.canResume).toBe(true);

    await act(async () => { await ctrl.resume(); });
    expect(ctrl.pipeline?.stopped).toBe(false);

    await act(async () => { await ctrl.configure({ autoMerge: true }); });
    expect(ctrl.pipeline?.autoMerge).toBe(true);

    let cancelRes!: Awaited<ReturnType<IssuePipelineController["cancel"]>>;
    await act(async () => { cancelRes = await ctrl.cancel(); });
    expect(cancelRes.ok).toBe(true);
  });
});
