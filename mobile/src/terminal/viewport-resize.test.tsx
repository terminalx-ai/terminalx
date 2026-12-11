// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  calculateTerminalViewportSize,
  clampTerminalSize,
  createDebouncedTerminalResizer,
  DEFAULT_DESKTOP_WIDTH_COLS,
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  formatTerminalSize,
  isValidTerminalSize,
  PTY_MAX_COLS,
  PTY_MAX_ROWS,
  PTY_MIN_COLS,
  PTY_MIN_ROWS,
  resolveGlyphMetrics,
  resolveTargetTerminalSize,
  useTerminalViewportResize,
  type TerminalViewportResizeState,
} from "./viewport-resize";

describe("terminal viewport resize math (PRO-633)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("clamps cols to 20..300 and rows to 5..120 and handles non-finite inputs", () => {
    expect(clampTerminalSize({ cols: 5, rows: 1 })).toEqual({ cols: PTY_MIN_COLS, rows: PTY_MIN_ROWS });
    expect(clampTerminalSize({ cols: 999, rows: 500 })).toEqual({ cols: PTY_MAX_COLS, rows: PTY_MAX_ROWS });
    expect(clampTerminalSize({ cols: 82.9, rows: 29.7 })).toEqual({ cols: 82, rows: 29 });
    expect(clampTerminalSize({ cols: Number.NaN, rows: Number.POSITIVE_INFINITY })).toEqual({
      cols: DEFAULT_TERMINAL_COLS,
      rows: DEFAULT_TERMINAL_ROWS,
    });
    expect(clampTerminalSize(null)).toEqual({ cols: DEFAULT_TERMINAL_COLS, rows: DEFAULT_TERMINAL_ROWS });
  });

  it("validates integer bounded sizes", () => {
    expect(isValidTerminalSize({ cols: 20, rows: 5 })).toBe(true);
    expect(isValidTerminalSize({ cols: 300, rows: 120 })).toBe(true);
    expect(isValidTerminalSize({ cols: 19, rows: 24 })).toBe(false);
    expect(isValidTerminalSize({ cols: 301, rows: 24 })).toBe(false);
    expect(isValidTerminalSize({ cols: 80, rows: 4 })).toBe(false);
    expect(isValidTerminalSize({ cols: 80, rows: 121 })).toBe(false);
    expect(isValidTerminalSize({ cols: 80.5, rows: 24 })).toBe(false);
    expect(isValidTerminalSize(null)).toBe(false);
  });

  it("calculates monospace cols × rows from viewport and glyph metrics with padding", () => {
    // 390pt iPhone width - 16pt horizontal padding = 374pt; charWidth 7.8 -> 47 cols.
    // 600pt height - 16pt vertical padding = 584pt; lineHeight 18 -> 32 rows.
    const size = calculateTerminalViewportSize(
      { width: 390, height: 600, paddingX: 16, paddingY: 16 },
      { fontSize: 13, charWidth: 7.8, lineHeight: 18 },
    );
    expect(size).toEqual({ cols: 47, rows: 32 });
    expect(formatTerminalSize(size)).toBe("47 × 32");
    expect(formatTerminalSize(null)).toBe("—");
  });

  it("uses heuristic glyph metrics when explicit cell dimensions are omitted", () => {
    const metrics = resolveGlyphMetrics({ fontSize: 14 });
    expect(metrics.charWidth).toBeCloseTo(8.4, 5);
    expect(metrics.lineHeight).toBe(Math.ceil(14 * 1.35));
    expect(calculateTerminalViewportSize({ width: 0, height: 400 }, { fontSize: 14 })).toBeNull();
    expect(calculateTerminalViewportSize({ width: 320, height: -10 }, { fontSize: 14 })).toBeNull();
  });

  it("resolves Fit-to-phone vs Desktop-width target sizes", () => {
    const viewport = { width: 360, height: 480, paddingX: 16, paddingY: 16 };
    const glyph = { fontSize: 13, charWidth: 8, lineHeight: 18 };
    expect(resolveTargetTerminalSize({ mode: "fit-phone", viewport, glyph })).toEqual({ cols: 43, rows: 25 });
    expect(resolveTargetTerminalSize({ mode: "desktop-width", viewport, glyph })).toEqual({
      cols: DEFAULT_DESKTOP_WIDTH_COLS,
      rows: 25,
    });
    expect(
      resolveTargetTerminalSize({ mode: "desktop-width", viewport, glyph, desktopCols: 140, desktopRows: 40 }),
    ).toEqual({ cols: 140, rows: 40 });
  });

  it("debounces rapid schedules, clamps bounds, and deduplicates identical sizes", async () => {
    vi.useFakeTimers();
    const sendResize = vi.fn().mockResolvedValue(undefined);
    const onApplied = vi.fn();

    const resizer = createDebouncedTerminalResizer({
      debounceMs: 150,
      initialSize: { cols: 80, rows: 24 },
      sendResize,
      onApplied,
    });

    // Unchanged from initial size -> no-op.
    resizer.schedule({ cols: 80, rows: 24 });
    await vi.advanceTimersByTimeAsync(200);
    expect(sendResize).not.toHaveBeenCalled();

    // Burst of orientation/keyboard updates coalesces to the final bounded target.
    resizer.schedule({ cols: 50, rows: 20 });
    await vi.advanceTimersByTimeAsync(50);
    resizer.schedule({ cols: 10, rows: 2 }); // clamps to 20 x 5
    await vi.advanceTimersByTimeAsync(50);
    resizer.schedule({ cols: 48, rows: 30 });
    expect(resizer.pending()).toEqual({ cols: 48, rows: 30 });
    expect(sendResize).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(150);
    expect(sendResize).toHaveBeenCalledTimes(1);
    expect(sendResize).toHaveBeenCalledWith({ cols: 48, rows: 30 });
    expect(onApplied).toHaveBeenCalledWith({ cols: 48, rows: 30 });
    expect(resizer.lastApplied()).toEqual({ cols: 48, rows: 30 });

    // Re-scheduling the same size does not emit another RPC.
    resizer.schedule({ cols: 48, rows: 30 });
    await vi.advanceTimersByTimeAsync(200);
    expect(sendResize).toHaveBeenCalledTimes(1);

    resizer.dispose();
  });

  it("syncExternalSize suppresses redundant RPCs and flush bypasses debounce", async () => {
    vi.useFakeTimers();
    const sendResize = vi.fn().mockResolvedValue(undefined);
    const resizer = createDebouncedTerminalResizer({ debounceMs: 200, sendResize });

    resizer.schedule({ cols: 60, rows: 22 });
    resizer.syncExternalSize({ cols: 60, rows: 22 });
    await vi.advanceTimersByTimeAsync(300);
    expect(sendResize).not.toHaveBeenCalled();

    await resizer.flush({ cols: 500, rows: 200 });
    expect(sendResize).toHaveBeenCalledWith({ cols: PTY_MAX_COLS, rows: PTY_MAX_ROWS });
    resizer.dispose();
  });

  it("useTerminalViewportResize gates resize dispatch on canResize and toggles width mode", async () => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.append(container);
    const root: Root = createRoot(container);
    const onResize = vi.fn().mockResolvedValue(undefined);
    let latest!: TerminalViewportResizeState;

    function Harness({ canResize }: { canResize: boolean }) {
      latest = useTerminalViewportResize({
        initialMode: "fit-phone",
        glyph: { fontSize: 13, charWidth: 8, lineHeight: 18 },
        desktopCols: 120,
        canResize,
        debounceMs: 100,
        onResize,
      });
      return null;
    }

    try {
      await act(async () => {
        root.render(<Harness canResize={false} />);
      });

      await act(async () => {
        latest.setViewport({ width: 392, height: 556, paddingX: 16, paddingY: 16 });
      });
      expect(latest.phoneSize).toEqual({ cols: 47, rows: 30 });
      expect(latest.targetSize).toEqual({ cols: 47, rows: 30 });

      // Viewer / no lease -> never calls onResize.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(onResize).not.toHaveBeenCalled();

      // Grant resize permission -> debounced resize fires.
      await act(async () => {
        root.render(<Harness canResize={true} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120);
      });
      expect(onResize).toHaveBeenCalledTimes(1);
      expect(onResize).toHaveBeenLastCalledWith({ cols: 47, rows: 30 });
      expect(latest.appliedSize).toEqual({ cols: 47, rows: 30 });

      // Toggle to desktop-width -> resizes to 120 x 30.
      await act(async () => {
        latest.toggleMode();
      });
      expect(latest.mode).toBe("desktop-width");
      expect(latest.targetSize).toEqual({ cols: 120, rows: 30 });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(120);
      });
      expect(onResize).toHaveBeenCalledTimes(2);
      expect(onResize).toHaveBeenLastCalledWith({ cols: 120, rows: 30 });
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
