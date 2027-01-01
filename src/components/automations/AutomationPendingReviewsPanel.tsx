import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronRight, CircleAlert, ExternalLink, RefreshCw, X } from "@/icons";
import { FoldBody } from "@/components/ui/Fold";
import { Notice, StateWord } from "@/components/ui/page";
import { WithTooltip } from "@/components/ui/tooltip";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { useMinute } from "@/lib/statusTime";
import { errorMessage } from "@/lib/api";
import {
  AGENTS_HELD_TO_OWN_TOOLS,
  approvePendingReview,
  filterAndSortPendingReviews,
  formatPendingReviewLoadErrors,
  formatTaintProvenance,
  isAutomationReviewsCapabilityError,
  isStaleVersionConflictError,
  isTauriUnavailableError,
  listPendingReviewsForAutomations,
  onAutomationReviewPending,
  pendingReviewKey,
  pendingReviewSubject,
  pendingReviewVersionKey,
  rejectPendingReview,
  sanitizePayloadPreview,
  type AutomationPendingReview,
  type AutomationReviewsRemoteOptions,
  type PendingReviewLoadFailure,
} from "@/lib/automationReviews";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { ago } from "@/lib/time";

export type PendingReviewActionState = "approving" | "rejecting";

export interface UseAutomationPendingReviewsOptions {
  /** Optional remote workspace target/client for routing `automation-reviews/1` RPC calls. */
  remote?: AutomationReviewsRemoteOptions;
  /** Optional callback invoked after an approve or reject mutates backend state (e.g. refresh automation notices/runs). */
  onMutated?: (automationId: string) => void | Promise<void>;
}

export interface UseAutomationPendingReviewsResult {
  items: AutomationPendingReview[];
  refreshing: boolean;
  error: string | null;
  loadError: string | null;
  loadErrors: PendingReviewLoadFailure[];
  busyByKey: Record<string, PendingReviewActionState>;
  busyByAutomationId: Record<string, PendingReviewActionState>;
  updatedVersionKeys: ReadonlySet<string>;
  refresh: () => Promise<void>;
  approve: (item: AutomationPendingReview) => Promise<void>;
  reject: (item: AutomationPendingReview) => Promise<void>;
  dismissError: () => void;
}

const STALE_APPROVE_VERSION_MESSAGE =
  "This event changed since it was loaded. The queue was refreshed — inspect the updated details before approving.";
const STALE_REJECT_VERSION_MESSAGE =
  "This event changed since it was loaded. The queue was refreshed — inspect the updated details before rejecting.";
const STALE_REJECT_MISSING_MESSAGE =
  "This event was no longer pending in the queue (it may have already been decided or replaced). The queue was refreshed.";

/**
 * Loads unapproved `ReviewBeforeSend` events across loaded automations, subscribes to live
 * `"automation_review_pending"` Tauri events, and exposes safe per-automation Approve & Reject handlers.
 */
export function useAutomationPendingReviews(
  automations: readonly { id: string; name: string }[],
  options: UseAutomationPendingReviewsOptions = {},
): UseAutomationPendingReviewsResult {
  const [items, setItems] = useState<AutomationPendingReview[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadErrors, setLoadErrors] = useState<PendingReviewLoadFailure[]>([]);
  const [busyByKey, setBusyByKey] = useState<Record<string, PendingReviewActionState>>({});
  const [busyByAutomationId, setBusyByAutomationId] = useState<
    Record<string, PendingReviewActionState>
  >({});
  const [updatedVersionKeys, setUpdatedVersionKeys] = useState<Set<string>>(() => new Set());

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const inFlightAutomationsRef = useRef<Set<string>>(new Set());
  const onMutatedRef = useRef(options.onMutated);
  onMutatedRef.current = options.onMutated;
  const remoteRef = useRef<AutomationReviewsRemoteOptions>(options.remote);
  remoteRef.current = options.remote;

  const automationKey = useMemo(
    () => automations.map((entry) => `${entry.id}\u0000${entry.name}`).join("\u0001"),
    [automations],
  );
  const targetsRef = useRef<{ id: string; name: string }[]>([]);
  targetsRef.current = useMemo(
    () => automations.map((entry) => ({ id: entry.id, name: entry.name })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed deterministically on id + name
    [automationKey],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadQueue = useCallback(async (showSpinner: boolean) => {
    const seq = ++requestSeqRef.current;
    const targets = targetsRef.current;
    if (targets.length === 0) {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setItems([]);
        setLoadErrors([]);
        setUpdatedVersionKeys(new Set());
        setRefreshing(false);
      }
      return;
    }

    if (showSpinner && mountedRef.current) {
      setRefreshing(true);
    }

    try {
      const batch = await listPendingReviewsForAutomations(targets, remoteRef.current);
      if (!mountedRef.current || requestSeqRef.current !== seq) return;

      const realErrors = batch.errors.filter(
        (entry) => !entry.tauriUnavailable && !isAutomationReviewsCapabilityError(entry.message),
      );
      const failedAutomationIds = new Set(realErrors.map((entry) => entry.automationId));
      const targetIds = new Set(targets.map((entry) => entry.id));

      setLoadErrors(realErrors);
      setItems((prev) => {
        const preservedFromFailed =
          failedAutomationIds.size > 0
            ? prev.filter(
                (entry) =>
                  targetIds.has(entry.automationId) &&
                  failedAutomationIds.has(entry.automationId),
              )
            : [];
        const merged = filterAndSortPendingReviews([...preservedFromFailed, ...batch.items]);

        // Detect live replacement events whose version changed for an already-loaded reviewId.
        const prevVersionsByReview = new Map<string, string>();
        for (const entry of prev) {
          prevVersionsByReview.set(
            pendingReviewKey(entry.automationId, entry.review.reviewId),
            entry.review.version,
          );
        }
        const activeVersionKeys = new Set(
          merged.map((entry) =>
            pendingReviewVersionKey(
              entry.automationId,
              entry.review.reviewId,
              entry.review.version,
            ),
          ),
        );
        const newlyReplaced: string[] = [];
        for (const entry of merged) {
          const baseKey = pendingReviewKey(entry.automationId, entry.review.reviewId);
          const prevVersion = prevVersionsByReview.get(baseKey);
          if (prevVersion && prevVersion !== entry.review.version) {
            newlyReplaced.push(
              pendingReviewVersionKey(
                entry.automationId,
                entry.review.reviewId,
                entry.review.version,
              ),
            );
          }
        }
        setUpdatedVersionKeys((prevUpdated) => {
          const nextUpdated = new Set<string>();
          for (const key of prevUpdated) {
            if (activeVersionKeys.has(key)) nextUpdated.add(key);
          }
          for (const key of newlyReplaced) {
            nextUpdated.add(key);
          }
          if (
            nextUpdated.size === prevUpdated.size &&
            [...nextUpdated].every((key) => prevUpdated.has(key))
          ) {
            return prevUpdated;
          }
          return nextUpdated;
        });

        return merged;
      });
    } catch (cause) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      if (!isTauriUnavailableError(cause) && !isAutomationReviewsCapabilityError(cause)) {
        const message = errorMessage(cause);
        setLoadErrors([
          {
            automationId: "*",
            automationName: "approval queue",
            message,
            tauriUnavailable: false,
          },
        ]);
      }
    } finally {
      // Always clear the spinner when the latest request completes, even if a background
      // refresh superseded an earlier manual refresh.
      if (mountedRef.current && requestSeqRef.current === seq) {
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadQueue(false);
  }, [automationKey, loadQueue]);

  useEffect(() => {
    return onAutomationReviewPending(() => {
      void loadQueue(false);
    });
  }, [loadQueue]);

  const refresh = useCallback(async () => {
    setError(null);
    await loadQueue(true);
  }, [loadQueue]);

  const setDecisionBusy = useCallback(
    (automationId: string, versionKey: string, action: PendingReviewActionState | null) => {
      setBusyByKey((prev) => {
        if (action === null) {
          if (!(versionKey in prev)) return prev;
          const next = { ...prev };
          delete next[versionKey];
          return next;
        }
        return { ...prev, [versionKey]: action };
      });
      setBusyByAutomationId((prev) => {
        if (action === null) {
          if (!(automationId in prev)) return prev;
          const next = { ...prev };
          delete next[automationId];
          return next;
        }
        return { ...prev, [automationId]: action };
      });
    },
    [],
  );

  const approve = useCallback(
    async (item: AutomationPendingReview) => {
      if (inFlightAutomationsRef.current.has(item.automationId)) return;
      const versionKey = pendingReviewVersionKey(
        item.automationId,
        item.review.reviewId,
        item.review.version,
      );
      inFlightAutomationsRef.current.add(item.automationId);
      setDecisionBusy(item.automationId, versionKey, "approving");
      setError(null);
      try {
        await approvePendingReview(
          {
            automationId: item.automationId,
            reviewId: item.review.reviewId,
            expectedVersion: item.review.version,
          },
          remoteRef.current,
        );
        if (!mountedRef.current) return;
        setItems((prev) =>
          prev.filter(
            (entry) =>
              pendingReviewVersionKey(
                entry.automationId,
                entry.review.reviewId,
                entry.review.version,
              ) !== versionKey,
          ),
        );
        await loadQueue(false);
        await onMutatedRef.current?.(item.automationId);
      } catch (cause) {
        if (!mountedRef.current) return;
        if (isStaleVersionConflictError(cause)) {
          setError(STALE_APPROVE_VERSION_MESSAGE);
          await loadQueue(true);
        } else {
          setError(errorMessage(cause));
        }
      } finally {
        inFlightAutomationsRef.current.delete(item.automationId);
        if (mountedRef.current) {
          setDecisionBusy(item.automationId, versionKey, null);
        }
      }
    },
    [loadQueue, setDecisionBusy],
  );

  const reject = useCallback(
    async (item: AutomationPendingReview) => {
      if (inFlightAutomationsRef.current.has(item.automationId)) return;
      const versionKey = pendingReviewVersionKey(
        item.automationId,
        item.review.reviewId,
        item.review.version,
      );
      inFlightAutomationsRef.current.add(item.automationId);
      setDecisionBusy(item.automationId, versionKey, "rejecting");
      setError(null);
      try {
        const rejected = await rejectPendingReview(
          {
            automationId: item.automationId,
            reviewId: item.review.reviewId,
            expectedVersion: item.review.version,
          },
          remoteRef.current,
        );
        if (!mountedRef.current) return;
        if (!rejected) {
          setError(STALE_REJECT_MISSING_MESSAGE);
          await loadQueue(true);
          return;
        }
        setItems((prev) =>
          prev.filter(
            (entry) =>
              pendingReviewVersionKey(
                entry.automationId,
                entry.review.reviewId,
                entry.review.version,
              ) !== versionKey,
          ),
        );
        await loadQueue(false);
        await onMutatedRef.current?.(item.automationId);
      } catch (cause) {
        if (!mountedRef.current) return;
        if (isStaleVersionConflictError(cause)) {
          setError(STALE_REJECT_VERSION_MESSAGE);
          await loadQueue(true);
        } else {
          setError(errorMessage(cause));
        }
      } finally {
        inFlightAutomationsRef.current.delete(item.automationId);
        if (mountedRef.current) {
          setDecisionBusy(item.automationId, versionKey, null);
        }
      }
    },
    [loadQueue, setDecisionBusy],
  );

  const dismissError = useCallback(() => setError(null), []);
  const loadError = useMemo(() => formatPendingReviewLoadErrors(loadErrors), [loadErrors]);

  return {
    items,
    refreshing,
    error,
    loadError,
    loadErrors,
    busyByKey,
    busyByAutomationId,
    updatedVersionKeys,
    refresh,
    approve,
    reject,
    dismissError,
  };
}

export interface AutomationPendingReviewsPanelProps {
  items: readonly AutomationPendingReview[];
  refreshing?: boolean;
  error?: string | null;
  loadError?: string | null;
  busyByKey?: Readonly<Record<string, PendingReviewActionState>>;
  busyByAutomationId?: Readonly<Record<string, PendingReviewActionState>>;
  updatedVersionKeys?: ReadonlySet<string>;
  onApprove: (item: AutomationPendingReview) => void;
  onReject: (item: AutomationPendingReview) => void;
  onRefresh?: () => void;
  onDismissError?: () => void;
  onSelectAutomation?: (automationId: string) => void;
  /** The agent an automation starts, as it is set now: a card says before the approval when that agent keeps all its tools. */
  agentOf?: (automationId: string) => { id: string; name: string } | null;
  /** When set, omits redundant per-card automation switcher links because the view is already scoped. */
  scopedAutomationId?: string | null;
  className?: string;
}

/** How many stand on the page before one asks for the rest. */
const SHOWN = 4;

/**
 * Events from outside that wait for a person before anything starts (`ExecutionGate::ReviewBeforeSend`). Nothing is
 * drawn while none waits and nothing failed.
 */
export function AutomationPendingReviewsPanel({
  items,
  refreshing = false,
  error = null,
  loadError = null,
  busyByKey = {},
  busyByAutomationId = {},
  updatedVersionKeys,
  onApprove,
  onReject,
  onRefresh,
  onDismissError,
  onSelectAutomation,
  agentOf,
  scopedAutomationId = null,
  className,
}: AutomationPendingReviewsPanelProps) {
  const pendingItems = useMemo(() => filterAndSortPendingReviews(items), [items]);
  const [all, setAll] = useState(false);

  const busyAutomationIds = useMemo(() => {
    const busy = new Set<string>();
    for (const [automationId, action] of Object.entries(busyByAutomationId)) {
      if (action) busy.add(automationId);
    }
    for (const [key, action] of Object.entries(busyByKey)) {
      if (!action) continue;
      const idx = key.indexOf(":");
      busy.add(idx > 0 ? key.slice(0, idx) : key);
    }
    return busy;
  }, [busyByAutomationId, busyByKey]);

  if (pendingItems.length === 0 && !error && !loadError) return null;

  const count = pendingItems.length;
  const shown = all || count <= SHOWN + 1 ? pendingItems : pendingItems.slice(0, SHOWN);

  return (
    <section aria-label="Waiting for your approval" data-testid="automation-pending-reviews-panel" className={cn("tx-needs-you rounded-xl", className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 px-4 pt-3 pb-1">
        <div className="min-w-0 flex-1 basis-60">
          <h2 className="flex items-center gap-2 text-body font-medium text-warning">
            <span aria-hidden className="size-1.5 rounded-full bg-warning" />Waiting for your approval
            {count > 0 && <span data-testid="pending-reviews-count" className="tabular-nums">{count}</span>}
          </h2>
          {count > 0 && <p className="mt-0.5 text-support text-muted-foreground">TerminalX can’t tell that {count === 1 ? "this" : "these"} came from you, so nothing starts until you approve it.</p>}
        </div>
        {onRefresh && !loadError && (
          <WithTooltip label="Look again">
            <Button variant="ghost" size="icon-xs" aria-label="Refresh pending reviews" disabled={refreshing} onClick={onRefresh}>
              {refreshing ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
            </Button>
          </WithTooltip>
        )}
      </div>

      {(loadError || error) && (
        <div className="flex flex-col gap-2 px-3 py-2">
          {loadError && (
            <div data-testid="pending-reviews-load-error">
              <Notice tone="failed" action={onRefresh && <Button variant="secondary" size="sm" busy={refreshing} onClick={onRefresh}>Try again</Button>}><span className="break-words text-foreground">{loadError}</span></Notice>
            </div>
          )}
          {error && (
            <div role="alert" data-testid="pending-reviews-error" className="tx-notice flex items-start gap-2 rounded-xl px-4 py-3 text-body" data-tone="failed">
              <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-destructive" />
              <span className="min-w-0 flex-1 break-words text-foreground">{error}</span>
              {onDismissError && <Button variant="ghost" size="icon-xs" aria-label="Dismiss approval queue error" onClick={onDismissError}><X /></Button>}
            </div>
          )}
        </div>
      )}

      {count > 0 && (
        <div data-testid="pending-reviews-list" className="divide-y divide-hairline px-4">
          {shown.map((item) => {
            const versionKey = pendingReviewVersionKey(item.automationId, item.review.reviewId, item.review.version);
            return (
              <PendingReviewCard
                key={versionKey}
                item={item}
                busyAction={busyByKey[versionKey] ?? busyByKey[pendingReviewKey(item.automationId, item.review.reviewId)] ?? null}
                automationBusy={busyAutomationIds.has(item.automationId)}
                versionUpdated={updatedVersionKeys?.has(versionKey) ?? false}
                showAutomationLink={scopedAutomationId !== item.automationId}
                onSelectAutomation={onSelectAutomation}
                agent={agentOf?.(item.automationId) ?? null}
                onApprove={onApprove}
                onReject={onReject}
              />
            );
          })}
        </div>
      )}
      {shown.length < count && <Button variant="ghost" size="sm" className="mx-1.5 mb-1.5" onClick={() => setAll(true)}>Show {count - shown.length} more</Button>}
    </section>
  );
}

function PendingReviewCard({
  item,
  busyAction,
  automationBusy,
  versionUpdated,
  showAutomationLink,
  onSelectAutomation,
  agent,
  onApprove,
  onReject,
}: {
  item: AutomationPendingReview;
  busyAction: PendingReviewActionState | null;
  automationBusy: boolean;
  versionUpdated: boolean;
  showAutomationLink: boolean;
  onSelectAutomation?: (automationId: string) => void;
  agent: { id: string; name: string } | null;
  onApprove: (item: AutomationPendingReview) => void;
  onReject: (item: AutomationPendingReview) => void;
}) {
  useMinute();
  const { review } = item;
  const provenance = useMemo(() => formatTaintProvenance(review.assessment), [review.assessment]);
  const preview = useMemo(() => sanitizePayloadPreview(review.payloadSummary), [review.payloadSummary]);
  const [payloadOpen, setPayloadOpen] = useState(false);

  const subject = useMemo(() => pendingReviewSubject(review), [review]);
  const safeSubject = subject.title;
  const author = provenance.actorLabel ?? subject.author;
  const isBusy = busyAction !== null || automationBusy;
  const isApproving = busyAction === "approving";
  const isRejecting = busyAction === "rejecting";
  const keepsTools = agent !== null && !AGENTS_HELD_TO_OWN_TOOLS.includes(agent.id);
  const keepsToolsId = useId();

  return (
    <article
      data-testid="pending-review-card"
      data-review-id={review.reviewId}
      data-review-version={review.version}
      data-automation-id={item.automationId}
      className="py-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-72">
          <h3 className="flex min-w-0 items-start gap-1 text-body font-medium text-foreground">
            <span className="min-w-0 break-words">{safeSubject}</span>
            {subject.url && (
              <WithTooltip label="Open in the browser">
                <Button variant="ghost" size="icon-xs" className="-my-0.5 shrink-0" aria-label={`Open ${safeSubject} in the browser`} onClick={() => void openExternalWebUrl(subject.url!)}><ExternalLink aria-hidden /></Button>
              </WithTooltip>
            )}
          </h3>
          <p className="mt-0.5 flex flex-wrap gap-x-1.5 text-support text-muted-foreground">
            {showAutomationLink && <>
              {onSelectAutomation
                ? <button type="button" onClick={() => onSelectAutomation(item.automationId)} className="max-w-full truncate rounded text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/45">{item.automationName}</button>
                : <span className="max-w-full truncate text-foreground">{item.automationName}</span>}
              <span aria-hidden>·</span>
            </>}
            <span>{provenance.sourceLabel}</span>
            {author && <><span aria-hidden>·</span><span className="truncate">by {author}</span></>}
            {provenance.originLabel && <><span aria-hidden>·</span><span className="truncate font-mono">{provenance.originLabel}</span></>}
            <span aria-hidden>·</span><span title={review.queuedAt}>{ago(Date.parse(review.queuedAt))}</span>
          </p>
          <p className="mt-0.5 text-support text-muted-foreground">
            {provenance.tags.length > 0 && <span aria-label="Taint tags">{provenance.tags.map((tag) => <span key={tag.raw}><span title={tag.raw} className={tag.tone === "warning" ? "text-warning" : undefined}>{tag.label}</span>{" · "}</span>)}</span>}
            <span>{provenance.reason}</span>
          </p>
          {versionUpdated && <p className="mt-1.5" data-testid="pending-review-version-updated"><StateWord tone="attention">It changed since you last saw it. Read it again.</StateWord></p>}
          {keepsTools && (
            <p id={keepsToolsId} data-testid="pending-review-keeps-tools" className="mt-1.5 flex items-start gap-1.5 text-body text-foreground">
              <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
              <span className="min-w-0 break-words">{agent.name} keeps all its tools and connections in this run.</span>
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="ghost" size="sm" busy={isRejecting} disabled={isBusy} aria-label={`Reject ${safeSubject}`} onClick={() => onReject(item)}>Reject</Button>
          <Button variant="secondary" size="sm" busy={isApproving} disabled={isBusy} aria-label={`Approve and run ${safeSubject}`} aria-describedby={keepsTools ? keepsToolsId : undefined} onClick={() => onApprove(item)}>Approve and run</Button>
        </div>
      </div>

      <button type="button" aria-expanded={payloadOpen} data-testid="pending-review-payload-toggle" onClick={() => setPayloadOpen((open) => !open)} className="mt-1.5 inline-flex items-center gap-1 rounded text-support text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45">
        <ChevronRight aria-hidden className={cn("size-3.5 text-faint transition-transform duration-150", payloadOpen && "rotate-90")} />
        What the agent would get
      </button>
      <FoldBody open={payloadOpen} lazy>
        <div className="pt-2" data-testid="pending-review-payload-preview">
          <pre className="tx-notice max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-xl px-3 py-2.5 font-mono text-code leading-relaxed text-foreground scrollbar-thin">{preview.text}</pre>
          {preview.truncated && <p className="mt-1 text-support text-faint">This is its start; the rest was cut off.</p>}
        </div>
      </FoldBody>
    </article>
  );
}
