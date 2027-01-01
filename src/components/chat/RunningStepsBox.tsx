import { WorkingIndicator } from "@/components/ui/StatusPinwheel";
import { CheckCircle2, Circle, CircleAlert, CircleX } from "@/icons";
import { cn } from "@/lib/cn";
import type { ProgressStep } from "@terminalx/portable/progress";
import { summarizeTurnSteps, type RunningStepItem } from "@terminalx/portable/steps";
export { isFocusToolName, isStepListToolName } from "@/lib/transcript";
export {
  extractStepsFromToolCall,
  extractTurnFocus,
  extractTurnSteps,
  summarizeTurnSteps,
  type RunningStepItem,
  type RunningStepStatus,
  type TurnFocusState,
  type TurnStepsState,
  type TurnStepsSummary,
} from "@terminalx/portable/steps";

/** The status mark for a step in progress: the working wave while the turn runs, still and set back once it is history. */
export function RunningDotsIcon({ active = true, className }: { active?: boolean; className?: string }) {
  return (
    <WorkingIndicator
      state={active ? "working" : "queued"}
      active={active}
      label="In progress"
      className={cn("size-4 text-faint", className)}
      data-testid="running-dots-icon"
    />
  );
}

/** The steps themselves, one row each: an agent's own, a team's tasks or a run's pieces. */
export function StepRows({ steps, active = true }: { steps: readonly ProgressStep[]; active?: boolean }) {
  return (
    <ul aria-label="Current steps" className="space-y-2">
      {steps.map((step, idx) => (
        <li
          key={`${idx}:${step.title}`}
          className="flex min-w-0 items-start gap-3 text-body leading-snug"
          data-step-status={step.status}
        >
          {step.status === "done" ? (
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-faint" aria-label="Done" />
          ) : step.status === "in_progress" ? (
            <RunningDotsIcon active={active} className="mt-0.5" />
          ) : step.status === "failed" ? (
            <CircleX className="mt-0.5 size-4 shrink-0 text-destructive/85" aria-label="Failed" />
          ) : step.status === "needs_you" ? (
            <CircleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-label="Needs you" />
          ) : step.status === "blocked" ? (
            <CircleAlert className="mt-0.5 size-4 shrink-0 text-faint" aria-label="Blocked" />
          ) : step.status === "skipped" || step.status === "stopped" ? (
            <Circle className="mt-0.5 size-4 shrink-0 text-faint/50" aria-label={step.status === "skipped" ? "Skipped" : "Stopped"} />
          ) : (
            <Circle className="mt-0.5 size-4 shrink-0 text-faint/80" aria-label="To do" />
          )}
          <span
            className={cn(
              "min-w-0 break-words [overflow-wrap:anywhere]",
              step.status === "done" || step.status === "stopped"
                ? "text-faint"
                : step.status === "in_progress"
                  ? "font-medium text-foreground"
                  : step.status === "failed"
                    ? "text-destructive"
                    : step.status === "skipped"
                      ? "text-faint line-through"
                      : "text-foreground/90",
            )}
          >
            {step.status === "in_progress" && step.activeTitle ? step.activeTitle : step.title}
            {step.by && <span className="ml-2 text-support font-normal text-muted-foreground">{step.by}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Calm bordered checklist card pinned above the live activity fold while an agent
 * carries out multi-step work with a plan snapshot or individual Claude tasks.
 */
export function RunningStepsBox({
  steps,
  active = true,
  label,
  className,
}: {
  steps: RunningStepItem[];
  active?: boolean;
  label?: string;
  className?: string;
}) {
  if (!steps.length) return null;
  const summary = summarizeTurnSteps(steps);
  const heading = label ?? "Steps";
  return (
    <div
      role="region"
      aria-label="Running steps"
      className={cn(
        "tx-quiet mb-2.5 min-w-0 rounded-xl px-4 py-3",
        className,
      )}
      data-testid="running-steps-box"
    >
      {summary && (
        <div
          className="mb-2 flex items-baseline justify-between gap-2 text-body"
          data-testid="running-steps-header"
        >
          <span className="font-medium text-foreground">{heading}</span>
          <span className="tabular-nums text-muted-foreground" data-testid="running-steps-progress">
            {summary.done}/{summary.total} done
          </span>
        </div>
      )}
      <StepRows steps={steps} active={active} />
    </div>
  );
}
