import { describe, expect, it } from "vitest";
import type { GraphiteStackInfo, PullRequest } from "@/lib/api";
import { buildGraphitePrStack } from "./graphiteStack";

function samplePr(number: number, head: string, base: string, title: string): PullRequest {
  return {
    number,
    title,
    url: `https://github.com/acme/app/pull/${number}`,
    state: "OPEN",
    isDraft: false,
    base,
    head,
    headSha: `${number}abcdef1234567890`,
    body: "",
    additions: 10,
    deletions: 2,
    checks: [],
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    reviewDecision: "",
    author: "alice",
  };
}

describe("buildGraphitePrStack (PRO-259)", () => {
  it("preserves gt state bottom-to-top order, restack flags, and enriches with PR metadata", () => {
    const gtStack: GraphiteStackInfo = {
      rootBase: "main",
      currentBranch: "feat/auth-2",
      currentParent: "feat/auth-1",
      stackUrl: "https://app.graphite.dev/github/pr/acme/app",
      branches: [
        { name: "feat/auth-1", parent: "main", needsRestack: false, isCurrent: false },
        { name: "feat/auth-2", parent: "feat/auth-1", needsRestack: true, isCurrent: true },
        { name: "feat/auth-3", parent: "feat/auth-2", needsRestack: true, isCurrent: false },
      ],
    };

    const stack = buildGraphitePrStack(
      gtStack,
      [
        samplePr(779, "feat/auth-1", "main", "Add token store"),
        samplePr(784, "feat/auth-2", "feat/auth-1", "Wire middleware"),
        samplePr(785, "feat/auth-3", "feat/auth-2", "Add UI"),
      ],
      null,
    );

    expect(stack).not.toBeNull();
    expect(stack!.source).toBe("graphite");
    expect(stack!.rootBase).toBe("main");
    expect(stack!.currentNumber).toBe(784);
    expect(stack!.nextOpenNumber).toBe(785);
    expect(stack!.stackUrl).toBe("https://app.graphite.dev/github/pr/acme/app/784");
    expect(stack!.items.map((item) => item.number)).toEqual([779, 784, 785]);
    expect(stack!.items[0].blockedBy).toBeNull();
    expect(stack!.items[1].blockedBy).toBe(779);
    expect(stack!.items[1].needsRebase).toBe(true);
    expect(stack!.items[1].isCurrent).toBe(true);
    expect(stack!.items[2].blockedBy).toBe(784);
  });

  it("returns null for single-branch non-stacked gt state", () => {
    const gtStack: GraphiteStackInfo = {
      rootBase: "main",
      currentBranch: "feat/single",
      currentParent: "main",
      branches: [{ name: "feat/single", parent: "main", needsRestack: false, isCurrent: true }],
    };
    expect(buildGraphitePrStack(gtStack, [], null)).toBeNull();
  });
});
