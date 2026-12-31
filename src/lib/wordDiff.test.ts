import { describe, expect, it } from "vitest";
import { applyDiffDecisions, changeCount, diffHunks, wordDiff, wordTokens, type WordDiffPart } from "./wordDiff";

/** Exact O(N·M) LCS length used as a mathematical oracle for minimal edit distance. */
function referenceLcsLength(a: readonly string[], b: readonly string[]): number {
  const n = a.length;
  const m = b.length;
  const prev = new Uint16Array(m + 1);
  const curr = new Uint16Array(m + 1);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      curr[j] = a[i] === b[j] ? prev[j + 1] + 1 : Math.max(prev[j], curr[j + 1]);
    }
    prev.set(curr);
    curr.fill(0);
  }
  return prev[0];
}

function assertValidDiff(before: string, after: string, parts: WordDiffPart[], expectedLcs?: number) {
  const reconstructedBefore = parts.filter((p) => p.kind !== "add").map((p) => p.text).join("");
  const reconstructedAfter = parts.filter((p) => p.kind !== "remove").map((p) => p.text).join("");
  expect(reconstructedBefore).toBe(before);
  expect(reconstructedAfter).toBe(after);

  for (let i = 0; i < parts.length; i++) {
    expect(parts[i].text.length).toBeGreaterThan(0);
    if (i > 0) {
      // Adjacent parts must never share a kind, and removals must always precede additions within a change.
      expect(parts[i].kind).not.toBe(parts[i - 1].kind);
      expect(parts[i - 1].kind === "add" && parts[i].kind === "remove").toBe(false);
    }
  }

  if (expectedLcs !== undefined) {
    const sameTokens = parts
      .filter((p) => p.kind === "same")
      .reduce((sum, p) => sum + wordTokens(p.text).length, 0);
    expect(sameTokens).toBe(expectedLcs);
  }
}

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

describe("wordDiff Myers correctness and bounded memory", () => {
  it("handles empty, identical, single-token, unicode, and extreme aspect-ratio inputs", () => {
    const edgePairs: Array<[string, string]> = [
      ["", ""],
      ["", "hello world"],
      ["hello world", ""],
      ["same text here", "same text here"],
      ["a", "b"],
      ["x", "y z w q r s t u v"],
      ["y z w q r s t u v", "x"],
      ["a b", "x y z a w b q r s t u"],
      ["x y z a w b q r s t u", "a b"],
      ["don't re-enter café 🚀", "do not re-enter café 🎉"],
      ["a a a b a a", "a b a a a"],
    ];

    for (const [before, after] of edgePairs) {
      const parts = wordDiff(before, after);
      const expected = referenceLcsLength(wordTokens(before), wordTokens(after));
      assertValidDiff(before, after, parts, expected);
    }
  });

  it("matches exact minimal edit distance across 300 seeded randomized token sequences", () => {
    let seed = 0x12345678;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let trial = 0; trial < 300; trial++) {
      const alphabetSize = 2 + (trial % 15);
      const lenA = Math.floor(nextRand() * 45);
      const lenB = Math.floor(nextRand() * 45);
      const wordsA = Array.from({ length: lenA }, () => `w${Math.floor(nextRand() * alphabetSize)}`);
      const wordsB = Array.from({ length: lenB }, () => `w${Math.floor(nextRand() * alphabetSize)}`);
      const before = wordsA.join(" ");
      const after = wordsB.join(" ");

      const parts = wordDiff(before, after);
      const expected = referenceLcsLength(wordTokens(before), wordTokens(after));
      assertValidDiff(before, after, parts, expected);
    }
  });

  it("diffs long lines with small edits in bounded linear memory and falls back cleanly on adversarial inputs", () => {
    const wordsBefore = Array.from({ length: 975 }, (_, i) => `tok${i}`);
    const wordsAfter = [...wordsBefore];
    wordsAfter[2] = "editedStart";
    wordsAfter[480] = "editedMiddle";
    wordsAfter[972] = "editedEnd";
    const before = wordsBefore.join(" ");
    const after = wordsAfter.join(" ");

    let allocatedTypedBytes = 0;
    const OrigInt32 = globalThis.Int32Array;
    const OrigUint16 = globalThis.Uint16Array;
    globalThis.Int32Array = new Proxy(OrigInt32, {
      construct(target, args, newTarget) {
        const inst = Reflect.construct(target, args, newTarget);
        allocatedTypedBytes += inst.byteLength;
        return inst;
      },
    });
    globalThis.Uint16Array = new Proxy(OrigUint16, {
      construct(target, args, newTarget) {
        const inst = Reflect.construct(target, args, newTarget);
        allocatedTypedBytes += inst.byteLength;
        return inst;
      },
    });

    try {
      const parts = wordDiff(before, after);
      assertValidDiff(before, after, parts);
      expect(changeCount(parts)).toBe(3);
      // Old dense Uint16Array DP allocated ~7.4 MB here; linear-space Myers stays under 16 KB.
      expect(allocatedTypedBytes).toBeLessThan(16 * 1024);

      // Completely dissimilar 1,500-token lines exceed MAX_EDIT_DISTANCE and fall back cleanly.
      allocatedTypedBytes = 0;
      const advBefore = Array.from({ length: 750 }, (_, i) => `alpha${i}`).join(" ");
      const advAfter = Array.from({ length: 750 }, (_, i) => `omega${i}`).join(" ");
      const advParts = wordDiff(advBefore, advAfter);
      assertValidDiff(advBefore, advAfter, advParts);
      expect(allocatedTypedBytes).toBeLessThan(16 * 1024);

      // Lines past MAX_COMPARED_TOKENS fall back to a single replacement preserving prefix and suffix.
      const hugeBefore = `prefix ${Array.from({ length: 1200 }, (_, i) => `a${i}`).join(" ")} suffix`;
      const hugeAfter = `prefix ${Array.from({ length: 1200 }, (_, i) => `b${i}`).join(" ")} suffix`;
      const hugeParts = wordDiff(hugeBefore, hugeAfter);
      assertValidDiff(hugeBefore, hugeAfter, hugeParts);
      expect(hugeParts[0]).toEqual({ kind: "same", text: "prefix " });
      expect(hugeParts[hugeParts.length - 1]).toEqual({ kind: "same", text: " suffix" });
    } finally {
      globalThis.Int32Array = OrigInt32;
      globalThis.Uint16Array = OrigUint16;
    }
  });
});
