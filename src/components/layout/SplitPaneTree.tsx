import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Maximize2, Minimize2 } from "@/icons";
import { cn } from "@/lib/cn";
import { useReducedMotion } from "@/lib/reducedMotion";
import {
  DEFAULT_SPLIT_RATIO,
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  clampSplitRatio,
  closePane,
  countPaneLeaves,
  findPaneLeaf,
  focusInDirection,
  focusPane,
  getPaneLeaves,
  resizeSplit,
  splitPane,
  swapPanes,
  toggleZoomPane,
  type FocusDirection,
  type PaneLeafNode,
  type PaneNode,
  type PaneSplitNode,
  type PaneTreeState,
  type SplitBounds,
  type SplitDirection,
} from "@/lib/paneTree";

export interface SplitPaneRenderContext {
  readonly isFocused: boolean;
  readonly isZoomed: boolean;
  readonly canClose: boolean;
  readonly canSwap: boolean;
  readonly totalLeaves: number;
  readonly otherPanes: readonly PaneLeafNode[];
  readonly onFocus: () => void;
  readonly onClose: () => void;
  readonly onToggleZoom: () => void;
  readonly onSplit: (direction: SplitDirection, newPane: PaneLeafNode) => void;
  readonly onSwapWith: (targetPaneId: string) => void;
  readonly onSwapNext: () => void;
  readonly onFocusDirection: (direction: FocusDirection) => void;
}

export interface SplitPaneTreeProps {
  readonly state: PaneTreeState;
  readonly onChange: (nextState: PaneTreeState | null) => void;
  readonly renderPane: (leaf: PaneLeafNode, context: SplitPaneRenderContext) => ReactNode;
  readonly bounds?: SplitBounds;
  readonly keyboardStep?: number;
  readonly keyboardLargeStep?: number;
  readonly showZoomBanner?: boolean;
  /** Render SplitPaneTree's own inset focus ring on focused leaves (set false when `renderPane` draws its own focused card border). */
  readonly showFocusRing?: boolean;
  readonly className?: string;
}

const DEFAULT_KEYBOARD_STEP = 0.05;
const DEFAULT_KEYBOARD_LARGE_STEP = 0.15;

interface SplitBranchProps {
  readonly node: PaneNode;
  readonly state: PaneTreeState;
  readonly allLeaves: readonly PaneLeafNode[];
  readonly totalLeaves: number;
  readonly focusFlashKey: number;
  readonly onChange: (nextState: PaneTreeState | null) => void;
  readonly renderPane: (leaf: PaneLeafNode, context: SplitPaneRenderContext) => ReactNode;
  readonly bounds?: SplitBounds;
  readonly keyboardStep: number;
  readonly keyboardLargeStep: number;
  readonly showFocusRing: boolean;
}

interface ResizeHandleProps {
  readonly split: PaneSplitNode;
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly bounds?: SplitBounds;
  readonly keyboardStep: number;
  readonly keyboardLargeStep: number;
  readonly onResize: (splitId: string, ratio: number) => void;
}

/**
 * Accessible pointer + keyboard precision resize sash between binary split children.
 *
 * Renders a calm 1px hairline at rest with a generous invisible hit area,
 * crisp accent highlight + grip indicator on hover/focus/drag, live ratio
 * readout while dragging, and double-click / Enter / `0` reset to 50/50.
 *
 * Strictly React Compiler-compliant: refs are read exclusively inside DOM
 * event handlers and never accessed or mutated during render.
 */
function ResizeHandle({
  split,
  containerRef,
  bounds,
  keyboardStep,
  keyboardLargeStep,
  onResize,
}: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const reducedMotion = useReducedMotion();

  const isHorizontal = split.direction === "horizontal";
  const minRatio = bounds?.minRatio ?? MIN_SPLIT_RATIO;
  const maxRatio = bounds?.maxRatio ?? MAX_SPLIT_RATIO;
  const percent = Math.round(clampSplitRatio(split.ratio, bounds) * 100);
  const complementPercent = 100 - percent;

  const updateFromClientCoords = (clientX: number, clientY: number) => {
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const span = isHorizontal ? rect.width : rect.height;
    if (span <= 0) return;
    const rawRatio = isHorizontal
      ? (clientX - rect.left) / span
      : (clientY - rect.top) / span;
    onResize(split.id, clampSplitRatio(rawRatio, bounds));
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    setDragging(true);
    if (typeof event.currentTarget.setPointerCapture === "function") {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events in JSDOM may not register an active pointer ID.
      }
    }
    updateFromClientCoords(event.clientX, event.clientY);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    updateFromClientCoords(event.clientX, event.clientY);
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    setDragging(false);
    if (typeof event.currentTarget.releasePointerCapture === "function") {
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore when capture was not active.
      }
    }
  };

  const handleLostPointerCapture = () => {
    if (dragging) setDragging(false);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? keyboardLargeStep : keyboardStep;
    let nextRatio: number | null = null;

    if (isHorizontal) {
      if (event.key === "ArrowLeft") nextRatio = split.ratio - step;
      else if (event.key === "ArrowRight") nextRatio = split.ratio + step;
    } else {
      if (event.key === "ArrowUp") nextRatio = split.ratio - step;
      else if (event.key === "ArrowDown") nextRatio = split.ratio + step;
    }

    if (event.key === "Home") {
      nextRatio = minRatio;
    } else if (event.key === "End") {
      nextRatio = maxRatio;
    } else if (event.key === "Enter" || event.key === "0") {
      nextRatio = DEFAULT_SPLIT_RATIO;
    }

    if (nextRatio === null) return;
    event.preventDefault();
    onResize(split.id, clampSplitRatio(nextRatio, bounds));
  };

  const handleDoubleClick = () => {
    onResize(split.id, DEFAULT_SPLIT_RATIO);
  };

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={isHorizontal ? "Resize horizontal split" : "Resize vertical split"}
      aria-orientation={isHorizontal ? "vertical" : "horizontal"}
      aria-valuemin={Math.round(minRatio * 100)}
      aria-valuemax={Math.round(maxRatio * 100)}
      aria-valuenow={percent}
      title="Drag to resize · Double-click to reset 50/50"
      data-split-handle={split.id}
      data-dragging={dragging ? "true" : "false"}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onLostPointerCapture={handleLostPointerCapture}
      onKeyDown={handleKeyDown}
      onDoubleClick={handleDoubleClick}
      className={cn(
        "group/sash relative z-20 shrink-0 select-none touch-none bg-hairline outline-none",
        isHorizontal
          ? "w-px cursor-col-resize before:absolute before:inset-y-0 before:-left-1.5 before:-right-1.5 before:content-['']"
          : "h-px cursor-row-resize before:absolute before:inset-x-0 before:-top-1.5 before:-bottom-1.5 before:content-['']",
      )}
    >
      {/* Crisp accent highlight rail on hover, keyboard focus, or active drag */}
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute bg-accent/80 opacity-0",
          !reducedMotion && "transition-[opacity,background-color] duration-150",
          isHorizontal
            ? "inset-y-0 left-1/2 w-[2px] -translate-x-1/2"
            : "inset-x-0 top-1/2 h-[2px] -translate-y-1/2",
          dragging
            ? "bg-accent opacity-100"
            : "group-hover/sash:opacity-100 group-focus-visible/sash:bg-accent group-focus-visible/sash:opacity-100",
        )}
      />
      {/* Subtle centered tactile grip pill */}
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-hairline-strong bg-popover shadow-surface opacity-0",
          !reducedMotion && "transition-opacity duration-150",
          isHorizontal ? "h-7 w-1" : "h-1 w-7",
          dragging
            ? "border-accent bg-accent opacity-100"
            : "group-hover/sash:opacity-90 group-focus-visible/sash:border-accent group-focus-visible/sash:bg-accent group-focus-visible/sash:opacity-100",
        )}
      />
      {/* Live split percentage badge during active drag */}
      {dragging && (
        <span
          aria-hidden
          data-testid={`split-ratio-pill-${split.id}`}
          className="pointer-events-none absolute left-1/2 top-1/2 z-30 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-md border border-hairline-strong bg-popover/95 px-1.5 py-0.5 font-mono text-3xs font-medium tabular-nums text-popover-foreground shadow-card"
        >
          {percent}% / {complementPercent}%
        </span>
      )}
    </div>
  );
}

function SplitContainer({
  split,
  state,
  allLeaves,
  totalLeaves,
  focusFlashKey,
  onChange,
  renderPane,
  bounds,
  keyboardStep,
  keyboardLargeStep,
  showFocusRing,
}: {
  readonly split: PaneSplitNode;
  readonly state: PaneTreeState;
  readonly allLeaves: readonly PaneLeafNode[];
  readonly totalLeaves: number;
  readonly focusFlashKey: number;
  readonly onChange: (nextState: PaneTreeState | null) => void;
  readonly renderPane: (leaf: PaneLeafNode, context: SplitPaneRenderContext) => ReactNode;
  readonly bounds?: SplitBounds;
  readonly keyboardStep: number;
  readonly keyboardLargeStep: number;
  readonly showFocusRing: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isHorizontal = split.direction === "horizontal";
  const ratio = clampSplitRatio(split.ratio, bounds);
  const firstFlex = `${ratio * 100}%`;
  const secondFlex = `${(1 - ratio) * 100}%`;

  const handleResize = (splitId: string, nextRatio: number) => {
    const next = resizeSplit(state, splitId, nextRatio, bounds);
    if (next !== state) {
      onChange(next);
    }
  };

  return (
    <div
      ref={containerRef}
      data-split-id={split.id}
      data-split-direction={split.direction}
      className={
        isHorizontal
          ? "flex h-full w-full min-h-0 min-w-0 flex-row"
          : "flex h-full w-full min-h-0 min-w-0 flex-col"
      }
    >
      <div
        className="min-h-0 min-w-0 overflow-hidden"
        style={{ flexBasis: firstFlex, flexGrow: 0, flexShrink: 0 }}
      >
        <SplitBranch
          node={split.first}
          state={state}
          allLeaves={allLeaves}
          totalLeaves={totalLeaves}
          focusFlashKey={focusFlashKey}
          onChange={onChange}
          renderPane={renderPane}
          bounds={bounds}
          keyboardStep={keyboardStep}
          keyboardLargeStep={keyboardLargeStep}
          showFocusRing={showFocusRing}
        />
      </div>
      <ResizeHandle
        split={split}
        containerRef={containerRef}
        bounds={bounds}
        keyboardStep={keyboardStep}
        keyboardLargeStep={keyboardLargeStep}
        onResize={handleResize}
      />
      <div
        className="min-h-0 min-w-0 flex-1 overflow-hidden"
        style={{ flexBasis: secondFlex }}
      >
        <SplitBranch
          node={split.second}
          state={state}
          allLeaves={allLeaves}
          totalLeaves={totalLeaves}
          focusFlashKey={focusFlashKey}
          onChange={onChange}
          renderPane={renderPane}
          bounds={bounds}
          keyboardStep={keyboardStep}
          keyboardLargeStep={keyboardLargeStep}
          showFocusRing={showFocusRing}
        />
      </div>
    </div>
  );
}

function LeafSlot({
  leaf,
  state,
  allLeaves,
  totalLeaves,
  focusFlashKey,
  onChange,
  renderPane,
  showFocusRing,
}: {
  readonly leaf: PaneLeafNode;
  readonly state: PaneTreeState;
  readonly allLeaves: readonly PaneLeafNode[];
  readonly totalLeaves: number;
  readonly focusFlashKey: number;
  readonly onChange: (nextState: PaneTreeState | null) => void;
  readonly renderPane: (leaf: PaneLeafNode, context: SplitPaneRenderContext) => ReactNode;
  readonly showFocusRing: boolean;
}) {
  const isFocused = state.focusedPaneId === leaf.id;
  const isZoomed = state.zoomedPaneId === leaf.id;
  const canClose = totalLeaves > 1;
  const canSwap = totalLeaves > 1;
  const otherPanes = allLeaves.filter((candidate) => candidate.id !== leaf.id);

  const handleFocus = () => {
    const next = focusPane(state, leaf.id);
    if (next !== state) {
      onChange(next);
    }
  };

  const handleClose = () => {
    onChange(closePane(state, leaf.id));
  };

  const handleToggleZoom = () => {
    const next = toggleZoomPane(state, leaf.id);
    if (next !== state) {
      onChange(next);
    }
  };

  const handleSplit = (direction: SplitDirection, newPane: PaneLeafNode) => {
    const next = splitPane(state, leaf.id, direction, newPane);
    if (next !== state) {
      onChange(next);
    }
  };

  const handleSwapWith = (targetPaneId: string) => {
    const next = swapPanes(state, leaf.id, targetPaneId);
    if (next !== state) {
      onChange(next);
    }
  };

  const handleSwapNext = () => {
    if (allLeaves.length <= 1) return;
    const index = allLeaves.findIndex((candidate) => candidate.id === leaf.id);
    if (index < 0) return;
    const target = allLeaves[(index + 1) % allLeaves.length];
    if (!target || target.id === leaf.id) return;
    handleSwapWith(target.id);
  };

  const handleFocusDirection = (direction: FocusDirection) => {
    const next = focusInDirection(state, direction);
    if (next !== state) {
      onChange(next);
    }
  };

  const showFocusFrame = totalLeaves > 1 && isFocused && !isZoomed;

  return (
    <div
      data-pane-id={leaf.id}
      data-pane-kind={leaf.kind}
      data-pane-focused={isFocused ? "true" : "false"}
      data-pane-zoomed={isZoomed ? "true" : "false"}
      onMouseDown={handleFocus}
      className={cn(
        "relative flex h-full w-full min-h-0 min-w-0 flex-col",
        showFocusRing && showFocusFrame && "ring-1 ring-inset ring-accent/45",
      )}
    >
      {renderPane(leaf, {
        isFocused,
        isZoomed,
        canClose,
        canSwap,
        totalLeaves,
        otherPanes,
        onFocus: handleFocus,
        onClose: handleClose,
        onToggleZoom: handleToggleZoom,
        onSplit: handleSplit,
        onSwapWith: handleSwapWith,
        onSwapNext: handleSwapNext,
        onFocusDirection: handleFocusDirection,
      })}
      {showFocusFrame && focusFlashKey > 0 && (
        <span
          key={focusFlashKey}
          aria-hidden
          data-pane-focus-flash="true"
          className="pane-focus-rim-flash pointer-events-none absolute inset-0 z-20"
        />
      )}
    </div>
  );
}

function SplitBranch({
  node,
  state,
  allLeaves,
  totalLeaves,
  focusFlashKey,
  onChange,
  renderPane,
  bounds,
  keyboardStep,
  keyboardLargeStep,
  showFocusRing,
}: SplitBranchProps) {
  if (node.type === "leaf") {
    return (
      <LeafSlot
        leaf={node}
        state={state}
        allLeaves={allLeaves}
        totalLeaves={totalLeaves}
        focusFlashKey={focusFlashKey}
        onChange={onChange}
        renderPane={renderPane}
        showFocusRing={showFocusRing}
      />
    );
  }

  return (
    <SplitContainer
      split={node}
      state={state}
      allLeaves={allLeaves}
      totalLeaves={totalLeaves}
      focusFlashKey={focusFlashKey}
      onChange={onChange}
      renderPane={renderPane}
      bounds={bounds}
      keyboardStep={keyboardStep}
      keyboardLargeStep={keyboardLargeStep}
      showFocusRing={showFocusRing}
    />
  );
}

/**
 * Arbitrary nested split-anything workbench container.
 *
 * Pure render discipline (React Compiler safe): derives leaf count and active
 * zoomed leaf purely from `state`, with zero ref reads/writes during render.
 */
export function SplitPaneTree({
  state,
  onChange,
  renderPane,
  bounds,
  keyboardStep = DEFAULT_KEYBOARD_STEP,
  keyboardLargeStep = DEFAULT_KEYBOARD_LARGE_STEP,
  showZoomBanner = true,
  showFocusRing = true,
  className,
}: SplitPaneTreeProps) {
  const allLeaves = getPaneLeaves(state.root);
  const totalLeaves = countPaneLeaves(state.root);
  const zoomedLeaf =
    state.zoomedPaneId && totalLeaves > 1
      ? findPaneLeaf(state.root, state.zoomedPaneId)
      : null;

  const [focusFlashKey, setFocusFlashKey] = useState(0);
  const prevFocusedRef = useRef(state.focusedPaneId);
  useEffect(() => {
    if (prevFocusedRef.current !== state.focusedPaneId) {
      prevFocusedRef.current = state.focusedPaneId;
      setFocusFlashKey((count) => count + 1);
    }
  }, [state.focusedPaneId]);

  const hiddenCount = zoomedLeaf ? totalLeaves - 1 : 0;

  return (
    <div
      data-split-pane-tree="true"
      data-split-zoomed={zoomedLeaf ? "true" : "false"}
      className={cn(
        "flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden bg-background",
        className,
      )}
    >
      {zoomedLeaf && showZoomBanner && (
        <div
          role="status"
          data-testid="split-pane-zoom-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline bg-raised/90 px-3 py-1 text-2xs text-muted-foreground"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <Maximize2 className="size-3 shrink-0 text-accent" aria-hidden />
            <span className="truncate font-medium text-foreground">
              {zoomedLeaf.title ?? zoomedLeaf.kind}
            </span>
            <span className="shrink-0 rounded-full border border-hairline bg-well px-1.5 py-0.5 font-mono text-3xs tabular-nums text-muted-foreground">
              {hiddenCount} {hiddenCount === 1 ? "pane hidden" : "panes hidden"}
            </span>
          </div>
          <button
            type="button"
            data-testid="split-pane-zoom-restore"
            aria-label="Restore split layout"
            onClick={() => onChange(toggleZoomPane(state, zoomedLeaf.id))}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-hairline bg-card px-2 py-0.5 text-2xs font-medium text-foreground shadow-surface transition-colors hover:bg-veil-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <Minimize2 className="size-3" aria-hidden />
            Restore split
          </button>
        </div>
      )}
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {zoomedLeaf ? (
          <LeafSlot
            leaf={zoomedLeaf}
            state={state}
            allLeaves={allLeaves}
            totalLeaves={totalLeaves}
            focusFlashKey={focusFlashKey}
            onChange={onChange}
            renderPane={renderPane}
            showFocusRing={showFocusRing}
          />
        ) : (
          <SplitBranch
            node={state.root}
            state={state}
            allLeaves={allLeaves}
            totalLeaves={totalLeaves}
            focusFlashKey={focusFlashKey}
            onChange={onChange}
            renderPane={renderPane}
            bounds={bounds}
            keyboardStep={keyboardStep}
            keyboardLargeStep={keyboardLargeStep}
            showFocusRing={showFocusRing}
          />
        )}
      </div>
    </div>
  );
}
