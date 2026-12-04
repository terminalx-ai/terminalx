import { describe, expect, it } from "vitest";
import {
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
} from "./diffReview";
import { getDraft, setDraft } from "@/lib/drafts";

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
