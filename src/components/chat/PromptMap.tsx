import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { ChevronDown, ChevronUp } from "@/icons";
import { cn } from "@/lib/cn";
import { hasEscapeOverlay, useHotkey } from "@/lib/hotkeys";
import { bindingText, useKeymap } from "@/lib/shortcuts";
import { messageTime, type Turn } from "@/lib/transcript";
import { continuationLabel } from "@terminalx/portable/continuation";

/** Below this many prompts there is nothing to find again: no map. */
const MIN_PROMPTS = 2;
/** Minimum and maximum edge-fade lengths for scrollable long-session rails. */
const MIN_FADE_PX = 12;
const MAX_FADE_PX = 32;
/** Keep clicked dot locked briefly while smooth scroll settles so intermediate dots do not flicker. */
const JUMP_LOCK_MS = 650;
/** Minimum breathing room from the rail's top and bottom edges when clamping the preview popover. */
const TOOLTIP_EDGE_PAD_PX = 8;

export type PromptStatus = "idle" | "running" | "error" | "pending";

interface PromptEntry {
  turn: Turn;
  key: string;
  text: string;
  status: PromptStatus;
}

function derivePromptStatus(
  turn: Turn,
  isLastPrompt: boolean,
  live: boolean,
  progressing: boolean,
  hasPendingAsk: boolean,
): PromptStatus {
  if (isLastPrompt && hasPendingAsk) return "pending";
  if (turn.live && (live || progressing)) return "running";
  const status = turn.completed?.status;
  if (status && status !== "ok" && status !== "aborted") return "error";
  if (!turn.completed && !turn.live && turn.work.some((item) => item.kind === "error")) return "error";
  return "idle";
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

const STATUS_META: Record<Exclude<PromptStatus, "idle">, { label: string; dotClass: string; textClass: string }> = {
  running: { label: "Running", dotClass: "bg-info", textClass: "text-info" },
  pending: { label: "Needs input", dotClass: "bg-warning", textClass: "text-warning" },
  error: { label: "Failed", dotClass: "bg-destructive", textClass: "text-destructive" },
};

/**
 * The reader's prompts as circular dots down the transcript's right edge, one
 * per turn that has one. The dot of the prompt being read is brighter; hovering
 * or focusing a dot shows its prompt beside it, and a click or Enter/Space
 * jumps back to that turn.
 *
 * Dots keep fixed spacing however long the session runs: past the rail's height
 * it scrolls with adaptive edge fade masks, following the active dot unless the
 * pointer is on the rail. A wheel over the rail scrolls the rail, not the
 * transcript.
 */
export const PromptMap = memo(function PromptMap({
  turns,
  scroller,
  onJump,
  locate,
  footerHeight = 0,
  live = false,
  progressing = false,
  hasPendingAsk = false,
  jumpSignal = null,
}: {
  turns: Turn[];
  scroller: RefObject<HTMLDivElement | null>;
  onJump: (key: string) => void;
  /**
   * The index in `turns` of the turn under the reading line. A transcript
   * that draws only the turns near the view says it from its own layout;
   * without it, the drawn turns are measured.
   */
  locate?: () => number;
  /** Height of floating footer/composer over the scroller's bottom, for accurate visible reading line. */
  footerHeight?: number;
  /** Whether the session is actively live. */
  live?: boolean;
  /** Whether the active turn is currently progressing/streaming. */
  progressing?: boolean;
  /** Whether the active session has a pending approval or question card. */
  hasPendingAsk?: boolean;
  /** External jump notification (e.g. Alt+Shift+Up/Down) so the active dot locks without flicker. */
  jumpSignal?: { key: string; seq: number } | null;
}) {
  const keymap = useKeymap();
  const prevBinding = keymap["chat.previousPrompt"]?.[0];
  const nextBinding = keymap["chat.nextPrompt"]?.[0];
  const prevLabel = prevBinding ? `Previous prompt (${bindingText(prevBinding)})` : "Previous prompt";
  const nextLabel = nextBinding ? `Next prompt (${bindingText(nextBinding)})` : "Next prompt";

  const prompts = useMemo<PromptEntry[]>(() => {
    const withPrompt = turns.filter((t) => t.prompt?.text.trim());
    const lastIdx = withPrompt.length - 1;
    return withPrompt.map((turn, idx) => ({
      turn,
      key: turn.key,
      // A provider-switch handoff is named by where it came from, not by its historical context.
      text: continuationLabel(turn.prompt!.text) ?? turn.prompt!.text.trim(),
      status: derivePromptStatus(turn, idx === lastIdx, live, progressing, hasPendingAsk),
    }));
  }, [turns, live, progressing, hasPendingAsk]);

  const promptsRef = useRef(prompts);
  promptsRef.current = prompts;
  const locateRef = useRef(locate);
  locateRef.current = locate;
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const footerHeightRef = useRef(footerHeight);
  footerHeightRef.current = footerHeight;

  const [current, setCurrent] = useState<string | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [hovered, setHovered] = useState<{ key: string; rawTop: number } | null>(null);
  const [clampedTop, setClampedTop] = useState<number | null>(null);
  const [fade, setFade] = useState({ top: false, bottom: false, size: MAX_FADE_PX });

  const nav = useRef<HTMLElement>(null);
  const rail = useRef<HTMLOListElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const pointerOnRail = useRef(false);
  const followed = useRef(false);
  const jumpLock = useRef<{ key: string; until: number } | null>(null);
  const jumpLockTimer = useRef<number | null>(null);
  /** Remembers the explicitly selected dot in a short, non-overflowing chat until a new prompt arrives or scrolling begins. */
  const pickedInShortChat = useRef<string | null>(null);
  const lastPromptKey = prompts[prompts.length - 1]?.key ?? null;
  const prevLastPromptKey = useRef<string | null>(lastPromptKey);
  if (prevLastPromptKey.current !== lastPromptKey) {
    prevLastPromptKey.current = lastPromptKey;
    pickedInShortChat.current = null;
  }
  const measureScrollRef = useRef<() => void>(() => {});

  const hoveredRef = useRef(hovered);
  hoveredRef.current = hovered;
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;

  // Capture Escape before lower-priority session shortcuts (e.g. session.interrupt)
  // while a preview popover is open, unless a modal/menu overlay is above it.
  useHotkey(
    "escape",
    () => {
      if (!hoveredRef.current || hasEscapeOverlay()) return false;
      setHovered(null);
    },
    { enabled: hovered !== null, global: true, priority: 20 },
  );

  const clearJumpLock = useCallback(() => {
    jumpLock.current = null;
    if (jumpLockTimer.current !== null) {
      window.clearTimeout(jumpLockTimer.current);
      jumpLockTimer.current = null;
    }
  }, []);

  const engageJumpLock = useCallback(
    (key: string) => {
      clearJumpLock();
      pickedInShortChat.current = key;
      jumpLock.current = { key, until: Date.now() + JUMP_LOCK_MS };
      setCurrent(key);
      jumpLockTimer.current = window.setTimeout(() => {
        jumpLock.current = null;
        jumpLockTimer.current = null;
        measureScrollRef.current();
      }, JUMP_LOCK_MS);
    },
    [clearJumpLock],
  );

  useEffect(() => clearJumpLock, [clearJumpLock]);

  // Synchronize external prompt jumps (such as Alt+Shift+Up/Down) with the same
  // flicker-free active-dot lock used by direct dot clicks.
  useEffect(() => {
    if (!jumpSignal?.key) return;
    if (!promptsRef.current.some((entry) => entry.key === jumpSignal.key)) return;
    engageJumpLock(jumpSignal.key);
  }, [jumpSignal?.seq, jumpSignal?.key, engageJumpLock]);

  const measureFade = useCallback(() => {
    const el = rail.current;
    if (!el) return;
    const top = el.scrollTop > 1;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    const size = Math.min(MAX_FADE_PX, Math.max(MIN_FADE_PX, Math.floor(el.clientHeight * 0.16)));
    setFade((f) => (f.top === top && f.bottom === bottom && f.size === size ? f : { top, bottom, size }));
  }, []);

  // One stable set of handlers serves every dot, reading the latest hover,
  // prompts and jump target through refs, so a dot redraws only when its own
  // prompt, number, status, highlight or roving tabindex changes (#727).
  const actions = useMemo<MarkActions>(() => {
    const show = (button: HTMLElement, key: string) => {
      const box = nav.current?.getBoundingClientRect();
      const mark = button.getBoundingClientRect();
      setHovered({ key, rawTop: mark.top + mark.height / 2 - (box?.top ?? 0) });
    };
    const focusAt = (targetIndex: number) => {
      const list = promptsRef.current;
      if (!list.length) return;
      const clamped = Math.max(0, Math.min(list.length - 1, targetIndex));
      const target = list[clamped];
      setFocusedKey(target.key);
      const button = rail.current?.querySelector<HTMLButtonElement>(
        `[data-key="${CSS.escape(target.key)}"] button`,
      );
      if (button) {
        button.focus({ preventScroll: false });
        show(button, target.key);
      }
    };
    const jump = (key: string) => {
      engageJumpLock(key);
      onJumpRef.current(key);
    };
    return {
      jump,
      show,
      move: (button, key) => {
        if (hoveredRef.current?.key !== key) show(button, key);
      },
      hide: () => setHovered(null),
      focus: (button, key) => {
        setFocusedKey(key);
        show(button, key);
      },
      keyDown: (event, index, key) => {
        const list = promptsRef.current;
        if (event.key === "ArrowUp") {
          event.preventDefault();
          focusAt(index - 1);
        } else if (event.key === "ArrowDown") {
          event.preventDefault();
          focusAt(index + 1);
        } else if (event.key === "Home") {
          event.preventDefault();
          focusAt(0);
        } else if (event.key === "End") {
          event.preventDefault();
          focusAt(list.length - 1);
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          jump(key);
        } else if (event.key === "Escape") {
          if (hoveredRef.current) {
            event.preventDefault();
            event.stopPropagation();
            setHovered(null);
          }
        }
      },
    };
  }, [engageJumpLock]);

  // Clamp the preview popover inside the rail's vertical bounds before paint so
  // the top-most and bottom-most dots never clip off-screen or behind the composer.
  useLayoutEffect(() => {
    if (!hovered) {
      setClampedTop(null);
      return;
    }
    const navRect = nav.current?.getBoundingClientRect();
    const tipRect = tooltipRef.current?.getBoundingClientRect();
    const navHeight = navRect?.height ?? 0;
    const tipHeight = tipRect?.height ?? 0;
    if (navHeight > 0 && tipHeight > 0) {
      const half = tipHeight / 2;
      const minTop = Math.min(navHeight / 2, half + TOOLTIP_EDGE_PAD_PX);
      const maxTop = Math.max(minTop, navHeight - half - TOOLTIP_EDGE_PAD_PX);
      setClampedTop(Math.min(Math.max(hovered.rawTop, minTop), maxTop));
    } else {
      setClampedTop(hovered.rawTop);
    }
  }, [hovered]);

  // Keep the lit dot in the middle of the rail, unless the pointer is on it:
  // the dots never move out from under the reader's cursor.
  useEffect(() => {
    const el = rail.current;
    if (!el || !current || pointerOnRail.current) return;
    const mark = el.querySelector<HTMLElement>(`[data-key="${CSS.escape(current)}"]`);
    if (!mark) return;
    const top = Math.max(0, mark.offsetTop + mark.offsetHeight / 2 - el.clientHeight / 2);
    const behavior = followed.current && !prefersReducedMotion() ? "smooth" : "auto";
    el.scrollTo?.({ top, behavior });
    followed.current = true;
    measureFade();
  }, [current, measureFade]);

  useEffect(() => {
    const el = rail.current;
    if (!el) return;
    measureFade();
    const stopWheel = (event: WheelEvent) => event.stopPropagation();
    el.addEventListener("wheel", stopWheel, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measureFade);
    observer?.observe(el);
    return () => {
      el.removeEventListener("wheel", stopWheel);
      observer?.disconnect();
    };
  }, [prompts.length, measureFade]);

  // Scroll-spy: tracks the active prompt at top edge, bottom edge (last prompt
  // active), streaming height growth, newly sent prompts, and pane/window resize.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let frame = 0;

    const resolveActive = (): string | null => {
      const promptList = promptsRef.current;
      if (!promptList.length) return null;

      const maxScroll = el.scrollHeight - el.clientHeight;
      if (el.clientHeight > 0 && maxScroll <= 2) {
        const picked = pickedInShortChat.current;
        if (picked && promptList.some((entry) => entry.key === picked)) return picked;
        return promptList[promptList.length - 1]?.key ?? null;
      }
      if (maxScroll > 2) pickedInShortChat.current = null;

      const at = locateRef.current?.();
      if (at != null) {
        const list = turnsRef.current;
        let found: string | null = null;
        for (let i = 0; i <= Math.min(at, list.length - 1); i++) {
          if (list[i].prompt?.text.trim()) found = list[i].key;
        }
        return found ?? promptList[0]?.key ?? null;
      }

      if (el.scrollTop <= 2) return promptList[0]?.key ?? null;
      if (maxScroll > 0 && el.scrollTop >= maxScroll - 4) {
        return promptList[promptList.length - 1]?.key ?? null;
      }

      const visibleHeight = Math.max(80, el.clientHeight - footerHeightRef.current);
      const line = el.getBoundingClientRect().top + visibleHeight / 3;
      let found: string | null = promptList[0]?.key ?? null;
      for (const entry of promptList) {
        const node = el.querySelector<HTMLElement>(`[data-turn="${CSS.escape(entry.key)}"]`);
        if (!node) continue;
        if (node.getBoundingClientRect().top <= line) found = entry.key;
        else break;
      }
      return found;
    };

    const measure = () => {
      frame = 0;
      const found = resolveActive();
      const lock = jumpLock.current;
      if (lock) {
        if (found === lock.key) {
          clearJumpLock();
          setCurrent(found);
          return;
        }
        if (Date.now() < lock.until) {
          setCurrent(lock.key);
          return;
        }
        clearJumpLock();
      }
      setCurrent(found);
    };
    measureScrollRef.current = measure;

    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const onManualInput = () => {
      if (jumpLock.current) {
        clearJumpLock();
        schedule();
      }
    };
    const onManualKeyDown = (event: KeyboardEvent | globalThis.KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
        onManualInput();
      }
    };

    measure();
    el.addEventListener("scroll", schedule, { passive: true });
    el.addEventListener("wheel", onManualInput, { passive: true });
    el.addEventListener("touchstart", onManualInput, { passive: true });
    el.addEventListener("pointerdown", onManualInput, { passive: true });
    el.addEventListener("keydown", onManualKeyDown);

    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(schedule);
    observer?.observe(el);
    if (el.firstElementChild) observer?.observe(el.firstElementChild);

    return () => {
      el.removeEventListener("scroll", schedule);
      el.removeEventListener("wheel", onManualInput);
      el.removeEventListener("touchstart", onManualInput);
      el.removeEventListener("pointerdown", onManualInput);
      el.removeEventListener("keydown", onManualKeyDown);
      observer?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [scroller, prompts.length, prompts[0]?.key, prompts[prompts.length - 1]?.key, footerHeight, clearJumpLock]);

  if (prompts.length < MIN_PROMPTS) return null;

  const hoveredIndex = hovered ? prompts.findIndex((entry) => entry.key === hovered.key) : -1;
  const hoveredEntry = hoveredIndex >= 0 ? prompts[hoveredIndex] : null;
  const preview = hoveredEntry?.text;
  const sent = shortTime(hoveredEntry?.turn.prompt?.messageTs);
  const hoveredStatusMeta = hoveredEntry && hoveredEntry.status !== "idle" ? STATUS_META[hoveredEntry.status] : null;
  const currentIndex = current ? prompts.findIndex((entry) => entry.key === current) : 0;
  const resolvedIndex = currentIndex >= 0 ? currentIndex : 0;
  const canStepPrev = resolvedIndex > 0;
  const canStepNext = resolvedIndex < prompts.length - 1;
  const stepPrompt = (direction: -1 | 1) => {
    const nextIdx = Math.max(0, Math.min(prompts.length - 1, resolvedIndex + direction));
    if (nextIdx === resolvedIndex) return;
    setHovered(null);
    actions.jump(prompts[nextIdx].key);
  };

  const tabbableKey =
    (focusedKey && prompts.some((entry) => entry.key === focusedKey) && focusedKey)
    || (current && prompts.some((entry) => entry.key === current) && current)
    || prompts[0].key;

  const mask =
    fade.top || fade.bottom
      ? `linear-gradient(to bottom, ${fade.top ? "transparent" : "black"}, black ${fade.size}px, black calc(100% - ${fade.size}px), ${fade.bottom ? "transparent" : "black"})`
      : undefined;
  const maskStyle: CSSProperties | undefined = mask
    ? { maskImage: mask, WebkitMaskImage: mask }
    : undefined;

  return (
    <nav
      ref={nav}
      aria-label="Prompts"
      data-testid="prompt-map"
      className={cn(
        "pointer-events-none absolute inset-y-0 right-1 flex flex-col items-center justify-center",
        hovered ? "z-(--z-tooltip)" : "z-10",
      )}
      onMouseLeave={() => setHovered(null)}
    >
      <div className="pointer-events-auto flex max-h-[78%] flex-col items-center">
        <button
          type="button"
          data-testid="prompt-map-prev"
          aria-label={prevLabel}
          title={prevLabel}
          disabled={!canStepPrev}
          onClick={() => stepPrompt(-1)}
          onMouseEnter={() => setHovered(null)}
          className="flex h-5 w-6 shrink-0 items-center justify-center rounded-sm text-faint/75 outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-25"
        >
          <ChevronUp className="size-3" aria-hidden />
        </button>
        <ol
          ref={rail}
          className="scrollbar-none relative flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-1 py-1"
          style={maskStyle}
          onWheel={(event) => event.stopPropagation()}
          onScroll={() => {
            measureFade();
            // The dots moved under a still pointer: its preview no longer points at it.
            if (pointerOnRail.current) setHovered(null);
          }}
          onMouseEnter={() => {
            pointerOnRail.current = true;
          }}
          onMouseLeave={() => {
            pointerOnRail.current = false;
          }}
        >
          {prompts.map((entry, index) => (
            <PromptMark
              key={entry.key}
              turnKey={entry.key}
              index={index}
              text={entry.text}
              status={entry.status}
              active={entry.key === current}
              tabbable={entry.key === tabbableKey}
              actions={actions}
            />
          ))}
        </ol>
        <button
          type="button"
          data-testid="prompt-map-next"
          aria-label={nextLabel}
          title={nextLabel}
          disabled={!canStepNext}
          onClick={() => stepPrompt(1)}
          onMouseEnter={() => setHovered(null)}
          className="flex h-5 w-6 shrink-0 items-center justify-center rounded-sm text-faint/75 outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-25"
        >
          <ChevronDown className="size-3" aria-hidden />
        </button>
      </div>
      {hovered && hoveredEntry && preview && (
        <div
          ref={tooltipRef}
          role="tooltip"
          className="pointer-events-none absolute right-8 z-(--z-tooltip) w-max max-w-[min(18rem,calc(100cqi-3.5rem))] -translate-y-1/2 rounded-md bg-popover px-2.5 py-1.5 text-body leading-snug text-popover-foreground shadow-elevated hairline"
          style={{ top: clampedTop ?? hovered.rawTop }}
        >
          <div className="mb-0.5 flex items-center justify-between gap-2 text-support text-faint">
            <span className="inline-flex items-center gap-1.5 tabular-nums">
              <span className="font-medium">
                #{hoveredIndex + 1} / {prompts.length}
              </span>
              {hoveredStatusMeta && (
                <span className={cn("inline-flex items-center gap-1 font-medium", hoveredStatusMeta.textClass)}>
                  <span className={cn("size-1.5 rounded-full", hoveredStatusMeta.dotClass)} aria-hidden />
                  {hoveredStatusMeta.label}
                </span>
              )}
            </span>
            {sent && (
              <time dateTime={sent.iso} className="shrink-0 tabular-nums">
                {sent.label}
              </time>
            )}
          </div>
          <span className="line-clamp-3 whitespace-pre-wrap break-words text-body leading-snug text-popover-foreground">
            {preview}
          </span>
        </div>
      )}
    </nav>
  );
});

/** What a dot does when it is used: the same for every dot of a map. */
interface MarkActions {
  jump: (key: string) => void;
  show: (button: HTMLElement, key: string) => void;
  /** A pointer moving over a dot shows its prompt, unless that prompt is already shown. */
  move: (button: HTMLElement, key: string) => void;
  hide: () => void;
  focus: (button: HTMLElement, key: string) => void;
  keyDown: (event: KeyboardEvent<HTMLButtonElement>, index: number, key: string) => void;
}

function dotVisualClass(status: PromptStatus, active: boolean): string {
  if (status === "running") {
    return active
      ? "scale-[1.25] bg-info shadow-[0_0_0_2.5px_color-mix(in_oklab,var(--info)_28%,transparent)] group-hover:scale-[1.35] group-focus-visible:scale-[1.35]"
      : "bg-info/80 group-hover:scale-125 group-hover:bg-info group-focus-visible:scale-125 group-focus-visible:bg-info";
  }
  if (status === "pending") {
    return active
      ? "scale-[1.25] bg-warning shadow-[0_0_0_2.5px_color-mix(in_oklab,var(--warning)_28%,transparent)] group-hover:scale-[1.35] group-focus-visible:scale-[1.35]"
      : "bg-warning/85 group-hover:scale-125 group-hover:bg-warning group-focus-visible:scale-125 group-focus-visible:bg-warning";
  }
  if (status === "error") {
    return active
      ? "scale-[1.25] bg-destructive shadow-[0_0_0_2.5px_color-mix(in_oklab,var(--destructive)_26%,transparent)] group-hover:scale-[1.35] group-focus-visible:scale-[1.35]"
      : "bg-destructive/75 group-hover:scale-125 group-hover:bg-destructive group-focus-visible:scale-125 group-focus-visible:bg-destructive";
  }
  return active
    ? "scale-[1.2] bg-foreground shadow-[0_0_0_2px_color-mix(in_oklab,var(--foreground)_16%,transparent)] group-hover:scale-[1.35] group-focus-visible:scale-[1.35]"
    : "bg-faint/45 group-hover:scale-125 group-hover:bg-foreground/80 group-focus-visible:scale-125 group-focus-visible:bg-foreground/85";
}

/**
 * One prompt's dot. It depends only on its own prompt, number, status, active
 * state, roving tabbable state and the map's stable actions, so it redraws only
 * when one of those changes.
 */
const PromptMark = memo(function PromptMark({
  turnKey,
  index,
  text,
  status,
  active,
  tabbable,
  actions,
}: {
  turnKey: string;
  index: number;
  text: string;
  status: PromptStatus;
  active: boolean;
  tabbable: boolean;
  actions: MarkActions;
}) {
  return (
    <li data-key={turnKey} className="flex h-4 shrink-0 items-center justify-center">
      <button
        type="button"
        tabIndex={tabbable ? 0 : -1}
        aria-label={`Prompt ${index + 1}: ${text.slice(0, 80)}`}
        aria-current={active ? "true" : undefined}
        data-status={status}
        onClick={() => actions.jump(turnKey)}
        onKeyDown={(e) => actions.keyDown(e, index, turnKey)}
        onMouseEnter={(e) => actions.show(e.currentTarget, turnKey)}
        onMouseMove={(e) => actions.move(e.currentTarget, turnKey)}
        onFocus={(e) => actions.focus(e.currentTarget, turnKey)}
        onBlur={actions.hide}
        className="group relative flex h-4 w-6 items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <span
          aria-hidden
          data-prompt-dot
          className={cn(
            "size-1.5 rounded-full transition-[transform,background-color,box-shadow] duration-150 ease-out",
            dotVisualClass(status, active),
          )}
        />
      </button>
    </li>
  );
});

/**
 * When a prompt was sent, as short as it can be and still be plain: the
 * time today, the weekday and time within the week, else the date.
 */
export function shortTime(ts?: string, now = new Date(), locales?: string): { label: string; iso: string } | null {
  const time = messageTime(ts, locales);
  if (!time) return null;
  const at = new Date(time.iso);
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const weekAgo = new Date(startOfToday);
  weekAgo.setDate(weekAgo.getDate() - 6);
  if (at >= startOfToday) return { label: time.short, iso: time.iso };
  if (at >= weekAgo) return { label: `${new Intl.DateTimeFormat(locales, { weekday: "short" }).format(at)} ${time.short}`, iso: time.iso };
  return { label: new Intl.DateTimeFormat(locales, { month: "short", day: "numeric" }).format(at), iso: time.iso };
}
