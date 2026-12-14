import { useRef, useState, type PointerEvent } from "react";
import { ChevronLeft, ChevronRight } from "@/icons";
import { cn } from "@/lib/cn";
import {
  closeFloatingSimulator,
  dockSimulatorToPanel,
  setFloatingSimulatorWidth,
  shutdownSimulator,
  SIMULATOR_MAX_WIDTH,
  SIMULATOR_MIN_WIDTH,
  useSimulator,
} from "@/lib/simulator";
import { SimulatorScreen } from "./SimulatorScreen";

/**
 * Floating bottom-right resizable iOS & Android Simulator viewport.
 * Supports smooth drag-to-resize from the left edge (preserving device aspect ratio)
 * and optional side-by-side Duo mode for two simulators simultaneously.
 */
export function SimulatorFloatingDock() {
  const { floating } = useSimulator();
  const [resizing, setResizing] = useState(false);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  if (!floating.open || !floating.primary) return null;

  const isDuo = Boolean(floating.secondary);
  const maxHeight = typeof window !== "undefined" ? Math.max(320, window.innerHeight - 92) : 760;
  // Reserve vertical space for the top chrome bar + bottom quick-controls pill so the
  // full simulator stack never grows taller than the viewport.
  const maxBezelHeight = Math.max(240, maxHeight - 72);
  const maxWidthForViewport = Math.min(SIMULATOR_MAX_WIDTH, Math.floor(maxBezelHeight * (9 / 19.5)));
  const unitWidth = Math.max(
    SIMULATOR_MIN_WIDTH,
    Math.min(isDuo ? Math.min(280, maxWidthForViewport) : maxWidthForViewport, floating.width),
  );

  const handleResizeDown = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setResizing(true);
    dragRef.current = { startX: e.clientX, startWidth: floating.width };
  };

  const handleResizeMove = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    // Dragging left increases width; dragging right decreases width.
    const delta = drag.startX - e.clientX;
    const scale = isDuo ? 0.5 : 1;
    setFloatingSimulatorWidth(drag.startWidth + delta * scale);
  };

  const handleResizeUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setResizing(false);
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  return (
    <div
      data-testid="simulator-floating-dock"
      // Error toasts and the notice deck lift clear of it, as they do of the composer.
      data-toast-avoid=""
      className={cn(
        "fixed right-3 bottom-8 z-40 flex items-end gap-2.5",
        resizing && "select-none",
      )}
    >
      {/* Left-edge drag-to-resize handle with circular ◁▷ grip */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize simulator"
        data-testid="simulator-resize-handle"
        onPointerDown={handleResizeDown}
        onPointerMove={handleResizeMove}
        onPointerUp={handleResizeUp}
        onPointerCancel={handleResizeUp}
        title="Drag to resize simulator"
        className="group/resize relative -mr-1.5 flex w-4 cursor-ew-resize items-center justify-center self-stretch"
      >
        <div
          className={cn(
            "grid size-6 place-items-center rounded-full border border-white/20 bg-black/75 text-white/80 shadow-lg backdrop-blur-md transition-opacity duration-150",
            resizing ? "opacity-100 ring-2 ring-accent/50" : "opacity-0 group-hover/resize:opacity-100",
          )}
        >
          <span className="inline-flex items-center -space-x-1">
            <ChevronLeft className="size-3" />
            <ChevronRight className="size-3" />
          </span>
        </div>
      </div>

      {floating.secondary && (
        <div style={{ width: unitWidth, maxHeight }} className="shrink-0">
          <SimulatorScreen
            target={floating.secondary}
            variant="floating"
            onDock={() => floating.secondary && dockSimulatorToPanel(floating.secondary)}
            onClose={() => closeFloatingSimulator("secondary")}
            onPowerOff={() =>
              floating.secondary &&
              void shutdownSimulator(floating.secondary.platform, floating.secondary.deviceId)
            }
          />
        </div>
      )}

      <div style={{ width: unitWidth, maxHeight }} className="shrink-0">
        <SimulatorScreen
          target={floating.primary}
          variant="floating"
          onDock={() => floating.primary && dockSimulatorToPanel(floating.primary)}
          onClose={() => closeFloatingSimulator("primary")}
          onPowerOff={() =>
            floating.primary &&
            void shutdownSimulator(floating.primary.platform, floating.primary.deviceId)
          }
        />
      </div>
    </div>
  );
}
