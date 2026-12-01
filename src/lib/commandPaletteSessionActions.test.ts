import { describe, expect, it } from "vitest";
import { deriveSessionActionState } from "./commandPaletteSessionActions";
import type { BranchSnapshot } from "@/lib/branchStep";
import type { Project, SessionEntry } from "@/types/session";

const gitProject: Project = { path: "/code/app", name: "App", kind: "git" };
const folderProject: Project = { path: "/notes", name: "Notes", kind: "folder" };

const baseSession = (extra: Partial<SessionEntry> = {}): SessionEntry => ({
  id: "s1",
  projectPath: "/code/app",
  cwd: "/code/app",
  branch: "feat/palette",
  worktreeRemoved: false,
  title: "Add palette actions",
  created: "2026-11-01T00:00:00Z",
  modified: "2026-11-10T00:00:00Z",
  archived: false,
  pinned: false,
  tabs: [],
  ...extra,
});

const baseSnap = (extra: Partial<BranchSnapshot> = {}): BranchSnapshot => ({
  revision: 1,
  sessionId: "s1",
  cwd: "/code/app",
  branch: "feat/palette",
  head: "abc",
  base: "main",
  mergeMethod: "squash",
  state: "noPr",
  actions: ["createPr"],
  pr: null,
  behindUpstream: false,
  ...extra,
});

describe("command palette session action gating (PRO-201)", () => {
  it("shows Create PR and hides Merge PR / Open PR / Mark ready / Fix checks when no PR exists", () => {
    const state = deriveSessionActionState({
      session: baseSession(),
      project: gitProject,
      facts: { tabs: [], branch: "feat/palette", branchStatus: { branch: "feat/palette", checked: true, pr: null }, work: "uncommitted" },
      branchSnapshot: baseSnap({ state: "uncommitted", actions: ["commitPush", "createPr"], pr: null }),
    });

    expect(state.showChanges).toBe(true);
    expect(state.commit).toBe(true);
    expect(state.createPr).toBe(true);
    expect(state.openPr).toBeNull();
    expect(state.mergePr).toBeNull();
    expect(state.markReady).toBeNull();
    expect(state.fixFailingChecks).toBeNull();
    expect(state.linkIssue).toBe(true);
    expect(state.copyLink).toBe(true);
    expect(state.archiveSession).toBe(true);
  });

  it("shows Open PR and Mark ready for review (and hides Create PR and Merge PR) for a draft PR", () => {
    const state = deriveSessionActionState({
      session: baseSession(),
      project: gitProject,
      facts: {
        tabs: [],
        branch: "feat/palette",
        work: "none",
        branchStatus: {
          branch: "feat/palette",
          checked: true,
          headMatches: true,
          pr: { number: 780, state: "OPEN", draft: true, mergeable: "MERGEABLE", mergeStateStatus: "DRAFT", checks: "SUCCESS", inMergeQueue: false },
        },
      },
      branchSnapshot: baseSnap({
        state: "draft",
        actions: ["markReady"],
        pr: { number: 780, url: "https://github.com/acme/app/pull/780", headSha: "abc", state: "OPEN" },
      }),
    });

    expect(state.createPr).toBe(false);
    expect(state.commit).toBe(false);
    expect(state.openPr).toEqual({ number: 780, url: "https://github.com/acme/app/pull/780" });
    expect(state.markReady).toEqual({ number: 780, url: "https://github.com/acme/app/pull/780" });
    expect(state.mergePr).toBeNull();
    expect(state.fixFailingChecks).toBeNull();
  });

  it("shows Fix failing checks with failing count and Open PR (and hides Merge PR) when checks fail", () => {
    const state = deriveSessionActionState({
      session: baseSession(),
      project: gitProject,
      facts: {
        tabs: [],
        branch: "feat/palette",
        work: "none",
        branchStatus: {
          branch: "feat/palette",
          checked: true,
          headMatches: true,
          pr: { number: 781, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE", checks: "FAILURE", inMergeQueue: false },
        },
      },
      branchSnapshot: baseSnap({
        state: "checksFailing",
        actions: ["fixChecks"],
        pr: {
          number: 781,
          url: "https://github.com/acme/app/pull/781",
          headSha: "abc",
          state: "OPEN",
          checks: [
            { name: "vitest", state: "failure", url: "https://github.com/acme/app/runs/1" },
            { name: "clippy", state: "failure", url: "https://github.com/acme/app/runs/2" },
            { name: "lint", state: "success", url: "https://github.com/acme/app/runs/3" },
          ],
        },
      }),
    });

    expect(state.createPr).toBe(false);
    expect(state.openPr).toEqual({ number: 781, url: "https://github.com/acme/app/pull/781" });
    expect(state.fixFailingChecks).toEqual({ number: 781, failingCount: 2, url: "https://github.com/acme/app/pull/781" });
    expect(state.mergePr).toBeNull();
    expect(state.markReady).toBeNull();
  });

  it("shows Merge PR and Open PR (and hides Create PR and Mark ready) when PR is ready to merge", () => {
    const state = deriveSessionActionState({
      session: baseSession(),
      project: gitProject,
      facts: {
        tabs: [],
        branch: "feat/palette",
        work: "none",
        branchStatus: {
          branch: "feat/palette",
          checked: true,
          headMatches: true,
          pr: { number: 782, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false },
        },
      },
      branchSnapshot: baseSnap({
        state: "ready",
        actions: ["merge"],
        pr: { number: 782, url: "https://github.com/acme/app/pull/782", headSha: "abc", state: "OPEN" },
      }),
    });

    expect(state.createPr).toBe(false);
    expect(state.openPr).toEqual({ number: 782, url: "https://github.com/acme/app/pull/782" });
    expect(state.mergePr).toEqual({ number: 782, url: "https://github.com/acme/app/pull/782" });
    expect(state.markReady).toBeNull();
    expect(state.fixFailingChecks).toBeNull();
  });

  it("hides Merge PR while checks are pending or review is required", () => {
    const state = deriveSessionActionState({
      session: baseSession(),
      project: gitProject,
      facts: {
        tabs: [],
        branch: "feat/palette",
        work: "none",
        branchStatus: {
          branch: "feat/palette",
          checked: true,
          headMatches: true,
          pr: { number: 783, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", checks: "PENDING", inMergeQueue: false },
        },
      },
      branchSnapshot: baseSnap({
        state: "checksPending",
        actions: [],
        pr: { number: 783, url: "https://github.com/acme/app/pull/783", headSha: "abc", state: "OPEN" },
      }),
    });

    expect(state.createPr).toBe(false);
    expect(state.openPr).toEqual({ number: 783, url: "https://github.com/acme/app/pull/783" });
    expect(state.mergePr).toBeNull();
    expect(state.markReady).toBeNull();
    expect(state.fixFailingChecks).toBeNull();
  });

  it("shows only Open PR for a merged PR with matching head, and allows Create PR after new commits", () => {
    const mergedClean = deriveSessionActionState({
      session: baseSession(),
      project: gitProject,
      facts: {
        tabs: [],
        branch: "feat/palette",
        work: "none",
        branchStatus: {
          branch: "feat/palette",
          checked: true,
          headMatches: true,
          pr: { number: 770, state: "MERGED", draft: false, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", checks: null, inMergeQueue: false },
        },
      },
    });
    expect(mergedClean.openPr).toEqual({ number: 770, url: null });
    expect(mergedClean.createPr).toBe(false);
    expect(mergedClean.mergePr).toBeNull();

    const mergedWithNewCommits = deriveSessionActionState({
      session: baseSession(),
      project: gitProject,
      facts: {
        tabs: [],
        branch: "feat/palette",
        work: "committed",
        branchStatus: {
          branch: "feat/palette",
          checked: true,
          headMatches: false,
          pr: { number: 770, state: "MERGED", draft: false, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", checks: null, inMergeQueue: false },
        },
      },
    });
    expect(mergedWithNewCommits.createPr).toBe(true);
    expect(mergedWithNewCommits.mergePr).toBeNull();
  });

  it("hides git/PR entries for folder projects and quick chats, and respects issue/privacy/archive state", () => {
    const folderState = deriveSessionActionState({
      session: baseSession({ projectPath: "/notes", cwd: "/notes", issue: { provider: "github", id: "1", identifier: "#12", title: "T", url: "https://github.com/a/b/issues/12" }, archived: true }),
      project: folderProject,
      privacyEnabled: true,
    });
    expect(folderState.isGitRepo).toBe(false);
    expect(folderState.showChanges).toBe(false);
    expect(folderState.commit).toBe(false);
    expect(folderState.createPr).toBe(false);
    expect(folderState.linkIssue).toBe(false);
    expect(folderState.copyLink).toBe(false);
    expect(folderState.archiveSession).toBe(false);

    const quickState = deriveSessionActionState({
      session: baseSession({ kind: "quick" }),
      project: null,
    });
    expect(quickState.isGitRepo).toBe(false);
    expect(quickState.linkIssue).toBe(false);
    expect(quickState.showChanges).toBe(false);
  });
});
