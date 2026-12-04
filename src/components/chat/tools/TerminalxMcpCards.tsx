import { useState } from "react";
import {
  Check,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  FileDiff,
  Globe,
  Loader2,
  MessageCircleQuestion,
  MessageSquare,
  Terminal,
} from "@/icons";
import { cn } from "@/lib/cn";
import { openBrowserTab } from "@/lib/browser";
import { McpServerBadge } from "../mcp/mcpIcons";
import type { ToolCardProps } from "./types";

export const TERMINALX_MCP_TOOLS = [
  "workspace_diff",
  "terminal_output",
  "diff_comments",
  "update_progress",
  "open_browser_tab",
  "ask_user_question",
] as const;

export type TerminalxMcpToolName = (typeof TERMINALX_MCP_TOOLS)[number];

const TERMINALX_TOOL_SET: ReadonlySet<string> = new Set(TERMINALX_MCP_TOOLS);

/**
 * Normalize a Claude/Codex MCP tool call name into one of the built-in
 * tool names that have a card here (`mcp__terminalx__update_progress`, `terminalx__update_progress`,
 * `terminalx.update_progress`, `terminalx/update_progress`, or bare `update_progress`).
 */
export function terminalxMcpToolName(name: string): TerminalxMcpToolName | null {
  let candidate = name.trim();
  for (const prefix of ["mcp__terminalx__", "terminalx__", "terminalx.", "terminalx/"]) {
    if (candidate.startsWith(prefix)) {
      candidate = candidate.slice(prefix.length);
      break;
    }
  }
  return TERMINALX_TOOL_SET.has(candidate) ? (candidate as TerminalxMcpToolName) : null;
}

/** Whether a tool call is TerminalX's `update_progress` MCP tool. */
export function isProgressUpdateTool(name: string): boolean {
  return terminalxMcpToolName(name) === "update_progress";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseResultJson(text?: string): Record<string, unknown> | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readString(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

function readPositiveInt(obj: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 1) return Math.round(val);
  }
  return null;
}

function formatClock(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

/**
 * In-place updating progress card for TerminalX's `update_progress` MCP tool (PRO-229).
 * Repeated calls in the same turn collapse into one card showing the latest
 * title, project, step text, and `Step N of M`.
 */
export function ProgressCard({ call, progressUpdateCount }: ToolCardProps) {
  const input = asRecord(call.input);
  const result = parseResultJson(call.result?.text) ?? {};

  const title = readString(input, "title") ?? readString(result, "title") ?? "Working…";
  const project = readString(input, "project") ?? readString(result, "project");
  const step = readString(input, "step") ?? readString(result, "step") ?? "";
  const stepIndex = readPositiveInt(input, "step_index", "stepIndex") ?? readPositiveInt(result, "stepIndex", "step_index") ?? 1;
  const stepTotal = Math.max(
    stepIndex,
    readPositiveInt(input, "step_total", "stepTotal") ?? readPositiveInt(result, "stepTotal", "step_total") ?? stepIndex,
  );
  const rawStatus = readString(input, "status") ?? readString(result, "status");
  const isError = call.result?.isError || rawStatus === "error";
  const isDone = !isError && (rawStatus === "done" || (stepIndex >= stepTotal && !!call.result));
  const percent = Math.max(0, Math.min(100, Math.round((stepIndex / stepTotal) * 100)));
  const updates = progressUpdateCount ?? 1;
  const updatedAt = formatClock(call.endedTs ?? call.startedTs);

  return (
    <div className="my-2.5 overflow-hidden rounded-panel border border-border-subtle bg-surface-subtle" data-testid="progress-card">
      <div className="flex items-center gap-2 border-b border-border-subtle px-3.5 py-2">
        {isError ? (
          <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-label="Error" />
        ) : isDone ? (
          <Check className="size-3.5 shrink-0 text-add" aria-label="Completed" />
        ) : (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-accent" aria-label="In progress" />
        )}
        <span className="min-w-0 truncate text-xs font-medium text-foreground" data-testid="progress-title">
          {title}
        </span>
        {project && (
          <span
            className="shrink-0 rounded bg-veil-raised px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
            data-testid="progress-project"
          >
            {project}
          </span>
        )}
        <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground" data-testid="progress-step-counter">
          Step {stepIndex} of {stepTotal}
        </span>
      </div>

      <div className="space-y-2 px-3.5 py-2.5">
        {step && (
          <p className="text-xs leading-relaxed text-foreground/90" data-testid="progress-step-text">
            {step}
          </p>
        )}
        <div
          className="h-1.5 w-full overflow-hidden rounded-full bg-hairline-strong"
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`${title}: step ${stepIndex} of ${stepTotal}`}
        >
          <div
            className={cn("h-full rounded-full transition-[width]", isError ? "bg-destructive" : isDone ? "bg-add" : "bg-accent")}
            style={{ width: `${percent}%` }}
          />
        </div>
      </div>

      {(updates > 1 || updatedAt) && (
        <div className="flex items-center justify-between gap-2 border-t border-hairline bg-veil-card px-3.5 py-1.5 text-2xs text-faint" data-testid="progress-footer">
          <span>
            {updates > 1 ? `Updated ${updates} times` : "Progress update"}
            {updatedAt ? ` · ${updatedAt}` : ""}
          </span>
          <span className="font-mono text-3xs uppercase tracking-wide text-faint">terminalx</span>
        </div>
      )}
    </div>
  );
}

/** Summary card for `workspace_diff` MCP calls. */
export function WorkspaceDiffCard({ call, defaultOpen = false }: ToolCardProps) {
  const [open, setOpen] = useState(defaultOpen);
  const input = asRecord(call.input);
  const result = parseResultJson(call.result?.text);
  const failed = !!call.result?.isError;
  const pending = !call.result && !call.abandoned;

  const path = readString(input, "path") ?? (result ? readString(result, "path") : null);
  const staged = input.staged === true || result?.staged === true;
  const base = readString(input, "base") ?? (result ? readString(result, "base") : null);
  const files = Array.isArray(result?.files) ? result.files : [];
  const fileCount = typeof result?.fileCount === "number" ? result.fileCount : files.length;
  const diffText = typeof result?.diff === "string" ? result.diff : call.result?.text ?? "";

  let added = 0;
  let removed = 0;
  for (const f of files) {
    const rec = asRecord(f);
    if (typeof rec.added === "number") added += rec.added;
    if (typeof rec.removed === "number") removed += rec.removed;
  }

  const expandable = !pending && !!diffText;

  return (
    <div className="my-1.5 overflow-hidden rounded-control border border-border-subtle bg-surface-subtle" data-testid="terminalx-workspace-diff-card">
      <button
        type="button"
        disabled={!expandable}
        onClick={() => expandable && setOpen((o) => !o)}
        aria-expanded={expandable ? open : undefined}
        className={cn("flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors", expandable && "cursor-pointer hover:bg-surface-hover")}
      >
        <McpServerBadge name="terminalx" builtIn className="size-4" />
        {pending ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
        ) : failed ? (
          <CircleAlert className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <FileDiff className="size-3.5 shrink-0 text-info" />
        )}
        <span className={cn("shrink-0 font-medium", failed ? "text-destructive" : "text-foreground")}>Workspace diff</span>
        {path && <span className="min-w-0 truncate font-mono text-muted-foreground">{path}</span>}
        {staged && <span className="shrink-0 rounded bg-veil-raised px-1.5 py-0.5 text-2xs text-muted-foreground">staged</span>}
        {base && <span className="shrink-0 font-mono text-2xs text-faint">vs {base}</span>}
        {!pending && !failed && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums text-faint">
            <span>{fileCount} {fileCount === 1 ? "file" : "files"}</span>
            {added > 0 && <span className="text-add">+{added}</span>}
            {removed > 0 && <span className="text-destructive">−{removed}</span>}
          </span>
        )}
        {expandable && <ChevronRight className={cn("size-3.5 shrink-0 text-faint transition-transform", open && "rotate-90")} />}
      </button>
      {open && diffText && (
        <pre className={cn("max-h-64 overflow-auto scrollbar-thin border-t border-hairline bg-well px-3 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap select-text", failed && "text-destructive")}>
          {diffText.slice(0, 20_000)}
        </pre>
      )}
    </div>
  );
}

/** Summary card for `terminal_output` MCP calls. */
export function TerminalOutputCard({ call, defaultOpen = false }: ToolCardProps) {
  const [open, setOpen] = useState(defaultOpen);
  const input = asRecord(call.input);
  const result = parseResultJson(call.result?.text);
  const failed = !!call.result?.isError;
  const pending = !call.result && !call.abandoned;

  const paneId = (result ? readString(result, "paneId", "pane_id") : null) ?? readString(input, "pane_id", "paneId");
  const lines = typeof result?.lines === "number" ? result.lines : readPositiveInt(input, "lines");
  const output = typeof result?.output === "string" ? result.output : call.result?.text ?? "";
  const expandable = !pending && !!output;

  return (
    <div className="my-1.5 overflow-hidden rounded-control border border-border-subtle bg-surface-subtle" data-testid="terminalx-terminal-output-card">
      <button
        type="button"
        disabled={!expandable}
        onClick={() => expandable && setOpen((o) => !o)}
        aria-expanded={expandable ? open : undefined}
        className={cn("flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors", expandable && "cursor-pointer hover:bg-surface-hover")}
      >
        <McpServerBadge name="terminalx" builtIn className="size-4" />
        {pending ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
        ) : failed ? (
          <CircleAlert className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <Terminal className="size-3.5 shrink-0 text-add" />
        )}
        <span className={cn("shrink-0 font-medium", failed ? "text-destructive" : "text-foreground")}>Terminal output</span>
        {paneId && <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">{paneId}</span>}
        {lines != null && !failed && (
          <span className="ml-auto shrink-0 font-mono text-2xs tabular-nums text-faint">
            {lines} {lines === 1 ? "line" : "lines"}
          </span>
        )}
        {expandable && <ChevronRight className={cn("size-3.5 shrink-0 text-faint transition-transform", open && "rotate-90")} />}
      </button>
      {open && output && (
        <pre className={cn("max-h-64 overflow-auto scrollbar-thin border-t border-hairline bg-well px-3 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap select-text", failed && "text-destructive")}>
          {output.slice(0, 20_000)}
        </pre>
      )}
    </div>
  );
}

/** Summary card for `diff_comments` MCP calls. */
export function DiffCommentsCard({ call, defaultOpen = false }: ToolCardProps) {
  const [open, setOpen] = useState(defaultOpen);
  const input = asRecord(call.input);
  const result = parseResultJson(call.result?.text);
  const failed = !!call.result?.isError;
  const pending = !call.result && !call.abandoned;

  const path = readString(input, "path") ?? (result ? readString(result, "path") : null);
  const comments = Array.isArray(result?.comments) ? result.comments : [];
  const count = typeof result?.count === "number" ? result.count : comments.length;
  const expandable = !pending && (comments.length > 0 || (failed && !!call.result?.text));

  return (
    <div className="my-1.5 overflow-hidden rounded-control border border-border-subtle bg-surface-subtle" data-testid="terminalx-diff-comments-card">
      <button
        type="button"
        disabled={!expandable}
        onClick={() => expandable && setOpen((o) => !o)}
        aria-expanded={expandable ? open : undefined}
        className={cn("flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors", expandable && "cursor-pointer hover:bg-surface-hover")}
      >
        <McpServerBadge name="terminalx" builtIn className="size-4" />
        {pending ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
        ) : failed ? (
          <CircleAlert className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <MessageSquare className="size-3.5 shrink-0 text-thinking" />
        )}
        <span className={cn("shrink-0 font-medium", failed ? "text-destructive" : "text-foreground")}>Diff comments</span>
        {path && <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">{path}</span>}
        {!pending && !failed && (
          <span className="ml-auto shrink-0 text-2xs tabular-nums text-faint">
            {count === 0 ? "none" : `${count} ${count === 1 ? "comment" : "comments"}`}
          </span>
        )}
        {expandable && <ChevronRight className={cn("size-3.5 shrink-0 text-faint transition-transform", open && "rotate-90")} />}
      </button>
      {open && (
        <div className="divide-y divide-hairline border-t border-hairline bg-well px-3 py-1.5 text-xs">
          {failed ? (
            <p className="py-1 font-mono text-2xs text-destructive">{call.result?.text}</p>
          ) : (
            comments.map((entry, idx) => {
              const item = asRecord(entry);
              const file = readString(item, "path") ?? "file";
              const start = readPositiveInt(item, "startLine", "start_line");
              const note = readString(item, "note", "body") ?? "";
              return (
                <div key={idx} className="py-1.5">
                  <div className="font-mono text-2xs text-muted-foreground">
                    {file}
                    {start != null ? `:${start}` : ""}
                  </div>
                  {note && <p className="mt-0.5 text-xs text-foreground/90 whitespace-pre-wrap">{note}</p>}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

/** Summary card for `open_browser_tab` MCP calls. */
export function OpenBrowserTabCard({ call, sessionId }: ToolCardProps) {
  const input = asRecord(call.input);
  const result = parseResultJson(call.result?.text);
  const failed = !!call.result?.isError;
  const pending = !call.result && !call.abandoned;

  const url = readString(input, "url") ?? (result ? readString(result, "url") : null) ?? "";
  const title = readString(input, "title") ?? (result ? readString(result, "title") : null);

  return (
    <div className="my-1.5 flex items-center gap-2 rounded-control border border-border-subtle bg-surface-subtle px-3 py-2 text-xs" data-testid="terminalx-open-browser-card">
      <McpServerBadge name="terminalx" builtIn className="size-4" />
      {pending ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
      ) : failed ? (
        <CircleAlert className="size-3.5 shrink-0 text-destructive" />
      ) : (
        <Globe className="size-3.5 shrink-0 text-merged" />
      )}
      <span className={cn("shrink-0 font-medium", failed ? "text-destructive" : "text-foreground")}>
        {pending ? "Opening browser tab" : failed ? "Browser tab failed" : "Opened browser tab"}
      </span>
      {title && <span className="shrink-0 text-muted-foreground">{title}</span>}
      {url && (
        <span className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground" title={url}>
          {url}
        </span>
      )}
      {url && sessionId && !failed && (
        <button
          type="button"
          onClick={() => openBrowserTab(sessionId, url)}
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-veil-raised hover:text-foreground"
        >
          <ExternalLink className="size-3" />
          Focus
        </button>
      )}
    </div>
  );
}

/** Summary card for `ask_user_question` MCP calls. */
export function AskUserQuestionCard({ call }: ToolCardProps) {
  const input = asRecord(call.input);
  const result = parseResultJson(call.result?.text);
  const failed = !!call.result?.isError;
  const pending = !call.result && !call.abandoned;

  const header = readString(input, "header") ?? (result ? readString(result, "header") : null);
  const question = readString(input, "question") ?? (result ? readString(result, "question") : null) ?? "Question";
  const answer = result ? readString(result, "answer") : null;
  const options = Array.isArray(input.options)
    ? input.options.map((o) => readString(asRecord(o), "label")).filter((s): s is string => !!s)
    : [];

  return (
    <div className="my-1.5 overflow-hidden rounded-control border border-border-subtle bg-surface-subtle" data-testid="terminalx-ask-question-card">
      <div className="flex items-center gap-2 border-b border-border-subtle px-3 py-2 text-xs">
        <McpServerBadge name="terminalx" builtIn className="size-4" />
        {pending ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
        ) : failed ? (
          <CircleAlert className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <MessageCircleQuestion className="size-3.5 shrink-0 text-thinking" />
        )}
        <span className={cn("font-medium", failed ? "text-destructive" : "text-foreground")}>
          {header ?? "Question"}
        </span>
        <span className="ml-auto text-2xs text-faint">
          {pending ? "Waiting for answer" : failed ? "Unanswered" : "Answered"}
        </span>
      </div>
      <div className="space-y-1.5 px-3 py-2 text-xs">
        <p className="text-foreground/90">{question}</p>
        {options.length > 0 && !answer && (
          <div className="flex flex-wrap gap-1">
            {options.map((label) => (
              <span key={label} className="rounded bg-veil-raised px-1.5 py-0.5 text-2xs text-muted-foreground">
                {label}
              </span>
            ))}
          </div>
        )}
        {answer && (
          <div className="flex items-center gap-1.5 text-xs text-add" data-testid="ask-question-answer">
            <Check className="size-3 shrink-0" />
            <span>{answer}</span>
          </div>
        )}
        {failed && call.result?.text && (
          <p className="font-mono text-2xs text-destructive">{call.result.text}</p>
        )}
      </div>
    </div>
  );
}
