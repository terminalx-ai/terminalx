import { expect, it } from "vitest";
import cases from "./pipelineNeedsPersonCases.json";
import trialCases from "./pipelineInTrialCases.json";
import { inTrial, isAuthorWorkStop, needsPerson, pipelineAttention, pipelineAttentionDismissKey, pipelineGroup, pipelineHeadline, pipelineListHeadline } from "./pipelineSummary";

it.each(cases)("$name: needs a person is $needsPerson", ({ pipeline, needsPerson: expected }) => {
  expect(needsPerson(pipeline)).toBe(expected);
  expect(pipelineGroup(pipeline) === "needs").toBe(expected);
});

it("covers every pipeline state, and one it does not know", () => {
  expect([...new Set(cases.map(({ pipeline }) => pipeline.state))].sort()).toEqual(["merged", "needsYou", "readyToMerge", "somethingNewer", "stopped", "waiting", "working"]);
});

it("puts only a pipeline at work or waiting under Working", () => {
  expect(["working", "waiting", "merged", "stopped", "somethingNewer"].map((state) => pipelineGroup({ state }))).toEqual(["working", "working", null, null, null]);
});

it("does not call a closed pull request Needs you in a list", () => {
  expect(pipelineListHeadline({ state: "needsYou", reason: { kind: "pullRequestClosed" } }).label).toBe("Pull request closed");
  expect(pipelineListHeadline({ state: "needsYou", reason: { kind: "conflicts" } }).label).toBe("Needs you");
});

it.each(trialCases)("$name: in Trial is $inTrial", ({ pipeline, inTrial: expected }) => {
  expect(inTrial(pipeline)).toBe(expected);
});

it("says what a run is doing about a failed check, and leaves the rest to the ordinary words", () => {
  const facts = (state: string, phase?: string, patch: object = {}) => ({ state, stage: "merge", note: "Waiting for checks on 1111111.", ciFix: { round: 2, maxRounds: 3, phase }, ...patch });
  const label = (...args: Parameters<typeof facts>) => pipelineHeadline(facts(...args)).label;
  expect(["settling", "rerun", "reading", "authorBusy", "waiting", "somethingNewer", undefined].map((phase) => label("waiting", phase)))
    .toEqual(["Waiting for checks", "Running checks again", "Fixing CI", "Waiting for the author", "Waiting for checks", "Waiting for checks", "Waiting for checks"]);
  // The author answered out of the stop: not just "Working".
  expect(label("working", "fixing", { answered: { kind: "checksFailed" } })).toBe("Fixing CI · 2 of 3");
  expect(label("working", "fixing", { ciFix: { phase: "fixing" } })).toBe("Fixing CI");
  // The fix in review, and a run at rest, say what they are.
  expect(label("working", "waiting", { stage: "review" })).toBe("In review");
  expect(["needsYou", "readyToMerge", "stopped", "merged"].map((state) => label(state, "fixing"))).toEqual(["Needs you", "Ready to merge", "Stopped", "Merged"]);
});

it("describes why a pipeline needs a person for the chat banner, and hides when no attention is needed", () => {
  expect(pipelineAttention(null)).toBeNull();
  expect(pipelineAttention({ state: "working", note: "Opening pull request." })).toBeNull();
  expect(pipelineAttention({ state: "waiting", note: "Waiting for checks." })).toBeNull();
  expect(pipelineAttention({ state: "needsYou", standby: true, note: "Standing by." })).toBeNull();
  expect(pipelineAttention({ state: "needsYou", reason: { kind: "pullRequestClosed" }, note: "Pull request #12 was closed." })).toBeNull();

  expect(pipelineAttention({
    state: "needsYou",
    stage: "merge",
    reason: { kind: "checksStalled" },
    note: "Checks have not finished after 60 minutes: cursor (check_suites #1), xcode-cloud (check_suites #2).",
    pr: { number: 2129, url: "https://github.com/acme/repo/pull/2129" },
  })).toEqual({
    label: "Needs you",
    tone: "warning",
    detail: "Checks have not finished after 60 minutes: cursor (check_suites #1), xcode-cloud (check_suites #2).",
    pr: { number: 2129, url: "https://github.com/acme/repo/pull/2129" },
  });

  expect(pipelineAttention({
    state: "needsYou",
    stage: "merge",
    reason: { kind: "checksFailed" },
    note: "Required checks failed: test.",
  })).toEqual({
    label: "Required check failed",
    tone: "failed",
    detail: "Required checks failed: test.",
  });

  expect(pipelineAttention({
    state: "readyToMerge",
    stage: "merge",
    note: "Reviewed and checks passed. Ready to merge.",
  })).toEqual({
    label: "Ready to merge",
    tone: "add",
    detail: "Reviewed and checks passed. Ready to merge.",
  });

  // Accepts legacy string reason from SanitizedPipeline as well as missing note fallbacks.
  expect(pipelineAttention({ state: "needsYou", reason: "pullRequestClosed" })).toBeNull();
  expect(pipelineAttention({ state: "needsYou", reason: { kind: "authorNotDone", detail: "Which table holds plans?" } })).toEqual({
    label: "Needs you",
    tone: "warning",
    detail: "Which table holds plans?",
  });
});

it("hides pre-merge author stops while the author tab is actively working, but keeps merge and review stops visible", () => {
  const dirty = {
    state: "needsYou",
    stage: "pullRequest",
    reason: { kind: "uncommittedChanges" },
    note: "The workspace has uncommitted changes in 1 file: factory-test-prompt.md. Commit or discard them.",
  };
  expect(isAuthorWorkStop(dirty)).toBe(true);
  expect(pipelineAttention(dirty, { authorWorking: true })).toBeNull();
  expect(pipelineAttention(dirty, { authorWorking: false })?.label).toBe("Needs you");

  const notDone = {
    state: "needsYou",
    stage: "work",
    reason: { kind: "authorNotDone", detail: "Which table?" },
  };
  expect(pipelineAttention(notDone, { authorWorking: true })).toBeNull();

  // Merge-stage and reviewer stops still require attention even while the author tab is working.
  const checksFailed = {
    state: "needsYou",
    stage: "merge",
    reason: { kind: "checksFailed" },
    note: "Required checks failed: test.",
  };
  expect(isAuthorWorkStop(checksFailed)).toBe(false);
  expect(pipelineAttention(checksFailed, { authorWorking: true })?.label).toBe("Required check failed");

  const reviewRequired = {
    state: "needsYou",
    stage: "merge",
    reason: { kind: "reviewRequired" },
    note: "Waiting for an approving review.",
  };
  expect(pipelineAttention(reviewRequired, { authorWorking: true })?.label).toBe("Needs you");

  const reviewerStopped = {
    state: "needsYou",
    stage: "review",
    reason: { kind: "sessionStopped", role: "reviewer" },
    note: "The reviewer session stopped.",
  };
  expect(isAuthorWorkStop(reviewerStopped)).toBe(false);
  expect(pipelineAttention(reviewerStopped, { authorWorking: true })?.label).toBe("Needs you");

  const ready = {
    state: "readyToMerge",
    stage: "merge",
    note: "Reviewed and checks passed. Ready to merge.",
  };
  expect(pipelineAttention(ready, { authorWorking: true })?.label).toBe("Ready to merge");
});

it("includes reason.detail in the dismissal key when note is empty so a new detail surfaces", () => {
  const first = { state: "needsYou", stage: "work", reason: { kind: "authorNotDone", detail: "Which table holds plans?" } };
  const second = { state: "needsYou", stage: "work", reason: { kind: "authorNotDone", detail: "Which column holds owners?" } };
  expect(pipelineAttentionDismissKey("pipe-1", first)).not.toBe(pipelineAttentionDismissKey("pipe-1", second));
  expect(pipelineAttentionDismissKey("pipe-1", first)).toBe(pipelineAttentionDismissKey("pipe-1", { ...first, note: "" }));
});
