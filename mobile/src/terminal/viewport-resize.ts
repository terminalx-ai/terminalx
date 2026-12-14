/**
 * Mobile terminal viewport `cols × rows` calculator, Fit-to-phone vs Desktop-width
 * state, and debounced bounded resize controller (`20..300 × 5..120`) for PRO-633.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/** Hard PTY resize bounds enforced by the host (`src-tauri/src/phone/rpc.rs` `pty.resize`). */
export const PTY_MIN_COLS = 20;
export const PTY_MAX_COLS = 300;
export const PTY_MIN_ROWS = 5;
export const PTY_MAX_ROWS = 120;

export const DEFAULT_TERMINAL_COLS = 80;
export const DEFAULT_TERMINAL_ROWS = 24;
export const DEFAULT_DESKTOP_WIDTH_COLS = 120;
export const DEFAULT_FONT_SIZE = 13;
/** Monospace advance width as a fraction of font size (Menlo / SF Mono / JetBrains Mono ≈ 0.6). */
export const DEFAULT_GLYPH_ASPECT_RATIO = 0.6;
export const DEFAULT_LINE_HEIGHT_RATIO = 1.35;
export const DEFAULT_RESIZE_DEBOUNCE_MS = 180;

/**
 * - `"fit-phone"`: resize the PTY to fit the phone's measured viewport width (`cols × rows`).
 * - `"desktop-width"`: keep a wider desktop column count (wrap or horizontal scroll on phone)
 *   so desktop windows and wide CLI tables are not reflowed to narrow phone widths.
 */
export type TerminalWidthMode = "fit-phone" | "desktop-width";

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface ViewportMetrics {
  /** Measured container width in logical points/px. */
  width: number;
  /** Measured container height in logical points/px. */
  height: number;
  /** Total horizontal inset/padding inside the terminal container (both sides combined). */
  paddingX?: number;
  /** Total vertical inset/padding inside the terminal container (top + bottom combined). */
  paddingY?: number;
}

export interface GlyphMetrics {
  /** Font size in logical points/px (e.g. 12–16, Dynamic Type scaled). */
  fontSize: number;
  /** Measured single-cell monospace character advance width; falls back to `fontSize * 0.6`. */
  charWidth?: number;
  /** Measured line height in logical points/px; falls back to `Math.ceil(fontSize * 1.35)`. */
  lineHeight?: number;
}

export interface ResolvedGlyphMetrics {
  charWidth: number;
  lineHeight: number;
}

/** Clamp a single numeric dimension into `[min, max]` as an integer, using `fallback` if non-finite. */
function clampDimension(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/** Clamp `cols` to `20..300` and `rows` to `5..120` as finite integers. */
export function clampTerminalSize(size: Partial<TerminalSize> | null | undefined): TerminalSize {
  return {
    cols: clampDimension(size?.cols ?? Number.NaN, PTY_MIN_COLS, PTY_MAX_COLS, DEFAULT_TERMINAL_COLS),
    rows: clampDimension(size?.rows ?? Number.NaN, PTY_MIN_ROWS, PTY_MAX_ROWS, DEFAULT_TERMINAL_ROWS),
  };
}

/** True when `size` has integer `cols` in `20..300` and `rows` in `5..120`. */
export function isValidTerminalSize(size: Partial<TerminalSize> | null | undefined): size is TerminalSize {
  if (!size) return false;
  return (
    typeof size.cols === "number"
    && typeof size.rows === "number"
    && Number.isInteger(size.cols)
    && Number.isInteger(size.rows)
    && size.cols >= PTY_MIN_COLS
    && size.cols <= PTY_MAX_COLS
    && size.rows >= PTY_MIN_ROWS
    && size.rows <= PTY_MAX_ROWS
  );
}

/** Compare two terminal sizes for exact equality. */
export function sameTerminalSize(a: TerminalSize | null | undefined, b: TerminalSize | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.cols === b.cols && a.rows === b.rows;
}

/** Resolve monospace cell width & line height from explicit measurements or font-size heuristics. */
export function resolveGlyphMetrics(glyph: Partial<GlyphMetrics> = {}): ResolvedGlyphMetrics {
  const fontSize = typeof glyph.fontSize === "number" && Number.isFinite(glyph.fontSize) && glyph.fontSize > 0
    ? glyph.fontSize
    : DEFAULT_FONT_SIZE;
  const charWidth = typeof glyph.charWidth === "number" && Number.isFinite(glyph.charWidth) && glyph.charWidth > 0
    ? glyph.charWidth
    : fontSize * DEFAULT_GLYPH_ASPECT_RATIO;
  const lineHeight = typeof glyph.lineHeight === "number" && Number.isFinite(glyph.lineHeight) && glyph.lineHeight > 0
    ? glyph.lineHeight
    : Math.ceil(fontSize * DEFAULT_LINE_HEIGHT_RATIO);
  return { charWidth, lineHeight };
}

/**
 * Compute bounded `cols × rows` for a terminal container given its logical viewport
 * dimensions and monospace glyph metrics.
 *
 * Returns `null` when the container has not been measured yet (`width <= 0` or `height <= 0`).
 */
export function calculateTerminalViewportSize(
  viewport: ViewportMetrics | null | undefined,
  glyph: Partial<GlyphMetrics> = {},
): TerminalSize | null {
  if (!viewport || !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height)) return null;
  if (viewport.width <= 0 || viewport.height <= 0) return null;

  const padX = typeof viewport.paddingX === "number" && Number.isFinite(viewport.paddingX) && viewport.paddingX > 0
    ? viewport.paddingX
    : 0;
  const padY = typeof viewport.paddingY === "number" && Number.isFinite(viewport.paddingY) && viewport.paddingY > 0
    ? viewport.paddingY
    : 0;

  const usableWidth = Math.max(0, viewport.width - padX);
  const usableHeight = Math.max(0, viewport.height - padY);
  if (usableWidth <= 0 || usableHeight <= 0) return null;

  const { charWidth, lineHeight } = resolveGlyphMetrics(glyph);
  return clampTerminalSize({
    cols: Math.floor(usableWidth / charWidth),
    rows: Math.floor(usableHeight / lineHeight),
  });
}

export interface TargetSizeOptions {
  mode: TerminalWidthMode;
  viewport: ViewportMetrics | null | undefined;
  glyph?: Partial<GlyphMetrics>;
  /** Desired column count in `"desktop-width"` mode (defaults to `120` or the current host cols). */
  desktopCols?: number;
  /** Optional explicit row count in `"desktop-width"` mode; falls back to viewport rows. */
  desktopRows?: number;
}

/**
 * Resolve the target PTY dimensions for the active width mode:
 * - `"fit-phone"`: exact bounded viewport `cols × rows`.
 * - `"desktop-width"`: keeps desktop columns (`desktopCols`, default 120, or viewport cols if wider)
 *   and fits rows to the phone viewport unless `desktopRows` is provided.
 */
export function resolveTargetTerminalSize(options: TargetSizeOptions): TerminalSize | null {
  const fitted = calculateTerminalViewportSize(options.viewport, options.glyph);
  if (options.mode === "fit-phone") return fitted;

  const desktopCols = clampDimension(
    options.desktopCols ?? DEFAULT_DESKTOP_WIDTH_COLS,
    PTY_MIN_COLS,
    PTY_MAX_COLS,
    DEFAULT_DESKTOP_WIDTH_COLS,
  );
  const cols = fitted ? Math.max(fitted.cols, desktopCols) : desktopCols;
  const rows = options.desktopRows !== undefined
    ? clampDimension(options.desktopRows, PTY_MIN_ROWS, PTY_MAX_ROWS, DEFAULT_TERMINAL_ROWS)
    : (fitted?.rows ?? DEFAULT_TERMINAL_ROWS);

  return clampTerminalSize({ cols, rows });
}

/** Format dimensions as a compact UI indicator (e.g. `48 × 26`). */
export function formatTerminalSize(size: TerminalSize | null | undefined): string {
  if (!size) return "—";
  return `${size.cols} × ${size.rows}`;
}

// ---------------------------------------------------------------------------
// Debounced bounded resize controller
// ---------------------------------------------------------------------------

export interface DebouncedResizerOptions {
  /** Debounce interval in milliseconds (default 180 ms). */
  debounceMs?: number;
  /** Initial known PTY dimensions so unchanged sizes do not trigger redundant RPCs. */
  initialSize?: TerminalSize | null;
  /** Sends the bounded `(cols, rows)` resize to the host (e.g. `pty.resize`). */
  sendResize: (size: TerminalSize) => Promise<void> | void;
  /** Optional callback after a resize succeeds. */
  onApplied?: (size: TerminalSize) => void;
  /** Optional callback when `sendResize` rejects. */
  onError?: (error: unknown, size: TerminalSize) => void;
}

export interface DebouncedTerminalResizer {
  /** Schedule a debounced, bounded resize. Identical sizes are deduplicated. */
  schedule(size: TerminalSize): void;
  /** Immediately send any pending resize (or `size` if passed), bypassing the debounce timer. */
  flush(size?: TerminalSize): Promise<void>;
  /** Sync externally reported PTY size (e.g. from host output packet) without issuing a resize RPC. */
  syncExternalSize(size: TerminalSize): void;
  /** Cancel any pending debounce timer. */
  cancel(): void;
  /** Last size confirmed by the host or applied successfully. */
  lastApplied(): TerminalSize | null;
  /** Currently pending (debounced) target size, if any. */
  pending(): TerminalSize | null;
  /** Cancel timers and ignore future responses. */
  dispose(): void;
}

/**
 * Framework-agnostic debounced PTY resize dispatcher:
 * - Clamps every target into `20..300 × 5..120`.
 * - Deduplicates repeated resize schedules matching the last applied or in-flight size.
 * - Drops stale errors/callbacks if a newer resize superseded an earlier in-flight call.
 */
export function createDebouncedTerminalResizer(options: DebouncedResizerOptions): DebouncedTerminalResizer {
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_RESIZE_DEBOUNCE_MS);
  let lastApplied: TerminalSize | null = options.initialSize ? clampTerminalSize(options.initialSize) : null;
  let inFlightSize: TerminalSize | null = null;
  let pendingSize: TerminalSize | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const dispatch = async (raw: TerminalSize): Promise<void> => {
    if (disposed) return;
    const clamped = clampTerminalSize(raw);
    if (sameTerminalSize(clamped, lastApplied) || sameTerminalSize(clamped, inFlightSize)) {
      return;
    }
    const myGen = ++generation;
    inFlightSize = clamped;
    try {
      await options.sendResize(clamped);
      if (disposed || myGen !== generation) return;
      lastApplied = clamped;
      inFlightSize = null;
      options.onApplied?.(clamped);
    } catch (error) {
      if (disposed || myGen !== generation) return;
      inFlightSize = null;
      options.onError?.(error, clamped);
    }
  };

  const schedule = (raw: TerminalSize): void => {
    if (disposed) return;
    const clamped = clampTerminalSize(raw);
    if (sameTerminalSize(clamped, lastApplied) && pendingSize === null) return;
    if (sameTerminalSize(clamped, pendingSize)) return;

    pendingSize = clamped;
    clearTimer();

    if (debounceMs === 0) {
      const target = pendingSize;
      pendingSize = null;
      void dispatch(target);
      return;
    }

    timer = setTimeout(() => {
      timer = null;
      if (disposed || !pendingSize) return;
      const target = pendingSize;
      pendingSize = null;
      void dispatch(target);
    }, debounceMs);
  };

  const flush = async (raw?: TerminalSize): Promise<void> => {
    if (disposed) return;
    clearTimer();
    const target = raw ? clampTerminalSize(raw) : pendingSize;
    pendingSize = null;
    if (!target) return;
    await dispatch(target);
  };

  const syncExternalSize = (raw: TerminalSize): void => {
    if (disposed) return;
    const clamped = clampTerminalSize(raw);
    lastApplied = clamped;
    if (sameTerminalSize(pendingSize, clamped)) {
      clearTimer();
      pendingSize = null;
    }
  };

  const cancel = (): void => {
    clearTimer();
    pendingSize = null;
  };

  const dispose = (): void => {
    disposed = true;
    clearTimer();
    pendingSize = null;
    inFlightSize = null;
    generation += 1;
  };

  return {
    schedule,
    flush,
    syncExternalSize,
    cancel,
    lastApplied: () => lastApplied,
    pending: () => pendingSize,
    dispose,
  };
}

// ---------------------------------------------------------------------------
// React hook: `useTerminalViewportResize`
// ---------------------------------------------------------------------------

export interface UseTerminalViewportResizeOptions {
  /** Initial width mode (defaults to `"fit-phone"` for standalone shells, or caller-chosen). */
  initialMode?: TerminalWidthMode;
  /** Monospace glyph metrics used to calculate `cols × rows` from viewport dimensions. */
  glyph?: Partial<GlyphMetrics>;
  /** Desktop column count preserved in `"desktop-width"` mode (defaults to 120). */
  desktopCols?: number;
  /** Explicit desktop rows in `"desktop-width"` mode (optional; defaults to fitted viewport rows). */
  desktopRows?: number;
  /** Currently known host PTY size (used to avoid redundant resizes). */
  hostSize?: TerminalSize | null;
  /**
   * Whether the phone is allowed to send `pty.resize` right now.
   * For standalone shell tabs: `canDrive && hasShellTerminals`.
   * For shared agent PTYs: `canDrive && hasShellTerminals && (hasSteerLease || allowSharedAgentResize)`.
   */
  canResize?: boolean;
  /** Debounce delay in milliseconds (default 180 ms). */
  debounceMs?: number;
  /** Callback that issues the bounded resize RPC (`pty.resize`). */
  onResize?: (size: TerminalSize) => Promise<void> | void;
}

export interface TerminalViewportResizeState {
  mode: TerminalWidthMode;
  setMode(mode: TerminalWidthMode): void;
  toggleMode(): void;
  viewport: ViewportMetrics | null;
  /** Call from a container's `onLayout` handler (or pass measured metrics). */
  setViewport(viewport: ViewportMetrics): void;
  /** Calculated bounded `cols × rows` for the phone's measured viewport. */
  phoneSize: TerminalSize | null;
  /** Active target `cols × rows` for the current `mode`. */
  targetSize: TerminalSize | null;
  /** Last size applied to or synced from the host PTY. */
  appliedSize: TerminalSize | null;
  /** True while a resize RPC is currently in flight. */
  resizing: boolean;
  /** Last resize error message, if any. */
  error: string | null;
  /** Immediately flush the active target size to the host (when `canResize` is true). */
  applyNow(): Promise<void>;
  /** Clear any recorded resize error. */
  clearError(): void;
}

/**
 * Manages Fit-to-phone vs Desktop-width state, computes bounded monospace `cols × rows`
 * from measured container dimensions, and dispatches debounced `pty.resize` calls when
 * `canResize` is true.
 */
export function useTerminalViewportResize(
  options: UseTerminalViewportResizeOptions = {},
): TerminalViewportResizeState {
  const {
    initialMode = "fit-phone",
    glyph,
    desktopCols = DEFAULT_DESKTOP_WIDTH_COLS,
    desktopRows,
    hostSize = null,
    canResize = false,
    debounceMs = DEFAULT_RESIZE_DEBOUNCE_MS,
    onResize,
  } = options;

  const [mode, setMode] = useState<TerminalWidthMode>(initialMode);
  const [viewport, setViewportState] = useState<ViewportMetrics | null>(null);
  const [appliedSize, setAppliedSize] = useState<TerminalSize | null>(() => (hostSize ? clampTerminalSize(hostSize) : null));
  const [resizing, setResizing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;

  const resizerRef = useRef<DebouncedTerminalResizer | null>(null);

  const fontSize = glyph?.fontSize;
  const charWidth = glyph?.charWidth;
  const lineHeight = glyph?.lineHeight;

  const stableGlyph = useMemo<Partial<GlyphMetrics>>(
    () => ({ fontSize, charWidth, lineHeight }),
    [fontSize, charWidth, lineHeight],
  );

  const phoneSize = useMemo(
    () => calculateTerminalViewportSize(viewport, stableGlyph),
    [viewport, stableGlyph],
  );

  const targetSize = useMemo(
    () => resolveTargetTerminalSize({ mode, viewport, glyph: stableGlyph, desktopCols, desktopRows }),
    [mode, viewport, stableGlyph, desktopCols, desktopRows],
  );

  useEffect(() => {
    const controller = createDebouncedTerminalResizer({
      debounceMs,
      initialSize: hostSize,
      sendResize: async (size) => {
        if (!onResizeRef.current) return;
        setResizing(true);
        setError(null);
        try {
          await onResizeRef.current(size);
        } finally {
          setResizing(false);
        }
      },
      onApplied: (size) => {
        setAppliedSize(size);
        setError(null);
      },
      onError: (cause) => {
        setError(cause instanceof Error ? cause.message : "Could not resize terminal.");
      },
    });
    resizerRef.current = controller;
    return () => {
      controller.dispose();
      if (resizerRef.current === controller) {
        resizerRef.current = null;
      }
    };
  }, [debounceMs]);

  // Sync externally observed PTY dimensions so we don't fire redundant resize RPCs.
  const hostCols = hostSize?.cols;
  const hostRows = hostSize?.rows;
  useEffect(() => {
    if (hostCols === undefined || hostRows === undefined) return;
    const clamped = clampTerminalSize({ cols: hostCols, rows: hostRows });
    resizerRef.current?.syncExternalSize(clamped);
    setAppliedSize((prev) => (sameTerminalSize(prev, clamped) ? prev : clamped));
  }, [hostCols, hostRows]);

  // Schedule debounced resize whenever `targetSize` changes while permitted.
  const targetCols = targetSize?.cols;
  const targetRows = targetSize?.rows;
  useEffect(() => {
    if (!canResize || targetCols === undefined || targetRows === undefined || !onResizeRef.current) {
      resizerRef.current?.cancel();
      return;
    }
    resizerRef.current?.schedule({ cols: targetCols, rows: targetRows });
  }, [canResize, targetCols, targetRows]);

  const setViewport = useCallback((next: ViewportMetrics) => {
    setViewportState((prev) => {
      if (
        prev
        && prev.width === next.width
        && prev.height === next.height
        && prev.paddingX === next.paddingX
        && prev.paddingY === next.paddingY
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const toggleMode = useCallback(() => {
    setMode((prev) => (prev === "fit-phone" ? "desktop-width" : "fit-phone"));
  }, []);

  const applyNow = useCallback(async () => {
    if (!canResize || !targetSize || !onResizeRef.current) return;
    await resizerRef.current?.flush(targetSize);
  }, [canResize, targetSize]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  return {
    mode,
    setMode,
    toggleMode,
    viewport,
    setViewport,
    phoneSize,
    targetSize,
    appliedSize,
    resizing,
    error,
    applyNow,
    clearError,
  };
}
