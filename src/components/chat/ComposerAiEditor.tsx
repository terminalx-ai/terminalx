import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Sparkles, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Segmented } from "@/components/ui/controls";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { OnyxSelect } from "@/components/ui/select";
import { aiEditorModelInfo, type AiEdit, type AiEditorBackend, type AiEditStyle } from "@/lib/aiEdit";
import { cn } from "@/lib/cn";
import { copyText } from "@/lib/clipboard";
import { getPrefs } from "@/lib/prefs";
import { applyDiffDecisions, diffHunks, wordDiff, type DiffSegment } from "@/lib/wordDiff";
import { WithTooltip } from "@/components/ui/tooltip";

type Mode = "fix" | "style" | "translate";

export interface AiEditorSelection {
  start: number;
  end: number;
  text: string;
}

export interface AiEditorRangeEdit {
  start: number;
  end: number;
  replacement: string;
}

const STYLES: { value: AiEditStyle; label: string; hint: string }[] = [
  { value: "clear", label: "Clear prompt", hint: "A direct request to the agent" },
  { value: "improve", label: "Improve prompt", hint: "Goal, context and acceptance criteria" },
  { value: "short", label: "Short", hint: "As brief as possible" },
  { value: "detailed", label: "Detailed", hint: "Fuller, more precise wording" },
  { value: "formal", label: "Formal", hint: "A professional tone" },
  { value: "friendly", label: "Friendly", hint: "A warm tone" },
];

const LANGUAGES = ["English", "Hindi", "Gujarati", "Spanish", "French", "German", "Portuguese", "Arabic", "Russian", "Japanese", "Korean", "Chinese (Simplified)"];

type Run =
  | { state: "idle" }
  | { state: "running"; id: string }
  | { state: "done"; source: string; fullDraft: string; selection: AiEditorSelection | null; result: string; mode: Mode }
  | { state: "failed"; message: string };

const ACTION: Record<Mode, string> = { fix: "Check my text", style: "Rewrite", translate: "Translate" };

function ReviewDiff({
  segments,
  accepted,
  onToggle,
}: {
  segments: readonly DiffSegment[];
  accepted: ReadonlySet<number>;
  onToggle: (id: number, accept: boolean) => void;
}) {
  return (
    <p className="whitespace-pre-wrap break-words" data-testid="ai-editor-diff">
      {segments.map((seg, index) => {
        if (seg.kind === "same") return <span key={`s-${index}`}>{seg.text}</span>;
        const isAccepted = accepted.has(seg.id);
        return (
          <span
            key={`c-${seg.id}`}
            data-testid={`ai-editor-change-${seg.id}`}
            className={cn(
              "inline rounded px-0.5 align-baseline",
              isAccepted ? "bg-veil-raised/60" : "bg-transparent opacity-80",
            )}
          >
            {seg.removed && (
              <>
                <span className="sr-only">removed </span>
                <del
                  className={cn(
                    isAccepted
                      ? "text-destructive line-through"
                      : "text-foreground underline decoration-dotted underline-offset-2",
                  )}
                >
                  {seg.removed}
                </del>
              </>
            )}
            {seg.added && (
              <>
                <span className="sr-only">added </span>
                <ins
                  className={cn(
                    "no-underline",
                    isAccepted ? "text-add underline underline-offset-2" : "sr-only",
                  )}
                >
                  {seg.added}
                </ins>
              </>
            )}
            <span className="sr-only">{isAccepted ? " (accepted)" : " (rejected)"}</span>
            <span className="ml-0.5 inline-flex items-center gap-0.5 align-middle">
              <button
                type="button"
                aria-label={`Accept change ${seg.id + 1}`}
                aria-pressed={isAccepted}
                data-testid={`ai-editor-accept-${seg.id}`}
                onClick={() => onToggle(seg.id, true)}
                className={cn(
                  "inline-flex size-4 items-center justify-center rounded border border-border-control text-support transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                  isAccepted
                    ? "bg-accent text-accent-foreground border-transparent"
                    : "bg-popover text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <Check className="size-2.5" aria-hidden />
              </button>
              <button
                type="button"
                aria-label={`Reject change ${seg.id + 1}`}
                aria-pressed={!isAccepted}
                data-testid={`ai-editor-reject-${seg.id}`}
                onClick={() => onToggle(seg.id, false)}
                className={cn(
                  "inline-flex size-4 items-center justify-center rounded border border-border-control text-support transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                  !isAccepted
                    ? "bg-destructive text-accent-foreground border-transparent"
                    : "bg-popover text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <X className="size-2.5" aria-hidden />
              </button>
            </span>
          </span>
        );
      })}
    </p>
  );
}

/**
 * Fix, restyle or translate the draft (or active selection). Never auto-checks on open;
 * the result is shown in place with per-change accept/reject until the person applies it,
 * and a draft edited meanwhile is never overwritten.
 */
export function ComposerAiEditor({
  draft,
  selection = null,
  backend,
  disabled,
  reason,
  open,
  onOpenChange,
  onApply,
  onApplyAndSend,
  canSend,
  hideTrigger = false,
}: {
  draft: string;
  /** When non-empty, edits only this selection range and replaces only that range on Apply. */
  selection?: AiEditorSelection | null;
  backend: AiEditorBackend | null;
  disabled: boolean;
  /** Why it can't be used now. */
  reason: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApply: (fullText: string, range?: AiEditorRangeEdit) => void;
  onApplyAndSend: (fullText: string) => void;
  canSend: boolean;
  /** Hide the inline toolbar button when folded into the narrow overflow menu while keeping the popover mounted. */
  hideTrigger?: boolean;
}) {
  const [mode, setMode] = useState<Mode>("fix");
  const [style, setStyle] = useState<AiEditStyle>("clear");
  const [language, setLanguage] = useState("English");
  const [run, setRun] = useState<Run>({ state: "idle" });
  const [accepted, setAccepted] = useState<Set<number>>(() => new Set());
  const [copied, setCopied] = useState(false);
  const current = useRef<string | null>(null);
  const runBtnRef = useRef<HTMLButtonElement>(null);
  const applyBtnRef = useRef<HTMLButtonElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  const activeSelection = selection && selection.text.trim().length > 0 && selection.end > selection.start ? selection : null;
  const targetText = activeSelection ? activeSelection.text : draft;

  const fallbackModel = aiEditorModelInfo(getPrefs().aiEditorModel);
  const modelLabel = backend?.modelLabel ?? fallbackModel.label;
  const providerName = backend?.providerName ?? fallbackModel.providerName;

  const stop = () => {
    if (current.current) backend?.cancel(current.current);
    current.current = null;
  };
  useEffect(() => () => {
    if (current.current) backend?.cancel(current.current);
    current.current = null;
  }, [backend]);
  useEffect(() => {
    if (open) return;
    if (current.current) backend?.cancel(current.current);
    current.current = null;
    setRun({ state: "idle" });
    setAccepted(new Set());
    setCopied(false);
  }, [open, backend]);

  const done = run.state === "done" ? run : null;
  const segments = useMemo<DiffSegment[]>(
    () => (done && done.mode !== "translate" ? diffHunks(wordDiff(done.source, done.result)) : []),
    [done],
  );
  const changeIds = useMemo(
    () => segments.filter((s): s is Extract<DiffSegment, { kind: "change" }> => s.kind === "change").map((s) => s.id),
    [segments],
  );

  // Move focus to the primary action on state transitions (loading -> Cancel, done -> Apply, failed -> Retry).
  useEffect(() => {
    if (!open) return;
    if (run.state === "running") cancelBtnRef.current?.focus();
    else if (run.state === "done") applyBtnRef.current?.focus();
    else if (run.state === "failed") runBtnRef.current?.focus();
  }, [open, run.state]);

  const start = async () => {
    if (!backend || !targetText.trim()) return;
    stop();
    const id = crypto.randomUUID();
    const source = targetText;
    const fullDraft = draft;
    const selSnapshot = activeSelection ? { ...activeSelection } : null;
    const asked = mode;
    const edit: AiEdit = asked === "fix" ? { kind: "fix" } : asked === "style" ? { kind: "style", style } : { kind: "translate", language };
    current.current = id;
    setCopied(false);
    setRun({ state: "running", id });
    try {
      const result = await backend.run(edit, source, id);
      if (current.current !== id) return;
      current.current = null;
      const nextSegments = asked !== "translate" ? diffHunks(wordDiff(source, result)) : [];
      const nextIds = nextSegments
        .filter((s): s is Extract<DiffSegment, { kind: "change" }> => s.kind === "change")
        .map((s) => s.id);
      setAccepted(new Set(nextIds));
      setRun({ state: "done", source, fullDraft, selection: selSnapshot, result, mode: asked });
    } catch (error) {
      if (current.current !== id) return;
      current.current = null;
      setRun({ state: "failed", message: String(error) });
    }
  };

  const choose = (next: Mode) => {
    stop();
    setMode(next);
    setRun({ state: "idle" });
    setAccepted(new Set());
  };

  const toggleChange = (id: number, accept: boolean) => {
    setAccepted((prev) => {
      const next = new Set(prev);
      if (accept) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const stale = !!done && done.fullDraft !== draft;
  const unchanged = !!done && done.result === done.source;
  const changes = changeIds.length;
  const acceptedCount = changeIds.filter((id) => accepted.has(id)).length;
  const appliedPiece = done
    ? done.mode === "translate"
      ? done.result
      : applyDiffDecisions(segments, accepted)
    : "";
  const fullApplied = done
    ? done.selection
      ? draft.slice(0, done.selection.start) + appliedPiece + draft.slice(done.selection.end)
      : appliedPiece
    : "";
  const hasAcceptedChanges = !!done && appliedPiece !== done.source;
  const usable = !!done && !stale && !unchanged;

  const commitApply = () => {
    if (!done || !usable || !hasAcceptedChanges) return;
    if (done.selection) {
      onApply(fullApplied, { start: done.selection.start, end: done.selection.end, replacement: appliedPiece });
    } else {
      onApply(fullApplied);
    }
  };

  return (
    <Popover open={open} onOpenChange={(next) => (next && disabled && !hideTrigger ? undefined : onOpenChange(next))}>
      {hideTrigger ? (
        <PopoverTrigger asChild>
          <span aria-hidden className="sr-only" />
        </PopoverTrigger>
      ) : (
        // The tooltip goes around the trigger: inside it, the trigger's click would stop at the tooltip.
        // aria-disabled, not disabled: the button stays focusable and hoverable so its reason can be read.
        <WithTooltip label={reason ?? "AI editor: fix, restyle or translate"}>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-7 shrink-0 rounded-[9px] text-muted-foreground hover:bg-veil-raised hover:text-foreground aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground"
              aria-label="AI editor"
              aria-disabled={disabled || undefined}
              data-testid="ai-editor"
            >
              <Sparkles className="size-3.5" aria-hidden />
            </Button>
          </PopoverTrigger>
        </WithTooltip>
      )}
      <PopoverContent
        label="AI editor"
        side="top"
        align="end"
        className="w-[min(26rem,calc(100vw-2rem))]"
        data-testid="ai-editor-panel"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          runBtnRef.current?.focus();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
          if (!usable || !hasAcceptedChanges) return;
          const target = event.target as HTMLElement | null;
          if (target?.closest("button, [role='radio'], [role='combobox'], [role='option'], input, textarea")) return;
          event.preventDefault();
          commitApply();
        }}
      >
        <Segmented<Mode>
          aria-label="What to do"
          className="mb-2 w-full"
          value={mode}
          onChange={choose}
          options={[{ value: "fix", label: "Fix" }, { value: "style", label: "Style" }, { value: "translate", label: "Translate" }]}
        />
        {mode === "style" && (
          <div role="radiogroup" aria-label="Style" className="mb-2 flex flex-wrap gap-1">
            {STYLES.map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={style === option.value}
                title={option.hint}
                onClick={() => { stop(); setStyle(option.value); setRun({ state: "idle" }); }}
                className={cn(
                  "rounded-[9px] px-2.5 py-0.5 text-body transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                  style === option.value
                    ? "bg-accent text-accent-foreground"
                    : "bg-veil-raised text-muted-foreground hover:bg-veil-strong hover:text-foreground",
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        )}
        {mode === "translate" && (
          <div className="mb-2 flex items-center gap-2 text-support text-muted-foreground">
            <span className="shrink-0">Into</span>
            <OnyxSelect
              variant="compact"
              aria-label="Into"
              value={language}
              onValueChange={(next) => {
                stop();
                setLanguage(next);
                setRun({ state: "idle" });
              }}
              options={LANGUAGES.map((name) => ({ value: name, label: name }))}
              className="h-7 min-w-0 flex-1 border-border-control bg-well text-body"
            />
          </div>
        )}
        <div className="mb-2 rounded-md bg-well p-2.5 text-body leading-relaxed">
          <div className="mb-1.5 flex items-center justify-between gap-2 text-support text-muted-foreground">
            <span className="min-w-0 truncate font-medium">
              {done && !stale && !unchanged && done.mode !== "translate"
                ? `${changes} ${changes === 1 ? "suggestion" : "suggestions"} · ${acceptedCount} accepted`
                : activeSelection
                  ? "Selected text"
                  : done
                    ? "Result"
                    : "Whole draft"}
            </span>
            {done && !stale && !unchanged && done.mode !== "translate" ? (
              <span className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-testid="ai-editor-accept-all"
                  onClick={() => setAccepted(new Set(changeIds))}
                  disabled={acceptedCount === changes}
                  className="rounded px-1.5 py-0.5 text-support font-medium text-foreground hover:bg-veil-raised disabled:opacity-40 outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  Accept all
                </button>
                <button
                  type="button"
                  data-testid="ai-editor-reject-all"
                  onClick={() => setAccepted(new Set())}
                  disabled={acceptedCount === 0}
                  className="rounded px-1.5 py-0.5 text-support text-muted-foreground hover:bg-veil-raised hover:text-foreground disabled:opacity-40 outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  Reject all
                </button>
              </span>
            ) : (
              <span className="shrink-0 tabular-nums">{targetText.length} chars</span>
            )}
          </div>
          <div className="max-h-52 overflow-y-auto">
            {done ? (
              done.mode === "translate" ? (
                <p className="whitespace-pre-wrap break-words">{done.result}</p>
              ) : (
                <ReviewDiff segments={segments} accepted={accepted} onToggle={toggleChange} />
              )
            ) : (
              <p className="whitespace-pre-wrap break-words">{targetText}</p>
            )}
          </div>
        </div>
        <div className="mb-2 text-support text-muted-foreground">
          {run.state === "running" && (
            <div role="status" className="mb-1 flex items-center gap-1.5 text-body text-foreground">
              <ProcessingMark tone="current" decorative className="size-3 shrink-0" />
              <span>Checking with {modelLabel}…</span>
            </div>
          )}
          {run.state === "failed" && (
            <div role="alert" className="mb-1 text-body text-destructive">
              {run.message}
            </div>
          )}
          {done && stale && (
            <div role="status" className="mb-1 text-body text-warning">
              The draft changed, so this result can&apos;t be applied. Run it again.
            </div>
          )}
          {done && !stale && unchanged && (
            <div role="status" className="mb-1 text-body text-foreground">
              Looks good. Nothing to change.
            </div>
          )}
          <div className="min-w-0 truncate" title={`Checked with ${modelLabel} · Your draft is sent to ${providerName}.`}>
            Checked with {modelLabel} · Your draft is sent to {providerName}.
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {run.state === "running" ? (
            <Button
              ref={cancelBtnRef}
              variant="secondary"
              size="sm"
              onClick={() => { stop(); setRun({ state: "idle" }); }}
            >
              Cancel
            </Button>
          ) : usable ? (
            <>
              <Button
                ref={applyBtnRef}
                variant="accent"
                size="sm"
                disabled={!hasAcceptedChanges}
                onClick={commitApply}
                data-testid="ai-editor-apply"
              >
                Apply
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!canSend || !hasAcceptedChanges}
                onClick={() => onApplyAndSend(fullApplied)}
                data-testid="ai-editor-apply-send"
              >
                Apply &amp; send
              </Button>
            </>
          ) : (
            <Button
              ref={runBtnRef}
              variant="accent"
              size="sm"
              disabled={!targetText.trim()}
              onClick={() => void start()}
              data-testid="ai-editor-run"
            >
              {run.state === "failed" ? "Retry" : ACTION[mode]}
            </Button>
          )}
          {done && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="ml-auto"
              aria-label={copied ? "Copied" : "Copy result"}
              onClick={() => {
                void copyText(appliedPiece).then(() => setCopied(true), () => setCopied(false));
              }}
            >
              <Copy />
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
