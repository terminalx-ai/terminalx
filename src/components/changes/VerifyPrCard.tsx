import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  Captions,
  Check,
  Circle,
  CircleX,
  EllipsisVertical,
  ExternalLink,
  MinusCircle,
  Mute,
  Pause,
  Play,
  Unmute,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { Notice, StateWord, type Tone } from "@/components/ui/page";
import { WithTooltip } from "@/components/ui/tooltip";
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
const DEFAULT_FRAME_DURATION_MS = 2_000;
const PLAYBACK_TICK_MS = 100;

const RUNTIMES: { id: VerifyTargetRuntime; label: string; about: string }[] = [
  {
    id: "localHost",
    label: "This computer",
    about: "Runs in a fresh copy of the pull request on this computer. Your own checkout is not touched.",
  },
  {
    id: "localVm",
    label: "Local VM",
    about: "Runs in a fresh copy inside this workspace’s own Linux machine.",
  },
  {
    id: "cloudVm",
    label: "Cloud VM",
    about: "Runs in a fresh copy on this workspace’s cloud VM.",
  },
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

function formatClockMs(ms: number): string {
  const safeSecs = Math.max(0, Math.floor(ms / 1_000));
  const mins = Math.floor(safeSecs / 60);
  const secs = safeSecs % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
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
      return "Running checks";
    case "recordingWalkthrough":
      return "Preparing demo";
    case "publishingReport":
      return "Posting report";
    case "passed":
      return "Passed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Stopped";
  }
}

function StepStatusIcon({ status }: { status: VerifyStepStatus }) {
  switch (status) {
    case "passed":
      return <Check className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden />;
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
  return state === "passed"
    ? "done"
    : state === "failed"
      ? "failed"
      : state === "cancelled"
        ? "neutral"
        : "working";
}

function toLocalAssetUrl(filePath: string | null | undefined): string | null {
  if (!filePath?.trim()) return null;
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    try {
      return convertFileSrc(filePath);
    } catch {
      return null;
    }
  }
  return null;
}

interface TimelineSegment {
  frame: WalkthroughFrame;
  startMs: number;
  endMs: number;
  caption: string;
}

function buildTimeline(
  frames: WalkthroughFrame[],
  reportedDurationMs?: number | null,
): { segments: TimelineSegment[]; totalDurationMs: number } {
  let cursor = 0;
  const segments: TimelineSegment[] = frames.map((frame) => {
    const startMs =
      typeof frame.offsetMs === "number" && Number.isFinite(frame.offsetMs) && frame.offsetMs >= 0
        ? frame.offsetMs
        : cursor;
    const durationMs =
      typeof frame.durationMs === "number" &&
      Number.isFinite(frame.durationMs) &&
      frame.durationMs > 0
        ? frame.durationMs
        : DEFAULT_FRAME_DURATION_MS;
    const endMs = startMs + durationMs;
    cursor = Math.max(cursor, endMs);
    return {
      frame,
      startMs,
      endMs,
      caption: frame.caption?.trim() || frame.label,
    };
  });
  const totalDurationMs =
    typeof reportedDurationMs === "number" &&
    Number.isFinite(reportedDurationMs) &&
    reportedDurationMs > 0
      ? Math.max(reportedDurationMs, cursor)
      : Math.max(cursor, frames.length > 0 ? DEFAULT_FRAME_DURATION_MS : 0);
  return { segments, totalDurationMs };
}

function privacyNoticeForRun(run: VerifyPrRunRecord): { text: string; warning: boolean } {
  const count = typeof run.privateStringsFound === "number" ? run.privateStringsFound : 0;
  if (count > 0) {
    return {
      text:
        count === 1
          ? "1 secret or private path was removed from this report"
          : `${count} secrets or private paths were removed from this report`,
      warning: true,
    };
  }
  if (run.redactionClean === false) {
    return {
      text: "Private details were removed from this report",
      warning: true,
    };
  }
  return {
    text: "No secrets or private paths found",
    warning: false,
  };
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
 * Results-first verification card for a pull request:
 * 1. Result header (PR number, state word, checks in a fresh copy, overflow menu)
 * 2. Checks (plain-word proven outcomes)
 * 3. Demo player (single clean frame with bottom captions and single play bar)
 * 4. Actions (Run again + Post to pull request) with one quiet privacy line underneath.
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

  const [elapsedMs, setElapsedMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [captionsVisible, setCaptionsVisible] = useState(true);
  const [muted, setMuted] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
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
  // Local VM or Cloud VM back to localHost.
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
  const { segments, totalDurationMs } = useMemo(
    () => buildTimeline(frames, run?.walkthrough?.durationMs),
    [frames, run?.walkthrough?.durationMs],
  );

  // Reset playback state when a new run's walkthrough arrives.
  const walkthroughRunId = run?.runId ?? null;
  useEffect(() => {
    setElapsedMs(0);
    setPlaying(false);
  }, [walkthroughRunId]);

  const videoSrc = useMemo(
    () =>
      run?.walkthrough?.mode === "video"
        ? toLocalAssetUrl(run.walkthrough.videoPath)
        : null,
    [run?.walkthrough?.mode, run?.walkthrough?.videoPath],
  );

  // Advance playback timer for storyboard/fallback timelines (or when no video element is active).
  useEffect(() => {
    if (!playing || totalDurationMs <= 0 || videoSrc) return;
    const id = window.setInterval(() => {
      setElapsedMs((current) => {
        const next = current + PLAYBACK_TICK_MS;
        if (next >= totalDurationMs) {
          setPlaying(false);
          return totalDurationMs;
        }
        return next;
      });
    }, PLAYBACK_TICK_MS);
    return () => window.clearInterval(id);
  }, [playing, totalDurationMs, videoSrc]);

  const activeSegment = useMemo(() => {
    if (segments.length === 0) return null;
    for (const seg of segments) {
      if (elapsedMs >= seg.startMs && elapsedMs < seg.endMs) {
        return seg;
      }
    }
    return segments[segments.length - 1] ?? null;
  }, [segments, elapsedMs]);

  const activeFrameSrc = useMemo(
    () => toLocalAssetUrl(activeSegment?.frame.absolutePath),
    [activeSegment?.frame.absolutePath],
  );

  const togglePlayback = useCallback(() => {
    setPlaying((prev) => {
      const nextPlaying = !prev;
      const startFromZero = nextPlaying && totalDurationMs > 0 && elapsedMs >= totalDurationMs;
      if (startFromZero) {
        setElapsedMs(0);
      }
      const video = videoRef.current;
      if (video && videoSrc) {
        if (startFromZero) {
          video.currentTime = 0;
        }
        if (nextPlaying) {
          void video.play().catch(() => {});
        } else {
          video.pause();
        }
      }
      return nextPlaying;
    });
  }, [elapsedMs, totalDurationMs, videoSrc]);

  const handleScrub = useCallback(
    (nextMs: number) => {
      const clamped = Math.max(0, Math.min(nextMs, totalDurationMs));
      setElapsedMs(clamped);
      const video = videoRef.current;
      if (video && videoSrc) {
        video.currentTime = clamped / 1_000;
      }
    },
    [totalDurationMs, videoSrc],
  );

  const summary = useMemo(() => (run ? summarizeVerifyRun(run) : null), [run]);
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
    setPlaying(false);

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
      setElapsedMs(0);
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
  }, [run, useRemoteVerifyRpc]);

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
  }, [run, onPublished, useRemoteVerifyRpc]);

  const displayedRunSteps: VerifyStepResult[] = run?.steps ?? [];
  const displayedSpecSteps: VerifyStepSpec[] =
    displayedRunSteps.length === 0 ? (plan?.checklist ?? []) : [];

  const finished = Boolean(run && isTerminalVerifyState(run.state));
  const canPublish = finished && !useRemoteVerifyRpc && !effectiveComment;
  const canCopy = Boolean(run && !copying && (!useRemoteVerifyRpc || run.markdownReport?.trim()));
  const showWalkthrough = Boolean(
    run?.walkthrough &&
      run.walkthrough.mode !== "disabled" &&
      (run.walkthrough.videoPath || frames.length > 0),
  );

  // Count proven checks for the result header summary.
  const totalCheckCount = useMemo(() => {
    if (!run) return displayedSpecSteps.length;
    let count = 0;
    for (const step of run.steps) {
      if (step.status === "passed" && step.passedChecks && step.passedChecks.length > 0) {
        count += step.passedChecks.length;
      } else {
        count += 1;
      }
    }
    return count;
  }, [run, displayedSpecSteps.length]);

  const effectiveSha = run?.runtimeHandle?.checkedOutSha || headSha;
  const privacyNotice = run ? privacyNoticeForRun(run) : null;
  const runtimeBadgeLabel = run?.runtimeHandle
    ? run.runtimeHandle.runtime === "localHost"
      ? "fresh copy"
      : `fresh copy · ${runtimeOf(run.runtimeHandle.runtime).label}`
    : null;

  return (
    <section
      data-testid="verify-pr-card"
      aria-label={`Verify pull request #${prNumber}`}
      className={cn("min-w-0", className)}
    >
      {/* 1. Result header */}
      <header
        data-testid="verify-result-header"
        className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1"
      >
        <h3 className="text-sm font-medium text-foreground">Pull request #{prNumber}</h3>
        {run && (
          <>
            <span data-testid="verify-run-state">
              <StateWord tone={runTone(run.state)} live={isRunning}>
                {formatRunStateLabel(run.state)}
              </StateWord>
            </span>
            {totalCheckCount > 0 && (
              <span
                data-testid="verify-result-meta"
                title={effectiveSha}
                className="min-w-0 truncate text-xs text-muted-foreground"
              >
                · {totalCheckCount} {totalCheckCount === 1 ? "check" : "checks"}
                {runtimeBadgeLabel && (
                  <>
                    {" "}
                    in a <span data-testid="verify-isolation-badge">{runtimeBadgeLabel}</span>
                  </>
                )}
              </span>
            )}
          </>
        )}

        <div className="ms-auto flex items-center gap-1">
          {copied && (
            <span
              data-testid="verify-copied-indicator"
              className="inline-flex items-center gap-1 text-xs text-muted-foreground"
            >
              <Check className="tx-tick size-3.5 text-success" aria-hidden />
              Copied
            </span>
          )}
          {run && (
            <DropdownMenu>
              <WithTooltip label="More actions">
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="More actions"
                    data-testid="verify-overflow-menu-button"
                  >
                    <EllipsisVertical />
                  </Button>
                </DropdownMenuTrigger>
              </WithTooltip>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  disabled={!canCopy}
                  data-testid="verify-copy-markdown-item"
                  onSelect={() => void handleCopyMarkdown()}
                >
                  Copy markdown
                </DropdownMenuItem>
                {finished && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuRadioGroup
                      value={runtime}
                      onValueChange={(value) => {
                        userSelectedRuntimeRef.current = true;
                        setRuntime(value as VerifyTargetRuntime);
                      }}
                    >
                      {RUNTIMES.map(({ id, label }) => (
                        <DropdownMenuRadioItem
                          key={id}
                          value={id}
                          disabled={starting || !isRuntimeAvailable(id)}
                        >
                          {label}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {onClose && (
            <WithTooltip label="Close">
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Close verification panel"
                onClick={onClose}
              >
                <X />
              </Button>
            </WithTooltip>
          )}
        </div>
      </header>

      {/* Pre-run runtime selection (hidden once a run starts so finished card stays results-first) */}
      {!run && (
        <div className="mt-2">
          <div
            role="radiogroup"
            aria-label="Verification runtime"
            data-testid="verify-runtime-picker"
            className="inline-flex max-w-full flex-wrap gap-0.5 rounded-[10px] bg-(--control) p-0.5"
          >
            {RUNTIMES.map(({ id, label, about }) => {
              const selected = runtime === id;
              const available = isRuntimeAvailable(id);
              const probed =
                id === "localVm"
                  ? plan?.runtimeAvailability?.localVmReason
                  : id === "cloudVm"
                    ? plan?.runtimeAvailability?.cloudVmReason
                    : null;
              const why = available
                ? about
                : isRemoteWorkspace && id !== "cloudVm"
                  ? `${label} can’t be used: the code of this workspace is not on this computer.`
                  : probed?.trim() || `${label} can’t be used: this workspace has none running.`;
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={starting || !available}
                  title={why}
                  data-testid={`verify-runtime-${id}`}
                  onClick={() => {
                    userSelectedRuntimeRef.current = true;
                    setRuntime(id);
                  }}
                  className={cn(
                    "h-6.5 rounded-[8px] px-3 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/45 disabled:cursor-not-allowed disabled:opacity-40",
                    selected
                      ? "bg-(--surface-thumb) text-foreground shadow-button"
                      : "text-muted-foreground enabled:hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground" data-testid="verify-runtime-subtitle">
            {runtimeOf(runtime).about}
          </p>
          {recordingSupported && (
            <label className="mt-2 flex w-fit cursor-pointer items-center gap-2 text-xs text-foreground">
              <input
                type="checkbox"
                data-testid="verify-record-video-toggle"
                checked={effectiveRecordVideo}
                disabled={starting}
                onChange={(event) => setRecordVideo(event.target.checked)}
                className="size-3.5 accent-accent"
              />
              Record a walkthrough demo
            </label>
          )}
        </div>
      )}

      {isRunning && summary && (
        <div className="mt-3" data-testid="verify-progress-bar" role="status" aria-live="polite">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="min-w-0 truncate text-foreground">
              {summary.activeStepLabel || `${formatRunStateLabel(run!.state)}…`}
            </span>
            <span className="shrink-0 tabular-nums">
              {summary.completedSteps} of {summary.totalSteps}
            </span>
          </div>
          <div
            className="mt-1.5 h-1 overflow-hidden rounded-full bg-(--control)"
            role="progressbar"
            aria-label="Verification progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={summary.progressPercent}
          >
            <div
              className="h-full rounded-full bg-info transition-[width] duration-200 ease-out"
              style={{ width: `${Math.max(4, summary.progressPercent)}%` }}
            />
          </div>
        </div>
      )}

      {!isRunning && selectedRuntimeUnavailableMessage && (
        <div data-testid="verify-runtime-unavailable-notice" className="mt-3">
          <Notice tone={selectedRuntimeChecking ? "neutral" : "attention"}>
            {selectedRuntimeUnavailableMessage}
          </Notice>
        </div>
      )}
      {(actionError || run?.error) && (
        <div data-testid="verify-error-banner" className="mt-3">
          <Notice tone="failed">
            <span className="break-words">{actionError ?? run?.error}</span>
          </Notice>
        </div>
      )}
      {planError && !run && (
        <div data-testid="verify-plan-error" className="mt-3">
          <Notice
            tone="attention"
            title="Couldn’t work out what to check"
            action={
              <Button
                size="xs"
                variant="secondary"
                onClick={() => setPlanAttempt((attempt) => attempt + 1)}
              >
                Try again
              </Button>
            }
          >
            {planError}
          </Notice>
        </div>
      )}
      {plan && plan.warnings.length > 0 && !run && (
        <Notice tone="attention" className="mt-3">
          {plan.warnings.map((warning, index) => (
            <p key={index}>{warning}</p>
          ))}
        </Notice>
      )}

      {/* 2. Checks (proven outcomes) */}
      <div data-testid="verify-checks-section" className="mt-4 min-w-0">
        {planLoading && !run && displayedSpecSteps.length === 0 && (
          <p role="status" className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
            <ProcessingMark decorative className="size-3.5 shrink-0" />
            Looking at the project…
          </p>
        )}

        {displayedRunSteps.length > 0 && (
          <ul className="flex flex-col gap-1.5" aria-label="Verified checks" data-testid="verify-checklist">
            {displayedRunSteps.map((step) => {
              if (step.status === "passed") {
                const outcomes =
                  step.passedChecks && step.passedChecks.length > 0
                    ? step.passedChecks
                    : [step.outcomeSummary?.trim() || step.label];
                return outcomes.map((outcome, outcomeIdx) => (
                  <li
                    key={`${step.stepId}-${outcomeIdx}`}
                    data-testid={outcomeIdx === 0 ? `verify-step-${step.stepId}` : undefined}
                    data-step-status="passed"
                    className="flex items-start gap-2 text-sm text-foreground"
                  >
                    <StepStatusIcon status="passed" />
                    <span className="min-w-0 flex-1 break-words">{outcome}</span>
                  </li>
                ));
              }

              const log =
                step.stderrTail.trim() || (step.status === "failed" ? step.stdoutTail.trim() : "");
              return (
                <li
                  key={step.stepId}
                  data-testid={`verify-step-${step.stepId}`}
                  data-step-status={step.status}
                  className="flex items-start gap-2"
                >
                  <StepStatusIcon status={step.status} />
                  <div className="min-w-0 flex-1">
                    <p
                      className={cn(
                        "break-words text-sm",
                        step.status === "failed" || step.status === "running"
                          ? "text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      {step.label}
                    </p>
                    {step.error && (
                      <p className="mt-1 break-words text-xs text-destructive">{step.error}</p>
                    )}
                    {log && (
                      <pre className="mt-1.5 max-h-28 overflow-auto rounded-md bg-(--control) px-2.5 py-1.5 font-mono text-xs text-muted-foreground scrollbar-thin">
                        {log}
                      </pre>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {displayedSpecSteps.length > 0 && (
          <ul className="flex flex-col gap-1.5" aria-label="Planned checks" data-testid="verify-checklist">
            {displayedSpecSteps.map((step) => (
              <li
                key={step.id}
                data-testid={`verify-suggested-step-${step.id}`}
                className="flex items-start gap-2 text-sm text-muted-foreground"
              >
                <StepStatusIcon status="pending" />
                <span className="min-w-0 flex-1 break-words">{step.label}</span>
              </li>
            ))}
          </ul>
        )}

        {!planLoading && !planError && displayedRunSteps.length === 0 && displayedSpecSteps.length === 0 && (
          <p className="py-2 text-xs text-muted-foreground">
            No checks were inferred for this project. Running verification will boot the app and verify it responds.
          </p>
        )}
      </div>

      {/* 3. Demo player (single clean frame, captions overlaid on bottom, single play bar) */}
      {showWalkthrough && run?.walkthrough && (
        <div
          data-testid="verify-demo-player"
          className="mt-4 overflow-hidden rounded-xl hairline bg-background"
        >
          <div className="relative aspect-video w-full overflow-hidden bg-black">
            {videoSrc ? (
              <video
                ref={videoRef}
                src={videoSrc}
                muted={muted}
                playsInline
                onTimeUpdate={(event) => {
                  const ms = Math.round(event.currentTarget.currentTime * 1_000);
                  setElapsedMs(Math.min(ms, totalDurationMs));
                }}
                onEnded={() => {
                  setPlaying(false);
                  setElapsedMs(totalDurationMs);
                }}
                className="size-full object-contain"
              />
            ) : activeFrameSrc ? (
              <img
                src={activeFrameSrc}
                alt={activeSegment?.caption ?? "Verification demo frame"}
                className="size-full object-contain"
              />
            ) : null}

            {captionsVisible && activeSegment?.caption && (
              <div className="pointer-events-none absolute inset-x-4 bottom-3 flex justify-center">
                <span
                  data-testid="verify-demo-caption"
                  className="max-w-[92%] rounded-md bg-black/75 px-3 py-1.5 text-center text-sm text-white"
                >
                  {activeSegment.caption}
                </span>
              </div>
            )}
          </div>

          <div
            data-testid="verify-demo-controls"
            className="flex items-center gap-2 border-t border-hairline px-3 py-2"
          >
            <WithTooltip label={playing ? "Pause" : "Play"}>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={playing ? "Pause demo" : "Play demo"}
                data-testid="verify-demo-play-toggle"
                onClick={togglePlayback}
              >
                {playing ? <Pause /> : <Play />}
              </Button>
            </WithTooltip>

            <input
              type="range"
              min={0}
              max={totalDurationMs}
              step={100}
              value={Math.min(elapsedMs, totalDurationMs)}
              aria-label="Demo timeline"
              data-testid="verify-demo-scrubber"
              onChange={(event) => handleScrub(Number(event.target.value))}
              className="h-1.5 min-w-0 flex-1 cursor-pointer accent-accent"
            />

            <span
              data-testid="verify-demo-time"
              className="shrink-0 text-xs text-muted-foreground tabular-nums"
            >
              {formatClockMs(elapsedMs)} / {formatClockMs(totalDurationMs)}
            </span>

            <WithTooltip label={captionsVisible ? "Hide captions" : "Show captions"}>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={captionsVisible ? "Hide captions" : "Show captions"}
                aria-pressed={captionsVisible}
                data-testid="verify-demo-captions-toggle"
                onClick={() => setCaptionsVisible((prev) => !prev)}
                className={cn(captionsVisible ? "text-foreground" : "text-faint")}
              >
                <Captions />
              </Button>
            </WithTooltip>

            {Boolean(videoSrc && run.walkthrough.hasAudioTrack) && (
              <WithTooltip label={muted ? "Unmute" : "Mute"}>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={muted ? "Unmute demo" : "Mute demo"}
                  aria-pressed={muted}
                  data-testid="verify-demo-mute-toggle"
                  onClick={() => setMuted((prev) => !prev)}
                  className={cn(muted ? "text-faint" : "text-foreground")}
                >
                  {muted ? <Mute /> : <Unmute />}
                </Button>
              </WithTooltip>
            )}
          </div>
        </div>
      )}

      {/* 4. Actions + quiet privacy line underneath */}
      <footer data-testid="verify-actions-section" className="mt-4">
        <div className="flex flex-wrap items-center gap-2">
          {isRunning ? (
            <Button
              size="sm"
              variant="secondary"
              busy={cancelling}
              onClick={() => void handleCancel()}
              data-testid="verify-cancel-button"
            >
              Stop
            </Button>
          ) : finished ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                busy={starting}
                disabled={!selectedRuntimeAvailable}
                onClick={() => void handleStart()}
                data-testid="verify-start-button"
              >
                Run again
              </Button>
              {canPublish && (
                <Button
                  size="sm"
                  variant="default"
                  busy={publishing}
                  onClick={() => void handlePublish()}
                  data-testid="verify-publish-button"
                >
                  Post to pull request
                </Button>
              )}
              {effectiveComment && (
                <div
                  className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground"
                  data-testid="verify-footer-status"
                >
                  <StateWord tone="done">
                    {effectiveComment.updatedExisting
                      ? `Updated on pull request #${prNumber}`
                      : `Posted to pull request #${prNumber}`}
                  </StateWord>
                  <button
                    type="button"
                    onClick={() => void openExternalWebUrl(effectiveComment.url)}
                    className="inline-flex shrink-0 items-center gap-1 rounded text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/45"
                  >
                    View
                    <ExternalLink className="size-3" aria-hidden />
                  </button>
                </div>
              )}
            </>
          ) : (
            <Button
              size="sm"
              variant="default"
              busy={starting}
              disabled={!selectedRuntimeAvailable}
              onClick={() => void handleStart()}
              data-testid="verify-start-button"
            >
              {effectiveRecordVideo ? "Run and record" : "Run checks"}
            </Button>
          )}
        </div>

        {finished && privacyNotice && (
          <p
            data-testid="verify-privacy-line"
            className={cn(
              "mt-2 text-xs",
              privacyNotice.warning ? "text-warning" : "text-muted-foreground",
            )}
          >
            {privacyNotice.text}
          </p>
        )}
      </footer>
    </section>
  );
}
