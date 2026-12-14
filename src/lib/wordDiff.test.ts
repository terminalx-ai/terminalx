import { describe, expect, it } from "vitest";
import { applyDiffDecisions, diffHunks, wordDiff } from "./wordDiff";

describe("diffHunks and applyDiffDecisions", () => {
  it("groups adjacent removals and additions into reviewable hunks and applies per-change decisions", () => {
    const parts = wordDiff("pls chek teh flag --dry-run", "Please check the flag --dry-run");
    const segments = diffHunks(parts);
    const changes = segments.filter((s) => s.kind === "change");
    expect(changes.length).toBeGreaterThanOrEqual(2);

    const allIds = new Set(changes.map((c) => c.id));
    expect(applyDiffDecisions(segments, allIds)).toBe("Please check the flag --dry-run");
    expect(applyDiffDecisions(segments, new Set())).toBe("pls chek teh flag --dry-run");

    // Accept only the first change, reject the rest
    const onlyFirst = new Set([changes[0].id]);
    const partial = applyDiffDecisions(segments, onlyFirst);
    expect(partial).toContain(changes[0].added);
    expect(partial).toContain(changes[changes.length - 1].removed);
  });
});
