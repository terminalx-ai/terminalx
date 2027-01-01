import { Check, Circle } from "@/icons";
import { WorkingIndicator } from "@/components/ui/StatusPinwheel";
import { cn } from "@/lib/cn";
import type { ToolCardProps } from "./types";

export interface TodoItem {
  content: string;
  status: "completed" | "in_progress" | "pending";
  activeForm?: string;
}

export function extractTodos(input: unknown): TodoItem[] | null {
  if (!input || typeof input !== "object") return null;
  const raw = (input as Record<string, unknown>).todos;
  if (!Array.isArray(raw)) return null;
  const items: TodoItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const content = typeof obj.content === "string" ? obj.content.trim() : "";
    if (!content) continue;
    const rawStatus = typeof obj.status === "string" ? obj.status : "pending";
    const status: TodoItem["status"] =
      rawStatus === "completed" || rawStatus === "done"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "in-progress"
          ? "in_progress"
          : "pending";
    const activeForm = typeof obj.activeForm === "string" && obj.activeForm.trim() ? obj.activeForm.trim() : undefined;
    items.push({ content, status, activeForm });
  }
  return items;
}

function formatTime(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** The agent's own list of what is left, as it last wrote it. */
export function TodoCard({ call, todoUpdateCount }: ToolCardProps) {
  const todos = extractTodos(call.input);
  if (!todos || todos.length === 0) return null;

  const done = todos.filter((t) => t.status === "completed").length;
  const lastAt = formatTime(call.endedTs ?? call.startedTs);
  const updates = todoUpdateCount ?? 1;
  const history = [updates > 1 ? `Updated ${updates} times` : null, lastAt ? `Last updated at ${lastAt}` : null].filter(Boolean).join(". ");

  return (
    <div className="tx-quiet my-2.5 min-w-0 rounded-xl px-4 py-3" data-testid="todo-card">
      <div className="flex items-baseline justify-between gap-2 text-body" title={history || undefined}>
        <span className="font-medium text-foreground">Todo list</span>
        <span className="tabular-nums text-muted-foreground" data-testid="todo-progress">{done} of {todos.length} done</span>
      </div>
      <ul className="mt-2 space-y-1.5">
        {todos.map((item, idx) => (
          <li key={idx} className="flex items-start gap-2 text-body leading-snug" data-todo-status={item.status}>
            {item.status === "completed" ? (
              <Check className="mt-0.5 size-3.5 shrink-0 text-add" aria-label="Done" />
            ) : item.status === "in_progress" ? (
              <WorkingIndicator className="mt-0.5" label="In progress" />
            ) : (
              <Circle className="mt-0.5 size-3.5 shrink-0 text-faint" aria-label="To do" />
            )}
            <span className={cn("min-w-0 wrap-anywhere", item.status === "completed" ? "text-muted-foreground" : item.status === "in_progress" ? "font-medium text-foreground" : "text-foreground/90")}>
              {item.status === "in_progress" && item.activeForm ? item.activeForm : item.content}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
