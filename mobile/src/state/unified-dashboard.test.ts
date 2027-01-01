import needsPersonCases from "../../../packages/portable/src/pipelineNeedsPersonCases.json";
import { describe, expect, it, vi } from "vitest";
import type { CloudWorkspaceItem } from "../cloud/api";
import type { CatalogSnapshot } from "../cloud/catalog";
import type { SessionSummary } from "../data/host-api";
import {
  buildUnifiedDashboard,
  buildUnifiedDashboardFromPool,
  classifyCloudWorkspaceLane,
  classifyHostSessionLane,
  isCloudWorkspaceStopped,
  readCloudCatalogSnapshotSafely,
  type HostSessionsInput,
} from "./unified-dashboard";
import type { HostPoolSnapshot } from "../transport/host-pool";

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    title: `Session ${overrides.id}`,
    project: "terminalx",
    worktree: `wt-${overrides.id}`,
    modified: "2026-12-11T17:00:00Z",
    tabs: [{ id: `tab-${overrides.id}`, harness: "claude", status: "idle" }],
    ...overrides,
  };
}

function makeCloudItem(
  id: string,
  state: string,
  overrides: Partial<CloudWorkspaceItem["workspace"]> = {},
  latestOperation?: CloudWorkspaceItem["latestOperation"],
): CloudWorkspaceItem {
  return {
    workspace: {
      id,
      orgId: "org-1",
      name: `Cloud ${id}`,
      provider: "terminalx-cloud",
      providerDescriptor: { label: "TerminalX Cloud" },
      state,
      lastActivityAt: Date.parse("2026-12-11T16:30:00Z"),
      you: { role: "driver", canApprove: true },
      repositories: [{ identity: "org/repo", fullName: "org/repo", primary: true }],
      ...overrides,
    },
    latestOperation: latestOperation ?? null,
  };
}

function makeCatalogSnapshot(workspaces: CloudWorkspaceItem[]): CatalogSnapshot {
  return {
    organizations: [
      {
        organization: { orgId: "org-1", name: "Acme Cloud", role: "member" },
        workspaces,
        error: null,
        loaded: true,
      },
    ],
    loading: false,
    error: null,
    refreshedAt: Date.parse("2026-12-11T17:00:00Z"),
    saved: false,
    titles: {},
    deletesOrganizations: false,
  };
}

describe("unified dashboard lane classification", () => {
  it.each(needsPersonCases)("$name: an idle session's lane follows its pipeline", ({ pipeline, needsPerson }) => {
    const session = makeSession({ id: "s-run", tabs: [{ id: "t1", harness: "claude", status: "completed" }], pipeline });
    const working = pipeline.state === "working" || pipeline.state === "waiting";
    expect(classifyHostSessionLane(session).lane).toBe(needsPerson ? "needs_you" : working ? "working" : "done");
    // An agent that asks comes first, whatever the run is at.
    expect(classifyHostSessionLane({ ...session, tabs: [{ id: "t1", harness: "claude", status: "waiting" }] }).lane).toBe("needs_you");
    // An actively running agent supersedes a stale Needs you pipeline stop.
    expect(classifyHostSessionLane({ ...session, tabs: [{ id: "t1", harness: "claude", status: "in_progress" }] }).lane).toBe("working");
    // A computer that sends no pipeline: the lane the session's own status gives.
    expect(classifyHostSessionLane({ ...session, pipeline: undefined }).lane).toBe("done");
  });

  it("names the run's state and pull request on its item", () => {
    const session = makeSession({ id: "s-ready", tabs: [{ id: "t1", harness: "claude", status: "completed" }], pipeline: { state: "readyToMerge", stage: "merge", pr: { number: 433, url: "https://github.com/orchard/api/pull/433" } } });
    const model = buildUnifiedDashboard([{ hostId: "h1", hostName: "Mac", stage: "connected", sessions: [session] }], null);
    expect(model.items[0]).toMatchObject({ lane: "needs_you", needsYou: true, statusLabel: "Ready to merge · PR #433", mark: "done", prNumber: 433 });
    expect(model.counts).toMatchObject({ needs_you: 1, done: 0 });
  });

  it("classifies paired host sessions into all 4 Agent Dashboard lanes", () => {
    const needsApproval = makeSession({
      id: "s-approval",
      rowStatus: { tabs: [{ status: "waiting", activity: "needs_permission" }] },
    });
    expect(classifyHostSessionLane(needsApproval).lane).toBe("needs_you");

    const mergeConflict = makeSession({
      id: "s-conflict",
      branch: "feat/conflict",
      rowStatus: {
        tabs: [{ status: "idle" }],
        branch: "feat/conflict",
        branchStatus: {
          branch: "feat/conflict",
          checked: true,
          pr: {
            number: 42,
            state: "OPEN",
            draft: false,
            mergeable: "CONFLICTING",
            mergeStateStatus: "DIRTY",
            checks: "SUCCESS",
            inMergeQueue: false,
          },
        },
      },
    });
    expect(classifyHostSessionLane(mergeConflict).lane).toBe("needs_you");

    const working = makeSession({
      id: "s-working",
      tabs: [{ id: "t1", harness: "codex", status: "in_progress" }],
    });
    expect(classifyHostSessionLane(working).lane).toBe("working");

    const inReviewPr = makeSession({
      id: "s-pr",
      branch: "feat/pr",
      rowStatus: {
        tabs: [{ status: "idle" }],
        branch: "feat/pr",
        branchStatus: {
          branch: "feat/pr",
          checked: true,
          headMatches: true,
          pr: {
            number: 99,
            state: "OPEN",
            draft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            checks: "SUCCESS",
            inMergeQueue: false,
          },
        },
      },
    });
    expect(classifyHostSessionLane(inReviewPr).lane).toBe("in_review");

    const manualInReview = makeSession({
      id: "s-manual-review",
      manualStatus: "in_review",
    });
    expect(classifyHostSessionLane(manualInReview).lane).toBe("in_review");

    const done = makeSession({
      id: "s-done",
      tabs: [{ id: "t1", harness: "claude", status: "completed" }],
    });
    expect(classifyHostSessionLane(done).lane).toBe("done");
  });

  it("tells a failed turn on its card and leaves it in the lane its pull request put it in", () => {
    const pr = { number: 7, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "FAILURE", inMergeQueue: false };
    const session = makeSession({ id: "failed", rowStatus: { tabs: [{ status: "completed", activity: "turn_failed" }], branch: "b", branchStatus: { branch: "b", checked: true, headMatches: true, pr } } });
    expect(classifyHostSessionLane(session)).toMatchObject({ lane: "in_review", urgency: 0, status: { id: "turn_failed", label: "Failed" } });
  });

  it("classifies cloud workspaces without waking stopped compute", () => {
    const stopped = makeCloudItem("ws-stopped", "stopped");
    const stoppedRes = classifyCloudWorkspaceLane(stopped);
    expect(stoppedRes.lane).toBe("done");
    expect(stoppedRes.isStopped).toBe(true);
    expect(isCloudWorkspaceStopped("stopped")).toBe(true);
    expect(isCloudWorkspaceStopped("suspended")).toBe(true);
    expect(isCloudWorkspaceStopped("running")).toBe(false);

    const approval = makeCloudItem("ws-approval", "running", {
      runtimeActivity: { online: true, activeTurns: 1, pendingApprovals: 2, stale: false },
    });
    expect(classifyCloudWorkspaceLane(approval)).toMatchObject({
      lane: "needs_you",
      needsYou: true,
      isStopped: false,
    });

    const working = makeCloudItem("ws-working", "running", {
      runtimeActivity: { online: true, activeTurns: 1, pendingApprovals: 0, stale: false },
    });
    expect(classifyCloudWorkspaceLane(working)).toMatchObject({
      lane: "working",
      isStopped: false,
    });

    const starting = makeCloudItem("ws-starting", "starting");
    expect(classifyCloudWorkspaceLane(starting).lane).toBe("working");

    const runningIdle = makeCloudItem("ws-idle", "running", {
      runtimeActivity: { online: true, activeTurns: 0, pendingApprovals: 0, stale: false },
    });
    expect(classifyCloudWorkspaceLane(runningIdle)).toMatchObject({
      lane: "done",
      isStopped: false,
      statusLabel: "Running · Idle",
    });
  });

  it("STRICTLY never calls wake/resume/session when reading CloudCatalog snapshots", () => {
    const stopped = makeCloudItem("ws-stopped", "stopped");
    const snapshot = makeCatalogSnapshot([stopped]);
    const fakeCatalog = {
      getSnapshot: vi.fn(() => snapshot),
      session: vi.fn(() => { throw new Error("FORBIDDEN: must not open session passively"); }),
      resume: vi.fn(() => { throw new Error("FORBIDDEN: must not resume passively"); }),
      wake: vi.fn(() => { throw new Error("FORBIDDEN: must not wake passively"); }),
    };

    const read = readCloudCatalogSnapshotSafely(fakeCatalog);
    expect(read).toBe(snapshot);
    expect(fakeCatalog.getSnapshot).toHaveBeenCalledTimes(1);
    expect(fakeCatalog.session).not.toHaveBeenCalled();
    expect(fakeCatalog.resume).not.toHaveBeenCalled();
    expect(fakeCatalog.wake).not.toHaveBeenCalled();

    const model = buildUnifiedDashboard([], read);
    expect(model.hasStoppedCloudWorkspaces).toBe(true);
    expect(model.items).toHaveLength(1);
    expect(model.items[0].origin).toMatchObject({
      kind: "cloud",
      workspaceId: "ws-stopped",
      isStopped: true,
      requiresWakeConfirmation: true,
    });
  });
});

describe("buildUnifiedDashboard grouping, filtering, and banners", () => {
  const hostSources: HostSessionsInput[] = [
    {
      hostId: "mac-1",
      hostName: "Studio MacBook",
      isForeground: true,
      stage: "connected",
      platform: "darwin",
      sessions: [
        makeSession({
          id: "s1",
          title: "Fix OAuth",
          modified: "2026-12-11T17:10:00Z",
          rowStatus: { tabs: [{ status: "waiting", activity: "needs_answer" }] },
        }),
        makeSession({
          id: "s2",
          title: "Build dashboard",
          modified: "2026-12-11T17:05:00Z",
          tabs: [{ id: "t2", harness: "claude", status: "in_progress" }],
        }),
      ],
    },
    {
      hostId: "linux-1",
      hostName: "GPU Box",
      isForeground: false,
      stage: "reconnecting",
      platform: "linux",
      headless: true,
      error: "Reconnecting over relay",
      sessions: [
        makeSession({
          id: "s3",
          title: "Train eval",
          project: "ml-bench",
          manualStatus: "in_review",
          modified: "2026-12-11T17:01:00Z",
        }),
      ],
    },
  ];

  const cloudSnapshot = makeCatalogSnapshot([
    makeCloudItem("ws-1", "stopped", { name: "Cloud Billing Fix" }),
    makeCloudItem("ws-revoked", "running", { name: "Revoked", you: { role: "none", canApprove: false } }),
  ]);

  it("merges multi-machine + cloud items into By status lanes with accurate counts", () => {
    const model = buildUnifiedDashboard(hostSources, cloudSnapshot, { groupBy: "status" });

    expect(model.counts).toEqual({
      needs_you: 1,
      working: 1,
      in_review: 1,
      done: 1,
      total: 4,
    });
    // Revoked cloud workspace excluded
    expect(model.items.some((i) => i.key.includes("ws-revoked"))).toBe(false);
    expect(model.sections.map((s) => s.lane)).toEqual(["needs_you", "working", "in_review", "done"]);
    expect(model.hostBanners).toEqual([
      {
        hostId: "linux-1",
        hostName: "GPU Box",
        stage: "reconnecting",
        isForeground: false,
        error: "Reconnecting over relay",
        sessionCount: 1,
      },
    ]);
  });

  it("supports By machine / project grouping with foreground host first and Cloud after hosts", () => {
    const model = buildUnifiedDashboard(hostSources, cloudSnapshot, { groupBy: "machine" });

    expect(model.sections.map((s) => s.key)).toEqual(["host:mac-1", "host:linux-1", "cloud:org-1"]);
    expect(model.sections[0].title).toBe("Studio MacBook");
    expect(model.sections[0].subtitle).toBe("Active machine");
    expect(model.sections[2].originKind).toBe("cloud");
    expect(model.sections[2].title).toBe("Acme Cloud");
  });

  it("filters by query, origin, and lane while keeping lane counts accurate", () => {
    const byQuery = buildUnifiedDashboard(hostSources, cloudSnapshot, { query: "billing" });
    expect(byQuery.items.map((i) => i.title)).toEqual(["Cloud Billing Fix"]);

    const hostsOnly = buildUnifiedDashboard(hostSources, cloudSnapshot, { originFilter: "hosts" });
    expect(hostsOnly.items.every((i) => i.origin.kind === "host")).toBe(true);
    expect(hostsOnly.items).toHaveLength(3);

    const laneFiltered = buildUnifiedDashboard(hostSources, cloudSnapshot, { lanes: ["needs_you"] });
    expect(laneFiltered.items).toHaveLength(1);
    expect(laneFiltered.counts.total).toBe(4);
    expect(laneFiltered.counts.working).toBe(1);
  });

  it("builds directly from a HostPoolSnapshot", () => {
    const poolSnapshot: HostPoolSnapshot = {
      foregroundHostId: "mac-1",
      appState: "active",
      idle: false,
      maxSecondaryHosts: 4,
      orderedHostIds: ["mac-1"],
      secondaryCount: 0,
      revision: 1,
      hosts: {
        "mac-1": {
          hostId: "mac-1",
          host: {
            id: "mac-1",
            label: "Mac",
            hostName: "Studio MacBook",
            publicKeyB64: "pk-1",
            endpoint: "ws://127.0.0.1:4321",
            lastConnectedAt: 1000,
            provenance: { kind: "explicit" },
          },
          role: "foreground",
          stage: "connected",
          attempt: 0,
          transport: "direct",
          sessions: hostSources[0].sessions,
          features: null,
          lastUpdatedAt: 1000,
          listed: true,
          epoch: 1,
          error: null,
          lightweight: false,
        },
      },
    };

    const model = buildUnifiedDashboardFromPool(poolSnapshot, cloudSnapshot);
    expect(model.counts.total).toBe(3);
    expect(model.hostBanners).toHaveLength(0);
  });
});
