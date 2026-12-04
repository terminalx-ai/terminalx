import { useEffect, useState } from "react";
import { Bookmark, Check, Copy, Loader2, Shrink, Square, Undo2, Unmute } from "@/icons";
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
        <Loader2 className="size-3.5 animate-spin" />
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

/**
 * Hover actions for a user's prompt bubble (PRO-232, screen 03.06): quiet relative
 * timestamp, Copy exact markdown, Undo to this point (checkpoint rewind), Read aloud,
 * and Save as snippet.
 */
export function PromptHoverActions({
  text,
  ts,
  speechKey,
  onUndo,
  undoLabel = "Undo to this point",
  onSaveSnippet,
  align = "end",
}: {
  text: string;
  ts?: string;
  speechKey?: string;
  onUndo?: () => void;
  undoLabel?: string;
  onSaveSnippet?: (text: string) => void;
  align?: "start" | "end";
}) {
  const [copied, setCopied] = useState(false);
  const status = useReadingAloudStatus(speechKey ?? "");
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);

  if (!text.trim()) return null;
  const relativeTime = formatRelativePromptTime(ts);
  const active = copied || status !== "idle";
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
        <span className="mr-1 select-none text-xs tabular-nums text-faint" data-testid="prompt-relative-time">
          {relativeTime}
        </span>
      )}
      <button
        type="button"
        aria-label="Copy prompt"
        title={copied ? "Copied" : "Copy"}
        onClick={() => void copyText(text).then(() => setCopied(true))}
        className={btn}
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </button>
      {onUndo && (
        <span className="group/undo relative inline-flex">
          <button
            type="button"
            aria-label={undoLabel}
            title={undoLabel}
            data-testid="prompt-undo"
            onClick={onUndo}
            className={btn}
          >
            <Undo2 className="size-3.5" />
          </button>
          <span
            role="tooltip"
            data-testid="prompt-undo-tooltip"
            className={cn(
              "pointer-events-none absolute top-full z-(--z-tooltip) mt-1.5 whitespace-nowrap rounded-full border border-border-control bg-popover px-2.5 py-1 text-xs font-medium text-popover-foreground opacity-0 shadow-elevated transition-opacity duration-150 group-hover/undo:opacity-100 group-focus-within/undo:opacity-100",
              align === "end" ? "right-0" : "left-0",
            )}
          >
            {undoLabel}
          </span>
        </span>
      )}
      {speechKey && <ReadAloudButton speechKey={speechKey} text={text} className={btn} subject="prompt" />}
      {onSaveSnippet && (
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
