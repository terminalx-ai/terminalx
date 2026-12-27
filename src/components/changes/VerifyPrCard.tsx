import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, CheckCircle2, Circle, CircleX, ExternalLink, MinusCircle, Pause, Play, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Notice, StateWord, type Tone } from "@/components/ui/page";
import { errorMessage } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import {
  isTerminalVerifyState,
  summarizeVerifyRun,
  supportsWalkthroughRecording,
  validateVerifyPrRequest,
  verifyPr,
  type PrCommentPublication,
  type SuggestedVerifyPlan,
  type VerifyPrRemoteOptions,
  type VerifyPrRequest,
  type VerifyPrRunRecord,
  type VerifyPrRunState,
  type VerifyStepResult,
  type VerifyStepSpec,
  type VerifyStepStatus,
  type VerifyTargetRuntime,
  type WalkthroughFrame,
} from "@/lib/verifyPr";

const DEFAULT_POLL_INTERVAL_MS = 1_500;
const FRAME_PLAYBACK_INTERVAL_MS = 1_200;

const RUNTIMES: { id: VerifyTargetRuntime; label: string; about: string }[] = [
  { id: "localHost", label: "This computer", about: "Runs in a fresh copy of the pull request on this computer. Your own checkout is not touched." },
  { id: "localVm", label: "Local VM", about: "Runs in a fresh copy inside this workspace’s own Linux machine." },
  { id: "cloudVm", label: "Cloud VM", about: "Runs in a fresh copy on this workspace’s cloud VM." },
];
const runtimeOf = (id: VerifyTargetRuntime) => RUNTIMES.find((runtime) => runtime.id === id)!;

const GITHUB_PR_URL_RE =
  /^https?:\/\/([^/]+)\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/\d+(?:[/?#].*)?$/;

/** Extracts `owner/repo` and optional GitHub Enterprise hostname from a GitHub PR URL. */
export function parseGithubPrTarget(
  prUrl: string,
): { repoSlug: string; githubHost: string | null } | null {
  const match = prUrl.trim().match(GITHUB_PR_URL_RE);
  if (!match) return null;
  const host = match[1]!;
  const repoSlug = match[2]!;
  return {
    repoSlug,
    githubHost: host.toLowerCase() === "github.com" ? null : host,
  };
}

function formatDurationMs(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1_000);
  return `${mins}m ${secs}s`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function formatRunStateLabel(state: VerifyPrRunState): string {
  switch (state) {
    case "queued":
      return "Queued";
    case "provisioningVm":
      return "Starting the VM";
    case "bootingBranch":
      return "Starting the app";
    case "runningChecklist":
      return "Running the checks";
    case "recordingWalkthrough":
      return "Recording";
    case "publishingReport":
      return "Posting the report";
    case "passed":
      return "Passed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Stopped";
  }
}

function stepKindLabel(kind: string): string {
  switch (kind) {
    case "shellCommand":
      return "Command";
    case "httpHealthCheck":
      return "Health check";
    case "browserFlow":
      return "Browser steps";
    case "visualAssert":
      return "Picture check";
    default:
      return kind;
  }
}

function describeSpecStep(step: VerifyStepSpec): string {
  switch (step.type) {
    case "shellCommand":
      return [step.command, ...(step.args ?? [])].join(" ");
    case "httpHealthCheck":
      return step.url;
    case "browserFlow":
      return `${step.url} · ${step.actions?.length ?? 0} action${(step.actions?.length ?? 0) === 1 ? "" : "s"}`;
    case "visualAssert":
      return step.snapshotLabel ? `${step.snapshotLabel} · ${step.url}` : step.url;
  }
}

function StepStatusIcon({ status }: { status: VerifyStepStatus }) {
  switch (status) {
    case "passed":
      return <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-add" aria-hidden />;
    case "failed":
      return <CircleX className="mt-0.5 size-3.5 shrink-0 text-destructive" aria-hidden />;
    case "running":
      return <ProcessingMark decorative className="mt-0.5 size-3.5 shrink-0 text-primary" />;
    case "skipped":
    case "cancelled":
      return <MinusCircle className="mt-0.5 size-3.5 shrink-0 text-faint" aria-hidden />;
    case "pending":
      return <Circle className="mt-0.5 size-3.5 shrink-0 text-faint" aria-hidden />;
  }
}

function pickInitialRuntime(
  explicit: VerifyTargetRuntime | undefined,
  localId: string | null,
  cloudId: string | null,
  isRemoteWorkspace: boolean,
): VerifyTargetRuntime {
  // Always honor an explicit runtime choice — NEVER silently fall back to localHost.
  if (explicit) return explicit;
  if (isRemoteWorkspace) return "cloudVm";
  if (localId) return "localVm";
  if (cloudId) return "cloudVm";
  return "localHost";
}

function runTone(state: VerifyPrRunState): Tone {
  return state === "passed" ? "done" : state === "failed" ? "failed" : state === "cancelled" ? "neutral" : "working";
}

export interface VerifyPrCardProps {
  repoSlug: string;
  prNumber: number;
  branch: string;
  headSha: string;
  workspaceDir: string;
  githubHost?: string | null;
  defaultRuntime?: VerifyTargetRuntime;
  isRemoteWorkspace?: boolean;
  /** Optional remote workspace routing context when the remote runtime advertises `verify-pr/1`. */
  remoteVerify?: VerifyPrRemoteOptions;
  /** True when the connected remote runtime advertises `verify-pr/1`. */
  remoteVerifyCapable?: boolean;
  cloudVmId?: string | null;
  localVmId?: string | null;
  pollIntervalMs?: number;
  onClose?: () => void;
  onPublished?: (publication: PrCommentPublication) => void;
  className?: string;
}

/**
 * Does this pull request really work? Runs its checks in a clean copy, on this computer or in a VM, shows each one as
 * it goes, and can put the result on the pull request. One button at a time is the next thing to do: run them, then
 * post what they found.
 */
export function VerifyPrCard({
  repoSlug,
  prNumber,
  branch,
  headSha,
  workspaceDir,
  githubHost = null,
  defaultRuntime,
  isRemoteWorkspace = false,
  remoteVerify,
  remoteVerifyCapable = false,
  cloudVmId = null,
  localVmId = null,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  onClose,
  onPublished,
  className,
}: VerifyPrCardProps) {
  const [plan, setPlan] = useState<SuggestedVerifyPlan | null>(null);
  // Cloud VM ID MUST come exclusively from an explicit workspace-bound `cloudVmId` prop —
  // never from global host SSH config discovery.
  const boundVmIds = useMemo(
    () => ({
      cloudVm: cloudVmId?.trim() || null,
      localVm: isRemoteWorkspace
        ? null
        : localVmId?.trim() || plan?.runtimeAvailability?.localVmId?.trim() || null,
      localHost: null,
    }),
    [cloudVmId, isRemoteWorkspace, localVmId, plan?.runtimeAvailability?.localVmId],
  );
  const useRemoteVerifyRpc = Boolean(remoteVerifyCapable && remoteVerify);
  const isRuntimeAvailable = useCallback(
    (target: VerifyTargetRuntime) => {
      if (useRemoteVerifyRpc) {
        return target === "localHost" || Boolean(boundVmIds[target]);
      }
      if (isRemoteWorkspace && target !== "cloudVm") return false;
      return target === "localHost" || Boolean(boundVmIds[target]);
    },
    [boundVmIds, isRemoteWorkspace, useRemoteVerifyRpc],
  );
  const [runtime, setRuntime] = useState<VerifyTargetRuntime>(() =>
    pickInitialRuntime(
      defaultRuntime,
      isRemoteWorkspace ? null : localVmId?.trim() || null,
      cloudVmId?.trim() || null,
      isRemoteWorkspace && !useRemoteVerifyRpc,
    ),
  );
  const userSelectedRuntimeRef = useRef(false);
  const [recordVideo, setRecordVideo] = useState(true);
  const [planLoading, setPlanLoading] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planAttempt, setPlanAttempt] = useState(0);

  const [run, setRun] = useState<VerifyPrRunRecord | null>(null);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [publishedComment, setPublishedComment] = useState<PrCommentPublication | null>(null);

  const [activeFrameIndex, setActiveFrameIndex] = useState(0);
  const [playingFrames, setPlayingFrames] = useState(false);

  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const isRunning = Boolean(run && !isTerminalVerifyState(run.state));
  const activeRunId = run && !isTerminalVerifyState(run.state) ? run.runId : null;

  // Auto-select a newly discovered Local VM ONLY when the user has not explicitly picked
  // a runtime and no defaultRuntime was supplied. NEVER silently fall back from a selected
  // Local VM or Cloud VM back to Local Detached Clone (`localHost`).
  useEffect(() => {
    if (isRunning) return;
    if (
      !userSelectedRuntimeRef.current &&
      !defaultRuntime &&
      !isRemoteWorkspace &&
      runtime === "localHost" &&
      boundVmIds.localVm
    ) {
      setRuntime("localVm");
    }
  }, [isRunning, runtime, defaultRuntime, isRemoteWorkspace, boundVmIds.localVm]);

  // Fetch suggested verification plan on mount and when runtime/workspace changes while idle.
  useEffect(() => {
    if (!workspaceDir.trim() || isRunning) return;
    let cancelled = false;
    setPlanLoading(true);
    setPlanError(null);

    const suggestPromise = useRemoteVerifyRpc
      ? verifyPr.suggestPlan(workspaceDir, runtime, remoteVerify)
      : verifyPr.suggestPlan(workspaceDir, runtime);
    suggestPromise
      .then((suggested) => {
        if (cancelled) return;
        setPlan(suggested);
      })
      .catch((error) => {
        if (cancelled) return;
        setPlanError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setPlanLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [workspaceDir, runtime, planAttempt, isRunning, useRemoteVerifyRpc, remoteVerify]);

  // Poll live status while a verification run is in-flight, retrying transient
  // errors with bounded exponential backoff instead of stopping permanently.
  useEffect(() => {
    if (!activeRunId) return;
    let cancelled = false;
    let timer: number | null = null;
    let consecutiveErrors = 0;
    const maxBackoffMs = Math.max(pollIntervalMs * 16, 15_000);

    const schedule = (delayMs: number) => {
      if (cancelled || !mountedRef.current) return;
      timer = window.setTimeout(() => {
        timer = null;
        const statusPromise = useRemoteVerifyRpc
          ? verifyPr.status(activeRunId, remoteVerify)
          : verifyPr.status(activeRunId);
        statusPromise
          .then((next) => {
            if (cancelled || !mountedRef.current) return;
            consecutiveErrors = 0;
            setActionError(null);
            setRun(next);
            if (next.prComment) {
              setPublishedComment(next.prComment);
            }
            if (!isTerminalVerifyState(next.state)) {
              schedule(pollIntervalMs);
            }
          })
          .catch((error) => {
            if (cancelled || !mountedRef.current) return;
            consecutiveErrors += 1;
            setActionError(errorMessage(error));
            const backoffMs = Math.min(
              pollIntervalMs * 2 ** Math.min(consecutiveErrors - 1, 4),
              maxBackoffMs,
            );
            schedule(backoffMs);
          });
      }, delayMs);
    };

    schedule(pollIntervalMs);

    return () => {
      cancelled = true;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    };
  }, [activeRunId, pollIntervalMs, useRemoteVerifyRpc, remoteVerify]);

  const frames: WalkthroughFrame[] = useMemo(
    () => run?.walkthrough?.frames ?? [],
    [run?.walkthrough?.frames],
  );

  // Keep selected frame index within bounds when frames update.
  useEffect(() => {
    if (frames.length === 0) {
      setActiveFrameIndex(0);
      setPlayingFrames(false);
    } else if (activeFrameIndex >= frames.length) {
      setActiveFrameIndex(frames.length - 1);
    }
  }, [frames.length, activeFrameIndex]);

  // Auto-advance storyboard frames when playing.
  useEffect(() => {
    if (!playingFrames || frames.length <= 1) return;
    const id = window.setInterval(() => {
      setActiveFrameIndex((current) => (current + 1) % frames.length);
    }, FRAME_PLAYBACK_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [playingFrames, frames.length]);

  const summary = useMemo(() => (run ? summarizeVerifyRun(run) : null), [run]);
  const activeFrame = frames[activeFrameIndex] ?? null;
  const effectiveComment = publishedComment ?? run?.prComment ?? null;

  const recordingSupported = supportsWalkthroughRecording(runtime);
  const effectiveRecordVideo = recordingSupported && recordVideo;
  const selectedRuntimeAvailable = isRuntimeAvailable(runtime);
  const selectedRuntimeChecking =
    !selectedRuntimeAvailable && runtime === "localVm" && planLoading;
  const selectedRuntimeUnavailableMessage = useMemo(() => {
    if (selectedRuntimeAvailable) return null;
    if (selectedRuntimeChecking) {
      return `Looking for the ${runtimeOf(runtime).label}…`;
    }
    const probedReason =
      runtime === "localVm"
        ? plan?.runtimeAvailability?.localVmReason?.trim()
        : runtime === "cloudVm"
          ? plan?.runtimeAvailability?.cloudVmReason?.trim()
          : null;
    const base =
      probedReason ||
      `${runtimeOf(runtime).label} can’t be used: this workspace has none running.`;
    if (isRemoteWorkspace) {
      return `${base} Reconnect the cloud VM to run the checks.`;
    }
    return `${base} Choose “This computer” to run them here instead.`;
  }, [
    selectedRuntimeAvailable,
    selectedRuntimeChecking,
    runtime,
    plan?.runtimeAvailability?.localVmReason,
    plan?.runtimeAvailability?.cloudVmReason,
    isRemoteWorkspace,
  ]);

  const handleStart = useCallback(async () => {
    setActionError(null);
    setPlayingFrames(false);

    if (!isRuntimeAvailable(runtime)) {
      setActionError(
        selectedRuntimeUnavailableMessage ??
          `${runtimeOf(runtime).label} can’t be used right now.`,
      );
      return;
    }

    const selectedVmId = boundVmIds[runtime];
    const request: VerifyPrRequest = {
      repoSlug,
      prNumber,
      branch,
      headSha,
      workspaceDir,
      targetRuntime: runtime,
      ...(plan?.checklist?.length ? { checklist: plan.checklist } : {}),
      recordVideo: effectiveRecordVideo,
      attachToPr: false,
      ...(selectedVmId ? { vmId: selectedVmId } : { vmId: null }),
      githubHost: githubHost ?? null,
    };

    const validationError = validateVerifyPrRequest(request);
    if (validationError) {
      setActionError(validationError);
      return;
    }

    setStarting(true);
    try {
      const started = useRemoteVerifyRpc
        ? await verifyPr.start(request, remoteVerify)
        : await verifyPr.start(request);
      if (!mountedRef.current) return;
      setRun(started);
      setActiveFrameIndex(0);
      setPublishedComment(started.prComment ?? null);
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(errorMessage(error));
    } finally {
      if (mountedRef.current) setStarting(false);
    }
  }, [
    repoSlug,
    prNumber,
    branch,
    headSha,
    workspaceDir,
    runtime,
    isRuntimeAvailable,
    selectedRuntimeUnavailableMessage,
    effectiveRecordVideo,
    boundVmIds,
    plan,
    githubHost,
    useRemoteVerifyRpc,
    remoteVerify,
  ]);

  const handleCancel = useCallback(async () => {
    if (!run || isTerminalVerifyState(run.state)) return;
    setCancelling(true);
    setActionError(null);
    try {
      const cancelledRun = useRemoteVerifyRpc
        ? await verifyPr.cancel(run.runId, remoteVerify)
        : await verifyPr.cancel(run.runId);
      if (!mountedRef.current) return;
      setRun(cancelledRun);
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(errorMessage(error));
    } finally {
      if (mountedRef.current) setCancelling(false);
    }
  }, [run, useRemoteVerifyRpc, remoteVerify]);

  const handleCopyMarkdown = useCallback(async () => {
    if (!run) return;
    setCopying(true);
    setActionError(null);
    try {
      const markdown = run.markdownReport?.trim()
        ? run.markdownReport
        : useRemoteVerifyRpc
          ? ""
          : await verifyPr.renderReport(run.runId);
      if (!markdown) {
        setActionError("The report is not ready yet. Try again when the checks are done.");
        return;
      }
      if (!mountedRef.current) return;
      await copyText(markdown);
      if (!mountedRef.current) return;
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopied(false);
      }, 1_500);
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(errorMessage(error));
    } finally {
      if (mountedRef.current) setCopying(false);
    }
  }, [run]);

  const handlePublish = useCallback(async () => {
    if (!run || !isTerminalVerifyState(run.state) || useRemoteVerifyRpc) return;
    setPublishing(true);
    setActionError(null);
    try {
      const publication = await verifyPr.publishComment(run.runId);
      if (!mountedRef.current) return;
      setPublishedComment(publication);
      setRun((current) => (current ? { ...current, prComment: publication } : current));
      onPublished?.(publication);
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(errorMessage(error));
    } finally {
      if (mountedRef.current) setPublishing(false);
    }
  }, [run, onPublished]);

  const displayedRunSteps: VerifyStepResult[] = run?.steps ?? [];
  const displayedSpecSteps: VerifyStepSpec[] =
    displayedRunSteps.length === 0 ? (plan?.checklist ?? []) : [];

  const totalDurationLabel = formatDurationMs(run?.durationMs);
  const finished = Boolean(run && isTerminalVerifyState(run.state));
  const canPublish = finished && !useRemoteVerifyRpc && !effectiveComment;
  const canCopy = Boolean(run && !copying && (!useRemoteVerifyRpc || run.markdownReport?.trim()));
  const showWalkthrough = Boolean(run?.walkthrough && (run.walkthrough.mode !== "disabled" || run.walkthrough.frames.length > 0));
  const start = (
    <Button size="sm" variant={canPublish ? "secondary" : "default"} busy={starting} disabled={!selectedRuntimeAvailable} onClick={() => void handleStart()} data-testid="verify-start-button">
      {run ? "Run again" : effectiveRecordVideo ? "Run and record" : "Run the checks"}
    </Button>
  );

  return (
    <section data-testid="verify-pr-card" aria-label="Verify and record pull request" className={cn("@container/verify min-w-0", className)}>
      <header className="flex min-h-7 items-center gap-2">
        <h3 className="text-sm font-medium text-foreground">Check that it works</h3>
        {run && <span data-testid="verify-run-state"><StateWord tone={runTone(run.state)} live={isRunning}>{formatRunStateLabel(run.state)}</StateWord></span>}
        {run?.runtimeHandle && <span data-testid="verify-isolation-badge" title={runtimeOf(run.runtimeHandle.runtime).about} className="truncate text-xs text-faint">{runtimeOf(run.runtimeHandle.runtime).label}</span>}
        {onClose && <Button size="icon-xs" variant="ghost" className="ms-auto" aria-label="Collapse verification panel" onClick={onClose}><X /></Button>}
      </header>

      {!isRunning && (
        <div className="mt-1.5">
          <div role="radiogroup" aria-label="Verification runtime" data-testid="verify-runtime-picker" className="inline-flex max-w-full flex-wrap gap-0.5 rounded-[10px] bg-(--control) p-0.5">
            {RUNTIMES.map(({ id, label, about }) => {
              const selected = runtime === id;
              const available = isRuntimeAvailable(id);
              const probed = id === "localVm" ? plan?.runtimeAvailability?.localVmReason : id === "cloudVm" ? plan?.runtimeAvailability?.cloudVmReason : null;
              const why = available ? about
                : isRemoteWorkspace && id !== "cloudVm" ? `${label} can’t be used: the code of this workspace is not on this computer.`
                  : probed?.trim() || `${label} can’t be used: this workspace has none running.`;
              return (
                <button key={id} type="button" role="radio" aria-checked={selected} disabled={starting || !available} title={why} data-testid={`verify-runtime-${id}`}
                  onClick={() => { userSelectedRuntimeRef.current = true; setRuntime(id); }}
                  className={cn("h-6.5 rounded-[8px] px-3 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/45 disabled:cursor-not-allowed disabled:opacity-40",
                    selected ? "bg-(--surface-thumb) text-foreground shadow-button" : "text-muted-foreground enabled:hover:text-foreground")}>
                  {label}
                </button>
              );
            })}
          </div>
          <p hidden={finished} className="mt-1.5 text-xs text-muted-foreground" data-testid="verify-runtime-subtitle">{runtimeOf(runtime).about}</p>
          {recordingSupported && (
            <label className="mt-2 flex w-fit cursor-pointer items-center gap-2 text-xs text-foreground">
              <input type="checkbox" data-testid="verify-record-video-toggle" checked={effectiveRecordVideo} disabled={starting} onChange={(event) => setRecordVideo(event.target.checked)} className="size-3.5 accent-accent" />
              Record what the browser shows
            </label>
          )}
        </div>
      )}

      {isRunning && summary && (
        <div className="mt-2" data-testid="verify-progress-bar" role="status" aria-live="polite">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="min-w-0 truncate text-foreground">{summary.activeStepLabel || `${formatRunStateLabel(run!.state)}…`}</span>
            <span className="shrink-0 tabular-nums">{summary.completedSteps} of {summary.totalSteps}</span>
          </div>
          <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-(--control)" role="progressbar" aria-label="Verification progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={summary.progressPercent}>
            <div className="h-full rounded-full bg-info transition-[width] duration-200 ease-out" style={{ width: `${Math.max(4, summary.progressPercent)}%` }} />
          </div>
        </div>
      )}

      {!isRunning && selectedRuntimeUnavailableMessage && <div data-testid="verify-runtime-unavailable-notice" className="mt-3"><Notice tone={selectedRuntimeChecking ? "neutral" : "attention"}>{selectedRuntimeUnavailableMessage}</Notice></div>}
      {(actionError || run?.error) && <div data-testid="verify-error-banner" className="mt-3"><Notice tone="failed"><span className="break-words">{actionError ?? run?.error}</span></Notice></div>}
      {planError && !run && <div data-testid="verify-plan-error" className="mt-3"><Notice tone="attention" title="Couldn’t work out what to check" action={<Button size="xs" variant="secondary" onClick={() => setPlanAttempt((attempt) => attempt + 1)}>Try again</Button>}>{planError}</Notice></div>}
      {plan && plan.warnings.length > 0 && !run && <Notice tone="attention" className="mt-3">{plan.warnings.map((warning, index) => <p key={index}>{warning}</p>)}</Notice>}

      <div className={cn("mt-3 grid gap-x-8 gap-y-5", showWalkthrough && "@min-[720px]/verify:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]")}>
        <div data-testid="verify-checklist" className="min-w-0">
          <h4 className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
            <span>{run ? "Checks" : "What will run"}</span>
            {totalDurationLabel && <span className="text-faint tabular-nums" data-testid="verify-total-duration">{totalDurationLabel} total</span>}
          </h4>
          {planLoading && !run && displayedSpecSteps.length === 0 && <p role="status" className="flex items-center gap-2 py-2 text-xs text-muted-foreground"><ProcessingMark decorative className="size-3.5 shrink-0" />Looking at the project…</p>}
          {displayedRunSteps.length > 0 && (
            <ol className="mt-1 flex flex-col" aria-label="Verification steps">
              {displayedRunSteps.map((step) => {
                const duration = formatDurationMs(step.durationMs);
                const log = step.stderrTail.trim() || (step.status === "failed" ? step.stdoutTail.trim() : "");
                const facts = [stepKindLabel(step.kind), step.status === "failed" && typeof step.exitCode === "number" && `ended with ${step.exitCode}`, typeof step.httpStatus === "number" && `answered ${step.httpStatus}`,
                  step.framePaths.length > 0 && `${step.framePaths.length} ${step.framePaths.length === 1 ? "picture" : "pictures"}`].filter(Boolean).join(" · ");
                return (
                  <li key={step.stepId} data-testid={`verify-step-${step.stepId}`} data-step-status={step.status} className="flex items-start gap-2 py-1.5">
                    <StepStatusIcon status={step.status} />
                    <div className="min-w-0 flex-1 text-xs">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="min-w-0 truncate text-foreground" title={step.label}>{step.label}</span>
                        {duration && <span className="shrink-0 text-faint tabular-nums">{duration}</span>}
                      </div>
                      <p className="truncate text-muted-foreground">{facts}</p>
                      {step.error && <p className="mt-1 break-words text-destructive">{step.error}</p>}
                      {log && <pre className="mt-1.5 max-h-28 overflow-auto rounded-md bg-(--control) px-2.5 py-1.5 font-mono text-xs text-muted-foreground scrollbar-thin">{log}</pre>}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
          {displayedSpecSteps.length > 0 && (
            <ol className="mt-1 flex flex-col" aria-label="Suggested verification steps">
              {displayedSpecSteps.map((step) => (
                <li key={step.id} data-testid={`verify-suggested-step-${step.id}`} className="flex items-start gap-2 py-1.5">
                  <StepStatusIcon status="pending" />
                  <div className="min-w-0 flex-1 text-xs">
                    <p className="truncate text-foreground">{step.label}</p>
                    <p className="truncate font-mono text-faint" title={describeSpecStep(step)}>{describeSpecStep(step)}</p>
                  </div>
                </li>
              ))}
            </ol>
          )}
          {!planLoading && !planError && displayedRunSteps.length === 0 && displayedSpecSteps.length === 0 && <p className="py-2 text-xs text-muted-foreground">Nothing to run was found in this project. Running it starts the app and looks whether it answers.</p>}
        </div>

        {showWalkthrough && run?.walkthrough && (
          <div className="min-w-0" data-testid="verify-walkthrough-panel">
            <h4 className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
              <span>{run.walkthrough.mode === "video" ? "Recording" : "Pictures"}</span>
              {frames.length > 0 && <span data-testid="verify-frame-counter" className="text-faint tabular-nums">Frame {activeFrameIndex + 1} of {frames.length}</span>}
            </h4>
            {activeFrame ? (
              <div data-testid="verify-frame-viewport" className="mt-2 text-xs">
                <p className="text-sm font-medium text-foreground" data-testid="verify-active-frame-label">{activeFrame.label}</p>
                <p className="text-muted-foreground" title={`sha256 ${activeFrame.sha256}`}>{activeFrame.milestone} · {activeFrame.format.toUpperCase()}, {formatBytes(activeFrame.byteSize)}</p>
                <p className="truncate font-mono text-faint" title={activeFrame.absolutePath}>{activeFrame.absolutePath}</p>
              </div>
            ) : <p className="py-2 text-xs text-muted-foreground">No pictures were taken in this run.</p>}
            {frames.length > 1 && (
              <div className="mt-2 flex items-center gap-2.5">
                <Button size="icon-xs" variant="ghost" aria-label={playingFrames ? "Pause walkthrough preview" : "Play walkthrough preview"} onClick={() => setPlayingFrames((prev) => !prev)}>{playingFrames ? <Pause /> : <Play />}</Button>
                <input type="range" min={0} max={frames.length - 1} value={activeFrameIndex} aria-label="Walkthrough timeline scrubber"
                  onChange={(event) => { setPlayingFrames(false); setActiveFrameIndex(Number(event.target.value)); }} className="h-1.5 min-w-0 flex-1 cursor-pointer accent-accent" />
              </div>
            )}
            {frames.length > 0 && (
              <ul className="-mx-2 mt-1 flex flex-col">
                {frames.map((frame, index) => (
                  <li key={`${frame.index}-${frame.fileName}`}>
                    <button type="button" data-testid={`verify-frame-thumb-${index}`} aria-pressed={index === activeFrameIndex} onClick={() => { setPlayingFrames(false); setActiveFrameIndex(index); }}
                      className={cn("flex w-full min-w-0 items-baseline gap-2 rounded-md px-2 py-1 text-start text-xs outline-none hover:bg-(--control) focus-visible:ring-2 focus-visible:ring-ring/45", index === activeFrameIndex ? "bg-(--control) text-foreground" : "text-muted-foreground")}>
                      <span className="text-faint tabular-nums">{index + 1}</span><span className="min-w-0 truncate">{frame.label}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {run.walkthrough.videoPath && <p data-testid="verify-video-path" className="mt-2 truncate text-xs text-muted-foreground" title={run.walkthrough.videoPath}>Video: <span className="font-mono">{run.walkthrough.videoPath}</span></p>}
            {run.walkthrough.fallbackReason && <p data-testid="verify-walkthrough-fallback" className="mt-2 text-xs text-warning">Pictures instead of a video: {run.walkthrough.fallbackReason}</p>}
          </div>
        )}
      </div>

      <footer className="mt-3 flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground" data-testid="verify-footer-status">
          {effectiveComment ? <>
            <StateWord tone="done">{effectiveComment.updatedExisting ? `Report on #${prNumber} updated` : `Report posted on #${prNumber}`}</StateWord>
            <button type="button" onClick={() => void openExternalWebUrl(effectiveComment.url)} className="inline-flex shrink-0 items-center gap-1 rounded text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/45">View<ExternalLink className="size-3" aria-hidden /></button>
          </> : run && summary ? <span className="truncate tabular-nums">{summary.passedSteps} of {summary.totalSteps} passed</span>
            : <span className="truncate"><span className="font-mono">{branch}</span> at <span className="font-mono">{headSha ? headSha.slice(0, 7) : "HEAD"}</span></span>}
        </div>
        <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
          {finished && canCopy && (
            <Button size="sm" variant="ghost" onClick={() => void handleCopyMarkdown()} data-testid="verify-copy-markdown-button">
              {copied ? <><Check aria-hidden className="tx-tick" />Copied</> : "Copy the report"}
            </Button>
          )}
          {isRunning
            ? <Button size="sm" variant="secondary" busy={cancelling} onClick={() => void handleCancel()} data-testid="verify-cancel-button">Stop</Button>
            : start}
          {canPublish && <Button size="sm" busy={publishing} onClick={() => void handlePublish()} data-testid="verify-publish-button">Post on #{prNumber}</Button>}
        </div>
      </footer>
    </section>
  );
}
