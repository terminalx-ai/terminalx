import { useMemo, useRef, useState } from "react";
import { X } from "@/icons";
import { Button } from "@/components/ui/button";
import { Blank, Notice, StateWord } from "@/components/ui/page";
import { SkeletonRows } from "@/components/ui/SurfaceState";
import { cn } from "@/lib/cn";
import {
  buildClientAutofixPrompt,
  buildPrCommentRevisionId,
  buildPrCommentRevisionKey,
  buildSemanticAutofixPrompt,
  countFindingsBySeverity,
  filterFindingsBySeverity,
  formatFindingInlineCommentDraft,
  isInlinePrCommentBodyValid,
  isPrReviewContextReady,
  postSemanticReviewInlineComment,
  sortFindingsBySeverity,
  type AutofixPayload,
  type FindingSeverity,
  type InlineReviewCommentResult,
  type PostInlineReviewCommentParams,
  type ReviewFinding,
} from "@/lib/semanticReview";
import type { UnifiedWorkspaceRoutingInput } from "@/lib/unifiedWorkspace";
import { AnalysisGapsNotice, type AnalysisGap } from "./AnalysisGaps";
import { FindingItem, SEVERITY } from "./FindingItem";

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

/**
 * What the analysis found, worst first. Each finding says how bad it is, where, and offers the one thing to do about it;
 * the button at the foot asks the agent about all that are left at once.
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
        setAutofixError("These findings did not fit in a message. Ask about fewer at a time.");
        return;
      }
      await onAutofix(payload, deliveredFindings);
      setLocalDispatchedIds((prev) => {
        const next = new Set(prev);
        for (const id of deliveredIds) next.add(id);
        return next;
      });
    } catch (err) {
      setAutofixError(err instanceof Error ? err.message : "Couldn’t write the message to the agent. Try again.");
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

  // Only the kinds there are: a filter that would show nothing is not offered.
  const kinds = (["critical", "warning", "info"] as const).filter((kind) => counts[kind] > 0);
  const filters: readonly { value: BugCatcherSeverityFilter; label: string; count: number }[] = kinds.length > 1
    ? [{ value: "all", label: "All", count: counts.total }, ...kinds.map((kind) => ({ value: kind, label: SEVERITY[kind].label, count: counts[kind] }))]
    : [];
  const pending = orderedFindings.filter((finding) => !effectiveDispatchedIds.has(finding.id));

  return (
    <aside aria-label="Findings" data-testid="bug-catcher-panel" className={cn("flex h-full min-h-0 flex-col border-s border-hairline bg-background text-foreground", className)}>
      <header className="flex shrink-0 flex-col gap-2 border-b border-hairline px-4 py-3">
        <div className="flex min-h-6 items-center gap-2">
          <h2 className="text-sm font-medium">Findings</h2>
          {counts.total > 0 && !loading && !error && (
            <span data-testid="bug-catcher-remaining-badge" className="min-w-0 flex-1 text-xs text-muted-foreground tabular-nums">
              {remainingCount === 0 ? <StateWord tone="done">All in your message</StateWord> : `${remainingCount} to look at`}
            </span>
          )}
          {onClose && <Button size="icon-xs" variant="ghost" className="ms-auto" aria-label="Close findings" onClick={onClose}><X /></Button>}
        </div>
        {filters.length > 0 && !loading && !error && (
          <div role="group" aria-label="Filter findings by severity" className="-ms-2 flex flex-wrap items-center gap-0.5">
            {filters.map((item) => (
              <Button key={item.value} size="xs" variant={severityFilter === item.value ? "secondary" : "ghost"} data-testid={`bug-catcher-filter-${item.value}`} aria-pressed={severityFilter === item.value} onClick={() => setSeverityFilter(item.value)}>
                {item.label}<span className="text-faint tabular-nums">{item.count}</span>
              </Button>
            ))}
          </div>
        )}
      </header>
      {autofixError && <Notice tone="failed" className="mx-3 mt-3" onDismiss={() => setAutofixError(null)}>{autofixError}</Notice>}
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
        {!loading && !error && <AnalysisGapsNotice gaps={gaps} className="mx-3 mt-3" />}
        {loading ? (
          <div role="status" data-testid="bug-catcher-loading" className="px-3 py-3"><span className="px-1 text-xs text-muted-foreground">Looking for problems in these changes…</span><SkeletonRows /></div>
        ) : error ? (
          <div data-testid="bug-catcher-error" className="p-3">
            <Notice tone="failed" title="The analysis did not finish" action={onRetry && <Button size="xs" variant="secondary" onClick={onRetry}>Try again</Button>}>{error}</Notice>
          </div>
        ) : orderedFindings.length === 0 ? (
          <Blank data-testid="bug-catcher-empty" title={gaps.length ? "Nothing found in the files checked" : "Nothing found"}>
            {gaps.length
              ? `${gaps.length === 1 ? "1 changed file was" : `${gaps.length} changed files were`} not checked.`
              : "The checks found no problem in these changes."}
          </Blank>
        ) : filteredFindings.length === 0 ? (
          <Blank data-testid="bug-catcher-filter-empty" title="None of this kind" action={<Button size="sm" variant="secondary" onClick={() => setSeverityFilter("all")}>Show all findings</Button>} />
        ) : (
          <div className="divide-y divide-hairline px-4">
            {filteredFindings.map((finding) => {
              const revisionKey = buildPrCommentRevisionKey(finding.id, prRevisionContext);
              const posting = localPostingKeys.has(revisionKey) || Boolean(controlledPostingPrKeys?.has(revisionKey));
              return (
                <FindingItem
                  key={finding.id}
                  idPrefix="bug-catcher"
                  className="py-3.5"
                  finding={finding}
                  sent={effectiveDispatchedIds.has(finding.id)}
                  sending={dispatchingIds.has(finding.id)}
                  onFix={canAutofix ? () => void handleDispatch([finding]) : undefined}
                  onReset={() => handleReset(finding.id)}
                  onInspect={onInspectFinding ? () => onInspectFinding(finding) : undefined}
                  posted={effectivePostedPrComments[revisionKey]}
                  prNumber={prNumber}
                  comment={prContextReady && prNumber ? {
                    open: openComposerKey === revisionKey,
                    posting,
                    onToggle: () => handleOpenCommentComposer(finding),
                    composer: {
                      prNumber,
                      filePath: finding.filePath,
                      line: Math.max(1, finding.startLine),
                      side: "RIGHT",
                      workspacePath: effectiveWorkspacePath,
                      commitSha: effectiveCommitSha,
                      remoteCapable: remoteSemanticCapable,
                      draft: commentDrafts[revisionKey] ?? formatFindingInlineCommentDraft(finding),
                      onDraftChange: (next) => setCommentDrafts((prev) => ({ ...prev, [revisionKey]: next })),
                      posting,
                      error: commentErrors[revisionKey] ?? null,
                      onSubmit: () => void handleSubmitPrComment(finding),
                      onCancel: () => setOpenComposerKey(null),
                    },
                  } : null}
                />
              );
            })}
          </div>
        )}
      </div>
      {!loading && !error && remainingCount > 1 && (
        <footer className="flex shrink-0 items-center gap-2 border-t border-hairline px-4 py-2.5">
          {canAutofix
            ? <Button size="sm" variant="secondary" className="w-full" data-testid="bug-catcher-autofix-all" busy={dispatchingIds.size > 0} onClick={() => void handleDispatch(pending)}>Ask agent to fix all {remainingCount}</Button>
            : <p className="text-xs text-muted-foreground">Open an agent tab in this session to have these fixed.</p>}
        </footer>
      )}
    </aside>
  );
}
