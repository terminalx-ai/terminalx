import { basename } from "@/lib/paths";
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import {
  ArrowLeft,
  Camera,
  Circle,
  ExternalLink,
  Moon,
  PanelRight,
  PictureInPicture2,
  Power,
  RotateCw,
  Square,
  Sun,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import {
  captureSimulatorScreenshot,
  lastSimulatorFrame,
  runSimulatorAction,
  sendSimulatorInput,
  simulatorDeviceKey,
  subscribeSimulatorFrames,
  useSimulator,
  watchSimulatorStream,
  type FloatingSimulatorTarget,
} from "@/lib/simulator";
import { SimulatorWheelController } from "./simulatorWheel";

const DRAG_THRESHOLD_PX = 8;

export interface SimulatorScreenProps {
  target: FloatingSimulatorTarget;
  /** Compact floating mode hides chrome until hover; panel mode shows clean integrated chrome. */
  variant?: "floating" | "panel";
  onFloat?: () => void;
  onDock?: () => void;
  onClose?: () => void;
  onPowerOff?: () => void;
  className?: string;
}

/**
 * Live interactive iOS Simulator / Android Emulator viewport.
 * Draws incoming frames directly onto an <img> ref to avoid React reconciliation overhead.
 */
export function SimulatorScreen({
  target,
  variant = "floating",
  onFloat,
  onDock,
  onClose,
  onPowerOff,
  className,
}: SimulatorScreenProps) {
  const store = useSimulator();
  const key = simulatorDeviceKey(target.platform, target.deviceId);
  const streamState = store.streams[key];
  const imgRef = useRef<HTMLImageElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [hasFrame, setHasFrame] = useState(() => Boolean(lastSimulatorFrame(key)));
  const [darkMode, setDarkMode] = useState(true);
  const [urlOpen, setUrlOpen] = useState(false);
  const [urlDraft, setUrlDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const [tapRipple, setTapRipple] = useState<{ x: number; y: number; id: number } | null>(null);
  const pointerDown = useRef<{
    id: number;
    clientX: number;
    clientY: number;
    nx: number;
    ny: number;
    startedAt: number;
  } | null>(null);

  useEffect(() => {
    setHasFrame(Boolean(lastSimulatorFrame(key)));
    const stopStream = watchSimulatorStream(target.platform, target.deviceId);
    const stopFrames = subscribeSimulatorFrames(key, (frame) => {
      const img = imgRef.current;
      if (img) {
        img.src = `data:${frame.mime};base64,${frame.data}`;
      }
      setHasFrame(true);
    });
    return () => {
      stopFrames();
      stopStream();
    };
  }, [key, target.platform, target.deviceId]);

  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(null), 2600);
    return () => window.clearTimeout(id);
  }, [notice]);

  useEffect(() => {
    if (!inputError) return;
    const id = window.setTimeout(() => setInputError(null), 4000);
    return () => window.clearTimeout(id);
  }, [inputError]);

  useEffect(() => {
    if (!tapRipple) return;
    const id = window.setTimeout(() => setTapRipple(null), 320);
    return () => window.clearTimeout(id);
  }, [tapRipple]);

  const aspect =
    streamState?.width && streamState?.height
      ? streamState.width / streamState.height
      : target.platform === "ios"
        ? 9 / 19.5
        : 9 / 20;

  const normalizePoint = (clientX: number, clientY: number) => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0.5, y: 0.5 };
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    };
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // Prevent WKWebView's subsequent mousedown default focus logic from reverting
    // focus back to the editable chat composer, and keep events isolated from chat.
    e.preventDefault();
    e.stopPropagation();
    surfaceRef.current?.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const { x, y } = normalizePoint(e.clientX, e.clientY);
    pointerDown.current = {
      id: e.pointerId,
      clientX: e.clientX,
      clientY: e.clientY,
      nx: x,
      ny: y,
      startedAt: performance.now(),
    };
  };

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const start = pointerDown.current;
    if (!start || start.id !== e.pointerId) return;
    e.preventDefault();
    e.stopPropagation();
    pointerDown.current = null;
    const dist = Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY);
    const end = normalizePoint(e.clientX, e.clientY);
    setInputError(null);
    if (dist <= DRAG_THRESHOLD_PX) {
      setTapRipple({ x: end.x, y: end.y, id: Date.now() });
      void sendSimulatorInput(target.platform, target.deviceId, {
        kind: "tap",
        x: end.x,
        y: end.y,
      }).catch((err) => setInputError(String(err)));
    } else {
      const durationMs = Math.max(90, Math.min(1000, Math.round(performance.now() - start.startedAt)));
      void sendSimulatorInput(target.platform, target.deviceId, {
        kind: "swipe",
        x1: start.nx,
        y1: start.ny,
        x2: end.x,
        y2: end.y,
        durationMs,
      }).catch((err) => setInputError(String(err)));
    }
  };

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const controller = new SimulatorWheelController({
      onSwipe: (swipe) =>
        sendSimulatorInput(target.platform, target.deviceId, {
          kind: "swipe",
          x1: swipe.x1,
          y1: swipe.y1,
          x2: swipe.x2,
          y2: swipe.y2,
          durationMs: swipe.durationMs,
        }).catch(() => {}),
    });
    const onWheel = (e: globalThis.WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = surface.getBoundingClientRect();
      const anchorX = rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0.5;
      const anchorY = rect.height > 0 ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) : 0.5;
      controller.onWheel({
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        deltaMode: e.deltaMode,
        anchorX,
        anchorY,
      });
    };
    surface.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      surface.removeEventListener("wheel", onWheel);
      controller.dispose();
    };
  }, [target.platform, target.deviceId]);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void sendSimulatorInput(target.platform, target.deviceId, { kind: "button", button: "enter" }).catch(() => {});
    } else if (e.key === "Backspace") {
      e.preventDefault();
      void sendSimulatorInput(target.platform, target.deviceId, { kind: "button", button: "backspace" }).catch(() => {});
    } else if (e.key.length === 1) {
      e.preventDefault();
      void sendSimulatorInput(target.platform, target.deviceId, { kind: "type", text: e.key }).catch(() => {});
    }
  };

  const pressButton = (button: string) => {
    setInputError(null);
    void sendSimulatorInput(target.platform, target.deviceId, { kind: "button", button }).catch((err) =>
      setInputError(String(err)),
    );
  };

  const handleRotate = () => {
    setInputError(null);
    void sendSimulatorInput(target.platform, target.deviceId, { kind: "rotate" }).catch((err) =>
      setInputError(String(err)),
    );
  };

  const handleToggleAppearance = () => {
    const next = !darkMode;
    setDarkMode(next);
    void runSimulatorAction(target.platform, target.deviceId, {
      kind: "appearance",
      mode: next ? "dark" : "light",
    }).catch((err) => setInputError(String(err)));
  };

  const handleScreenshot = () => {
    void captureSimulatorScreenshot(target.platform, target.deviceId)
      .then((res) => setNotice(`Saved ${basename(res.path)}`))
      .catch((err) => setInputError(String(err)));
  };

  const handleOpenUrl = () => {
    const url = urlDraft.trim();
    if (!url) return;
    setUrlOpen(false);
    setUrlDraft("");
    void runSimulatorAction(target.platform, target.deviceId, { kind: "openUrl", url })
      .then(() => setNotice("Opened URL"))
      .catch((err) => setInputError(String(err)));
  };

  const isConnecting = !hasFrame && streamState?.state !== "error";

  const bezel = (
    <div
      data-testid={`simulator-bezel-${target.deviceId}`}
      className={cn(
        "relative flex flex-col overflow-hidden bg-black",
        variant === "floating"
          ? "w-full rounded-[26px] border border-white/15 shadow-[0_20px_50px_rgba(0,0,0,0.65)]"
          : "rounded-[24px] border border-hairline shadow-lg",
      )}
      style={
        variant === "panel"
          ? { aspectRatio: String(aspect), width: `min(100cqw, calc(100cqh * ${aspect}))` }
          : { aspectRatio: String(aspect) }
      }
    >
      {/* Interactive screen surface (100% unobstructed from top to bottom) */}
      <div
        ref={surfaceRef}
        tabIndex={0}
        role="application"
        aria-label={`${target.name} (${target.platform}) live screen`}
        onMouseDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          surfaceRef.current?.focus({ preventScroll: true });
        }}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => {
          pointerDown.current = null;
        }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
        className="relative h-full w-full cursor-pointer overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60"
      >
        <img
          ref={imgRef}
          alt={`${target.name} live display`}
          draggable={false}
          className={cn(
            "pointer-events-none h-full w-full object-contain transition-opacity duration-150",
            hasFrame ? "opacity-100" : "opacity-0",
          )}
        />

        {tapRipple && (
          <span
            key={tapRipple.id}
            style={{ left: `${tapRipple.x * 100}%`, top: `${tapRipple.y * 100}%` }}
            className="pointer-events-none absolute -ml-3 -mt-3 size-6 animate-ping rounded-[8px] border border-white/80 bg-white/30"
          />
        )}

        {isConnecting && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/90 px-4 text-center text-support text-muted-foreground">
            <ProcessingMark decorative className="size-5" />
            <span className="font-medium text-foreground/90">{target.name}</span>
            <span className="text-support text-muted-foreground">Connecting live display…</span>
          </div>
        )}

        {streamState?.state === "error" && !hasFrame && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/95 px-4 text-center text-body text-destructive">
            <span className="font-medium">{target.name}</span>
            <span className="text-support text-muted-foreground">{streamState.message ?? "Display unavailable"}</span>
          </div>
        )}
      </div>

      {/* Inline URL / deep-link launcher */}
      {urlOpen && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleOpenUrl();
          }}
          className="absolute inset-x-2 top-2 z-30 flex items-center gap-1 rounded-lg border border-white/15 bg-black/92 p-1.5 shadow-xl backdrop-blur-md"
        >
          <input
            type="text"
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="https://... or myapp://..."
            autoFocus
            className="min-w-0 flex-1 bg-transparent px-1.5 text-body text-white placeholder:text-white/45 focus:outline-none"
          />
          <button
            type="submit"
            className="rounded bg-white/15 px-2 py-0.5 text-body font-medium text-white hover:bg-white/25"
          >
            Go
          </button>
          <button
            type="button"
            onClick={() => setUrlOpen(false)}
            className="grid size-5 place-items-center rounded text-white/70 hover:text-white"
          >
            <X className="size-3" />
          </button>
        </form>
      )}

      {/* Status / error toast inside screen */}
      {(notice || inputError) && (
        <div
          role={inputError ? "alert" : "status"}
          className={cn(
            "pointer-events-none absolute inset-x-2.5 bottom-3 z-30 truncate rounded-md px-2 py-1 text-center text-body backdrop-blur-md",
            inputError ? "bg-destructive/90 text-white" : "bg-black/80 text-white/95",
          )}
        >
          {inputError ?? notice}
        </div>
      )}
    </div>
  );

  return (
    <div
      data-testid={`simulator-screen-${target.deviceId}`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className={cn(
        "group/sim relative flex flex-col items-center select-none",
        className,
      )}
    >
      {/* Top chrome bar positioned ABOVE the phone bezel on the y-axis so it
          never overlays or blocks touches on the top of the interactive screen */}
      <div
        data-testid={`simulator-top-bar-${target.deviceId}`}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        className="mb-1.5 flex w-full shrink-0 items-center gap-1 rounded-[6px] border border-white/15 bg-black/85 px-2.5 py-0.5 text-body text-white shadow-lg backdrop-blur-md"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {streamState?.state === "live" || streamState?.state === "error" ? <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              streamState.state === "live"
                ? streamState.idle
                  ? "bg-add/60"
                  : "bg-add"
                : "bg-destructive",
            )}
            title={
              streamState.state === "live"
                ? streamState.idle
                  ? "Idle (low-CPU standby)"
                  : "Live"
                : streamState.state
            }
          /> : <ProcessingMark tone="current" label={streamState?.state ?? "Connecting"} className="-m-[3px] size-3" />}
          <span className="truncate font-medium text-white/95" title={target.name}>
            {target.name}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {variant === "floating" && onDock && (
            <WithTooltip label="Open in right panel">
              <button
                type="button"
                onClick={onDock}
                aria-label="Open in right panel"
                className="grid size-6 place-items-center rounded-[8px] text-white/80 hover:bg-white/15 hover:text-white"
              >
                <PanelRight className="size-3.5" />
              </button>
            </WithTooltip>
          )}
          {variant === "panel" && onFloat && (
            <button
              type="button"
              onClick={onFloat}
              title="Float bottom-right"
              aria-label="Float bottom-right"
              className="grid size-6 place-items-center rounded-[8px] text-white/80 hover:bg-white/15 hover:text-white"
            >
              <PictureInPicture2 className="size-3.5" />
            </button>
          )}
          {onPowerOff && (
            <button
              type="button"
              onClick={onPowerOff}
              title="Power off simulator"
              aria-label="Power off simulator"
              className="grid size-6 place-items-center rounded-[8px] text-white/80 hover:bg-destructive/80 hover:text-white"
            >
              <Power className="size-3.5" />
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title="Hide simulator"
              aria-label="Hide simulator"
              className="grid size-6 place-items-center rounded-[8px] text-white/80 hover:bg-white/15 hover:text-white"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {variant === "panel" ? (
        <div
          className="flex min-h-0 w-full flex-1 items-center justify-center"
          style={{ containerType: "size" }}
        >
          {bezel}
        </div>
      ) : (
        bezel
      )}

      {/* Slim hover-only quick-controls pill BELOW the phone bezel so 100% of the
          screen (including iOS/Android bottom tab bars) stays unobstructed for touch */}
      <div
        className={cn(
          "mt-1.5 flex shrink-0 items-center justify-center transition-opacity duration-150",
          "opacity-0 group-hover/sim:opacity-100",
        )}
      >
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          className="pointer-events-auto inline-flex items-center gap-0.5 rounded-[6px] border border-white/15 bg-black/80 px-1.5 py-0.5 shadow-lg backdrop-blur-md"
        >
          {target.platform === "android" && (
            <button
              type="button"
              onClick={() => pressButton("back")}
              title="Back"
              aria-label="Back"
              className="grid size-6 place-items-center rounded-[8px] text-white/80 hover:bg-white/15 hover:text-white"
            >
              <ArrowLeft className="size-3" />
            </button>
          )}
          <button
            type="button"
            onClick={() => pressButton("home")}
            title="Home"
            aria-label="Home"
            className="grid size-6 place-items-center rounded-[8px] text-white/80 hover:bg-white/15 hover:text-white"
          >
            <Circle className="size-3" />
          </button>
          {target.platform === "android" && (
            <button
              type="button"
              onClick={() => pressButton("recents")}
              title="Recents"
              aria-label="Recents"
              className="grid size-6 place-items-center rounded-[8px] text-white/80 hover:bg-white/15 hover:text-white"
            >
              <Square className="size-2.5" />
            </button>
          )}
          <span className="mx-0.5 h-3 w-px bg-white/15" />
          <button
            type="button"
            onClick={handleRotate}
            title="Rotate"
            aria-label="Rotate"
            className="grid size-6 place-items-center rounded-[8px] text-white/80 hover:bg-white/15 hover:text-white"
          >
            <RotateCw className="size-3" />
          </button>
          <button
            type="button"
            onClick={handleToggleAppearance}
            title={darkMode ? "Switch to light mode" : "Switch to dark mode"}
            aria-label="Toggle appearance"
            className="grid size-6 place-items-center rounded-[8px] text-white/80 hover:bg-white/15 hover:text-white"
          >
            {darkMode ? <Sun className="size-3" /> : <Moon className="size-3" />}
          </button>
          <button
            type="button"
            onClick={handleScreenshot}
            title="Capture screenshot"
            aria-label="Capture screenshot"
            className="grid size-6 place-items-center rounded-[8px] text-white/80 hover:bg-white/15 hover:text-white"
          >
            <Camera className="size-3" />
          </button>
          <button
            type="button"
            onClick={() => setUrlOpen((v) => !v)}
            title="Open URL or deep link"
            aria-label="Open URL"
            className="grid size-6 place-items-center rounded-[8px] text-white/80 hover:bg-white/15 hover:text-white"
          >
            <ExternalLink className="size-3" />
          </button>
        </div>
      </div>
    </div>
  );
}
