/**
 * Ephemeral Side-Question Drawer above the composer (PRO-611).
 *
 * Allows users to fork a quick ephemeral side-question thread inheriting a bounded
 * snapshot of the current session's context—and optionally insert any answer back
 * into the main composer draft—without interrupting or polluting the main turn.
 */
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  ArrowDownToLine,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  MessageCircleQuestion,
  RefreshCw,
  Trash2,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { matchesShortcut } from "@/lib/shortcuts";
import type { Turn } from "@/lib/transcript";
import {
  askSideQuestion,
  cancelSideQuestionThread,
  clearSideQuestionThread,
  openSideQuestionThread,
  refreshSideQuestionSnapshot,
  useSideQuestionThread,
  type SideQuestionResponder,
} from "@/lib/sideQuestions";
import { WithTooltip } from "@/components/ui/tooltip";

export interface SideQuestionDrawerProps {
  sessionId: string;
  open: boolean;
  onClose: () => void;
  /** Current session transcript turns used to build the bounded read-only context snapshot. */
  turns: readonly Turn[];
  /** Responder that runs the isolated side question (does not touch the main turn). */
  onAsk: SideQuestionResponder;
  /** Optional callback to cancel an in-flight side question request in the backend. */
  onCancel?: () => void;
  /** Optional callback to insert a side-question answer into the main composer draft. */
  onInsertIntoDraft?: (answer: string) => void;
  /** Optional note shown when the main turn is actively running. */
  mainTurnBusy?: boolean;
  className?: string;
}

function formatChars(count: number): string {
  if (count < 1000) return `${count} chars`;
  return `${(count / 1000).toFixed(1)}k chars`;
}

export function SideQuestionDrawer({
  sessionId,
  open,
  onClose,
  turns,
  onAsk,
  onCancel,
  onInsertIntoDraft,
  mainTurnBusy = false,
  className,
}: SideQuestionDrawerProps) {
  const thread = useSideQuestionThread(sessionId);
  const [question, setQuestion] = useState("");
  const [showSnapshot, setShowSnapshot] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;

  // Lazily fork the bounded snapshot when opened and focus the input once per open/session change
  // so streaming `turns` ticks never steal focus from the main composer or transcript scroller.
  useEffect(() => {
    if (!open) return;
    openSideQuestionThread(sessionId, turnsRef.current);
    const raf = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(raf);
  }, [open, sessionId]);

  if (!open) return null;

  const snapshot = thread?.snapshot;
  const thinking = thread?.status === "thinking";
  const messages = thread?.messages ?? [];

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = question.trim();
    if (!trimmed || thinking) return;
    setQuestion("");
    await askSideQuestion(sessionId, trimmed, onAsk, turns);
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  };

  const handleCancel = () => {
    onCancel?.();
    cancelSideQuestionThread(sessionId);
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  };

  const handleClose = () => {
    if (thinking) {
      onCancel?.();
      cancelSideQuestionThread(sessionId);
    }
    onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape" || matchesShortcut(event.nativeEvent, "composer.sideQuestion")) {
      event.preventDefault();
      handleClose();
    }
  };

  return (
    <section
      role="region"
      aria-label="Side question"
      data-testid="side-question-drawer"
      className={cn(
        "@container/side-q mb-2 flex flex-col overflow-hidden rounded-panel border border-border-control bg-composer shadow-elevated animate-fade-in",
        className,
      )}
    >
      {/* Header */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border-subtle bg-surface-subtle px-3 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <MessageCircleQuestion aria-hidden className="size-3.5 shrink-0 text-accent" />
          <span className="shrink-0 font-medium text-foreground">Side question</span>
          <span className="min-w-0 truncate text-2xs text-muted-foreground @max-[440px]/side-q:hidden">
            {mainTurnBusy ? "Main turn keeps running" : "Ephemeral · won't pollute main chat"}
          </span>
        </div>

        <div className="ml-auto flex min-w-0 max-w-full shrink-0 items-center gap-1">
          {snapshot && (
            <button
              type="button"
              data-testid="side-question-snapshot-toggle"
              aria-expanded={showSnapshot}
              onClick={() => setShowSnapshot((prev) => !prev)}
              className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-control border border-border-subtle bg-composer/70 px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              title="Inspect inherited session context snapshot"
            >
              <span className="truncate">
                Snapshot: {snapshot.includedTurnCount}{" "}
                {snapshot.includedTurnCount === 1 ? "turn" : "turns"} · {formatChars(snapshot.totalChars)}
              </span>
              {showSnapshot ? (
                <ChevronUp aria-hidden className="size-2.5 shrink-0" />
              ) : (
                <ChevronDown aria-hidden className="size-2.5 shrink-0" />
              )}
            </button>
          )}
          <WithTooltip label="Refresh bounded snapshot from current session">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-6"
              aria-label="Refresh context snapshot"
              data-testid="side-question-refresh"
              disabled={thinking}
              onClick={() => refreshSideQuestionSnapshot(sessionId, turns)}
            >
              <RefreshCw className="size-3" aria-hidden />
            </Button>
          </WithTooltip>
          {messages.length > 0 && (
            <WithTooltip label="Clear side question thread">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-6"
                aria-label="Clear side question"
                data-testid="side-question-clear"
                disabled={thinking}
                onClick={() => {
                  clearSideQuestionThread(sessionId);
                  openSideQuestionThread(sessionId, turns, { fresh: true });
                }}
              >
                <Trash2 className="size-3" aria-hidden />
              </Button>
            </WithTooltip>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-6"
            aria-label="Close side question"
            data-testid="side-question-close"
            onClick={handleClose}
          >
            <X className="size-3" aria-hidden />
          </Button>
        </div>
      </div>

      {/* Optional bounded context snapshot preview */}
      {showSnapshot && snapshot && (
        <div
          data-testid="side-question-snapshot-preview"
          className="max-h-32 overflow-y-auto scrollbar-thin border-b border-border-subtle bg-surface-subtle/60 px-3 py-2 text-2xs text-muted-foreground"
        >
          {snapshot.turns.length === 0 ? (
            <div>No prior turns captured yet. Your side question will run with an empty context snapshot.</div>
          ) : (
            <div className="space-y-1">
              {snapshot.turns.map((entry, index) => (
                <div key={`${entry.turnSeq}-${entry.role}-${index}`} className="truncate">
                  <span className="font-medium text-foreground">
                    {entry.role === "user" ? "You:" : "Agent:"}
                  </span>{" "}
                  <span>{entry.text}</span>
                </div>
              ))}
              {snapshot.truncated && (
                <div className="text-2xs text-faint">
                  Trimmed to latest {snapshot.includedTurnCount} of {snapshot.sourceTurnCount} turns to keep side questions fast.
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Ephemeral message list */}
      <div
        data-testid="side-question-messages"
        className="max-h-52 space-y-2 overflow-y-auto scrollbar-thin px-3 py-2.5 text-xs"
      >
        {messages.length === 0 ? (
          <div className="py-1 text-muted-foreground" data-testid="side-question-empty">
            Ask a quick clarification or sanity check using this session’s recent context. Nothing is sent to the main thread unless you insert it into your draft.
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              data-testid={`side-question-msg-${msg.role}`}
              className={cn(
                "rounded-lg px-2.5 py-2",
                msg.role === "user"
                  ? "ml-6 bg-veil-strong text-foreground"
                  : "mr-4 border border-border-subtle bg-surface-subtle text-foreground",
              )}
            >
              <div className="whitespace-pre-wrap break-words leading-relaxed">{msg.text}</div>
              {msg.role === "assistant" && onInsertIntoDraft && (
                <div className="mt-1.5 flex justify-end">
                  <button
                    type="button"
                    data-testid={`side-question-insert-${msg.id}`}
                    onClick={() => onInsertIntoDraft(msg.text)}
                    className="inline-flex items-center gap-1 rounded-control border border-border-control bg-composer px-2 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <ArrowDownToLine aria-hidden className="size-2.5" />
                    <span>Insert into draft</span>
                  </button>
                </div>
              )}
            </div>
          ))
        )}
        {thinking && (
          <div
            role="status"
            data-testid="side-question-thinking"
            className="flex items-center justify-between gap-2 text-2xs text-muted-foreground"
          >
            <span className="flex items-center gap-1.5">
              <ProcessingMark tone="current" decorative className="size-3" />
              <span>Answering side question…</span>
            </span>
            <button
              type="button"
              data-testid="side-question-cancel"
              onClick={handleCancel}
              className="rounded-control border border-border-control bg-composer px-1.5 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              Cancel
            </button>
          </div>
        )}
        {thread?.error && (
          <div
            role="alert"
            data-testid="side-question-error"
            className="rounded-md bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive"
          >
            {thread.error}
          </div>
        )}
      </div>

      {/* Dedicated input */}
      <form
        onSubmit={(event) => void submit(event)}
        className="flex items-center gap-1.5 border-t border-border-subtle bg-surface-subtle/40 px-2.5 py-1.5 focus-within:bg-surface-subtle/75"
      >
        <input
          ref={inputRef}
          type="text"
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={handleKeyDown}
          disabled={thinking}
          placeholder="Ask a quick side question… (Enter to ask, Esc to close)"
          aria-label="Side question input"
          data-testid="side-question-input"
          className="min-w-0 flex-1 bg-transparent px-1 py-0.5 text-xs text-foreground placeholder:text-faint outline-none disabled:opacity-60"
        />
        <Button
          type="submit"
          size="icon-sm"
          variant={question.trim() ? "accent" : "secondary"}
          className="size-6 shrink-0"
          aria-label="Ask side question"
          data-testid="side-question-submit"
          disabled={thinking || !question.trim()}
        >
          <ArrowUp className="size-3" aria-hidden />
        </Button>
      </form>
    </section>
  );
}
