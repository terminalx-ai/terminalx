import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyReviewedFilesBatch,
  buildCombinedDiffModel,
  buildDiffHunks,
  buildSplitRows,
  clearReviewedFiles,
  computeContentHash,
  createInlineDiffCommentStore,
  createReviewedFilesState,
  createReviewedFilesStore,
  formatDiffLineExcerpt,
  formatInlineDiffCommentsPrompt,
  formatLineRangeLabel,
  getReviewedFileStatus,
  getReviewedProgress,
  hashDiffPair,
  injectDiffCommentsIntoComposer,
  markAllFilesReviewed,
  markFileReviewed,
  normalizeLineRange,
  parseUnifiedDiff,
  reconcileReviewedFiles,
  stableFileAnchor,
  toggleFileReviewed,
  useReviewedFiles,
} from "./diffReview";
import { getDraft, setDraft } from "@/lib/drafts";

afterEach(cleanup);

describe("diffReview hashing & anchors", () => {
  it("produces deterministic content hashes and stable file anchors", () => {
    const h1 = computeContentHash("const a = 1;\n");
    const h2 = computeContentHash("const a = 1;\n");
    const h3 = computeContentHash("const a = 2;\n");
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).toHaveLength(16);

    expect(hashDiffPair("old", "new")).toBe(hashDiffPair("old", "new"));
    expect(hashDiffPair("old", "new")).not.toBe(hashDiffPair("old", "newer"));

    const anchorA = stableFileAnchor("src/components/App.tsx");
    const anchorB = stableFileAnchor("src/components/App.tsx");
    const anchorRenamed = stableFileAnchor("src/components/App.tsx", "src/App.tsx");
    expect(anchorA).toBe(anchorB);
    expect(anchorA).toMatch(/^diff-file-src-components-app-tsx-[0-9a-f]{8}$/);
    expect(anchorRenamed).not.toBe(anchorA);
  });
});

describe("unified / split hunk parser & combined diff model", () => {
  it("parses multi-file unified patches with renames, additions, deletions, and binary files", () => {
    const patch = [
      "diff --git a/src/old.ts b/src/new.ts",
      "rename from src/old.ts",
      "rename to src/new.ts",
      "--- a/src/old.ts",
      "+++ b/src/new.ts",
      "@@ -1,3 +1,4 @@",
      " line1",
      "-line2",
      "+line2-updated",
      "+line2-extra",
      " line3",
      "diff --git a/assets/logo.png b/assets/logo.png",
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
      "",
    ].join("\n");

    const parsed = parseUnifiedDiff(patch);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      path: "src/new.ts",
      oldPath: "src/old.ts",
      status: "renamed",
      additions: 2,
      deletions: 1,
      isBinary: false,
    });
    expect(parsed[0].hunks).toHaveLength(1);
    expect(parsed[0].hunks[0].lines.map((l) => [l.type, l.oldLineNumber, l.newLineNumber])).toEqual([
      ["context", 1, 1],
      ["delete", 2, null],
      ["add", null, 2],
      ["add", null, 3],
      ["context", 3, 4],
    ]);

    expect(parsed[1]).toMatchObject({
      path: "assets/logo.png",
      isBinary: true,
      hunks: [],
    });
  });

  it("builds hunks directly from before/after text and respects hideWhitespace", () => {
    const before = "const a = 1;\n  const b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\nconst f = 6;\n";
    const after = "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\nconst f = 60;\n";

    const hunks = buildDiffHunks(before, after, { contextLines: 1, hideWhitespace: false });
    expect(hunks).toHaveLength(2);
    expect(hunks[0].oldStart).toBe(1);
    expect(hunks[1].newStart).toBe(5);

    const wsHidden = buildDiffHunks(before, after, { contextLines: 1, hideWhitespace: true });
    expect(wsHidden).toHaveLength(1);
    expect(wsHidden[0].lines.some((l) => l.content.includes("f = 60"))).toBe(true);
  });

  it("aligns deletions and additions side-by-side in split rows with empty padding", () => {
    const hunks = buildDiffHunks("a\nb\nc\n", "a\nb1\nb2\nc\n", { contextLines: 1 });
    const rows = buildSplitRows(hunks[0]);
    expect(rows).toHaveLength(4);
    expect(rows[0].old.type).toBe("context");
    expect(rows[0].new.type).toBe("context");
    expect(rows[1].old).toMatchObject({ type: "delete", content: "b", lineNumber: 2 });
    expect(rows[1].new).toMatchObject({ type: "add", content: "b1", lineNumber: 2 });
    expect(rows[2].old).toMatchObject({ type: "empty", lineNumber: null });
    expect(rows[2].new).toMatchObject({ type: "add", content: "b2", lineNumber: 3 });
    expect(rows[3].old.type).toBe("context");
  });

  it("formats non-contiguous diff excerpts with separate hunk headers", () => {
    const hunks = buildDiffHunks(
      "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n",
      "l1\nl2-changed\nl3\nl4\nl5\nl6\nl7\nl8\nl9-changed\nl10\n",
      { contextLines: 0 },
    );
    const excerpt = formatDiffLineExcerpt([...hunks[0].lines, ...hunks[1].lines]);
    expect(excerpt).toContain("@@ -2,1 +2,1 @@");
    expect(excerpt).toContain("@@ -9,1 +9,1 @@");
    expect(excerpt).toContain("-l2\n+l2-changed");
    expect(excerpt).toContain("-l9\n+l9-changed");
  });

  it("aggregates files into a CombinedDiffModel with stable anchors, stats, and hashes", () => {
    const model = buildCombinedDiffModel([
      { path: "src/a.ts", status: "modified", before: "a\n", after: "a\nb\n" },
      { path: "src/b.ts", status: "added", before: "", after: "x\ny\n" },
      { path: "assets/pic.bin", status: "modified", before: "a\0b", after: "c\0d" },
    ]);

    expect(model.totalFiles).toBe(3);
    expect(model.totalAdditions).toBe(3);
    expect(model.totalDeletions).toBe(0);
    expect(model.files[0].anchorId).toBe(stableFileAnchor("src/a.ts"));
    expect(model.files[2].isBinary).toBe(true);
    expect(model.modelHash).toHaveLength(16);
  });

  it("diffs a 5,000-line file with 10 scattered edits into 10 clean hunks without falling back", () => {
    const lineCount = 5000;
    const editCount = 10;
    const editIndices = new Set<number>();
    const span = lineCount - 10;
    for (let e = 0; e < editCount; e++) {
      editIndices.add(5 + Math.floor((e * span) / (editCount - 1)));
    }
    const beforeLines: string[] = [];
    const afterLines: string[] = [];
    for (let i = 0; i < lineCount; i++) {
      const base = `export const item_${i} = compute(${i});`;
      beforeLines.push(base);
      afterLines.push(editIndices.has(i) ? `export const item_${i} = computeUpdated(${i});` : base);
    }

    const hunks = buildDiffHunks(`${beforeLines.join("\n")}\n`, `${afterLines.join("\n")}\n`);
    const deletions = hunks.reduce((sum, h) => sum + h.lines.filter((l) => l.type === "delete").length, 0);
    const additions = hunks.reduce((sum, h) => sum + h.lines.filter((l) => l.type === "add").length, 0);

    expect(hunks).toHaveLength(10);
    expect(deletions).toBe(10);
    expect(additions).toBe(10);
    for (const hunk of hunks) {
      const changed = hunk.lines.filter((l) => l.type !== "context");
      expect(changed.map((l) => l.type)).toEqual(["delete", "add"]);
    }
  });

  it("diffs 30 files of 1,200 lines with 20 scattered edits each in well under 500ms", () => {
    const pairs = Array.from({ length: 30 }, (_, seed) => {
      const beforeLines: string[] = [];
      const afterLines: string[] = [];
      const editIndices = new Set<number>();
      for (let e = 0; e < 20; e++) {
        editIndices.add(5 + Math.floor((e * 1190) / 19));
      }
      for (let i = 0; i < 1200; i++) {
        const base = `const row_${seed}_${i} = ${i};`;
        beforeLines.push(base);
        afterLines.push(editIndices.has(i) ? `const row_${seed}_${i} = ${i + 1};` : base);
      }
      return { before: `${beforeLines.join("\n")}\n`, after: `${afterLines.join("\n")}\n` };
    });

    const start = performance.now();
    let totalHunks = 0;
    let totalAdds = 0;
    let totalDeletes = 0;
    for (const pair of pairs) {
      const hunks = buildDiffHunks(pair.before, pair.after);
      totalHunks += hunks.length;
      for (const hunk of hunks) {
        for (const line of hunk.lines) {
          if (line.type === "add") totalAdds++;
          else if (line.type === "delete") totalDeletes++;
        }
      }
    }
    const elapsedMs = performance.now() - start;

    expect(totalHunks).toBe(600);
    expect(totalAdds).toBe(600);
    expect(totalDeletes).toBe(600);
    expect(elapsedMs).toBeLessThan(500);
  });

  it("matches exact optimal edit distance, reconstructs target lines, and orders deletes before adds across random inputs", () => {
    // Deterministic LCG for reproducible fuzz coverage across small and asymmetric pairs.
    let seed = 0x51a7c3;
    const nextInt = (bound: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % bound;
    };

    const exactLcsEditDistance = (a: readonly string[], b: readonly string[]): number => {
      const rows = a.length;
      const cols = b.length;
      const width = cols + 1;
      const dp = new Uint32Array((rows + 1) * width);
      for (let i = rows - 1; i >= 0; i--) {
        for (let j = cols - 1; j >= 0; j--) {
          dp[i * width + j] =
            a[i] === b[j]
              ? dp[(i + 1) * width + j + 1] + 1
              : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
        }
      }
      return rows + cols - 2 * dp[0];
    };

    const alphabet = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
    const cases: Array<[string[], string[]]> = [
      [[], []],
      [[], ["a", "b"]],
      [["a", "b"], []],
      [["a"], ["b"]],
      [["a"], ["b", "c", "d", "e"]],
      [["a", "b", "c", "d"], ["e"]],
      [["a", "b", "a", "b"], ["b", "a", "b", "a"]],
    ];

    for (let trial = 0; trial < 120; trial++) {
      const lenA = nextInt(22);
      const lenB = nextInt(22);
      const poolSize = 2 + nextInt(alphabet.length - 1);
      const a = Array.from({ length: lenA }, () => alphabet[nextInt(poolSize)]);
      const b = Array.from({ length: lenB }, () => alphabet[nextInt(poolSize)]);
      cases.push([a, b]);
    }

    for (const [beforeLines, afterLines] of cases) {
      const before = beforeLines.length ? `${beforeLines.join("\n")}\n` : "";
      const after = afterLines.length ? `${afterLines.join("\n")}\n` : "";
      // Request full context so a single hunk (when changes exist) exposes every line op.
      const hunks = buildDiffHunks(before, after, {
        contextLines: Math.max(beforeLines.length, afterLines.length) + 1,
      });

      const expectedDist = exactLcsEditDistance(beforeLines, afterLines);
      if (expectedDist === 0) {
        expect(hunks).toHaveLength(0);
        continue;
      }

      expect(hunks).toHaveLength(1);
      const lines = hunks[0].lines;
      const reconstructedBefore: string[] = [];
      const reconstructedAfter: string[] = [];
      let editCount = 0;
      let prevType: string = "context";

      for (const line of lines) {
        if (line.type === "context") {
          reconstructedBefore.push(line.content);
          reconstructedAfter.push(line.content);
        } else if (line.type === "delete") {
          // Within any contiguous changed block, deletions must never follow additions.
          expect(prevType).not.toBe("add");
          reconstructedBefore.push(line.content);
          editCount++;
        } else {
          reconstructedAfter.push(line.content);
          editCount++;
        }
        prevType = line.type;
      }

      expect(editCount).toBe(expectedDist);
      expect(reconstructedBefore).toEqual(beforeLines);
      expect(reconstructedAfter).toEqual(afterLines);
      expect(hunks[0].oldLines).toBe(beforeLines.length);
      expect(hunks[0].newLines).toBe(afterLines.length);
    }
  });

  it("falls back cleanly without stalling when a full-file rewrite exceeds the Myers edit cap", () => {
    const lineCount = 2200;
    const before = Array.from({ length: lineCount }, (_, i) => `old_line_${i}`).join("\n") + "\n";
    const after = Array.from({ length: lineCount }, (_, i) => `new_line_${i}`).join("\n") + "\n";

    const hunks = buildDiffHunks(before, after);
    expect(hunks).toHaveLength(1);
    const deletes = hunks[0].lines.filter((l) => l.type === "delete");
    const adds = hunks[0].lines.filter((l) => l.type === "add");
    expect(deletes).toHaveLength(lineCount);
    expect(adds).toHaveLength(lineCount);
    expect(hunks[0].lines[0].type).toBe("delete");
    expect(hunks[0].lines[lineCount - 1].type).toBe("delete");
    expect(hunks[0].lines[lineCount].type).toBe("add");
  });
});

describe("ReviewedFilesState with content-hash invalidation", () => {
  it("tracks progress and automatically resets reviewed status when an agent edits a file again", () => {
    const filesV1 = [
      { path: "src/a.ts", contentHash: "hash-a-v1" },
      { path: "src/b.ts", contentHash: "hash-b-v1" },
      { path: "src/c.ts", contentHash: "hash-c-v1" },
    ];

    let state = createReviewedFilesState("ws-1", 1000);
    state = markFileReviewed(state, "src/a.ts", "hash-a-v1", 1001);
    state = markFileReviewed(state, "src/b.ts", "hash-b-v1", 1002);

    expect(getReviewedProgress(state, filesV1)).toEqual({
      reviewedCount: 2,
      staleCount: 0,
      totalCount: 3,
      percent: 67,
    });
    expect(getReviewedFileStatus(state, "src/a.ts", "hash-a-v1")).toMatchObject({
      status: "reviewed",
      reviewed: true,
      stale: false,
    });

    // Agent edits src/a.ts -> hash changes to hash-a-v2!
    const filesV2 = [
      { path: "src/a.ts", contentHash: "hash-a-v2" },
      { path: "src/b.ts", contentHash: "hash-b-v1" },
      { path: "src/c.ts", contentHash: "hash-c-v1" },
    ];

    const statusAfterEdit = getReviewedFileStatus(state, "src/a.ts", "hash-a-v2");
    expect(statusAfterEdit).toMatchObject({
      status: "stale",
      reviewed: false,
      stale: true,
      reviewedHash: "hash-a-v1",
    });

    expect(getReviewedProgress(state, filesV2)).toEqual({
      reviewedCount: 1,
      staleCount: 1,
      totalCount: 3,
      percent: 33,
    });

    const reconciled = reconcileReviewedFiles(state, filesV2, 2000);
    expect(reconciled.invalidatedPaths).toEqual(["src/a.ts"]);

    // Re-marking src/a.ts with the new hash restores reviewed state.
    state = toggleFileReviewed(state, "src/a.ts", "hash-a-v2", 2005);
    expect(getReviewedFileStatus(state, "src/a.ts", "hash-a-v2").reviewed).toBe(true);
    expect(getReviewedFileStatus(state, "src/a.ts", "hash-a-v2").stale).toBe(false);

    state = markAllFilesReviewed(state, filesV2, 2010);
    expect(getReviewedProgress(state, filesV2)).toEqual({
      reviewedCount: 3,
      staleCount: 0,
      totalCount: 3,
      percent: 100,
    });

    state = clearReviewedFiles(state, 2020);
    expect(getReviewedProgress(state, filesV2).reviewedCount).toBe(0);
  });

  it("persists and reloads reviewed state via storage", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
    };
    const store1 = createReviewedFilesStore("ws-persist", storage, () => 5000);
    store1.markReviewed("src/index.ts", "h1");

    const store2 = createReviewedFilesStore("ws-persist", storage, () => 6000);
    expect(store2.getStatus("src/index.ts", "h1").reviewed).toBe(true);
    expect(store2.getStatus("src/index.ts", "h2").stale).toBe(true);
  });

  it("keeps the useReviewedFiles return reference stable across unrelated re-renders", () => {
    const store = createReviewedFilesStore("ws-memo");
    const files = [{ path: "src/a.ts", contentHash: "hash-a" }];
    const { result, rerender } = renderHook(
      ({ tick }: { tick: number }) => {
        void tick;
        return useReviewedFiles("ws-memo", files, store);
      },
      { initialProps: { tick: 0 } },
    );

    const first = result.current;
    rerender({ tick: 1 });
    expect(result.current).toBe(first);
    expect(result.current.getStatus).toBe(first.getStatus);
    expect(result.current.markAll).toBe(first.markAll);
    expect(result.current.applyBatch).toBe(first.applyBatch);
  });

  it("applies bulk reviewed marks and removals in a single storage write and skips no-ops", () => {
    const data = new Map<string, string>();
    const setItem = vi.fn((k: string, v: string) => { data.set(k, v); });
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem };
    const store = createReviewedFilesStore("ws-batch", storage, () => 9_000);
    const listener = vi.fn();
    store.subscribe(listener);

    // Pure helper preserves state reference on empty or no-op updates.
    const empty = createReviewedFilesState("ws-batch", 100);
    expect(applyReviewedFilesBatch(empty, {})).toBe(empty);
    expect(applyReviewedFilesBatch(empty, { unmark: ["missing.ts"] })).toBe(empty);
    expect(applyReviewedFilesBatch(empty, { mark: [{ path: "", contentHash: "h" }] })).toBe(empty);

    // Store skips storage write and notification on a no-op batch.
    store.applyBatch({ unmark: ["nonexistent.ts"] });
    expect(setItem).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();

    // Marking 100 files in one batch produces one write and one subscriber notification.
    const files = Array.from({ length: 100 }, (_, i) => ({
      path: `src/f-${i}.ts`,
      contentHash: `h-${i}`,
    }));
    store.applyBatch({ mark: files });
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getProgress(files).reviewedCount).toBe(100);

    // Mixed mark and unmark batch applies both atomically in one write.
    setItem.mockClear();
    listener.mockClear();
    store.applyBatch({
      mark: [{ path: "src/new.ts", contentHash: "h-new" }],
      unmark: ["src/f-0.ts", "src/f-1.ts"],
    });
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getStatus("src/f-0.ts", "h-0").reviewed).toBe(false);
    expect(store.getStatus("src/f-1.ts", "h-1").reviewed).toBe(false);
    expect(store.getStatus("src/new.ts", "h-new").reviewed).toBe(true);
  });
});

describe("InlineDiffCommentStore & composer prompt formatting", () => {
  it("supports single-line and multi-line comments, edit/delete/resolve, and composer prompt injection", () => {
    let clock = 100;
    const store = createInlineDiffCommentStore({ now: () => ++clock });

    expect(normalizeLineRange(15, 10)).toEqual({ startLine: 10, endLine: 15 });
    expect(formatLineRangeLabel({ startLine: 12, endLine: 12, side: "new" })).toBe("L12");
    expect(formatLineRangeLabel({ startLine: 10, endLine: 15, side: "old" })).toBe("L10-L15 (old)");

    // Blank body rejected.
    expect(
      store.addComment({ filePath: "src/a.ts", side: "new", startLine: 1, endLine: 1, body: "   " }),
    ).toBeNull();

    const c1 = store.addComment({
      filePath: "src/b.ts",
      side: "new",
      startLine: 20,
      endLine: 14,
      body: "Extract this helper.",
      codeExcerpt: "+const x = 1;\n+const y = 2;",
    })!;
    expect(c1.startLine).toBe(14);
    expect(c1.endLine).toBe(20);

    const c2 = store.addComment({
      filePath: "src/a.ts",
      side: "old",
      startLine: 5,
      endLine: 5,
      body: "Keep backward compatibility.",
    })!;

    // Sorted deterministically by filePath then startLine.
    expect(store.getPendingComments().map((c) => c.id)).toEqual([c2.id, c1.id]);

    const prompt = formatInlineDiffCommentsPrompt(store.getSnapshot());
    expect(prompt).toContain("Please address the following 2 diff review comments:");
    expect(prompt).toContain("### src/a.ts:L5 (old) [old (before)]");
    expect(prompt).toContain("Keep backward compatibility.");
    expect(prompt).toContain("### src/b.ts:L14-L20 [new (after)]");
    expect(prompt).toContain("> +const x = 1;");
    expect(prompt).toContain("Extract this helper.");

    // Inject into composer draft without clobbering existing user text.
    setDraft("tab-diff-test", "Existing intro");
    injectDiffCommentsIntoComposer("tab-diff-test", store.getPendingComments());
    expect(getDraft("tab-diff-test")).toContain("Existing intro\n\nPlease address");

    // Mark sent -> excluded from pending; editing clears sentAt so it re-queues.
    store.markSent([c1.id]);
    expect(store.getPendingComments().map((c) => c.id)).toEqual([c2.id]);
    store.updateComment(c1.id, "Extract and unit-test this helper.");
    expect(store.getPendingComments().map((c) => c.id)).toEqual([c2.id, c1.id]);

    // Resolve excludes from pending; delete removes completely.
    store.toggleResolve(c2.id);
    expect(store.getPendingComments().map((c) => c.id)).toEqual([c1.id]);
    expect(store.deleteComment(c1.id)).toBe(true);
    expect(store.getSnapshot().map((c) => c.id)).toEqual([c2.id]);
  });
});
