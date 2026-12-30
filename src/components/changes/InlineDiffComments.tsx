import { StateWord } from "@/components/ui/page";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, MessageSquarePlus, Pencil, RotateCcw, Send, Trash2, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import {
  formatInlineDiffCommentsPrompt,
  formatLineRangeLabel,
  normalizeLineRange,
  type DiffLineSide,
  type InlineDiffComment,
  type InlineLineRange,
} from "@/lib/diffReview";
import { useReducedMotion } from "@/lib/reducedMotion";
import { WithTooltip } from "@/components/ui/tooltip";

// ---------------------------------------------------------------------------
// Interactive Line-Range Selection Hook
// ---------------------------------------------------------------------------

export interface LineRangeSelectionState {
  /** Currently selected range (single-line or multi-line). */
  readonly selection: InlineLineRange | null;
  /** True while dragging across gutter line buttons. */
  readonly dragging: boolean;
  startRange: (filePath: string, side: DiffLineSide, line: number, shiftKey?: boolean) => void;
  extendRange: (filePath: string, side: DiffLineSide, line: number) => void;
  /** Extends the active range only while a pointer drag is currently in progress. */
  extendRangeIfDragging: (filePath: string, side: DiffLineSide, line: number) => void;
  finishRange: () => void;
  clearSelection: () => void;
  isLineSelected: (filePath: string, side: DiffLineSide, line: number | null) => boolean;
}

/**
 * Manages single-line click, Shift+click range extension, and pointer-drag
 * multi-line selection across diff gutter lines.
 */
export function useLineRangeSelection(): LineRangeSelectionState {
  const [selection, setSelection] = useState<InlineLineRange | null>(null);
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(false);
  const anchorRef = useRef<{ filePath: string; side: DiffLineSide; line: number } | null>(null);

  const startRange = useCallback(
    (filePath: string, side: DiffLineSide, line: number, shiftKey = false) => {
      if (
        shiftKey &&
        anchorRef.current &&
        anchorRef.current.filePath === filePath &&
        anchorRef.current.side === side
      ) {
        const norm = normalizeLineRange(anchorRef.current.line, line);
        draggingRef.current = false;
        setSelection({ filePath, side, startLine: norm.startLine, endLine: norm.endLine });
        setDragging(false);
        return;
      }
      anchorRef.current = { filePath, side, line };
      draggingRef.current = true;
      setSelection({ filePath, side, startLine: line, endLine: line });
      setDragging(true);
    },
    [],
  );

  const extendRange = useCallback((filePath: string, side: DiffLineSide, line: number) => {
    const anchor = anchorRef.current;
    if (!anchor || anchor.filePath !== filePath || anchor.side !== side) return;
    const norm = normalizeLineRange(anchor.line, line);
    setSelection({ filePath, side, startLine: norm.startLine, endLine: norm.endLine });
  }, []);

  const extendRangeIfDragging = useCallback(
    (filePath: string, side: DiffLineSide, line: number) => {
      if (!draggingRef.current) return;
      extendRange(filePath, side, line);
    },
    [extendRange],
  );

  const finishRange = useCallback(() => {
    draggingRef.current = false;
    setDragging(false);
  }, []);

  const clearSelection = useCallback(() => {
    anchorRef.current = null;
    draggingRef.current = false;
    setDragging(false);
    setSelection(null);
  }, []);

  const isLineSelected = useCallback(
    (filePath: string, side: DiffLineSide, line: number | null) => {
      if (!selection || line === null) return false;
      return (
        selection.filePath === filePath &&
        selection.side === side &&
        line >= selection.startLine &&
        line <= selection.endLine
      );
    },
    [selection],
  );

  useEffect(() => {
    if (!dragging) return;
    const onPointerUp = () => {
      draggingRef.current = false;
      setDragging(false);
    };
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("mouseup", onPointerUp);
    return () => {
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("mouseup", onPointerUp);
    };
  }, [dragging]);

  return useMemo(
    () => ({
      selection,
      dragging,
      startRange,
      extendRange,
      extendRangeIfDragging,
      finishRange,
      clearSelection,
      isLineSelected,
    }),
    [
      selection,
      dragging,
      startRange,
      extendRange,
      extendRangeIfDragging,
      finishRange,
      clearSelection,
      isLineSelected,
    ],
  );
}

// ---------------------------------------------------------------------------
// Line-Range Gutter Trigger Button
// ---------------------------------------------------------------------------

export interface LineRangeGutterButtonProps {
  filePath: string;
  side: DiffLineSide;
  lineNumber: number;
  selected?: boolean;
  onStartRange: (filePath: string, side: DiffLineSide, line: number, shiftKey: boolean) => void;
  onExtendRange: (filePath: string, side: DiffLineSide, line: number) => void;
  onFinishRange: () => void;
  dragging?: boolean;
  /** Optional pre-resolved reduced-motion flag to avoid subscribing per diff line. */
  reducedMotion?: boolean;
}

const LineRangeGutterButtonInner = memo(function LineRangeGutterButtonInner({
  filePath,
  side,
  lineNumber,
  selected = false,
  onStartRange,
  onExtendRange,
  onFinishRange,
  dragging = false,
  reducedMotion,
}: LineRangeGutterButtonProps & { reducedMotion: boolean }) {
  return (
    <button
      type="button"
      aria-label={`Comment on ${filePath} line ${lineNumber} (${side})`}
      title={`Click to comment on line ${lineNumber}; Shift-click or drag for a line range`}
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        onStartRange(filePath, side, lineNumber, e.shiftKey);
      }}
      onMouseEnter={() => {
        if (dragging) onExtendRange(filePath, side, lineNumber);
      }}
      onMouseUp={() => onFinishRange()}
      onClick={(e) => {
        // Support keyboard activation (Enter/Space) and click-based tests.
        if (e.detail === 0) {
          onStartRange(filePath, side, lineNumber, e.shiftKey);
          onFinishRange();
        }
      }}
      className={cn(
        "grid size-4 shrink-0 place-items-center rounded text-xs outline-none focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/40",
        !reducedMotion && "transition-[opacity,background-color,color,transform] duration-100",
        selected
          ? "bg-accent text-accent-foreground opacity-100 shadow-button"
          : "bg-accent/15 text-accent opacity-0 hover:bg-accent hover:text-accent-foreground group-hover/line:opacity-100",
      )}
    >
      <MessageSquarePlus aria-hidden className="size-3" />
    </button>
  );
});

function LineRangeGutterButtonWithMotion(props: LineRangeGutterButtonProps) {
  const reducedMotion = useReducedMotion();
  return <LineRangeGutterButtonInner {...props} reducedMotion={reducedMotion} />;
}

export const LineRangeGutterButton = memo(function LineRangeGutterButton(
  props: LineRangeGutterButtonProps,
) {
  if (props.reducedMotion !== undefined) {
    return <LineRangeGutterButtonInner {...props} reducedMotion={props.reducedMotion} />;
  }
  return <LineRangeGutterButtonWithMotion {...props} />;
});

// ---------------------------------------------------------------------------
// Inline Comment Composer Box
// ---------------------------------------------------------------------------

export interface InlineCommentComposerProps {
  range: InlineLineRange;
  codeExcerpt?: string;
  initialBody?: string;
  submitLabel?: string;
  onSubmit: (body: string) => void;
  onCancel: () => void;
  className?: string;
}

export function InlineCommentComposer({
  range,
  codeExcerpt,
  initialBody = "",
  submitLabel = "Add comment",
  onSubmit,
  onCancel,
  className,
}: InlineCommentComposerProps) {
  const [body, setBody] = useState(initialBody);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    textareaRef.current?.focus();
  }, [range.filePath, range.side, range.startLine, range.endLine]);

  const handleSubmit = () => {
    const trimmed = body.trim();
    if (!trimmed) return;
    onSubmit(trimmed);
    setBody("");
  };

  return (
    <div
      data-testid="inline-comment-composer"
      className={cn(
        "mx-3 my-2.5 overflow-hidden rounded-xl border border-hairline-strong bg-background font-sans",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-hairline px-3 py-1.5 text-xs text-muted-foreground">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 font-medium text-foreground tabular-nums">
            {formatLineRangeLabel(range)}
          </span>
          <span className="truncate font-mono text-muted-foreground" title={range.filePath}>
            {range.filePath}
          </span>
          {range.side === "old" && (
            <span className="shrink-0 rounded-[8px] bg-destructive/12 px-1.5 py-0.5 font-mono text-xs text-destructive">
              before
            </span>
          )}
        </div>
        <button
          type="button"
          aria-label="Cancel comment"
          onClick={onCancel}
          className="grid size-5 shrink-0 place-items-center rounded text-faint transition-colors hover:bg-veil-raised hover:text-foreground"
        >
          <X aria-hidden className="size-3.5" />
        </button>
      </div>

      <div className="p-2.5">
        {codeExcerpt && (
          <pre className="mb-2 max-h-24 overflow-auto rounded-md border border-hairline border-l-2 border-l-accent/60 bg-well/80 px-2.5 py-1.5 font-mono text-xs text-muted-foreground scrollbar-thin">
            {codeExcerpt}
          </pre>
        )}

        <textarea
          ref={textareaRef}
          aria-label={`Review comment for ${range.filePath} ${formatLineRangeLabel(range)}`}
          rows={3}
          placeholder="Leave a review comment… (Cmd/Ctrl+Enter to save)"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onCancel();
            } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              handleSubmit();
            }
          }}
          className="w-full resize-y rounded-md border border-hairline bg-well px-2.5 py-1.5 text-xs leading-relaxed text-foreground placeholder:text-faint outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
        />

        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="hidden text-xs text-faint @[460px]:inline">
            <kbd className="rounded border border-hairline bg-well px-1.5 py-0.5 font-mono text-xs">⌘/Ctrl+↵</kbd>{" "}
            save ·{" "}
            <kbd className="rounded border border-hairline bg-well px-1.5 py-0.5 font-mono text-xs">Esc</kbd>{" "}
            cancel
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <Button size="xs" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
            <Button
              size="xs"
              variant="accent"
              disabled={!body.trim()}
              onClick={handleSubmit}
            >
              {submitLabel}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Inline Comment Thread Card
// ---------------------------------------------------------------------------

export interface InlineCommentThreadCardProps {
  comment: InlineDiffComment;
  onUpdate: (id: string, body: string) => void;
  onDelete: (id: string) => void;
  onToggleResolve: (id: string) => void;
  className?: string;
}

export function InlineCommentThreadCard({
  comment,
  onUpdate,
  onDelete,
  onToggleResolve,
  className,
}: InlineCommentThreadCardProps) {
  const [editing, setEditing] = useState(false);

  if (editing) {
    return (
      <InlineCommentComposer
        range={{
          filePath: comment.filePath,
          side: comment.side,
          startLine: comment.startLine,
          endLine: comment.endLine,
        }}
        codeExcerpt={comment.codeExcerpt}
        initialBody={comment.body}
        submitLabel="Save changes"
        onSubmit={(nextBody) => {
          onUpdate(comment.id, nextBody);
          setEditing(false);
        }}
        onCancel={() => setEditing(false)}
        className={className}
      />
    );
  }

  return (
    <article
      data-testid={`inline-comment-card-${comment.id}`}
      className={cn(
        "group/comment mx-3 my-2 overflow-hidden rounded-xl border border-l-2 font-sans text-xs",
        comment.resolved
          ? "border-hairline border-l-add/60 bg-well/55 opacity-80"
          : comment.sentAt !== undefined
            ? "border-hairline-strong border-l-info bg-card"
            : "border-hairline-strong border-l-accent bg-card",
        className,
      )}
    >
      <div className="flex items-center gap-1.5 border-b border-hairline px-2.5 py-1.5 text-xs text-muted-foreground">
        <span className="shrink-0 font-medium text-foreground tabular-nums">
          {formatLineRangeLabel(comment)}
        </span>
        <span className="truncate font-mono text-faint" title={comment.filePath}>
          {comment.filePath}
        </span>
        {comment.resolved ? (
          <StateWord tone="done" className="shrink-0">Resolved</StateWord>
        ) : comment.sentAt !== undefined ? (
          <StateWord tone="neutral" className="shrink-0">Sent to chat</StateWord>
        ) : (
          <StateWord tone="attention" className="shrink-0">Pending</StateWord>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-0.5 opacity-80 transition-opacity group-focus-within/comment:opacity-100 group-hover/comment:opacity-100">
          <WithTooltip label={comment.resolved ? "Reopen comment" : "Resolve comment"}>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={comment.resolved ? "Reopen comment" : "Resolve comment"}
              onClick={() => onToggleResolve(comment.id)}
            >
              {comment.resolved ? <RotateCcw /> : <Check />}
            </Button>
          </WithTooltip>
          <WithTooltip label="Edit comment">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Edit comment"
              onClick={() => setEditing(true)}
            >
              <Pencil />
            </Button>
          </WithTooltip>
          <WithTooltip label="Delete comment">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Delete comment"
              onClick={() => onDelete(comment.id)}
            >
              <Trash2 />
            </Button>
          </WithTooltip>
        </div>
      </div>

      <div className="px-2.5 py-2">
        {comment.codeExcerpt && (
          <pre className="mb-1.5 max-h-20 overflow-auto rounded-md border border-hairline bg-well/75 px-2 py-1 font-mono text-xs text-muted-foreground scrollbar-thin">
            {comment.codeExcerpt}
          </pre>
        )}

        <p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground">
          {comment.body}
        </p>
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// Pending Review Comments Action Bar ("Send N review comments to Chat")
// ---------------------------------------------------------------------------

export interface PendingReviewCommentsBarProps {
  comments: readonly InlineDiffComment[];
  onSendToChat: (prompt: string, sentComments: readonly InlineDiffComment[]) => void;
  onCopyPrompt?: (prompt: string) => void;
  onClearAll?: () => void;
  disabled?: boolean;
  className?: string;
}

export function PendingReviewCommentsBar({
  comments,
  onSendToChat,
  onCopyPrompt,
  onClearAll,
  disabled = false,
  className,
}: PendingReviewCommentsBarProps) {
  const pending = comments.filter((c) => !c.resolved && c.sentAt === undefined);
  const [copied, setCopied] = useState(false);

  if (pending.length === 0) return null;

  const label =
    pending.length === 1
      ? "Send 1 review comment to Chat"
      : `Send ${pending.length} review comments to Chat`;

  const handleSend = () => {
    const prompt = formatInlineDiffCommentsPrompt(pending);
    if (!prompt) return;
    onSendToChat(prompt, pending);
  };

  const handleCopy = () => {
    if (!onCopyPrompt) return;
    const prompt = formatInlineDiffCommentsPrompt(pending);
    if (!prompt) return;
    onCopyPrompt(prompt);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const pendingFiles = new Set(pending.map((c) => c.filePath)).size;

  return (
    <div
      data-testid="pending-review-comments-bar"
      className={cn(
        "flex shrink-0 flex-wrap items-center gap-2 border-t border-hairline bg-background px-3 py-2 text-xs",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="font-medium text-foreground tabular-nums">
          <span>
            {pending.length} pending review {pending.length === 1 ? "comment" : "comments"}
          </span>
        </span>
        {pendingFiles > 1 && (
          <span className="hidden text-xs text-muted-foreground tabular-nums @[460px]:inline">
            across {pendingFiles} files
          </span>
        )}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {onClearAll && (
          <Button
            size="xs"
            variant="ghost"
            title="Discard all pending review comments"
            onClick={onClearAll}
            className="text-muted-foreground hover:text-destructive"
          >
            <Trash2 aria-hidden />
            Clear
          </Button>
        )}
        {onCopyPrompt && (
          <Button size="xs" variant="outline" onClick={handleCopy}>
            {copied ? <Check className="text-add" /> : <Copy />}
            {copied ? "Copied" : "Copy prompt"}
          </Button>
        )}
        <Button size="xs" variant="accent" disabled={disabled} onClick={handleSend}>
          <Send />
          {label}
        </Button>
      </div>
    </div>
  );
}
