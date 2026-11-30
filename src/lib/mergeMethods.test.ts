import type { PrMergeMethods } from "@terminalx/portable/workspaceGit";
import { describe, expect, it } from "vitest";
import { allowedMergeMethods, currentMergeMethod, orderedMergeMethods } from "./mergeMethods";

describe("mergeMethods ordering and repo restrictions (PRO-255)", () => {
  it("offers only Squash for a squash-only repository", () => {
    const squashOnly: PrMergeMethods = { default: "SQUASH", merge: false, squash: true, rebase: false };
    expect(allowedMergeMethods(squashOnly)).toEqual(["squash"]);
    expect(orderedMergeMethods(squashOnly)).toEqual(["squash", "rebase", "merge"]);
    expect(currentMergeMethod("https://github.com/acme/squash-only/pull/1", squashOnly)).toBe("squash");
  });

  it("places repository default first among allowed methods", () => {
    const rebaseDefault: PrMergeMethods = { default: "REBASE", merge: true, squash: true, rebase: true };
    expect(allowedMergeMethods(rebaseDefault)).toEqual(["rebase", "squash", "merge"]);
    expect(orderedMergeMethods(rebaseDefault)).toEqual(["rebase", "squash", "merge"]);
  });

  it("places disallowed methods at the end after allowed ones", () => {
    const mergeDefaultNoRebase: PrMergeMethods = { default: "MERGE", merge: true, squash: true, rebase: false };
    expect(allowedMergeMethods(mergeDefaultNoRebase)).toEqual(["merge", "squash"]);
    expect(orderedMergeMethods(mergeDefaultNoRebase)).toEqual(["merge", "squash", "rebase"]);
  });
});
