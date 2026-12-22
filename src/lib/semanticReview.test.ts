import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn(async (..._args: unknown[]) => ({}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import {
  MAX_AI_RAW_OUTPUT_CHARS,
  MAX_AUTOFIX_PROMPT_CHARS,
  MAX_INLINE_PR_COMMENT_BYTES,
  SEMANTIC_REVIEW_CAPABILITY,
  analyzeSemanticDiff,
  assignFindingsToHunks,
  buildClientAutofixPrompt,
  buildPrCommentRevisionKey,
  buildSemanticAutofixPrompt,
  buildSemanticReviewAiPrompt,
  computeRefactorPercentage,
  countFindingsBySeverity,
  filterFindingsBySeverity,
  findingsForGroup,
  formatFindingInlineCommentDraft,
  getInlinePrCommentByteLength,
  groupFindingsByFile,
  isInlinePrCommentBodyValid,
  isPrReviewContextReady,
  isPureRefactorGroup,
  isRemoteSemanticReviewSupported,
  mergeReviewFindings,
  parseClientAiFindings,
  parsePrRepoFromUrl,
  parseSemanticReviewAiFindings,
  postSemanticReviewInlineComment,
  resolveHunkCommentAnchor,
  sortGroupsByImpact,
  type ReviewFinding,
  type SemanticHunkGroup,
  type SemanticReviewReport,
} from "./semanticReview";
import {
  WorkspaceRpcClient,
  createRemoteWorkspaceTransport,
} from "./unifiedWorkspace";

function makeFinding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    id: "fnd-1",
    severity: "warning",
    category: "errorHandling",
    filePath: "src/worker.rs",
    startLine: 20,
    endLine: 22,
    title: "Unchecked unwrap call",
    explanation: "May panic on malformed input.",
    suggestedFix: "Propagate error with `?`.",
    confidence: 0.85,
    harnessUsed: "static-analyzer",
    modelUsed: "deterministic-v1",
    ...overrides,
  };
}

function makeGroup(overrides: Partial<SemanticHunkGroup> = {}): SemanticHunkGroup {
  return {
    id: "grp-1",
    title: "Module Changes",
    summary: "Summary",
    kind: "moduleDomain",
    impact: "medium",
    impactReasons: ["Logic edit"],
    sharedSymbols: [],
    filePaths: ["src/worker.rs"],
    hunks: [
      {
        hunkId: "hunk-0-0-abcd",
        filePath: "src/worker.rs",
        role: "implementation",
        oldStart: 15,
        newStart: 15,
        additions: 12,
        deletions: 2,
        classification: "logicEdit",
      },
    ],
    additions: 12,
    deletions: 2,
    pureMoveLineCount: 0,
    logicChangedLineCount: 14,
    findingCount: 1,
    criticalFindingCount: 0,
    ...overrides,
  };
}

describe("semanticReview IPC wrappers", () => {
  it("forwards semantic_review_analyze_diff arguments cleanly", async () => {
    invokeMock.mockClear();
    await analyzeSemanticDiff({ cwd: "/repo", baseRef: "main", headRef: "HEAD" });
    expect(invokeMock).toHaveBeenCalledWith("semantic_review_analyze_diff", {
      cwd: "/repo",
      baseRef: "main",
      headRef: "HEAD",
      rawDiff: null,
    });
  });

  it("forwards BYO-harness prompt, parse, and autofix commands", async () => {
    invokeMock.mockClear();
    const report: SemanticReviewReport = {
      version: 1,
      files: [],
      groups: [makeGroup()],
      moveDetection: {
        blocks: [],
        hunkAnnotations: [],
        fileSummaries: [],
        pureMoveLineCount: 0,
        editedMoveLineCount: 0,
        copiedLineCount: 0,
        logicChangedLineCount: 14,
        refactorRatio: 0,
      },
      staticFindings: [makeFinding()],
      summary: {
        totalFiles: 1,
        totalHunks: 1,
        totalGroups: 1,
        totalAdditions: 12,
        totalDeletions: 2,
        pureMoveLineCount: 0,
        editedMoveLineCount: 0,
        copiedLineCount: 0,
        logicChangedLineCount: 14,
        refactorRatio: 0,
        criticalFindingCount: 0,
        warningFindingCount: 1,
        infoFindingCount: 0,
        highImpactGroupCount: 0,
      },
    };

    await buildSemanticReviewAiPrompt({
      report,
      harness: "claude",
      model: "claude-sonnet",
      focusGroupId: "grp-1",
    });
    expect(invokeMock).toHaveBeenCalledWith("semantic_review_build_ai_prompt", {
      report,
      harness: "claude",
      model: "claude-sonnet",
      focusGroupId: "grp-1",
    });

    invokeMock.mockClear();
    await parseSemanticReviewAiFindings({
      rawOutput: '{"findings":[]}',
      harness: "codex",
      model: "gpt-5",
    });
    expect(invokeMock).toHaveBeenCalledWith("semantic_review_parse_ai_findings", {
      rawOutput: '{"findings":[]}',
      harness: "codex",
      model: "gpt-5",
    });

    invokeMock.mockClear();
    const findings = [makeFinding()];
    await buildSemanticAutofixPrompt({ findings, workspaceDir: "/repo" });
    expect(invokeMock).toHaveBeenCalledWith("semantic_review_build_autofix_prompt", {
      findings,
      workspaceDir: "/repo",
    });

    invokeMock.mockClear();
    await postSemanticReviewInlineComment({
      workspacePath: "/repo",
      prNumber: 42,
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      filePath: "src/worker.rs",
      line: 20,
      side: "RIGHT",
      body: "Check error handling here.",
      repo: "acme/app",
    });
    expect(invokeMock).toHaveBeenCalledWith("semantic_review_post_inline_comment", {
      workspacePath: "/repo",
      prNumber: 42,
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      filePath: "src/worker.rs",
      line: 20,
      side: "RIGHT",
      body: "Check error handling here.",
      repo: "acme/app",
    });
  });

  it("validates PR context readiness, UTF-8 byte limits, PR URLs, revision keys, and hunk finding assignment", () => {
    const fullSha = "0123456789abcdef0123456789abcdef01234567";
    expect(isPrReviewContextReady(42, fullSha, "/workspace/repo")).toBe(true);
    expect(isPrReviewContextReady(42, "0123456", "/workspace/repo")).toBe(true);
    expect(isPrReviewContextReady(42, fullSha)).toBe(false);
    expect(isPrReviewContextReady(42, fullSha, "")).toBe(false);
    expect(isPrReviewContextReady(42, fullSha, "   ")).toBe(false);
    expect(isPrReviewContextReady(null, fullSha, "/workspace/repo")).toBe(false);
    expect(isPrReviewContextReady(0, fullSha, "/workspace/repo")).toBe(false);
    expect(isPrReviewContextReady(42, "", "/workspace/repo")).toBe(false);
    expect(isPrReviewContextReady(42, "not-a-sha", "/workspace/repo")).toBe(false);
    expect(isPrReviewContextReady(42, "a".repeat(41), "/workspace/repo")).toBe(false);

    // UTF-8 byte length validation catches multi-byte payloads even when UTF-16 length < 16384.
    const emojiOverLimit = "🚀".repeat(4097); // 4097 * 4 = 16388 UTF-8 bytes > 16384
    expect(emojiOverLimit.length).toBeLessThan(MAX_INLINE_PR_COMMENT_BYTES);
    expect(getInlinePrCommentByteLength(emojiOverLimit)).toBe(16_388);
    expect(isInlinePrCommentBodyValid(emojiOverLimit)).toBe(false);
    expect(isInlinePrCommentBodyValid("a".repeat(MAX_INLINE_PR_COMMENT_BYTES))).toBe(true);
    expect(isInlinePrCommentBodyValid("   \n\t ")).toBe(false);

    // PR URL repo slug extraction (github.com + GitHub Enterprise).
    expect(parsePrRepoFromUrl("https://github.com/acme/app/pull/42")).toBe("acme/app");
    expect(parsePrRepoFromUrl("https://ghe.corp.example/acme/app/pull/99")).toBe(
      "ghe.corp.example/acme/app",
    );
    expect(parsePrRepoFromUrl("http://github.com/acme/app/pull/42")).toBeNull();
    expect(parsePrRepoFromUrl("https://github.com:8443/acme/app/pull/42")).toBeNull();
    expect(parsePrRepoFromUrl("https://github.com/acme/app/issues/42")).toBeNull();

    // Composite revision key scopes drafts/locks/badges per PR revision.
    expect(
      buildPrCommentRevisionKey("fnd-1", {
        prRepo: "acme/app",
        prNumber: 42,
        prCommitSha: fullSha,
      }),
    ).toBe(`acme/app:42:${fullSha}:fnd-1`);

    // Multi-hunk file finding assignment attaches strictly by line range and unanchored only to first hunk.
    const hunks = [
      {
        hunkId: "h1",
        filePath: "src/worker.rs",
        role: "implementation" as const,
        oldStart: 10,
        newStart: 10,
        additions: 6,
        deletions: 0,
        classification: "logicEdit" as const,
      },
      {
        hunkId: "h2",
        filePath: "src/worker.rs",
        role: "implementation" as const,
        oldStart: 50,
        newStart: 50,
        additions: 6,
        deletions: 0,
        classification: "logicEdit" as const,
      },
    ];
    const lookup = new Map([
      ["h1", { newStart: 10, newCount: 6, oldStart: 10, oldCount: 2 }],
      ["h2", { newStart: 50, newCount: 6, oldStart: 50, oldCount: 2 }],
    ]);
    const assigned = assignFindingsToHunks(
      hunks,
      [
        makeFinding({ id: "f-h1", startLine: 12, endLine: 12 }),
        makeFinding({ id: "f-h2", startLine: 53, endLine: 53 }),
        makeFinding({ id: "f-unanchored", startLine: 2, endLine: 2 }),
      ],
      lookup,
    );
    expect(assigned.get("h1")?.map((f) => f.id)).toEqual(["f-h1", "f-unanchored"]);
    expect(assigned.get("h2")?.map((f) => f.id)).toEqual(["f-h2"]);

    const draft = formatFindingInlineCommentDraft(makeFinding());
    expect(draft).toContain("**[Warning · Error Handling] Unchecked unwrap call**");
    expect(draft).toContain("May panic on malformed input.");
    expect(draft).toContain("**Suggested fix:** Propagate error with `?`.");

    expect(
      resolveHunkCommentAnchor(
        { oldStart: 10, newStart: 10, additions: 3, deletions: 1 },
        {
          lines: [
            { kind: "context", content: "ctx", oldLine: 10, newLine: 10 },
            { kind: "added", content: "new", newLine: 12 },
          ],
        },
      ),
    ).toEqual({ line: 12, side: "RIGHT" });

    expect(
      resolveHunkCommentAnchor(
        { oldStart: 15, newStart: 0, additions: 0, deletions: 4 },
        {
          lines: [{ kind: "removed", content: "old", oldLine: 16 }],
        },
      ),
    ).toEqual({ line: 16, side: "LEFT" });
  });
});

describe("semanticReview pure client helpers", () => {
  it("filters, counts, merges, and groups findings by severity and file", () => {
    const fCritical = makeFinding({
      id: "fnd-c",
      severity: "critical",
      category: "security",
      filePath: "src/auth.rs",
      startLine: 10,
      endLine: 12,
      title: "Unsigned token accepted",
    });
    const fWarn = makeFinding({ id: "fnd-w", severity: "warning" });
    const fInfo = makeFinding({ id: "fnd-i", severity: "info", title: "FIXME marker" });

    const counts = countFindingsBySeverity([fWarn, fCritical, fInfo]);
    expect(counts).toEqual({ critical: 1, warning: 1, info: 1, total: 3 });

    const urgent = filterFindingsBySeverity([fInfo, fWarn, fCritical], ["critical", "warning"]);
    expect(urgent.map((f) => f.id)).toEqual(["fnd-c", "fnd-w"]);

    const grouped = groupFindingsByFile([fWarn, fCritical]);
    expect([...grouped.keys()]).toEqual(["src/auth.rs", "src/worker.rs"]);

    // Deduplicates identical findings when merging static + AI passes.
    const dup = makeFinding({ id: "fnd-w-ai", harnessUsed: "gemini" });
    const merged = mergeReviewFindings([fWarn, fCritical], [dup, fInfo]);
    expect(merged.map((f) => f.severity)).toEqual(["critical", "warning", "info"]);
  });

  it("orders semantic groups by impact and identifies pure refactor groups", () => {
    const lowMove = makeGroup({
      id: "grp-move",
      kind: "refactorMove",
      impact: "low",
      pureMoveLineCount: 40,
      logicChangedLineCount: 0,
      findingCount: 0,
      criticalFindingCount: 0,
    });
    const highSec = makeGroup({
      id: "grp-sec",
      impact: "high",
      criticalFindingCount: 1,
      findingCount: 2,
      logicChangedLineCount: 30,
    });
    const medFeature = makeGroup({
      id: "grp-feat",
      impact: "medium",
      findingCount: 0,
      logicChangedLineCount: 25,
    });

    const sorted = sortGroupsByImpact([lowMove, medFeature, highSec]);
    expect(sorted.map((g) => g.id)).toEqual(["grp-sec", "grp-feat", "grp-move"]);
    expect(isPureRefactorGroup(lowMove)).toBe(true);
    expect(isPureRefactorGroup(medFeature)).toBe(false);
    expect(computeRefactorPercentage({ refactorRatio: 0.746 })).toBe(75);
  });

  it("selects findings scoped to a group and builds surgical client autofix prompts", () => {
    const fInGroup = makeFinding({ filePath: "src/worker.rs", startLine: 20, endLine: 22 });
    const fOther = makeFinding({ id: "fnd-other", filePath: "src/other.rs", startLine: 5, endLine: 5 });
    const report: SemanticReviewReport = {
      version: 1,
      files: [],
      groups: [makeGroup({ id: "grp-worker" })],
      moveDetection: {
        blocks: [],
        hunkAnnotations: [],
        fileSummaries: [],
        pureMoveLineCount: 0,
        editedMoveLineCount: 0,
        copiedLineCount: 0,
        logicChangedLineCount: 14,
        refactorRatio: 0,
      },
      staticFindings: [fInGroup, fOther],
      summary: {
        totalFiles: 1,
        totalHunks: 1,
        totalGroups: 1,
        totalAdditions: 12,
        totalDeletions: 2,
        pureMoveLineCount: 0,
        editedMoveLineCount: 0,
        copiedLineCount: 0,
        logicChangedLineCount: 14,
        refactorRatio: 0,
        criticalFindingCount: 0,
        warningFindingCount: 2,
        infoFindingCount: 0,
        highImpactGroupCount: 0,
      },
    };

    const scoped = findingsForGroup(report, "grp-worker");
    expect(scoped).toHaveLength(1);
    expect(scoped[0].id).toBe(fInGroup.id);

    const payload = buildClientAutofixPrompt(scoped, "/workspace/app");
    expect(payload.findingCount).toBe(1);
    expect(payload.targetFiles).toEqual(["src/worker.rs"]);
    expect(payload.prompt).toContain("Workspace: /workspace/app");
    expect(payload.prompt).toContain("`src/worker.rs:L20-L22`");
    expect(() => buildClientAutofixPrompt([])).toThrow();
  });

  it("parses fenced AI JSON findings cleanly and discards malformed entries", () => {
    const raw = [
      "Review complete:",
      "```json",
      JSON.stringify({
        findings: [
          {
            severity: "critical",
            category: "resource_leak",
            filePath: "src/pool.rs",
            startLine: 88,
            endLine: 94,
            title: "File descriptor leaked on early return",
            explanation: "Early return bypasses handle close.",
            suggestedFix: "Wrap handle in RAII guard.",
            confidence: 0.91,
          },
          {
            severity: "bogus",
            category: "security",
            filePath: "src/pool.rs",
            startLine: 10,
            title: "Invalid",
            explanation: "Should be dropped.",
          },
        ],
      }),
      "```",
    ].join("\n");

    const parsed = parseClientAiFindings(raw, "opencode", "qwen3-coder");
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.discardedCount).toBe(1);
    expect(parsed.findings[0]).toMatchObject({
      severity: "critical",
      category: "resourceLeak",
      filePath: "src/pool.rs",
      startLine: 88,
      endLine: 94,
      harnessUsed: "opencode",
      modelUsed: "qwen3-coder",
    });
  });

  it("scans pathological 32,000-newline unclosed fences in linear time (< 50ms) and rejects oversized output", () => {
    const pathological = "```json" + "\n".repeat(32_000);
    const start = performance.now();
    expect(() => parseClientAiFindings(pathological, "codex")).toThrow(/No valid JSON findings/);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(50);

    const oversized = "a".repeat(MAX_AI_RAW_OUTPUT_CHARS + 1);
    expect(() => parseClientAiFindings(oversized, "codex")).toThrow(/exceeds maximum supported size/);
  });

  it("returns only actually included findingIds when client autofix prompt truncates", () => {
    const bigExplanation = "e".repeat(1_800);
    const bigFix = "f".repeat(1_800);
    const findings: ReviewFinding[] = Array.from({ length: 25 }, (_, i) =>
      makeFinding({
        id: `fnd-trunc-${i}`,
        filePath: `src/mod_${String(i).padStart(2, "0")}.ts`,
        startLine: i + 1,
        endLine: i + 1,
        explanation: bigExplanation,
        suggestedFix: bigFix,
      }),
    );

    const payload = buildClientAutofixPrompt(findings, "/workspace/app");
    expect(payload.findingCount).toBeLessThan(findings.length);
    expect(payload.findingIds).toHaveLength(payload.findingCount);
    expect(payload.prompt.length).toBeLessThanOrEqual(MAX_AUTOFIX_PROMPT_CHARS);
    for (const id of payload.findingIds) {
      const f = findings.find((item) => item.id === id);
      expect(f).toBeDefined();
      expect(payload.prompt).toContain(f!.filePath);
    }
  });
});

describe("semanticReview unified local/remote parity", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  function makeRemoteClient(capabilities: readonly string[], handler: (method: string, params: Record<string, unknown>) => unknown) {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const client = new WorkspaceRpcClient(
      createRemoteWorkspaceTransport({
        target: { kind: "ssh", host: "studio-1", workspaceId: "proj-1" },
        hasCapability: (cap) => capabilities.includes(cap),
        request: async (method, params) => {
          const payload = (params ?? {}) as Record<string, unknown>;
          calls.push({ method, params: payload });
          return handler(method, payload) as never;
        },
        subscribe: () => () => {},
      }),
    );
    return { client, calls };
  }

  it("routes analyzeSemanticDiff and postSemanticReviewInlineComment through WorkspaceRpcClient when semantic-review/1 is advertised", async () => {
    const fakeReport = { version: 1, files: [], groups: [], moveDetection: { blocks: [], hunkAnnotations: [], fileSummaries: [], pureMoveLineCount: 0, editedMoveLineCount: 0, copiedLineCount: 0, logicChangedLineCount: 0, refactorRatio: 0 }, staticFindings: [], summary: { totalFiles: 2, totalHunks: 3, totalGroups: 1, totalAdditions: 10, totalDeletions: 2, pureMoveLineCount: 0, editedMoveLineCount: 0, copiedLineCount: 0, logicChangedLineCount: 12, refactorRatio: 0, criticalFindingCount: 0, warningFindingCount: 0, infoFindingCount: 0, highImpactGroupCount: 0 } };
    const { client, calls } = makeRemoteClient([SEMANTIC_REVIEW_CAPABILITY], (method) => {
      if (method === "semanticReview.analyze") return fakeReport;
      if (method === "semanticReview.postComment") {
        return { commentId: 901, url: "https://github.com/acme/repo/pull/12#discussion_r901", path: "src/app.ts", line: 14, side: "RIGHT", redactedSecretsCount: 0 };
      }
      return {};
    });

    expect(await isRemoteSemanticReviewSupported({ client })).toBe(true);
    expect(isPrReviewContextReady(12, "abcdef1", null, { remoteCapable: true })).toBe(true);
    expect(isPrReviewContextReady(12, "abcdef1", null, { remoteCapable: false })).toBe(false);

    const report = await analyzeSemanticDiff({
      remote: { client, projectId: "proj-1", repo: "packages/web" },
      baseRef: "main",
      headRef: "HEAD",
    });
    expect(report.summary.totalFiles).toBe(2);
    expect(invokeMock).not.toHaveBeenCalled();

    const posted = await postSemanticReviewInlineComment({
      remote: { client, projectId: "proj-1", repo: "packages/web" },
      prNumber: 12,
      commitSha: "abcdef1234567",
      filePath: "src/app.ts",
      line: 14,
      side: "RIGHT",
      body: "Check error handling",
      repo: "acme/repo",
    });
    expect(posted.commentId).toBe(901);
    expect(calls[0]).toEqual({
      method: "semanticReview.analyze",
      params: { baseRef: "main", headRef: "HEAD", rawDiff: null, repo: "packages/web", projectId: "proj-1" },
    });
    expect(calls[1]?.method).toBe("semanticReview.postComment");
    expect(calls[1]?.params).toMatchObject({
      prNumber: 12,
      commitSha: "abcdef1234567",
      filePath: "src/app.ts",
      line: 14,
      side: "RIGHT",
      body: "Check error handling",
      repo: "acme/repo",
      checkout: "packages/web",
      projectId: "proj-1",
    });
    expect(typeof calls[1]?.params.clientRequestId).toBe("string");
    await client.close();
  });

  it("falls back gracefully on older remote runtimes lacking semantic-review/1", async () => {
    const { client } = makeRemoteClient(["git/1"], () => ({}));
    expect(await isRemoteSemanticReviewSupported({ client })).toBe(false);

    // rawDiff analysis falls back cleanly to local pure-Rust parser.
    invokeMock.mockResolvedValueOnce({ version: 1, files: [], groups: [], staticFindings: [] });
    await analyzeSemanticDiff({
      remote: { client },
      rawDiff: "diff --git a/a.ts b/a.ts\n",
      baseRef: "main",
    });
    expect(invokeMock).toHaveBeenCalledWith("semantic_review_analyze_diff", {
      cwd: null,
      baseRef: "main",
      headRef: null,
      rawDiff: "diff --git a/a.ts b/a.ts\n",
    });

    // Remote repo diff without rawDiff and postComment fail closed with capability_not_granted.
    await expect(analyzeSemanticDiff({ remote: { client }, baseRef: "main" })).rejects.toThrow(/semantic-review\/1/);
    await expect(
      postSemanticReviewInlineComment({
        remote: { client },
        prNumber: 12,
        commitSha: "abcdef1234567",
        filePath: "src/app.ts",
        line: 14,
        side: "RIGHT",
        body: "Note",
      }),
    ).rejects.toThrow(/semantic-review\/1/);
    await client.close();
  });
});
