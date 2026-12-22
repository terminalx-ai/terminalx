import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FocusEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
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
const LIFTING_NOTICE = '[data-error-toast]:not([data-toast-tone="success"]), [data-local-runtime-notice]';
const MODAL_OVERLAY = "[data-dialog-overlay]";
const RELEVANT_LAYOUT = `${AVOID}, ${MODAL_OVERLAY}`;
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

/** A touch's click comes a moment after the finger lifts; the deck waits for it at most this long. */
const TOUCH_CLICK_MS = 400;

/**
 * What holds the deck where it is: the pointer over it, the focus in it, or a press under way. While held it does not
 * move, whatever the page behind it does, so a press lands on what was under it. Kept in a ref, since the page's
 * observers can run between a press and the next render.
 */
type Hold = { hover: boolean; focus: boolean; press: boolean };
const isHeld = (hold: Hold) => hold.hover || hold.focus || hold.press;

type BottomClearance = { bottom: number; maxHeight: number };

function nodeAffectsAvoid(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  if (node.matches(RELEVANT_LAYOUT)) return true;
  return node.firstElementChild !== null && node.querySelector(RELEVANT_LAYOUT) !== null;
}

/**
 * Compute a lifted bottom offset when the bottom-right deck contains an error toast or a visible
 * held-queue tray is open and the default bottom-right zone intersects `[data-composer-box]`,
 * `[data-held-tray]`, or `[data-toast-avoid]`. Always evaluates against the default unlifted zone
 * first and iteratively clears stacked controls (e.g. held tray above composer) to prevent
 * oscillation. A held deck keeps its bottom edge, and is measured again once it is let go.
 */
function useBottomClearance(
  place: Place,
  stackElement: HTMLDivElement | null,
  hoverRegionElement: HTMLDivElement | null,
  topColumnElement: HTMLDivElement | null,
  active: boolean,
  hasErrorToastHint: boolean,
  expanded: boolean,
  hold: { readonly current: Hold },
  held: boolean,
): BottomClearance | null {
  const [clearance, setClearance] = useState<BottomClearance | null>(null);
  const expandedRef = useRef(expanded);
  const heldBefore = useRef(held);
  const measureRef = useRef<((expansion?: boolean) => void) | null>(null);
  const { right, bottomInset, widthPx } = place;

  useLayoutEffect(() => {
    const hasInitialError =
      hasErrorToastHint ||
      (stackElement?.querySelector(LIFTING_NOTICE) !== null && stackElement !== null);
    const hasInitialHeldTray = document.querySelector("[data-held-tray]") !== null;
    if (!active || !stackElement || (!hasInitialError && !hasInitialHeldTray)) {
      const settle = () => {
        if (!isHeld(hold.current)) setClearance(null);
      };
      measureRef.current = active ? settle : null;
      if (active) settle();
      else setClearance(null);
      return;
    }

    let ro: ResizeObserver | null = null;
    let layoutObserver: MutationObserver | null = null;
    const disconnectObservers = () => {
      ro?.disconnect();
      layoutObserver?.disconnect();
    };

    // Respect any visible waiting notice in the top-right column when vertical space permits.
    const topLimit = (bottomY: number, needed: number) => {
      const topBox = topColumnElement?.getBoundingClientRect();
      if (!topBox || topBox.width <= 0 || topBox.height <= 0 || topBox.bottom <= TOP_SAFE_MARGIN) return TOP_SAFE_MARGIN;
      const belowTopNotice = Math.ceil(topBox.bottom) + CLEARANCE;
      return bottomY - belowTopNotice >= needed ? belowTopNotice : TOP_SAFE_MARGIN;
    };

    const measure = (cause: "layout" | "expansion" | "resize" = "layout") => {
      // The window's own resize still counts: a held place could be outside the new window.
      if (cause !== "resize" && isHeld(hold.current)) {
        // Opened up under the pointer, only its height is new; the bottom edge, and the card on it, stay.
        if (cause === "expansion") {
          setClearance((prev) => {
            if (!prev) return prev;
            const bottomY = window.innerHeight - prev.bottom;
            const maxHeight = Math.max(Math.round(bottomY - topLimit(bottomY, MIN_STACK)), MIN_STACK);
            return prev.maxHeight === maxHeight ? prev : { bottom: prev.bottom, maxHeight };
          });
        }
        return;
      }
      if (document.querySelector(MODAL_OVERLAY) !== null) {
        setClearance((prev) => (prev === null ? prev : null));
        return;
      }
      const hasErrorToast = stackElement.querySelector(LIFTING_NOTICE) !== null;
      const avoidNodes = [...document.querySelectorAll<HTMLElement>(AVOID)];
      if (!hasErrorToast && !avoidNodes.some((node) => node.matches("[data-held-tray]"))) {
        setClearance((prev) => (prev === null ? prev : null));
        disconnectObservers();
        return;
      }

      const visibleAvoid = avoidNodes
        .map((node) => ({ node, box: node.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && box.height > 0);
      const hasVisibleHeldTray = visibleAvoid.some(({ node }) => node.matches("[data-held-tray]"));
      if (!hasErrorToast && !hasVisibleHeldTray) {
        setClearance((prev) => (prev === null ? prev : null));
        return;
      }

      const columnWidth = Math.max(0, Math.min(widthPx, window.innerWidth - 2 * right));
      const zoneRight = window.innerWidth - right;
      const zoneLeft = Math.max(right, zoneRight - columnWidth);
      const defaultBottomY = window.innerHeight - bottomInset;

      const isExpanded = expandedRef.current;
      const stackHeight = Math.round(stackElement.getBoundingClientRect().height);
      const hoverHeight = hoverRegionElement ? Math.round(hoverRegionElement.getBoundingClientRect().height) : 0;
      const badgeExtra = (() => {
        if (isExpanded) return 0;
        const badge = hoverRegionElement?.querySelector<HTMLElement>("[data-notice-overflow-badge]");
        if (!badge) return 0;
        const badgeHeight = Math.round(badge.getBoundingClientRect().height);
        return badgeHeight > 0 ? badgeHeight + 8 : 0;
      })();
      const collapsedHeight = Math.max(hoverHeight, stackHeight + badgeExtra);
      const expandedMax = Math.round(window.innerHeight * 0.6);
      const naturalExpandedHeight = Math.min(Math.max(Math.round(stackElement.scrollHeight), stackHeight), expandedMax);
      const measuredHeight = isExpanded ? naturalExpandedHeight : collapsedHeight;
      const effectiveHeight = measuredHeight > 0 ? measuredHeight : DEFAULT_BAND;

      const overlappingColumn = visibleAvoid
        .map(({ box }) => box)
        .filter((box) => box.right > zoneLeft && box.left < zoneRight);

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

      const topLimitY = topLimit(candidateBottomY, isExpanded ? MIN_STACK : Math.max(MIN_STACK, collapsedHeight));

      const maxViewportHeight = Math.max(window.innerHeight - topLimitY - TOP_SAFE_MARGIN, MIN_STACK);
      const requiredHeight = isExpanded
        ? MIN_STACK
        : Math.max(MIN_STACK, Math.min(collapsedHeight > 0 ? collapsedHeight : MIN_STACK, maxViewportHeight));
      const minBottomY = topLimitY + requiredHeight;
      const finalBottomY = Math.max(candidateBottomY, minBottomY);
      const nextBottom = Math.max(bottomInset, Math.round(window.innerHeight - finalBottomY));
      const nextMaxHeight = Math.max(Math.round(finalBottomY - topLimitY), MIN_STACK);

      setClearance((prev) =>
        prev && prev.bottom === nextBottom && prev.maxHeight === nextMaxHeight
          ? prev
          : { bottom: nextBottom, maxHeight: nextMaxHeight },
      );
    };

    measureRef.current = (expansion) => measure(expansion ? "expansion" : "layout");
    const onResize = () => measure("resize");
    measure();
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };

    ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    const syncAvoidObservers = () => {
      if (!ro) return;
      ro.disconnect();
      const targets = new Set<HTMLElement>([stackElement]);
      if (hoverRegionElement) targets.add(hoverRegionElement);
      if (topColumnElement) targets.add(topColumnElement);
      for (const main of document.querySelectorAll<HTMLElement>("main")) targets.add(main);
      for (const box of document.querySelectorAll<HTMLElement>(AVOID)) {
        targets.add(box);
        if (box.parentElement) targets.add(box.parentElement);
        if (box.parentElement?.parentElement) targets.add(box.parentElement.parentElement);
        const panel = box.closest<HTMLElement>('[role="tabpanel"]');
        if (panel) targets.add(panel);
        const section = box.closest<HTMLElement>("section");
        if (section) targets.add(section);
      }
      for (const target of targets) ro.observe(target);
    };

    const syncLayoutMutationObservers = () => {
      if (!layoutObserver) return;
      layoutObserver.disconnect();
      // Observe only narrow, relevant roots — never subtree:true across all of document.body.
      layoutObserver.observe(stackElement, { childList: true, subtree: true });
      if (hoverRegionElement) layoutObserver.observe(hoverRegionElement, { childList: true, subtree: false });
      if (topColumnElement) layoutObserver.observe(topColumnElement, { childList: true, subtree: true });
      if (document.body) layoutObserver.observe(document.body, { childList: true, subtree: false });
      const mains = document.querySelectorAll<HTMLElement>("main");
      for (const main of mains) {
        if (!main.contains(stackElement)) layoutObserver.observe(main, { childList: true, subtree: true });
      }
      for (const box of document.querySelectorAll<HTMLElement>(AVOID)) {
        const parent = box.parentElement;
        if (parent && parent !== document.body && !parent.closest("main")) {
          layoutObserver.observe(parent, { childList: true, subtree: false });
        }
      }
    };

    layoutObserver = typeof MutationObserver !== "undefined"
      ? new MutationObserver((records) => {
          let relevant = false;
          for (const record of records) {
            if (
              record.target === stackElement ||
              stackElement.contains(record.target) ||
              (hoverRegionElement && (record.target === hoverRegionElement || hoverRegionElement.contains(record.target))) ||
              (topColumnElement && (record.target === topColumnElement || topColumnElement.contains(record.target)))
            ) {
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
          syncLayoutMutationObservers();
          schedule();
        })
      : null;

    syncAvoidObservers();
    syncLayoutMutationObservers();
    window.addEventListener("resize", onResize);

    return () => {
      measureRef.current = null;
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("resize", onResize);
      disconnectObservers();
    };
  }, [active, hasErrorToastHint, stackElement, hoverRegionElement, topColumnElement, right, bottomInset, widthPx, hold]);

  useLayoutEffect(() => {
    const changed = expandedRef.current !== expanded;
    const letGo = heldBefore.current && !held;
    expandedRef.current = expanded;
    heldBefore.current = held;
    if ((changed || letGo) && active) measureRef.current?.(changed);
  }, [active, expanded, held]);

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

/** How far a card's top is from the deck's bottom edge, by layout alone: cards also move by transforms, which end. */
const aboveBottom = (root: HTMLElement, card: HTMLElement) => root.offsetHeight + root.scrollTop - card.offsetTop;

/**
 * Where a window's notices show. Optional top-right `waiting` notices stay under the tabs, while
 * all in-app notices and toasts — including update notices (`children` and `InNoticeColumn`
 * portals) — anchor bottom-right in a compact clubbed deck that expands upward into a scrollable
 * list on hover or keyboard focus.
 */
export function NoticeColumn({ waiting, children, window: kind = "main" }: { waiting?: ReactNode; children: ReactNode; window?: "main" | "floating" }) {
  const place = PLACES[kind];
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [hoverRegion, setHoverRegion] = useState<HTMLDivElement | null>(null);
  const [topColumn, setTopColumn] = useState<HTMLDivElement | null>(null);
  const [count, setCount] = useState(0);
  const [hasErrorToast, setHasErrorToast] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pressed, setPressed] = useState(false);
  const hold = useRef<Hold>({ hover: false, focus: false, press: false });
  /** The card being used, and where it stood: what comes and goes around it must not move it. */
  const anchor = useRef<{ card: HTMLElement; above: number } | null>(null);
  const known = useRef<Set<HTMLElement>>(new Set());
  const endPress = useRef<(() => void) | null>(null);

  const ref = useCallback((node: HTMLDivElement | null) => {
    setStack(node);
    setElement(node);
  }, []);

  const interacting = (hovered || focused || pressed) && count > 0;
  const expanded = interacting && count >= 2;
  const hiddenCount = !expanded && count > MAX_PEEK + 1 ? count - (MAX_PEEK + 1) : 0;
  const clearance = useBottomClearance(place, element, hoverRegion, topColumn, count > 0, hasErrorToast, expanded, hold, interacting);

  // Reset hover/focus holds whenever the last toast leaves.
  useEffect(() => {
    if (count === 0) {
      hold.current = { hover: false, focus: false, press: false };
      endPress.current?.();
      setHovered(false);
      setFocused(false);
      setPressed(false);
    }
  }, [count]);
  useEffect(() => () => endPress.current?.(), []);

  // A toast that is gone from under the pointer sends no leave: the next move elsewhere says it.
  useEffect(() => {
    if (!hovered || !hoverRegion) return;
    const onMove = (event: PointerEvent) => {
      if (event.target instanceof Node && hoverRegion.contains(event.target)) return;
      hold.current.hover = false;
      setHovered(false);
    };
    document.addEventListener("pointermove", onMove, true);
    return () => document.removeEventListener("pointermove", onMove, true);
  }, [hovered, hoverRegion]);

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

    /** What arrived goes on top, away from the card in use; what else moved that card is taken back. */
    const keepAnchor = (root: HTMLElement, cards: HTMLElement[]) => {
      if (known.current.size > 0) {
        let top = Math.min(0, ...cards.map((card) => Number(card.style.order) || 0));
        for (const card of cards) if (!known.current.has(card)) card.style.order = String(--top);
      }
      const at = anchor.current;
      if (!at) return;
      // The card itself is gone, by its own button most likely: the others close up.
      if (!root.contains(at.card)) {
        anchor.current = null;
        return;
      }
      const moved = at.above - aboveBottom(root, at.card);
      if (moved === 0) return;
      root.scrollTop += moved;
      const left = at.above - aboveBottom(root, at.card);
      if (left !== 0) {
        const room = Math.max(0, (Number.parseInt(root.style.paddingBottom, 10) || 0) + left);
        root.style.paddingBottom = room ? `${room}px` : "";
      }
    };

    const sync = () => {
      const cards = collectToastCards(element);
      setCount((prev) => (prev === cards.length ? prev : cards.length));
      const nextHasError = element.querySelector('[data-error-toast]:not([data-toast-tone="success"])') !== null;
      setHasErrorToast((prev) => (prev === nextHasError ? prev : nextHasError));
      const held = isHeld(hold.current);
      // Held, a second toast opens the deck at once and never lands on the one in use.
      applyDeckLayout(element, cards, expanded || held);
      if (held) keepAnchor(element, cards);
      else {
        anchor.current = null;
        element.style.paddingBottom = "";
        for (const card of cards) card.style.order = "";
      }
      known.current = new Set(cards);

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
              record.type === "attributes" ||
              record.target === element ||
              (record.target instanceof HTMLElement && record.target.classList.contains("contents")),
          );
          if (!relevant) return;
          // A removed card takes the focus with it and sends no blur.
          if (hold.current.focus && records.some((record) => record.removedNodes.length > 0) && !element.contains(document.activeElement)) {
            hold.current.focus = false;
            setFocused(false);
          }
          sync();
        })
      : null;
    mo?.observe(element, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-error-toast", "data-toast-tone"] });

    return () => {
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [element, expanded, interacting]);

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
  /** Remember the card that is being used, for `keepAnchor`. */
  const noteAnchor = (target: EventTarget | null) => {
    if (!element || !(target instanceof Node)) return;
    const card = collectToastCards(element).find((candidate) => candidate.contains(target));
    if (card) anchor.current = { card, above: aboveBottom(element, card) };
  };
  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    refreshCount();
    noteAnchor(event.target);
    endPress.current?.();
    hold.current.press = true;
    setPressed(true);
    let timer: number | undefined;
    const stop = () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", end, true);
      window.removeEventListener("blur", end);
      window.removeEventListener("click", onClick, true);
      endPress.current = null;
    };
    const end = () => {
      stop();
      hold.current.press = false;
      setPressed(false);
    };
    // The click follows the release, at once for a mouse and a moment later for a finger; its own handlers run first.
    const onUp = (up: PointerEvent) => { timer = window.setTimeout(end, up.pointerType === "touch" ? TOUCH_CLICK_MS : 0); };
    const onClick = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(end, 0);
    };
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", end, true);
    window.addEventListener("blur", end);
    window.addEventListener("click", onClick, true);
    endPress.current = stop;
  };
  const handleMouseEnter = () => {
    hold.current.hover = true;
    refreshCount();
    setHovered(true);
  };
  const handleMouseLeave = () => {
    hold.current.hover = false;
    setHovered(false);
  };
  const handleFocus = (event: FocusEvent<HTMLDivElement>) => {
    hold.current.focus = true;
    noteAnchor(event.target);
    refreshCount();
    setFocused(true);
  };
  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      hold.current.focus = false;
      setFocused(false);
    }
  };

  return (
    <>
      <div ref={setTopColumn} data-notice-column="top" className={cn(COLUMN, place.top, place.width)}>
        {waiting}
      </div>
      <div
        data-notice-column="bottom"
        data-notice-lifted={clearance ? "true" : undefined}
        style={clearance ? { bottom: `${clearance.bottom}px`, maxHeight: `${clearance.maxHeight}px` } : undefined}
        className={cn(COLUMN, place.bottom, place.width)}
      >
        <div
          ref={setHoverRegion}
          data-notice-hover-region=""
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          onPointerDownCapture={handlePointerDown}
          onPointerOver={(event) => noteAnchor(event.target)}
          className={cn("flex flex-col gap-2", expanded ? "min-h-0" : "shrink-0")}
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
            onScroll={() => { if (element && anchor.current) anchor.current.above = aboveBottom(element, anchor.current.card); }}
            onBlur={handleBlur}
            style={expanded && clearance ? { maxHeight: `min(60dvh, ${clearance.maxHeight}px)` } : undefined}
            className={cn(
              "relative flex flex-col gap-2",
              count > 0 ? "pointer-events-auto" : "pointer-events-none",
              expanded ? "min-h-0 max-h-[60dvh] overflow-y-auto overscroll-contain scrollbar-thin" : "shrink-0 overflow-visible",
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
