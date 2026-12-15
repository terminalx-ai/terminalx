import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Clipboard, Eye, Info, Keyboard, Loader2, Lock, Maximize2, Minimize2, Monitor, MousePointerClick, PauseCircle, RefreshCw, Sparkles } from "@/icons";
import { VncView, type VncActions, type VncFitMode, type VncQuality, type VncState } from "@/components/computer/VncView";
import { errorMessage } from "@/lib/api";
import { applyCloudDesktopAgentResult, type CloudDesktopAgent } from "@/lib/cloudBrowser";
import { CloudDesktopChannel } from "@/lib/cloudDesktopChannel";
import { cn } from "@/lib/cn";
import type { CloudSessionModel } from "@/lib/cloudSession";

const SETUP_RETRY_MS = 10_000;
const BACKPRESSURE_RETRY_MS = 250;

type FailureKind = "image" | "setup" | "access" | "chrome" | "start" | null;

export function CloudDesktopPane({
  client,
  asleep,
  control,
  visible = true,
  agent = null,
  workspaceName,
  expanded = false,
  onToggleExpand,
  compact = false,
  onReconnect,
}: {
  client: CloudSessionModel["client"];
  asleep: boolean;
  control: boolean;
  visible?: boolean;
  /** An agent driving the desktop's browser (PRO-209): local input is not sent meanwhile. */
  agent?: CloudDesktopAgent | null;
  workspaceName?: string;
  expanded?: boolean;
  onToggleExpand?: () => void;
  compact?: boolean;
  onReconnect: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [, setConnTick] = useState(0);
  const [state, setState] = useState<VncState>("connecting");
  const [interactive, setInteractive] = useState(true);
  const [focused, setFocused] = useState(false);
  const [fitMode, setFitMode] = useState<VncFitMode>("fit");
  const [quality, setQuality] = useState<VncQuality>("sharp");
  const [pasted, setPasted] = useState(false);
  const [watchFallback, setWatchFallback] = useState<typeof client>(null);
  const effectiveControl = control && watchFallback !== client;
  const [failure, setFailure] = useState<FailureKind>(null);
  const [handing, setHanding] = useState(false);
  const [handError, setHandError] = useState<string | null>(null);
  const [localAgent, setLocalAgent] = useState<{ base: CloudDesktopAgent | null; override: CloudDesktopAgent | null } | null>(null);
  const vncActions = useRef<VncActions | null>(null);
  const backpressureRetried = useRef(false);
  const backpressureTimer = useRef<number | null>(null);
  const pastedTimer = useRef<number | null>(null);
  const asleepRef = useRef(asleep);
  asleepRef.current = asleep;

  const clearBackpressureTimer = useCallback(() => {
    if (backpressureTimer.current !== null) {
      window.clearTimeout(backpressureTimer.current);
      backpressureTimer.current = null;
    }
  }, []);

  useEffect(() => () => {
    clearBackpressureTimer();
    if (pastedTimer.current !== null) window.clearTimeout(pastedTimer.current);
  }, [clearBackpressureTimer]);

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
        backpressureRetried.current = false;
        setWatchFallback(null);
        setFailure(null);
        setState("connecting");
        setAttempt((previous) => previous + 1);
      }
    });
  }, [client, clearBackpressureTimer]);

  const handleVncState = useCallback((next: VncState) => {
    if (next === "connected") {
      backpressureRetried.current = false;
      clearBackpressureTimer();
    } else {
      setFocused(false);
    }
    setState(next);
  }, [clearBackpressureTimer]);

  const open = useCallback(() => new CloudDesktopChannel(client!, effectiveControl, (error) => {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (code === "backpressure" && !backpressureRetried.current) {
      backpressureRetried.current = true;
      setState("connecting");
      clearBackpressureTimer();
      backpressureTimer.current = window.setTimeout(() => {
        backpressureTimer.current = null;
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
    setState("disconnected");
  }), [client, effectiveControl, clearBackpressureTimer]);

  const online = client?.connection.state === "connected";
  const available = online && client?.hasCapability("cloud-desktop/1");
  const reconnect = () => {
    clearBackpressureTimer();
    backpressureRetried.current = false;
    setWatchFallback(null);
    setFailure(null);
    setState("connecting");
    setAttempt((previous) => previous + 1);
    if (!online) onReconnect();
  };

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
    if (typeof navigator === "undefined" || typeof navigator.clipboard?.readText !== "function") return;
    try {
      const text = await navigator.clipboard.readText();
      if (!text) return;
      vncActions.current.pasteText(text);
      vncActions.current.focus();
      setPasted(true);
      if (pastedTimer.current !== null) window.clearTimeout(pastedTimer.current);
      pastedTimer.current = window.setTimeout(() => {
        pastedTimer.current = null;
        setPasted(false);
      }, 1500);
    } catch {
      // Clipboard read may be denied by the host environment.
    }
  };

  const driving = available && !asleep && effectiveAgent && !effectiveAgent.held ? effectiveAgent : null;
  const showBar = available && !asleep && !failure;
  const isInteractive = effectiveControl && !driving && interactive;
  const ringActive = showBar && state === "connected" && isInteractive && focused;

  useEffect(() => {
    if (!showBar || state !== "connected" || !isInteractive) setFocused(false);
  }, [showBar, state, isInteractive]);

  const message = asleep ? "Workspace stopped"
    : failure === "image" ? "Not available in this workspace image."
    : failure === "setup" ? "Setting up the cloud desktop…"
    : failure === "chrome" ? "Chrome could not start in this workspace image."
    : failure === "start" ? "Could not start the cloud desktop."
    : failure === "access" ? "Cloud desktop access is unavailable."
    : online && !available ? "Cloud desktop is unavailable in this runtime."
    : !online || state === "disconnected" ? "Disconnected"
    : "Connecting…";
  const guidance = asleep ? null
    : failure === "setup" ? "This workspace is installing Chrome and the desktop. It can take a few minutes; the desktop opens when it is ready."
    : failure === "image" ? "This workspace image does not include the Linux desktop packages. Switch to an image with desktop support or rebuild the workspace."
    : failure === "chrome" ? "Chrome could not launch inside this workspace. Reconnect to restart the desktop session."
    : failure === "start" ? "The desktop session failed to start. Reconnect to try again, or restart the workspace if this continues."
    : failure === "access" ? "Ask a workspace manager for access to view or control the cloud desktop."
    : online && !available ? "Enable Cloud Desktop for this workspace or update the workspace runtime to use the live desktop."
    : null;
  const connecting = message === "Connecting…" || failure === "setup";
  const Icon = asleep ? PauseCircle : failure === "access" ? Lock : connecting ? Loader2 : Monitor;
  const barLabel = `${state === "connected" ? "Live" : state === "connecting" ? "Connecting" : "Disconnected"} · ${workspaceName || "Cloud desktop"}`;
  const barHint = driving
    ? `${driving.agent} is driving`
    : isInteractive
      ? focused
        ? "Focused · Keys go to desktop"
        : "Click to focus"
      : "Watch-only";
  const showCenteredReconnect = !asleep && (
    !online || (available && state === "disconnected" && failure !== "image" && failure !== "setup")
  );

  return <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-testid="cloud-desktop">
    {watchOnly && <div className="flex items-center gap-2 border-b border-hairline px-3 py-2 text-xs text-muted-foreground">
      <Eye className="size-3.5 shrink-0" aria-hidden />
      <span>You need edit access to use the cloud desktop</span>
    </div>}
    {available && !asleep && effectiveAgent && <div className="flex flex-wrap items-center gap-2 border-b border-hairline px-3 py-1.5 text-xs" data-testid="cloud-desktop-agent">
      <span role="status" className={effectiveAgent.held ? "flex items-center gap-1.5 text-muted-foreground" : "flex items-center gap-1.5 rounded-md border border-accent/50 bg-accent/10 px-2 py-0.5 text-accent"}>
        <Sparkles className="size-3.5 shrink-0" aria-hidden />
        {effectiveAgent.held ? <span>You have control · {effectiveAgent.agent} waits</span>
          : <span><span className="font-medium">{effectiveAgent.agent} is driving</span>{effectiveAgent.tabTitle && <span className="text-muted-foreground"> · tab {effectiveAgent.tabTitle}</span>}</span>}
      </span>
      {handError && <span role="alert" className="text-destructive">{handError}</span>}
      {effectiveControl && <Button size="xs" variant={effectiveAgent.held ? "outline" : "default"} className="ml-auto" disabled={handing}
        onClick={() => void hand(effectiveAgent.held ? "desktop.handBack" : "desktop.takeControl")}>{effectiveAgent.held ? "Hand back" : "Take control"}</Button>}
    </div>}
    {driving && <div className="flex flex-wrap items-center gap-2 border-b border-hairline bg-veil-raised px-3 py-1.5 text-xs text-muted-foreground">
      <Info className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">Your clicks and keys are not sent while {driving.agent} drives. Take control to stop it; it waits until you hand the desktop back.</span>
      {driving.action && <span className="shrink-0 text-accent" data-testid="cloud-desktop-agent-action">{driving.action} · action {driving.actions}</span>}
    </div>}
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {showBar && (
        <VncView
          key={String(effectiveControl)}
          openChannel={open}
          control={visible && isInteractive}
          attempt={attempt}
          fitMode={fitMode}
          quality={quality}
          onState={handleVncState}
          onFocusChange={setFocused}
          actionsRef={vncActions}
          className="min-h-0 flex-1"
        />
      )}
      {ringActive && (
        <div
          className="pointer-events-none absolute inset-0 ring-2 ring-inset ring-ring/45"
          data-testid="cloud-desktop-interactive-ring"
          aria-hidden
        />
      )}
      {(asleep || !available || state !== "connected" || failure) &&
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-4 text-center text-sm text-muted-foreground">
          <Icon className={`size-5 ${connecting ? "animate-spin" : ""}`} aria-hidden />
          <p role="status" className="font-medium text-foreground">{message}</p>
          {guidance && <p className="max-w-sm text-xs">{guidance}</p>}
          {showCenteredReconnect &&
            <Button size="sm" variant="outline" onClick={reconnect}>Reconnect</Button>}
        </div>}
    </div>
    {showBar && (
      <div
        data-testid="cloud-desktop-control-bar"
        className={cn(
          "flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-hairline bg-card/80 text-xs",
          compact ? "px-2.5 py-1.5" : "px-3 py-1.5",
        )}
      >
        <span
          data-testid="cloud-desktop-status-dot"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            state === "connected" ? "bg-add" : state === "connecting" ? "bg-info animate-pulse" : "bg-faint",
          )}
          aria-hidden
        />
        <div className="flex min-w-0 flex-1 items-center gap-1.5 truncate">
          <span className="shrink-0 font-medium text-foreground">{barLabel}</span>
          <span className="min-w-0 truncate text-muted-foreground" title={barHint}>· {barHint}</span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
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
            title={quality === "sharp" ? "Quality: Sharp (click for Balanced)" : "Quality: Balanced (click for Sharp)"}
            onClick={() => setQuality((mode) => (mode === "sharp" ? "balanced" : "sharp"))}
          >
            <span>{quality === "sharp" ? "Sharp" : "Balanced"}</span>
          </Button>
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
                <span>{pasted ? "Pasted" : "Paste"}</span>
              </Button>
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
                <span>{compact ? "CAD" : "Ctrl+Alt+Del"}</span>
              </Button>
              <Button
                size="xs"
                variant={interactive ? "outline" : "default"}
                aria-pressed={interactive}
                data-testid="cloud-desktop-input-toggle"
                onClick={() => setInteractive((on) => !on)}
              >
                {interactive ? <Eye className="size-3" aria-hidden /> : <MousePointerClick className="size-3" aria-hidden />}
                <span>{interactive ? "Pause input" : "Interact"}</span>
              </Button>
            </>
          )}
          <Button
            size="icon-xs"
            variant="ghost"
            data-testid="cloud-desktop-reconnect-toolbar"
            aria-label="Reconnect desktop"
            title="Reconnect desktop"
            onClick={reconnect}
          >
            <RefreshCw className="size-3" aria-hidden />
          </Button>
          {onToggleExpand && (
            <Button
              size="xs"
              variant="ghost"
              data-testid="cloud-desktop-expand-toggle"
              onClick={onToggleExpand}
            >
              {expanded ? <Minimize2 className="size-3" aria-hidden /> : <Maximize2 className="size-3" aria-hidden />}
              <span>{expanded ? "Side-by-side" : "Expand"}</span>
            </Button>
          )}
        </div>
      </div>
    )}
  </div>;
}
