import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { Eye, Info, Lock, Maximize2, Minimize2, Monitor, MousePointerClick, PauseCircle, RefreshCw, Sparkles } from "@/icons";
import { LoadingIcon } from "@/components/ui/StatusPinwheel";
import { VncView, type VncState } from "@/components/computer/VncView";
import { CloudDesktopChannel } from "@/lib/cloudDesktopChannel";
import { cn } from "@/lib/cn";
import type { CloudSessionModel } from "@/lib/cloudSession";
import type { CloudDesktopAgent } from "@/lib/cloudBrowser";

const SETUP_RETRY_MS = 10_000;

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
  const [state, setState] = useState<VncState>("connecting");
  const [interactive, setInteractive] = useState(true);
  const [watchFallback, setWatchFallback] = useState<typeof client>(null);
  const effectiveControl = control && watchFallback !== client;
  const [failure, setFailure] = useState<"image" | "setup" | "access" | "chrome" | null>(null);

  // Clear stale failure/fallback state whenever the workspace RPC client changes.
  useEffect(() => {
    setFailure(null);
    setWatchFallback(null);
  }, [client]);
  const open = useCallback(() => new CloudDesktopChannel(client!, effectiveControl, (error) => {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (code === "cloud_desktop_image_unavailable") setFailure("image");
    if (code === "cloud_desktop_setting_up") setFailure("setup");
    if (code === "cloud_desktop_chrome_start_failed") setFailure("chrome");
    if (code === "forbidden") {
      if (effectiveControl) {
        setWatchFallback(client);
        setState("connecting");
        return;
      }
      setFailure("access");
    }
    setState("disconnected");
  }), [client, effectiveControl]);

  const online = client?.connection.state === "connected";
  const available = online && client?.hasCapability("cloud-desktop/1");
  const reconnect = () => {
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

  const watchOnly = available && !effectiveControl;
  const [handing, setHanding] = useState(false);
  // Take control pauses the agent; it waits until the desktop is handed back.
  const hand = async (method: "desktop.takeControl" | "desktop.handBack") => {
    if (!client) return;
    setHanding(true);
    try { await client.call(method, {}); } catch { /* the next desktop.agent says where it stands */ } finally { setHanding(false); }
  };
  const driving = available && !asleep && agent && !agent.held ? agent : null;
  const showBar = available && !asleep && !failure;
  const isInteractive = effectiveControl && !driving && interactive;
  const message = asleep ? "Workspace stopped" : failure === "image" ? "Not available in this workspace image."
    : failure === "setup" ? "Setting up the cloud desktop…"
    : failure === "chrome" ? "Chrome could not start in this workspace image."
    : failure === "access" ? "Cloud desktop access is unavailable." : online && !available ? "Cloud desktop is unavailable in this runtime."
    : !online || state === "disconnected" ? "Disconnected" : "Connecting…";
  const connecting = message === "Connecting…" || failure === "setup";
  const Icon = asleep ? PauseCircle : failure === "access" ? Lock : connecting ? LoadingIcon : Monitor;
  const barLabel = `${state === "connected" ? "Live" : state === "connecting" ? "Connecting" : "Disconnected"} · ${workspaceName || "Cloud desktop"}`;
  const barHint = driving
    ? `${driving.agent} is driving`
    : isInteractive
      ? "Click or type to interact with Chrome & desktop apps (Shift+Esc to pause)"
      : "Watch-only";

  const onPaneKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && e.shiftKey && effectiveControl && !driving && interactive) {
      e.preventDefault();
      e.stopPropagation();
      setInteractive(false);
    }
  };

  return <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-testid="cloud-desktop" onKeyDown={onPaneKeyDown}>
    {watchOnly && <div className="flex items-center gap-2 border-b border-hairline px-3 py-2 text-xs text-muted-foreground">
      <Eye className="size-3.5 shrink-0" aria-hidden />
      <span>You need edit access to use the cloud desktop</span>
    </div>}
    {available && !asleep && agent && <div className="flex flex-wrap items-center gap-2 border-b border-hairline px-3 py-1.5 text-xs" data-testid="cloud-desktop-agent">
      <span role="status" className={agent.held ? "flex items-center gap-1.5 text-muted-foreground" : "flex items-center gap-1.5 rounded-md border border-accent/50 bg-accent/10 px-2 py-0.5 text-accent"}>
        <Sparkles className="size-3.5 shrink-0" aria-hidden />
        {agent.held ? <span>You have control · {agent.agent} waits</span>
          : <span><span className="font-medium">{agent.agent} is driving</span>{agent.tabTitle && <span className="text-muted-foreground"> · tab {agent.tabTitle}</span>}</span>}
      </span>
      {effectiveControl && <Button size="xs" variant={agent.held ? "outline" : "default"} className="ml-auto" disabled={handing}
        onClick={() => void hand(agent.held ? "desktop.handBack" : "desktop.takeControl")}>{agent.held ? "Hand back" : "Take control"}</Button>}
    </div>}
    {driving && <div className="flex flex-wrap items-center gap-2 border-b border-hairline bg-veil-raised px-3 py-1.5 text-xs text-muted-foreground">
      <Info className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">Your clicks and keys are not sent while {driving.agent} drives. Take control to stop it; it waits until you hand the desktop back.</span>
      {driving.action && <span className="shrink-0 text-accent" data-testid="cloud-desktop-agent-action">{driving.action} · action {driving.actions}</span>}
    </div>}
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {showBar && <VncView key={String(effectiveControl)} openChannel={open} control={visible && isInteractive} resizeSession={expanded} attempt={attempt} onState={setState}
        className="min-h-0 flex-1" />}
      {showBar && state === "connected" && isInteractive && (
        <div
          className="pointer-events-none absolute inset-0 ring-2 ring-inset ring-ring/45"
          data-testid="cloud-desktop-interactive-ring"
          aria-hidden
        />
      )}
      {(asleep || !available || state !== "connected" || failure) &&
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-4 text-center text-sm text-muted-foreground">
          <Icon className="size-5" aria-hidden />
          <p role="status" className="font-medium text-foreground">{message}</p>
          {failure === "setup" && !asleep && <p className="max-w-sm text-xs">This workspace is installing Chrome and the desktop. It can take a few minutes; the desktop opens when it is ready.</p>}
          {!showBar && !asleep && (!online || (available && state === "disconnected" && failure !== "image" && failure !== "setup")) &&
            <Button size="sm" variant="outline" onClick={reconnect}>Reconnect</Button>}
        </div>}
    </div>
    {showBar && (
      <div
        data-testid="cloud-desktop-control-bar"
        className={cn(
          "flex shrink-0 items-center gap-2 border-t border-hairline bg-card/80 text-xs",
          compact ? "px-2.5 py-1.5" : "px-3 py-1.5",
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
          <span className="min-w-0 truncate text-muted-foreground" title={barHint}>· {barHint}</span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {effectiveControl && !driving && (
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
              <span>{interactive ? "Pause input" : "Interact"}</span>
            </Button>
          )}
          <Button
            size={state === "disconnected" ? "xs" : "icon-xs"}
            variant={state === "disconnected" ? "outline" : "ghost"}
            aria-label={state === "disconnected" ? undefined : "Reconnect cloud desktop"}
            title="Reconnect cloud desktop"
            data-testid="cloud-desktop-reconnect-button"
            onClick={reconnect}
          >
            <RefreshCw className="size-3" aria-hidden />
            {state === "disconnected" && <span>Reconnect</span>}
          </Button>
          {onToggleExpand && (
            <Button
              size="xs"
              variant="ghost"
              aria-label={expanded ? "Side-by-side" : "Expand"}
              title={expanded ? "Return to side-by-side" : "Expand cloud desktop"}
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
