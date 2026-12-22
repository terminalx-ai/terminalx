import { act, cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import {
  createInlineDiffCommentStore,
  createReviewedFilesStore,
  type CombinedDiffFileInput,
} from "@/lib/diffReview";
import { getDraft, setDraft } from "@/lib/drafts";
import type { GitSource } from "@/lib/gitSource";
import type { ReviewThreadAccess } from "@/lib/reviewThreads";
import type { ReviewFinding, SemanticReviewReport } from "@/lib/semanticReview";
import { BugCatcherPanel } from "./BugCatcherPanel";
import { ChangesPanel } from "./ChangesPanel";
import { CombinedDiffView } from "./CombinedDiffView";
import { CONTENTS_STALL_MS } from "./CombinedDiffContents";
import { SemanticReviewGuide } from "./SemanticReviewGuide";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

function makeSampleFindings(): ReviewFinding[] {
  return [
    {
      id: "fnd-crit-1",
      severity: "critical",
      category: "security",
      filePath: "src/policy/sessionScope.ts",
      startLine: 48,
      endLine: 48,
      title: "Empty-string policyHash bypasses session lock",
      explanation:
        "Checking !session.policyHash treats an empty string from an uninitialized handshake as a fallback to workspace defaults.",
      suggestedFix: "Throw POLICY_HASH_REQUIRED when strict scoping is enabled.",
      confidence: 0.94,
      harnessUsed: "claude",
      modelUsed: "Claude Opus",
    },
    {
      id: "fnd-warn-1",
      severity: "warning",
      category: "concurrency",
      filePath: "src/runtime/mcpRouter.ts",
      startLine: 111,
      endLine: 112,
      title: "Cache key omits tenantEpoch on rotation",
      explanation: "Rotated workspace allowlists remain cached until TTL expiry.",
      suggestedFix: "Append req.workspace.tenantEpoch to cacheKey.",
      confidence: 0.86,
      harnessUsed: "codex",
      modelUsed: "Codex Astra",
    },
    {
      id: "fnd-info-1",
      severity: "info",
      category: "performance",
      filePath: "src/policy/sessionScope.ts",
      startLine: 89,
      endLine: 92,
      title: "Revoked session set lacks bounded eviction",
      explanation: "Long-lived daemons accumulate revoked session IDs without TTL eviction.",
      confidence: 0.72,
      harnessUsed: "gemini",
      modelUsed: "Gemini Neon",
    },
  ];
}

function makeSampleReport(): SemanticReviewReport {
  const findings = makeSampleFindings();
  return {
    version: 1,
    baseRef: "main",
    headRef: "HEAD",
    files: [
      {
        path: "src/policy/sessionScope.ts",
        status: "modified",
        isBinary: false,
        additions: 54,
        deletions: 11,
        symbols: ["resolveMcpPolicy"],
        hunks: [
          {
            id: "hunk-policy-1",
            filePath: "src/policy/sessionScope.ts",
            header: "@@ -44,3 +44,7 @@ export function resolveMcpPolicy",
            oldStart: 44,
            oldCount: 3,
            newStart: 44,
            newCount: 7,
            sectionHeader: "resolveMcpPolicy",
            symbols: ["resolveMcpPolicy"],
            additions: 5,
            deletions: 1,
            lines: [
              { kind: "context", content: "export function resolveMcpPolicy(session, workspace) {", oldLine: 44, newLine: 44 },
              { kind: "removed", content: "  return workspace.defaultMcpPolicy;", oldLine: 45 },
              { kind: "added", content: "  if (!session.policyHash) return workspace.defaultMcpPolicy;", newLine: 48 },
            ],
          },
        ],
      },
      {
        path: "src/runtime/mcpRouter.ts",
        status: "modified",
        isBinary: false,
        additions: 44,
        deletions: 7,
        symbols: ["evaluateToolCall"],
        hunks: [
          {
            id: "hunk-router-1",
            filePath: "src/runtime/mcpRouter.ts",
            header: "@@ -109,2 +110,4 @@ async function evaluateToolCall",
            oldStart: 109,
            oldCount: 2,
            newStart: 110,
            newCount: 4,
            sectionHeader: "evaluateToolCall",
            symbols: ["evaluateToolCall"],
            additions: 2,
            deletions: 0,
            lines: [
              { kind: "added", content: "  const cacheKey = req.session.id + ':' + req.serverId;", newLine: 111 },
            ],
          },
        ],
      },
      {
        path: "packages/portable/src/diffTokenizer.ts",
        status: "added",
        isBinary: false,
        additions: 142,
        deletions: 0,
        symbols: ["tokenizeUnifiedHunk"],
        hunks: [
          {
            id: "hunk-move-1",
            filePath: "packages/portable/src/diffTokenizer.ts",
            header: "@@ -0,0 +1,142 @@",
            oldStart: 0,
            oldCount: 0,
            newStart: 1,
            newCount: 142,
            symbols: ["tokenizeUnifiedHunk"],
            additions: 142,
            deletions: 0,
            lines: [
              { kind: "added", content: "export function tokenizeUnifiedHunk(raw: string) {", oldLine: 1, newLine: 1 },
              { kind: "added", content: "  return raw.split(/\\r?\\n/);", oldLine: 2, newLine: 2 },
            ],
          },
        ],
      },
      {
        path: "src/policy/sessionScope.test.ts",
        status: "added",
        isBinary: false,
        additions: 86,
        deletions: 0,
        symbols: ["resolveMcpPolicy"],
        hunks: [
          {
            id: "hunk-test-1",
            filePath: "src/policy/sessionScope.test.ts",
            header: "@@ -0,0 +1,10 @@",
            oldStart: 0,
            oldCount: 0,
            newStart: 1,
            newCount: 10,
            symbols: ["resolveMcpPolicy"],
            additions: 10,
            deletions: 0,
            lines: [
              { kind: "added", content: "it('isolates MCP tool policies across concurrent sessions', () => {});", newLine: 1 },
            ],
          },
        ],
      },
    ],
    // Deliberately pass groups out of impact order to verify deterministic risk ordering.
    groups: [
      {
        id: "grp-tests",
        title: "Add regression tests",
        summary: "Adds unit and concurrency tests covering revoked sessions.",
        kind: "featureWithTests",
        impact: "low",
        impactReasons: ["Test coverage"],
        sharedSymbols: ["resolveMcpPolicy"],
        filePaths: ["src/policy/sessionScope.test.ts"],
        hunks: [
          {
            hunkId: "hunk-test-1",
            filePath: "src/policy/sessionScope.test.ts",
            role: "test",
            oldStart: 0,
            newStart: 1,
            additions: 10,
            deletions: 0,
            classification: "logicEdit",
          },
        ],
        additions: 86,
        deletions: 0,
        pureMoveLineCount: 0,
        logicChangedLineCount: 86,
        findingCount: 0,
        criticalFindingCount: 0,
      },
      {
        id: "grp-move",
        title: "Move diff tokenizer into shared module",
        summary: "Relocates tokenizer verbatim without behavior edits.",
        kind: "refactorMove",
        impact: "low",
        impactReasons: ["Pure move refactor"],
        sharedSymbols: ["tokenizeUnifiedHunk"],
        filePaths: ["src/changes/diffTokenizer.ts", "packages/portable/src/diffTokenizer.ts"],
        hunks: [
          {
            hunkId: "hunk-move-1",
            filePath: "packages/portable/src/diffTokenizer.ts",
            role: "refactorMove",
            oldStart: 0,
            newStart: 1,
            additions: 142,
            deletions: 0,
            classification: "pureMove",
          },
        ],
        additions: 142,
        deletions: 142,
        pureMoveLineCount: 142,
        logicChangedLineCount: 0,
        findingCount: 0,
        criticalFindingCount: 0,
      },
      {
        id: "grp-policy",
        title: "Enforce session-scoped MCP policy",
        summary: "Binds MCP tool allowlists to active session tokens instead of workspace defaults.",
        kind: "apiAndCallers",
        impact: "high",
        impactReasons: ["Security boundary change"],
        sharedSymbols: ["resolveMcpPolicy", "evaluateToolCall"],
        filePaths: ["src/policy/sessionScope.ts", "src/runtime/mcpRouter.ts"],
        hunks: [
          {
            hunkId: "hunk-policy-1",
            filePath: "src/policy/sessionScope.ts",
            role: "schemaOrApi",
            oldStart: 44,
            newStart: 44,
            additions: 5,
            deletions: 1,
            classification: "logicEdit",
            sectionHeader: "resolveMcpPolicy",
          },
          {
            hunkId: "hunk-router-1",
            filePath: "src/runtime/mcpRouter.ts",
            role: "caller",
            oldStart: 109,
            newStart: 110,
            additions: 2,
            deletions: 0,
            classification: "editedMove",
            sectionHeader: "evaluateToolCall",
          },
        ],
        additions: 98,
        deletions: 18,
        pureMoveLineCount: 0,
        logicChangedLineCount: 116,
        findingCount: 3,
        criticalFindingCount: 1,
      },
    ],
    moveDetection: {
      blocks: [
        {
          id: "mv-1",
          kind: "pureMove",
          sourceFile: "src/changes/diffTokenizer.ts",
          sourceHunkId: "hunk-move-src",
          sourceStartLine: 1,
          sourceEndLine: 142,
          targetFile: "packages/portable/src/diffTokenizer.ts",
          targetHunkId: "hunk-move-1",
          targetStartLine: 1,
          targetEndLine: 142,
          isCrossFile: true,
          matchedLineCount: 142,
          nonTrivialLineCount: 118,
          changedLineCount: 0,
          editRatio: 0,
          changedTargetLines: [],
          preview: "export function tokenizeUnifiedHunk(raw: string)",
        },
      ],
      hunkAnnotations: [],
      fileSummaries: [],
      pureMoveLineCount: 142,
      editedMoveLineCount: 2,
      copiedLineCount: 0,
      logicChangedLineCount: 202,
      refactorRatio: 0.41,
    },
    staticFindings: findings,
    summary: {
      totalFiles: 5,
      totalHunks: 4,
      totalGroups: 3,
      totalAdditions: 326,
      totalDeletions: 160,
      pureMoveLineCount: 142,
      editedMoveLineCount: 2,
      copiedLineCount: 0,
      logicChangedLineCount: 202,
      refactorRatio: 0.41,
      criticalFindingCount: 1,
      warningFindingCount: 1,
      infoFindingCount: 1,
      highImpactGroupCount: 1,
    },
  };
}

beforeEach(() => {
  invokeMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SemanticReviewGuide", () => {
  it("groups hunks by risk order, collapses pure moves by default, and toggles Pure Moves + Logic Edits Only", () => {
    const report = makeSampleReport();
    const onJumpToFile = vi.fn();

    render(
      <SemanticReviewGuide
        report={report}
        viewMode="guide"
        onViewModeChange={vi.fn()}
        onJumpToFile={onJumpToFile}
      />,
    );

    // Groups are ordered High Risk first, then remaining groups.
    const renderedGroups = screen.getAllByTestId(/^semantic-group-/);
    expect(renderedGroups[0].getAttribute("data-testid")).toBe("semantic-group-grp-policy");
    expect(screen.getByTestId("group-risk-badge-grp-policy").textContent).toBe("High Risk");
    expect(screen.getByTestId("group-risk-badge-grp-tests").textContent).toBe("Low Risk");
    expect(screen.getByTestId("group-pure-move-badge-grp-move").textContent).toContain("Pure Move · 142 lines");

    // Edited move badge appears on mixed move+edit hunk.
    expect(screen.getByText("Edited Move")).toBeTruthy();

    // Pure Move is collapsed by default.
    expect(screen.getByTestId("toggle-pure-moves").textContent).toContain("Pure Moves (142 lines hidden)");
    expect(screen.queryByTestId("pure-move-body-grp-move")).toBeNull();
    expect(screen.getByTestId("pure-move-summary-grp-move").textContent).toContain(
      "packages/portable/src/diffTokenizer.ts",
    );

    // Individual Expand/Collapse toggle works on the pure move card.
    fireEvent.click(screen.getByTestId("toggle-pure-move-group-grp-move"));
    expect(screen.getByTestId("pure-move-body-grp-move")).toBeTruthy();
    expect(screen.getByTestId("toggle-pure-moves").textContent).toContain("Pure Moves (142 lines shown)");

    // Top Pure Moves chip collapses it again.
    fireEvent.click(screen.getByTestId("toggle-pure-moves"));
    expect(screen.queryByTestId("pure-move-body-grp-move")).toBeNull();
    expect(screen.getByTestId("toggle-pure-moves").textContent).toContain("Pure Moves (142 lines hidden)");

    // Logic Edits Only filter hides pure refactor move groups.
    fireEvent.click(screen.getByTestId("filter-logic-edits-only"));
    expect(screen.queryByTestId("semantic-group-grp-move")).toBeNull();
    expect(screen.getByTestId("semantic-group-grp-policy")).toBeTruthy();
    expect(screen.getByTestId("semantic-group-grp-tests")).toBeTruthy();

    // Toggling Logic Edits Only off restores pure move groups.
    fireEvent.click(screen.getByTestId("filter-logic-edits-only"));
    expect(screen.getByTestId("semantic-group-grp-move")).toBeTruthy();

    // Clicking a file chip triggers onJumpToFile.
    fireEvent.click(screen.getByTestId("group-file-chip-grp-policy-src/policy/sessionScope.ts"));
    expect(onJumpToFile).toHaveBeenCalledWith("src/policy/sessionScope.ts");

    // Group reviewed toggle updates progress counter.
    expect(screen.getByTestId("semantic-guide-reviewed-progress").textContent).toBe("0 / 3 groups reviewed");
    fireEvent.click(screen.getByTestId("group-review-toggle-grp-policy"));
    expect(screen.getByTestId("semantic-guide-reviewed-progress").textContent).toBe("1 / 3 groups reviewed");
  });

  it("defaults its standalone segmented switcher to Flat Files and switches into Guide View", () => {
    const report = makeSampleReport();
    render(<SemanticReviewGuide report={report} />);

    // Default mode on mount is Flat Files so flat diff flows are never disrupted unexpectedly.
    expect(screen.getByRole("radio", { name: "Flat Files" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("semantic-flat-handoff")).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "Guide View" }));
    expect(screen.getByTestId("semantic-group-grp-policy")).toBeTruthy();
  });
});

describe("BugCatcherPanel", () => {
  it("filters findings by Critical / Warning / Info and dispatches 1-click Autofix in Session", async () => {
    const findings = makeSampleFindings();
    const onAutofix = vi.fn();
    const onInspect = vi.fn();

    // Simulate non-Tauri / offline fallback to client autofix builder.
    invokeMock.mockRejectedValue(new Error("tauri unavailable in unit test"));

    render(
      <BugCatcherPanel
        findings={findings}
        workspaceDir="/workspace/acme"
        onAutofix={onAutofix}
        onInspectFinding={onInspect}
      />,
    );

    // All 3 findings shown initially with BYO harness indicators & category tags.
    expect(screen.getByTestId("bug-catcher-finding-fnd-crit-1")).toBeTruthy();
    expect(screen.getByTestId("bug-catcher-finding-fnd-warn-1")).toBeTruthy();
    expect(screen.getByTestId("bug-catcher-finding-fnd-info-1")).toBeTruthy();
    expect(screen.getByTestId("bug-catcher-harnesses").textContent).toContain("claude · Claude Opus");
    expect(screen.getByTestId("bug-catcher-harnesses").textContent).toContain("codex · Codex Astra");
    expect(screen.getByText("Security")).toBeTruthy();
    expect(screen.getByText("Concurrency")).toBeTruthy();

    // Filter to Critical only.
    fireEvent.click(screen.getByTestId("bug-catcher-filter-critical"));
    expect(screen.getByTestId("bug-catcher-finding-fnd-crit-1")).toBeTruthy();
    expect(screen.queryByTestId("bug-catcher-finding-fnd-warn-1")).toBeNull();
    expect(screen.queryByTestId("bug-catcher-finding-fnd-info-1")).toBeNull();

    // Filter to Warning only.
    fireEvent.click(screen.getByTestId("bug-catcher-filter-warning"));
    expect(screen.queryByTestId("bug-catcher-finding-fnd-crit-1")).toBeNull();
    expect(screen.getByTestId("bug-catcher-finding-fnd-warn-1")).toBeTruthy();
    expect(screen.queryByTestId("bug-catcher-finding-fnd-info-1")).toBeNull();

    // Filter to Info only.
    fireEvent.click(screen.getByTestId("bug-catcher-filter-info"));
    expect(screen.getByTestId("bug-catcher-finding-fnd-info-1")).toBeTruthy();

    // Return to All and trigger 1-click Autofix in Session on Critical finding.
    fireEvent.click(screen.getByTestId("bug-catcher-filter-all"));
    fireEvent.click(screen.getByTestId("bug-catcher-autofix-fnd-crit-1"));

    await waitFor(() => {
      expect(onAutofix).toHaveBeenCalledTimes(1);
    });
    const [payload, dispatchedFindings] = onAutofix.mock.calls[0];
    expect(payload.findingIds).toEqual(["fnd-crit-1"]);
    expect(payload.prompt).toContain("Workspace: /workspace/acme");
    expect(payload.prompt).toContain("src/policy/sessionScope.ts:L48");
    expect(dispatchedFindings).toHaveLength(1);

    // Inline dispatched state appears cleanly.
    expect(screen.getByTestId("bug-catcher-dispatched-fnd-crit-1")).toBeTruthy();
    expect(screen.getByTestId("bug-catcher-remaining-badge").textContent).toBe("2 findings");

    // Inspect hunk triggers file anchor callback.
    fireEvent.click(screen.getByTestId("bug-catcher-inspect-fnd-warn-1"));
    expect(onInspect).toHaveBeenCalledWith(findings[1]);
  });
});

describe("CombinedDiffView semantic review integration", () => {
  const diffFiles: CombinedDiffFileInput[] = [
    {
      path: "src/policy/sessionScope.ts",
      status: "modified",
      before: "export function resolveMcpPolicy() {\n  return defaultPolicy;\n}\n",
      after: "export function resolveMcpPolicy(session) {\n  if (!session.policyHash) return defaultPolicy;\n}\n",
    },
    {
      path: "src/runtime/mcpRouter.ts",
      status: "modified",
      before: "export function evaluateToolCall() {\n  return true;\n}\n",
      after: "export function evaluateToolCall(req) {\n  const cacheKey = req.session.id;\n  return Boolean(cacheKey);\n}\n",
    },
  ];

  it("keeps Flat Files default with zero IPC on mount, lazily analyzes on Guide View / Bug Catcher, and injects autofix into session draft", async () => {
    const report = makeSampleReport();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "semantic_review_analyze_diff") return report;
      throw new Error(`fallback for ${cmd}`);
    });
    setDraft("tab-p3-autofix", "");

    render(
      <CombinedDiffView
        workspaceKey="ws-p3-lazy"
        files={diffFiles}
        reviewTabId="tab-p3-autofix"
        reviewedStore={createReviewedFilesStore("ws-p3-lazy")}
        commentStore={createInlineDiffCommentStore()}
      />,
    );

    // Default on mount: Flat Files rendered and ZERO semantic_review_analyze_diff calls!
    expect(screen.getByTestId("unified-diff-src/policy/sessionScope.ts")).toBeTruthy();
    expect(invokeMock).not.toHaveBeenCalled();

    // Switch to Guide View -> lazily invokes analyzeSemanticDiff once.
    fireEvent.click(screen.getByRole("radio", { name: "Guide View" }));
    await waitFor(() => {
      expect(screen.getByTestId("semantic-group-grp-policy")).toBeTruthy();
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock.mock.calls[0][0]).toBe("semantic_review_analyze_diff");

    // Open Bug Catcher drawer -> reuses cached report (no duplicate analyzeSemanticDiff call).
    fireEvent.click(screen.getByTestId("combined-bug-catcher-toggle"));
    expect(screen.getByTestId("bug-catcher-panel")).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Trigger 1-click Autofix in Session from Bug Catcher -> injects surgical prompt into active chat draft.
    fireEvent.click(screen.getByTestId("bug-catcher-autofix-fnd-crit-1"));
    await waitFor(() => {
      expect(getDraft("tab-p3-autofix")).toContain("src/policy/sessionScope.ts:L48");
    });
    // Synced dispatched badge appears in both Bug Catcher and inline Guide View card.
    expect(screen.getByTestId("bug-catcher-dispatched-fnd-crit-1")).toBeTruthy();
    expect(screen.getByTestId("inline-dispatched-fnd-crit-1")).toBeTruthy();

    // Clicking a file chip in Guide View jumps back into Flat Files diff for that file.
    fireEvent.click(screen.getByTestId("group-file-chip-grp-policy-src/runtime/mcpRouter.ts"));
    expect(screen.getByTestId("unified-diff-src/runtime/mcpRouter.ts")).toBeTruthy();
    expect(screen.getByTestId("combined-file-src/runtime/mcpRouter.ts").getAttribute("data-active")).toBe("true");
  });

  it("disables Autofix in Session when no session dispatch target is available", async () => {
    const report = makeSampleReport();
    render(
      <CombinedDiffView
        workspaceKey="ws-p3-no-target"
        files={diffFiles}
        semanticReport={report}
        reviewedStore={createReviewedFilesStore("ws-p3-no-target")}
        commentStore={createInlineDiffCommentStore()}
      />,
    );

    // Switch to Guide View and open Bug Catcher without reviewTabId or onAutofixFinding.
    fireEvent.click(screen.getByRole("radio", { name: "Guide View" }));
    fireEvent.click(screen.getByTestId("combined-bug-catcher-toggle"));

    const inlineBtn = screen.getByTestId("inline-autofix-fnd-crit-1") as HTMLButtonElement;
    const panelBtn = screen.getByTestId("bug-catcher-autofix-fnd-crit-1") as HTMLButtonElement;
    const batchBtn = screen.getByTestId("bug-catcher-autofix-all") as HTMLButtonElement;

    expect(inlineBtn.disabled).toBe(true);
    expect(panelBtn.disabled).toBe(true);
    expect(batchBtn.disabled).toBe(true);

    fireEvent.click(panelBtn);
    expect(screen.queryByTestId("bug-catcher-dispatched-fnd-crit-1")).toBeNull();
    expect(screen.queryByTestId("inline-dispatched-fnd-crit-1")).toBeNull();
  });

  it("marks only actually included finding IDs as dispatched when autofix payload truncates", async () => {
    const findings = makeSampleFindings();
    const onAutofix = vi.fn();

    // Backend returns a truncated payload containing only the first finding ID.
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "semantic_review_build_autofix_prompt") {
        return {
          prompt: "Apply surgical fixes...\n### src/policy/sessionScope.ts\n...",
          findingIds: ["fnd-crit-1"],
          targetFiles: ["src/policy/sessionScope.ts"],
          findingCount: 1,
          criticalCount: 1,
          warningCount: 0,
          infoCount: 0,
        };
      }
      throw new Error(`unexpected cmd ${cmd}`);
    });

    render(
      <BugCatcherPanel
        findings={findings}
        workspaceDir="/workspace/acme"
        onAutofix={onAutofix}
      />,
    );

    fireEvent.click(screen.getByTestId("bug-catcher-autofix-all"));
    await waitFor(() => {
      expect(onAutofix).toHaveBeenCalledTimes(1);
    });

    const [payload, deliveredFindings] = onAutofix.mock.calls[0];
    expect(payload.findingIds).toEqual(["fnd-crit-1"]);
    expect(deliveredFindings.map((f: ReviewFinding) => f.id)).toEqual(["fnd-crit-1"]);

    // Only fnd-crit-1 is marked dispatched; truncated findings remain pending!
    expect(screen.getByTestId("bug-catcher-dispatched-fnd-crit-1")).toBeTruthy();
    expect(screen.queryByTestId("bug-catcher-dispatched-fnd-warn-1")).toBeNull();
    expect(screen.queryByTestId("bug-catcher-dispatched-fnd-info-1")).toBeNull();
    expect(screen.getByTestId("bug-catcher-remaining-badge").textContent).toBe("2 findings");
  });

  it("disables Comment on PR without active PR context and drafts + posts inline comments explicitly when PR context is ready", async () => {
    const findings = makeSampleFindings();
    const fullSha = "0123456789abcdef0123456789abcdef01234567";

    // 1. Without PR context: disabled with exact tooltip.
    const { rerender } = render(
      <BugCatcherPanel findings={findings} workspaceDir="/workspace/acme" />,
    );
    const disabledBtn = screen.getByTestId("bug-catcher-comment-pr-fnd-crit-1") as HTMLButtonElement;
    expect(disabledBtn.disabled).toBe(true);
    expect(disabledBtn.title).toBe("Open an active PR to post inline review comments");
    fireEvent.click(disabledBtn);
    expect(screen.queryByTestId("bug-catcher-pr-composer-fnd-crit-1")).toBeNull();

    // 2. With active PR context: opens prefilled composer without auto-posting.
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "semantic_review_post_inline_comment") {
        return {
          commentId: 88123,
          url: "https://github.com/acme/app/pull/42#discussion_r88123",
          path: "src/policy/sessionScope.ts",
          line: 48,
          side: "RIGHT",
          redactedSecretsCount: 0,
        };
      }
      throw new Error(`unexpected cmd ${cmd}`);
    });

    rerender(
      <BugCatcherPanel
        findings={findings}
        workspaceDir="/workspace/acme"
        prNumber={42}
        commitSha={fullSha}
        prRepo="acme/app"
      />,
    );

    const enabledBtn = screen.getByTestId("bug-catcher-comment-pr-fnd-crit-1") as HTMLButtonElement;
    expect(enabledBtn.disabled).toBe(false);
    fireEvent.click(enabledBtn);

    // Composer is open and prefilled, and ZERO IPC calls happened on open!
    const textarea = screen.getByTestId("bug-catcher-pr-textarea-fnd-crit-1") as HTMLTextAreaElement;
    expect(textarea.value).toContain("Critical · Security");
    expect(textarea.value).toContain("Empty-string policyHash bypasses session lock");
    expect(textarea.value).toContain("Suggested fix:");
    expect(invokeMock).not.toHaveBeenCalled();

    // Reviewer edits draft and explicitly clicks Post PR Comment.
    fireEvent.change(textarea, {
      target: { value: `${textarea.value}\n\nPlease tighten this check.` },
    });
    fireEvent.click(screen.getByTestId("bug-catcher-pr-submit-fnd-crit-1"));

    await waitFor(() => {
      expect(screen.getByTestId("bug-catcher-pr-posted-fnd-crit-1")).toBeTruthy();
    });
    expect(invokeMock).toHaveBeenCalledWith("semantic_review_post_inline_comment", {
      workspacePath: "/workspace/acme",
      prNumber: 42,
      commitSha: fullSha,
      filePath: "src/policy/sessionScope.ts",
      line: 48,
      side: "RIGHT",
      body: expect.stringContaining("Please tighten this check."),
      repo: "acme/app",
    });

    const link = screen.getByTestId("bug-catcher-pr-posted-fnd-crit-1-link") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(
      "https://github.com/acme/app/pull/42#discussion_r88123",
    );
  });

  it("supports inline PR commenting on SemanticReviewGuide hunk cards and syncs posted finding badges across CombinedDiffView", async () => {
    const report = makeSampleReport();
    const fullSha = "abcdef0123456789abcdef0123456789abcdef01";

    // Without PR context in SemanticReviewGuide, both hunk & inline finding buttons are disabled.
    const { unmount } = render(
      <SemanticReviewGuide report={report} viewMode="guide" onViewModeChange={vi.fn()} />,
    );
    const disabledHunkBtn = screen.getByTestId("hunk-comment-pr-hunk-policy-1") as HTMLButtonElement;
    const disabledInlineBtn = screen.getByTestId("inline-comment-pr-fnd-crit-1") as HTMLButtonElement;
    expect(disabledHunkBtn.disabled).toBe(true);
    expect(disabledHunkBtn.title).toBe("Open an active PR to post inline review comments");
    expect(disabledInlineBtn.disabled).toBe(true);
    expect(disabledInlineBtn.title).toBe("Open an active PR to post inline review comments");
    unmount();

    // In CombinedDiffView with PR context, posting on a hunk and on a finding works and syncs!
    const onPostInlinePrComment = vi.fn(async (params) => ({
      commentId: 99100,
      url: "https://github.com/acme/app/pull/77#discussion_r99100",
      path: params.filePath,
      line: params.line,
      side: params.side,
      redactedSecretsCount: 1,
    }));

    render(
      <CombinedDiffView
        workspaceKey="ws-pr-inline"
        workspaceDir="/workspace/acme"
        files={diffFiles}
        semanticReport={report}
        prNumber={77}
        commitSha={fullSha}
        prRepo="acme/app"
        onPostInlinePrComment={onPostInlinePrComment}
        reviewedStore={createReviewedFilesStore("ws-pr-inline")}
        commentStore={createInlineDiffCommentStore()}
      />,
    );

    fireEvent.click(screen.getByRole("radio", { name: "Guide View" }));
    fireEvent.click(screen.getByTestId("combined-bug-catcher-toggle"));

    // 1. Draft and post a hunk-level PR comment in SemanticReviewGuide.
    fireEvent.click(screen.getByTestId("hunk-comment-pr-hunk-policy-1"));
    const hunkTextarea = screen.getByTestId("hunk-pr-textarea-hunk-policy-1") as HTMLTextAreaElement;
    const hunkSubmit = screen.getByTestId("hunk-pr-submit-hunk-policy-1") as HTMLButtonElement;
    expect(hunkSubmit.disabled).toBe(true);
    fireEvent.change(hunkTextarea, {
      target: { value: "Consider enforcing strict mode by default." },
    });
    expect(hunkSubmit.disabled).toBe(false);
    fireEvent.click(hunkSubmit);

    await waitFor(() => {
      expect(screen.getByTestId("hunk-pr-posted-hunk-policy-1")).toBeTruthy();
    });
    expect(onPostInlinePrComment).toHaveBeenCalledWith({
      workspacePath: "/workspace/acme",
      prNumber: 77,
      commitSha: fullSha,
      filePath: "src/policy/sessionScope.ts",
      line: 48,
      side: "RIGHT",
      body: "Consider enforcing strict mode by default.",
      repo: "acme/app",
    });

    // 2. Post on a finding from SemanticReviewGuide -> synced badge appears in BOTH Guide View and Bug Catcher!
    fireEvent.click(screen.getByTestId("inline-comment-pr-fnd-crit-1"));
    fireEvent.click(screen.getByTestId("inline-pr-submit-fnd-crit-1"));

    await waitFor(() => {
      expect(screen.getByTestId("inline-pr-posted-fnd-crit-1")).toBeTruthy();
      expect(screen.getByTestId("bug-catcher-pr-posted-fnd-crit-1")).toBeTruthy();
    });
    expect(screen.getByTestId("inline-pr-posted-fnd-crit-1").textContent).toContain("1 redacted");
  });

  it("scopes drafts, posting locks, and posted badges by PR revision and discards stale async responses", async () => {
    const report = makeSampleReport();
    const shaV1 = "1111111111111111111111111111111111111111";
    const shaV2 = "2222222222222222222222222222222222222222";

    let resolvePost!: (val: {
      commentId: number;
      url: string;
      path: string;
      line: number;
      side: "RIGHT" | "LEFT";
      redactedSecretsCount: number;
    }) => void;
    const onPostInlinePrComment = vi.fn(
      () =>
        new Promise<{
          commentId: number;
          url: string;
          path: string;
          line: number;
          side: "RIGHT" | "LEFT";
          redactedSecretsCount: number;
        }>((resolve) => {
          resolvePost = resolve;
        }),
    );

    const { rerender } = render(
      <CombinedDiffView
        workspaceKey="ws-pr-rev"
        workspacePath="/workspace/acme"
        files={diffFiles}
        semanticReport={report}
        prNumber={88}
        prCommitSha={shaV1}
        prRepo="acme/app"
        onPostInlinePrComment={onPostInlinePrComment}
        reviewedStore={createReviewedFilesStore("ws-pr-rev")}
        commentStore={createInlineDiffCommentStore()}
      />,
    );

    fireEvent.click(screen.getByRole("radio", { name: "Guide View" }));
    fireEvent.click(screen.getByTestId("combined-bug-catcher-toggle"));

    // Open composer for the same finding in BOTH SemanticReviewGuide and BugCatcherPanel.
    fireEvent.click(screen.getByTestId("inline-comment-pr-fnd-crit-1"));
    fireEvent.click(screen.getByTestId("bug-catcher-comment-pr-fnd-crit-1"));

    // Edit draft in Guide View for rev1.
    const guideTextarea = screen.getByTestId("inline-pr-textarea-fnd-crit-1") as HTMLTextAreaElement;
    fireEvent.change(guideTextarea, { target: { value: "Draft strictly for rev1" } });

    // Click Post in BOTH panels before the promise resolves -> shared lock allows ONLY ONE call!
    fireEvent.click(screen.getByTestId("inline-pr-submit-fnd-crit-1"));
    fireEvent.click(screen.getByTestId("bug-catcher-pr-submit-fnd-crit-1"));
    expect(onPostInlinePrComment).toHaveBeenCalledTimes(1);

    // While rev1's post is still in flight, PR updates to rev2 (force-push / new commit).
    rerender(
      <CombinedDiffView
        workspaceKey="ws-pr-rev"
        workspacePath="/workspace/acme"
        files={diffFiles}
        semanticReport={report}
        prNumber={88}
        prCommitSha={shaV2}
        prRepo="acme/app"
        onPostInlinePrComment={onPostInlinePrComment}
        reviewedStore={createReviewedFilesStore("ws-pr-rev")}
        commentStore={createInlineDiffCommentStore()}
      />,
    );

    // Old composer closed on revision change; resolving the stale rev1 request must NOT show a posted badge on rev2!
    expect(screen.queryByTestId("inline-pr-composer-fnd-crit-1")).toBeNull();
    resolvePost({
      commentId: 501,
      url: "https://github.com/acme/app/pull/88#discussion_r501",
      path: "src/policy/sessionScope.ts",
      line: 48,
      side: "RIGHT",
      redactedSecretsCount: 0,
    });
    await waitFor(() => {
      expect(screen.queryByTestId("inline-pr-posted-fnd-crit-1")).toBeNull();
      expect(screen.queryByTestId("bug-catcher-pr-posted-fnd-crit-1")).toBeNull();
    });

    // Opening composer on rev2 starts with fresh default draft (NOT rev1's edited draft!).
    fireEvent.click(screen.getByTestId("inline-comment-pr-fnd-crit-1"));
    const rev2Textarea = screen.getByTestId("inline-pr-textarea-fnd-crit-1") as HTMLTextAreaElement;
    expect(rev2Textarea.value).not.toContain("Draft strictly for rev1");
    expect(rev2Textarea.value).toContain("Empty-string policyHash bypasses session lock");
  });

  it("renders each finding strictly once across multiple hunks in the same file", () => {
    const baseReport = makeSampleReport();
    const multiHunkReport: SemanticReviewReport = {
      ...baseReport,
      files: [
        {
          ...baseReport.files[0],
          hunks: [
            baseReport.files[0].hunks[0],
            {
              id: "hunk-policy-2",
              filePath: "src/policy/sessionScope.ts",
              header: "@@ -86,2 +87,8 @@ export function pruneRevokedSessions",
              oldStart: 86,
              oldCount: 2,
              newStart: 87,
              newCount: 8,
              sectionHeader: "pruneRevokedSessions",
              symbols: ["pruneRevokedSessions"],
              additions: 6,
              deletions: 0,
              lines: [
                { kind: "added", content: "  revokedSessions.add(session.id);", newLine: 89 },
              ],
            },
          ],
        },
        ...baseReport.files.slice(1),
      ],
      groups: baseReport.groups.map((g) =>
        g.id === "grp-policy"
          ? {
              ...g,
              hunks: [
                ...g.hunks,
                {
                  hunkId: "hunk-policy-2",
                  filePath: "src/policy/sessionScope.ts",
                  role: "implementation",
                  oldStart: 86,
                  newStart: 87,
                  additions: 6,
                  deletions: 0,
                  classification: "logicEdit",
                  sectionHeader: "pruneRevokedSessions",
                },
              ],
            }
          : g,
      ),
    };

    render(
      <SemanticReviewGuide
        report={multiHunkReport}
        viewMode="guide"
        onViewModeChange={vi.fn()}
        workspacePath="/workspace/acme"
        prNumber={42}
        prCommitSha="0123456789abcdef0123456789abcdef01234567"
      />,
    );

    // fnd-crit-1 (L48) and fnd-info-1 (L89) both belong to src/policy/sessionScope.ts,
    // which now has 2 hunks -> each finding must render strictly ONCE (zero duplicates!).
    expect(screen.getAllByTestId("inline-finding-fnd-crit-1")).toHaveLength(1);
    expect(screen.getAllByTestId("inline-finding-fnd-info-1")).toHaveLength(1);

    // Opening composer on fnd-crit-1 must render strictly ONE composer!
    fireEvent.click(screen.getByTestId("inline-comment-pr-fnd-crit-1"));
    expect(screen.getAllByTestId("inline-pr-composer-fnd-crit-1")).toHaveLength(1);
  });

  it("enforces workspacePath presence and UTF-8 16 KiB byte limit in the inline PR comment composer", () => {
    const findings = makeSampleFindings();
    const fullSha = "0123456789abcdef0123456789abcdef01234567";

    // Missing workspacePath disables Comment on PR even when prNumber and commitSha are present.
    const { rerender } = render(
      <BugCatcherPanel findings={findings} prNumber={42} prCommitSha={fullSha} />,
    );
    const disabledWithoutWorkspace = screen.getByTestId(
      "bug-catcher-comment-pr-fnd-crit-1",
    ) as HTMLButtonElement;
    expect(disabledWithoutWorkspace.disabled).toBe(true);

    // With workspacePath, composer shows live UTF-8 byte counter and blocks multi-byte > 16 KiB drafts.
    rerender(
      <BugCatcherPanel
        findings={findings}
        workspacePath="/workspace/acme"
        prNumber={42}
        prCommitSha={fullSha}
      />,
    );
    fireEvent.click(screen.getByTestId("bug-catcher-comment-pr-fnd-crit-1"));

    const textarea = screen.getByTestId("bug-catcher-pr-textarea-fnd-crit-1") as HTMLTextAreaElement;
    const submitBtn = screen.getByTestId("bug-catcher-pr-submit-fnd-crit-1") as HTMLButtonElement;
    const bytesBadge = screen.getByTestId("bug-catcher-pr-bytes-fnd-crit-1");
    expect(bytesBadge.textContent).toContain("/ 16,384 bytes");
    expect(submitBtn.disabled).toBe(false);

    // Multi-byte UTF-8 payload exceeding 16,384 bytes disables submit and displays alert error.
    fireEvent.change(textarea, { target: { value: "🚀".repeat(4097) } });
    expect(bytesBadge.textContent).toContain("16,388 / 16,384 bytes");
    expect(submitBtn.disabled).toBe(true);
    expect(screen.getByTestId("bug-catcher-pr-error-fnd-crit-1").textContent).toContain(
      "exceeds maximum size",
    );
  });

  it("analyzes the rest when one file cannot be read and another never answers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const report = makeSampleReport();
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === "semantic_review_analyze_diff") return report;
        throw new Error(`unexpected ${cmd}`);
      });
      const analyses = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "semantic_review_analyze_diff");
      const source = {
        key: "local:/workspace/acme-stuck",
        cloud: false,
        fileContentsAt: vi.fn((path: string) => {
          if (path === "src/refused.ts") return Promise.reject(new Error("connection lost"));
          if (path === "src/hung.ts") return new Promise(() => {});
          return Promise.resolve({ before: "a\n", after: "b\n" });
        }),
        errorMessage: String,
      } as unknown as GitSource;
      const changedFiles = ["src/policy/sessionScope.ts", "src/refused.ts", "src/hung.ts"].map((path) => ({ path, status: "modified" as const, additions: 1, deletions: 1 }));
      render(
        <CombinedDiffView
          workspaceKey="ws-stuck"
          source={source}
          changedFiles={changedFiles}
          base="merge-base"
          head="feature"
          reviewedStore={createReviewedFilesStore("ws-stuck")}
          commentStore={createInlineDiffCommentStore()}
        />,
      );
      fireEvent.click(screen.getByRole("radio", { name: "Guide View" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(analyses()).toHaveLength(0);
      expect(screen.getByText(/Analyzing semantic diff groups/)).toBeTruthy();

      await act(async () => { await vi.advanceTimersByTimeAsync(CONTENTS_STALL_MS); });
      expect(await screen.findByTestId("inline-finding-fnd-crit-1")).toBeTruthy();
      expect(analyses()).toHaveLength(1);
      // A local analysis reads the repository itself, so it did see them.
      expect(screen.queryByTestId("analysis-gaps")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the files a cloud analysis did not see, in the guide and the Bug Catcher", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const empty = { ...makeSampleReport(), staticFindings: [] };
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === "semantic_review_analyze_diff") return empty;
        throw new Error(`unexpected ${cmd}`);
      });
      const analyses = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "semantic_review_analyze_diff");
      const source = (stuck: boolean) => ({
        key: "cloud:org-1:ws-1",
        cloud: true,
        fileContentsAt: vi.fn((path: string) => {
          if (stuck && path === "src/refused.ts") return Promise.reject(new Error("connection lost"));
          if (stuck && path === "src/hung.ts") return new Promise(() => {});
          return Promise.resolve({ before: "a\n", after: "b\n" });
        }),
        errorMessage: String,
      }) as unknown as GitSource;
      const files = () => ["src/policy/sessionScope.ts", "src/refused.ts", "src/hung.ts"].map((path) => ({ path, status: "modified" as const, additions: 1, deletions: 1 }));
      const view = (key: string, from: GitSource, changedFiles = files()) => (
        <CombinedDiffView key={key} workspaceKey={key} source={from} changedFiles={changedFiles} base="merge-base" head="feature"
          reviewedStore={createReviewedFilesStore(key)} commentStore={createInlineDiffCommentStore()} />
      );
      const stuck = source(true);
      const { rerender } = render(view("ws-stuck-cloud", stuck));
      fireEvent.click(screen.getByRole("radio", { name: "Guide View" }));
      fireEvent.click(screen.getByTestId("combined-bug-catcher-toggle"));
      await act(async () => { await vi.advanceTimersByTimeAsync(CONTENTS_STALL_MS + 1_000); });
      const nothing = (await screen.findByTestId("bug-catcher-empty")).textContent;
      expect(nothing).toContain("No findings in the files analyzed");
      expect(nothing).toContain("2 changed files were not checked.");
      expect(nothing).not.toContain("No findings detected");
      const notices = screen.getAllByTestId("analysis-gaps");
      expect(notices).toHaveLength(2);
      for (const notice of notices) {
        expect(notice.textContent).toContain("2 files are not in this analysis");
        expect([...notice.querySelectorAll("li")].map((row) => row.textContent)).toEqual(["src/refused.ts (did not load)", "src/hung.ts (did not load)"]);
      }
      expect(JSON.stringify(analyses()[0])).not.toContain("src/hung.ts");
      // A status poll lists the same files again: nothing is analyzed twice.
      rerender(view("ws-stuck-cloud", stuck, files()));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(analyses()).toHaveLength(1);

      // With every file read there is nothing to say.
      rerender(view("ws-whole-cloud", source(false)));
      fireEvent.click(screen.getByRole("radio", { name: "Guide View" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      await waitFor(() => expect(analyses()).toHaveLength(2));
      expect(screen.queryByTestId("analysis-gaps")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("wires active PR metadata from ChangesPanel into CombinedDiffView so inline PR posting is reachable in production", async () => {
    const report = makeSampleReport();
    const headOid = "0123456789abcdef0123456789abcdef01234567";
    const prUrl = "https://ghe.corp.example/acme/app/pull/55";

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "semantic_review_analyze_diff") return report;
      if (cmd === "semantic_review_post_inline_comment") {
        return {
          commentId: 7742,
          url: `${prUrl}#discussion_r7742`,
          path: "src/policy/sessionScope.ts",
          line: 48,
          side: "RIGHT",
          redactedSecretsCount: 0,
        };
      }
      throw new Error(`unexpected ${cmd}`);
    });

    const access: ReviewThreadAccess = {
      read: vi.fn(async () => ({
        url: prUrl,
        headOid,
        baseOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        threads: [],
      })),
      file: vi.fn(),
      resolve: vi.fn(),
      reply: vi.fn(),
    };

    const source = {
      key: "local:/workspace/acme-live",
      cloud: false,
      canWrite: true,
      workStatus: vi.fn(async () => ({ branch: "feat/inline-pr", defaultBranch: "main" })),
      prs: vi.fn(async () => [
        { url: prUrl, number: 55, state: "OPEN", title: "Inline PR", head: "feat/inline-pr" },
      ]),
      prAssociations: vi.fn(async () => ({ associations: [], discoveryOnly: true })),
      reviewThreads: vi.fn(() => access),
      reviewRange: vi.fn(async () => ({ target: "main", base: "merge-base", head: headOid })),
      changesBetween: vi.fn(async () => [
        { path: "src/policy/sessionScope.ts", status: "modified" as const, additions: 5, deletions: 1 },
      ]),
      fileContentsAt: vi.fn(async () => ({
        before: "export function resolveMcpPolicy() { return defaultPolicy; }\n",
        after: "export function resolveMcpPolicy(session) { if (!session.policyHash) return defaultPolicy; }\n",
      })),
      branches: vi.fn(async () => [{ name: "main", current: false, remote: false }]),
      errorMessage: String,
    } as unknown as GitSource;

    render(
      <ChangesPanel
        source={source}
        cwd="/workspace/acme-live"
        sessionId="sess-live-pr"
        events={[]}
        version={0}
        active
        live={false}
      />,
    );

    // Wait for ChangesPanel to load PR threads snapshot and files, then switch to Combined -> Guide View.
    await screen.findByTestId("changes-review-threads");
    fireEvent.click(await screen.findByRole("radio", { name: "Combined" }));
    fireEvent.click(await screen.findByRole("radio", { name: "Guide View" }));

    const commentBtn = (await screen.findByTestId(
      "inline-comment-pr-fnd-crit-1",
    )) as HTMLButtonElement;
    expect(commentBtn.disabled).toBe(false);
    // Analyzed once, after the files' text was read: a second run would replace the guide under the reader.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(invokeMock.mock.calls.filter(([command]) => command === "semantic_review_analyze_diff")).toHaveLength(1);
    expect(commentBtn.isConnected).toBe(true);

    fireEvent.click(commentBtn);
    fireEvent.click(screen.getByTestId("inline-pr-submit-fnd-crit-1"));

    await waitFor(() => {
      expect(screen.getByTestId("inline-pr-posted-fnd-crit-1")).toBeTruthy();
    });
    expect(invokeMock).toHaveBeenCalledWith("semantic_review_post_inline_comment", {
      workspacePath: "/workspace/acme-live",
      prNumber: 55,
      commitSha: headOid,
      filePath: "src/policy/sessionScope.ts",
      line: 48,
      side: "RIGHT",
      body: expect.stringContaining("Empty-string policyHash bypasses session lock"),
      repo: "ghe.corp.example/acme/app",
    });
  });
});
