import { expect, it } from "vitest";
import cases from "./pipelineNeedsPersonCases.json";
import trialCases from "./pipelineInTrialCases.json";
import { inTrial, needsPerson, pipelineGroup, pipelineHeadline, pipelineListHeadline } from "./pipelineSummary";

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
    .toEqual(["Waiting for checks", "Running checks again", "Fixing CI · 2 of 3", "Waiting for the author", "Waiting for checks", "Waiting for checks", "Waiting for checks"]);
  // The author answered out of the stop: not just "Working".
  expect(label("working", "fixing", { answered: { kind: "checksFailed" } })).toBe("Fixing CI · 2 of 3");
  expect(label("working", "fixing", { ciFix: { phase: "fixing" } })).toBe("Fixing CI");
  // The fix in review, and a run at rest, say what they are.
  expect(label("working", "waiting", { stage: "review" })).toBe("In review");
  expect(["needsYou", "readyToMerge", "stopped", "merged"].map((state) => label(state, "fixing"))).toEqual(["Needs you", "Ready to merge", "Stopped", "Merged"]);
});
