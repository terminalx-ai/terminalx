import { Check, Circle, ListChecks } from "@/icons";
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
  return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

/** Specialized checklist card for `TodoWrite` tool calls (03.11, PRO-227). */
export function TodoCard({ call, todoUpdateCount }: ToolCardProps) {
  const todos = extractTodos(call.input);
  if (!todos || todos.length === 0) return null;

  const doneCount = todos.filter((t) => t.status === "completed").length;
  const total = todos.length;
  const percent = Math.round((doneCount / total) * 100);
  const lastAt = formatTime(call.endedTs ?? call.startedTs);
  const updates = todoUpdateCount ?? 1;

  return (
    <div className="my-2.5 overflow-hidden rounded-panel border border-border-subtle bg-surface-subtle" data-testid="todo-card">
      <div className="flex items-center gap-2 border-b border-border-subtle px-3.5 py-2">
        <ListChecks className="size-3.5 shrink-0 text-thinking" />
        <span className="text-xs font-medium text-foreground">Todo list</span>
        <span className="text-xs tabular-nums text-muted-foreground" data-testid="todo-progress">
          {doneCount} of {total} done
        </span>
        <div className="ml-auto h-1.5 w-20 overflow-hidden rounded-full bg-hairline-strong" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full rounded-full bg-add transition-[width]" style={{ width: `${percent}%` }} />
        </div>
      </div>

      <ul className="space-y-1.5 px-3.5 py-2.5">
        {todos.map((item, idx) => (
          <li key={idx} className="flex items-start gap-2 text-xs leading-relaxed" data-todo-status={item.status}>
            {item.status === "completed" ? (
              <Check className="mt-0.5 size-3.5 shrink-0 text-add" aria-label="Completed" />
            ) : item.status === "in_progress" ? (
              <WorkingIndicator className="mt-0.5 text-warning" label="In progress" />
            ) : (
              <Circle className="mt-0.5 size-3.5 shrink-0 text-faint" aria-label="Pending" />
            )}
            <span
              className={cn(
                "min-w-0",
                item.status === "completed"
                  ? "text-muted-foreground line-through"
                  : item.status === "in_progress"
                    ? "font-medium text-foreground"
                    : "text-foreground/90",
              )}
            >
              {item.status === "in_progress" && item.activeForm ? item.activeForm : item.content}
            </span>
          </li>
        ))}
      </ul>

      {(updates > 1 || lastAt) && (
        <div className="border-t border-border-subtle bg-veil-card px-3.5 py-1.5 text-2xs text-faint" data-testid="todo-footer">
          {updates > 1 ? `Updated ${updates} times` : "Updated once"}
          {lastAt ? ` · last at ${lastAt}` : ""}
        </div>
      )}
    </div>
  );
}
