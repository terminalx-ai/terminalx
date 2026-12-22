import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Circle,
  CircleX,
  Cloud,
  Copy,
  ExternalLink,
  FilmStrip,
  Laptop,
  MinusCircle,
  Monitor,
  Paperclip,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  Send,
  ShieldCheck,
  Square,
  VideoCamera,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import {
  formatVerifyIsolationBadge,
  formatVerifyRuntimeLabel,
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

const RUNTIMES: { id: VerifyTargetRuntime; label: string; Icon: typeof Cloud }[] = [
  { id: "localHost", label: "Local Detached Clone", Icon: Monitor },
  { id: "localVm", label: "Local VM", Icon: Laptop },
  { id: "cloudVm", label: "Cloud VM", Icon: Cloud },
];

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

function runtimeDescription(runtime: VerifyTargetRuntime): string {
  switch (runtime) {
    case "cloudVm":
      return "Cloud Workspace Guest · Attached cloud workspace · Isolated per-run checkout";
    case "localVm":
      return "Local VM Guest · Attached Linux container · Isolated per-run checkout";
    case "localHost":
      return "Local Host · Local Detached Clone pinned to PR head SHA";
  }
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
      return "Provisioning VM";
    case "bootingBranch":
      return "Booting branch";
    case "runningChecklist":
      return "Running checklist";
    case "recordingWalkthrough":
      return "Recording walkthrough";
    case "publishingReport":
      return "Publishing report";
    case "passed":
      return "Passed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

function stepKindLabel(kind: string): string {
  switch (kind) {
    case "shellCommand":
      return "Command";
    case "httpHealthCheck":
      return "Health check";
    case "browserFlow":
      return "Browser flow";
    case "visualAssert":
      return "Visual assert";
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

function isolationBadgeTone(runtime: VerifyTargetRuntime): string {
  switch (runtime) {
    case "localVm":
    case "cloudVm":
      return "border-info/30 bg-info/15 text-info";
    case "localHost":
      return "border-hairline bg-veil-raised text-muted-foreground";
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

function statusPillTone(state: VerifyPrRunState): string {
  switch (state) {
    case "passed":
      return "border-add/30 bg-add/15 text-add";
    case "failed":
      return "border-destructive/35 bg-destructive/15 text-destructive";
    case "cancelled":
      return "border-hairline bg-veil-raised text-muted-foreground";
    default:
      return "border-info/30 bg-info/15 text-info";
  }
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
 * 1-Click "Verify & Record PR" workflow card for `PrPanel`:
 * suggests a verification plan, runs it inside an isolated local detached clone
 * (or a workspace-bound Cloud VM / Local VM guest), streams checklist step statuses & durations,
 * previews walkthrough frames where supported, and publishes a structured Markdown report to the GitHub PR.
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
      return `Checking ${formatVerifyRuntimeLabel(runtime)} availability…`;
    }
    const probedReason =
      runtime === "localVm"
        ? plan?.runtimeAvailability?.localVmReason?.trim()
        : runtime === "cloudVm"
          ? plan?.runtimeAvailability?.cloudVmReason?.trim()
          : null;
    const base =
      probedReason ||
      `${formatVerifyRuntimeLabel(runtime)} is unavailable because no bound guest VM runtime ID is active for this workspace.`;
    if (isRemoteWorkspace) {
      return `${base} Reconnect the bound Cloud VM to run verification.`;
    }
    return `${base} Click "Local Detached Clone" to explicitly opt into running on this host instead.`;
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
          `${formatVerifyRuntimeLabel(runtime)} is unavailable; refusing to fall back to local host execution.`,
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
        setActionError("Markdown report is not available yet for this remote verification run.");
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
  const canPublish = Boolean(!useRemoteVerifyRpc && run && isTerminalVerifyState(run.state) && !publishing);
  const canCopy = Boolean(run && !copying && (!useRemoteVerifyRpc || run.markdownReport?.trim()));

  return (
    <section
      data-testid="verify-pr-card"
      aria-label="Verify and record pull request"
      className={cn(
        "overflow-hidden rounded-xl border border-card-edge bg-card text-xs",
        className,
      )}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-hairline bg-raised px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-info/15 text-info">
            <VideoCamera className="size-4" aria-hidden />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-xs font-semibold text-foreground">Verify &amp; Record PR</h3>
              {run && (
                <span
                  data-testid="verify-run-state"
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-3xs font-medium",
                    statusPillTone(run.state),
                  )}
                >
                  {formatRunStateLabel(run.state)}
                </span>
              )}
              {run?.runtimeHandle && (() => {
                const runRuntime = run.runtimeHandle.runtime;
                const BadgeIcon = runRuntime === "localHost" ? Monitor : ShieldCheck;
                return (
                  <span
                    data-testid="verify-isolation-badge"
                    title={runtimeDescription(runRuntime)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-3xs font-medium",
                      isolationBadgeTone(runRuntime),
                    )}
                  >
                    <BadgeIcon className="size-3 shrink-0" aria-hidden />
                    {formatVerifyIsolationBadge(runRuntime)}
                  </span>
                );
              })()}
            </div>
            <p className="mt-0.5 truncate text-2xs text-muted-foreground" data-testid="verify-runtime-subtitle">
              {runtimeDescription(runtime)}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Runtime segmented picker */}
          <div
            role="radiogroup"
            aria-label="Verification runtime"
            data-testid="verify-runtime-picker"
            className="inline-flex items-center gap-0.5 rounded-lg border border-hairline bg-well p-0.5"
          >
            {RUNTIMES.map(({ id, label, Icon }) => {
              const selected = runtime === id;
              const available = isRuntimeAvailable(id);
              const probedReason =
                id === "localVm"
                  ? plan?.runtimeAvailability?.localVmReason
                  : id === "cloudVm"
                    ? plan?.runtimeAvailability?.cloudVmReason
                    : null;
              const disabledReason = !available
                ? isRemoteWorkspace && id !== "cloudVm"
                  ? `${label} unavailable: no local repository checkout exists for this remote cloud workspace`
                  : probedReason?.trim() ||
                    `${label} unavailable: no guest VM runtime ID is bound for this workspace`
                : runtimeDescription(id);
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={isRunning || starting || !available}
                  title={disabledReason}
                  data-testid={`verify-runtime-${id}`}
                  onClick={() => {
                    userSelectedRuntimeRef.current = true;
                    setRuntime(id);
                  }}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2 py-1 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                    selected
                      ? "bg-card text-foreground shadow-hairline"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3 shrink-0" aria-hidden />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>

          <label
            title={
              recordingSupported
                ? "Capture walkthrough frames and video during verification"
                : `Walkthrough video recording is unavailable on ${formatVerifyRuntimeLabel(runtime)} (frame capture is only supported on Local Detached Clone)`
            }
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md border border-hairline bg-well px-2 py-1 text-2xs",
              recordingSupported
                ? "cursor-pointer text-foreground"
                : "cursor-not-allowed text-faint opacity-60",
            )}
          >
            <input
              type="checkbox"
              data-testid="verify-record-video-toggle"
              checked={effectiveRecordVideo}
              disabled={isRunning || starting || !recordingSupported}
              onChange={(event) => setRecordVideo(event.target.checked)}
              className="size-3 accent-primary"
            />
            <span>Record video</span>
          </label>

          {isRunning ? (
            <Button
              size="xs"
              variant="destructive"
              disabled={cancelling}
              onClick={() => void handleCancel()}
              data-testid="verify-cancel-button"
            >
              {cancelling ? (
                <ProcessingMark size="icon" tone="current" decorative />
              ) : (
                <Square className="size-3" />
              )}
              Cancel
            </Button>
          ) : (
            <Button
              size="xs"
              variant="default"
              disabled={starting || !selectedRuntimeAvailable}
              title={selectedRuntimeUnavailableMessage ?? undefined}
              onClick={() => void handleStart()}
              data-testid="verify-start-button"
            >
              {starting ? (
                <ProcessingMark size="icon" tone="current" decorative />
              ) : run ? (
                <RotateCw className="size-3" />
              ) : (
                <Play className="size-3" />
              )}
              {starting
                ? "Starting…"
                : run
                  ? "Re-verify PR"
                  : effectiveRecordVideo
                    ? "Verify & Record PR"
                    : "Verify PR"}
            </Button>
          )}

          {onClose && (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Collapse verification panel"
              onClick={onClose}
              className="text-faint hover:text-foreground"
            >
              <X />
            </Button>
          )}
        </div>
      </div>

      {/* Live progress bar while running */}
      {isRunning && summary && (
        <div
          className="border-b border-hairline bg-shell px-3.5 py-2"
          data-testid="verify-progress-bar"
          role="status"
          aria-live="polite"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2 text-2xs">
            <span className="flex min-w-0 items-center gap-1.5 text-foreground">
              <ProcessingMark decorative className="size-3 shrink-0 text-info" />
              <span className="truncate">
                {summary.activeStepLabel
                  ? `Running: ${summary.activeStepLabel}`
                  : `${formatRunStateLabel(run!.state)} on ${formatVerifyRuntimeLabel(run!.request.targetRuntime)}…`}
              </span>
            </span>
            <span className="shrink-0 font-mono text-3xs tabular-nums text-muted-foreground">
              {summary.completedSteps}/{summary.totalSteps} · {summary.progressPercent}%
            </span>
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-well"
            role="progressbar"
            aria-label="Verification progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={summary.progressPercent}
          >
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-200 ease-out"
              style={{ width: `${Math.max(4, summary.progressPercent)}%` }}
            />
          </div>
        </div>
      )}

      {/* Selected runtime unavailable / pending notice (never silently falls back to host) */}
      {!isRunning && selectedRuntimeUnavailableMessage && (
        <div
          role="status"
          data-testid="verify-runtime-unavailable-notice"
          className="flex items-start gap-2 border-b border-warning/30 bg-warning/10 px-3.5 py-2 text-xs text-warning"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 break-words">{selectedRuntimeUnavailableMessage}</span>
        </div>
      )}

      {/* Action / run error banner */}
      {(actionError || run?.error) && (
        <div
          role="alert"
          data-testid="verify-error-banner"
          className="flex items-start gap-2 border-b border-destructive/30 bg-destructive/10 px-3.5 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 break-words">{actionError ?? run?.error}</span>
        </div>
      )}

      {/* Body: Checklist + Walkthrough Storyboard */}
      {(() => {
        const showWalkthrough = Boolean(
          run?.walkthrough &&
            (run.walkthrough.mode !== "disabled" || run.walkthrough.frames.length > 0),
        );
        return (
      <div
        className={cn(
          "grid grid-cols-1 divide-y divide-hairline",
          showWalkthrough && "lg:grid-cols-12 lg:divide-x lg:divide-y-0",
        )}
      >
        {/* Left: Step-by-step verification checklist */}
        <div
          className={cn(
            "space-y-2 bg-shell p-3.5",
            showWalkthrough ? "lg:col-span-5" : "col-span-1",
          )}
          data-testid="verify-checklist"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-3xs font-medium uppercase tracking-wider text-muted-foreground">
              Verification pipeline
            </span>
            <div className="flex items-center gap-1.5">
              {plan && plan.detectedEcosystems.length > 0 && (
                <span className="inline-flex items-center gap-1">
                  {plan.detectedEcosystems.map((eco) => (
                    <span
                      key={eco}
                      className="rounded border border-hairline bg-card px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
                    >
                      {eco}
                    </span>
                  ))}
                </span>
              )}
              {totalDurationLabel && (
                <span className="font-mono text-3xs tabular-nums text-faint" data-testid="verify-total-duration">
                  {totalDurationLabel} total
                </span>
              )}
            </div>
          </div>

          {planLoading && !run && displayedSpecSteps.length === 0 && (
            <div className="flex items-center gap-2 rounded-lg border border-hairline bg-card px-3 py-2.5 text-xs text-muted-foreground">
              <ProcessingMark decorative className="size-3.5 shrink-0" />
              <span>Analyzing workspace for verification steps…</span>
            </div>
          )}

          {planError && !run && (
            <div
              role="alert"
              data-testid="verify-plan-error"
              className="flex items-center justify-between gap-2 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning"
            >
              <span className="min-w-0 flex-1 truncate">{planError}</span>
              <Button
                size="xs"
                variant="outline"
                onClick={() => setPlanAttempt((attempt) => attempt + 1)}
              >
                <RefreshCw className="size-3" />
                Retry
              </Button>
            </div>
          )}

          {plan && plan.warnings.length > 0 && !run && (
            <div className="space-y-1 rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-2 text-2xs text-warning">
              {plan.warnings.map((warning, index) => (
                <div key={index}>{warning}</div>
              ))}
            </div>
          )}

          {/* Active/finished run steps */}
          {displayedRunSteps.length > 0 && (
            <ol className="space-y-2" aria-label="Verification steps">
              {displayedRunSteps.map((step, index) => {
                const dur = formatDurationMs(step.durationMs);
                return (
                  <li
                    key={step.stepId}
                    data-testid={`verify-step-${step.stepId}`}
                    data-step-status={step.status}
                    className={cn(
                      "rounded-lg border bg-card p-2.5",
                      step.status === "failed"
                        ? "border-destructive/35"
                        : step.status === "running"
                          ? "border-info/40"
                          : "border-hairline",
                    )}
                  >
                    <div className="flex items-start gap-2">
                      <StepStatusIcon status={step.status} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-xs font-medium text-foreground">
                            {index + 1}. {step.label}
                          </span>
                          {dur && (
                            <span className="shrink-0 font-mono text-3xs tabular-nums text-faint">
                              {dur}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                          <span>{stepKindLabel(step.kind)}</span>
                          {typeof step.exitCode === "number" && (
                            <span className="font-mono text-3xs">exit {step.exitCode}</span>
                          )}
                          {typeof step.httpStatus === "number" && (
                            <span className="font-mono text-3xs">HTTP {step.httpStatus}</span>
                          )}
                          {step.framePaths.length > 0 && (
                            <span className="font-mono text-3xs text-info">
                              {step.framePaths.length} frame{step.framePaths.length === 1 ? "" : "s"}
                            </span>
                          )}
                        </div>
                        {step.error && (
                          <p className="mt-1 break-words font-mono text-3xs text-destructive">
                            {step.error}
                          </p>
                        )}
                        {(step.stderrTail.trim() || (step.status === "failed" && step.stdoutTail.trim())) && (
                          <pre className="mt-1.5 max-h-24 overflow-auto rounded-md border border-hairline bg-well px-2 py-1.5 font-mono text-3xs text-muted-foreground scrollbar-thin">
                            {step.stderrTail.trim() || step.stdoutTail.trim()}
                          </pre>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}

          {/* Suggested pre-run checklist */}
          {displayedSpecSteps.length > 0 && (
            <ol className="space-y-1.5" aria-label="Suggested verification steps">
              {displayedSpecSteps.map((step, index) => (
                <li
                  key={step.id}
                  data-testid={`verify-suggested-step-${step.id}`}
                  className="flex items-start gap-2 rounded-lg border border-hairline bg-card p-2.5"
                >
                  <StepStatusIcon status="pending" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-medium text-foreground">
                        {index + 1}. {step.label}
                      </span>
                      <span className="shrink-0 rounded bg-veil-raised px-1.5 py-0.5 text-3xs text-muted-foreground">
                        {stepKindLabel(step.type)}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-3xs text-faint" title={describeSpecStep(step)}>
                      {describeSpecStep(step)}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          )}

          {!planLoading && !planError && displayedRunSteps.length === 0 && displayedSpecSteps.length === 0 && (
            <div className="rounded-lg border border-hairline bg-card px-3 py-2.5 text-xs text-muted-foreground">
              Click <span className="font-medium text-foreground">Verify &amp; Record PR</span> to run automated verification checks and capture a walkthrough for PR #{prNumber}.
            </div>
          )}
        </div>

        {/* Right: Walkthrough Storyboard Preview & Timeline */}
        {showWalkthrough && run?.walkthrough && (
          <div
            className="flex flex-col justify-between space-y-3 p-3.5 lg:col-span-7"
            data-testid="verify-walkthrough-panel"
          >
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <FilmStrip className="size-3.5 text-info" aria-hidden />
                  Walkthrough Recording Preview
                </span>
                <div className="flex items-center gap-2 font-mono text-3xs text-muted-foreground">
                  <span className="rounded bg-veil-raised px-1.5 py-0.5 text-3xs">
                    {run.walkthrough.mode === "video"
                      ? "Video"
                      : run.walkthrough.mode === "storyboardFallback"
                        ? "Storyboard"
                        : "Disabled"}
                  </span>
                  {frames.length > 0 && (
                    <span data-testid="verify-frame-counter">
                      Frame {activeFrameIndex + 1} of {frames.length}
                    </span>
                  )}
                </div>
              </div>

              {activeFrame ? (
                <div
                  className="overflow-hidden rounded-xl border border-card-edge bg-frame"
                  data-testid="verify-frame-viewport"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-hairline px-3 py-1.5 font-mono text-3xs text-faint">
                    <span className="truncate" title={activeFrame.relativePath}>
                      {activeFrame.relativePath}
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1 text-add">
                      <span className="size-1.5 rounded-full bg-add" aria-hidden />
                      {activeFrame.milestone}
                    </span>
                  </div>

                  <div className="space-y-2.5 p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-0.5">
                        <div className="text-xs font-semibold text-foreground" data-testid="verify-active-frame-label">
                          {activeFrame.label}
                        </div>
                        <div className="font-mono text-3xs text-muted-foreground">
                          {activeFrame.fileName} · {activeFrame.format.toUpperCase()} · {formatBytes(activeFrame.byteSize)}
                        </div>
                      </div>
                      <span
                        className="shrink-0 rounded-md border border-hairline bg-card px-2 py-0.5 font-mono text-3xs text-muted-foreground"
                        title={activeFrame.sha256}
                      >
                        sha256 {activeFrame.sha256.slice(0, 8)}
                      </span>
                    </div>

                    <div className="space-y-1 rounded-lg border border-hairline bg-well px-2.5 py-2 font-mono text-3xs">
                      <div className="truncate text-info" title={activeFrame.absolutePath}>
                        artifact: {activeFrame.absolutePath}
                      </div>
                      <div className="text-muted-foreground">
                        captured {activeFrame.capturedAt}
                        {activeFrame.stepId ? ` · step ${activeFrame.stepId}` : ""}
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-hairline bg-frame px-3.5 py-4 text-xs text-muted-foreground">
                  No keyframe snapshots captured for this run.
                </div>
              )}

              {run.walkthrough.videoPath && (
                <div
                  className="flex items-center gap-2 rounded-lg border border-hairline bg-raised px-2.5 py-1.5 font-mono text-3xs text-muted-foreground"
                  data-testid="verify-video-path"
                >
                  <VideoCamera className="size-3.5 shrink-0 text-info" aria-hidden />
                  <span className="min-w-0 flex-1 truncate" title={run.walkthrough.videoPath}>
                    {run.walkthrough.videoPath}
                  </span>
                </div>
              )}

              {run.walkthrough.fallbackReason && (
                <div
                  className="rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-2xs text-warning"
                  data-testid="verify-walkthrough-fallback"
                >
                  Storyboard fallback: {run.walkthrough.fallbackReason}
                </div>
              )}

              {/* Timeline scrubber */}
              {frames.length > 1 && (
                <div className="flex items-center gap-2.5 pt-0.5">
                  <Button
                    size="icon-xs"
                    variant="outline"
                    aria-label={playingFrames ? "Pause walkthrough preview" : "Play walkthrough preview"}
                    onClick={() => setPlayingFrames((prev) => !prev)}
                  >
                    {playingFrames ? <Pause className="size-3" /> : <Play className="size-3" />}
                  </Button>
                  <input
                    type="range"
                    min={0}
                    max={frames.length - 1}
                    value={activeFrameIndex}
                    onChange={(event) => {
                      setPlayingFrames(false);
                      setActiveFrameIndex(Number(event.target.value));
                    }}
                    aria-label="Walkthrough timeline scrubber"
                    className="h-1.5 flex-1 cursor-pointer accent-primary"
                  />
                  <span className="w-12 text-right font-mono text-3xs tabular-nums text-muted-foreground">
                    {activeFrameIndex + 1}/{frames.length}
                  </span>
                </div>
              )}

              {/* Clickable Storyboard Keyframes */}
              {frames.length > 0 && (
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                  {frames.map((frame, index) => {
                    const selected = index === activeFrameIndex;
                    return (
                      <button
                        key={`${frame.index}-${frame.fileName}`}
                        type="button"
                        data-testid={`verify-frame-thumb-${index}`}
                        aria-pressed={selected}
                        onClick={() => {
                          setPlayingFrames(false);
                          setActiveFrameIndex(index);
                        }}
                        className={cn(
                          "rounded-lg border px-2 py-1.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          selected
                            ? "border-primary bg-primary/10"
                            : "border-hairline bg-shell hover:bg-veil-raised",
                        )}
                      >
                        <div className="font-mono text-3xs text-faint">
                          #{index + 1} · {frame.milestone}
                        </div>
                        <div className="mt-0.5 truncate text-2xs font-medium text-foreground">
                          {frame.label}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
        );
      })()}

      {/* Footer Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-hairline bg-frame px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground" data-testid="verify-footer-status">
          {effectiveComment ? (
            <>
              <CheckCircle2 className="size-3.5 shrink-0 text-add" aria-hidden />
              <span className="truncate font-medium text-add">
                {effectiveComment.updatedExisting
                  ? `Updated verification report on PR #${prNumber}`
                  : `Posted verification report to PR #${prNumber}`}
              </span>
              <button
                type="button"
                onClick={() => void openExternalWebUrl(effectiveComment.url)}
                className="inline-flex shrink-0 items-center gap-0.5 text-link hover:underline"
              >
                View
                <ExternalLink className="size-3" aria-hidden />
              </button>
            </>
          ) : run && summary ? (
            <>
              <Paperclip className="size-3.5 shrink-0 text-faint" aria-hidden />
              <span className="truncate">
                {summary.passedSteps}/{summary.totalSteps} steps passed
                {frames.length > 0 ? ` · ${frames.length} storyboard keyframe${frames.length === 1 ? "" : "s"}` : ""}
              </span>
            </>
          ) : (
            <>
              <Paperclip className="size-3.5 shrink-0 text-faint" aria-hidden />
              <span className="truncate">
                Runs checklist on <span className="font-mono text-foreground">{branch}</span> ({headSha ? headSha.slice(0, 7) : "HEAD"})
                {effectiveRecordVideo ? " and captures walkthrough evidence." : "."}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {run && (
            <Button
              size="xs"
              variant="outline"
              disabled={!canCopy}
              onClick={() => void handleCopyMarkdown()}
              data-testid="verify-copy-markdown-button"
            >
              {copied ? <Check className="size-3 text-add" /> : <Copy className="size-3" />}
              {copied ? "Copied" : "Copy Markdown"}
            </Button>
          )}
          <Button
            size="xs"
            variant={effectiveComment ? "secondary" : "default"}
            disabled={!canPublish}
            onClick={() => void handlePublish()}
            data-testid="verify-publish-button"
          >
            {publishing ? (
              <ProcessingMark size="icon" tone="current" decorative />
            ) : effectiveComment ? (
              <Check className="size-3 text-add" />
            ) : (
              <Send className="size-3" />
            )}
            {publishing
              ? "Posting…"
              : effectiveComment
                ? `Posted to PR #${prNumber}`
                : "Post Report to GitHub PR"}
          </Button>
        </div>
      </div>
    </section>
  );
}
