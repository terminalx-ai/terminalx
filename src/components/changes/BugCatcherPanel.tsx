import { useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Info,
  MessageSquarePlus,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  WandSparkles,
  X,
} from "@/icons";
import { AnalysisGapsNotice, type AnalysisGap } from "./AnalysisGaps";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { openExternalWebUrl, validateExternalWebUrl } from "@/lib/externalUrl";
import {
  MAX_INLINE_PR_COMMENT_BYTES,
  PR_COMMENT_DISABLED_TOOLTIP,
  buildClientAutofixPrompt,
  buildPrCommentRevisionId,
  buildPrCommentRevisionKey,
  buildSemanticAutofixPrompt,
  countFindingsBySeverity,
  filterFindingsBySeverity,
  formatFindingInlineCommentDraft,
  getInlinePrCommentByteLength,
  isInlinePrCommentBodyValid,
  isPrReviewContextReady,
  postSemanticReviewInlineComment,
  sortFindingsBySeverity,
  type AutofixPayload,
  type FindingCategory,
  type FindingSeverity,
  type InlineReviewCommentResult,
  type InlineReviewCommentSide,
  type PostInlineReviewCommentParams,
  type ReviewFinding,
} from "@/lib/semanticReview";
import type { UnifiedWorkspaceRoutingInput } from "@/lib/unifiedWorkspace";

export type BugCatcherSeverityFilter = "all" | FindingSeverity;

export interface BugCatcherPanelProps {
  /** Review findings to display (static and/or BYO harness AI findings). */
  findings: readonly ReviewFinding[];
  /** Workspace root passed when generating surgical autofix prompts & inline PR comments. */
  workspaceDir?: string | null;
  /** Optional alias for local workspace path used by inline PR comment posting. */
  workspacePath?: string | null;
  /** Optional remote workspace routing context for `semantic-review/1` RPC calls. */
  remoteSemanticRouting?: UnifiedWorkspaceRoutingInput;
  /** True when the connected remote runtime advertises `semantic-review/1`. */
  remoteSemanticCapable?: boolean;
  /** Controlled set of finding IDs already dispatched for autofix. */
  dispatchedIds?: ReadonlySet<string>;
  /** Whether semantic analysis is currently running. */
  loading?: boolean;
  /** Changed files the analysis did not see. */
  gaps?: readonly AnalysisGap[];
  /** Optional error message if semantic analysis failed. */
  error?: string | null;
  /** Optional retry action when analysis errored. */
  onRetry?: () => void;
  /** Called when the user triggers 1-click Autofix in Session for one or more findings. */
  onAutofix?: (payload: AutofixPayload, findings: readonly ReviewFinding[]) => void | Promise<void>;
  /** Optional callback to revert/reset a dispatched finding's inline state. */
  onResetAutofix?: (findingId: string) => void;
  /** Jump to the finding's file and line in the diff viewer. */
  onInspectFinding?: (finding: ReviewFinding) => void;
  /** Active GitHub PR number for posting inline review comments. */
  prNumber?: number | null;
  /** Active GitHub PR commit SHA for anchoring inline review comments. */
  commitSha?: string | null;
  /** Optional alias for the active GitHub PR commit SHA. */
  prCommitSha?: string | null;
  /** Optional GitHub repository slug (`owner/repo` or `host/owner/repo`) for inline review comments. */
  prRepo?: string | null;
  /** Controlled map of posted inline PR comments keyed by revision-scoped anchor key. */
  postedPrComments?: Readonly<Record<string, InlineReviewCommentResult>>;
  /** Callback invoked when an inline PR comment is posted so sibling views stay in sync. */
  onPrCommentPosted?: (revisionKey: string, result: InlineReviewCommentResult) => void;
  /** Shared in-flight posting lock keys lifted through CombinedDiffView to prevent duplicate submissions. */
  postingPrKeys?: ReadonlySet<string>;
  /** Acquire a synchronous in-flight posting lock for a revision-scoped anchor key. */
  onAcquirePrPostLock?: (revisionKey: string) => boolean;
  /** Release an in-flight posting lock for a revision-scoped anchor key. */
  onReleasePrPostLock?: (revisionKey: string) => void;
  /** Optional override poster function (defaults to `postSemanticReviewInlineComment`). */
  onPostPrComment?: (params: PostInlineReviewCommentParams) => Promise<InlineReviewCommentResult>;
  /** Optional close button handler when shown as a side drawer/rail. */
  onClose?: () => void;
  className?: string;
}

export interface InlinePrCommentComposerProps {
  anchorKey: string;
  prNumber: number;
  filePath: string;
  line: number;
  side: InlineReviewCommentSide;
  draft: string;
  onDraftChange: (next: string) => void;
  posting: boolean;
  error: string | null;
  onSubmit: () => void;
  onCancel: () => void;
  testIdPrefix: string;
  placeholder?: string;
  /** Local workspace path validated before enabling submission. */
  workspacePath?: string | null;
  /** Active PR head commit SHA validated before enabling submission. */
  commitSha?: string | null;
  /** True when the connected remote runtime advertises `semantic-review/1`. */
  remoteCapable?: boolean;
}

/**
 * Shared Onyx inline PR review comment draft composer used by BugCatcherPanel
 * and SemanticReviewGuide. Requires an explicit Post PR Comment click and
 * never auto-posts.
 */
export function InlinePrCommentComposer({
  anchorKey,
  prNumber,
  filePath,
  line,
  side,
  draft,
  onDraftChange,
  posting,
  error,
  onSubmit,
  onCancel,
  testIdPrefix,
  placeholder,
  workspacePath,
  commitSha,
  remoteCapable = false,
}: InlinePrCommentComposerProps) {
  const byteLength = useMemo(() => getInlinePrCommentByteLength(draft), [draft]);
  const exceedsByteLimit = byteLength > MAX_INLINE_PR_COMMENT_BYTES;
  const contextValid =
    workspacePath !== undefined || commitSha !== undefined
      ? isPrReviewContextReady(prNumber, commitSha, workspacePath, { remoteCapable })
      : true;
  const canSubmit = !posting && contextValid && isInlinePrCommentBodyValid(draft);
  const byteLimitError = exceedsByteLimit
    ? `Comment exceeds maximum size (${byteLength.toLocaleString()} / ${MAX_INLINE_PR_COMMENT_BYTES.toLocaleString()} bytes).`
    : null;
  const displayedError = error ?? byteLimitError;

  return (
    <div
      data-testid={`${testIdPrefix}-composer-${anchorKey}`}
      className="space-y-2 rounded-lg border border-info/30 bg-shell p-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-3xs">
          <MessageSquarePlus aria-hidden className="size-3 shrink-0 text-info" />
          <span className="shrink-0 font-medium text-foreground">PR #{prNumber}</span>
          <span className="min-w-0 truncate font-mono text-muted-foreground" title={`${filePath}:L${line}`}>
            {filePath}:L{line}
          </span>
          <span className="shrink-0 rounded border border-hairline bg-muted px-1 py-0.5 font-mono text-3xs text-muted-foreground">
            {side}
          </span>
        </div>
        <button
          type="button"
          aria-label="Cancel PR comment"
          onClick={onCancel}
          disabled={posting}
          className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        >
          <X aria-hidden className="size-3" />
        </button>
      </div>

      <textarea
        data-testid={`${testIdPrefix}-textarea-${anchorKey}`}
        aria-label={`Inline PR review comment for ${filePath} line ${line}`}
        aria-invalid={exceedsByteLimit || undefined}
        rows={4}
        value={draft}
        disabled={posting}
        placeholder={placeholder ?? `Write an inline review comment for ${filePath}:L${line}…`}
        onChange={(e) => onDraftChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            if (!posting) onCancel();
          } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canSubmit) {
            e.preventDefault();
            onSubmit();
          }
        }}
        className="w-full resize-y rounded-md border border-hairline-strong bg-card px-2.5 py-1.5 text-2xs leading-relaxed text-foreground placeholder:text-placeholder outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      />

      {displayedError && (
        <div
          role="alert"
          data-testid={`${testIdPrefix}-error-${anchorKey}`}
          className="rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-3xs text-destructive"
        >
          {displayedError}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-3xs">
          <span className="text-faint">Secrets are redacted before posting.</span>
          <span
            data-testid={`${testIdPrefix}-bytes-${anchorKey}`}
            className={cn(
              "font-mono tabular-nums",
              exceedsByteLimit ? "font-medium text-destructive" : "text-faint",
            )}
          >
            {byteLength.toLocaleString()} / {MAX_INLINE_PR_COMMENT_BYTES.toLocaleString()} bytes
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="ghost"
            disabled={posting}
            data-testid={`${testIdPrefix}-cancel-${anchorKey}`}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            size="xs"
            variant="default"
            disabled={!canSubmit}
            data-testid={`${testIdPrefix}-submit-${anchorKey}`}
            onClick={onSubmit}
          >
            {posting ? (
              <>
                <ProcessingMark size={12} tone="current" decorative />
                <span>Posting…</span>
              </>
            ) : (
              <>
                <Send aria-hidden className="size-3" />
                <span>Post PR Comment</span>
              </>
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}

export interface PostedPrCommentBadgeProps {
  result: InlineReviewCommentResult;
  prNumber?: number | null;
  testId: string;
}

/** Subtle confirmation badge with clickable link to the posted GitHub PR review comment. */
export function PostedPrCommentBadge({
  result,
  prNumber,
  testId,
}: PostedPrCommentBadgeProps) {
  const safeUrl = validateExternalWebUrl(result.url);

  return (
    <div
      role="status"
      data-testid={testId}
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-add/30 bg-add/10 px-2.5 py-1.5 text-3xs text-add"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
        <CheckCircle2 aria-hidden className="size-3 shrink-0" />
        <span className="truncate">
          {prNumber ? `Posted to PR #${prNumber}` : "Posted to PR"} · {result.path}:L{result.line}
          {result.redactedSecretsCount > 0
            ? ` · ${result.redactedSecretsCount} redacted`
            : ""}
        </span>
      </span>
      {safeUrl && (
        <a
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-testid={`${testId}-link`}
          onClick={(e) => {
            e.preventDefault();
            void openExternalWebUrl(safeUrl).catch(() => {});
          }}
          className="inline-flex shrink-0 items-center gap-1 font-medium text-link outline-none hover:underline focus-visible:underline"
        >
          <span>View on GitHub</span>
          <ExternalLink aria-hidden className="size-2.5 shrink-0" />
        </a>
      )}
    </div>
  );
}

const SEVERITY_LABEL: Record<FindingSeverity, string> = {
  critical: "Critical",
  warning: "Warning",
  info: "Info",
};

const SEVERITY_BADGE_CLASS: Record<FindingSeverity, string> = {
  critical: "border-destructive/30 bg-destructive/12 text-destructive",
  warning: "border-warning/30 bg-warning/12 text-warning",
  info: "border-info/30 bg-info/12 text-info",
};

const CATEGORY_LABEL: Record<FindingCategory, string> = {
  security: "Security",
  correctness: "Correctness",
  concurrency: "Concurrency",
  resourceLeak: "Resource Leak",
  performance: "Performance",
  errorHandling: "Error Handling",
};

const HARNESS_DOT_TONES = [
  "bg-accent",
  "bg-add",
  "bg-info",
  "bg-warning",
  "bg-muted-foreground",
] as const;

export function formatFindingLineSpan(finding: Pick<ReviewFinding, "startLine" | "endLine">): string {
  return finding.endLine > finding.startLine
    ? `L${finding.startLine}-L${finding.endLine}`
    : `L${finding.startLine}`;
}

export function formatHarnessLabel(finding: Pick<ReviewFinding, "harnessUsed" | "modelUsed">): string {
  const model = finding.modelUsed?.trim();
  const harness = finding.harnessUsed.trim();
  if (model && model !== harness) {
    if (harness === "static-analyzer") return `Static · ${model}`;
    return `${harness} · ${model}`;
  }
  return harness === "static-analyzer" ? "Static Analyzer" : harness || "BYO Harness";
}

/**
 * Build a surgical autofix payload via the Tauri semantic review command,
 * falling back to the pure client-side builder when running offline or in tests.
 */
export async function resolveAutofixPayload(
  findings: readonly ReviewFinding[],
  workspaceDir?: string | null,
): Promise<AutofixPayload> {
  try {
    const payload = await buildSemanticAutofixPrompt({
      findings,
      workspaceDir: workspaceDir ?? null,
    });
    if (payload && typeof payload.prompt === "string" && payload.prompt.length > 0) {
      return payload;
    }
  } catch {
    // Fall through to deterministic client-side prompt builder.
  }
  return buildClientAutofixPrompt(findings, workspaceDir);
}

function SeverityIcon({ severity, className }: { severity: FindingSeverity; className?: string }) {
  if (severity === "critical") return <ShieldAlert aria-hidden className={cn("size-3 shrink-0", className)} />;
  if (severity === "warning") return <AlertTriangle aria-hidden className={cn("size-3 shrink-0", className)} />;
  return <Info aria-hidden className={cn("size-3 shrink-0", className)} />;
}

/**
 * Severity-tiered Bug Catcher inspector rail with BYO harness indicators,
 * category tags, file:line anchors, and 1-click Autofix in Session dispatch.
 */
export function BugCatcherPanel({
  findings,
  workspaceDir,
  workspacePath,
  remoteSemanticRouting,
  remoteSemanticCapable = false,
  dispatchedIds: controlledDispatchedIds,
  loading = false,
  gaps = [],
  error = null,
  onRetry,
  onAutofix,
  onResetAutofix,
  onInspectFinding,
  prNumber = null,
  commitSha = null,
  prCommitSha = null,
  prRepo = null,
  postedPrComments: controlledPostedPrComments,
  onPrCommentPosted,
  postingPrKeys: controlledPostingPrKeys,
  onAcquirePrPostLock,
  onReleasePrPostLock,
  onPostPrComment,
  onClose,
  className,
}: BugCatcherPanelProps) {
  const [severityFilter, setSeverityFilter] = useState<BugCatcherSeverityFilter>("all");
  const [localDispatchedIds, setLocalDispatchedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dispatchingIds, setDispatchingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [autofixError, setAutofixError] = useState<string | null>(null);
  const [openComposerKey, setOpenComposerKey] = useState<string | null>(null);
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});
  const [localPostingKeys, setLocalPostingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const localInFlightKeysRef = useRef<Set<string>>(new Set());
  const [commentErrors, setCommentErrors] = useState<Record<string, string | null>>({});
  const [localPostedPrComments, setLocalPostedPrComments] = useState<
    Record<string, InlineReviewCommentResult>
  >({});

  const effectiveWorkspacePath = workspacePath ?? workspaceDir ?? null;
  const effectiveCommitSha = prCommitSha ?? commitSha ?? null;
  const prContextReady = isPrReviewContextReady(
    prNumber,
    effectiveCommitSha,
    effectiveWorkspacePath,
    { remoteCapable: remoteSemanticCapable },
  );
  const prRevisionContext = useMemo(
    () => ({ prRepo, prNumber, prCommitSha: effectiveCommitSha }),
    [prRepo, prNumber, effectiveCommitSha],
  );
  const activeRevisionId = useMemo(
    () => buildPrCommentRevisionId(prRevisionContext),
    [prRevisionContext],
  );
  const activeRevisionIdRef = useRef(activeRevisionId);
  activeRevisionIdRef.current = activeRevisionId;

  const effectivePostedPrComments = useMemo(
    () => ({ ...localPostedPrComments, ...(controlledPostedPrComments ?? {}) }),
    [localPostedPrComments, controlledPostedPrComments],
  );

  const orderedFindings = useMemo(() => sortFindingsBySeverity(findings), [findings]);
  const counts = useMemo(() => countFindingsBySeverity(orderedFindings), [orderedFindings]);

  const effectiveDispatchedIds = useMemo(() => {
    if (!controlledDispatchedIds) return localDispatchedIds;
    const merged = new Set<string>(localDispatchedIds);
    for (const id of controlledDispatchedIds) merged.add(id);
    return merged;
  }, [controlledDispatchedIds, localDispatchedIds]);

  const activeHarnesses = useMemo(() => {
    const seen = new Map<string, string>();
    for (const f of orderedFindings) {
      const label = formatHarnessLabel(f);
      if (!seen.has(label)) seen.set(label, f.harnessUsed);
    }
    return [...seen.keys()];
  }, [orderedFindings]);

  const filteredFindings = useMemo(() => {
    if (severityFilter === "all") return orderedFindings;
    return filterFindingsBySeverity(orderedFindings, [severityFilter]);
  }, [orderedFindings, severityFilter]);

  const remainingCount = useMemo(
    () => orderedFindings.filter((f) => !effectiveDispatchedIds.has(f.id)).length,
    [orderedFindings, effectiveDispatchedIds],
  );

  const canAutofix = Boolean(onAutofix);

  const handleDispatch = async (targetFindings: readonly ReviewFinding[]) => {
    if (!onAutofix || targetFindings.length === 0) return;
    setAutofixError(null);
    const ids = targetFindings.map((f) => f.id);
    setDispatchingIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
    try {
      const payload = await resolveAutofixPayload(targetFindings, workspaceDir);
      const includedIdSet = new Set(payload.findingIds);
      const deliveredFindings = targetFindings.filter((f) => includedIdSet.has(f.id));
      const deliveredIds = deliveredFindings.map((f) => f.id);
      if (deliveredIds.length === 0) {
        setAutofixError("No findings were included in the autofix prompt.");
        return;
      }
      await onAutofix(payload, deliveredFindings);
      setLocalDispatchedIds((prev) => {
        const next = new Set(prev);
        for (const id of deliveredIds) next.add(id);
        return next;
      });
    } catch (err) {
      setAutofixError(err instanceof Error ? err.message : "Could not dispatch autofix prompt.");
    } finally {
      setDispatchingIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
    }
  };

  const handleReset = (findingId: string) => {
    setLocalDispatchedIds((prev) => {
      if (!prev.has(findingId)) return prev;
      const next = new Set(prev);
      next.delete(findingId);
      return next;
    });
    onResetAutofix?.(findingId);
  };

  const handleOpenCommentComposer = (finding: ReviewFinding) => {
    if (!prContextReady) return;
    const revisionKey = buildPrCommentRevisionKey(finding.id, prRevisionContext);
    setCommentErrors((prev) => ({ ...prev, [revisionKey]: null }));
    setCommentDrafts((prev) => ({
      ...prev,
      [revisionKey]: prev[revisionKey] ?? formatFindingInlineCommentDraft(finding),
    }));
    setOpenComposerKey((prev) => (prev === revisionKey ? null : revisionKey));
  };

  const handleSubmitPrComment = async (finding: ReviewFinding) => {
    const cleanWorkspace = effectiveWorkspacePath?.trim() ?? "";
    const cleanSha = effectiveCommitSha?.trim() ?? "";
    if (!prContextReady || (!cleanWorkspace && !remoteSemanticCapable) || !prNumber || !cleanSha) return;

    const revisionKey = buildPrCommentRevisionKey(finding.id, prRevisionContext);
    const requestRevisionId = activeRevisionIdRef.current;
    const rawDraft = commentDrafts[revisionKey] ?? formatFindingInlineCommentDraft(finding);
    if (!isInlinePrCommentBodyValid(rawDraft)) return;
    const body = rawDraft.trim();

    if (onAcquirePrPostLock) {
      if (!onAcquirePrPostLock(revisionKey)) return;
    } else {
      if (localInFlightKeysRef.current.has(revisionKey)) return;
      localInFlightKeysRef.current.add(revisionKey);
      setLocalPostingKeys(new Set(localInFlightKeysRef.current));
    }

    setCommentErrors((prev) => ({ ...prev, [revisionKey]: null }));
    try {
      const poster = onPostPrComment ?? postSemanticReviewInlineComment;
      const result = await poster({
        workspacePath: cleanWorkspace,
        prNumber,
        commitSha: cleanSha,
        filePath: finding.filePath,
        line: Math.max(1, finding.startLine),
        side: "RIGHT",
        body,
        repo: prRepo ?? null,
        ...(remoteSemanticCapable && remoteSemanticRouting ? { remote: remoteSemanticRouting } : {}),
      });
      // Discard stale responses if the active PR revision changed while in flight.
      if (activeRevisionIdRef.current !== requestRevisionId) return;
      setLocalPostedPrComments((prev) => ({ ...prev, [revisionKey]: result }));
      onPrCommentPosted?.(revisionKey, result);
      setOpenComposerKey((prev) => (prev === revisionKey ? null : prev));
    } catch (err) {
      if (activeRevisionIdRef.current !== requestRevisionId) return;
      setCommentErrors((prev) => ({
        ...prev,
        [revisionKey]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      if (onReleasePrPostLock) {
        onReleasePrPostLock(revisionKey);
      } else {
        localInFlightKeysRef.current.delete(revisionKey);
        setLocalPostingKeys(new Set(localInFlightKeysRef.current));
      }
    }
  };

  const filterButtons: readonly { value: BugCatcherSeverityFilter; label: string; count: number }[] = [
    { value: "all", label: "All", count: counts.total },
    { value: "critical", label: "Critical", count: counts.critical },
    { value: "warning", label: "Warning", count: counts.warning },
    { value: "info", label: "Info", count: counts.info },
  ];

  return (
    <aside
      aria-label="Bug Catcher"
      data-testid="bug-catcher-panel"
      className={cn(
        "flex h-full min-h-0 flex-col border-l border-hairline bg-shell text-foreground",
        className,
      )}
    >
      {/* Header & BYO Harness Strip */}
      <div className="shrink-0 space-y-2.5 border-b border-hairline bg-popover px-3.5 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldCheck aria-hidden className="size-4 shrink-0 text-accent" />
            <h2 className="truncate text-xs font-semibold text-foreground">Bug Catcher</h2>
            {counts.total > 0 && (
              <span
                data-testid="bug-catcher-remaining-badge"
                className={cn(
                  "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-3xs font-medium tabular-nums",
                  remainingCount === 0
                    ? "border-add/30 bg-add/12 text-add"
                    : counts.critical > 0
                      ? "border-destructive/30 bg-destructive/12 text-destructive"
                      : "border-warning/30 bg-warning/12 text-warning",
                )}
              >
                {remainingCount === 0
                  ? "All dispatched"
                  : `${remainingCount} ${remainingCount === 1 ? "finding" : "findings"}`}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <span className="inline-flex items-center rounded-full border border-hairline bg-muted px-2 py-0.5 text-3xs font-medium text-muted-foreground">
              BYO · 0% markup
            </span>
            {onClose && (
              <button
                type="button"
                aria-label="Close Bug Catcher"
                onClick={onClose}
                className="grid size-6 place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
              >
                <X aria-hidden className="size-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Active BYO Harnesses / Models */}
        <div data-testid="bug-catcher-harnesses" className="flex flex-wrap items-center gap-1.5">
          {activeHarnesses.length > 0 ? (
            activeHarnesses.map((label, index) => (
              <span
                key={label}
                className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-card px-2 py-0.5 text-3xs text-secondary-foreground"
              >
                <span
                  aria-hidden
                  className={cn("size-1.5 rounded-full", HARNESS_DOT_TONES[index % HARNESS_DOT_TONES.length])}
                />
                {label}
              </span>
            ))
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-card px-2 py-0.5 text-3xs text-muted-foreground">
              <Cpu aria-hidden className="size-3 text-info" />
              Local static &amp; BYO harnesses ready
            </span>
          )}
        </div>

        {/* Severity Filter Pills */}
        <div role="group" aria-label="Filter findings by severity" className="flex flex-wrap items-center gap-1">
          {filterButtons.map((item) => {
            const active = severityFilter === item.value;
            return (
              <button
                key={item.value}
                type="button"
                data-testid={`bug-catcher-filter-${item.value}`}
                aria-pressed={active}
                onClick={() => setSeverityFilter(item.value)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-3xs font-medium tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                  active
                    ? "border-card-edge bg-selected text-foreground"
                    : "border-hairline bg-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <span>{item.label}</span>
                <span className="text-faint">({item.count})</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Autofix error notice */}
      {autofixError && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-3.5 py-2 text-2xs text-destructive"
        >
          <span className="min-w-0 truncate">{autofixError}</span>
          <button
            type="button"
            aria-label="Dismiss autofix error"
            onClick={() => setAutofixError(null)}
            className="shrink-0 rounded p-0.5 hover:bg-destructive/15"
          >
            <X aria-hidden className="size-3" />
          </button>
        </div>
      )}

      {/* Findings List Body */}
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3 scrollbar-thin">
        {!loading && !error && <AnalysisGapsNotice gaps={gaps} />}
        {loading ? (
          <div
            role="status"
            data-testid="bug-catcher-loading"
            className="space-y-2 rounded-xl border border-hairline bg-card p-3.5 text-xs text-muted-foreground"
          >
            <div className="flex items-center gap-2">
              <ProcessingMark size={14} tone="current" decorative className="text-accent" />
              <span>Scanning diff for risks &amp; bugs…</span>
            </div>
            <div className="h-2.5 w-3/4 animate-pulse rounded bg-well" />
            <div className="h-2.5 w-1/2 animate-pulse rounded bg-well" />
          </div>
        ) : error ? (
          <div
            role="alert"
            data-testid="bug-catcher-error"
            className="space-y-2 rounded-xl border border-destructive/30 bg-destructive/10 p-3.5 text-xs text-destructive"
          >
            <p className="font-medium">Bug Catcher analysis failed</p>
            <p className="text-2xs text-muted-foreground">{error}</p>
            {onRetry && (
              <Button size="xs" variant="outline" onClick={onRetry}>
                <RotateCcw aria-hidden className="size-3" />
                Retry scan
              </Button>
            )}
          </div>
        ) : orderedFindings.length === 0 ? (
          <div
            data-testid="bug-catcher-empty"
            className="flex flex-col items-center justify-center gap-2 rounded-xl border border-hairline bg-card px-4 py-8 text-center"
          >
            <CheckCircle2 aria-hidden className={cn("size-5", gaps.length ? "text-faint" : "text-add")} />
            <div className="space-y-0.5">
              <p className="text-xs font-medium text-foreground">{gaps.length ? "No findings in the files analyzed" : "No findings detected"}</p>
              <p className="text-2xs text-muted-foreground">
                {gaps.length
                  ? `${gaps.length === 1 ? "1 changed file was" : `${gaps.length} changed files were`} not checked.`
                  : "Static & semantic checks found no issues in the current diff."}
              </p>
            </div>
          </div>
        ) : filteredFindings.length === 0 ? (
          <div
            data-testid="bug-catcher-filter-empty"
            className="flex flex-col items-center justify-center gap-2 rounded-xl border border-hairline bg-card px-4 py-6 text-center text-xs text-muted-foreground"
          >
            <span>No {severityFilter} findings in this diff.</span>
            <Button size="xs" variant="outline" onClick={() => setSeverityFilter("all")}>
              Show all findings
            </Button>
          </div>
        ) : (
          filteredFindings.map((finding) => {
            const isDispatched = effectiveDispatchedIds.has(finding.id);
            const isDispatching = dispatchingIds.has(finding.id);
            const revisionKey = buildPrCommentRevisionKey(finding.id, prRevisionContext);
            const isComposerOpen = openComposerKey === revisionKey;
            const isPostingComment =
              localPostingKeys.has(revisionKey) || Boolean(controlledPostingPrKeys?.has(revisionKey));
            const postedComment = effectivePostedPrComments[revisionKey];
            const lineSpan = formatFindingLineSpan(finding);
            const harnessLabel = formatHarnessLabel(finding);

            return (
              <article
                key={finding.id}
                data-testid={`bug-catcher-finding-${finding.id}`}
                data-severity={finding.severity}
                className={cn(
                  "space-y-2 rounded-xl border bg-card p-3 shadow-card transition-colors",
                  isDispatched
                    ? "border-add/35"
                    : finding.severity === "critical"
                      ? "border-destructive/30"
                      : finding.severity === "warning"
                        ? "border-warning/30"
                        : "border-hairline-strong",
                )}
              >
                {/* Top row: severity + category + BYO harness */}
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-3xs font-semibold",
                        SEVERITY_BADGE_CLASS[finding.severity],
                      )}
                    >
                      <SeverityIcon severity={finding.severity} />
                      {SEVERITY_LABEL[finding.severity]}
                    </span>
                    <span className="inline-flex items-center rounded-full border border-hairline bg-muted px-2 py-0.5 text-3xs font-medium text-muted-foreground">
                      {CATEGORY_LABEL[finding.category]}
                    </span>
                  </div>
                  <span
                    data-testid={`bug-catcher-harness-${finding.id}`}
                    className="inline-flex max-w-full items-center gap-1 truncate rounded-full border border-hairline bg-raised px-2 py-0.5 text-3xs text-muted-foreground"
                    title={harnessLabel}
                  >
                    <Sparkles aria-hidden className="size-2.5 shrink-0 text-info" />
                    <span className="truncate">{harnessLabel}</span>
                  </span>
                </div>

                {/* Title & explanation */}
                <div className="space-y-1">
                  <h3 className="text-xs font-medium leading-snug text-foreground">
                    {finding.title}
                  </h3>
                  <p className="text-2xs leading-relaxed text-secondary-foreground">
                    {finding.explanation}
                  </p>
                  {finding.suggestedFix && (
                    <p className="rounded-lg border border-hairline bg-well px-2.5 py-1.5 text-2xs text-muted-foreground">
                      <span className="font-medium text-foreground">Suggested fix: </span>
                      {finding.suggestedFix}
                    </p>
                  )}
                </div>

                {/* File:line anchor */}
                <div className="flex items-center justify-between gap-2 font-mono text-3xs text-faint">
                  <button
                    type="button"
                    onClick={() => onInspectFinding?.(finding)}
                    disabled={!onInspectFinding}
                    className={cn(
                      "min-w-0 truncate text-left outline-none focus-visible:underline",
                      onInspectFinding && "hover:text-info hover:underline",
                    )}
                    title={`${finding.filePath}:${lineSpan}`}
                  >
                    {finding.filePath}:{lineSpan}
                  </button>
                  <span className="shrink-0 tabular-nums">
                    {Math.round(Math.min(1, Math.max(0, finding.confidence)) * 100)}% conf
                  </span>
                </div>

                {/* Inline dispatched feedback */}
                {isDispatched && (
                  <div
                    role="status"
                    data-testid={`bug-catcher-dispatched-${finding.id}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-add/30 bg-add/10 px-2.5 py-1.5 text-3xs text-add"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <CheckCircle2 aria-hidden className="size-3 shrink-0" />
                      Dispatched to active session
                    </span>
                    <button
                      type="button"
                      onClick={() => handleReset(finding.id)}
                      className="text-3xs text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:underline"
                    >
                      Reset
                    </button>
                  </div>
                )}

                {/* Posted inline PR review comment badge */}
                {postedComment && (
                  <PostedPrCommentBadge
                    result={postedComment}
                    prNumber={prNumber}
                    testId={`bug-catcher-pr-posted-${finding.id}`}
                  />
                )}

                {/* Inline PR comment draft composer */}
                {isComposerOpen && prContextReady && prNumber && (
                  <InlinePrCommentComposer
                    anchorKey={finding.id}
                    prNumber={prNumber}
                    filePath={finding.filePath}
                    line={Math.max(1, finding.startLine)}
                    side="RIGHT"
                    workspacePath={effectiveWorkspacePath}
                    commitSha={effectiveCommitSha}
                    remoteCapable={remoteSemanticCapable}
                    draft={commentDrafts[revisionKey] ?? formatFindingInlineCommentDraft(finding)}
                    onDraftChange={(next) =>
                      setCommentDrafts((prev) => ({ ...prev, [revisionKey]: next }))
                    }
                    posting={isPostingComment}
                    error={commentErrors[revisionKey] ?? null}
                    onSubmit={() => {
                      void handleSubmitPrComment(finding);
                    }}
                    onCancel={() => setOpenComposerKey(null)}
                    testIdPrefix="bug-catcher-pr"
                  />
                )}

                {/* Action footer */}
                <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="xs"
                      variant={
                        isDispatched
                          ? "secondary"
                          : finding.severity === "critical"
                            ? "default"
                            : "secondary"
                      }
                      disabled={!canAutofix || isDispatching || isDispatched}
                      title={!canAutofix ? "Connect an active session to dispatch autofix" : undefined}
                      data-testid={`bug-catcher-autofix-${finding.id}`}
                      onClick={() => {
                        void handleDispatch([finding]);
                      }}
                      className={cn(
                        isDispatched && "border-add/35 bg-add/12 text-add opacity-100",
                      )}
                    >
                      {isDispatching ? (
                        <>
                          <ProcessingMark size={12} tone="current" decorative />
                          <span>Dispatching…</span>
                        </>
                      ) : isDispatched ? (
                        <>
                          <Check aria-hidden className="size-3" />
                          <span>Dispatched in Session</span>
                        </>
                      ) : (
                        <>
                          <WandSparkles aria-hidden className="size-3" />
                          <span>Autofix in Session</span>
                        </>
                      )}
                    </Button>

                    <Button
                      size="xs"
                      variant={isComposerOpen ? "secondary" : "outline"}
                      disabled={!prContextReady || isPostingComment}
                      title={
                        !prContextReady
                          ? PR_COMMENT_DISABLED_TOOLTIP
                          : `Draft inline PR review comment on ${finding.filePath}:L${Math.max(1, finding.startLine)}`
                      }
                      data-testid={`bug-catcher-comment-pr-${finding.id}`}
                      onClick={() => handleOpenCommentComposer(finding)}
                    >
                      <MessageSquarePlus aria-hidden className="size-3" />
                      <span>Comment on PR</span>
                    </Button>
                  </div>

                  {onInspectFinding && (
                    <button
                      type="button"
                      data-testid={`bug-catcher-inspect-${finding.id}`}
                      onClick={() => onInspectFinding(finding)}
                      className="text-3xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground hover:underline focus-visible:underline"
                    >
                      Inspect hunk
                    </button>
                  )}
                </div>
              </article>
            );
          })
        )}
      </div>

      {/* Footer batch action when multiple un-dispatched findings exist */}
      {!loading && !error && remainingCount > 1 && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-hairline bg-popover px-3.5 py-2.5">
          <span className="text-3xs text-muted-foreground tabular-nums">
            {remainingCount} pending {remainingCount === 1 ? "finding" : "findings"}
          </span>
          <Button
            size="xs"
            variant="accent"
            data-testid="bug-catcher-autofix-all"
            disabled={!canAutofix || dispatchingIds.size > 0}
            title={!canAutofix ? "Connect an active session to dispatch autofix" : undefined}
            onClick={() => {
              const pending = orderedFindings.filter((f) => !effectiveDispatchedIds.has(f.id));
              void handleDispatch(pending);
            }}
          >
            <WandSparkles aria-hidden className="size-3" />
            <span>Autofix all ({remainingCount})</span>
          </Button>
        </div>
      )}
    </aside>
  );
}
