import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Copy, Minus, Square, X } from "@/icons";
import { floatingWindow } from "@/lib/api";
import { inAppWindow, isFloatingWindow } from "@/lib/appWindow";
import { isMac } from "@/lib/platform";
import { cn } from "@/lib/cn";
import { WithTooltip } from "@/components/ui/tooltip";

/**
 * The window's own Minimize, Maximize and Close on Windows and Linux, where the window has no system title bar
 * (`decorations: false`): the app's top strips are the title bar there, as on a Mac. macOS keeps its traffic lights.
 *
 * Every top strip ends with one of these, and only the strip at the window's top right shows its buttons, so they sit
 * in the corner whichever views are open: the session's header, or the right panel's tabs when that panel is open.
 * The main area is an inset card a small gap in from the window's edges, so the strip at the card's top right counts
 * as the corner too; there the buttons are compact and rounded, to sit inside the card's rounded corner.
 * The floating panel has Close only, which hides it as its shortcut does.
 */
export function WindowControls({ mac = isMac }: { mac?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const shown = !mac && inAppWindow();
  const corner = useAtTopRight(ref, shown);
  const maximized = useMaximized(shown && corner);
  if (mac || !inAppWindow()) return null;
  const floating = isFloatingWindow();
  const failed = (error: unknown) => console.error("Window action failed", error);
  const window = () => getCurrentWindow();
  return (
    // Out of the layout (no box, no gap) unless this strip has the corner. There it goes to the end, unless a group
    // before it is already pushed right with ml-auto: two would split the free space between them.
    <div ref={ref} className={cn("h-full shrink-0 self-stretch", corner ? "ml-auto flex items-center gap-0.5 [.ml-auto~&]:ml-0" : "hidden")} data-testid="window-controls" data-corner={corner || undefined}>
      {corner && (
        <>
          <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-hairline" />
          {!floating && (
            <>
              <ControlButton label="Minimize" onClick={() => void window().minimize().catch(failed)}>
                <Minus />
              </ControlButton>
              <ControlButton label={maximized ? "Restore" : "Maximize"} onClick={() => void window().toggleMaximize().catch(failed)}>
                {maximized ? <Copy className="scale-x-[-1]" /> : <Square />}
              </ControlButton>
            </>
          )}
          <ControlButton label="Close" close onClick={() => void (floating ? floatingWindow.hide() : window().close()).catch(failed)}>
            <X />
          </ControlButton>
        </>
      )}
    </div>
  );
}

function ControlButton({ label, close, onClick, children }: { label: string; close?: boolean; onClick: () => void; children: React.ReactNode }) {
  // Named in the app's own tooltip, like every other title strip button, not the system's.
  return (
    <WithTooltip label={label}>
      <button
        type="button"
        aria-label={label}
        onClick={onClick}
        // Not a drag handle: a press here is the button's, and a double press does not maximize.
        onDoubleClick={(event) => event.stopPropagation()}
        className={cn(
          "flex h-7 w-8.5 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 [&_svg]:size-3.5",
          close ? "hover:bg-destructive hover:text-destructive-foreground" : "hover:bg-surface-hover hover:text-foreground",
        )}
      >
        {children}
      </button>
    </WithTooltip>
  );
}

/** The gap between the window's edges and the main area's inset card, read from its frame; 8px when unset. */
function cardGap(frame: HTMLElement): number {
  const gap = Number.parseFloat(getComputedStyle(frame).getPropertyValue("--card-gap"));
  return Number.isFinite(gap) && gap >= 0 ? gap : 8;
}

/**
 * The top strip that holds the buttons: the title bar strip they sit in (a drag region), even when they sit in a
 * button group at its end, else their own parent.
 */
function topStrip(element: HTMLElement): HTMLElement | null {
  return element.parentElement?.closest<HTMLElement>("[data-tauri-drag-region]") ?? element.parentElement;
}

/**
 * Whether the strip holding `ref` reaches the window's top right corner, or the top right corner of an inset card
 * (within the card's gap of the window's corner): the main area's card, or the right panel when it is the card at the
 * top right. At the window's own corner the strip's padding is pulled back, so the buttons meet the corner; inside a
 * card they keep it, clear of the card's rounded edge. Measured again when the strip or the window changes size.
 */
export function useAtTopRight(ref: React.RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const [corner, setCorner] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    const strip = element ? topStrip(element) : null;
    if (!enabled || !element || !strip) return;
    const measure = () => {
      const box = strip.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const atWindow = box.top <= 1 && box.width > 0 && box.right >= width - 1;
      const frame = atWindow ? null : strip.closest<HTMLElement>("[data-inset-sheet-frame], [data-right-panel]");
      const gap = frame ? cardGap(frame) : 0;
      const atSheet = !!frame && box.width > 0 && box.top <= gap + 1 && box.right >= width - gap - 1;
      element.style.marginRight = atWindow ? `-${getComputedStyle(strip).paddingRight}` : "";
      setCorner(atWindow || atSheet);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(strip);
    globalThis.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      globalThis.removeEventListener("resize", measure);
    };
  }, [ref, enabled]);
  return corner;
}

/** Whether the window is maximized now, for the middle button's mark and name. */
function useMaximized(enabled: boolean): boolean {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!enabled || !inAppWindow()) return;
    const window = getCurrentWindow();
    let stopped = false;
    const read = () => void window.isMaximized().then((value) => { if (!stopped) setMaximized(value); }).catch(() => undefined);
    read();
    const unlisten = window.onResized(read);
    return () => {
      stopped = true;
      void unlisten.then((stop) => stop());
    };
  }, [enabled]);
  return maximized;
}
