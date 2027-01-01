import { useEffect, useMemo, useState } from "react";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { StateWord, type Tone } from "@/components/ui/page";
import { CircleAlert, ListTodo, Users } from "@/icons";
import { cn } from "@/lib/cn";
import { formatDuration } from "@/lib/time";
import { agent as agentApi, type SidechainStep, type SidechainTranscript } from "@/lib/api";
import { parseStepResult, type StepResult } from "@/lib/stepResult";
import { ChatLink } from "../ChatLink";
import { StepResultRow } from "../StepResultRow";
import { useDisclosure } from "../disclosures";
import { Markdown } from "../Markdown";
import { LinkedText } from "../LinkedText";
import { ShowMore, ToolOutput, ToolStep, toolStepState } from "./ToolStep";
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
 * An agent this one started for part of the work (`Task` / `Agent` / `spawn_agent`): its line, and opened, how it
 * ended, what it came back with and its steps. It follows Claude's sidechain transcript of `call.callId`; one that
 * cannot be read says so.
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

  const outcome = call.abandoned && !call.result ? "stopped" : failed || answerStep?.ok === false ? "failed" : "worked";

  return (
    <ToolStep
      testId="subagent-card"
      helper
      state={toolStepState(call)}
      icon={Users}
      tone="text-thinking"
      verb={subagentType ? `${subagentType.charAt(0).toUpperCase()}${subagentType.slice(1)} agent` : "Agent"}
      label={`agent ${description ?? call.name}`}
      target={description}
      targetTitle={description ?? undefined}
      fact={!done ? "working" : outcome === "failed" ? "failed" : outcome === "stopped" ? "stopped" : null}
      open={open}
      onToggle={() => setOpen((o) => !o)}
    >
      {open ? <div className="space-y-2.5">
        {done && view === "formatted" && (
          <SubagentSummary
            purpose={description ?? subagentType ?? "Agent"}
            outcome={outcome}
            stepCount={transcript?.available ? transcript.toolCount : toolSteps.length}
            failedSteps={toolSteps.filter((step, idx) => step.isError || stepResults[idx]?.ok === false).length}
            results={[...stepResults, answerStep]}
            linkContext={linkContext}
          />
        )}

        {view === "raw" ? (
          <div data-testid="subagent-raw-body">
            {transcript?.available && transcript.rawLines.length > 0 ? (
              <ToolOutput>{transcript.rawLines.join("\n")}</ToolOutput>
            ) : <Unavailable reason={transcript?.unavailableReason} />}
          </div>
        ) : (
          <div className="space-y-2.5" data-testid="subagent-formatted-body">
            {/* What it came back with is what the reader opened it for; how it got there follows. */}
            {answer && (
              <div className="text-body leading-relaxed text-foreground" data-testid="subagent-answer">
                {answerStep ? <StepResultRow result={answerStep} linkContext={linkContext} className="-mx-2" /> : <Markdown text={answer} linkContext={linkContext} remoteImages={false} />}
              </div>
            )}
            {transcript && !transcript.available && <Unavailable reason={transcript.unavailableReason} />}
            {visibleTools.length > 0 && (
              <div aria-label="Steps" role="group">
                {visibleTools.map((step, idx) => {
                  const result = stepResults[idx];
                  return (
                    <div key={step.callId || idx} data-testid="subagent-tool-step">
                      {result ? <StepResultRow result={result} linkContext={linkContext} className="-mx-2" /> : (
                        <div className="flex min-w-0 items-center gap-1.5 py-0.5 text-muted-foreground">
                          {step.isError && <CircleAlert aria-label="Failed" className="size-3.5 shrink-0 text-destructive" />}
                          <span className={cn("shrink-0", step.isError && "text-destructive")}>{step.name}</span>
                          <span className="min-w-0 flex-1 truncate font-mono text-faint" title={step.title}>
                            {step.title.startsWith(step.name) ? step.title.slice(step.name.length).trimStart() : step.title}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
                {hiddenToolCount > 0 && (
                  <ShowMore testId="subagent-more-tools" onClick={() => setShowAllTools(true)}>
                    Show {hiddenToolCount} more {hiddenToolCount === 1 ? "step" : "steps"}
                  </ShowMore>
                )}
              </div>
            )}
          </div>
        )}

        <div className="flex min-w-0 items-center gap-2 text-faint">
          {footerParts.length > 0 && <span className="min-w-0 truncate tabular-nums" data-testid="subagent-footer">{footerParts.join(" · ")}</span>}
          {loading && <ProcessingMark label="Loading transcript" className="size-3" />}
          {!!transcript?.available && transcript.rawLines.length > 0 && (
            <ShowMore testId="subagent-view-raw" onClick={() => setView(view === "raw" ? "formatted" : "raw")}>
              {view === "raw" ? "Hide raw transcript" : "Show raw transcript"}
            </ShowMore>
          )}
        </div>
      </div> : null}
    </ToolStep>
  );
}

function Unavailable({ reason }: { reason?: string | null }) {
  return <p className="text-support text-faint" data-testid="subagent-transcript-unavailable">{reason || "Transcript unavailable"}</p>;
}

const OUTCOMES = {
  worked: { label: "Worked", tone: "done" },
  failed: { label: "Failed", tone: "failed" },
  stopped: { label: "Stopped", tone: "neutral" },
} as const satisfies Record<string, { label: string; tone: Tone }>;

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * What a finished sub-agent was for, how it ended and what it touched, read
 * from its steps (no model call): steps, failed steps, screenshots and the
 * pages it visited, each page a link.
 */
function SubagentSummary({ purpose, outcome, stepCount, failedSteps, results, linkContext }: {
  purpose: string;
  outcome: keyof typeof OUTCOMES;
  stepCount: number;
  failedSteps: number;
  results: (StepResult | null)[];
  linkContext?: ToolCardProps["linkContext"];
}) {
  const { label, tone } = OUTCOMES[outcome];
  const found = results.filter((result): result is StepResult => !!result);
  const screenshots = found.filter((result) => result.screenshot || result.screenshotSrc).length;
  const pages = [...new Map(found.filter((result) => result.target).map((result) => [result.target!.href, result.target!])).values()];
  const facts = [
    stepCount ? plural(stepCount, "step") : null,
    failedSteps ? `${failedSteps} failed` : null,
    screenshots ? plural(screenshots, "screenshot") : null,
    pages.length ? plural(pages.length, "page") : null,
  ].filter(Boolean);
  return (
    <div className="min-w-0" data-testid="subagent-summary" role="group" aria-label={purpose}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2">
        <span data-testid="subagent-outcome"><StateWord tone={tone}>{label}</StateWord></span>
        {facts.length > 0 && <span className="tabular-nums text-muted-foreground" data-testid="subagent-facts">{facts.join(" · ")}</span>}
      </div>
      {pages.length > 0 && (
        <ul className="mt-1 space-y-0.5" aria-label="Pages visited">
          {pages.map((page) => (
            <li key={page.href} className="min-w-0 truncate">
              <ChatLink href={page.href} context={linkContext}>{page.path ? `${page.host}/${page.path}` : page.host}</ChatLink>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Compact card for task management tools (`TaskCreate`, `TaskUpdate`, `TaskList`, `TaskGet`, `TaskOutput`, `TaskStop`). */
export function TaskToolCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`task-tool:${call.callId}`, defaultOpen ?? false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;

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
  const summary = [taskId ? `#${taskId}` : null, subject, status ? `→ ${status.replace(/_/g, " ")}` : null].filter(Boolean).join(" ");
  const hasBody = !!call.result?.text?.trim();

  return (
    <ToolStep
      testId="task-tool-card"
      state={toolStepState(call)}
      icon={ListTodo}
      tone="text-thinking"
      verb={label}
      label={`${label}${summary ? ` ${summary}` : ""}`}
      target={summary && <LinkedText text={summary} context={linkContext} />}
      targetTitle={summary}
      open={open}
      onToggle={hasBody ? () => setOpen((o) => !o) : undefined}
    >
      {hasBody ? <ToolOutput failed={!!call.result?.isError}>{call.result!.text}</ToolOutput> : null}
    </ToolStep>
  );
}
