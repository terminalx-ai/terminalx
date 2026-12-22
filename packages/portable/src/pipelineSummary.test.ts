import { expect, it } from "vitest";
import cases from "./pipelineNeedsPersonCases.json";
import { needsPerson, pipelineGroup, pipelineListHeadline } from "./pipelineSummary";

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
