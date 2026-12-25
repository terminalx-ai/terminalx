import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clock3,
  ExternalLink,
  FileCode2,
  Globe,
  RefreshCw,
  ShieldAlert,
  UserRound,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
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
import { relativeTime } from "@/lib/time";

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
  defaultExpanded?: boolean;
  className?: string;
}

/**
 * High-signal Onyx amber/warning approval queue for untrusted automation events
 * held by `ExecutionGate::ReviewBeforeSend`. Renders nothing when no unapproved
 * reviews are queued AND no queue/action errors need user attention.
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
  defaultExpanded = true,
  className,
}: AutomationPendingReviewsPanelProps) {
  const pendingItems = useMemo(() => filterAndSortPendingReviews(items), [items]);
  const [expanded, setExpanded] = useState(defaultExpanded);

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

  return (
    <section
      aria-label="Automation approval queue"
      data-testid="automation-pending-reviews-panel"
      className={cn(
        "overflow-hidden rounded-2xl border border-warning/35 bg-warning/10",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <button
          type="button"
          aria-expanded={expanded}
          data-testid="pending-reviews-toggle"
          onClick={() => setExpanded((current) => !current)}
          className="flex min-w-[min(100%,15rem)] flex-1 items-center gap-3 rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <div className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-warning/30 bg-warning/15 text-warning">
            <ShieldAlert aria-hidden className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold tracking-tight text-foreground">
                Pending approvals
              </h2>
              {count > 0 ? (
                <span
                  data-testid="pending-reviews-count"
                  className="tx-status-pill tx-pill-waiting whitespace-nowrap text-2xs tabular-nums"
                >
                  {count} {count === 1 ? "event awaiting review" : "events awaiting review"}
                </span>
              ) : (
                <span
                  data-testid="pending-reviews-count"
                  className="tx-status-pill tx-pill-error whitespace-nowrap text-2xs"
                >
                  Queue status unavailable
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              TerminalX can’t tell that these came from you, so nothing starts until you approve it.
            </p>
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {onRefresh && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="rounded-full"
              aria-label="Refresh pending reviews"
              disabled={refreshing}
              onClick={onRefresh}
            >
              {refreshing ? (
                <ProcessingMark size="icon" tone="current" decorative />
              ) : (
                <RefreshCw className="size-3.5" />
              )}
            </Button>
          )}
          {count > 0 && (
            <Button
              variant="secondary"
              size="sm"
              className="rounded-full px-3"
              aria-expanded={expanded}
              onClick={() => setExpanded((current) => !current)}
            >
              {expanded ? (
                <>
                  <ChevronDown className="size-3.5 text-muted-foreground" /> Hide queue
                </>
              ) : (
                <>
                  <ChevronRight className="size-3.5 text-muted-foreground" /> Review ({count})
                </>
              )}
            </Button>
          )}
        </div>
      </div>

      {loadError && (
        <div
          role="alert"
          data-testid="pending-reviews-load-error"
          className="mx-4 mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <CircleAlert aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{loadError}</span>
          {onRefresh && (
            <Button
              variant="secondary"
              size="sm"
              className="h-6 rounded-full px-2.5 text-2xs"
              disabled={refreshing}
              onClick={onRefresh}
            >
              Retry
            </Button>
          )}
        </div>
      )}

      {error && (
        <div
          role="alert"
          data-testid="pending-reviews-error"
          className="mx-4 mb-3 flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          {onDismissError && (
            <button
              type="button"
              aria-label="Dismiss approval queue error"
              onClick={onDismissError}
              className="shrink-0 rounded-full p-0.5 text-destructive/80 transition-colors hover:bg-destructive/15 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      )}

      {expanded && count > 0 && (
        <div
          data-testid="pending-reviews-list"
          className="divide-y divide-hairline border-t border-warning/25 bg-card/90"
        >
          {pendingItems.map((item) => {
            const versionKey = pendingReviewVersionKey(
              item.automationId,
              item.review.reviewId,
              item.review.version,
            );
            const legacyKey = pendingReviewKey(item.automationId, item.review.reviewId);
            const busyAction = busyByKey[versionKey] ?? busyByKey[legacyKey] ?? null;
            const automationBusy = busyAutomationIds.has(item.automationId);
            const versionUpdated = updatedVersionKeys?.has(versionKey) ?? false;
            return (
              <PendingReviewCard
                key={versionKey}
                item={item}
                busyAction={busyAction}
                automationBusy={automationBusy}
                versionUpdated={versionUpdated}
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
  const { review } = item;
  const provenance = useMemo(() => formatTaintProvenance(review.assessment), [review.assessment]);
  const preview = useMemo(() => sanitizePayloadPreview(review.payloadSummary), [review.payloadSummary]);
  const [payloadOpen, setPayloadOpen] = useState(false);

  const subject = useMemo(() => pendingReviewSubject(review), [review]);
  const safeSubject = subject.title;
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
      className="px-4 py-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-[min(100%,18rem)] flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-2xs">
            {showAutomationLink && (
              onSelectAutomation ? (
                <button
                  type="button"
                  onClick={() => onSelectAutomation(item.automationId)}
                  className="max-w-full truncate rounded font-semibold text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  {item.automationName}
                </button>
              ) : (
                <span className="max-w-full truncate font-semibold text-foreground">
                  {item.automationName}
                </span>
              )
            )}
            <span className="inline-flex items-center rounded-full border border-hairline bg-well/80 px-2 py-0.5 font-medium text-muted-foreground">
              {provenance.sourceLabel}
            </span>
            <span className="tx-status-pill tx-pill-waiting text-2xs">
              {provenance.gateLabel}
            </span>
            {versionUpdated && (
              <span
                data-testid="pending-review-version-updated"
                className="inline-flex items-center rounded-full border border-warning/35 bg-warning/15 px-2 py-0.5 font-medium text-warning"
              >
                Updated — re-inspect
              </span>
            )}
            <span
              title={review.queuedAt}
              className="inline-flex items-center gap-1 whitespace-nowrap text-faint"
            >
              <Clock3 aria-hidden className="size-3 shrink-0" />
              Queued {relativeTime(review.queuedAt)}
            </span>
          </div>

          <h3 className="break-words text-sm font-medium text-foreground">
            {safeSubject}
            {subject.url && (
              <button
                type="button"
                aria-label={`Open ${safeSubject} in the browser`}
                title="Open in the browser"
                onClick={() => void openExternalWebUrl(subject.url!)}
                className="ml-1.5 inline-grid size-6 place-items-center rounded-md align-middle text-muted-foreground outline-none hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <ExternalLink aria-hidden className="size-3.5" />
              </button>
            )}
          </h3>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {!provenance.actorLabel && subject.author && (
              <span className="inline-flex min-w-0 items-center gap-1">
                <UserRound aria-hidden className="size-3 shrink-0 text-faint" />
                <span className="text-faint">Opened by:</span>
                <span className="truncate font-medium text-foreground">{subject.author}</span>
              </span>
            )}
            {provenance.actorLabel && (
              <span className="inline-flex min-w-0 items-center gap-1">
                <UserRound aria-hidden className="size-3 shrink-0 text-faint" />
                <span className="text-faint">Actor:</span>
                <span className="truncate font-medium text-foreground">{provenance.actorLabel}</span>
              </span>
            )}
            {provenance.originLabel && (
              <span className="inline-flex min-w-0 items-center gap-1">
                <Globe aria-hidden className="size-3 shrink-0 text-faint" />
                <span className="text-faint">Origin:</span>
                <span className="truncate font-mono text-2xs text-foreground">{provenance.originLabel}</span>
              </span>
            )}
          </div>

          <p className="text-xs leading-relaxed text-muted-foreground">
            {provenance.reason}
          </p>

          {keepsTools && (
            <p id={keepsToolsId} data-testid="pending-review-keeps-tools" className="flex items-start gap-1.5 text-xs leading-relaxed text-foreground">
              <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
              <span className="min-w-0 break-words">{agent.name} keeps all its tools and connections in this run.</span>
            </p>
          )}

          {provenance.tags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5" aria-label="Taint tags">
              {provenance.tags.map((tag) => (
                <span
                  key={tag.raw}
                  title={tag.raw}
                  className={cn(
                    "inline-flex items-center rounded-full px-2 py-0.5 text-2xs font-medium",
                    tag.tone === "warning"
                      ? "border border-warning/30 bg-warning/15 text-warning"
                      : "border border-hairline bg-well text-muted-foreground",
                  )}
                >
                  {tag.label}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full px-3"
            disabled={isBusy}
            aria-label={`Reject ${safeSubject}`}
            onClick={() => onReject(item)}
          >
            {isRejecting ? (
              <>
                <ProcessingMark size="icon" tone="current" decorative /> Rejecting…
              </>
            ) : (
              <>
                <X className="size-3.5" /> Reject
              </>
            )}
          </Button>
          <Button
            variant="accent"
            size="sm"
            className="rounded-full px-3.5"
            disabled={isBusy}
            aria-label={`Approve and run ${safeSubject}`}
            aria-describedby={keepsTools ? keepsToolsId : undefined}
            onClick={() => onApprove(item)}
          >
            {isApproving ? (
              <>
                <ProcessingMark size="icon" tone="current" decorative /> Approving…
              </>
            ) : (
              <>
                <Check className="size-3.5" /> Approve &amp; Run
              </>
            )}
          </Button>
        </div>
      </div>

      <div className="mt-3">
        <button
          type="button"
          aria-expanded={payloadOpen}
          data-testid="pending-review-payload-toggle"
          onClick={() => setPayloadOpen((open) => !open)}
          className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-well/80 px-2.5 py-1 text-2xs font-medium text-muted-foreground outline-none transition-colors hover:border-hairline-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {payloadOpen ? (
            <ChevronDown className="size-3 text-faint" />
          ) : (
            <ChevronRight className="size-3 text-faint" />
          )}
          <FileCode2 aria-hidden className="size-3 text-faint" />
          <span>{payloadOpen ? "Hide payload preview" : "Inspect payload preview"}</span>
          {preview.truncated && (
            <span className="rounded-full border border-hairline bg-card px-1.5 py-0.5 text-2xs text-faint">
              bounded
            </span>
          )}
        </button>

        {payloadOpen && (
          <div className="mt-2" data-testid="pending-review-payload-preview">
            <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-hairline bg-well px-3 py-2.5 font-mono text-2xs leading-relaxed text-foreground scrollbar-thin">
              {preview.text}
            </pre>
          </div>
        )}
      </div>
    </article>
  );
}
