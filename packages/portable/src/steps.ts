import { checklistEvents, isFocusToolName, isStepListToolName, type ToolCall, type Turn, type WorkItem } from "./transcript";

/** The step lists agents publish, read the same way for the desktop and the phone. */
export type RunningStepStatus = "done" | "in_progress" | "pending" | "skipped" | "failed";

export interface RunningStepItem {
  title: string;
  activeTitle?: string;
  status: RunningStepStatus;
}

export interface TurnStepsState {
  items: RunningStepItem[];
  latestKey: string;
  /** The rows the steps came from, which a chat does not draw a second time. */
  allKeys: Set<string>;
  /** The same rows by their call, for a list that keys its rows by call. */
  callIds: Set<string>;
}

export interface TurnFocusState {
  focus: string;
  allKeys: Set<string>;
  callIds: Set<string>;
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

/** Compact step completion count (e.g. "4/4 steps"). */
export function summarizeTurnSteps(steps: readonly RunningStepItem[]): TurnStepsSummary | null {
  if (!steps.length) return null;
  const count = (status: RunningStepStatus) => steps.filter((step) => step.status === status).length;
  const total = steps.length;
  const done = count("done");
  return {
    done,
    inProgress: count("in_progress"),
    pending: count("pending"),
    failed: count("failed"),
    total,
    allDone: done === total,
    label: `${done}/${total} ${total === 1 ? "step" : "steps"}`,
  };
}

function normalizeStepStatus(raw: unknown): RunningStepStatus {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "done" || s === "completed" || s === "complete") return "done";
  if (s === "inprogress" || s === "in_progress" || s === "in-progress" || s === "running" || s === "active") return "in_progress";
  if (s === "failed" || s === "error") return "failed";
  if (s === "skipped" || s === "cancelled" || s === "canceled") return "skipped";
  return "pending";
}

const words = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" ? value as Record<string, unknown> : null;

/** Extract normalized checklist items from `update_steps`, `TodoWrite`, `update_plan`, or ACP `plan`. */
export function extractStepsFromToolCall(call: ToolCall): RunningStepItem[] | null {
  if (call.result?.isError || !isStepListToolName(call.name)) return null;
  const input = record(call.input);
  const rawList = input && [input.steps, input.todos, input.plan, input.entries].find(Array.isArray);
  if (!rawList) return null;
  const items: RunningStepItem[] = [];
  for (const raw of rawList) {
    const entry = record(raw);
    const title = entry && (words(entry.title) || words(entry.content) || words(entry.step));
    if (!entry || !title) continue;
    items.push({ title, activeTitle: words(entry.activeForm) || undefined, status: normalizeStepStatus(entry.status) });
  }
  return items.length > 0 ? items : null;
}

/** What one of Claude's own task calls did, once its result confirmed it. */
type TaskChange =
  | { kind: "created"; id: string; step: RunningStepItem }
  | { kind: "deleted"; id: string }
  | { kind: "updated"; id: string; title: string; activeTitle?: string; status?: RunningStepStatus };

function taskChange(call: ToolCall): TaskChange | null {
  if (call.name !== "TaskCreate" && call.name !== "TaskUpdate") return null;
  const input = record(call.input);
  if (!call.result || call.result.isError || call.abandoned || !input) return null;
  const title = words(input.subject);
  const activeTitle = words(input.activeForm) || undefined;
  if (call.name === "TaskCreate") {
    const result = call.result.structured as { task?: { id?: string | number } } | undefined;
    const id = result?.task?.id ?? call.result.text.match(/^\s*(?:Task|Created(?: task)?)\s+#(\d+)\b/i)?.[1];
    return id && title ? { kind: "created", id: String(id), step: { title, activeTitle, status: "pending" } } : null;
  }
  const id = String(input.taskId ?? input.task_id ?? "");
  if (!id) return null;
  if (input.status === "deleted") return { kind: "deleted", id };
  if (!title && !activeTitle && !input.status) return null;
  return { kind: "updated", id, title, activeTitle, status: input.status ? normalizeStepStatus(input.status) : undefined };
}

function updateStep(step: RunningStepItem, change: Extract<TaskChange, { kind: "updated" }>): RunningStepItem {
  return { title: change.title || step.title, activeTitle: change.activeTitle ?? step.activeTitle, status: change.status ?? step.status };
}

// Claude creates tasks individually. Only join updates to a confirmed ID in
// this run, never to a position in the list or a background command's ID.
function applyClaudeTask(tasks: Map<string, RunningStepItem>, call: ToolCall): boolean {
  const change = taskChange(call);
  if (!change) return false;
  if (change.kind === "created") {
    tasks.set(change.id, change.step);
    return true;
  }
  const task = tasks.get(change.id);
  if (!task) return false;
  if (change.kind === "deleted") return tasks.delete(change.id);
  tasks.set(change.id, updateStep(task, change));
  return true;
}

/** Flatten single and grouped tool calls from a turn's work list. */
export function toolWork(work: readonly WorkItem[]): { key: string; call: ToolCall }[] {
  return work.flatMap((item) => item.kind === "tool" ? [{ key: item.key, call: item.call }]
    : item.kind === "tool_group" ? item.calls.map((call) => ({ key: `${item.key}:${call.callId}`, call })) : []);
}

/** Extract the latest live step checklist across all step/plan tools in a turn. */
export function extractTurnSteps(work: readonly WorkItem[]): TurnStepsState | null {
  const allKeys = new Set<string>();
  const callIds = new Set<string>();
  const tasks = new Map<string, RunningStepItem>();
  let latestItems: RunningStepItem[] | null = null;
  let latestKey: string | null = null;
  for (const { key, call } of toolWork(work)) {
    const applied = applyClaudeTask(tasks, call);
    const extracted = applied ? null : extractStepsFromToolCall(call);
    if (!applied && !extracted) continue;
    allKeys.add(key);
    callIds.add(call.callId);
    latestItems = extracted;
    latestKey = key;
  }
  if (!latestKey) return null;
  latestItems ??= Array.from(tasks.values());
  return latestItems.length ? { items: latestItems, latestKey, allKeys, callIds } : null;
}

/** Extract the latest `update_focus` label in a turn so the live activity header shows it cleanly. */
export function extractTurnFocus(work: readonly WorkItem[]): TurnFocusState | null {
  const allKeys = new Set<string>();
  const callIds = new Set<string>();
  let focus = "";
  for (const { key, call } of toolWork(work)) {
    if (!isFocusToolName(call.name)) continue;
    allKeys.add(key);
    callIds.add(call.callId);
    focus = words(record(call.input)?.focus) || focus;
  }
  return allKeys.size ? { focus, allKeys, callIds } : null;
}

export interface ConversationSteps {
  items: RunningStepItem[];
  /** When the list last really changed: an agent that sends the same list again changed nothing. */
  changedAt?: string;
  /** The turn it last changed in is over and a later one has begun. */
  earlier: boolean;
}

const isOpen = (step: RunningStepItem) => step.status === "pending" || step.status === "in_progress";

/**
 * The agent's step list over the whole conversation. A turn's own reader
 * (`extractTurnSteps`) forgets a task when its turn ends, so an update two
 * turns later is lost there; here it still counts.
 *
 * A list with nothing open goes when the person writes again: it was about the
 * work before. One with open steps stays, because the agent never said that it
 * dropped them. `null` when there is none, and when an update names a task
 * that was never seen created (its turn is not loaded): the list is then known
 * to be incomplete, and a count of it would be wrong.
 */
export function conversationSteps(turns: readonly Turn[]): ConversationSteps | null {
  let list: RunningStepItem[] | null = null;
  let tasks = new Map<string, RunningStepItem>();
  let shown = new Set<string>();
  let incomplete = false;
  let changedAt: string | undefined;
  let changedIn = -1;
  let agent: string | undefined;
  let before = "[]";
  const items = () => list ?? [...shown].map((id) => tasks.get(id)!);
  const forget = () => { list = null; tasks = new Map(); shown = new Set(); incomplete = false; before = "[]"; };

  turns.forEach((turn, index) => {
    // Another agent took over: the list of the one before is not its plan.
    if (turn.agent && agent && turn.agent !== agent) forget();
    agent = turn.agent ?? agent;
    if (turn.prompt && !turn.prompt.bot && !turn.prompt.withdrawn && !items().some(isOpen)) {
      list = null;
      shown = new Set();
      before = "[]";
    }
    for (const { call } of toolWork(checklistEvents(turn))) {
      const change = taskChange(call);
      if (change?.kind === "created") {
        // A number given out twice is a new list of the agent's.
        if (tasks.has(change.id)) forget();
        list = null;
        tasks.set(change.id, change.step);
        shown.add(change.id);
      } else if (change) {
        const task = tasks.get(change.id);
        if (!task) { incomplete = true; continue; }
        list = null;
        if (change.kind === "deleted") {
          tasks.delete(change.id);
          shown.delete(change.id);
        } else {
          const next = updateStep(task, change);
          tasks.set(change.id, next);
          if (isOpen(next)) shown.add(change.id);
        }
      } else {
        const whole = extractStepsFromToolCall(call);
        if (!whole) continue;
        list = whole;
        incomplete = false;
      }
      const now = JSON.stringify(items());
      if (now === before) continue;
      before = now;
      changedAt = call.endedTs ?? call.startedTs ?? turn.ts;
      changedIn = index;
    }
  });
  const found = items();
  if (incomplete || !found.length) return null;
  // What the app notes after a turn's end (a checkpoint, a line about the session) opens a turn of nobody's: no later one.
  const later = turns.slice(changedIn + 1).some((turn) => turn.prompt || turn.work.some((item) => item.kind === "tool" || item.kind === "tool_group" || item.kind === "text" || item.kind === "reasoning"));
  return { items: found, changedAt, earlier: later };
}
