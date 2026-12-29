import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Bookmark, Check, Link2, Pencil, Shrink, Square, Undo2, Unmute } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { CopySwap } from "@/components/ui/CopySwap";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { canReadAloud, readAloud, stopReading, useReadingAloudStatus } from "@/lib/readAloud";
import { messageTime } from "@terminalx/portable/transcript";

/**
 * Shared Read aloud button with idle, loading and playing states (PRO-232).
 */
export function ReadAloudButton({
  speechKey,
  text,
  className,
  hoverClassName,
  subject = "answer",
}: {
  speechKey: string;
  text: string;
  className: string;
  hoverClassName?: string;
  subject?: "prompt" | "answer";
}) {
  const status = useReadingAloudStatus(speechKey);
  if (!text.trim() || !canReadAloud()) return null;
  const active = status !== "idle";
  const idleLabel = subject === "prompt" ? "Read prompt aloud" : "Read aloud";
  const stopLabel = subject === "prompt" ? "Stop reading prompt aloud" : "Stop reading aloud";
  const title = status === "loading" ? "Loading speech…" : status === "playing" ? stopLabel : idleLabel;
  return (
    <button
      type="button"
      aria-label={active ? stopLabel : idleLabel}
      title={title}
      aria-pressed={active}
      data-read-aloud-state={status}
      onClick={() => (active ? stopReading() : readAloud(speechKey, text))}
      className={cn(className, !active && hoverClassName, active && "text-foreground")}
    >
      {status === "loading" ? (
        <ProcessingMark tone="current" decorative className="size-3.5" />
      ) : status === "playing" ? (
        <Square className="size-3" />
      ) : (
        <Unmute className="size-3.5" />
      )}
    </button>
  );
}

/** Calm relative timestamp under a user prompt (`just now`, `3m ago`, or local time). */
export function formatRelativePromptTime(ts?: string, now = Date.now()): string | null {
  const time = messageTime(ts);
  if (!time) return null;
  const at = Date.parse(time.iso);
  if (!Number.isFinite(at)) return time.short;
  const diffSec = Math.max(0, Math.floor((now - at) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  return time.short;
}

const RELATIVE_TIME_TICK_MS = 30_000;
const RELATIVE_TIME_WINDOW_MS = 60 * 60 * 1000;

let sharedClockNow = Date.now();
let sharedClockTimer: number | null = null;
const sharedClockListeners = new Set<() => void>();

function subscribeMinuteClock(listener: () => void): () => void {
  sharedClockListeners.add(listener);
  if (sharedClockTimer === null && typeof window !== "undefined") {
    sharedClockNow = Date.now();
    sharedClockTimer = window.setInterval(() => {
      sharedClockNow = Date.now();
      for (const notify of sharedClockListeners) notify();
    }, RELATIVE_TIME_TICK_MS);
  }
  return () => {
    sharedClockListeners.delete(listener);
    if (sharedClockListeners.size === 0 && sharedClockTimer !== null && typeof window !== "undefined") {
      window.clearInterval(sharedClockTimer);
      sharedClockTimer = null;
    }
  };
}

function subscribeStaticClock(): () => void {
  return () => {};
}

function getSharedClockSnapshot(): number {
  return sharedClockNow;
}

function getStaticClockSnapshot(): number {
  return 0;
}

/**
 * Keeps recent relative prompt timestamps (`just now`, `1m ago`, …) advancing
 * via a single shared minute-clock store. Timestamps >= 1 hour old never
 * subscribe and return their formatted static time without creating timers.
 */
function useRelativePromptTime(ts?: string): string | null {
  const time = ts ? messageTime(ts) : null;
  const at = time ? Date.parse(time.iso) : Number.NaN;
  const hasValidTime = time !== null && Number.isFinite(at);
  const referenceNow = sharedClockTimer !== null ? sharedClockNow : Date.now();
  const needsTick = hasValidTime && referenceNow - at < RELATIVE_TIME_WINDOW_MS;
  if (needsTick && sharedClockTimer === null) sharedClockNow = referenceNow;

  const now = useSyncExternalStore(
    needsTick ? subscribeMinuteClock : subscribeStaticClock,
    needsTick ? getSharedClockSnapshot : getStaticClockSnapshot,
    getStaticClockSnapshot,
  );

  if (!time) return null;
  if (!Number.isFinite(at)) return time.short;
  if (!needsTick) return time.short;
  const diffSec = Math.max(0, Math.floor((now - at) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  return time.short;
}

/** Hash fragment pointing to a specific turn in the current chat (`#turn=<key>`). */
export function turnAnchorHash(turnKey: string): string {
  return `#turn=${encodeURIComponent(turnKey)}`;
}

/** Extract the turn key from a `#turn=<key>` hash (or full URL containing one), or null. */
export function parseTurnAnchorHash(hashOrUrl: string): string | null {
  const idx = hashOrUrl.indexOf("#");
  const fragment = idx >= 0 ? hashOrUrl.slice(idx + 1) : hashOrUrl;
  const match = /^turn=([^&]+)$/.exec(fragment.trim());
  if (!match) return null;
  try {
    const decoded = decodeURIComponent(match[1]);
    return decoded.trim() ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * The app link to one turn of the chat on screen (`terminalx://tab/<session>/<tab>?turn=<key>`), given by the
 * chat's owner. Without one (a remote tab, a preview) "Copy link to turn" is not offered: the window's own
 * address opens nothing anywhere else.
 */
export const TurnLinkContext = createContext<((turnKey: string) => Promise<string>) | null>(null);

/** Build a copyable turn reference link using the current location when available. */
export function buildTurnLink(turnKey: string, href?: string): string {
  const hash = turnAnchorHash(turnKey);
  const raw = href ?? (typeof window !== "undefined" ? window.location.href : "");
  if (!raw || raw.startsWith("about:")) return hash;
  try {
    const url = new URL(raw);
    if (url.origin === "null") return hash;
    url.hash = hash;
    return url.toString();
  } catch {
    return hash;
  }
}

/**
 * Hover actions for a user's prompt bubble (PRO-232, screen 03.06): quiet relative
 * timestamp, Copy exact markdown, Copy link to turn, Edit message,
 * Undo to this point (checkpoint rewind), Read aloud, and Save as snippet.
 */
export type EditablePromptFile = { name: string; path?: string; size?: number; mediaType?: string };

export function PromptHoverActions({
  text,
  files,
  onCopy,
  hasAttachments = false,
  ts,
  turnKey,
  speechKey,
  onEditPrompt,
  editLabel = "Edit & resend",
  onUndo,
  onUndoHoverChange,
  undoLabel = "Undo to this point",
  onSaveSnippet,
  align = "end",
}: {
  text: string;
  files?: readonly EditablePromptFile[];
  onCopy?: () => Promise<void> | void;
  hasAttachments?: boolean;
  ts?: string;
  turnKey?: string;
  speechKey?: string;
  onEditPrompt?: (text: string, files?: readonly EditablePromptFile[]) => void;
  editLabel?: string;
  onUndo?: () => void;
  onUndoHoverChange?: (hovering: boolean) => void;
  undoLabel?: string;
  onSaveSnippet?: (text: string) => void;
  align?: "start" | "end";
}) {
  const [copied, setCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const turnLinkFor = useContext(TurnLinkContext);
  const status = useReadingAloudStatus(speechKey ?? "");
  const relativeTime = useRelativePromptTime(ts);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);
  useEffect(() => {
    if (!linkCopied) return;
    const id = window.setTimeout(() => setLinkCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [linkCopied]);

  const hasText = text.trim().length > 0;
  if (!hasText && !hasAttachments) return null;
  const active = copied || linkCopied || status !== "idle";
  const btn = "flex size-6 items-center justify-center rounded-control text-faint transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

  return (
    <div
      data-testid="prompt-hover-actions"
      className={cn(
        "mt-1.5 flex items-center gap-1 transition-opacity duration-150",
        align === "end" ? "justify-end" : "justify-start",
        active ? "opacity-100" : "opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100",
      )}
    >
      {relativeTime && (
        <time dateTime={messageTime(ts)?.iso} title={messageTime(ts)?.full} className="mr-1 select-none text-xs tabular-nums text-faint" data-testid="prompt-relative-time">
          {relativeTime}
        </time>
      )}
      {(hasText || onCopy) && (
        <button
          type="button"
          aria-label="Copy prompt"
          title={copied ? "Copied" : "Copy"}
          onClick={() => void Promise.resolve(onCopy ? onCopy() : copyText(text)).then(() => setCopied(true), () => undefined)}
          className={btn}
        >
          <CopySwap copied={copied} />
        </button>
      )}
      {turnKey && turnLinkFor && (
        <button
          type="button"
          aria-label="Copy link to turn"
          title={linkCopied ? "Link copied" : "Copy link to turn"}
          data-testid="prompt-copy-link"
          onClick={() => void turnLinkFor(turnKey).then(copyText).then(() => setLinkCopied(true), () => undefined)}
          className={btn}
        >
          {linkCopied ? <Check className="size-3.5" /> : <Link2 className="size-3.5" />}
        </button>
      )}
      {onEditPrompt && (
        <button
          type="button"
          aria-label={editLabel}
          title={editLabel}
          data-testid="prompt-edit-resend"
          onClick={() => (files?.length ? onEditPrompt(text, files) : onEditPrompt(text))}
          className={btn}
        >
          <Pencil className="size-3.5" />
        </button>
      )}
      {onUndo && (
        <UndoActionButton
          label={undoLabel}
          onClick={onUndo}
          onHoverChange={onUndoHoverChange}
          align={align}
          className={btn}
        />
      )}
      {hasText && speechKey && <ReadAloudButton speechKey={speechKey} text={text} className={btn} subject="prompt" />}
      {hasText && onSaveSnippet && (
        <button
          type="button"
          aria-label="Save as snippet"
          title="Save as snippet"
          data-testid="prompt-save-snippet"
          onClick={() => onSaveSnippet(text)}
          className={btn}
        >
          <Bookmark className="size-3.5" />
        </button>
      )}
    </div>
  );
}

/**
 * Portal-clamped Undo button tooltip: escapes scroll-container clipping and
 * auto-flips between top and bottom placement so it never clips under the top
 * header or behind the floating composer.
 */
function UndoActionButton({
  label,
  onClick,
  onHoverChange,
  align,
  className,
}: {
  label: string;
  onClick: () => void;
  onHoverChange?: (hovering: boolean) => void;
  align: "start" | "end";
  className: string;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; placement: "top" | "bottom" } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const tooltipRef = useRef<HTMLSpanElement>(null);
  const onHoverChangeRef = useRef(onHoverChange);
  onHoverChangeRef.current = onHoverChange;
  const tooltipId = useId();

  useEffect(() => {
    onHoverChangeRef.current?.(open);
    return () => {
      if (open) onHoverChangeRef.current?.(false);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const update = () => {
      const btn = buttonRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const tipRect = tooltipRef.current?.getBoundingClientRect();
      const tipW = tipRect && tipRect.width > 0 ? tipRect.width : Math.max(96, label.length * 7 + 20);
      const tipH = tipRect && tipRect.height > 0 ? tipRect.height : 26;
      const margin = 8;
      const gap = 6;
      const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
      const vh = typeof window !== "undefined" ? window.innerHeight : 768;

      const fitsAbove = rect.top - gap - tipH >= margin;
      const fitsBelow = rect.bottom + gap + tipH <= vh - margin;
      const placement: "top" | "bottom" = fitsAbove || !fitsBelow ? "top" : "bottom";
      const rawTop = placement === "top" ? rect.top - gap - tipH : rect.bottom + gap;
      const top = Math.max(margin, Math.min(vh - tipH - margin, rawTop));

      const rawLeft = align === "end" ? rect.right - tipW : rect.left;
      const left = Math.max(margin, Math.min(vw - tipW - margin, rawLeft));
      setPos({ top, left, placement });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open, align, label]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        aria-describedby={open ? tooltipId : undefined}
        data-testid="prompt-undo"
        onClick={() => {
          setOpen(false);
          onClick();
        }}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) {
            event.stopPropagation();
            setOpen(false);
          }
        }}
        className={className}
      >
        <Undo2 className="size-3.5" />
      </button>
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <span
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            data-testid="prompt-undo-tooltip"
            data-placement={pos?.placement ?? "top"}
            style={pos ? { top: pos.top, left: pos.left } : { top: -9999, left: -9999 }}
            className="pointer-events-none fixed z-(--z-tooltip) whitespace-nowrap rounded-[8px] border border-border-control bg-popover px-2.5 py-1 text-xs font-medium text-popover-foreground shadow-elevated animate-fade-in"
          >
            {label}
          </span>,
          document.body,
        )}
    </>
  );
}

/**
 * Context-limit actions on a failed turn (PRO-232, screen 03.16): Compact now
 * and Continue in new session.
 */
export function ContextLimitActions({
  onCompact,
  onContinueInNewSession,
  continueUnavailable,
}: {
  onCompact?: () => void;
  onContinueInNewSession?: () => void;
  continueUnavailable?: string | null;
}) {
  return (
    <>
      {onCompact && (
        <Button size="xs" variant="secondary" onClick={onCompact}>
          <Shrink /> Compact now
        </Button>
      )}
      {onContinueInNewSession && (
        <Button size="xs" variant="outline" onClick={onContinueInNewSession}>
          Continue in new session
        </Button>
      )}
      {!onContinueInNewSession && continueUnavailable && (
        <span title={continueUnavailable} data-testid="continue-in-new-session-unavailable">
          <Button size="xs" variant="outline" disabled aria-label={`Continue in new session: ${continueUnavailable}`}>
            Continue in new session
          </Button>
        </span>
      )}
    </>
  );
}
