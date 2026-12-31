/**
 * Ephemeral Side-Question Drawer above the composer (PRO-611).
 *
 * Allows users to fork a quick ephemeral side-question thread inheriting a bounded
 * snapshot of the current session's context—and optionally insert any answer back
 * into the main composer draft—without interrupting or polluting the main turn.
 */
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ArrowDownToLine, ArrowUp, ChevronRight, RefreshCw, Trash2, X } from "@/icons";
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
import { FoldBody } from "@/components/ui/Fold";
import { Markdown } from "./Markdown";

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
      <header className="flex min-w-0 items-center gap-2 py-1.5 pr-1.5 pl-4 text-body">
        <h2 className="shrink-0 font-medium text-foreground">Side question</h2>
        <span className="min-w-0 truncate text-muted-foreground @max-[440px]/side-q:hidden">
          {mainTurnBusy ? "The agent keeps working" : "Stays out of the chat"}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {messages.length > 0 && (
            <WithTooltip label="Clear and start again">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Clear side question"
                data-testid="side-question-clear"
                disabled={thinking}
                onClick={() => {
                  clearSideQuestionThread(sessionId);
                  openSideQuestionThread(sessionId, turns, { fresh: true });
                }}
              >
                <Trash2 aria-hidden />
              </Button>
            </WithTooltip>
          )}
          <WithTooltip label="Close">
            <Button variant="ghost" size="icon-xs" aria-label="Close side question" data-testid="side-question-close" onClick={handleClose}>
              <X aria-hidden />
            </Button>
          </WithTooltip>
        </div>
      </header>

      <div data-testid="side-question-messages" className="max-h-64 space-y-3 overflow-y-auto scrollbar-thin px-4 pt-1 pb-3 text-body">
        {messages.length === 0 ? (
          <p className="text-muted-foreground" data-testid="side-question-empty">
            Ask about what is going on here without interrupting the agent. It answers from the chat so far, and you can put the answer in your message.
          </p>
        ) : (
          messages.map((msg) => msg.role === "user" ? (
            <p key={msg.id} data-testid="side-question-msg-user" className="font-medium whitespace-pre-wrap text-foreground wrap-anywhere">{msg.text}</p>
          ) : (
            <div key={msg.id} data-testid="side-question-msg-assistant" className="min-w-0">
              <Markdown text={msg.text} remoteImages={false} />
              {onInsertIntoDraft && (
                <Button variant="secondary" size="xs" className="mt-2" data-testid={`side-question-insert-${msg.id}`} onClick={() => onInsertIntoDraft(msg.text)}>
                  <ArrowDownToLine aria-hidden />
                  <span>Put in my message</span>
                </Button>
              )}
            </div>
          ))
        )}
        {thinking && (
          <div role="status" data-testid="side-question-thinking" className="flex items-center gap-2 text-support text-muted-foreground">
            <ProcessingMark tone="current" decorative className="size-3.5" />
            <span>Answering…</span>
            <Button variant="ghost" size="xs" data-testid="side-question-cancel" onClick={handleCancel}>Stop</Button>
          </div>
        )}
        {thread?.error && (
          <p role="alert" data-testid="side-question-error" className="text-body text-destructive wrap-anywhere">
            {thread.error}
          </p>
        )}
      </div>

      <form
        onSubmit={(event) => void submit(event)}
        className="mx-3 mb-2 flex h-9 items-center gap-1.5 rounded-[10px] pr-1 pl-3 tx-field"
      >
        <input
          ref={inputRef}
          type="text"
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={handleKeyDown}
          disabled={thinking}
          placeholder={messages.length ? "Ask something else" : "Ask a side question"}
          aria-label="Side question"
          data-testid="side-question-input"
          className="min-w-0 flex-1 bg-transparent text-body text-foreground placeholder:text-faint outline-none disabled:opacity-60"
        />
        <Button
          type="submit"
          size="icon-sm"
          variant={question.trim() ? "accent" : "secondary"}
          className="shrink-0"
          aria-label="Ask side question"
          data-testid="side-question-submit"
          disabled={thinking || !question.trim()}
        >
          <ArrowUp aria-hidden />
        </Button>
      </form>

      {/* What the answer is based on, for whoever asks: out of the way until then. */}
      {snapshot && (
        <div className="px-3 pb-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid="side-question-snapshot-toggle"
              aria-expanded={showSnapshot}
              onClick={() => setShowSnapshot((prev) => !prev)}
              className="flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-support text-faint outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <ChevronRight aria-hidden className={cn("size-3 shrink-0 transition-transform duration-150", showSnapshot && "rotate-90")} />
              <span className="truncate">
                {snapshot.includedTurnCount === 0 ? "Nothing in the chat to read yet" : `Reads the last ${snapshot.includedTurnCount === 1 ? "turn" : `${snapshot.includedTurnCount} turns`} of the chat`}
              </span>
            </button>
            <WithTooltip label="Read the chat again">
              <Button variant="ghost" size="icon-xs" aria-label="Read the chat again" data-testid="side-question-refresh" disabled={thinking} onClick={() => refreshSideQuestionSnapshot(sessionId, turns)}>
                <RefreshCw aria-hidden />
              </Button>
            </WithTooltip>
          </div>
          <FoldBody open={showSnapshot} lazy>
            <div data-testid="side-question-snapshot-preview" className="max-h-32 space-y-1 overflow-y-auto scrollbar-thin px-1 pt-1 text-support text-muted-foreground">
              {snapshot.turns.length === 0 ? "The answer will come without knowing this chat." : snapshot.turns.map((entry, index) => (
                <div key={`${entry.turnSeq}-${entry.role}-${index}`} className="truncate">
                  <span className="font-medium text-foreground">{entry.role === "user" ? "You:" : "Agent:"}</span> {entry.text}
                </div>
              ))}
              {snapshot.truncated && <div className="text-faint">Shortened: {snapshot.includedTurnCount} of {snapshot.sourceTurnCount} turns, so the answer comes quickly.</div>}
            </div>
          </FoldBody>
        </div>
      )}
    </section>
  );
}
