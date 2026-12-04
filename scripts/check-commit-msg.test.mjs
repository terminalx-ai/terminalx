// @vitest-environment node
import { describe, expect, it } from "vitest";
import { validateCommitMessage } from "./check-commit-msg.mjs";

describe("commit message linter", () => {
  it("accepts imperative subject with prose body and no trailers", () => {
    expect(
      validateCommitMessage("Close a turn once, not once per closer\n\nAvoids duplicate turn_completed events.\n"),
    ).toEqual([]);
  });

  it("rejects type prefixes, trailing periods, and trailers", () => {
    const errs = validateCommitMessage(
      "fix(agents): close turn once.\n\nCo-Authored-By: Bot <bot@example.com>\nGenerated with Claude Code\n",
    );
    expect(errs).toHaveLength(4);
  });

  it("allows git merge commits", () => {
    expect(validateCommitMessage("Merge pull request #1752 from org/branch\n")).toEqual([]);
  });
});
