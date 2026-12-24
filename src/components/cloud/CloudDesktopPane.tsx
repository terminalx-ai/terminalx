import { useCallback, useEffect, useRef, useState, type DragEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { writeRemoteFile } from "@terminalx/portable/workspaceFiles";
import { Button } from "@/components/ui/button";
import { Activity, Camera, Clipboard, CloudUpload, Columns2, Copy, Eye, Keyboard, Lock, Maximize2, Minimize2, Monitor, MousePointerClick, PauseCircle, RefreshCw, SlidersHorizontal, Sparkles } from "@/icons";
import { LoadingIcon } from "@/components/ui/StatusPinwheel";
import { VncView, type VncActions, type VncDesktopSize, type VncFitMode, type VncQuality, type VncState } from "@/components/computer/VncView";
import { errorMessage } from "@/lib/api";
import { sendBrowserScreenshotToComposer } from "@/lib/browserAnnotations";
import { copyText } from "@/lib/clipboard";
import { applyCloudDesktopAgentResult, type CloudDesktopAgent } from "@/lib/cloudBrowser";
import { CloudDesktopChannel, type CloudDesktopMetrics } from "@/lib/cloudDesktopChannel";
import { cn } from "@/lib/cn";
import type { CloudSessionModel } from "@/lib/cloudSession";
import { getSessions } from "@/lib/sessions";
import { WithTooltip } from "@/components/ui/tooltip";

const SETUP_RETRY_MS = 10_000;
const BACKPRESSURE_RETRY_MS = 250;
const AUTO_RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 15_000] as const;
const NO_FRAME_WARN_MS = 10_000;
const CLIPBOARD_FALLBACK_MS = 10_000;
const UPLOAD_NOTICE_MS = 4_000;
const MAX_DROP_FILES = 10;
const MAX_DROP_FILE_BYTES = 16 * 1024 * 1024;

type FailureKind = "image" | "setup" | "access" | "chrome" | "start" | null;
type QualityMode = "auto" | VncQuality;

const QUALITY_CYCLE: readonly QualityMode[] = ["auto", "balanced", "low", "sharp"];

function resolveAdaptiveQuality(mode: QualityMode, metrics: CloudDesktopMetrics | null): VncQuality {
  if (mode !== "auto") return mode;
  if (!metrics) return "sharp";
  if ((metrics.rttMs !== null && metrics.rttMs > 200) || metrics.queuedBytes > 64 * 1024) return "low";
  if (metrics.rttMs !== null && metrics.rttMs >= 80) return "balanced";
  return "sharp";
}

function qualityLabel(mode: QualityMode, resolved: VncQuality): string {
  if (mode === "auto") return resolved === "sharp" ? "Auto" : `Auto · ${resolved === "low" ? "Low" : "Balanced"}`;
  if (mode === "sharp") return "Sharp";
  if (mode === "low") return "Low";
  return "Balanced";
}

function networkHealth(metrics: CloudDesktopMetrics | null): { label: string; tone: string } {
  if (!metrics || metrics.rttMs === null) return { label: "Measuring", tone: "text-muted-foreground" };
  if (metrics.rttMs < 80 && metrics.queuedBytes < 32 * 1024) return { label: "Good", tone: "text-add" };
  if (metrics.rttMs <= 200) return { label: "Fair", tone: "text-warning" };
  return { label: "Slow", tone: "text-destructive" };
}

function sanitizeDroppedName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return null;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) return null;
  return trimmed;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatGapMs(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export function CloudDesktopPane({
  client,
  asleep,
  comingUp = false,
  control,
  visible = true,
  agent = null,
  workspaceName,
  expanded = false,
  onToggleExpand,
  compact = false,
  sessionId,
  tabId,
  onReconnect,
  onStartWorkspace,
  startingWorkspace = false,
  startNote = null,
}: {
  client: CloudSessionModel["client"];
  asleep: boolean;
  /** Stopped, and already on its way back: it says so, and `onStartWorkspace` is another try. */
  comingUp?: boolean;
  control: boolean;
  visible?: boolean;
  /** An agent driving the desktop's browser (PRO-209): local input is not sent meanwhile. */
  agent?: CloudDesktopAgent | null;
  workspaceName?: string;
  expanded?: boolean;
  onToggleExpand?: () => void;
  compact?: boolean;
  sessionId?: string;
  /** The agent tab a screenshot is attached to; without it, the session's active tab on this computer. */
  tabId?: string | null;
  onReconnect: () => void;
  /** Optional wake callback for stopped workspaces so users can start right from the desktop pane. */
  onStartWorkspace?: () => void;
  startingWorkspace?: boolean;
  /** Why the last start was refused, or failed. */
  startNote?: string | null;
}) {
  const [attempt, setAttempt] = useState(0);
  const [, setConnTick] = useState(0);
  const [state, setState] = useState<VncState>("connecting");
  const [interactive, setInteractive] = useState(true);
  const [focused, setFocused] = useState(false);
  const [fitMode, setFitMode] = useState<VncFitMode>("fit");
  const [autoResizeOverride, setAutoResizeOverride] = useState<boolean | null>(null);
  const [sendingScreenshot, setSendingScreenshot] = useState(false);
  const resizeSession = autoResizeOverride ?? true;
  const [qualityMode, setQualityMode] = useState<QualityMode>("auto");
  const [metrics, setMetrics] = useState<CloudDesktopMetrics | null>(null);
  const [desktopSize, setDesktopSize] = useState<VncDesktopSize | null>(null);
  const [statsOpen, setStatsOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [autoRetryIndex, setAutoRetryIndex] = useState(0);
  const [reconnectCount, setReconnectCount] = useState(0);
  const [hasReceivedFrame, setHasReceivedFrame] = useState(false);
  const [lastReconnectGapMs, setLastReconnectGapMs] = useState<number | null>(null);
  const [pageVisible, setPageVisible] = useState(() => (typeof document === "undefined" ? true : !document.hidden));
  const [visibleWaitingMs, setVisibleWaitingMs] = useState(0);
  const [pasted, setPasted] = useState(false);
  const [pasteHint, setPasteHint] = useState<string | null>(null);
  const [displayMenuOpen, setDisplayMenuOpen] = useState(false);
  const [clipboardFallback, setClipboardFallback] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploadNotice, setUploadNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [watchFallback, setWatchFallback] = useState<typeof client>(null);
  const effectiveControl = control && watchFallback !== client;
  const [failure, setFailure] = useState<FailureKind>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [handing, setHanding] = useState(false);
  const [handError, setHandError] = useState<string | null>(null);
  const [localAgent, setLocalAgent] = useState<{ base: CloudDesktopAgent | null; override: CloudDesktopAgent | null } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const displayMenuRef = useRef<HTMLDivElement | null>(null);
  const displayTriggerRef = useRef<HTMLButtonElement | null>(null);
  const vncActions = useRef<VncActions | null>(null);
  const backpressureRetried = useRef(false);
  const backpressureTimer = useRef<number | null>(null);
  const autoReconnectTimer = useRef<number | null>(null);
  const closeReasonRef = useRef<string | null>(null);
  const disconnectedAtRef = useRef<number | null>(null);
  const wasConnectedRef = useRef(false);
  const pastedTimer = useRef<number | null>(null);
  const clipFallbackTimer = useRef<number | null>(null);
  const uploadTimer = useRef<number | null>(null);
  const dragDepthRef = useRef(0);
  const asleepRef = useRef(asleep);
  asleepRef.current = asleep;

  // Clear stale failure/fallback state whenever the workspace RPC client changes.
  useEffect(() => {
    setFailure(null);
    setLastError(null);
    setWatchFallback(null);
  }, [client]);

  // Close the compact Display popover when leaving compact mode, clicking outside, or pressing Escape.
  useEffect(() => {
    if (!compact) setDisplayMenuOpen(false);
  }, [compact]);

  useEffect(() => {
    if (!displayMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (displayMenuRef.current?.contains(target) || displayTriggerRef.current?.contains(target))) {
        return;
      }
      setDisplayMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setDisplayMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [displayMenuOpen]);

  // The stats cover the desktop's corner: Escape or a press anywhere else puts them away. The control bar
  // and the Display menu hold their toggles, which would otherwise close and reopen them in one click.
  useEffect(() => {
    if (!statsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.('[data-testid="cloud-desktop-stats-popover"], [data-testid="cloud-desktop-control-bar"]')) return;
      if (target && displayMenuRef.current?.contains(target)) return;
      setStatsOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setStatsOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [statsOpen]);

  const clearBackpressureTimer = useCallback(() => {
    if (backpressureTimer.current !== null) {
      window.clearTimeout(backpressureTimer.current);
      backpressureTimer.current = null;
    }
  }, []);

  const clearAutoReconnectTimer = useCallback(() => {
    if (autoReconnectTimer.current !== null) {
      window.clearTimeout(autoReconnectTimer.current);
      autoReconnectTimer.current = null;
    }
  }, []);

  useEffect(() => () => {
    clearBackpressureTimer();
    clearAutoReconnectTimer();
    if (pastedTimer.current !== null) window.clearTimeout(pastedTimer.current);
    if (clipFallbackTimer.current !== null) window.clearTimeout(clipFallbackTimer.current);
    if (uploadTimer.current !== null) window.clearTimeout(uploadTimer.current);
  }, [clearBackpressureTimer, clearAutoReconnectTimer]);

  useEffect(() => {
    const onFullscreenChange = () => {
      const current = document.fullscreenElement
        ?? (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement
        ?? null;
      setIsFullscreen(Boolean(rootRef.current && current === rootRef.current));
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("webkitfullscreenchange", onFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
    };
  }, []);

  // Reset frame continuity whenever the workspace stops or switches client.
  useEffect(() => {
    setHasReceivedFrame(false);
    setVisibleWaitingMs(0);
    disconnectedAtRef.current = null;
    wasConnectedRef.current = false;
  }, [client, asleep]);

  // Track last disconnect -> reconnect gap duration for telemetry.
  useEffect(() => {
    if (state === "connected") {
      if (disconnectedAtRef.current !== null) {
        setLastReconnectGapMs(Math.max(0, Date.now() - disconnectedAtRef.current));
        disconnectedAtRef.current = null;
      }
      wasConnectedRef.current = true;
    } else if (state === "disconnected" && wasConnectedRef.current && disconnectedAtRef.current === null) {
      disconnectedAtRef.current = Date.now();
    }
  }, [state]);

  // Pause the first-frame watchdog while the window/tab is hidden so switching tabs
  // or laptop sleep never triggers a false stall warning.
  useEffect(() => {
    const syncVisibility = () => setPageVisible(!document.hidden);
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, []);

  // Reset local control snapshot whenever the client changes or a fresh prop arrives.
  useEffect(() => {
    setLocalAgent(null);
    setHandError(null);
  }, [client, agent]);

  // Subscribe to workspace RPC connection changes so offline -> online recovery
  // or link/generation swaps automatically reconnect the desktop stream.
  useEffect(() => {
    if (!client || typeof client.onState !== "function") return;
    let prevState = client.connection.state;
    let prevLink = client.connection.state === "connected" ? client.connection.link : null;
    let prevGen = client.connection.state === "connected" ? client.connection.runtimeGeneration : null;
    let prevEpoch = client.connection.state === "connected" ? client.connection.runtimeEpoch : null;
    return client.onState((next) => {
      setConnTick((t) => t + 1);
      const nextConnected = next.state === "connected";
      const nextLink = nextConnected ? next.link : null;
      const nextGen = nextConnected ? next.runtimeGeneration : null;
      const nextEpoch = nextConnected ? next.runtimeEpoch : null;
      const recovered = prevState !== "connected" && nextConnected;
      const swapped = nextConnected && prevState === "connected"
        && (prevLink !== nextLink || prevGen !== nextGen || prevEpoch !== nextEpoch);
      prevState = next.state;
      prevLink = nextLink;
      prevGen = nextGen;
      prevEpoch = nextEpoch;
      if ((recovered || swapped) && !asleepRef.current) {
        clearBackpressureTimer();
        clearAutoReconnectTimer();
        closeReasonRef.current = null;
        backpressureRetried.current = false;
        setAutoRetryIndex(0);
        setWatchFallback(null);
        setFailure(null);
        setState("connecting");
        setAttempt((previous) => previous + 1);
      }
    });
  }, [client, clearBackpressureTimer, clearAutoReconnectTimer]);

  const handleVncState = useCallback((next: VncState) => {
    if (next === "connected") {
      backpressureRetried.current = false;
      closeReasonRef.current = null;
      clearBackpressureTimer();
      clearAutoReconnectTimer();
      setAutoRetryIndex(0);
      setLastError(null);
    } else {
      setFocused(false);
      if (next === "disconnected") {
        setMetrics(null);
      }
    }
    setState(next);
  }, [clearBackpressureTimer, clearAutoReconnectTimer]);

  const open = useCallback(() => {
    closeReasonRef.current = null;
    return new CloudDesktopChannel(
      client!,
      effectiveControl,
      (error) => {
        const code = error && typeof error === "object" && "code" in error ? error.code : null;
        if (code === "backpressure" && !backpressureRetried.current) {
          backpressureRetried.current = true;
          setState("connecting");
          clearBackpressureTimer();
          backpressureTimer.current = window.setTimeout(() => {
            backpressureTimer.current = null;
            setReconnectCount((n) => n + 1);
            setAttempt((previous) => previous + 1);
          }, BACKPRESSURE_RETRY_MS);
          return;
        }
        if (code === "cloud_desktop_image_unavailable") setFailure("image");
        if (code === "cloud_desktop_setting_up") setFailure("setup");
        if (code === "cloud_desktop_chrome_start_failed") setFailure("chrome");
        if (code === "cloud_desktop_start_failed") setFailure("start");
        if (code === "forbidden") {
          if (effectiveControl) {
            setWatchFallback(client);
            setState("connecting");
            return;
          }
          setFailure("access");
        }
        const detail = errorMessage(error);
        const reason = code ? `[${String(code)}] ${detail}` : detail;
        if (reason) setLastError(reason);
        setState("disconnected");
      },
      {
        onMetrics: (next) => {
          setMetrics(next);
          if (next.receivedFrame) setHasReceivedFrame(true);
        },
        onCloseReason: (reason) => {
          closeReasonRef.current = reason;
          if (reason && reason !== "superseded") setLastError(`Stream closed (${reason})`);
        },
      },
    );
  }, [client, effectiveControl, clearBackpressureTimer]);

  const online = client?.connection.state === "connected";
  const available = online && client?.hasCapability("cloud-desktop/1");
  const reconnect = useCallback(() => {
    clearBackpressureTimer();
    clearAutoReconnectTimer();
    closeReasonRef.current = null;
    backpressureRetried.current = false;
    setAutoRetryIndex(0);
    setWatchFallback(null);
    setFailure(null);
    setLastError(null);
    setMetrics(null);
    setState("connecting");
    setReconnectCount((n) => n + 1);
    setAttempt((previous) => previous + 1);
    if (!online) onReconnect();
  }, [clearBackpressureTimer, clearAutoReconnectTimer, online, onReconnect]);

  // Bounded exponential-backoff auto-reconnect for transient stream drops
  // (network jitter, idle/limit rollover, or brief daemon hiccups) without losing VM state.
  const canAutoReconnect = available
    && !asleep
    && visible
    && !failure
    && state === "disconnected"
    && closeReasonRef.current !== "superseded"
    && closeReasonRef.current !== "revoked"
    && autoRetryIndex < AUTO_RECONNECT_DELAYS_MS.length;

  useEffect(() => {
    clearAutoReconnectTimer();
    if (!canAutoReconnect) return;
    if (typeof document !== "undefined" && document.hidden) return;
    const delay = AUTO_RECONNECT_DELAYS_MS[autoRetryIndex];
    autoReconnectTimer.current = window.setTimeout(() => {
      autoReconnectTimer.current = null;
      setAutoRetryIndex((i) => i + 1);
      setReconnectCount((n) => n + 1);
      setState("connecting");
      setAttempt((previous) => previous + 1);
    }, delay);
    return clearAutoReconnectTimer;
  }, [canAutoReconnect, autoRetryIndex, clearAutoReconnectTimer]);

  // Resume immediately when the tab becomes visible again or the network comes back online.
  useEffect(() => {
    const resumeIfNeeded = () => {
      if (asleepRef.current || !visible || failure) return;
      if (state === "disconnected" && closeReasonRef.current !== "superseded" && closeReasonRef.current !== "revoked") {
        if (typeof document !== "undefined" && document.hidden) return;
        reconnect();
      }
    };
    document.addEventListener("visibilitychange", resumeIfNeeded);
    window.addEventListener("online", resumeIfNeeded);
    return () => {
      document.removeEventListener("visibilitychange", resumeIfNeeded);
      window.removeEventListener("online", resumeIfNeeded);
    };
  }, [visible, failure, state, reconnect]);

  // The workspace is still installing the desktop's programs: try again
  // until they are there, without asking.
  const settingUp = failure === "setup" && online && !asleep;
  const retry = useRef(reconnect);
  retry.current = reconnect;
  useEffect(() => {
    if (!settingUp) return;
    const timer = window.setTimeout(() => retry.current(), SETUP_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [settingUp]);

  const effectiveAgent = localAgent && localAgent.base === agent ? localAgent.override : agent;
  const watchOnly = available && !effectiveControl;
  const driving = available && !asleep && effectiveAgent && !effectiveAgent.held ? effectiveAgent : null;
  // Take control pauses the agent; it waits until the desktop is handed back.
  const hand = async (method: "desktop.takeControl" | "desktop.handBack") => {
    if (!client) return;
    setHanding(true);
    setHandError(null);
    try {
      const result = await client.call(method, {});
      const applied = applyCloudDesktopAgentResult(client, result);
      if (applied) {
        setLocalAgent({ base: agent, override: applied.driving });
      }
    } catch (error) {
      setHandError(errorMessage(error) || "Could not update desktop control.");
    } finally {
      setHanding(false);
    }
  };

  const pasteClipboard = async () => {
    if (!vncActions.current || state !== "connected" || !isInteractive) return;
    if (typeof navigator === "undefined" || typeof navigator.clipboard?.readText !== "function") {
      setPasteHint("Clipboard unavailable");
      window.setTimeout(() => setPasteHint(null), 2000);
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        setPasteHint("Clipboard empty");
        window.setTimeout(() => setPasteHint(null), 1800);
        return;
      }
      vncActions.current.pasteText(text);
      vncActions.current.focus();
      setPasteHint(null);
      setPasted(true);
      if (pastedTimer.current !== null) window.clearTimeout(pastedTimer.current);
      pastedTimer.current = window.setTimeout(() => {
        pastedTimer.current = null;
        setPasted(false);
      }, 1500);
    } catch {
      setPasteHint("Clipboard blocked");
      window.setTimeout(() => setPasteHint(null), 2000);
    }
  };

  const handleClipboardFallback = useCallback((text: string) => {
    setClipboardFallback(text);
    if (clipFallbackTimer.current !== null) window.clearTimeout(clipFallbackTimer.current);
    clipFallbackTimer.current = window.setTimeout(() => {
      clipFallbackTimer.current = null;
      setClipboardFallback(null);
    }, CLIPBOARD_FALLBACK_MS);
  }, []);

  const copyFallbackNow = async () => {
    if (!clipboardFallback) return;
    try {
      await copyText(clipboardFallback);
      setClipboardFallback(null);
      if (clipFallbackTimer.current !== null) {
        window.clearTimeout(clipFallbackTimer.current);
        clipFallbackTimer.current = null;
      }
    } catch {
      // Keep fallback visible if host still refuses.
    }
  };

  const toggleFullscreen = async () => {
    const el = rootRef.current as (HTMLDivElement & { webkitRequestFullscreen?: () => Promise<void> | void }) | null;
    if (!el) return;
    try {
      const doc = document as Document & { webkitExitFullscreen?: () => Promise<void> | void; webkitFullscreenElement?: Element | null };
      if (doc.fullscreenElement === el || doc.webkitFullscreenElement === el) {
        if (typeof doc.exitFullscreen === "function") await doc.exitFullscreen();
        else await doc.webkitExitFullscreen?.();
      } else if (typeof el.requestFullscreen === "function") {
        await el.requestFullscreen();
      } else if (typeof el.webkitRequestFullscreen === "function") {
        await el.webkitRequestFullscreen();
      }
    } catch {
      // Fullscreen may be unavailable in embedded WebViews.
    }
  };

  const showUploadNotice = useCallback((text: string, error = false) => {
    setUploadNotice({ text, error });
    if (uploadTimer.current !== null) window.clearTimeout(uploadTimer.current);
    uploadTimer.current = window.setTimeout(() => {
      uploadTimer.current = null;
      setUploadNotice(null);
    }, UPLOAD_NOTICE_MS);
  }, []);

  const canDropUpload = Boolean(
    client && online && !asleep && effectiveControl && !driving && state === "connected" && client.hasCapability("fs/1"),
  );

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!canDropUpload || !event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canDropUpload || !event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!canDropUpload) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };

  const handleDrop = async (event: DragEvent<HTMLDivElement>) => {
    if (!canDropUpload || !client) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    if (files.length > MAX_DROP_FILES) {
      showUploadNotice(`Drop up to ${MAX_DROP_FILES} files at once.`, true);
      return;
    }
    const uploaded: string[] = [];
    for (let idx = 0; idx < files.length; idx++) {
      const file = files[idx]!;
      const safeName = sanitizeDroppedName(file.name);
      if (!safeName) {
        showUploadNotice(`Skipped invalid filename "${file.name}".`, true);
        continue;
      }
      if (file.size > MAX_DROP_FILE_BYTES) {
        showUploadNotice(`${safeName} exceeds ${formatBytes(MAX_DROP_FILE_BYTES)} limit.`, true);
        continue;
      }
      if (files.length > 1) {
        if (uploadTimer.current !== null) {
          window.clearTimeout(uploadTimer.current);
          uploadTimer.current = null;
        }
        setUploadNotice({ text: `Uploading ${idx + 1}/${files.length}: ${safeName}…` });
      }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        await writeRemoteFile(client, safeName, bytes, undefined);
        uploaded.push(safeName);
      } catch (error) {
        showUploadNotice(`Could not upload ${safeName}: ${errorMessage(error)}`, true);
      }
    }
    if (uploaded.length === 1) {
      showUploadNotice(`Uploaded ${uploaded[0]} to workspace`);
    } else if (uploaded.length > 1) {
      showUploadNotice(`Uploaded ${uploaded.length} files to workspace`);
    }
  };

  const showBar = available && !asleep && !failure;
  const isInteractive = effectiveControl && !driving && interactive;
  const ringActive = showBar && state === "connected" && isInteractive && focused;
  const effectiveQuality = resolveAdaptiveQuality(qualityMode, metrics);
  const awaitingFirstFrame = showBar && state === "connected" && (metrics !== null ? !metrics.receivedFrame : !hasReceivedFrame);
  useEffect(() => {
    if (!awaitingFirstFrame) {
      setVisibleWaitingMs(0);
      return;
    }
    if (!pageVisible) return;
    const timer = window.setInterval(() => {
      setVisibleWaitingMs((ms) => ms + 1000);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [awaitingFirstFrame, pageVisible]);
  const noFirstFrame = awaitingFirstFrame && pageVisible && (
    visibleWaitingMs >= NO_FRAME_WARN_MS
    || (metrics !== null && !metrics.receivedFrame && metrics.sinceLastFrameMs >= NO_FRAME_WARN_MS)
  );
  const keepLastFrameScrim = showBar && hasReceivedFrame && state !== "connected";
  const health = networkHealth(metrics);
  const fullscreenSupported = typeof document !== "undefined" && (
    typeof document.documentElement?.requestFullscreen === "function"
    || typeof (document.documentElement as HTMLElement & { webkitRequestFullscreen?: unknown })?.webkitRequestFullscreen === "function"
  );

  useEffect(() => {
    if (!showBar || state !== "connected" || !isInteractive) setFocused(false);
  }, [showBar, state, isInteractive]);

  const message = asleep ? (comingUp ? "Starting workspace…" : "Workspace stopped")
    : failure === "image" ? "Not available in this workspace image."
    : failure === "setup" ? "Setting up the cloud desktop…"
    : failure === "chrome" ? "Chrome could not start in this workspace image."
    : failure === "start" ? "Could not start the cloud desktop."
    : failure === "access" ? "Cloud desktop access is unavailable."
    : online && !available ? "Cloud desktop is unavailable in this runtime."
    : !online || state === "disconnected" ? "Disconnected"
    : "Connecting…";
  const guidance = asleep ? (startNote ?? null)
    : failure === "setup" ? "This workspace is installing Chrome and the desktop. It can take a few minutes; the desktop opens when it is ready."
    : failure === "image" ? "This workspace image does not include the Linux desktop packages. Switch to an image with desktop support or rebuild the workspace."
    : failure === "chrome" ? "Chrome could not launch inside this workspace. Reconnect to restart the desktop session."
    : failure === "start" ? "The desktop session failed to start. Reconnect to try again, or restart the workspace if this continues."
    : failure === "access" ? "Ask a workspace manager for access to view or control the cloud desktop."
    : online && !available ? "Enable Cloud Desktop for this workspace or update the workspace runtime to use the live desktop."
    : canAutoReconnect ? (lastError ? `${lastError} · Reconnecting automatically (attempt ${autoRetryIndex + 1} of ${AUTO_RECONNECT_DELAYS_MS.length})…` : `Reconnecting automatically (attempt ${autoRetryIndex + 1} of ${AUTO_RECONNECT_DELAYS_MS.length})…`)
    : lastError ? lastError
    : null;
  const connecting = message === "Connecting…" || failure === "setup";
  const Icon = asleep ? (comingUp ? LoadingIcon : PauseCircle) : failure === "access" ? Lock : connecting ? LoadingIcon : Monitor;
  const barLabel = `${state === "connected" ? "Live" : state === "connecting" ? "Connecting" : "Disconnected"} · ${workspaceName || "Cloud desktop"}`;
  const barHint = driving
    ? `${driving.agent} is driving`
    : isInteractive
      ? focused
        ? "Focused · Keys go to desktop (Shift+Esc to pause)"
        : "Click to focus (Shift+Esc to pause)"
      : "Watch-only";
  const showCenteredReconnect = !asleep && (
    !online || (available && state === "disconnected" && failure !== "image" && failure !== "setup")
  );

  const onPaneKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && e.shiftKey && effectiveControl && !driving && interactive) {
      e.preventDefault();
      e.stopPropagation();
      setInteractive(false);
    }
  };

  return <div
    ref={rootRef}
    className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    data-testid="cloud-desktop"
    onKeyDownCapture={onPaneKeyDown}
    onDragEnter={handleDragEnter}
    onDragOver={handleDragOver}
    onDragLeave={handleDragLeave}
    onDrop={(event) => void handleDrop(event)}
  >
    {watchOnly && <div className="flex items-center gap-2 border-b border-hairline px-3 py-2 text-xs text-muted-foreground">
      <Eye className="size-3.5 shrink-0" aria-hidden />
      <span>You need edit access to use the cloud desktop</span>
    </div>}
    {available && !asleep && effectiveAgent && (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-hairline bg-veil-raised/60 px-3 py-1.5 text-xs" data-testid="cloud-desktop-agent">
        <span role="status" className={effectiveAgent.held ? "flex items-center gap-1.5 text-muted-foreground" : "flex items-center gap-1.5 rounded-md border border-accent/50 bg-accent/10 px-2 py-0.5 text-accent"}>
          <Sparkles className="size-3.5 shrink-0" aria-hidden />
          {effectiveAgent.held ? <span>You have control · {effectiveAgent.agent} waits</span>
            : <span><span className="font-medium">{effectiveAgent.agent} is driving</span>{effectiveAgent.tabTitle && <span className="text-muted-foreground"> · tab {effectiveAgent.tabTitle}</span>}</span>}
        </span>
        {driving?.action && <span className="shrink-0 text-accent" data-testid="cloud-desktop-agent-action">{driving.action} · action {driving.actions}</span>}
        {driving && <span className="min-w-0 flex-1 truncate text-muted-foreground" title={`Your clicks and keys are not sent while ${driving.agent} drives.`}>Your clicks and keys are not sent while {driving.agent} drives.</span>}
        {handError && <span role="alert" className="text-destructive">{handError}</span>}
        {effectiveControl && <Button size="xs" variant={effectiveAgent.held ? "outline" : "default"} className="ml-auto" disabled={handing}
          onClick={() => void hand(effectiveAgent.held ? "desktop.handBack" : "desktop.takeControl")}>{effectiveAgent.held ? "Hand back" : "Take control"}</Button>}
      </div>
    )}
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {showBar && (
        <VncView
          key={String(effectiveControl)}
          openChannel={open}
          control={visible && isInteractive}
          resizeSession={resizeSession}
          attempt={attempt}
          fitMode={fitMode}
          quality={effectiveQuality}
          onState={handleVncState}
          onError={(err) => setLastError((prev) => prev ?? (errorMessage(err) || null))}
          onFocusChange={setFocused}
          onDesktopSize={setDesktopSize}
          onClipboardFallback={handleClipboardFallback}
          actionsRef={vncActions}
          className="absolute inset-0"
        />
      )}
      {ringActive && (
        <div
          className="pointer-events-none absolute inset-0 ring-2 ring-inset ring-ring/45"
          data-testid="cloud-desktop-interactive-ring"
          aria-hidden
        />
      )}
      {dragOver && (
        <div
          data-testid="cloud-desktop-drop-overlay"
          className="pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-accent bg-background/85 p-4 text-center text-xs text-foreground backdrop-blur-xs"
        >
          <CloudUpload className="size-5 text-accent" aria-hidden />
          <p className="font-medium">Drop files to upload to workspace</p>
          <p className="text-muted-foreground">Up to {MAX_DROP_FILES} files, {formatBytes(MAX_DROP_FILE_BYTES)} each</p>
        </div>
      )}
      {noFirstFrame && (
        <div
          data-testid="cloud-desktop-no-frame"
          className="absolute right-3 top-3 z-20 flex items-center gap-2 rounded-md border border-hairline bg-popover/95 px-2.5 py-1.5 text-xs text-muted-foreground shadow-sm"
        >
          <span>Waiting for desktop frame…</span>
          <Button size="xs" variant="outline" onClick={reconnect}>Reconnect</Button>
        </div>
      )}
      {uploadNotice && (
        <div
          role={uploadNotice.error ? "alert" : "status"}
          data-testid="cloud-desktop-upload-notice"
          className={cn(
            "absolute bottom-3 right-3 z-20 rounded-md border px-2.5 py-1.5 text-xs shadow-sm",
            uploadNotice.error
              ? "border-destructive/30 bg-popover text-destructive"
              : "border-hairline bg-popover text-foreground",
          )}
        >
          {uploadNotice.text}
        </div>
      )}
      {statsOpen && showBar && (
        <div
          data-testid="cloud-desktop-stats-popover"
          data-toast-avoid=""
          className="absolute bottom-2 right-2 z-20 w-60 rounded-lg border border-hairline bg-popover/95 p-3 text-xs text-popover-foreground shadow-elevated backdrop-blur-xs"
        >
          <div className="mb-2 flex items-center justify-between border-b border-hairline pb-1.5">
            <span className="font-medium text-foreground">Desktop telemetry</span>
            <span className={cn("font-medium", health.tone)}>{health.label}</span>
          </div>
          <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-muted-foreground">
            <dt>Latency</dt>
            <dd className="text-right font-mono tabular-nums text-foreground">{metrics?.rttMs != null ? `${metrics.rttMs} ms` : "—"}</dd>
            <dt>Frame rate</dt>
            <dd className="text-right font-mono tabular-nums text-foreground">{metrics ? `${metrics.frameRate} fps` : "—"}</dd>
            <dt>Bandwidth</dt>
            <dd className="text-right font-mono tabular-nums text-foreground">{metrics ? `${metrics.kbpsIn}↓ / ${metrics.kbpsOut}↑ KB/s` : "—"}</dd>
            <dt>Resolution</dt>
            <dd className="text-right font-mono tabular-nums text-foreground">{desktopSize ? `${desktopSize.width}×${desktopSize.height}` : "1280×800"}</dd>
            <dt>Quality</dt>
            <dd className="text-right text-foreground">{qualityLabel(qualityMode, effectiveQuality)}</dd>
            <dt>Queue</dt>
            <dd className="text-right font-mono tabular-nums text-foreground">{metrics ? formatBytes(metrics.inFlightBytes + metrics.queuedBytes) : "0 B"}</dd>
            <dt>Reconnects</dt>
            <dd className="text-right font-mono tabular-nums text-foreground">{reconnectCount}</dd>
            {lastReconnectGapMs !== null && (
              <>
                <dt>Last gap</dt>
                <dd className="text-right font-mono tabular-nums text-foreground">{formatGapMs(lastReconnectGapMs)}</dd>
              </>
            )}
            <dt>Audio</dt>
            <dd className="text-right text-muted-foreground">Video only (RFB)</dd>
          </dl>
        </div>
      )}
      {keepLastFrameScrim ? (
        <div
          data-testid="cloud-desktop-reconnecting-scrim"
          className="absolute inset-0 z-10 flex items-center justify-center bg-background/55 p-4 backdrop-blur-[1px]"
        >
          <div className="flex max-w-sm flex-col items-center gap-2 rounded-lg border border-hairline bg-popover/95 px-4 py-3 text-center text-xs text-muted-foreground shadow-elevated">
            <Icon className="size-4" aria-hidden />
            <p role="status" className="font-medium text-foreground">{message}</p>
            {guidance && <p>{guidance}</p>}
            {showCenteredReconnect && (
              <Button size="xs" variant="outline" onClick={reconnect}>Reconnect</Button>
            )}
          </div>
        </div>
      ) : (asleep || !available || state !== "connected" || failure) && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-4 text-center text-sm text-muted-foreground">
          <Icon className="size-5" aria-hidden />
          <p role="status" className="font-medium text-foreground">{message}</p>
          {guidance && <p className="max-w-sm text-xs">{guidance}</p>}
          {asleep && onStartWorkspace && (
            <Button size="sm" variant="default" disabled={startingWorkspace} onClick={onStartWorkspace}>
              {startingWorkspace && <LoadingIcon className="size-3.5" aria-hidden />}
              <span>{comingUp ? (startingWorkspace ? "Trying again…" : "Try again") : startingWorkspace ? "Starting workspace…" : "Start workspace"}</span>
            </Button>
          )}
          {showCenteredReconnect &&
            <Button size="sm" variant="outline" onClick={reconnect}>Reconnect</Button>}
        </div>
      )}
    </div>
    {showBar && (
      <div
        data-testid="cloud-desktop-control-bar"
        data-toast-avoid=""
        className={cn(
          "relative flex shrink-0 items-center gap-x-2 gap-y-1 border-t border-hairline bg-card/80 text-xs",
          compact ? "flex-nowrap px-2.5 py-1.5" : "flex-wrap px-3 py-1.5",
        )}
      >
        <span
          data-testid="cloud-desktop-status-dot"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            state === "connected" ? "bg-add" : state === "connecting" ? "bg-info" : "bg-faint",
          )}
          aria-hidden
        />
        <div className="flex min-w-0 flex-1 items-center gap-1.5 truncate">
          <span className="shrink-0 font-medium text-foreground">{barLabel}</span>
          {!compact && <span className="min-w-0 truncate text-muted-foreground" title={barHint}>· {barHint}</span>}
        </div>
        <div className={cn("ml-auto flex shrink-0 items-center justify-end gap-1", !compact && "flex-wrap")}>
          {clipboardFallback && (
            <Button
              size="xs"
              variant="outline"
              data-testid="cloud-desktop-copy-fallback"
              title="Browser blocked background clipboard write — click to copy text from VM"
              onClick={() => void copyFallbackNow()}
            >
              <Copy className="size-3" aria-hidden />
              <span>Copy from VM</span>
            </Button>
          )}
          {!compact && (
            <>
              <Button
                size="xs"
                variant={statsOpen ? "outline" : "ghost"}
                aria-pressed={statsOpen}
                data-testid="cloud-desktop-stats-toggle"
                title="Show desktop latency, FPS, and bandwidth telemetry"
                onClick={() => setStatsOpen((openStats) => !openStats)}
              >
                <Activity className={cn("size-3", health.tone)} aria-hidden />
                <span className="font-mono tabular-nums">{metrics?.rttMs != null ? `${metrics.rttMs} ms` : "Stats"}</span>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                data-testid="cloud-desktop-fit-toggle"
                title={fitMode === "fit" ? "Scale: Fit (click for 1:1 pixels)" : "Scale: 1:1 pixels (click to Fit)"}
                onClick={() => setFitMode((mode) => (mode === "fit" ? "1:1" : "fit"))}
              >
                <span>{fitMode === "fit" ? "Fit" : "1:1"}</span>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                data-testid="cloud-desktop-quality-toggle"
                title={`Quality: ${qualityLabel(qualityMode, effectiveQuality)} (click to cycle Auto / Balanced / Low / Sharp)`}
                onClick={() => setQualityMode((mode) => QUALITY_CYCLE[(QUALITY_CYCLE.indexOf(mode) + 1) % QUALITY_CYCLE.length])}
              >
                <span>{qualityLabel(qualityMode, effectiveQuality)}</span>
              </Button>
              <Button
                size="xs"
                variant={resizeSession ? "outline" : "ghost"}
                aria-pressed={resizeSession}
                data-testid="cloud-desktop-autoresize-toggle"
                title={resizeSession ? "Auto-resize: On (click to disable)" : "Auto-resize: Off (click to match panel size)"}
                onClick={() => setAutoResizeOverride((prev) => !(prev ?? true))}
              >
                <span>Auto-resize</span>
              </Button>
            </>
          )}
          <WithTooltip label="Send screenshot to chat">
            <Button
              size="icon-xs"
              variant="ghost"
              data-testid="cloud-desktop-send-screenshot"
              disabled={state !== "connected" || sendingScreenshot}
              aria-label="Send screenshot to chat"
              onClick={() => {
                if (sendingScreenshot) return;
                setSendingScreenshot(true);
                void (async () => {
                  try {
                    const dataUrl = await vncActions.current?.captureScreenshot();
                    if (!dataUrl) {
                      showUploadNotice("The desktop has no picture to send yet. Try again in a moment.", true);
                      return;
                    }
                    const targetSessionId = sessionId ?? getSessions().selectedSessionId ?? "";
                    const sent = await sendBrowserScreenshotToComposer({
                      sessionId: targetSessionId,
                      tabId,
                      // The agent runs in the workspace, where a path on this computer means nothing.
                      attachOnly: true,
                      pageUrl: workspaceName ? `cloud-desktop://${workspaceName}` : "cloud-desktop://session",
                      pageTitle: workspaceName ? `Cloud Desktop (${workspaceName})` : "Cloud Desktop",
                      imageSrc: dataUrl,
                      fallbackSize: desktopSize ?? undefined,
                    });
                    if (!sent.tabId) showUploadNotice("Open a chat first, then send the screenshot to it.", true);
                  } catch {
                    showUploadNotice("The screenshot could not be sent to the chat.", true);
                  } finally {
                    setSendingScreenshot(false);
                  }
                })();
              }}
            >
              <Camera className="size-3" aria-hidden />
            </Button>
          </WithTooltip>
          {effectiveControl && !driving && (
            <>
              <Button
                size="xs"
                variant="ghost"
                data-testid="cloud-desktop-paste"
                disabled={state !== "connected" || !isInteractive}
                title="Paste clipboard into desktop"
                onClick={() => void pasteClipboard()}
              >
                <Clipboard className="size-3" aria-hidden />
                <span>{pasteHint ?? (pasted ? "Pasted" : "Paste")}</span>
              </Button>
              {!compact && (
                <Button
                  size="xs"
                  variant="ghost"
                  data-testid="cloud-desktop-cad"
                  disabled={state !== "connected" || !isInteractive}
                  aria-label="Send Ctrl+Alt+Del"
                  title="Send Ctrl+Alt+Del"
                  onClick={() => vncActions.current?.sendCtrlAltDel()}
                >
                  <Keyboard className="size-3" aria-hidden />
                  <span>Ctrl+Alt+Del</span>
                </Button>
              )}
              <Button
                size="xs"
                variant={interactive ? "outline" : "default"}
                aria-pressed={interactive}
                aria-label={interactive ? "Pause input" : "Interact"}
                title={interactive ? "Pause input (Shift+Esc)" : "Enable keyboard & mouse input"}
                data-testid="cloud-desktop-input-toggle"
                onClick={() => setInteractive((on) => !on)}
              >
                {interactive ? <Eye className="size-3" aria-hidden /> : <MousePointerClick className="size-3" aria-hidden />}
                <span>{compact ? (interactive ? "Pause" : "Interact") : (interactive ? "Pause input" : "Interact")}</span>
              </Button>
            </>
          )}
          {compact ? (
            <Button
              ref={displayTriggerRef}
              size="xs"
              variant={displayMenuOpen ? "outline" : "ghost"}
              aria-expanded={displayMenuOpen}
              data-testid="cloud-desktop-display-toggle"
              title="Display, quality, keyboard & connection controls"
              onClick={() => setDisplayMenuOpen((openMenu) => !openMenu)}
            >
              <SlidersHorizontal className="size-3" aria-hidden />
              <span>Display</span>
            </Button>
          ) : (
            <WithTooltip label="Reconnect cloud desktop">
              <Button
                size="icon-xs"
                variant="ghost"
                data-testid="cloud-desktop-reconnect-button"
                aria-label="Reconnect cloud desktop"
                onClick={reconnect}
              >
                <RefreshCw className="size-3" aria-hidden />
              </Button>
            </WithTooltip>
          )}
          {fullscreenSupported && (
            <WithTooltip label={isFullscreen ? "Exit fullscreen" : "Fullscreen desktop"}>
              <Button
                size="icon-xs"
                variant="ghost"
                data-testid="cloud-desktop-fullscreen-toggle"
                aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
                onClick={() => void toggleFullscreen()}
              >
                {isFullscreen ? <Minimize2 className="size-3" aria-hidden /> : <Maximize2 className="size-3" aria-hidden />}
              </Button>
            </WithTooltip>
          )}
          {onToggleExpand && (
            <Button
              size="xs"
              variant="ghost"
              aria-label={expanded ? "Side-by-side" : "Expand"}
              title={expanded ? "Return to side-by-side" : "Widen cloud desktop"}
              data-testid="cloud-desktop-expand-toggle"
              onClick={onToggleExpand}
            >
              <Columns2 className="size-3" aria-hidden />
              {!compact && <span>{expanded ? "Side-by-side" : "Expand"}</span>}
            </Button>
          )}
        </div>
        {compact && displayMenuOpen && (
          <div
            ref={displayMenuRef}
            data-testid="cloud-desktop-display-popover"
            data-toast-avoid=""
            className="absolute bottom-full right-2 z-20 mb-1.5 w-60 rounded-xl border border-hairline-strong bg-popover/95 p-2.5 text-xs shadow-elevated backdrop-blur-sm"
          >
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">Scale</span>
                <Button
                  size="xs"
                  variant="outline"
                  data-testid="cloud-desktop-fit-toggle"
                  onClick={() => setFitMode((mode) => (mode === "fit" ? "1:1" : "fit"))}
                >
                  {fitMode === "fit" ? "Fit to panel" : "1:1 pixels"}
                </Button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">Quality</span>
                <Button
                  size="xs"
                  variant="outline"
                  data-testid="cloud-desktop-quality-toggle"
                  onClick={() => setQualityMode((mode) => QUALITY_CYCLE[(QUALITY_CYCLE.indexOf(mode) + 1) % QUALITY_CYCLE.length])}
                >
                  {qualityLabel(qualityMode, effectiveQuality)}
                </Button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">Auto-resize</span>
                <Button
                  size="xs"
                  variant={resizeSession ? "default" : "outline"}
                  aria-pressed={resizeSession}
                  data-testid="cloud-desktop-autoresize-toggle"
                  onClick={() => setAutoResizeOverride((prev) => !(prev ?? true))}
                >
                  {resizeSession ? "On" : "Off"}
                </Button>
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-hairline pt-2">
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  <Activity className={cn("size-3", health.tone)} aria-hidden />
                  <span>{health.label}{metrics?.rttMs != null ? ` · ${metrics.rttMs} ms` : ""}</span>
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  data-testid="cloud-desktop-stats-toggle"
                  onClick={() => {
                    setStatsOpen((openStats) => !openStats);
                    setDisplayMenuOpen(false);
                  }}
                >
                  {statsOpen ? "Hide stats" : "Details"}
                </Button>
              </div>
              <div className="flex items-center gap-1.5 border-t border-hairline pt-2">
                {effectiveControl && !driving && (
                  <Button
                    size="xs"
                    variant="secondary"
                    className="flex-1"
                    data-testid="cloud-desktop-cad"
                    disabled={state !== "connected" || !isInteractive}
                    aria-label="Send Ctrl+Alt+Del"
                    onClick={() => {
                      vncActions.current?.sendCtrlAltDel();
                      setDisplayMenuOpen(false);
                    }}
                  >
                    <Keyboard className="size-3" aria-hidden />
                    <span>Ctrl+Alt+Del</span>
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="secondary"
                  className="flex-1"
                  data-testid="cloud-desktop-reconnect-button"
                  aria-label="Reconnect cloud desktop"
                  onClick={() => {
                    reconnect();
                    setDisplayMenuOpen(false);
                  }}
                >
                  <RefreshCw className="size-3" aria-hidden />
                  <span>Reconnect</span>
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    )}
  </div>;
}
