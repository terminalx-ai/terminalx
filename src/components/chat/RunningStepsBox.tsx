import { CheckCircle2, Circle, CircleX } from "@/icons";
import { cn } from "@/lib/cn";
import type { ToolCall, WorkItem } from "@/lib/transcript";

export type RunningStepStatus = "done" | "in_progress" | "pending" | "skipped" | "failed";

export interface RunningStepItem {
  title: string;
  activeTitle?: string;
  status: RunningStepStatus;
}

export interface TurnStepsState {
  items: RunningStepItem[];
  latestKey: string;
  allKeys: Set<string>;
}

export interface TurnFocusState {
  focus: string;
  allKeys: Set<string>;
}

export interface TurnStepsSummary {
  done: number;
  failed: number;
  total: number;
  allDone: boolean;
  label: string;
}

/** Compact step completion count for a completed turn's collapsed fold header (e.g. "4/4 steps"). */
export function summarizeTurnSteps(steps: RunningStepItem[]): TurnStepsSummary | null {
  if (!steps.length) return null;
  const total = steps.length;
  const done = steps.filter((step) => step.status === "done").length;
  const failed = steps.filter((step) => step.status === "failed").length;
  return {
    done,
    failed,
    total,
    allDone: done === total,
    label: `${done}/${total} ${total === 1 ? "step" : "steps"}`,
  };
}

const STEP_TOOL_NAMES = new Set(["update_steps", "TodoWrite", "update_plan", "plan"]);
const FOCUS_TOOL_NAMES = new Set(["update_focus"]);

function normalizeToolName(name: string): string {
  const trimmed = name.trim();
  const idx = trimmed.lastIndexOf("__");
  const base = idx >= 0 ? trimmed.slice(idx + 2) : trimmed;
  return base.replace(/^Run\s+/i, "");
}

export function isStepListToolName(name: string): boolean {
  return STEP_TOOL_NAMES.has(normalizeToolName(name));
}

export function isFocusToolName(name: string): boolean {
  return FOCUS_TOOL_NAMES.has(normalizeToolName(name));
}

function normalizeStepStatus(raw: unknown): RunningStepStatus {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "done" || s === "completed" || s === "complete") return "done";
  if (s === "inprogress" || s === "in_progress" || s === "in-progress" || s === "running" || s === "active") return "in_progress";
  if (s === "failed" || s === "error") return "failed";
  if (s === "skipped" || s === "cancelled" || s === "canceled") return "skipped";
  return "pending";
}

/** Extract normalized checklist items from `update_steps`, `TodoWrite`, `update_plan`, or ACP `plan`. */
export function extractStepsFromToolCall(call: ToolCall): RunningStepItem[] | null {
  if (call.result?.isError || !isStepListToolName(call.name)) return null;
  if (!call.input || typeof call.input !== "object") return null;
  const input = call.input as Record<string, unknown>;
  const rawList = Array.isArray(input.steps)
    ? input.steps
    : Array.isArray(input.todos)
      ? input.todos
      : Array.isArray(input.plan)
        ? input.plan
        : Array.isArray(input.entries)
          ? input.entries
          : null;
  if (!rawList) return null;

  const items: RunningStepItem[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const title =
      typeof obj.title === "string" && obj.title.trim()
        ? obj.title.trim()
        : typeof obj.content === "string" && obj.content.trim()
          ? obj.content.trim()
          : typeof obj.step === "string" && obj.step.trim()
            ? obj.step.trim()
            : "";
    if (!title) continue;
    const activeTitle =
      typeof obj.activeForm === "string" && obj.activeForm.trim()
        ? obj.activeForm.trim()
        : undefined;
    items.push({
      title,
      activeTitle,
      status: normalizeStepStatus(obj.status),
    });
  }
  return items.length > 0 ? items : null;
}

// Claude creates tasks individually. Only join updates to a confirmed ID in
// this turn, never to a position in the list or a background command's ID.
function applyClaudeTask(tasks: Map<string, RunningStepItem>, call: ToolCall): boolean {
  if (call.name !== "TaskCreate" && call.name !== "TaskUpdate") return false;
  if (!call.result || call.result.isError || call.abandoned || !call.input || typeof call.input !== "object") return false;
  const input = call.input as Record<string, unknown>;
  const subject = typeof input.subject === "string" ? input.subject.trim() : "";
  const activeTitle = typeof input.activeForm === "string" ? input.activeForm.trim() || undefined : undefined;
  if (call.name === "TaskCreate") {
    const result = call.result.structured as { task?: { id?: string | number } } | undefined;
    const id = result?.task?.id ?? call.result.text.match(/^\s*(?:Task|Created(?: task)?)\s+#(\d+)\b/i)?.[1];
    if (!id || !subject) return false;
    tasks.set(String(id), { title: subject, activeTitle, status: "pending" });
    return true;
  }
  const id = String(input.taskId ?? input.task_id ?? "");
  const task = tasks.get(id);
  if (!task) return false;
  if (input.status === "deleted") return tasks.delete(id);
  if (!subject && !activeTitle && !input.status) return false;
  if (subject) task.title = subject;
  if (activeTitle) task.activeTitle = activeTitle;
  if (input.status) task.status = normalizeStepStatus(input.status);
  return true;
}

/** Extract the latest live step checklist across all step/plan tools in a turn. */
export function extractTurnSteps(work: WorkItem[]): TurnStepsState | null {
  const allKeys = new Set<string>();
  const tasks = new Map<string, RunningStepItem>();
  let latestItems: RunningStepItem[] | null = null;
  let latestKey: string | null = null;

  for (const item of work) {
    if (item.kind !== "tool") continue;
    if (applyClaudeTask(tasks, item.call)) {
      allKeys.add(item.key);
      latestKey = item.key;
      latestItems = null;
      continue;
    }
    const extracted = extractStepsFromToolCall(item.call);
    if (!extracted) continue;
    allKeys.add(item.key);
    latestItems = extracted;
    latestKey = item.key;
  }

  if (!latestKey) return null;
  latestItems ??= Array.from(tasks.values());
  if (!latestItems.length) return null;
  return { items: latestItems, latestKey, allKeys };
}

/** Extract the latest `update_focus` label in a turn so the live activity header shows it cleanly. */
export function extractTurnFocus(work: WorkItem[]): TurnFocusState | null {
  const allKeys = new Set<string>();
  let latestFocus: string | null = null;

  for (const item of work) {
    if (item.kind !== "tool" || !isFocusToolName(item.call.name)) continue;
    allKeys.add(item.key);
    const input = item.call.input;
    if (input && typeof input === "object") {
      const raw = (input as Record<string, unknown>).focus;
      if (typeof raw === "string" && raw.trim()) {
        latestFocus = raw.trim();
      }
    }
  }

  if (!latestFocus && allKeys.size === 0) return null;
  return { focus: latestFocus ?? "", allKeys };
}

/** Animated 2x2 pulsing dot-grid icon for an actively running step. */
export function RunningDotsIcon({ active = true, className }: { active?: boolean; className?: string }) {
  return (
    <svg
      viewBox="0 0 14 14"
      fill="currentColor"
      role="img"
      aria-label="In progress"
      className={cn("size-3.5 shrink-0 text-foreground/85", className)}
      data-testid="running-dots-icon"
    >
      <circle cx="4.25" cy="4.25" r="1.5" className={active ? "running-dot-1" : "opacity-60"} />
      <circle cx="9.75" cy="4.25" r="1.5" className={active ? "running-dot-2" : "opacity-60"} />
      <circle cx="9.75" cy="9.75" r="1.5" className={active ? "running-dot-3" : "opacity-60"} />
      <circle cx="4.25" cy="9.75" r="1.5" className={active ? "running-dot-4" : "opacity-60"} />
    </svg>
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
        "mb-2.5 min-w-0 rounded-xl border border-border-subtle bg-surface-subtle/35 px-4 py-3",
        className,
      )}
      data-testid="running-steps-box"
    >
      {summary && (
        <div
          className="mb-2.5 flex items-center justify-between gap-2 border-b border-border-subtle/70 pb-2 text-xs"
          data-testid="running-steps-header"
        >
          <span className="font-medium text-foreground/85">{heading}</span>
          <span className="tabular-nums text-faint" data-testid="running-steps-progress">
            {summary.done}/{summary.total} done
          </span>
        </div>
      )}
      <ul aria-label="Current steps" className="space-y-2">
        {steps.map((step, idx) => (
          <li
            key={`${idx}:${step.title}`}
            className="flex min-w-0 items-start gap-3 text-sm leading-snug"
            data-step-status={step.status}
          >
            {step.status === "done" ? (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-faint" aria-label="Done" />
            ) : step.status === "in_progress" ? (
              <RunningDotsIcon active={active} className="mt-0.5" />
            ) : step.status === "failed" ? (
              <CircleX className="mt-0.5 size-4 shrink-0 text-destructive/85" aria-label="Failed" />
            ) : step.status === "skipped" ? (
              <Circle className="mt-0.5 size-4 shrink-0 text-faint/50" aria-label="Skipped" />
            ) : (
              <Circle className="mt-0.5 size-4 shrink-0 text-faint/80" aria-label="Pending" />
            )}
            <span
              className={cn(
                "min-w-0 break-words [overflow-wrap:anywhere]",
                step.status === "done"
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
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
