import {
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  DEFAULT_SPLIT_RATIO,
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  clampSplitRatio,
  closePane,
  countPaneLeaves,
  findPaneLeaf,
  focusPane,
  resizeSplit,
  splitPane,
  toggleZoomPane,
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
  readonly onFocus: () => void;
  readonly onClose: () => void;
  readonly onToggleZoom: () => void;
  readonly onSplit: (direction: SplitDirection, newPane: PaneLeafNode) => void;
}

export interface SplitPaneTreeProps {
  readonly state: PaneTreeState;
  readonly onChange: (nextState: PaneTreeState | null) => void;
  readonly renderPane: (leaf: PaneLeafNode, context: SplitPaneRenderContext) => ReactNode;
  readonly bounds?: SplitBounds;
  readonly keyboardStep?: number;
  readonly keyboardLargeStep?: number;
  readonly className?: string;
}

const DEFAULT_KEYBOARD_STEP = 0.05;
const DEFAULT_KEYBOARD_LARGE_STEP = 0.15;

interface SplitBranchProps {
  readonly node: PaneNode;
  readonly state: PaneTreeState;
  readonly totalLeaves: number;
  readonly onChange: (nextState: PaneTreeState | null) => void;
  readonly renderPane: (leaf: PaneLeafNode, context: SplitPaneRenderContext) => ReactNode;
  readonly bounds?: SplitBounds;
  readonly keyboardStep: number;
  readonly keyboardLargeStep: number;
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
 * Accessible pointer + keyboard resize sash between binary split children.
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

  const isHorizontal = split.direction === "horizontal";
  const minRatio = bounds?.minRatio ?? MIN_SPLIT_RATIO;
  const maxRatio = bounds?.maxRatio ?? MAX_SPLIT_RATIO;
  const percent = Math.round(clampSplitRatio(split.ratio, bounds) * 100);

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
      data-split-handle={split.id}
      data-dragging={dragging ? "true" : "false"}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onKeyDown={handleKeyDown}
      onDoubleClick={handleDoubleClick}
      className={
        isHorizontal
          ? "relative z-10 w-1.5 shrink-0 cursor-col-resize bg-border/60 transition-colors hover:bg-primary/50 focus-visible:bg-primary focus-visible:outline-none"
          : "relative z-10 h-1.5 shrink-0 cursor-row-resize bg-border/60 transition-colors hover:bg-primary/50 focus-visible:bg-primary focus-visible:outline-none"
      }
    />
  );
}

function SplitContainer({
  split,
  state,
  totalLeaves,
  onChange,
  renderPane,
  bounds,
  keyboardStep,
  keyboardLargeStep,
}: {
  readonly split: PaneSplitNode;
  readonly state: PaneTreeState;
  readonly totalLeaves: number;
  readonly onChange: (nextState: PaneTreeState | null) => void;
  readonly renderPane: (leaf: PaneLeafNode, context: SplitPaneRenderContext) => ReactNode;
  readonly bounds?: SplitBounds;
  readonly keyboardStep: number;
  readonly keyboardLargeStep: number;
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
          totalLeaves={totalLeaves}
          onChange={onChange}
          renderPane={renderPane}
          bounds={bounds}
          keyboardStep={keyboardStep}
          keyboardLargeStep={keyboardLargeStep}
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
          totalLeaves={totalLeaves}
          onChange={onChange}
          renderPane={renderPane}
          bounds={bounds}
          keyboardStep={keyboardStep}
          keyboardLargeStep={keyboardLargeStep}
        />
      </div>
    </div>
  );
}

function LeafSlot({
  leaf,
  state,
  totalLeaves,
  onChange,
  renderPane,
}: {
  readonly leaf: PaneLeafNode;
  readonly state: PaneTreeState;
  readonly totalLeaves: number;
  readonly onChange: (nextState: PaneTreeState | null) => void;
  readonly renderPane: (leaf: PaneLeafNode, context: SplitPaneRenderContext) => ReactNode;
}) {
  const isFocused = state.focusedPaneId === leaf.id;
  const isZoomed = state.zoomedPaneId === leaf.id;
  const canClose = totalLeaves > 1;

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

  return (
    <div
      data-pane-id={leaf.id}
      data-pane-kind={leaf.kind}
      data-pane-focused={isFocused ? "true" : "false"}
      data-pane-zoomed={isZoomed ? "true" : "false"}
      onMouseDown={handleFocus}
      className={
        isFocused
          ? "relative flex h-full w-full min-h-0 min-w-0 flex-col ring-1 ring-inset ring-primary/50"
          : "relative flex h-full w-full min-h-0 min-w-0 flex-col"
      }
    >
      {renderPane(leaf, {
        isFocused,
        isZoomed,
        canClose,
        onFocus: handleFocus,
        onClose: handleClose,
        onToggleZoom: handleToggleZoom,
        onSplit: handleSplit,
      })}
    </div>
  );
}

function SplitBranch({
  node,
  state,
  totalLeaves,
  onChange,
  renderPane,
  bounds,
  keyboardStep,
  keyboardLargeStep,
}: SplitBranchProps) {
  if (node.type === "leaf") {
    return (
      <LeafSlot
        leaf={node}
        state={state}
        totalLeaves={totalLeaves}
        onChange={onChange}
        renderPane={renderPane}
      />
    );
  }

  return (
    <SplitContainer
      split={node}
      state={state}
      totalLeaves={totalLeaves}
      onChange={onChange}
      renderPane={renderPane}
      bounds={bounds}
      keyboardStep={keyboardStep}
      keyboardLargeStep={keyboardLargeStep}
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
  className,
}: SplitPaneTreeProps) {
  const totalLeaves = countPaneLeaves(state.root);
  const zoomedLeaf =
    state.zoomedPaneId && totalLeaves > 1
      ? findPaneLeaf(state.root, state.zoomedPaneId)
      : null;

  return (
    <div
      data-split-pane-tree="true"
      className={
        className
          ? `flex h-full w-full min-h-0 min-w-0 overflow-hidden ${className}`
          : "flex h-full w-full min-h-0 min-w-0 overflow-hidden"
      }
    >
      {zoomedLeaf ? (
        <LeafSlot
          leaf={zoomedLeaf}
          state={state}
          totalLeaves={totalLeaves}
          onChange={onChange}
          renderPane={renderPane}
        />
      ) : (
        <SplitBranch
          node={state.root}
          state={state}
          totalLeaves={totalLeaves}
          onChange={onChange}
          renderPane={renderPane}
          bounds={bounds}
          keyboardStep={keyboardStep}
          keyboardLargeStep={keyboardLargeStep}
        />
      )}
    </div>
  );
}
