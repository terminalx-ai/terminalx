import { useEffect, useMemo, useState } from "react";
import { ProcessingMark, StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { Check, ChevronRight, CircleAlert, Code2, FileText, ListTodo, Square, Users } from "@/icons";
import { cn } from "@/lib/cn";
import { formatDuration } from "@/lib/time";
import { agent as agentApi, type SidechainStep, type SidechainTranscript } from "@/lib/api";
import { parseStepResult, type StepResult } from "@/lib/stepResult";
import { ChatLink } from "../ChatLink";
import { StepResultRow } from "../StepResultRow";
import { useDisclosure } from "../disclosures";
import { Markdown } from "../Markdown";
import { LinkedText } from "../LinkedText";
import type { ToolCardProps } from "./types";

const INITIAL_VISIBLE_TOOLS = 3;

function prettyModel(model?: string): string | null {
  if (!model) return null;
  const cleaned = model.replace(/^claude-/i, "").replace(/-\d{8}$/, "");
  return cleaned
    .split("-")
    .map((part, i) => (i === 0 ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join(" ")
    .replace(/(\d)\s+(\d)/g, "$1.$2");
}

function durationOf(call: ToolCardProps["call"], transcript: SidechainTranscript | null): number | null {
  if (transcript?.durationMs != null) return transcript.durationMs;
  const start = Date.parse(call.startedTs ?? "");
  const end = Date.parse(call.endedTs ?? "");
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
}

/**
 * Expandable sub-agent card for `Task` / `Agent` / `spawn_agent` tool calls (03.11, PRO-227).
 * Tails Claude's sidechain transcript linked to `call.callId` and renders Formatted and Raw views,
 * falling back to `"Transcript unavailable"` when the layout is unknown or missing.
 */
export function SubagentCard({
  call,
  sessionId,
  tabId,
  defaultOpen,
  linkContext,
  loadSubagentTranscript = agentApi.subagentTranscript,
}: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`subagent:${call.callId}`, defaultOpen ?? false);
  const [view, setView] = useState<"formatted" | "raw">("formatted");
  const [showAllTools, setShowAllTools] = useState(false);
  const [transcript, setTranscript] = useState<SidechainTranscript | null>(null);
  const [loading, setLoading] = useState(false);

  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const description = typeof input.description === "string" && input.description.trim() ? input.description.trim() : null;
  const subagentType = typeof input.subagent_type === "string" && input.subagent_type.trim() ? input.subagent_type.trim() : null;
  const promptHint = typeof input.prompt === "string" && input.prompt.trim() ? input.prompt.trim() : undefined;
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;

  // Fetch / tail the Claude sidechain transcript when expanded.
  useEffect(() => {
    if (!open || !sessionId || !tabId) return;
    let alive = true;
    let inFlight = false;
    let initial = true;
    const poll = async () => {
      if (inFlight || (typeof document !== "undefined" && document.hidden && !initial)) return;
      inFlight = true;
      if (initial) setLoading(true);
      try {
        const next = await loadSubagentTranscript(sessionId, tabId, call.callId, promptHint);
        if (alive) setTranscript(next);
      } catch {
        if (alive) {
          setTranscript({
            available: false,
            callId: call.callId,
            toolCount: 0,
            steps: [],
            rawLines: [],
            unavailableReason: "Transcript unavailable",
          });
        }
      } finally {
        inFlight = false;
        if (initial) {
          initial = false;
          if (alive) setLoading(false);
        }
      }
    };
    void poll();
    if (done) return () => { alive = false; };
    const id = window.setInterval(() => { void poll(); }, 2000);
    const onVisibility = () => { if (!document.hidden) void poll(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [open, sessionId, tabId, call.callId, promptHint, done, loadSubagentTranscript]);

  const toolSteps = useMemo(
    () => (transcript?.steps ?? []).filter((s): s is Extract<SidechainStep, { kind: "tool_call" }> => s.kind === "tool_call"),
    [transcript],
  );
  // A browser step's output reads as a step (#12); other steps stay a name and a title.
  const stepResults = useMemo(
    () => toolSteps.map((step) => parseStepResult(step.output, { name: step.name, input: step.input, isError: step.isError })),
    [toolSteps],
  );
  const visibleTools = showAllTools ? toolSteps : toolSteps.slice(0, INITIAL_VISIBLE_TOOLS);
  const hiddenToolCount = Math.max(0, toolSteps.length - visibleTools.length);
  const answer = transcript?.finalAnswer ?? (call.result?.text?.trim() ? call.result.text : null);
  const answerStep = useMemo(() => (answer ? parseStepResult(answer) : null), [answer]);
  const modelText = prettyModel(transcript?.model ?? (typeof input.model === "string" ? input.model : undefined));
  const durationMs = durationOf(call, transcript);
  const footerParts = [
    modelText,
    durationMs != null ? formatDuration(durationMs) : null,
    transcript?.available ? `${transcript.toolCount} ${transcript.toolCount === 1 ? "tool call" : "tool calls"}` : null,
  ].filter(Boolean);

  return (
    <div className="my-2 overflow-hidden rounded-panel border border-border-subtle bg-surface-subtle" data-testid="subagent-card">
      <div
        onClick={() => setOpen((o) => !o)}
        className="flex min-w-0 cursor-pointer items-center gap-2 px-3.5 py-2 text-xs transition-colors hover:bg-surface-hover"
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setOpen((o) => !o);
          }}
          aria-expanded={open}
          aria-label={`${open ? "Collapse" : "Expand"} subagent ${description ?? call.name}`}
          className="flex shrink-0 items-center gap-2 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {!done ? (
            <StatusPinwheel state="subagent" label="Subagent running" />
          ) : failed ? (
            <CircleAlert className="size-3.5 shrink-0 text-destructive" />
          ) : (
            <Users className="size-3.5 shrink-0 text-thinking" />
          )}
          <span className="font-medium text-foreground">Sub-agent transcript</span>
        </button>

        {subagentType && (
          <span className="shrink-0 rounded-md bg-veil-raised px-1.5 py-0.5 text-2xs text-muted-foreground">
            {subagentType}
          </span>
        )}
        {description && (
          <span className="min-w-0 flex-1 truncate text-muted-foreground" title={description}>
            <LinkedText text={description} context={linkContext} />
          </span>
        )}
        {done && !failed && <Check className="ml-auto size-3.5 shrink-0 text-add" aria-hidden />}
        <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", !done && "ml-auto", open && "rotate-90")} />
      </div>

      {open && (
        <div className="border-t border-border-subtle">
          <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-veil-card px-3.5 py-1.5">
            <div className="inline-flex items-center rounded-md border border-hairline bg-background p-0.5 text-2xs" role="tablist" aria-label="Sub-agent transcript view">
              <button
                type="button"
                role="tab"
                aria-selected={view === "formatted"}
                onClick={() => setView("formatted")}
                data-testid="subagent-view-formatted"
                className={cn(
                  "inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                  view === "formatted" ? "bg-veil-strong text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <FileText className="size-3" />
                Formatted
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "raw"}
                onClick={() => setView("raw")}
                data-testid="subagent-view-raw"
                className={cn(
                  "inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                  view === "raw" ? "bg-veil-strong text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Code2 className="size-3" />
                Raw
              </button>
            </div>
            {loading && <ProcessingMark label="Loading transcript" className="size-3 text-faint" />}
          </div>

          {view === "raw" ? (
            <div className="p-3" data-testid="subagent-raw-body">
              {transcript?.available && transcript.rawLines.length > 0 ? (
                <pre className="max-h-72 overflow-auto scrollbar-thin rounded-md bg-well px-2.5 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-muted-foreground select-text">
                  {transcript.rawLines.join("\n")}
                </pre>
              ) : (
                <p className="text-xs text-faint" data-testid="subagent-transcript-unavailable">
                  {transcript?.unavailableReason || "Transcript unavailable"}
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-2.5 px-3 py-2.5" data-testid="subagent-formatted-body">
              {transcript && !transcript.available && (
                <p className="text-xs text-faint" data-testid="subagent-transcript-unavailable">
                  {transcript.unavailableReason || "Transcript unavailable"}
                </p>
              )}

              {visibleTools.length > 0 && (
                <div className="space-y-1">
                  {visibleTools.map((step, idx) => {
                    const result = stepResults[idx];
                    return result ? (
                      <div key={step.callId || idx} className="rounded-md bg-well/60" data-testid="subagent-tool-step">
                        <StepResultRow result={result} linkContext={linkContext} />
                      </div>
                    ) : (
                      <div
                        key={step.callId || idx}
                        className="flex items-center gap-2 rounded-md bg-well/60 px-2 py-1 text-xs"
                        data-testid="subagent-tool-step"
                      >
                        {step.isError ? (
                          <CircleAlert className="size-3 shrink-0 text-destructive" />
                        ) : (
                          <Check className="size-3 shrink-0 text-add" />
                        )}
                        <span className="shrink-0 font-medium text-foreground/90">{step.name}</span>
                        <span className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground" title={step.title}>
                          {step.title.replace(new RegExp(`^${step.name}\\s*`), "")}
                        </span>
                      </div>
                    );
                  })}
                  {hiddenToolCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowAllTools(true)}
                      className="rounded px-2 py-0.5 text-2xs text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                      data-testid="subagent-more-tools"
                    >
                      + {hiddenToolCount} more {hiddenToolCount === 1 ? "tool call" : "tool calls"}
                    </button>
                  )}
                </div>
              )}

              {done && (
                <SubagentSummary
                  purpose={description ?? subagentType ?? "Sub-agent"}
                  outcome={call.abandoned && !call.result ? "stopped" : failed || answerStep?.ok === false ? "failed" : "worked"}
                  stepCount={transcript?.available ? transcript.toolCount : toolSteps.length}
                  failedSteps={toolSteps.filter((step, idx) => step.isError || stepResults[idx]?.ok === false).length}
                  results={[...stepResults, answerStep]}
                  hiddenSteps={hiddenToolCount}
                  onShowAllSteps={() => setShowAllTools(true)}
                  linkContext={linkContext}
                />
              )}

              {answer && (
                <div className="text-xs leading-relaxed text-foreground" data-testid="subagent-answer">
                  {answerStep ? (
                    <div className="rounded-md bg-well/60"><StepResultRow result={answerStep} linkContext={linkContext} /></div>
                  ) : (
                    <Markdown text={answer} linkContext={linkContext} remoteImages={false} />
                  )}
                </div>
              )}
            </div>
          )}

          {footerParts.length > 0 && (
            <div className="border-t border-border-subtle bg-veil-card px-3.5 py-1.5 text-2xs text-faint" data-testid="subagent-footer">
              {footerParts.join(" · ")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const OUTCOMES = {
  worked: { label: "Worked", pill: "tx-pill-success", Icon: Check, tone: "text-add" },
  failed: { label: "Failed", pill: "tx-pill-error", Icon: CircleAlert, tone: "text-destructive" },
  stopped: { label: "Stopped", pill: "tx-pill-neutral", Icon: Square, tone: "text-muted-foreground" },
} as const;

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * What a finished sub-agent was for, how it ended and what it touched, read
 * from its steps (no model call): steps, failed steps, screenshots and the
 * pages it visited, each page a link.
 */
function SubagentSummary({
  purpose,
  outcome,
  stepCount,
  failedSteps,
  results,
  hiddenSteps,
  onShowAllSteps,
  linkContext,
}: {
  purpose: string;
  outcome: keyof typeof OUTCOMES;
  stepCount: number;
  failedSteps: number;
  results: (StepResult | null)[];
  hiddenSteps: number;
  onShowAllSteps: () => void;
  linkContext?: ToolCardProps["linkContext"];
}) {
  const { label, pill, Icon, tone } = OUTCOMES[outcome];
  const found = results.filter((result): result is StepResult => !!result);
  const screenshots = found.filter((result) => result.screenshot || result.screenshotSrc).length;
  const pages = [...new Map(found.filter((result) => result.target).map((result) => [result.target!.href, result.target!])).values()];
  const facts = [
    plural(stepCount, "step"),
    failedSteps ? `${failedSteps} failed` : null,
    found.length ? plural(screenshots, "screenshot") : null,
    pages.length ? plural(pages.length, "page") : null,
  ].filter(Boolean);
  return (
    <div className="rounded-md bg-veil-card px-3 py-2 text-xs" data-testid="subagent-summary">
      <div className="flex min-w-0 items-center gap-2">
        <Icon aria-hidden className={cn("size-3.5 shrink-0", tone)} />
        <span className="min-w-0 truncate font-medium text-foreground" title={purpose}>{purpose}</span>
        <span className={cn("tx-status-pill tx-pill-flat shrink-0 text-2xs", pill)} data-testid="subagent-outcome">{label}</span>
      </div>
      <p className="mt-1 text-muted-foreground" data-testid="subagent-facts">{facts.join(" · ")}</p>
      {pages.length > 0 && (
        <ul className="mt-1 space-y-0.5" aria-label="Pages visited">
          {pages.map((page) => (
            <li key={page.href} className="min-w-0 truncate">
              <ChatLink href={page.href} context={linkContext}>{page.path ? `${page.host}/${page.path}` : page.host}</ChatLink>
            </li>
          ))}
        </ul>
      )}
      {hiddenSteps > 0 && (
        <button
          type="button"
          onClick={onShowAllSteps}
          className="mt-1.5 rounded px-1 text-2xs text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          Show all steps
        </button>
      )}
    </div>
  );
}

/** Compact card for task management tools (`TaskCreate`, `TaskUpdate`, `TaskList`, `TaskGet`, `TaskOutput`, `TaskStop`). */
export function TaskToolCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`task-tool:${call.callId}`, defaultOpen ?? false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;

  const subject = typeof input.subject === "string" ? input.subject.trim() : null;
  const taskId = typeof input.taskId === "string" ? input.taskId : typeof input.task_id === "string" ? input.task_id : null;
  const status = typeof input.status === "string" ? input.status : null;
  const label =
    call.name === "TaskCreate"
      ? "Created task"
      : call.name === "TaskUpdate"
        ? "Updated task"
        : call.name === "TaskList"
          ? "Listed tasks"
          : call.name === "TaskGet"
            ? "Read task"
            : call.name === "TaskStop"
              ? "Stopped task"
              : "Task output";
  const summary = [taskId ? `#${taskId}` : null, subject, status ? `→ ${status}` : null].filter(Boolean).join(" ");
  const hasBody = !!call.result?.text?.trim();

  return (
    <div className="group/tool min-w-0" data-testid="task-tool-card">
      <div
        onClick={() => { if (hasBody) setOpen((o) => !o); }}
        className={cn("flex w-full min-w-0 items-center gap-2 rounded-control px-2 py-1.5 text-left text-sm transition-colors", hasBody && "cursor-pointer hover:bg-surface-hover")}
      >
        {hasBody ? (
          <button
            type="button"
            onClick={(event) => { event.stopPropagation(); setOpen((o) => !o); }}
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} ${label}${summary ? ` ${summary}` : ""}`}
            className="flex shrink-0 items-center gap-2 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {!done ? (
              <StatusPinwheel state="working" decorative className="size-4" />
            ) : failed ? (
              <CircleAlert className="size-4 shrink-0 text-destructive" />
            ) : (
              <ListTodo className="size-4 shrink-0 text-thinking" />
            )}
            <span className={cn("shrink-0", !done ? "text-foreground" : failed ? "text-destructive" : "text-foreground/90")}>{label}</span>
          </button>
        ) : (
          <span className="flex shrink-0 items-center gap-2">
            {!done ? (
              <StatusPinwheel state="working" decorative className="size-4" />
            ) : failed ? (
              <CircleAlert className="size-4 shrink-0 text-destructive" />
            ) : (
              <ListTodo className="size-4 shrink-0 text-thinking" />
            )}
            <span className={cn("shrink-0", !done ? "text-foreground" : failed ? "text-destructive" : "text-foreground/90")}>{label}</span>
          </span>
        )}
        {summary && (
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={summary}>
            <LinkedText text={summary} context={linkContext} />
          </span>
        )}
        {hasBody && <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")} />}
      </div>
      {open && hasBody && (
        <pre className="mb-1 ml-6 mr-1 max-h-60 overflow-auto scrollbar-thin rounded-md bg-well px-2.5 py-2 font-mono text-xs whitespace-pre-wrap text-muted-foreground select-text">
          {call.result!.text}
        </pre>
      )}
    </div>
  );
}
