import { useMemo, useRef, useState } from "react";
import { ArrowRight, Check, ChevronRight, MessageSquarePlus } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { FoldBody } from "@/components/ui/Fold";
import { Blank, Notice, StateWord, type Tone } from "@/components/ui/page";
import { SkeletonRows } from "@/components/ui/SurfaceState";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import {
  assignFindingsToHunks,
  buildPrCommentRevisionId,
  buildPrCommentRevisionKey,
  findingsForGroup,
  formatFindingInlineCommentDraft,
  isInlinePrCommentBodyValid,
  isPrReviewContextReady,
  isPureRefactorGroup,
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
import { AnalysisGapsNotice, type AnalysisGap } from "./AnalysisGaps";
import { resolveAutofixPayload } from "./BugCatcherPanel";
import { DiffStats } from "./FileDiff";
import { FindingItem } from "./FindingItem";
import { InlinePrCommentComposer, PostedPrCommentBadge } from "./InlinePrComment";

export type SemanticViewMode = "flat" | "guide";

export interface SemanticModeToggleProps {
  value: SemanticViewMode;
  onChange: (mode: SemanticViewMode) => void;
  disabled?: boolean;
  className?: string;
}

/**
 * Shared segmented switcher between classic `Flat files` and semantic `Guide View`.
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
      className={cn("h-6.5 text-dense", className)}
      options={[
        {
          value: "flat",
          "aria-label": "Flat files",
          title: "Every file, in order",
          label: (
            "Files"
          ),
        },
        {
          value: "guide",
          "aria-label": "Guide view",
          title: "The changes grouped by what they do, riskiest first",
          label: (
            "Guide"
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

const IMPACT: Record<ReviewImpact, { label: string; tone: Tone }> = {
  high: { label: "High risk", tone: "failed" },
  medium: { label: "Medium risk", tone: "attention" },
  low: { label: "Low risk", tone: "neutral" },
};

/** A part that is not plain editing says what it is; an edit needs no word. */
const KIND: Record<HunkChangeKind, string | null> = {
  logicEdit: null,
  pureMove: "Only moved",
  editedMove: "Moved and edited",
  pureCopy: "Only copied",
};

const MAX_PREVIEW_LINES = 18;
const lines = (n: number) => `${n} ${n === 1 ? "line" : "lines"}`;

function CodeLines({ hunk, moved }: { hunk: SemanticDiffHunk; moved: boolean }) {
  const shown = hunk.lines.slice(0, MAX_PREVIEW_LINES);
  const hidden = hunk.lines.length - shown.length;
  return (
    <div className="overflow-x-auto py-1 font-mono text-dense">
      {shown.map((line, index) => {
        const kind = moved ? "moved" : line.kind;
        return (
          <div key={index} className={cn("grid grid-cols-[2.5rem_2.5rem_1.25rem_minmax(0,1fr)] pe-3 leading-5", kind === "moved" ? "bg-info/10" : kind === "added" ? "bg-add/12" : kind === "removed" && "bg-destructive/12")}>
            <span className="pe-2 text-end text-faint tabular-nums select-none">{line.oldLine ?? ""}</span>
            <span className="pe-2 text-end text-faint tabular-nums select-none">{line.newLine ?? ""}</span>
            <span className={cn("text-center select-none", kind === "moved" ? "text-info" : kind === "added" ? "text-add" : kind === "removed" ? "text-destructive" : "text-faint")}>
              {kind === "moved" ? "⇄" : kind === "added" ? "+" : kind === "removed" ? "−" : " "}
            </span>
            <span className={cn("min-w-0 break-words whitespace-pre-wrap", kind === "added" ? "text-foreground" : "text-secondary-foreground")}>{line.content}</span>
          </div>
        );
      })}
      {hidden > 0 && <p className="px-4 py-1 font-sans text-support text-faint">{lines(hidden)} more in the diff</p>}
    </div>
  );
}

/**
 * The changes in the order to read them: what they do, riskiest first. A group folds away once it is read, and code that
 * was only moved stays folded, so what is open is always what is left. Findings are said under the lines they are about.
 */
export function SemanticReviewGuide({
  report,
  extraFindings = [],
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
  const [logicEditsOnly, setLogicEditsOnly] = useState(false);
  const [pureMovesExpandedDefault, setPureMovesExpandedDefault] = useState(false);
  const [pureMoveOverrides, setPureMoveOverrides] = useState<Record<string, boolean>>({});
  /** Groups opened or closed by hand; every other one is open until it is read. */
  const [groupsOpen, setGroupsOpen] = useState<Record<string, boolean>>({});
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
    // Read: it folds away. Marked by mistake: it is open again.
    setGroupsOpen(({ [groupId]: _byHand, ...rest }) => rest);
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

  const commentOn = (key: string, at: { filePath: string; line: number; side: InlineReviewCommentSide }, initial: string) => {
    if (!prContextReady || !prNumber) return null;
    const { filePath, line, side } = at;
    const posting = localPostingPrKeys.has(key) || Boolean(controlledPostingPrKeys?.has(key));
    return {
      open: openPrComposerKey === key,
      posting,
      onToggle: () => handleOpenPrComposer(key, initial),
      composer: {
        prNumber, filePath, line, side, posting,
        workspacePath: effectiveWorkspacePath,
        remoteCapable: remoteSemanticCapable,
        commitSha: effectiveCommitSha,
        draft: prDrafts[key] ?? initial,
        onDraftChange: (next: string) => setPrDrafts((prev) => ({ ...prev, [key]: next })),
        error: prErrors[key] ?? null,
        onSubmit: () => void handleSubmitPrComment(key, filePath, line, side, initial),
        onCancel: () => setOpenPrComposerKey(null),
      },
    };
  };
  const readable = sortedGroups.filter((group) => !isPureRefactorGroup(group));
  const readCount = readable.filter((group) => reviewedGroupIds.has(group.id)).length;
  const file = (path: string, className?: string, line?: number, testId?: string) => (
    <button type="button" data-testid={testId} disabled={!onJumpToFile} title={onJumpToFile ? `Show ${path} in the diff` : path} onClick={() => onJumpToFile?.(path, line)}
      className={cn("min-w-0 truncate rounded text-start font-mono text-dense text-muted-foreground outline-none enabled:hover:text-foreground enabled:hover:underline focus-visible:ring-2 focus-visible:ring-ring/45", className)}>{path}</button>
  );

  const ready = !loading && !error && !!report && report.groups.length > 0;
  return (
    <div data-testid="semantic-review-guide" className={cn("@container/guide flex h-full min-h-0 flex-col overflow-y-auto bg-background text-foreground scrollbar-thin", className)}>
      {!loading && !error && gaps.length > 0 && <AnalysisGapsNotice gaps={gaps} className="mx-3 mt-3 shrink-0" />}
      {loading && <div role="status" data-testid="semantic-guide-loading" className="px-3 py-3"><span className="px-1 text-support text-muted-foreground">Reading what these changes do…</span><SkeletonRows /></div>}
      {!loading && error && (
        <div data-testid="semantic-guide-error" className="p-3">
          <Notice tone="failed" title="Couldn’t put these changes in order" action={onRetry && <Button size="xs" variant="secondary" onClick={onRetry}>Try again</Button>}>{error} Every file is still under Files.</Notice>
        </div>
      )}
      {!loading && !error && !ready && <Blank data-testid="semantic-guide-empty" title="Nothing to guide you through">These changes have no code the guide can group. Every file is under Files.</Blank>}
      {ready && (
        <>
          <div data-testid="semantic-guide-toolbar" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 pt-3 pb-1">
            <p data-testid="semantic-guide-summary" className="me-auto text-support text-muted-foreground">
              Riskiest first.{" "}
              {readable.length > 0 && <span data-testid="semantic-guide-reviewed-progress" className={cn("tabular-nums", readCount === readable.length && "text-foreground")}>{readCount === readable.length ? "All read" : `${readCount} of ${readable.length} read`}</span>}
            </p>
            {totalPureMoveLines > 0 && (
              <div className="-me-2 flex items-center">
                {!logicEditsOnly && <Button size="xs" variant="ghost" data-testid="toggle-pure-moves" aria-pressed={!anyPureMoveCollapsed} onClick={handleTogglePureMovesPill}>{anyPureMoveCollapsed ? "Show" : "Fold"} {lines(totalPureMoveLines)} only moved</Button>}
                <Button size="xs" variant={logicEditsOnly ? "secondary" : "ghost"} data-testid="filter-logic-edits-only" aria-pressed={logicEditsOnly} onClick={() => setLogicEditsOnly((prev) => !prev)}>Edits only</Button>
              </div>
            )}
          </div>
          {visibleGroups.length === 0 && <Blank data-testid="semantic-guide-filter-empty" title="Nothing was edited" action={<Button size="sm" variant="secondary" onClick={() => setLogicEditsOnly(false)}>Show what moved</Button>}>These changes only move code.</Blank>}
          <div className="divide-y divide-hairline pb-6">
            {visibleGroups.map((group) => {
              const pureMove = isPureRefactorGroup(group);
              const read = reviewedGroupIds.has(group.id);
              const open = pureMove ? isGroupPureMoveExpanded(group.id) : groupsOpen[group.id] ?? !read;
              const move = group.hunks.flatMap((hunk) => moveMatchesByHunk.get(hunk.hunkId) ?? []).find((match) => match.kind === "pureMove" || match.kind === "pureCopy");
              const hunks = logicEditsOnly ? group.hunks.filter((hunk) => hunk.classification !== "pureMove") : group.hunks;
              const findings = findingsForGroup(report, group.id, extraFindings);
              const findingsByHunk = assignFindingsToHunks(hunks, findings, hunkLookup);
              const toggle = () => pureMove ? handleToggleSinglePureMove(group.id) : setGroupsOpen((prev) => ({ ...prev, [group.id]: !open }));
              const byHunk = new Set(hunks.map((hunk) => hunk.filePath));
              return (
                <section key={group.id} data-testid={`semantic-group-${group.id}`} data-impact={group.impact} data-pure-move-group={pureMove ? "true" : "false"} aria-label={group.title} className="px-4 py-3">
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <h2>
                        <button type="button" aria-expanded={open} data-testid={pureMove ? `toggle-pure-move-group-${group.id}` : `group-toggle-${group.id}`} onClick={toggle}
                          className={cn("-ms-1 flex max-w-full items-start gap-1.5 rounded-md py-0.5 pe-1 text-start text-body font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/45", read ? "text-muted-foreground" : "text-foreground")}>
                          <ChevronRight aria-hidden className={cn("mt-0.5 size-4 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")} />
                          <span className="min-w-0 break-words">{group.title}</span>
                        </button>
                      </h2>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 ps-4.5 text-support text-muted-foreground">
                        {pureMove
                          ? <span data-testid={`group-pure-move-badge-${group.id}`}>{lines(group.pureMoveLineCount)} only moved, nothing edited</span>
                          : <>
                            {read ? <StateWord tone="done">Read</StateWord> : <StateWord tone={IMPACT[group.impact].tone}><span data-testid={`group-risk-badge-${group.id}`}>{IMPACT[group.impact].label}</span></StateWord>}
                            <DiffStats additions={group.additions} deletions={group.deletions} />
                            {findings.length > 0 && !open && <span>{findings.length} {findings.length === 1 ? "finding" : "findings"}</span>}
                          </>}
                      </div>
                    </div>
                    {!pureMove && (
                      <Button size="xs" variant={read ? "ghost" : "secondary"} data-testid={`group-review-toggle-${group.id}`} aria-pressed={read} onClick={() => handleToggleGroupReviewed(group.id)}>
                        {read ? "Not read" : <><Check aria-hidden />Mark as read</>}
                      </Button>
                    )}
                  </div>
                  {pureMove && (
                    <div data-testid={`pure-move-summary-${group.id}`} className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 ps-4.5">
                      {move
                        ? <>{file(move.sourceFile, undefined, move.sourceStartLine)}<ArrowRight aria-label="moved to" className="size-3 shrink-0 text-faint" />{file(move.targetFile, "text-foreground", move.targetStartLine)}</>
                        : group.filePaths.map((path) => <span key={path} className="flex min-w-0 max-w-full">{file(path)}</span>)}
                    </div>
                  )}
                  {!pureMove && <FoldBody open={open} className="ps-4.5"><p className="pt-1.5 text-dense leading-relaxed text-secondary-foreground">{group.summary}</p></FoldBody>}
                  {open && <div data-testid={pureMove ? `pure-move-body-${group.id}` : undefined} className="tx-unfold -mx-4 mt-2.5 flex flex-col">
                    {hunks.map((ref, index) => {
                      const hunk = hunkLookup.get(ref.hunkId);
                      const moved = ref.classification === "pureMove" || ref.classification === "pureCopy";
                      if (pureMove) return hunk?.lines.length
                        ? <CodeLines key={ref.hunkId} hunk={hunk} moved />
                        : <p key={ref.hunkId} className="px-4 py-1 font-mono text-dense text-muted-foreground">{ref.filePath}, line {ref.newStart} · {lines(ref.additions)}</p>;
                      const key = buildPrCommentRevisionKey(`hunk:${ref.hunkId}`, prRevisionContext);
                      const anchor = resolveHunkCommentAnchor(ref, hunk);
                      const comment = commentOn(key, { filePath: ref.filePath, line: anchor.line, side: anchor.side }, "");
                      const posted = effectivePostedPrComments[key];
                      const firstOfFile = hunks.findIndex((other) => other.filePath === ref.filePath) === index;
                      const kind = KIND[ref.classification];
                      return (
                        <div key={ref.hunkId} className="border-t border-hairline">
                          <div className="flex min-h-8 items-center gap-2 px-4 py-1 ps-8.5">
                            {file(ref.filePath, "flex-initial", ref.newStart, firstOfFile ? `group-file-chip-${group.id}-${ref.filePath}` : `jump-to-file-${ref.hunkId}`)}
                            {ref.sectionHeader && <span className="hidden min-w-0 truncate font-mono text-dense text-faint @min-[560px]/guide:inline">{ref.sectionHeader}</span>}
                            {kind && <span className="shrink-0 text-support text-muted-foreground">{kind}</span>}
                            {comment && !posted && (
                              <WithTooltip label={`Comment on line ${anchor.line} on the pull request`}>
                                <Button size="icon-xs" variant="ghost" className="ms-auto" aria-label={`Comment on ${ref.filePath}, line ${anchor.line}, on the pull request`} aria-expanded={comment.open} disabled={comment.posting} data-testid={`hunk-comment-pr-${ref.hunkId}`} onClick={comment.onToggle}><MessageSquarePlus /></Button>
                              </WithTooltip>
                            )}
                          </div>
                          {(posted || comment?.open) && (
                            <div className="px-4 pb-2.5 ps-8.5">
                              {posted && <PostedPrCommentBadge result={posted} prNumber={prNumber} testId={`hunk-pr-posted-${ref.hunkId}`} />}
                              {comment?.open && <InlinePrCommentComposer {...comment.composer} anchorKey={ref.hunkId} testIdPrefix="hunk-pr" />}
                            </div>
                          )}
                          {!!hunk?.lines.length && <CodeLines hunk={hunk} moved={moved} />}
                          {(findingsByHunk.get(ref.hunkId) ?? []).map((finding) => {
                            const findingKey = buildPrCommentRevisionKey(finding.id, prRevisionContext);
                            return (
                              <FindingItem key={finding.id} idPrefix="inline" className="px-4 py-3 ps-8.5" finding={finding}
                                sent={effectiveDispatchedIds.has(finding.id)} sending={dispatchingIds.has(finding.id)}
                                onFix={canAutofix ? () => void handleInlineAutofix(finding) : undefined} onReset={() => handleInlineReset(finding.id)}
                                posted={effectivePostedPrComments[findingKey]} prNumber={prNumber}
                                comment={commentOn(findingKey, { filePath: finding.filePath, line: Math.max(1, finding.startLine), side: "RIGHT" }, formatFindingInlineCommentDraft(finding))} />
                            );
                          })}
                        </div>
                      );
                    })}
                    {!pureMove && group.filePaths.filter((path) => !byHunk.has(path)).map((path) => <div key={path} className="flex border-t border-hairline px-4 py-1.5 ps-8.5">{file(path, undefined, undefined, `group-file-chip-${group.id}-${path}`)}</div>)}
                  </div>}
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
