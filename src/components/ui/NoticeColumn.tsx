import { useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore, type FocusEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { setToastsHovered } from "@/lib/toastHover";

/** Up to this many older toasts peek neatly behind/above the newest card when collapsed. */
const MAX_PEEK = 3;
const PEEK_OFFSET_PX = 10;
const PEEK_SCALE_STEP = 0.05;
const PEEK_OPACITIES = [1, 0.92, 0.8, 0.66] as const;

/**
 * Interactive composer controls that persistent error toasts and held-queue notices must stay clear of
 * so users can always read/retry errors without losing access to the held tray or Send/Stop controls.
 */
const AVOID = "[data-composer-box], [data-toast-avoid], [data-held-tray]";
const CLEARANCE = 12;
const DEFAULT_BAND = 160;
const TOP_SAFE_MARGIN = 16;
const MIN_STACK = 72;

const COLUMN = "pointer-events-none fixed z-(--z-notice) flex max-w-[calc(100vw-2rem)] flex-col gap-2";

type Place = { top: string; bottom: string; width: string; widthPx: number; right: number; bottomInset: number };
const PLACES: Record<"main" | "floating", Place> = {
  main: {
    top: "top-22 right-4 max-h-[calc(100dvh-8rem)]",
    bottom: "bottom-8 right-4 max-h-[calc(100dvh-3rem)]",
    width: "w-[380px]",
    widthPx: 380,
    right: 16,
    bottomInset: 32,
  },
  floating: {
    top: "top-22 right-3 max-h-[calc(100dvh-7rem)]",
    bottom: "bottom-3 right-3 max-h-[calc(100dvh-1.5rem)]",
    width: "w-[320px]",
    widthPx: 320,
    right: 12,
    bottomInset: 12,
  },
};

type BottomClearance = { bottom: number; maxHeight: number };

function nodeAffectsAvoid(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  return node.matches(AVOID) || node.querySelector(AVOID) !== null;
}

/**
 * Compute a lifted bottom offset when the bottom-right deck contains an error toast or a held-queue
 * tray is open and the default bottom-right zone intersects `[data-composer-box]`, `[data-held-tray]`,
 * or `[data-toast-avoid]`. Always evaluates against the default unlifted zone first and iteratively
 * clears stacked controls (e.g. held tray above composer) to prevent oscillation.
 */
function useBottomClearance(place: Place, stackElement: HTMLDivElement | null, active: boolean, expanded: boolean): BottomClearance | null {
  const [clearance, setClearance] = useState<BottomClearance | null>(null);
  const { right, bottomInset, widthPx } = place;

  useLayoutEffect(() => {
    if (!active || !stackElement) {
      setClearance(null);
      return;
    }

    const measure = () => {
      const hasErrorToast = stackElement.querySelector("[data-error-toast]") !== null;
      const avoidNodes = [...document.querySelectorAll<HTMLElement>(AVOID)];
      const hasHeldTray = avoidNodes.some((node) => node.matches("[data-held-tray]"));
      if (!hasErrorToast && !hasHeldTray) {
        setClearance((prev) => (prev === null ? prev : null));
        return;
      }

      const columnWidth = Math.min(widthPx, window.innerWidth - 2 * right);
      const zoneRight = window.innerWidth - right;
      const zoneLeft = Math.max(right, zoneRight - columnWidth);
      const defaultBottomY = window.innerHeight - bottomInset;
      const measuredHeight = Math.round(stackElement.getBoundingClientRect().height);
      const effectiveHeight = Math.max(measuredHeight, DEFAULT_BAND);

      const overlappingColumn = avoidNodes
        .map((node) => node.getBoundingClientRect())
        .filter((box) => box.width > 0 && box.height > 0 && box.right > zoneLeft && box.left < zoneRight);

      let candidateBottomY = defaultBottomY;
      for (let i = 0; i < overlappingColumn.length; i++) {
        const candidateTopY = candidateBottomY - effectiveHeight;
        const hitting = overlappingColumn.filter((box) => box.bottom > candidateTopY && box.top < candidateBottomY);
        if (!hitting.length) break;
        const nextBottomY = Math.floor(Math.min(...hitting.map((box) => box.top)) - CLEARANCE);
        if (nextBottomY >= candidateBottomY) break;
        candidateBottomY = nextBottomY;
      }

      if (candidateBottomY >= defaultBottomY) {
        setClearance((prev) => (prev === null ? prev : null));
        return;
      }

      const clampedHeight = Math.min(measuredHeight > 0 ? measuredHeight : MIN_STACK, Math.max(window.innerHeight - 2 * TOP_SAFE_MARGIN, MIN_STACK));
      const minBottomY = TOP_SAFE_MARGIN + clampedHeight;
      const finalBottomY = Math.max(candidateBottomY, minBottomY);
      const nextBottom = Math.max(bottomInset, Math.round(window.innerHeight - finalBottomY));
      const nextMaxHeight = Math.max(Math.round(finalBottomY - TOP_SAFE_MARGIN), MIN_STACK);

      setClearance((prev) =>
        prev && prev.bottom === nextBottom && prev.maxHeight === nextMaxHeight
          ? prev
          : { bottom: nextBottom, maxHeight: nextMaxHeight },
      );
    };

    measure();
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    const syncAvoidObservers = () => {
      if (!ro) return;
      ro.disconnect();
      ro.observe(stackElement);
      for (const box of document.querySelectorAll<HTMLElement>(AVOID)) ro.observe(box);
    };
    syncAvoidObservers();

    const bodyObserver = typeof MutationObserver !== "undefined"
      ? new MutationObserver((records) => {
          let relevant = false;
          for (const record of records) {
            if (record.target === stackElement || stackElement.contains(record.target)) {
              relevant = true;
              break;
            }
            for (const node of record.addedNodes) if (nodeAffectsAvoid(node)) { relevant = true; break; }
            if (relevant) break;
            for (const node of record.removedNodes) if (nodeAffectsAvoid(node)) { relevant = true; break; }
            if (relevant) break;
          }
          if (!relevant) return;
          syncAvoidObservers();
          schedule();
        })
      : null;
    if (document.body) bodyObserver?.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", schedule);

    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      ro?.disconnect();
      bodyObserver?.disconnect();
    };
  }, [active, stackElement, expanded, right, bottomInset, widthPx]);

  return clearance;
}

/** The element the toasts stack in, for a notice raised from deep in a page to join. */
let stack: HTMLElement | null = null;
const listeners = new Set<() => void>();
function setStack(element: HTMLElement | null) {
  if (stack === element) return;
  stack = element;
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Collect visible toast card elements, unwrapping any `display: contents` containers. */
function collectToastCards(root: HTMLElement): HTMLElement[] {
  const cards: HTMLElement[] = [];
  const visit = (parent: HTMLElement) => {
    for (const child of parent.children) {
      if (!(child instanceof HTMLElement)) continue;
      if (child.classList.contains("contents")) {
        visit(child);
      } else {
        cards.push(child);
      }
    }
  };
  visit(root);
  return cards;
}

function clearCardDeckStyles(card: HTMLElement) {
  card.style.position = "";
  card.style.bottom = "";
  card.style.left = "";
  card.style.right = "";
  card.style.height = "";
  card.style.overflow = "";
  card.style.zIndex = "";
  card.style.transformOrigin = "";
  card.style.transform = "";
  card.style.opacity = "";
  card.style.pointerEvents = "";
}

function applyDeckLayout(root: HTMLElement, cards: HTMLElement[], expanded: boolean) {
  const count = cards.length;
  const collapsed = count >= 2 && !expanded;

  root.dataset.noticeCount = String(count);
  root.dataset.noticeStackState = count === 0 ? "empty" : count === 1 ? "single" : collapsed ? "collapsed" : "expanded";

  if (!collapsed) {
    root.style.paddingTop = "";
    for (let i = 0; i < count; i++) {
      const card = cards[i];
      card.dataset.noticeItem = "";
      card.dataset.noticeDepth = String(count - 1 - i);
      clearCardDeckStyles(card);
    }
    return;
  }

  const front = cards[count - 1];
  const frontHeight = Math.round(front.getBoundingClientRect().height);
  const visiblePeek = Math.min(count - 1, MAX_PEEK);
  root.style.paddingTop = `${visiblePeek * PEEK_OFFSET_PX}px`;

  for (let i = 0; i < count; i++) {
    const card = cards[i];
    const depth = count - 1 - i;
    card.dataset.noticeItem = "";
    card.dataset.noticeDepth = String(depth);

    if (depth === 0) {
      card.style.position = "relative";
      card.style.bottom = "";
      card.style.left = "";
      card.style.right = "";
      card.style.height = "";
      card.style.overflow = "";
      card.style.zIndex = String(count + 10);
      card.style.transformOrigin = "center top";
      card.style.transform = "translateY(0px) scale(1)";
      card.style.opacity = "1";
      card.style.pointerEvents = "";
    } else {
      const clamped = Math.min(depth, MAX_PEEK);
      const offset = -PEEK_OFFSET_PX * clamped;
      const scale = Number((1 - PEEK_SCALE_STEP * clamped).toFixed(2));
      const opacity = depth > MAX_PEEK ? "0" : String(PEEK_OPACITIES[depth] ?? 0.66);

      card.style.position = "absolute";
      card.style.bottom = "0px";
      card.style.left = "0px";
      card.style.right = "0px";
      card.style.height = frontHeight > 0 ? `${frontHeight}px` : "";
      card.style.overflow = frontHeight > 0 ? "hidden" : "";
      card.style.zIndex = String(Math.max(1, count + 10 - depth));
      card.style.transformOrigin = "center top";
      card.style.transform = `translateY(${offset}px) scale(${scale})`;
      card.style.opacity = opacity;
      card.style.pointerEvents = "none";
    }
  }
}

/**
 * Where a window's notices show. Waiting notices (e.g. update notices) stay top right, under the
 * tabs (`waiting`). All toasts (`children` and `InNoticeColumn` portals) anchor bottom-right in a
 * compact clubbed deck that expands upward into a scrollable list on hover or keyboard focus.
 */
export function NoticeColumn({ waiting, children, window: kind = "main" }: { waiting?: ReactNode; children: ReactNode; window?: "main" | "floating" }) {
  const place = PLACES[kind];
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [count, setCount] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);

  const ref = useCallback((node: HTMLDivElement | null) => {
    setStack(node);
    setElement(node);
  }, []);

  const interacting = (hovered || focused) && count > 0;
  const expanded = interacting && count >= 2;
  const hiddenCount = !expanded && count > MAX_PEEK + 1 ? count - (MAX_PEEK + 1) : 0;
  const clearance = useBottomClearance(place, element, count > 0, expanded);

  // Reset hover/focus holds whenever the last toast leaves.
  useEffect(() => {
    if (count === 0) {
      setHovered(false);
      setFocused(false);
    }
  }, [count]);

  // Pause auto-dismiss timers while the user is hovering or focused inside the toast stack.
  useEffect(() => {
    if (!interacting) return;
    setToastsHovered(true);
    return () => setToastsHovered(false);
  }, [interacting]);

  // Keep the deck layout synchronized with mounted toast cards and front card height.
  useLayoutEffect(() => {
    if (!element) return;
    let ro: ResizeObserver | null = null;
    let observedFront: HTMLElement | null = null;

    const sync = () => {
      const cards = collectToastCards(element);
      setCount((prev) => (prev === cards.length ? prev : cards.length));
      applyDeckLayout(element, cards, expanded);

      if (typeof ResizeObserver !== "undefined") {
        const nextFront = cards.length >= 2 && !expanded ? cards[cards.length - 1] : null;
        if (nextFront !== observedFront) {
          ro?.disconnect();
          observedFront = nextFront;
          if (nextFront) {
            ro ??= new ResizeObserver(() => {
              applyDeckLayout(element, collectToastCards(element), expanded);
            });
            ro.observe(nextFront);
          }
        }
      }
    };

    sync();

    const mo = typeof MutationObserver !== "undefined"
      ? new MutationObserver((records) => {
          const relevant = records.some(
            (record) =>
              record.target === element ||
              (record.target instanceof HTMLElement && record.target.classList.contains("contents")),
          );
          if (relevant) sync();
        })
      : null;
    mo?.observe(element, { childList: true, subtree: true });

    return () => {
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [element, expanded]);

  // When expanding an overflowing deck, start scrolled to the bottom so the newest card stays under the cursor.
  useLayoutEffect(() => {
    if (!element || !expanded) return;
    element.scrollTop = element.scrollHeight;
  }, [element, expanded]);

  const refreshCount = () => {
    if (!element) return;
    const next = collectToastCards(element).length;
    setCount((prev) => (prev === next ? prev : next));
  };
  const handleMouseEnter = () => {
    refreshCount();
    setHovered(true);
  };
  const handleMouseLeave = () => {
    setHovered(false);
  };
  const handleFocus = () => {
    refreshCount();
    setFocused(true);
  };
  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setFocused(false);
    }
  };

  return (
    <>
      <div data-notice-column="top" className={cn(COLUMN, place.top, place.width)}>
        {waiting}
      </div>
      <div
        data-notice-column="bottom"
        data-notice-lifted={clearance ? "true" : undefined}
        style={clearance ? { bottom: `${clearance.bottom}px`, maxHeight: `${clearance.maxHeight}px` } : undefined}
        className={cn(COLUMN, place.bottom, place.width)}
      >
        <div
          data-notice-hover-region=""
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          className="flex min-h-0 flex-col gap-2"
        >
          {hiddenCount > 0 && (
            <div
              aria-hidden="true"
              data-notice-overflow-badge=""
              className="pointer-events-auto self-end rounded-full bg-popover px-2 py-0.5 text-2xs font-medium text-muted-foreground shadow-surface hairline"
            >
              +{hiddenCount} more
            </div>
          )}
          <div
            ref={ref}
            data-notice-stack=""
            data-notice-count={String(count)}
            data-notice-stack-state={count === 0 ? "empty" : count === 1 ? "single" : expanded ? "expanded" : "collapsed"}
            onFocus={handleFocus}
            onBlur={handleBlur}
            style={expanded && clearance ? { maxHeight: `${clearance.maxHeight}px` } : undefined}
            className={cn(
              "relative flex min-h-0 flex-col gap-2",
              count > 0 ? "pointer-events-auto" : "pointer-events-none",
              expanded ? "max-h-[60dvh] overflow-y-auto overscroll-contain scrollbar-thin" : "overflow-visible",
            )}
          >
            {children}
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * A notice raised from deep in a page (the settings' "can't save" alert) joins the window's toasts,
 * after them, in the bottom-right deck; with no notice column on the page it takes the bottom corner on its own.
 */
export function InNoticeColumn({ children }: { children: ReactNode }) {
  const target = useSyncExternalStore(subscribe, () => stack, () => null);
  return target ? createPortal(children, target) : <div className={cn(COLUMN, PLACES.main.bottom, PLACES.main.width)}>{children}</div>;
}
