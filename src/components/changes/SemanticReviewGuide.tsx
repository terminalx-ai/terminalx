import { useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Compass,
  FileCode2,
  Filter,
  Info,
  Layers,
  List,
  MessageSquarePlus,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  WandSparkles,
} from "@/icons";
import { AnalysisGapsNotice, type AnalysisGap } from "./AnalysisGaps";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { FileTypeIcon } from "@/components/files/FileTypeIcon";
import { cn } from "@/lib/cn";
import { dirName, fileName } from "@/lib/paths";
import {
  PR_COMMENT_DISABLED_TOOLTIP,
  assignFindingsToHunks,
  buildPrCommentRevisionId,
  buildPrCommentRevisionKey,
  computeRefactorPercentage,
  findingsForGroup,
  formatFindingInlineCommentDraft,
  isInlinePrCommentBodyValid,
  isPrReviewContextReady,
  isPureRefactorGroup,
  mergeReviewFindings,
  postSemanticReviewInlineComment,
  resolveHunkCommentAnchor,
  sortGroupsByImpact,
  type AutofixPayload,
  type HunkChangeKind,
  type InlineReviewCommentResult,
  type InlineReviewCommentSide,
  type MoveBlockMatch,
  type PostInlineReviewCommentParams,
  type ReviewFinding,
  type ReviewImpact,
  type SemanticDiffHunk,
  type SemanticReviewReport,
} from "@/lib/semanticReview";
import type { UnifiedWorkspaceRoutingInput } from "@/lib/unifiedWorkspace";
import {
  InlinePrCommentComposer,
  PostedPrCommentBadge,
  formatFindingLineSpan,
  formatHarnessLabel,
  resolveAutofixPayload,
} from "./BugCatcherPanel";

export type SemanticViewMode = "flat" | "guide";

export interface SemanticModeToggleProps {
  value: SemanticViewMode;
  onChange: (mode: SemanticViewMode) => void;
  disabled?: boolean;
  className?: string;
}

/**
 * Shared Onyx segmented switcher between classic `Flat Files` and semantic `Guide View`.
 */
export function SemanticModeToggle({
  value,
  onChange,
  disabled = false,
  className,
}: SemanticModeToggleProps) {
  return (
    <Segmented<SemanticViewMode>
      aria-label="Review view mode"
      value={value}
      onChange={onChange}
      disabled={disabled}
      className={cn("h-6 rounded-full border border-hairline text-2xs", className)}
      options={[
        {
          value: "flat",
          "aria-label": "Flat Files",
          title: "Classic chronological flat file diff",
          label: (
            <span className="inline-flex items-center gap-1">
              <List aria-hidden className="size-3" />
              <span>Flat Files</span>
            </span>
          ),
        },
        {
          value: "guide",
          "aria-label": "Guide View",
          title: "Semantic PR Review Guide grouped by logical behavior and risk",
          label: (
            <span className="inline-flex items-center gap-1">
              <Layers aria-hidden className="size-3" />
              <span>Guide View</span>
            </span>
          ),
        },
      ]}
    />
  );
}

export interface SemanticReviewGuideProps {
  report: SemanticReviewReport | null;
  /** Optional extra BYO AI findings merged with report.staticFindings. */
  extraFindings?: readonly ReviewFinding[];
  /** Controlled view mode when rendering the mode toggle inside this component. */
  viewMode?: SemanticViewMode;
  /** Callback when the user switches between Flat Files and Guide View. */
  onViewModeChange?: (mode: SemanticViewMode) => void;
  /** Suppresses the internal Flat Files | Guide View segmented bar (when hosted by CombinedDiffView's sticky header). */
  hideModeToggle?: boolean;
  /** Whether semantic analysis is in flight. */
  loading?: boolean;
  /** Changed files the analysis did not see. */
  gaps?: readonly AnalysisGap[];
  /** Error message if semantic analysis failed. */
  error?: string | null;
  /** Retry callback on analysis failure. */
  onRetry?: () => void;
  /** Workspace root path forwarded to autofix prompt generation & inline PR comments. */
  workspaceDir?: string | null;
  /** Optional alias for local workspace path used by inline PR comment posting. */
  workspacePath?: string | null;
  /** Optional remote workspace routing context for `semantic-review/1` RPC calls. */
  remoteSemanticRouting?: UnifiedWorkspaceRoutingInput;
  /** True when the connected remote runtime advertises `semantic-review/1`. */
  remoteSemanticCapable?: boolean;
  /** Jump to a specific file (and optional line) in CombinedDiffView. */
  onJumpToFile?: (filePath: string, line?: number) => void;
  /** Controlled set of finding IDs already dispatched for autofix. */
  dispatchedFindingIds?: ReadonlySet<string>;
  /** Callback invoked when 1-click Autofix in Session is triggered on an inline finding. */
  onAutofix?: (payload: AutofixPayload, findings: readonly ReviewFinding[]) => void | Promise<void>;
  /** Callback to revert/reset a dispatched finding's preview badge. */
  onResetAutofix?: (findingId: string) => void;
  /** Optional toggle to open or close the Bug Catcher drawer/rail. */
  onToggleBugCatcher?: () => void;
  /** Whether the Bug Catcher drawer/rail is currently visible. */
  bugCatcherOpen?: boolean;
  /** Active GitHub PR number for inline review comments. */
  prNumber?: number | null;
  /** Active GitHub PR head commit SHA for inline review comments. */
  commitSha?: string | null;
  /** Optional alias for the active GitHub PR head commit SHA. */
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
  className?: string;
}

const IMPACT_META: Record<ReviewImpact, { label: string; badgeClass: string }> = {
  high: {
    label: "High Risk",
    badgeClass: "border-destructive/30 bg-destructive/12 text-destructive",
  },
  medium: {
    label: "Medium Risk",
    badgeClass: "border-warning/30 bg-warning/12 text-warning",
  },
  low: {
    label: "Low Risk",
    badgeClass: "border-add/30 bg-add/12 text-add",
  },
};

const CLASSIFICATION_BADGE: Record<HunkChangeKind, { label: string; className: string } | null> = {
  logicEdit: null,
  pureMove: {
    label: "Pure Move",
    className: "border-info/30 bg-info/12 text-info",
  },
  editedMove: {
    label: "Edited Move",
    className: "border-warning/30 bg-warning/12 text-warning",
  },
  pureCopy: {
    label: "Pure Copy",
    className: "border-info/30 bg-info/12 text-info",
  },
};

const MAX_PREVIEW_LINES = 18;

/**
 * Semantic PR Review Guide View:
 * - Groups hunks by logical behavior ordered by risk/impact (`High`, `Medium`, `Low`)
 * - Detects and collapses pure moves/copies by default with calm blue highlighting on expand
 * - Provides `Logic Edits Only` and `Pure Moves (<N> lines hidden)` filters
 * - Anchors inline Bug Catcher findings with 1-click `Autofix in Session`
 * - Jumps back into `CombinedDiffView` for full file inspection
 */
export function SemanticReviewGuide({
  report,
  extraFindings = [],
  viewMode: controlledViewMode,
  onViewModeChange,
  hideModeToggle = false,
  loading = false,
  gaps = [],
  error = null,
  onRetry,
  workspaceDir,
  workspacePath,
  remoteSemanticRouting,
  remoteSemanticCapable = false,
  onJumpToFile,
  dispatchedFindingIds: controlledDispatchedIds,
  onAutofix,
  onResetAutofix,
  onToggleBugCatcher,
  bugCatcherOpen = false,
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
  className,
}: SemanticReviewGuideProps) {
  const [internalViewMode, setInternalViewMode] = useState<SemanticViewMode>("flat");
  const activeViewMode = controlledViewMode ?? (onViewModeChange ? "guide" : internalViewMode);

  const handleViewModeChange = (next: SemanticViewMode) => {
    setInternalViewMode(next);
    onViewModeChange?.(next);
  };

  const [logicEditsOnly, setLogicEditsOnly] = useState(false);
  const [pureMovesExpandedDefault, setPureMovesExpandedDefault] = useState(false);
  const [pureMoveOverrides, setPureMoveOverrides] = useState<Record<string, boolean>>({});
  const [reviewedGroupIds, setReviewedGroupIds] = useState<ReadonlySet<string>>(() => new Set());
  const [localDispatchedIds, setLocalDispatchedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dispatchingIds, setDispatchingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [openPrComposerKey, setOpenPrComposerKey] = useState<string | null>(null);
  const [prDrafts, setPrDrafts] = useState<Record<string, string>>({});
  const [localPostingPrKeys, setLocalPostingPrKeys] = useState<ReadonlySet<string>>(() => new Set());
  const localInFlightPrKeysRef = useRef<Set<string>>(new Set());
  const [prErrors, setPrErrors] = useState<Record<string, string | null>>({});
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

  const effectiveDispatchedIds = useMemo(() => {
    if (!controlledDispatchedIds) return localDispatchedIds;
    const merged = new Set<string>(localDispatchedIds);
    for (const id of controlledDispatchedIds) merged.add(id);
    return merged;
  }, [controlledDispatchedIds, localDispatchedIds]);

  const allFindings = useMemo(() => {
    if (!report) return [];
    return mergeReviewFindings(report.staticFindings, extraFindings);
  }, [report, extraFindings]);

  const sortedGroups = useMemo(() => {
    if (!report) return [];
    return sortGroupsByImpact(report.groups);
  }, [report]);

  const hunkLookup = useMemo(() => {
    const map = new Map<string, SemanticDiffHunk>();
    if (!report) return map;
    for (const file of report.files) {
      for (const hunk of file.hunks) {
        map.set(hunk.id, hunk);
      }
    }
    return map;
  }, [report]);

  const moveMatchesByHunk = useMemo(() => {
    const map = new Map<string, MoveBlockMatch[]>();
    if (!report) return map;
    for (const block of report.moveDetection.blocks) {
      const targetList = map.get(block.targetHunkId) ?? [];
      targetList.push(block);
      map.set(block.targetHunkId, targetList);
      const sourceList = map.get(block.sourceHunkId) ?? [];
      sourceList.push(block);
      map.set(block.sourceHunkId, sourceList);
    }
    return map;
  }, [report]);

  const totalPureMoveLines = useMemo(() => {
    if (!report) return 0;
    if (report.summary.pureMoveLineCount > 0) return report.summary.pureMoveLineCount;
    return report.groups.reduce((sum, g) => sum + g.pureMoveLineCount, 0);
  }, [report]);

  const pureMoveGroups = useMemo(
    () => sortedGroups.filter((group) => isPureRefactorGroup(group)),
    [sortedGroups],
  );

  const visibleGroups = useMemo(() => {
    if (!logicEditsOnly) return sortedGroups;
    return sortedGroups.filter((group) => !isPureRefactorGroup(group));
  }, [sortedGroups, logicEditsOnly]);

  const isGroupPureMoveExpanded = (groupId: string) =>
    pureMoveOverrides[groupId] ?? pureMovesExpandedDefault;

  const anyPureMoveCollapsed = useMemo(() => {
    if (pureMoveGroups.length === 0) return !pureMovesExpandedDefault;
    return pureMoveGroups.some((g) => !isGroupPureMoveExpanded(g.id));
  }, [pureMoveGroups, pureMoveOverrides, pureMovesExpandedDefault]);

  const handleTogglePureMovesPill = () => {
    if (logicEditsOnly) {
      setLogicEditsOnly(false);
    }
    const nextExpanded = anyPureMoveCollapsed;
    setPureMovesExpandedDefault(nextExpanded);
    setPureMoveOverrides({});
  };

  const handleToggleSinglePureMove = (groupId: string) => {
    setPureMoveOverrides((prev) => {
      const cur = prev[groupId] ?? pureMovesExpandedDefault;
      return { ...prev, [groupId]: !cur };
    });
  };

  const handleToggleGroupReviewed = (groupId: string) => {
    setReviewedGroupIds((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const canAutofix = Boolean(onAutofix);

  const handleInlineAutofix = async (finding: ReviewFinding) => {
    if (!onAutofix) return;
    setDispatchingIds((prev) => {
      const next = new Set(prev);
      next.add(finding.id);
      return next;
    });
    try {
      const payload = await resolveAutofixPayload([finding], workspaceDir);
      if (!payload.findingIds.includes(finding.id)) {
        return;
      }
      await onAutofix(payload, [finding]);
      setLocalDispatchedIds((prev) => {
        const next = new Set(prev);
        next.add(finding.id);
        return next;
      });
    } finally {
      setDispatchingIds((prev) => {
        const next = new Set(prev);
        next.delete(finding.id);
        return next;
      });
    }
  };

  const handleInlineReset = (findingId: string) => {
    setLocalDispatchedIds((prev) => {
      if (!prev.has(findingId)) return prev;
      const next = new Set(prev);
      next.delete(findingId);
      return next;
    });
    onResetAutofix?.(findingId);
  };

  const handleOpenPrComposer = (revisionKey: string, initialDraft: string) => {
    if (!prContextReady) return;
    setPrErrors((prev) => ({ ...prev, [revisionKey]: null }));
    setPrDrafts((prev) => ({
      ...prev,
      [revisionKey]: prev[revisionKey] ?? initialDraft,
    }));
    setOpenPrComposerKey((prev) => (prev === revisionKey ? null : revisionKey));
  };

  const handleSubmitPrComment = async (
    revisionKey: string,
    filePath: string,
    line: number,
    side: InlineReviewCommentSide,
    fallbackDraft = "",
  ) => {
    const cleanWorkspace = effectiveWorkspacePath?.trim() ?? "";
    const cleanSha = effectiveCommitSha?.trim() ?? "";
    if (!prContextReady || (!cleanWorkspace && !remoteSemanticCapable) || !prNumber || !cleanSha) return;

    const requestRevisionId = activeRevisionIdRef.current;
    const rawDraft = prDrafts[revisionKey] ?? fallbackDraft;
    if (!isInlinePrCommentBodyValid(rawDraft)) return;
    const body = rawDraft.trim();

    if (onAcquirePrPostLock) {
      if (!onAcquirePrPostLock(revisionKey)) return;
    } else {
      if (localInFlightPrKeysRef.current.has(revisionKey)) return;
      localInFlightPrKeysRef.current.add(revisionKey);
      setLocalPostingPrKeys(new Set(localInFlightPrKeysRef.current));
    }

    setPrErrors((prev) => ({ ...prev, [revisionKey]: null }));
    try {
      const poster = onPostPrComment ?? postSemanticReviewInlineComment;
      const result = await poster({
        workspacePath: cleanWorkspace,
        prNumber,
        commitSha: cleanSha,
        filePath,
        line: Math.max(1, line),
        side,
        body,
        repo: prRepo ?? null,
        ...(remoteSemanticCapable && remoteSemanticRouting ? { remote: remoteSemanticRouting } : {}),
      });
      // Discard stale responses if the active PR revision changed while in flight.
      if (activeRevisionIdRef.current !== requestRevisionId) return;
      setLocalPostedPrComments((prev) => ({ ...prev, [revisionKey]: result }));
      onPrCommentPosted?.(revisionKey, result);
      setOpenPrComposerKey((prev) => (prev === revisionKey ? null : prev));
    } catch (err) {
      if (activeRevisionIdRef.current !== requestRevisionId) return;
      setPrErrors((prev) => ({
        ...prev,
        [revisionKey]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      if (onReleasePrPostLock) {
        onReleasePrPostLock(revisionKey);
      } else {
        localInFlightPrKeysRef.current.delete(revisionKey);
        setLocalPostingPrKeys(new Set(localInFlightPrKeysRef.current));
      }
    }
  };

  const remainingFindingCount = useMemo(
    () => allFindings.filter((f) => !effectiveDispatchedIds.has(f.id)).length,
    [allFindings, effectiveDispatchedIds],
  );

  const refactorPct = report ? computeRefactorPercentage(report.summary) : 0;

  return (
    <div
      data-testid="semantic-review-guide"
      className={cn("flex h-full min-h-0 flex-col bg-background text-foreground", className)}
    >
      {/* Top Control Bar: optional mode switcher + semantic filter chips */}
      <div
        data-testid="semantic-guide-toolbar"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline bg-shell px-3.5 py-2"
      >
        <div className="flex flex-wrap items-center gap-2">
          {!hideModeToggle && (
            <>
              <SemanticModeToggle value={activeViewMode} onChange={handleViewModeChange} />
              <span aria-hidden className="h-4 w-px bg-hairline" />
            </>
          )}

          {activeViewMode === "guide" && (
            <>
              <button
                type="button"
                data-testid="filter-logic-edits-only"
                aria-pressed={logicEditsOnly}
                onClick={() => setLogicEditsOnly((prev) => !prev)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-2xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                  logicEditsOnly
                    ? "border-card-edge bg-selected text-foreground"
                    : "border-hairline bg-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <Filter aria-hidden className="size-3" />
                <span>Logic Edits Only</span>
              </button>

              {totalPureMoveLines > 0 && (
                <button
                  type="button"
                  data-testid="toggle-pure-moves"
                  aria-pressed={anyPureMoveCollapsed && !logicEditsOnly}
                  onClick={handleTogglePureMovesPill}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-2xs font-medium tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                    anyPureMoveCollapsed && !logicEditsOnly
                      ? "border-info/35 bg-info/12 text-info"
                      : "border-hairline bg-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                  )}
                >
                  <ArrowLeftRight aria-hidden className="size-3" />
                  <span>
                    {anyPureMoveCollapsed
                      ? `Pure Moves (${totalPureMoveLines} lines hidden)`
                      : `Pure Moves (${totalPureMoveLines} lines shown)`}
                  </span>
                </button>
              )}
            </>
          )}
        </div>

        {/* Right Summary Stats + Bug Catcher trigger */}
        <div className="flex flex-wrap items-center gap-2 text-2xs">
          {report && (
            <div className="flex items-center gap-2 font-mono text-2xs tabular-nums text-muted-foreground">
              <span>
                {report.summary.totalFiles} {report.summary.totalFiles === 1 ? "file" : "files"}
              </span>
              {report.summary.totalAdditions > 0 && (
                <span className="text-add">+{report.summary.totalAdditions}</span>
              )}
              {report.summary.totalDeletions > 0 && (
                <span className="text-destructive">−{report.summary.totalDeletions}</span>
              )}
              {totalPureMoveLines > 0 && (
                <span className="text-info">⇄ {totalPureMoveLines} moved</span>
              )}
            </div>
          )}

          {onToggleBugCatcher && (
            <button
              type="button"
              data-testid="guide-bug-catcher-trigger"
              aria-pressed={bugCatcherOpen}
              onClick={onToggleBugCatcher}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-3xs font-medium tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                remainingFindingCount > 0
                  ? "border-destructive/30 bg-destructive/12 text-destructive hover:bg-destructive/18"
                  : "border-add/30 bg-add/12 text-add hover:bg-add/18",
              )}
            >
              <ShieldCheck aria-hidden className="size-3" />
              <span>
                {allFindings.length === 0
                  ? "Bug Catcher"
                  : remainingFindingCount === 0
                    ? "All findings dispatched"
                    : `${remainingFindingCount} ${remainingFindingCount === 1 ? "finding" : "findings"}`}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Main Scrollable Stream */}
      <div className="min-h-0 flex-1 overflow-y-auto bg-well/25 p-3.5 scrollbar-thin">
        <div className="mx-auto max-w-4xl space-y-3.5">
          {activeViewMode !== "flat" && !loading && !error && <AnalysisGapsNotice gaps={gaps} />}
          {activeViewMode === "flat" ? (
            <div
              data-testid="semantic-flat-handoff"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-card-edge bg-card px-4 py-3 text-xs shadow-card"
            >
              <span className="text-secondary-foreground">
                Showing classic flat file order. Switch to Guide View for risk-ordered logical grouping and move detection.
              </span>
              <Button size="xs" variant="secondary" onClick={() => handleViewModeChange("guide")}>
                <Layers aria-hidden className="size-3" />
                Switch to Guide View
              </Button>
            </div>
          ) : loading ? (
            <div
              role="status"
              data-testid="semantic-guide-loading"
              className="space-y-2.5 rounded-xl border border-card-edge bg-card p-4 shadow-card"
            >
              <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                <ProcessingMark size={14} tone="current" decorative className="text-accent" />
                <span>Analyzing semantic diff groups &amp; move blocks…</span>
              </div>
              <div className="h-3 w-2/3 animate-pulse rounded bg-well" />
              <div className="h-3 w-1/2 animate-pulse rounded bg-well" />
            </div>
          ) : error ? (
            <div
              role="alert"
              data-testid="semantic-guide-error"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium">Could not build Semantic Review Guide</p>
                <p className="text-2xs text-muted-foreground">{error}</p>
              </div>
              {onRetry && (
                <Button size="xs" variant="outline" onClick={onRetry}>
                  <RotateCcw aria-hidden className="size-3" />
                  Retry
                </Button>
              )}
            </div>
          ) : !report || report.groups.length === 0 ? (
            <div
              data-testid="semantic-guide-empty"
              className="flex flex-col items-center justify-center gap-2 rounded-xl border border-hairline bg-card px-4 py-8 text-center text-xs text-muted-foreground"
            >
              <Compass aria-hidden className="size-5 text-faint" />
              <span>No semantic change groups found for this diff.</span>
            </div>
          ) : (
            <>
              {/* Calm Semantic Summary Banner */}
              <div
                data-testid="semantic-guide-summary"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-card-edge bg-card px-4 py-3 shadow-card"
              >
                <div className="flex min-w-0 items-start gap-3">
                  <div className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-info/12 text-info">
                    <Compass aria-hidden className="size-4" />
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h1 className="text-xs font-semibold text-foreground">
                        Semantic Review Guide · {sortedGroups.length}{" "}
                        {sortedGroups.length === 1 ? "logical group" : "logical groups"}
                      </h1>
                      {totalPureMoveLines > 0 && (
                        <span className="rounded-full border border-hairline bg-muted px-2 py-0.5 text-3xs text-muted-foreground">
                          Move detection active · {refactorPct}% refactor
                        </span>
                      )}
                    </div>
                    <p className="text-2xs text-muted-foreground">
                      Ordered by blast radius. Pure code moves are verified equivalent and collapsed so you review real logic edits first.
                    </p>
                  </div>
                </div>
                <span
                  data-testid="semantic-guide-reviewed-progress"
                  className="shrink-0 text-3xs font-medium tabular-nums text-muted-foreground"
                >
                  {reviewedGroupIds.size} / {sortedGroups.length} groups reviewed
                </span>
              </div>

              {/* Group Cards */}
              {visibleGroups.length === 0 ? (
                <div
                  data-testid="semantic-guide-filter-empty"
                  className="flex flex-col items-center justify-center gap-2 rounded-xl border border-hairline bg-card px-4 py-8 text-center text-xs text-muted-foreground"
                >
                  <span>All groups in this diff are pure moves with no logic edits.</span>
                  <Button size="xs" variant="outline" onClick={() => setLogicEditsOnly(false)}>
                    Show all groups
                  </Button>
                </div>
              ) : (
                visibleGroups.map((group, groupIndex) => {
                  const pureMove = isPureRefactorGroup(group);
                  const expandedPureMove = isGroupPureMoveExpanded(group.id);
                  const isReviewed = reviewedGroupIds.has(group.id);
                  const impactMeta = IMPACT_META[group.impact];
                  const groupFindings = findingsForGroup(report, group.id, extraFindings);

                  // Find primary move match for collapsed pure-move summary strip.
                  const primaryMoveMatch = group.hunks
                    .flatMap((h) => moveMatchesByHunk.get(h.hunkId) ?? [])
                    .find((m) => m.kind === "pureMove" || m.kind === "pureCopy");

                  const visibleHunks = logicEditsOnly
                    ? group.hunks.filter((h) => h.classification !== "pureMove")
                    : group.hunks;
                  const findingsByHunk = assignFindingsToHunks(
                    visibleHunks,
                    groupFindings,
                    hunkLookup,
                  );

                  return (
                    <article
                      key={group.id}
                      data-testid={`semantic-group-${group.id}`}
                      data-impact={group.impact}
                      data-pure-move-group={pureMove ? "true" : "false"}
                      className="overflow-hidden rounded-xl border border-card-edge bg-card shadow-card"
                    >
                      {/* Group Card Header */}
                      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-raised px-4 py-2.5">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="grid size-5 shrink-0 place-items-center rounded-md border border-hairline bg-muted text-3xs font-semibold tabular-nums text-foreground">
                            {groupIndex + 1}
                          </span>
                          <h2 className="truncate text-xs font-semibold text-foreground">
                            {group.title}
                          </h2>
                          {pureMove ? (
                            <span
                              data-testid={`group-pure-move-badge-${group.id}`}
                              className="inline-flex items-center gap-1 rounded-full border border-info/30 bg-info/12 px-2 py-0.5 text-3xs font-medium text-info"
                            >
                              <ArrowLeftRight aria-hidden className="size-2.5" />
                              Pure Move · {group.pureMoveLineCount} lines
                            </span>
                          ) : (
                            <span
                              data-testid={`group-risk-badge-${group.id}`}
                              className={cn(
                                "inline-flex items-center rounded-full border px-2 py-0.5 text-3xs font-medium",
                                impactMeta.badgeClass,
                              )}
                            >
                              {impactMeta.label}
                            </span>
                          )}
                          <span className="text-3xs text-muted-foreground tabular-nums">
                            {group.filePaths.length}{" "}
                            {group.filePaths.length === 1 ? "file" : "files"}
                            {pureMove ? (
                              " · 0 logic edits"
                            ) : (
                              <>
                                {" · "}
                                <span className="font-mono text-add">+{group.additions}</span>{" "}
                                <span className="font-mono text-destructive">−{group.deletions}</span>
                              </>
                            )}
                          </span>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {pureMove ? (
                            <Button
                              size="xs"
                              variant="secondary"
                              data-testid={`toggle-pure-move-group-${group.id}`}
                              aria-expanded={expandedPureMove}
                              onClick={() => handleToggleSinglePureMove(group.id)}
                            >
                              {expandedPureMove ? (
                                <>
                                  <ChevronUp aria-hidden className="size-3" />
                                  <span>Collapse pure move</span>
                                </>
                              ) : (
                                <>
                                  <ChevronDown aria-hidden className="size-3" />
                                  <span>Expand pure move</span>
                                </>
                              )}
                            </Button>
                          ) : (
                            <button
                              type="button"
                              data-testid={`group-review-toggle-${group.id}`}
                              aria-pressed={isReviewed}
                              onClick={() => handleToggleGroupReviewed(group.id)}
                              className={cn(
                                "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-3xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                                isReviewed
                                  ? "border-add/35 bg-add/12 text-add"
                                  : "border-hairline bg-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                              )}
                            >
                              {isReviewed ? (
                                <>
                                  <CheckCircle2 aria-hidden className="size-3" />
                                  <span>Reviewed</span>
                                </>
                              ) : (
                                <>
                                  <Circle aria-hidden className="size-3" />
                                  <span>Mark reviewed</span>
                                </>
                              )}
                            </button>
                          )}
                        </div>
                      </header>

                      {/* Pure Move Collapsed Summary Strip */}
                      {pureMove ? (
                        <>
                          <div
                            data-testid={`pure-move-summary-${group.id}`}
                            className="flex flex-wrap items-center justify-between gap-2 bg-shell px-4 py-2.5 text-2xs"
                          >
                            {primaryMoveMatch ? (
                              <div className="flex min-w-0 items-center gap-1.5 font-mono text-3xs text-muted-foreground">
                                <button
                                  type="button"
                                  onClick={() =>
                                    onJumpToFile?.(primaryMoveMatch.sourceFile, primaryMoveMatch.sourceStartLine)
                                  }
                                  className="truncate hover:text-foreground hover:underline"
                                >
                                  {primaryMoveMatch.sourceFile}
                                </button>
                                <ArrowRight aria-hidden className="size-3 shrink-0 text-info" />
                                <button
                                  type="button"
                                  onClick={() =>
                                    onJumpToFile?.(primaryMoveMatch.targetFile, primaryMoveMatch.targetStartLine)
                                  }
                                  className="truncate font-medium text-foreground hover:text-info hover:underline"
                                >
                                  {primaryMoveMatch.targetFile}
                                </button>
                              </div>
                            ) : (
                              <div className="flex flex-wrap items-center gap-1.5">
                                {group.filePaths.map((fp) => (
                                  <button
                                    key={fp}
                                    type="button"
                                    onClick={() => onJumpToFile?.(fp)}
                                    className="inline-flex items-center gap-1 rounded-full border border-hairline bg-card px-2 py-0.5 font-mono text-3xs text-secondary-foreground hover:border-hairline-strong hover:text-foreground"
                                  >
                                    <FileTypeIcon name={fileName(fp)} isDir={false} size={11} />
                                    <span>{fp}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                            <span className="inline-flex shrink-0 items-center gap-1 text-3xs text-add">
                              <Check aria-hidden className="size-3" />
                              Verified equivalent · 0 logic edits
                            </span>
                          </div>

                          {expandedPureMove && (
                            <div
                              data-testid={`pure-move-body-${group.id}`}
                              className="border-t border-hairline"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-frame px-4 py-2 text-3xs">
                                <span className="inline-flex items-center gap-1.5 text-info">
                                  <Info aria-hidden className="size-3.5 shrink-0" />
                                  Relocated verbatim ({group.pureMoveLineCount} lines). Highlighted in calm blue instead of red/green churn.
                                </span>
                              </div>
                              <div className="divide-y divide-hairline">
                                {group.hunks.map((hunkRef) => {
                                  const fullHunk = hunkLookup.get(hunkRef.hunkId);
                                  const previewLines = fullHunk?.lines.slice(0, MAX_PREVIEW_LINES) ?? [];
                                  const hiddenCount = Math.max(
                                    0,
                                    (fullHunk?.lines.length ?? 0) - previewLines.length,
                                  );
                                  return (
                                    <div key={hunkRef.hunkId} className="py-1 font-mono text-3xs">
                                      {previewLines.length > 0 ? (
                                        <>
                                          {previewLines.map((line, lineIdx) => (
                                            <div
                                              key={`${hunkRef.hunkId}-${lineIdx}`}
                                              className="grid grid-cols-[2.5rem_2.5rem_1.25rem_minmax(0,1fr)] bg-info/10 pr-3 leading-5"
                                            >
                                              <span className="select-none pr-2 text-right text-faint tabular-nums">
                                                {line.oldLine ?? ""}
                                              </span>
                                              <span className="select-none pr-2 text-right text-faint tabular-nums">
                                                {line.newLine ?? ""}
                                              </span>
                                              <span className="select-none text-center font-medium text-info">
                                                ⇄
                                              </span>
                                              <span className="min-w-0 whitespace-pre-wrap break-words text-secondary-foreground">
                                                {line.content}
                                              </span>
                                            </div>
                                          ))}
                                          {hiddenCount > 0 && (
                                            <div className="px-4 py-1 text-3xs text-faint">
                                              … {hiddenCount} additional unchanged moved lines …
                                            </div>
                                          )}
                                        </>
                                      ) : (
                                        <div className="px-4 py-2 text-3xs text-muted-foreground">
                                          {hunkRef.filePath}:L{hunkRef.newStart} · {hunkRef.additions} moved lines
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </>
                      ) : (
                        <>
                          {/* Group Description & File Jump Chips */}
                          <div className="space-y-2 border-b border-hairline bg-shell px-4 py-2.5">
                            <p className="text-2xs leading-relaxed text-secondary-foreground">
                              {group.summary}
                            </p>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {group.filePaths.map((fp) => {
                                const base = fileName(fp);
                                return (
                                  <button
                                    key={fp}
                                    type="button"
                                    data-testid={`group-file-chip-${group.id}-${fp}`}
                                    onClick={() => onJumpToFile?.(fp)}
                                    title={`Jump to ${fp}`}
                                    className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-hairline bg-card px-2.5 py-0.5 font-mono text-3xs text-secondary-foreground outline-none transition-colors hover:border-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                                  >
                                    <FileTypeIcon name={base} isDir={false} size={11} className="shrink-0" />
                                    <span className="truncate">{fp}</span>
                                  </button>
                                );
                              })}
                              {group.sharedSymbols.slice(0, 4).map((sym) => (
                                <span
                                  key={sym}
                                  className="inline-flex items-center rounded-md border border-hairline bg-well px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
                                >
                                  {sym}
                                </span>
                              ))}
                            </div>
                          </div>

                          {/* Group Hunks */}
                          <div className="divide-y divide-hairline">
                            {visibleHunks.map((hunkRef) => {
                              const fullHunk = hunkLookup.get(hunkRef.hunkId);
                              const classBadge = CLASSIFICATION_BADGE[hunkRef.classification];
                              const parent = dirName(hunkRef.filePath);
                              const base = fileName(hunkRef.filePath);
                              const previewLines = fullHunk?.lines.slice(0, MAX_PREVIEW_LINES) ?? [];
                              const hiddenLines = Math.max(
                                0,
                                (fullHunk?.lines.length ?? 0) - previewLines.length,
                              );
                              const hunkFindings = findingsByHunk.get(hunkRef.hunkId) ?? [];
                              const hunkRevisionKey = buildPrCommentRevisionKey(
                                `hunk:${hunkRef.hunkId}`,
                                prRevisionContext,
                              );
                              const hunkAnchor = resolveHunkCommentAnchor(hunkRef, fullHunk);
                              const isHunkComposerOpen = openPrComposerKey === hunkRevisionKey;
                              const isHunkPosting =
                                localPostingPrKeys.has(hunkRevisionKey) ||
                                Boolean(controlledPostingPrKeys?.has(hunkRevisionKey));
                              const hunkPostedComment = effectivePostedPrComments[hunkRevisionKey];

                              return (
                                <div key={hunkRef.hunkId}>
                                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-frame px-4 py-1.5 text-2xs">
                                    <div className="flex min-w-0 items-center gap-1.5 font-mono text-3xs">
                                      <FileCode2 aria-hidden className="size-3.5 shrink-0 text-info" />
                                      <span className="truncate">
                                        {parent && (
                                          <span className="text-muted-foreground">{parent}/</span>
                                        )}
                                        <span className="font-medium text-foreground">{base}</span>
                                      </span>
                                      {hunkRef.sectionHeader && (
                                        <span className="hidden truncate text-faint sm:inline">
                                          · {hunkRef.sectionHeader}
                                        </span>
                                      )}
                                      {classBadge && (
                                        <span
                                          className={cn(
                                            "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-3xs font-sans font-medium",
                                            classBadge.className,
                                          )}
                                        >
                                          <ArrowLeftRight aria-hidden className="size-2.5" />
                                          {classBadge.label}
                                        </span>
                                      )}
                                    </div>
                                    <div className="flex shrink-0 items-center gap-2">
                                      <span className="font-mono text-3xs tabular-nums">
                                        {hunkRef.additions > 0 && (
                                          <span className="text-add">+{hunkRef.additions}</span>
                                        )}{" "}
                                        {hunkRef.deletions > 0 && (
                                          <span className="text-destructive">−{hunkRef.deletions}</span>
                                        )}
                                      </span>
                                      <Button
                                        size="xs"
                                        variant={isHunkComposerOpen ? "secondary" : "ghost"}
                                        disabled={!prContextReady || isHunkPosting}
                                        title={
                                          !prContextReady
                                            ? PR_COMMENT_DISABLED_TOOLTIP
                                            : `Draft inline PR review comment on ${hunkRef.filePath}:L${hunkAnchor.line}`
                                        }
                                        data-testid={`hunk-comment-pr-${hunkRef.hunkId}`}
                                        onClick={() => handleOpenPrComposer(hunkRevisionKey, "")}
                                      >
                                        <MessageSquarePlus aria-hidden className="size-3" />
                                        <span>Comment on PR</span>
                                      </Button>
                                      {onJumpToFile && (
                                        <button
                                          type="button"
                                          data-testid={`jump-to-file-${hunkRef.hunkId}`}
                                          onClick={() =>
                                            onJumpToFile(hunkRef.filePath, hunkRef.newStart)
                                          }
                                          className="text-3xs font-medium text-info outline-none hover:underline focus-visible:underline"
                                        >
                                          Open in diff
                                        </button>
                                      )}
                                    </div>
                                  </div>

                                  {(hunkPostedComment || (isHunkComposerOpen && prContextReady && prNumber)) && (
                                    <div className="space-y-2 border-b border-hairline bg-card px-4 py-2.5">
                                      {hunkPostedComment && (
                                        <PostedPrCommentBadge
                                          result={hunkPostedComment}
                                          prNumber={prNumber}
                                          testId={`hunk-pr-posted-${hunkRef.hunkId}`}
                                        />
                                      )}
                                      {isHunkComposerOpen && prContextReady && prNumber && (
                                        <InlinePrCommentComposer
                                          anchorKey={hunkRef.hunkId}
                                          prNumber={prNumber}
                                          filePath={hunkRef.filePath}
                                          line={hunkAnchor.line}
                                          side={hunkAnchor.side}
                                          workspacePath={effectiveWorkspacePath}
                                          remoteCapable={remoteSemanticCapable}
                                          commitSha={effectiveCommitSha}
                                          draft={prDrafts[hunkRevisionKey] ?? ""}
                                          onDraftChange={(next) =>
                                            setPrDrafts((prev) => ({
                                              ...prev,
                                              [hunkRevisionKey]: next,
                                            }))
                                          }
                                          posting={isHunkPosting}
                                          error={prErrors[hunkRevisionKey] ?? null}
                                          onSubmit={() => {
                                            void handleSubmitPrComment(
                                              hunkRevisionKey,
                                              hunkRef.filePath,
                                              hunkAnchor.line,
                                              hunkAnchor.side,
                                              "",
                                            );
                                          }}
                                          onCancel={() => setOpenPrComposerKey(null)}
                                          testIdPrefix="hunk-pr"
                                        />
                                      )}
                                    </div>
                                  )}

                                  {previewLines.length > 0 && (
                                    <div className="overflow-x-auto py-1 font-mono text-3xs">
                                      {previewLines.map((line, lineIdx) => {
                                        const isMove =
                                          hunkRef.classification === "pureMove" ||
                                          hunkRef.classification === "pureCopy";
                                        const rowClass = isMove
                                          ? "bg-info/10"
                                          : line.kind === "added"
                                            ? "bg-add/12"
                                            : line.kind === "removed"
                                              ? "bg-destructive/12"
                                              : "";
                                        const sigil = isMove
                                          ? "⇄"
                                          : line.kind === "added"
                                            ? "+"
                                            : line.kind === "removed"
                                              ? "−"
                                              : " ";
                                        const sigilClass = isMove
                                          ? "text-info"
                                          : line.kind === "added"
                                            ? "text-add"
                                            : line.kind === "removed"
                                              ? "text-destructive"
                                              : "text-faint";

                                        return (
                                          <div
                                            key={`${hunkRef.hunkId}-${lineIdx}`}
                                            className={cn(
                                              "grid grid-cols-[2.5rem_2.5rem_1.25rem_minmax(0,1fr)] pr-3 leading-5",
                                              rowClass,
                                            )}
                                          >
                                            <span className="select-none pr-2 text-right text-faint tabular-nums">
                                              {line.oldLine ?? ""}
                                            </span>
                                            <span className="select-none pr-2 text-right text-faint tabular-nums">
                                              {line.newLine ?? ""}
                                            </span>
                                            <span className={cn("select-none text-center font-medium", sigilClass)}>
                                              {sigil}
                                            </span>
                                            <span
                                              className={cn(
                                                "min-w-0 whitespace-pre-wrap break-words",
                                                line.kind === "added"
                                                  ? "text-foreground"
                                                  : "text-secondary-foreground",
                                              )}
                                            >
                                              {line.content}
                                            </span>
                                          </div>
                                        );
                                      })}
                                      {hiddenLines > 0 && (
                                        <div className="px-4 py-1 text-3xs text-faint">
                                          … {hiddenLines} more lines in this hunk …
                                        </div>
                                      )}
                                    </div>
                                  )}

                                  {/* Inline Anchored Bug Catcher Findings */}
                                  {hunkFindings.length > 0 && (
                                    <div className="space-y-2 px-4 pb-3 pt-1">
                                      {hunkFindings.map((finding) => {
                                        const isDispatched = effectiveDispatchedIds.has(finding.id);
                                        const isDispatching = dispatchingIds.has(finding.id);
                                        const findingRevisionKey = buildPrCommentRevisionKey(
                                          finding.id,
                                          prRevisionContext,
                                        );
                                        const isPrComposerOpen = openPrComposerKey === findingRevisionKey;
                                        const isPrPosting =
                                          localPostingPrKeys.has(findingRevisionKey) ||
                                          Boolean(controlledPostingPrKeys?.has(findingRevisionKey));
                                        const postedPrComment =
                                          effectivePostedPrComments[findingRevisionKey];
                                        const severityClass =
                                          finding.severity === "critical"
                                            ? "border-destructive/35"
                                            : finding.severity === "warning"
                                              ? "border-warning/35"
                                              : "border-info/35";
                                        const badgeClass =
                                          finding.severity === "critical"
                                            ? "border-destructive/30 bg-destructive/12 text-destructive"
                                            : finding.severity === "warning"
                                              ? "border-warning/30 bg-warning/12 text-warning"
                                              : "border-info/30 bg-info/12 text-info";

                                        return (
                                          <div
                                            key={finding.id}
                                            data-testid={`inline-finding-${finding.id}`}
                                            className={cn(
                                              "rounded-lg border bg-raised p-3",
                                              isDispatched ? "border-add/35" : severityClass,
                                            )}
                                          >
                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                              <div className="flex flex-wrap items-center gap-1.5">
                                                <span
                                                  className={cn(
                                                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-3xs font-semibold",
                                                    badgeClass,
                                                  )}
                                                >
                                                  {finding.severity === "critical" ? (
                                                    <ShieldAlert aria-hidden className="size-3" />
                                                  ) : finding.severity === "warning" ? (
                                                    <AlertTriangle aria-hidden className="size-3" />
                                                  ) : (
                                                    <Info aria-hidden className="size-3" />
                                                  )}
                                                  {finding.severity === "critical"
                                                    ? "Critical"
                                                    : finding.severity === "warning"
                                                      ? "Warning"
                                                      : "Info"}
                                                </span>
                                                <span className="font-mono text-3xs text-muted-foreground">
                                                  {formatFindingLineSpan(finding)} · {finding.title}
                                                </span>
                                                <span className="inline-flex items-center gap-1 rounded-full border border-hairline bg-muted px-2 py-0.5 text-3xs text-secondary-foreground">
                                                  <Sparkles aria-hidden className="size-2.5 text-info" />
                                                  {formatHarnessLabel(finding)}
                                                </span>
                                              </div>
                                              <div className="flex flex-wrap items-center gap-1.5">
                                                <Button
                                                  size="xs"
                                                  variant={isPrComposerOpen ? "secondary" : "outline"}
                                                  disabled={!prContextReady || isPrPosting}
                                                  title={
                                                    !prContextReady
                                                      ? PR_COMMENT_DISABLED_TOOLTIP
                                                      : `Draft inline PR review comment on ${finding.filePath}:L${Math.max(1, finding.startLine)}`
                                                  }
                                                  data-testid={`inline-comment-pr-${finding.id}`}
                                                  onClick={() =>
                                                    handleOpenPrComposer(
                                                      findingRevisionKey,
                                                      formatFindingInlineCommentDraft(finding),
                                                    )
                                                  }
                                                >
                                                  <MessageSquarePlus aria-hidden className="size-3" />
                                                  <span>Comment on PR</span>
                                                </Button>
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
                                                  data-testid={`inline-autofix-${finding.id}`}
                                                  onClick={() => {
                                                    void handleInlineAutofix(finding);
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
                                              </div>
                                            </div>
                                            <p className="mt-1.5 text-2xs leading-relaxed text-secondary-foreground">
                                              {finding.explanation}
                                            </p>
                                            {postedPrComment && (
                                              <div className="mt-2">
                                                <PostedPrCommentBadge
                                                  result={postedPrComment}
                                                  prNumber={prNumber}
                                                  testId={`inline-pr-posted-${finding.id}`}
                                                />
                                              </div>
                                            )}
                                            {isPrComposerOpen && prContextReady && prNumber && (
                                              <div className="mt-2">
                                                <InlinePrCommentComposer
                                                  anchorKey={finding.id}
                                                  prNumber={prNumber}
                                                  filePath={finding.filePath}
                                                  line={Math.max(1, finding.startLine)}
                                                  side="RIGHT"
                                                  workspacePath={effectiveWorkspacePath}
                                          remoteCapable={remoteSemanticCapable}
                                                  commitSha={effectiveCommitSha}
                                                  draft={
                                                    prDrafts[findingRevisionKey] ??
                                                    formatFindingInlineCommentDraft(finding)
                                                  }
                                                  onDraftChange={(next) =>
                                                    setPrDrafts((prev) => ({
                                                      ...prev,
                                                      [findingRevisionKey]: next,
                                                    }))
                                                  }
                                                  posting={isPrPosting}
                                                  error={prErrors[findingRevisionKey] ?? null}
                                                  onSubmit={() => {
                                                    void handleSubmitPrComment(
                                                      findingRevisionKey,
                                                      finding.filePath,
                                                      Math.max(1, finding.startLine),
                                                      "RIGHT",
                                                      formatFindingInlineCommentDraft(finding),
                                                    );
                                                  }}
                                                  onCancel={() => setOpenPrComposerKey(null)}
                                                  testIdPrefix="inline-pr"
                                                />
                                              </div>
                                            )}
                                            {isDispatched && (
                                              <div
                                                role="status"
                                                data-testid={`inline-dispatched-${finding.id}`}
                                                className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-2 text-3xs text-add"
                                              >
                                                <span className="inline-flex items-center gap-1.5 font-medium">
                                                  <CheckCircle2 aria-hidden className="size-3" />
                                                  Dispatched to active session
                                                </span>
                                                <button
                                                  type="button"
                                                  onClick={() => handleInlineReset(finding.id)}
                                                  className="text-3xs text-muted-foreground hover:text-foreground hover:underline"
                                                >
                                                  Reset
                                                </button>
                                              </div>
                                            )}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </>
                      )}
                    </article>
                  );
                })
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
