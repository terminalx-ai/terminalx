import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { useShortcut } from "@/lib/hotkeys";
import { getPrefs, setPrefs, usePrefs } from "@/lib/prefs";
import { useReducedMotion } from "@/lib/reducedMotion";
import { TerminalDock, type DockDrawer } from "./TerminalDock";

export const DRAWER_MIN_HEIGHT = 120;
/** The most of the chat column the drawer may take. */
export const DRAWER_MAX_SHARE = 0.75;
/** Used until the column has been measured. */
const UNMEASURED_MAX = 800;
const KEY_STEP = 24;
const KEY_STEP_LARGE = 64;

export function drawerMaxHeight(column: number): number {
  const max = column > 0 ? Math.floor(column * DRAWER_MAX_SHARE) : UNMEASURED_MAX;
  return Math.max(DRAWER_MIN_HEIGHT, max);
}

/** A height kept between 120px and 75% of the column (never below the minimum, however short the column). */
export function clampDrawerHeight(height: number, column: number): number {
  return Math.round(Math.max(DRAWER_MIN_HEIGHT, Math.min(drawerMaxHeight(column), height)));
}

export function toggleTerminalDrawer() {
  setPrefs({ terminalDrawerOpen: !getPrefs().terminalDrawerOpen });
}

/**
 * The session's terminals in a drawer under the chat and its composer: the
 * same dock (Setup, Run, terminals, Device), opened from the header or with
 * Ctrl+`. Open state and height are preferences, so every session opens it
 * the same; the shells stay the session's own.
 *
 * Closed, it keeps the dock mounted (invisible and inert), so a shell never
 * remounts or flashes when the drawer comes back. Its space grows and shrinks
 * with the motion tokens while the dock slides with its top edge; the
 * system's Reduce motion turns that off. It is resized from
 * its top edge, saved when the drag ends.
 */
export function TerminalDrawer({ sessionId, cwd }: { sessionId: string; cwd: string }) {
  const prefs = usePrefs();
  const open = prefs.terminalDrawerOpen;
  const reduced = useReducedMotion();
  const motion = !reduced;
  const root = useRef<HTMLDivElement>(null);
  const [column, setColumn] = useState(0);
  const [height, setHeight] = useState(prefs.terminalDrawerHeight);
  const [maximized, setMaximized] = useState(false);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ y: number; h: number; last: number } | null>(null);

  // Another window (or a reset) changed the saved height.
  useEffect(() => setHeight(prefs.terminalDrawerHeight), [prefs.terminalDrawerHeight]);

  // The chat column's height bounds the drawer.
  useLayoutEffect(() => {
    const parent = root.current?.parentElement;
    if (!parent) return;
    const measure = () => setColumn(parent.getBoundingClientRect().height);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);

  // Closing from inside the terminal hands focus to the composer, rather than letting it fall to the page.
  useLayoutEffect(() => {
    if (open || !root.current?.contains(document.activeElement)) return;
    const composers = [...document.querySelectorAll<HTMLElement>("[data-composer]")];
    (composers.find((el) => el.getClientRects().length) ?? composers[0])?.focus({ preventScroll: true });
  }, [open]);

  const max = drawerMaxHeight(column);
  const shown = maximized ? max : clampDrawerHeight(height, column);

  const close = useCallback(() => setPrefs({ terminalDrawerOpen: false }), []);
  const toggleMaximize = useCallback(() => setMaximized((prev) => !prev), []);
  useShortcut("session.toggleTerminalDrawer", toggleTerminalDrawer);

  const drawer = useMemo<DockDrawer>(
    () => ({ open, maximized, onToggleMaximize: toggleMaximize, onClose: close }),
    [open, maximized, toggleMaximize, close],
  );

  const resizeTo = (next: number) => {
    setMaximized(false);
    setHeight(next);
  };
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    drag.current = { y: e.clientY, h: shown, last: shown };
    setDragging(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    d.last = clampDrawerHeight(d.h - (e.clientY - d.y), column);
    resizeTo(d.last);
  };
  const onPointerUp = () => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    setDragging(false);
    setPrefs({ terminalDrawerHeight: d.last });
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    const next =
      e.key === "ArrowUp" ? clampDrawerHeight(shown + step, column)
      : e.key === "ArrowDown" ? clampDrawerHeight(shown - step, column)
      : e.key === "Home" ? DRAWER_MIN_HEIGHT
      : e.key === "End" ? max
      : null;
    if (next === null) return;
    e.preventDefault();
    resizeTo(next);
    setPrefs({ terminalDrawerHeight: next });
  };

  return (
    <div
      ref={root}
      data-testid="terminal-drawer"
      // The dock's own row of tabs: Close Tab here is not the right panel's.
      data-panel-dock=""
      data-state={open ? "open" : "closed"}
      aria-hidden={!open || undefined}
      inert={!open}
      className={cn(
        // Its space opens from nothing (no layout shift beyond the chat gliding up); visibility flips after the slide.
        "relative shrink-0 overflow-hidden",
        motion && !dragging ? "transition-[height,visibility] duration-(--duration-panel) ease-(--ease-out-soft)" : "transition-none",
        !open && "invisible",
      )}
      style={{ height: open ? shown : 0 }}
    >
      {/* Full height whatever the space, pinned to the bottom: the top edge leads as it slides. */}
      <div
        className="absolute inset-x-0 bottom-0 flex flex-col bg-card shadow-[inset_0_1px_0_var(--hairline)]"
        style={{ height: shown }}
      >
        {open && (
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize terminal drawer"
            aria-valuemin={DRAWER_MIN_HEIGHT}
            aria-valuemax={max}
            aria-valuenow={shown}
            tabIndex={0}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onKeyDown={onKeyDown}
            className="absolute inset-x-0 top-0 z-10 h-1.5 cursor-row-resize outline-none transition-colors hover:bg-ring/30 focus-visible:bg-ring/50"
          />
        )}
        <div className="@container flex min-h-0 flex-1 flex-col">
          <TerminalDock sessionId={sessionId} cwd={cwd} drawer={drawer} />
        </div>
      </div>
    </div>
  );
}
