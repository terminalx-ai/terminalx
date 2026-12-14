import type { ToolCall, Turn, WorkItem } from "@terminalx/portable/transcript";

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
  inProgress: number;
  pending: number;
  failed: number;
  total: number;
  allDone: boolean;
  label: string;
}

/** Compact step completion count for a turn header or composer panel (e.g. "4/4 steps"). */
export function summarizeTurnSteps(steps: readonly RunningStepItem[]): TurnStepsSummary | null {
  if (!steps.length) return null;
  const total = steps.length;
  let done = 0;
  let inProgress = 0;
  let pending = 0;
  let failed = 0;
  for (const step of steps) {
    if (step.status === "done") done += 1;
    else if (step.status === "in_progress") inProgress += 1;
    else if (step.status === "failed") failed += 1;
    else if (step.status === "pending") pending += 1;
  }
  return {
    done,
    inProgress,
    pending,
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

// Claude creates tasks individually. Only join updates to a confirmed ID in this turn.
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

/** Flatten single and grouped tool calls from a turn's work list. */
function iterToolWork(work: readonly WorkItem[]): Array<{ key: string; call: ToolCall }> {
  const out: Array<{ key: string; call: ToolCall }> = [];
  for (const item of work) {
    if (item.kind === "tool") {
      out.push({ key: item.key, call: item.call });
    } else if (item.kind === "tool_group") {
      for (const call of item.calls) {
        out.push({ key: `${item.key}:${call.callId}`, call });
      }
    }
  }
  return out;
}

/** Extract the latest live step checklist across all step/plan tools in a turn. */
export function extractTurnSteps(work: readonly WorkItem[]): TurnStepsState | null {
  const allKeys = new Set<string>();
  const tasks = new Map<string, RunningStepItem>();
  let latestItems: RunningStepItem[] | null = null;
  let latestKey: string | null = null;

  for (const { key, call } of iterToolWork(work)) {
    if (applyClaudeTask(tasks, call)) {
      allKeys.add(key);
      allKeys.add(call.callId);
      latestKey = key;
      latestItems = null;
      continue;
    }
    const extracted = extractStepsFromToolCall(call);
    if (!extracted) continue;
    allKeys.add(key);
    allKeys.add(call.callId);
    latestItems = extracted;
    latestKey = key;
  }

  if (!latestKey) return null;
  latestItems ??= Array.from(tasks.values());
  if (!latestItems.length) return null;
  return { items: latestItems, latestKey, allKeys };
}

/** Extract the latest `update_focus` label in a turn so the live activity fold shows it cleanly. */
export function extractTurnFocus(work: readonly WorkItem[]): TurnFocusState | null {
  const allKeys = new Set<string>();
  let latestFocus: string | null = null;

  for (const { key, call } of iterToolWork(work)) {
    if (!isFocusToolName(call.name)) continue;
    allKeys.add(key);
    allKeys.add(call.callId);
    const input = call.input;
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

/**
 * Resolve the most recent turn with checklist steps for the pinned panel above
 * the mobile chat composer.
 */
export function latestTurnSteps(turns: readonly Turn[]): { turnKey: string; steps: RunningStepItem[]; active: boolean } | null {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    const extracted = extractTurnSteps(turn.work);
    if (extracted && extracted.items.length > 0) {
      return { turnKey: turn.key, steps: extracted.items, active: Boolean(turn.live) };
    }
  }
  return null;
}
