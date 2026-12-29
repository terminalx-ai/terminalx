import type { ComponentType, ReactNode } from "react";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { ChevronRight, CircleAlert } from "@/icons";
import { cn } from "@/lib/cn";

export type ToolStepState = "running" | "done" | "failed";

export function toolStepState(call: { result?: { isError?: boolean }; abandoned?: boolean }): ToolStepState {
  return call.result?.isError ? "failed" : call.result || call.abandoned ? "done" : "running";
}

/** What went wrong, on the step's own line: the first line the tool answered with. */
export function firstLine(text?: string): string | null {
  return text?.split("\n").map((line) => line.trim()).find(Boolean) ?? null;
}

/**
 * One step of an agent's work that has its own body (a search, a page, a helper). It is drawn as the plain steps
 * around it are (ToolCallRow): a line of text with no frame, so a turn reads as one list. What it opens hangs from
 * a thread under its icon.
 */
export function ToolStep({ testId, state, helper = false, icon: Icon, tone, verb, target, targetTitle, fact, open = false, onToggle, label, children }: {
  testId: string;
  state: ToolStepState;
  /** Another agent does this step: its working mark says so. */
  helper?: boolean;
  icon: ComponentType<{ className?: string }>;
  /** The icon's colour once it is done: what kind of step this is. */
  tone: string;
  verb: string;
  /** What it acted on. May hold a link: it is not part of the button. */
  target?: ReactNode;
  targetTitle?: string;
  /** How it went, after the target: "8 matches in 2 files", or why it failed. */
  fact?: ReactNode;
  open?: boolean;
  /** Absent when there is nothing to open. */
  onToggle?: () => void;
  /** Names the button for a screen reader, after "Expand" or "Collapse". */
  label?: string;
  children?: ReactNode;
}) {
  const head = <>
    {state === "running" ? <StatusPinwheel state={helper ? "subagent" : "working"} decorative /> : state === "failed" ? <CircleAlert className="size-3.5 shrink-0 text-destructive" /> : <Icon className={cn("size-3.5 shrink-0", tone)} />}
    <span className={cn("shrink-0", state === "failed" ? "text-destructive" : state === "running" ? "text-foreground" : "text-foreground/85")}>{verb}</span>
  </>;
  return (
    <div className="group/tool min-w-0" data-testid={testId}>
      <div
        onClick={onToggle}
        aria-busy={state === "running" || undefined}
        className={cn("-mx-2 flex min-w-0 items-center gap-1.5 rounded-control px-2 py-1 text-left text-sm", onToggle && "cursor-pointer hover:bg-surface-hover")}
      >
        {onToggle ? (
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} ${label ?? verb}`}
            onClick={(event) => { event.stopPropagation(); onToggle(); }}
            className="flex shrink-0 items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {head}
          </button>
        ) : <span className="flex shrink-0 items-center gap-1.5">{head}</span>}
        {target && <span className="min-w-0 truncate text-muted-foreground" title={targetTitle}>{target}</span>}
        {fact && <span className={cn("min-w-0 shrink-[2] truncate tabular-nums", state === "failed" ? "text-destructive/80" : "text-faint")}>· <span>{fact}</span></span>}
        {onToggle && <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")} />}
      </div>
      {children && (!onToggle || open) && <div className="tx-thread tx-unfold mb-1.5 min-w-0 pt-0.5 pl-5 text-xs">{children}</div>}
    </div>
  );
}

/** What a tool printed: bounded, and red when it failed. */
export function ToolOutput({ failed = false, children }: { failed?: boolean; children: ReactNode }) {
  return (
    <pre className={cn("max-h-72 overflow-auto scrollbar-thin rounded-lg border border-hairline px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere select-text", failed ? "text-destructive" : "text-muted-foreground")}>
      {children}
    </pre>
  );
}

/** Shows the rest of a list in place. */
export function ShowMore({ onClick, testId, children }: { onClick: () => void; testId?: string; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} data-testid={testId} className="-ml-1 rounded px-1 py-0.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40">
      {children}
    </button>
  );
}
