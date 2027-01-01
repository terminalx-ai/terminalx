import { useState, type ReactNode } from "react";
import { progressParts, progressText, type Progress } from "@terminalx/portable/progress";
import { StateWord, type Tone } from "@/components/ui/page";
import { ChevronRight } from "@/icons";
import { cn } from "@/lib/cn";
import { StepRows } from "./RunningStepsBox";

const TONES: Record<Progress["tone"], Tone> = { working: "working", attention: "attention", done: "done", failed: "failed", quiet: "neutral" };

/** Which chats' steps the reader left unfolded, for as long as the window is open. */
const unfolded = new Map<string, boolean>();

/**
 * The standing line over the message box (docs/DESIGN.md): what is done, what
 * is open and what comes next. One line; a press unfolds the steps. With
 * nothing to say it is not there at all, so it never leaves an empty band.
 */
export function ProgressLine({ progress, tabId, action }: {
  progress: Progress | null;
  tabId: string;
  /** One action at the end of the line, for what is still open. */
  action?: ReactNode;
}) {
  const [open, setOpen] = useState(() => unfolded.get(tabId) ?? false);
  if (!progress) return null;
  const { steps, facts, count, next, unchangedSince } = progress;
  const text = progressText(progress);
  const parts = progressParts({ ...progress, count: undefined, next: undefined, facts: [] });
  // What comes next and the age take only the room the count leaves, so in a narrow pane the count is cut last.
  const line = (
    <>
      <StateWord tone={TONES[progress.tone]} live={progress.tone === "working"} className="shrink-0 font-medium">{progress.word}</StateWord>
      {count && <span className="min-w-0 truncate tabular-nums text-foreground" data-testid="progress-count">{progress.scope ? `${progress.scope}: ${count}` : count}</span>}
      {next && (
        // An old step says less than how old it is: in a narrow chat the age stays and the step waits in the fold.
        <span className={cn("min-w-0 max-w-max flex-1 truncate", unchangedSince && "@max-[520px]:hidden")} data-testid="progress-next">
          <span className="text-faint">{next.label}: </span><span className="text-foreground">{next.title}</span>
        </span>
      )}
      {facts.length > 0 && (
        <span className={cn("min-w-0 truncate tabular-nums", next ? "max-w-[45%] shrink-0 @max-[520px]:hidden" : "flex-1")} data-testid="progress-facts">{facts.join(" · ")}</span>
      )}
      {parts.length > 0 && <span className="min-w-0 max-w-max flex-1 truncate tabular-nums" data-testid="progress-age">{parts[0]}</span>}
    </>
  );
  const row = "flex h-7 min-w-0 flex-1 items-center gap-2.5 text-left text-support text-muted-foreground";
  return (
    <section aria-label="Progress" data-testid="progress-line" data-phase={progress.phase} className="mx-auto w-full max-w-[var(--conversation-max-width,780px)] shrink-0 bg-chat px-6 pb-1.5 max-[900px]:px-4">
      <div className="flex min-w-0 items-center gap-2">
        {steps.length > 0 ? (
          <button
            type="button"
            aria-expanded={open}
            aria-label={text}
            title={text}
            onClick={() => { unfolded.set(tabId, !open); setOpen(!open); }}
            className={cn(row, "-mx-2 rounded-md px-2 outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40")}
          >
            {line}
            <ChevronRight aria-hidden className={cn("ml-auto size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")} />
          </button>
        ) : <div className={row} title={text}>{line}</div>}
        {action && <div className="shrink-0">{action}</div>}
      </div>
      {open && steps.length > 0 && (
        <div className="max-h-[min(40vh,320px)] overflow-y-auto pb-1.5 pt-1.5" data-testid="progress-steps">
          <StepRows steps={steps} active={progress.phase === "working"} />
          {next && facts.length > 0 && <p className="mt-2 hidden text-support text-muted-foreground @max-[520px]:block">{facts.join(" · ")}</p>}
        </div>
      )}
    </section>
  );
}
