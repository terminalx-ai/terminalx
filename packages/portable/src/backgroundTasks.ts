import type { BackgroundTask } from "./events";
import type { ToolCall } from "./transcript";

const REPORT = "Tool is running as a background task with task id: ";
const LAUNCH_TOOLS = new Set(["execute", "run_command", "bash", "execute_command", "shell", "schedule"]);

function shortLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const first = value.split("\n").map(line => line.trim()).find(Boolean);
  return first && Array.from(first).slice(0, 80).join("");
}

/** Check that this launch report belongs to the command that returned it. */
export function backgroundTaskReport(call: ToolCall) {
  const result = call.result;
  if (!result || result.isError) return;
  const text = result.text.trimStart();
  if (!text.startsWith(REPORT)) return;
  const [idLine, descriptionLine] = text.slice(REPORT.length).split("\n", 2);
  const id = idLine.trimEnd();
  if (!/^[\w./:-]+$/.test(id)) return;
  const input = (call.input ?? {}) as Record<string, unknown>;
  const tool = (call.name.split("__").pop() ?? "").trim().replace(/^Run\s+/i, "").toLowerCase();
  const provisional = input.run_in_background === true || tool === "monitor";
  if (!provisional && !LAUNCH_TOOLS.has(tool)) return;
  const explicit = provisional || tool === "schedule" || input.IsDaemon === true || input.isDaemon === true || input.background === true;
  const command = shortLabel(input.command) || shortLabel(input.CommandLine);
  const label = shortLabel(input.toolSummary) || shortLabel(input.description) || command || shortLabel(input.Prompt);
  const description = descriptionLine?.startsWith("Task Description:") ? shortLabel(descriptionLine.slice("Task Description:".length)) : undefined;
  if (!explicit && (result.exitCode != null || !description || (description !== command && description !== label))) return;
  return { id, label: label || description || id };
}

/**
 * The runtime publishes a snapshot just before the tool result that changed it.
 * Older versions mistook quoted reports for launches. Repair only newly added
 * IDs and retain each correction until that ID leaves the snapshot.
 */
export class BackgroundTaskReplay {
  // An unchanged label is undefined. A rejected report is null.
  private corrections = new Map<string, string | null | undefined>();
  private readonly added = new Set<string>();
  private snapshotSeq = 0;

  snapshot(tasks: BackgroundTask[], seq: number): BackgroundTask[] {
    this.snapshotSeq = seq;
    this.added.clear();
    const previous = this.corrections;
    this.corrections = new Map();
    return tasks.flatMap(task => {
      if (task.kind !== "background") return [task];
      // Older parsers captured escaped JSONL through the end of the line.
      if (/\\[rn]/.test(task.id)) return [];
      if (!previous.has(task.id)) this.added.add(task.id);
      const label = previous.get(task.id);
      this.corrections.set(task.id, label);
      return label === null ? [] : [label ? { ...task, label } : task];
    });
  }

  completed(tasks: BackgroundTask[], call: ToolCall): BackgroundTask[] {
    if (!this.added.size) return tasks;
    const text = call.result?.text ?? "";
    const start = text.indexOf(REPORT);
    const id = start < 0 ? "" : text.slice(start + REPORT.length).split("\n", 1)[0].trim();
    const added = this.added.has(id);
    this.added.clear();
    if (!added || call.seq >= this.snapshotSeq) return tasks;
    const report = backgroundTaskReport(call);
    if (!report) {
      this.corrections.set(id, null);
      return tasks.filter(task => task.id !== id);
    }
    const task = tasks.find(task => task.id === id);
    if (task?.label && task.label !== "Background task") return tasks;
    this.corrections.set(id, report.label);
    return tasks.map(task => task.id === id ? { ...task, label: report.label } : task);
  }
}
