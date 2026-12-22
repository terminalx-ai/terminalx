import { invoke } from "@tauri-apps/api/core";
import {
  WorkspaceRpcClientError,
  resolveUnifiedRpcClient,
  type UnifiedWorkspaceRoutingInput,
} from "@/lib/unifiedWorkspace";

export const SEMANTIC_REVIEW_CAPABILITY = "semantic-review/1" as const;

// ---------------------------------------------------------------------------
// Semantic Review Report Types (mirrors `src-tauri/src/semantic_review`)
// ---------------------------------------------------------------------------

export type FileChangeStatus = "added" | "modified" | "deleted" | "renamed" | "copied";
export type DiffLineKind = "context" | "added" | "removed";
export type MoveBlockKind = "pureMove" | "editedMove" | "pureCopy";
export type HunkChangeKind = "pureMove" | "editedMove" | "pureCopy" | "logicEdit";
export type ReviewImpact = "high" | "medium" | "low";
export type SemanticGroupKind =
  | "apiAndCallers"
  | "featureWithTests"
  | "symbolCluster"
  | "refactorMove"
  | "configAndDeps"
  | "moduleDomain"
  | "documentation";
export type HunkRole =
  | "schemaOrApi"
  | "implementation"
  | "caller"
  | "test"
  | "config"
  | "refactorMove"
  | "docs";
export type FindingSeverity = "critical" | "warning" | "info";
export type FindingCategory =
  | "security"
  | "correctness"
  | "concurrency"
  | "resourceLeak"
  | "performance"
  | "errorHandling";

export interface SemanticDiffLine {
  readonly kind: DiffLineKind;
  readonly content: string;
  readonly oldLine?: number;
  readonly newLine?: number;
}

export interface SemanticDiffHunk {
  readonly id: string;
  readonly filePath: string;
  readonly header: string;
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly sectionHeader?: string;
  readonly symbols: readonly string[];
  readonly additions: number;
  readonly deletions: number;
  readonly lines: readonly SemanticDiffLine[];
}

export interface SemanticDiffFile {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: FileChangeStatus;
  readonly isBinary: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly symbols: readonly string[];
  readonly hunks: readonly SemanticDiffHunk[];
}

export interface MoveBlockMatch {
  readonly id: string;
  readonly kind: MoveBlockKind;
  readonly sourceFile: string;
  readonly sourceHunkId: string;
  readonly sourceStartLine: number;
  readonly sourceEndLine: number;
  readonly targetFile: string;
  readonly targetHunkId: string;
  readonly targetStartLine: number;
  readonly targetEndLine: number;
  readonly isCrossFile: boolean;
  readonly matchedLineCount: number;
  readonly nonTrivialLineCount: number;
  readonly changedLineCount: number;
  readonly editRatio: number;
  readonly changedTargetLines: readonly number[];
  readonly preview: string;
}

export interface MoveCopyAnnotation {
  readonly hunkId: string;
  readonly filePath: string;
  readonly classification: HunkChangeKind;
  readonly pureMoveLineCount: number;
  readonly editedMoveLineCount: number;
  readonly copiedLineCount: number;
  readonly logicChangedLineCount: number;
  readonly editRatio: number;
  readonly collapsible: boolean;
  readonly matches: readonly MoveBlockMatch[];
}

export interface FileMoveSummary {
  readonly filePath: string;
  readonly classification: HunkChangeKind;
  readonly pureMoveLineCount: number;
  readonly editedMoveLineCount: number;
  readonly copiedLineCount: number;
  readonly logicChangedLineCount: number;
  readonly collapsible: boolean;
}

export interface MoveDetectionSummary {
  readonly blocks: readonly MoveBlockMatch[];
  readonly hunkAnnotations: readonly MoveCopyAnnotation[];
  readonly fileSummaries: readonly FileMoveSummary[];
  readonly pureMoveLineCount: number;
  readonly editedMoveLineCount: number;
  readonly copiedLineCount: number;
  readonly logicChangedLineCount: number;
  readonly refactorRatio: number;
}

export interface SemanticHunkRef {
  readonly hunkId: string;
  readonly filePath: string;
  readonly role: HunkRole;
  readonly oldStart: number;
  readonly newStart: number;
  readonly additions: number;
  readonly deletions: number;
  readonly classification: HunkChangeKind;
  readonly sectionHeader?: string;
}

export interface SemanticHunkGroup {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly kind: SemanticGroupKind;
  readonly impact: ReviewImpact;
  readonly impactReasons: readonly string[];
  readonly sharedSymbols: readonly string[];
  readonly filePaths: readonly string[];
  readonly hunks: readonly SemanticHunkRef[];
  readonly additions: number;
  readonly deletions: number;
  readonly pureMoveLineCount: number;
  readonly logicChangedLineCount: number;
  readonly findingCount: number;
  readonly criticalFindingCount: number;
}

export interface ReviewFinding {
  readonly id: string;
  readonly severity: FindingSeverity;
  readonly category: FindingCategory;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly title: string;
  readonly explanation: string;
  readonly suggestedFix?: string;
  readonly confidence: number;
  readonly harnessUsed: string;
  readonly modelUsed?: string;
}

export interface SemanticReviewSummary {
  readonly totalFiles: number;
  readonly totalHunks: number;
  readonly totalGroups: number;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly pureMoveLineCount: number;
  readonly editedMoveLineCount: number;
  readonly copiedLineCount: number;
  readonly logicChangedLineCount: number;
  readonly refactorRatio: number;
  readonly criticalFindingCount: number;
  readonly warningFindingCount: number;
  readonly infoFindingCount: number;
  readonly highImpactGroupCount: number;
}

export interface SemanticReviewReport {
  readonly version: number;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly files: readonly SemanticDiffFile[];
  readonly groups: readonly SemanticHunkGroup[];
  readonly moveDetection: MoveDetectionSummary;
  readonly staticFindings: readonly ReviewFinding[];
  readonly summary: SemanticReviewSummary;
}

export interface AiReviewPrompt {
  readonly harness: string;
  readonly model?: string;
  readonly focusGroupId?: string;
  readonly systemInstructions: string;
  readonly userPrompt: string;
  readonly estimatedChars: number;
  readonly truncated: boolean;
  readonly includedGroupIds: readonly string[];
  readonly includedFileCount: number;
}

export interface ParsedAiFindings {
  readonly findings: readonly ReviewFinding[];
  readonly discardedCount: number;
  readonly warnings: readonly string[];
}

export interface AutofixPayload {
  readonly prompt: string;
  readonly findingIds: readonly string[];
  readonly targetFiles: readonly string[];
  readonly findingCount: number;
  readonly criticalCount: number;
  readonly warningCount: number;
  readonly infoCount: number;
}

export type InlineReviewCommentSide = "RIGHT" | "LEFT";

export interface PostInlineReviewCommentParams {
  readonly workspacePath?: string | null;
  readonly prNumber: number;
  readonly commitSha: string;
  readonly filePath: string;
  readonly line: number;
  readonly side: InlineReviewCommentSide;
  readonly body: string;
  readonly repo?: string | null;
  readonly remote?: UnifiedWorkspaceRoutingInput;
}

export interface InlineReviewCommentResult {
  readonly commentId: number;
  readonly url: string;
  readonly path: string;
  readonly line: number;
  readonly side: InlineReviewCommentSide;
  readonly redactedSecretsCount: number;
}

// ---------------------------------------------------------------------------
// Desktop Tauri IPC Wrappers
// ---------------------------------------------------------------------------

export interface AnalyzeSemanticDiffParams {
  readonly cwd?: string | null;
  readonly baseRef?: string | null;
  readonly headRef?: string | null;
  readonly rawDiff?: string | null;
  readonly repo?: string | null;
  readonly remote?: UnifiedWorkspaceRoutingInput;
}

export interface BuildAiReviewPromptParams {
  readonly report: SemanticReviewReport;
  readonly harness: string;
  readonly model?: string | null;
  readonly focusGroupId?: string | null;
}

export interface ParseAiFindingsParams {
  readonly rawOutput: string;
  readonly harness: string;
  readonly model?: string | null;
}

export interface BuildAutofixPromptParams {
  readonly findings: readonly ReviewFinding[];
  readonly workspaceDir?: string | null;
}

/** Check whether a remote workspace advertises `semantic-review/1`. */
export async function isRemoteSemanticReviewSupported(
  remote?: UnifiedWorkspaceRoutingInput,
): Promise<boolean> {
  const ctx = await resolveUnifiedRpcClient(remote);
  if (!ctx.isRemote) return true;
  return Boolean(ctx.client && ctx.hasCapability(SEMANTIC_REVIEW_CAPABILITY));
}

/**
 * Analyze a workspace git diff or raw unified diff into semantic groups, moves,
 * and static findings. Routes to `semanticReview.analyze` over `WorkspaceRpcClient`
 * when a remote target advertises `semantic-review/1`, with graceful fallback to
 * local `rawDiff` analysis for older remote runtimes.
 */
export async function analyzeSemanticDiff(
  params: AnalyzeSemanticDiffParams,
): Promise<SemanticReviewReport> {
  if (params.remote) {
    const ctx = await resolveUnifiedRpcClient(params.remote);
    if (ctx.isRemote) {
      if (ctx.client && ctx.hasCapability(SEMANTIC_REVIEW_CAPABILITY)) {
        return ctx.client.semanticReview.analyze<SemanticReviewReport>({
          baseRef: params.baseRef ?? null,
          headRef: params.headRef ?? null,
          rawDiff: params.rawDiff ?? null,
          repo: params.repo ?? ctx.repo ?? null,
          ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
        });
      }
      if (params.rawDiff !== undefined && params.rawDiff !== null) {
        return invoke<SemanticReviewReport>("semantic_review_analyze_diff", {
          cwd: null,
          baseRef: params.baseRef ?? null,
          headRef: params.headRef ?? null,
          rawDiff: params.rawDiff,
        });
      }
      throw new WorkspaceRpcClientError(
        "capability_not_granted",
        "Remote workspace does not advertise semantic-review/1 capability.",
        "semanticReview.analyze",
      );
    }
  }
  return invoke<SemanticReviewReport>("semantic_review_analyze_diff", {
    cwd: params.cwd ?? null,
    baseRef: params.baseRef ?? null,
    headRef: params.headRef ?? null,
    rawDiff: params.rawDiff ?? null,
  });
}

/** Build a bounded BYO-harness AI review prompt targeting all groups or a single focus group. */
export function buildSemanticReviewAiPrompt(params: BuildAiReviewPromptParams): Promise<AiReviewPrompt> {
  return invoke<AiReviewPrompt>("semantic_review_build_ai_prompt", {
    report: params.report,
    harness: params.harness,
    model: params.model ?? null,
    focusGroupId: params.focusGroupId ?? null,
  });
}

/** Safely extract and validate structured review findings JSON returned by any agent harness. */
export function parseSemanticReviewAiFindings(params: ParseAiFindingsParams): Promise<ParsedAiFindings> {
  return invoke<ParsedAiFindings>("semantic_review_parse_ai_findings", {
    rawOutput: params.rawOutput,
    harness: params.harness,
    model: params.model ?? null,
  });
}

/** Build a surgical 1-click autofix instruction prompt anchored to files and line ranges. */
export function buildSemanticAutofixPrompt(params: BuildAutofixPromptParams): Promise<AutofixPayload> {
  return invoke<AutofixPayload>("semantic_review_build_autofix_prompt", {
    findings: params.findings,
    workspaceDir: params.workspaceDir ?? null,
  });
}

/**
 * Post a secret-redacted inline line-level GitHub PR review comment via `gh api --input -`
 * locally, or via `semanticReview.postComment` on a remote workspace advertising
 * `semantic-review/1`.
 */
export async function postSemanticReviewInlineComment(
  params: PostInlineReviewCommentParams,
): Promise<InlineReviewCommentResult> {
  if (params.remote) {
    const ctx = await resolveUnifiedRpcClient(params.remote);
    if (ctx.isRemote) {
      if (!ctx.client || !ctx.hasCapability(SEMANTIC_REVIEW_CAPABILITY)) {
        throw new WorkspaceRpcClientError(
          "capability_not_granted",
          "Remote workspace does not advertise semantic-review/1 capability.",
          "semanticReview.postComment",
        );
      }
      return ctx.client.semanticReview.postComment<InlineReviewCommentResult>({
        prNumber: params.prNumber,
        commitSha: params.commitSha,
        filePath: params.filePath,
        line: params.line,
        side: params.side,
        body: params.body,
        repo: params.repo ?? null,
        ...(ctx.repo ? { checkout: ctx.repo } : {}),
        ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      });
    }
  }
  return invoke<InlineReviewCommentResult>("semantic_review_post_inline_comment", {
    workspacePath: params.workspacePath ?? "",
    prNumber: params.prNumber,
    commitSha: params.commitSha,
    filePath: params.filePath,
    line: params.line,
    side: params.side,
    body: params.body,
    repo: params.repo ?? null,
  });
}

/** Maximum byte budget for inline PR review comments (mirrors backend 16 KiB limit). */
export const MAX_INLINE_PR_COMMENT_BYTES = 16 * 1024;

/** Tooltip shown when Comment on PR is disabled because no active PR context is available. */
export const PR_COMMENT_DISABLED_TOOLTIP = "Open an active PR to post inline review comments";

const utf8Encoder = new TextEncoder();

/** Return the exact UTF-8 byte length of an inline PR review comment draft. */
export function getInlinePrCommentByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

/** Return true when `draft` is non-empty after trimming and fits within the 16 KiB UTF-8 byte limit. */
export function isInlinePrCommentBodyValid(draft: string): boolean {
  if (draft.trim().length === 0) return false;
  return getInlinePrCommentByteLength(draft) <= MAX_INLINE_PR_COMMENT_BYTES;
}

/**
 * Return true when active PR context (`prNumber`, hex `commitSha`, and either a
 * non-empty local `workspacePath` or a remote workspace advertising
 * `semantic-review/1`) is ready for inline PR comments.
 */
export function isPrReviewContextReady(
  prNumber?: number | null,
  commitSha?: string | null,
  workspacePath?: string | null,
  options?: { remoteCapable?: boolean },
): boolean {
  const hasWorkspace =
    options?.remoteCapable === true ||
    (typeof workspacePath === "string" && workspacePath.trim().length > 0);
  if (!hasWorkspace) {
    return false;
  }
  if (typeof prNumber !== "number" || !Number.isInteger(prNumber) || prNumber <= 0) {
    return false;
  }
  if (typeof commitSha !== "string") {
    return false;
  }
  return /^[0-9a-fA-F]{7,40}$/.test(commitSha.trim());
}

/**
 * Extract a validated `owner/repo` (for github.com) or `host/owner/repo`
 * (for GitHub Enterprise) slug from a pull request HTTPS URL.
 */
export function parsePrRepoFromUrl(prUrl?: string | null): string | null {
  if (!prUrl) return null;
  try {
    const parsed = new URL(prUrl.trim());
    if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password) {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (!host || !host.includes(".")) return null;
    const segments = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/");
    if (segments.length < 4 || segments[2] !== "pull") return null;
    const [owner, repo] = segments;
    const segRe = /^[A-Za-z0-9._-]+$/;
    if (
      !owner ||
      !repo ||
      owner === "." ||
      owner === ".." ||
      repo === "." ||
      repo === ".." ||
      owner.startsWith("-") ||
      repo.startsWith("-") ||
      !segRe.test(owner) ||
      !segRe.test(repo)
    ) {
      return null;
    }
    return host === "github.com" ? `${owner}/${repo}` : `${host}/${owner}/${repo}`;
  } catch {
    return null;
  }
}

export interface PrCommentRevisionContext {
  readonly prRepo?: string | null;
  readonly prNumber?: number | null;
  readonly prCommitSha?: string | null;
}

/** Build the PR revision identifier (`${prRepo}:${prNumber}:${prCommitSha}`). */
export function buildPrCommentRevisionId(context: PrCommentRevisionContext): string {
  return `${context.prRepo?.trim() ?? ""}:${context.prNumber ?? ""}:${context.prCommitSha?.trim() ?? ""}`;
}

/**
 * Build a PR-revision-scoped composite key (`${prRepo}:${prNumber}:${prCommitSha}:${anchorId}`)
 * so drafts, posting locks, errors, and posted badges never bleed across PR revisions.
 */
export function buildPrCommentRevisionKey(
  anchorId: string,
  context: PrCommentRevisionContext,
): string {
  return `${buildPrCommentRevisionId(context)}:${anchorId}`;
}

/**
 * Assign each group finding to at most one hunk in its file by anchored line range
 * (`finding.startLine >= hunk.newStart && finding.startLine <= hunk.newStart + newLines`),
 * falling back to attaching unanchored findings only to the first hunk of that file.
 */
export function assignFindingsToHunks(
  hunks: readonly SemanticHunkRef[],
  findings: readonly ReviewFinding[],
  hunkLookup: ReadonlyMap<string, Pick<SemanticDiffHunk, "newStart" | "newCount" | "oldStart" | "oldCount">>,
): Map<string, ReviewFinding[]> {
  const assigned = new Map<string, ReviewFinding[]>();
  const hunksByFile = new Map<string, SemanticHunkRef[]>();
  for (const hunk of hunks) {
    const list = hunksByFile.get(hunk.filePath) ?? [];
    list.push(hunk);
    hunksByFile.set(hunk.filePath, list);
  }

  const getHunkBounds = (hunk: SemanticHunkRef) => {
    const full = hunkLookup.get(hunk.hunkId);
    const newStart = full?.newStart ?? hunk.newStart;
    const newLines = full ? full.newCount : Math.max(hunk.additions, 0);
    const oldStart = full?.oldStart ?? hunk.oldStart;
    const oldLines = full ? full.oldCount : Math.max(hunk.deletions, 0);
    return { newStart, newLines, oldStart, oldLines };
  };

  for (const finding of findings) {
    const fileHunks = hunksByFile.get(finding.filePath);
    if (!fileHunks || fileHunks.length === 0) continue;

    const line = finding.startLine;
    // 1. Prefer strict half-open new-file range [newStart, newStart + newLines) so adjacent hunks do not collide.
    let target = fileHunks.find((hunk) => {
      const { newStart, newLines } = getHunkBounds(hunk);
      return newStart > 0 && newLines > 0 && line >= newStart && line < newStart + newLines;
    });

    // 2. Next check inclusive boundary [newStart, newStart + newLines] (and pure deletion hunk old range).
    if (!target) {
      target = fileHunks.find((hunk) => {
        const { newStart, newLines, oldStart, oldLines } = getHunkBounds(hunk);
        if (newStart > 0 && line >= newStart && line <= newStart + newLines) {
          return true;
        }
        return newLines === 0 && oldStart > 0 && line >= oldStart && line <= oldStart + oldLines;
      });
    }

    // 3. Fallback: attach unanchored findings only to the first hunk of the file.
    if (!target) {
      target = fileHunks[0];
    }

    const bucket = assigned.get(target.hunkId) ?? [];
    bucket.push(finding);
    assigned.set(target.hunkId, bucket);
  }

  return assigned;
}

/** Format a review finding into an editable Markdown draft for an inline GitHub PR comment. */
export function formatFindingInlineCommentDraft(finding: ReviewFinding): string {
  const severityLabel =
    finding.severity === "critical"
      ? "Critical"
      : finding.severity === "warning"
        ? "Warning"
        : "Info";
  const categoryLabel =
    finding.category === "resourceLeak"
      ? "Resource Leak"
      : finding.category === "errorHandling"
        ? "Error Handling"
        : finding.category.charAt(0).toUpperCase() + finding.category.slice(1);

  const lines: string[] = [
    `**[${severityLabel} · ${categoryLabel}] ${finding.title.trim()}**`,
    "",
    finding.explanation.trim(),
  ];

  const fix = finding.suggestedFix?.trim();
  if (fix) {
    lines.push("", `**Suggested fix:** ${fix}`);
  }
  return lines.join("\n");
}

/** Resolve the best GitHub diff anchor `(line, side)` for a semantic hunk card. */
export function resolveHunkCommentAnchor(
  hunkRef: Pick<SemanticHunkRef, "oldStart" | "newStart" | "additions" | "deletions">,
  fullHunk?: Pick<SemanticDiffHunk, "lines">,
): { line: number; side: InlineReviewCommentSide } {
  const firstAdded = fullHunk?.lines.find((l) => l.kind === "added" && typeof l.newLine === "number" && l.newLine > 0);
  if (firstAdded?.newLine) {
    return { line: firstAdded.newLine, side: "RIGHT" };
  }
  if (hunkRef.newStart > 0 && (hunkRef.additions > 0 || hunkRef.deletions === 0)) {
    return { line: hunkRef.newStart, side: "RIGHT" };
  }
  const firstRemoved = fullHunk?.lines.find((l) => l.kind === "removed" && typeof l.oldLine === "number" && l.oldLine > 0);
  if (firstRemoved?.oldLine) {
    return { line: firstRemoved.oldLine, side: "LEFT" };
  }
  if (hunkRef.newStart > 0) {
    return { line: hunkRef.newStart, side: "RIGHT" };
  }
  return { line: Math.max(1, hunkRef.oldStart), side: "LEFT" };
}

// ---------------------------------------------------------------------------
// Pure Client-Side Helpers & Offline Fallbacks
// ---------------------------------------------------------------------------

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

const IMPACT_RANK: Record<ReviewImpact, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

export interface SeverityCounts {
  readonly critical: number;
  readonly warning: number;
  readonly info: number;
  readonly total: number;
}

/** Order findings from highest severity to lowest, then by file path and start line. */
export function sortFindingsBySeverity(findings: readonly ReviewFinding[]): ReviewFinding[] {
  return [...findings].sort((a, b) => {
    const sev = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sev !== 0) return sev;
    const file = a.filePath.localeCompare(b.filePath);
    if (file !== 0) return file;
    return a.startLine - b.startLine || a.title.localeCompare(b.title);
  });
}

/** Filter findings by allowed severities while preserving deterministic ordering. */
export function filterFindingsBySeverity(
  findings: readonly ReviewFinding[],
  allowed: ReadonlySet<FindingSeverity> | readonly FindingSeverity[],
): ReviewFinding[] {
  const set = allowed instanceof Set ? allowed : new Set(allowed);
  return sortFindingsBySeverity(findings.filter((f) => set.has(f.severity)));
}

/** Count findings per severity tier. */
export function countFindingsBySeverity(findings: readonly ReviewFinding[]): SeverityCounts {
  let critical = 0;
  let warning = 0;
  let info = 0;
  for (const f of findings) {
    if (f.severity === "critical") critical += 1;
    else if (f.severity === "warning") warning += 1;
    else info += 1;
  }
  return { critical, warning, info, total: findings.length };
}

/** Group findings by file path, sorted within each file by severity and start line. */
export function groupFindingsByFile(findings: readonly ReviewFinding[]): Map<string, ReviewFinding[]> {
  const byFile = new Map<string, ReviewFinding[]>();
  for (const finding of sortFindingsBySeverity(findings)) {
    const list = byFile.get(finding.filePath) ?? [];
    list.push(finding);
    byFile.set(finding.filePath, list);
  }
  return byFile;
}

/** Order semantic hunk groups by review impact, findings, and logic change volume. */
export function sortGroupsByImpact(groups: readonly SemanticHunkGroup[]): SemanticHunkGroup[] {
  return [...groups].sort((a, b) => {
    const impact = IMPACT_RANK[a.impact] - IMPACT_RANK[b.impact];
    if (impact !== 0) return impact;
    if (b.criticalFindingCount !== a.criticalFindingCount) {
      return b.criticalFindingCount - a.criticalFindingCount;
    }
    if (b.findingCount !== a.findingCount) {
      return b.findingCount - a.findingCount;
    }
    if (b.logicChangedLineCount !== a.logicChangedLineCount) {
      return b.logicChangedLineCount - a.logicChangedLineCount;
    }
    return a.title.localeCompare(b.title);
  });
}

/** Return true when a group consists exclusively of pure move/copy refactors with zero logic edits. */
export function isPureRefactorGroup(group: SemanticHunkGroup): boolean {
  return group.kind === "refactorMove" && group.logicChangedLineCount === 0 && group.pureMoveLineCount > 0;
}

/** Return integer percentage (0-100) of changed lines that are pure moves/copies. */
export function computeRefactorPercentage(summary: Pick<SemanticReviewSummary, "refactorRatio">): number {
  if (!Number.isFinite(summary.refactorRatio)) return 0;
  return Math.round(Math.min(1, Math.max(0, summary.refactorRatio)) * 100);
}

/** Select all findings belonging to the hunks/files of a specific semantic group. */
export function findingsForGroup(
  report: SemanticReviewReport,
  groupId: string,
  extraFindings: readonly ReviewFinding[] = [],
): ReviewFinding[] {
  const group = report.groups.find((g) => g.id === groupId);
  if (!group) return [];
  const all = [...report.staticFindings, ...extraFindings];
  const matched = all.filter((finding) =>
    group.hunks.some((hunk) => {
      if (hunk.filePath !== finding.filePath) return false;
      const approxEnd = hunk.newStart + hunk.additions + hunk.deletions + 10;
      return finding.startLine >= Math.max(1, hunk.newStart - 3) && finding.startLine <= approxEnd;
    }),
  );
  return sortFindingsBySeverity(matched);
}

/** Merge static and AI findings while deduplicating identical (file, line, title) entries. */
export function mergeReviewFindings(
  staticFindings: readonly ReviewFinding[],
  aiFindings: readonly ReviewFinding[],
): ReviewFinding[] {
  const seen = new Set<string>();
  const merged: ReviewFinding[] = [];
  for (const finding of [...staticFindings, ...aiFindings]) {
    const key = `${finding.filePath}\0${finding.startLine}\0${finding.endLine}\0${finding.title.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(finding);
  }
  return sortFindingsBySeverity(merged);
}

/** Maximum raw AI model output length accepted by the client parser (2 MiB). */
export const MAX_AI_RAW_OUTPUT_CHARS = 2 * 1024 * 1024;

/** Maximum character budget for generated 1-click autofix prompts. */
export const MAX_AUTOFIX_PROMPT_CHARS = 32_000;

/** Pure client-side fallback for building a surgical 1-click autofix payload without IPC. */
export function buildClientAutofixPrompt(
  findings: readonly ReviewFinding[],
  workspaceDir?: string | null,
): AutofixPayload {
  if (findings.length === 0) {
    throw new Error("Select at least one review finding to generate an autofix prompt.");
  }

  const ordered = sortFindingsBySeverity(findings);
  const byFile = groupFindingsByFile(ordered);

  const prefixLines: string[] = [
    "Apply surgical fixes for the following semantic review findings.",
  ];
  const dir = workspaceDir?.trim();
  if (dir) {
    prefixLines.push(`Workspace: ${dir}`);
  }
  const constraintsLine =
    "Constraints: make minimal, well-scoped edits strictly addressing the listed lines; preserve unrelated behavior; add or update targeted tests where appropriate; run relevant checks to verify.";
  const scopeReserve = 160;
  const truncationNotice = "\n... (additional findings truncated to fit prompt limit)\n";
  const prefixText = `${prefixLines.join("\n")}\n`;
  const bodyBudget = Math.max(
    0,
    MAX_AUTOFIX_PROMPT_CHARS - prefixText.length - constraintsLine.length - 1 - scopeReserve - truncationNotice.length,
  );

  let body = "";
  const includedIds: string[] = [];
  const includedFiles: string[] = [];
  let criticalCount = 0;
  let warningCount = 0;
  let infoCount = 0;
  let truncated = false;

  outer: for (const [filePath, fileFindings] of byFile.entries()) {
    const header = `\n### ${filePath}\n`;
    let headerWritten = false;
    for (const f of fileFindings) {
      const span = f.startLine === f.endLine ? `L${f.startLine}` : `L${f.startLine}-L${f.endLine}`;
      let entry = `- [${f.severity} / ${f.category}] \`${f.filePath}:${span}\` — ${f.title}\n  Reason: ${f.explanation}\n`;
      if (f.suggestedFix?.trim()) {
        entry += `  Suggested fix: ${f.suggestedFix.trim()}\n`;
      }
      const needed = headerWritten ? entry.length : header.length + entry.length;
      if (body.length + needed > bodyBudget) {
        truncated = true;
        break outer;
      }
      if (!headerWritten) {
        body += header;
        includedFiles.push(filePath);
        headerWritten = true;
      }
      body += entry;
      includedIds.push(f.id);
      if (f.severity === "critical") criticalCount += 1;
      else if (f.severity === "warning") warningCount += 1;
      else infoCount += 1;
    }
  }

  if (includedIds.length === 0) {
    throw new Error("No findings fit within the autofix prompt size limit.");
  }

  if (truncated) {
    body += truncationNotice;
  }

  const scopeLine = `Scope: ${includedIds.length} finding(s) across ${includedFiles.length} file(s) (${criticalCount} critical, ${warningCount} warning, ${infoCount} info).\n`;
  const prompt = `${prefixText}${scopeLine}${constraintsLine}\n${body}`;

  return {
    prompt,
    findingIds: includedIds,
    targetFiles: includedFiles,
    findingCount: includedIds.length,
    criticalCount,
    warningCount,
    infoCount,
  };
}

function normalizeSeverity(raw: unknown): FindingSeverity | null {
  if (typeof raw !== "string") return null;
  switch (raw.trim().toLowerCase()) {
    case "critical":
    case "error":
    case "blocker":
      return "critical";
    case "warning":
    case "warn":
      return "warning";
    case "info":
    case "note":
    case "suggestion":
      return "info";
    default:
      return null;
  }
}

function normalizeCategory(raw: unknown): FindingCategory | null {
  if (typeof raw !== "string") return null;
  switch (raw.trim().toLowerCase().replace(/[-_]/g, "")) {
    case "security":
      return "security";
    case "correctness":
    case "bug":
    case "logic":
      return "correctness";
    case "concurrency":
    case "race":
      return "concurrency";
    case "resourceleak":
    case "leak":
    case "memory":
      return "resourceLeak";
    case "performance":
    case "perf":
      return "performance";
    case "errorhandling":
    case "errors":
      return "errorHandling";
    default:
      return null;
  }
}

function extractClientFencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf("```", cursor);
    if (open === -1) break;
    const lineEnd = text.indexOf("\n", open + 3);
    if (lineEnd === -1) break;
    const info = text.slice(open + 3, lineEnd).trim().toLowerCase();
    const bodyStart = lineEnd + 1;
    const close = text.indexOf("```", bodyStart);
    if (close === -1) break;
    if (info === "" || info === "json") {
      blocks.push(text.slice(bodyStart, close));
    }
    cursor = close + 3;
  }
  return blocks;
}

function extractClientJson(rawOutput: string): unknown {
  if (rawOutput.length > MAX_AI_RAW_OUTPUT_CHARS) {
    throw new Error(
      `Model output exceeds maximum supported size (${MAX_AI_RAW_OUTPUT_CHARS} characters).`,
    );
  }
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    throw new Error("Model output was empty.");
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to linear fenced block extraction.
  }

  for (const block of extractClientFencedBlocks(trimmed)) {
    try {
      return JSON.parse(block.trim());
    } catch {
      // Try next block.
    }
  }

  throw new Error("No valid JSON findings payload found in model output.");
}

/** Pure client-side fallback parser for AI review JSON output. */
export function parseClientAiFindings(
  rawOutput: string,
  harness: string,
  model?: string | null,
): ParsedAiFindings {
  const cleanHarness = harness.trim();
  if (!cleanHarness) {
    throw new Error("Harness identifier must not be empty.");
  }
  const cleanModel = model?.trim() || undefined;
  const parsed = extractClientJson(rawOutput);

  const rawList = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { findings?: unknown }).findings)
      ? (parsed as { findings: unknown[] }).findings
      : null;

  if (!rawList) {
    throw new Error("JSON payload must be an array or an object with a 'findings' array.");
  }

  const findings: ReviewFinding[] = [];
  const warnings: string[] = [];
  let discardedCount = 0;
  const seen = new Set<string>();

  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (typeof item !== "object" || item === null) {
      discardedCount += 1;
      warnings.push(`Item #${i} discarded: entry is not a JSON object`);
      continue;
    }
    const obj = item as Record<string, unknown>;
    const severity = normalizeSeverity(obj.severity);
    const category = normalizeCategory(obj.category);
    const filePath = typeof (obj.filePath ?? obj.file_path) === "string"
      ? String(obj.filePath ?? obj.file_path).trim()
      : "";
    const startLineRaw = Number(obj.startLine ?? obj.start_line);
    const endLineRaw = obj.endLine ?? obj.end_line;
    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    const explanation = typeof obj.explanation === "string" ? obj.explanation.trim() : "";

    if (!severity || !category || !filePath || !Number.isInteger(startLineRaw) || startLineRaw < 1 || !title || !explanation) {
      discardedCount += 1;
      warnings.push(`Item #${i} discarded: missing or invalid required fields`);
      continue;
    }

    const endLine =
      endLineRaw !== undefined && Number.isInteger(Number(endLineRaw)) && Number(endLineRaw) >= startLineRaw
        ? Number(endLineRaw)
        : startLineRaw;
    const confRaw = obj.confidence === undefined ? 0.75 : Number(obj.confidence);
    if (!Number.isFinite(confRaw)) {
      discardedCount += 1;
      warnings.push(`Item #${i} discarded: invalid confidence`);
      continue;
    }
    const confidence = Math.min(1, Math.max(0, confRaw));
    const suggestedFix = typeof (obj.suggestedFix ?? obj.suggested_fix) === "string"
      ? String(obj.suggestedFix ?? obj.suggested_fix).trim() || undefined
      : undefined;

    const dedupeKey = `${filePath}\0${startLineRaw}\0${endLine}\0${title.toLowerCase()}`;
    if (seen.has(dedupeKey)) {
      discardedCount += 1;
      continue;
    }
    seen.add(dedupeKey);

    const id = typeof obj.id === "string" && obj.id.trim()
      ? obj.id.trim()
      : `fnd-client-${i}-${startLineRaw}`;

    findings.push({
      id,
      severity,
      category,
      filePath,
      startLine: startLineRaw,
      endLine,
      title,
      explanation,
      suggestedFix,
      confidence,
      harnessUsed: cleanHarness,
      modelUsed: cleanModel,
    });
  }

  return {
    findings: sortFindingsBySeverity(findings),
    discardedCount,
    warnings,
  };
}
