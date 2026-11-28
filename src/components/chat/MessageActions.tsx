import { useEffect, useState } from "react";
import { Bookmark, Check, Copy, Loader2, Shrink, Square, Unmute } from "@/icons";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { canReadAloud, readAloud, stopReading, useReadingAloudStatus } from "@/lib/readAloud";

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

/**
 * Hover actions for a user's prompt bubble (PRO-232, screen 03.06): Copy exact
 * markdown, Read aloud (Web Speech), and Save as snippet.
 */
export function PromptHoverActions({
  text,
  speechKey,
  onSaveSnippet,
  align = "end",
}: {
  text: string;
  speechKey?: string;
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
  const active = copied || status !== "idle";
  const btn = "flex size-6 items-center justify-center rounded-md text-faint hover:bg-veil-raised hover:text-foreground focus-visible:outline";

  return (
    <div
      data-testid="prompt-hover-actions"
      className={cn(
        "mt-1 flex items-center gap-0.5 transition-opacity",
        align === "end" ? "justify-end" : "justify-start",
        active ? "opacity-100" : "opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100",
      )}
    >
      <button
        type="button"
        aria-label="Copy prompt"
        title={copied ? "Copied" : "Copy"}
        onClick={() => void copyText(text).then(() => setCopied(true))}
        className={btn}
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </button>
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
