import { ActivityList } from "./ActivityList";
import { useEffect, useMemo, useState } from "react";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { parseStepResult, prettyJson } from "@/lib/stepResult";
import { FoldedJson, StepResultRow } from "./StepResultRow";
import { Check, ChevronRight, CircleAlert, Clock, Copy, FileCode2, FilePen, FolderSearch, Globe, ListChecks, Puzzle, ShieldCheck, ShieldX, Terminal, Users } from "@/icons";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { formatDuration } from "@/lib/time";
import { isShell, shellCommandInput, SHELL_TOOL_NAMES } from "@/lib/shellCommand";
import { callTarget, groupTargets, type ToolCall } from "@/lib/transcript";
import { fileName, shortPath } from "@/lib/paths";
import { DiffBlock, UnifiedBlock } from "./DiffBlock";
import { LinkedText } from "./LinkedText";
import { ShellCommandText } from "./Markdown";
import type { ChatLinkContext } from "@/lib/chatLinks";
import { useDisclosure, useSearchRevealed, useSearchSection } from "./disclosures";
import { editLineCounts } from "@/lib/turnChanges";
import { reviewAnswer, ReviewAnswerCard, ReviewCommentCard, reviewComment } from "./ReviewCommentCard";
import { extractCodexPlan, extractPlanText, ReadOnlyPlanCard } from "./PlanCard";
import { extractSecretRequestFromToolCall } from "@/components/session/SecretRequestCard";
import { SecretToolRow } from "@/components/session/SecretToolRow";
import { resolveToolRenderer, ToolErrorBoundary, type ToolCardProps } from "./tools/registry";
import { humanizeToolSearchQuery } from "./tools/OneLineToolCards";
import { McpServerBadge, mcpServerBadgeInfo, parseMcpToolName } from "./mcp/mcpIcons";
import {
  cleanShellCommandLabel,
  extractShellDescription,
  formatPromptPath,
  formatShellDescription,
  humanizeShellCommand,
  shellCommandParts,
  shellSummaryOf,
} from "./tools/shellSummary";

export {
  cleanShellCommandLabel,
  extractShellDescription,
  formatPromptPath,
  formatShellDescription,
  humanizeShellCommand,
  shellCommandParts,
  shellSummaryOf,
};

export function iconFor(toolType: string) {
  switch (toolType) {
    case "shell":
      return Terminal;
    case "file_read":
      return FileCode2;
    case "file_edit":
    case "file_write":
      return FilePen;
    case "search":
      return FolderSearch;
    case "web":
      return Globe;
    case "mcp":
      return Puzzle;
    case "subagent_spawn":
      return Users;
    case "plan":
      return ListChecks;
    default:
      return Puzzle;
  }
}

/**
 * What a step acted on, beside its label: plain muted code, no chip, so the verb leads and the target reads as its
 * object. Shared with a group's file names.
 */
export const STEP_TARGET = "min-w-0 truncate font-mono text-sm text-muted-foreground";
/** Calm human-readable step target (plain sans-serif, used for humanized command summaries). */
const STEP_SUMMARY = "min-w-0 truncate text-sm text-muted-foreground transition-colors group-hover/tool:text-foreground";
/** The facts after a target ("301 lines", "6 matches in 3 files"): quieter still. */
const STEP_FACT = "shrink-0 text-sm text-faint";
/** A row's open/closed mark: right after what the row says, never pinned to the column's far edge. */
function RowChevron({ open }: { open: boolean }) {
  return <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")} />;
}

/**
 * A step's icon colour, by what it did, so a turn reads at a glance: reading blue, writing amber, running a command
 * green, searching or the web violet, anything else (tools, helpers, plans) the thinking colour. Only the icon is
 * coloured: the label and its chip stay neutral, so colour stays a cue and never noise.
 */
function toneFor(toolType: string): string {
  switch (toolType) {
    case "file_read":
      return "text-info";
    case "file_edit":
    case "file_write":
      return "text-accent";
    case "shell":
      return "text-add";
    case "search":
    case "web":
      return "text-merged";
    default:
      return "text-thinking";
  }
}

/** The verb the row leads with, in running and done forms. */
export function toolVerb(name: string, done: boolean): string {
  const table: Record<string, [string, string]> = {
    Read: ["Reading", "Read"],
    read_file: ["Reading", "Read"],
    view_file: ["Reading", "Read"],
    Write: ["Writing", "Wrote"],
    Edit: ["Editing", "Edited"],
    MultiEdit: ["Editing", "Edited"],
    Bash: ["Running", "Ran"],
    Glob: ["Finding", "Found"],
    Grep: ["Searching", "Searched"],
    LS: ["Listing", "Listed"],
    WebFetch: ["Fetching", "Fetched"],
    WebSearch: ["Searching", "Searched"],
    Task: ["Delegating", "Delegated"],
    Agent: ["Delegating", "Delegated"],
    TodoWrite: ["Planning", "Planned"],
    ExitPlanMode: ["Proposing plan", "Proposed plan"],
    AskUserQuestion: ["Asking", "Asked"],
    NotebookEdit: ["Editing", "Edited"],
    ToolSearch: ["Loading tools", "Loaded tools"],
    tool_search: ["Loading tools", "Loaded tools"],
    shell: ["Running", "Ran"],
    commandExecution: ["Running", "Ran"],
    exec_command: ["Running", "Ran"],
    execute: ["Running", "Ran"],
    run_command: ["Running", "Ran"],
    apply_patch: ["Editing", "Edited"],
    fileChange: ["Editing", "Edited"],
    edit: ["Editing", "Edited"],
    read: ["Reading", "Read"],
    search: ["Searching", "Searched"],
    fetch: ["Fetching", "Fetched"],
    web_search: ["Searching", "Searched"],
    webSearch: ["Searching", "Searched"],
    mcpToolCall: ["Running tool", "Ran tool"],
    manage_swarm: ["Updating the team", "Updated the team"],
    swarm: ["Updating the team", "Updated the team"],
    post_message: ["Posting to board", "Posted to board"],
    read_board: ["Reading the team’s messages", "Read the team’s messages"],
    swarm_wait: ["Waiting for the team", "Waited for the team"],
  };
  const t = table[name];
  if (t) return done ? t[1] : t[0];
  const mcp = parseMcpToolName(name);
  if (mcp) {
    const normalized = table[mcp.tool];
    if (normalized) return done ? normalized[1] : normalized[0];
    const serverLabel = mcpServerBadgeInfo(mcp.server)?.label ?? mcp.server;
    const readableTool = mcp.tool.replace(/[_-]+/g, " ").trim();
    return `${serverLabel} · ${readableTool}`;
  }
  return name;
}

function extractPartialStringField(partialJson: string, keys: readonly string[]): string {
  for (const key of keys) {
    const idx = partialJson.indexOf(`"${key}"`);
    if (idx < 0) continue;
    const colon = partialJson.indexOf(":", idx);
    if (colon < 0) continue;
    const q = partialJson.indexOf('"', colon + 1);
    if (q < 0) continue;
    let end = q + 1;
    while (end < partialJson.length && !(partialJson[end] === '"' && partialJson[end - 1] !== "\\")) end++;
    const value = partialJson.slice(q + 1, end).replace(/\\n/g, " ").trim();
    if (value) return value;
  }
  return "";
}

/** Humanize an in-flight streaming tool call (before its arguments finish streaming). */
export function humanizeStreamingTool(
  toolName: string | undefined,
  preview: string,
  partialJson = "",
): { verb: string; preview: string } {
  if (!toolName) {
    return { verb: "Calling a tool", preview };
  }
  if (toolName === "ToolSearch" || toolName === "tool_search") {
    const { verb, target } = humanizeToolSearchQuery(preview, false);
    return { verb, preview: target };
  }
  if (SHELL_TOOL_NAMES.has(toolName)) {
    const described = extractPartialStringField(partialJson, ["description", "toolSummary", "summary", "title"]);
    if (described) {
      return { verb: "Running", preview: formatShellDescription(described) };
    }
    return { verb: "Running", preview: preview ? humanizeShellCommand(preview) : "" };
  }
  const normalized = parseMcpToolName(toolName)?.tool ?? toolName;
  if (normalized === "manage_swarm" || normalized === "swarm") {
    const actionMatch = /"action"\s*:\s*"([^"]+)"/.exec(partialJson);
    const action = actionMatch?.[1]?.toLowerCase() ?? "";
    const verbByAction: Record<string, string> = {
      add: "Starting an agent",
      kill: "Ending an agent",
      status: "Checking on the team",
      publish_overview: "Updating the team’s overview",
      model: "Switching the team’s model",
      title: "Naming the team",
    };
    return { verb: verbByAction[action] ?? "Updating the team", preview };
  }
  return { verb: toolVerb(toolName, false), preview };
}

function targetOf(call: ToolCall, cwd?: string): string {
  const input = (call.input ?? {}) as Record<string, unknown>;
  // A search names what it looked for first, then where: "tool_use_id" in src-tauri/src.
  if (call.toolType === "search" && typeof input.pattern === "string" && input.pattern) return `"${input.pattern}"`;
  if (isShell(call)) return shellSummaryOf(call);
  const t = callTarget(call);
  if (!t) return "";
  if (call.toolType === "file_read" || call.toolType === "file_edit" || call.toolType === "file_write") return shortPath(t, cwd);
  return t;
}

/** Line range badge for partial file reads (`#L1-103`, `#L335-396`), or null for whole-file reads. */
export function readLineRange(call: ToolCall, readLines: number | null): string | null {
  if (call.toolType !== "file_read") return null;
  const input = (call.input ?? {}) as Record<string, unknown>;
  const toPositiveInt = (v: unknown): number | null => {
    const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  };

  const startLine = toPositiveInt(input.start_line ?? input.StartLine ?? input.startLine);
  const endLine = toPositiveInt(input.end_line ?? input.EndLine ?? input.endLine);
  if (startLine != null && endLine != null && endLine >= startLine) {
    return `#L${startLine}-${endLine}`;
  }
  if (startLine != null) {
    return readLines ? `#L${startLine}-${startLine + readLines - 1}` : `#L${startLine}+`;
  }

  const offset = toPositiveInt(input.offset);
  const limit = toPositiveInt(input.limit);
  if (offset != null && limit != null) {
    const span = readLines ? Math.min(limit, readLines) : limit;
    return `#L${offset}-${offset + Math.max(1, span) - 1}`;
  }
  if (offset != null) {
    return readLines ? `#L${offset}-${offset + readLines - 1}` : `#L${offset}+`;
  }
  if (limit != null) {
    const end = readLines ? Math.min(limit, readLines) : limit;
    return `#L1-${end}`;
  }
  return null;
}

/** A git step a command is, named as what it does ("Committed", "Pushing"), or null for any other command. */
export function gitStep(command: string): { running: string; done: string; kind: "commit" | "push" } | null {
  const c = command.trim();
  if (/^git\s+(?:-\S+\s+)*commit\b/.test(c)) return { running: "Committing", done: "Committed", kind: "commit" };
  if (/^git\s+(?:-\S+\s+)*push\b/.test(c)) return { running: "Pushing", done: "Pushed", kind: "push" };
  return null;
}

/** A finished commit's short hash and message, from git's own "[branch abc1234] message" line. */
export function commitLine(output: string): string | null {
  const m = output.match(/^\[[^\]\n]*?\b([0-9a-f]{7,40})\] (.+)$/m);
  return m ? `${m[1]} ${m[2].trim()}` : null;
}

/** A tool's run time, short: "1.4s" under ten seconds, then whole seconds and minutes. */
export function stepDuration(ms: number): string {
  if (ms < 10_000) return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
  return formatDuration(ms);
}

function callDuration(call: ToolCall): number | null {
  const start = Date.parse(call.startedTs ?? "");
  const end = Date.parse(call.endedTs ?? "");
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
}

/** How a finished command ended: its exit code, from the harness or from "Exit code 1" in a failed result. */
export function exitCodeOf(call: ToolCall): number | null {
  const result = call.result;
  if (!result) return null;
  if (typeof result.exitCode === "number") return result.exitCode;
  if (result.isError) {
    const m = result.text.match(/^Exit code (\d+)/m);
    return m ? Number(m[1]) : null;
  }
  return 0;
}

/** Numbered lines in a read's output ("   12→text", or a tab after the number), else its plain lines. */
export function readLineCount(text: string): number {
  const lines = text.replace(/\n$/, "").split("\n");
  const numbered = lines.filter((line) => /^\s*\d+(?:→|\t)/.test(line)).length;
  return numbered || lines.filter((line) => line.trim()).length;
}

/**
 * What a search found, from its output: "6 matches in 3 files" for matching lines ("path:12:text"), "3 files" for a
 * list of files. Null when the output says nothing countable.
 */
export function searchCounts(text: string): string | null {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.length || /^no (?:files|matches)/i.test(lines[0])) return "no matches";
  const found = lines[0].match(/^Found (\d+) files?/i);
  if (found) return plural(Number(found[1]), "file");
  const hits = lines.map((line) => line.match(/^(.+?):(\d+)[:-]/)).filter((m): m is RegExpMatchArray => !!m);
  if (hits.length) return `${plural(hits.length, "match", "matches")} in ${plural(new Set(hits.map((m) => m[1])).size, "file")}`;
  return null;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function ToolCallRow({
  call,
  cwd,
  sessionId,
  tabId,
  defaultOpen,
  linkContext,
  todoUpdateCount,
  progressUpdateCount,
  loadSubagentTranscript,
  paused = false,
}: ToolCardProps) {
  const comment = reviewComment(call);
  if (comment) return <ReviewCommentCard call={call} comment={comment} linkContext={linkContext} />;
  const answer = reviewAnswer(call);
  if (answer) return <ReviewAnswerCard call={call} answer={answer} linkContext={linkContext} />;
  const secretCall = extractSecretRequestFromToolCall(call);
  if (secretCall) {
    return <SecretToolRow callId={call.callId} request={secretCall.data} state={secretCall.state} />;
  }
  if (call.name === "update_plan" && extractCodexPlan(call.input)) {
    return (
      <ReadOnlyPlanCard
        input={call.input}
        label="Plan"
        active={!call.result && !call.abandoned && !paused}
        planKey={call.callId || `seq-${call.seq}`}
        linkContext={linkContext}
      />
    );
  }
  if (call.name === "ExitPlanMode" && extractPlanText(call.input).trim()) {
    return (
      <ReadOnlyPlanCard
        input={call.input}
        label="Proposed plan"
        planKey={call.callId || `seq-${call.seq}`}
        linkContext={linkContext}
      />
    );
  }

  const Renderer = resolveToolRenderer(call);
  if (Renderer) {
    const fallback = <GenericToolCallRow call={call} cwd={cwd} defaultOpen={defaultOpen} linkContext={linkContext} paused={paused} />;
    return (
      <ToolErrorBoundary callKey={call.callId || `seq-${call.seq}`} fallback={fallback}>
        <Renderer
          call={call}
          cwd={cwd}
          sessionId={sessionId}
          tabId={tabId}
          defaultOpen={defaultOpen}
          linkContext={linkContext}
          todoUpdateCount={todoUpdateCount}
          progressUpdateCount={progressUpdateCount}
          loadSubagentTranscript={loadSubagentTranscript}
          paused={paused}
        />
      </ToolErrorBoundary>
    );
  }

  return <GenericToolCallRow call={call} cwd={cwd} defaultOpen={defaultOpen} linkContext={linkContext} paused={paused} />;
}

/**
 * Expanded leaf command card: subtle monospace `~/.../repo $ <full raw command>`
 * header bar with quiet exit status + copy action, hairline divider, and a
 * bounded scrollable output body (`max-h-[280px] overflow-y-auto scrollbar-thin`).
 */
function ShellLeafCard({
  command,
  output,
  promptDir,
  exit,
  durationMs,
  failed,
  commandSection,
  outputSection,
  linkContext,
}: {
  command: string;
  output?: string;
  promptDir?: string | null;
  exit: number | null;
  durationMs: number | null;
  failed?: boolean;
  commandSection: ReturnType<typeof useSearchSection>;
  outputSection: ReturnType<typeof useSearchSection>;
  linkContext?: ChatLinkContext;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);

  const promptPath = formatPromptPath(promptDir);
  const copyPayload = [`$ ${command}`, output?.trim() ? output : ""].filter(Boolean).join("\n");

  return (
    <div
      className="mt-1.5 overflow-hidden rounded-xl border border-hairline bg-surface-subtle/75"
      data-testid="shell-leaf-card"
    >
      <div
        className="flex min-w-0 items-start gap-2 px-3 py-2 font-mono text-xs leading-relaxed select-text"
        data-testid="shell-leaf-command"
      >
        <span className="max-w-[35%] shrink-0 truncate text-faint select-none" title={promptPath}>
          {promptPath ? `${promptPath} $` : "$"}
        </span>
        <code
          {...commandSection}
          data-chat-search-tool
          className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere text-foreground/90"
        >
          <ShellCommandText command={command} context={linkContext} />
        </code>
        <div className="flex shrink-0 items-center gap-1.5 pl-1">
          {exit != null && (
            <span
              className={cn(
                "font-mono text-xs tabular-nums",
                exit === 0 ? "text-faint" : "text-destructive",
              )}
              data-testid="shell-leaf-exit"
            >
              exit {exit}{durationMs != null ? ` · ${stepDuration(durationMs)}` : ""}
            </span>
          )}
          <button
            type="button"
            aria-label={copied ? "Copied" : "Copy command and output"}
            title={copied ? "Copied" : "Copy command and output"}
            onClick={() => void copyText(copyPayload).then(() => setCopied(true))}
            className="flex size-5 items-center justify-center rounded text-faint transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
          >
            {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          </button>
        </div>
      </div>
      {output ? (
        <div className="border-t border-hairline">
          <pre
            className={cn(
              "max-h-[280px] overflow-y-auto overflow-x-auto scrollbar-thin bg-well/60 px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap select-text",
              failed ? "text-destructive" : "text-muted-foreground",
            )}
            data-testid="shell-leaf-output"
          >
            <span {...outputSection} data-chat-search-tool>
              <LinkedText text={output} context={linkContext} />
            </span>
          </pre>
        </div>
      ) : null}
    </div>
  );
}

export function GenericToolCallRow({ call, cwd, defaultOpen, linkContext, paused = false }: { call: ToolCall; cwd?: string; defaultOpen?: boolean; linkContext?: ChatLinkContext; paused?: boolean }) {
  const rowKey = call.callId || `seq-${call.seq}`;
  const [open, setOpen] = useDisclosure(`call:${rowKey}`, defaultOpen ?? false);
  const outputSection = useSearchSection(`output:${rowKey}`);
  const commandSection = useSearchSection(`command:${rowKey}`);
  const searching = useSearchRevealed(`call:${rowKey}`);
  const done = !!call.result || !!call.abandoned;
  const pending = !done;
  const failed = call.result?.isError;
  const shell = isShell(call);
  // A browser step's result reads as a step (#12), and other JSON output is prettified and folded.
  const resultText = call.result?.text;
  const step = useMemo(
    () => (shell || !resultText || call.edits?.length ? null : parseStepResult(resultText, { name: call.name, input: call.input, isError: failed })),
    [shell, resultText, call.edits?.length, call.name, call.input, failed],
  );
  const prettyOutput = useMemo(() => (step || shell || !resultText ? null : prettyJson(resultText)), [step, shell, resultText]);
  const command = shell ? shellCommandInput(call.input) : "";
  const cleanedCommand = shell ? cleanShellCommandLabel(command) : "";
  const describedShell = shell ? extractShellDescription(call, command) : null;
  const git = shell && !describedShell ? gitStep(cleanedCommand) : null;
  const mcpCall = parseMcpToolName(call.name);
  const Icon = iconFor(call.toolType);
  const rawInputJson =
    call.toolType === "other" && !shell && !call.edits?.length && call.input && typeof call.input === "object" && Object.keys(call.input as Record<string, unknown>).length > 0
      ? JSON.stringify(call.input, null, 2)
      : null;
  const hasBody = !!call.result?.text || !!call.edits?.length || (shell && !!command) || !!rawInputJson;
  // A finished commit names itself: "Committed ede0b4d Make slugify…", not the command that made it.
  const committed = git?.kind === "commit" && done && !failed && call.result ? commitLine(call.result.text) : null;
  const pushTarget =
    git?.kind === "push" && !describedShell
      ? cleanedCommand.replace(/^git\s+(?:-\S+\s+)*push\b(?:\s+-[a-zA-Z]+)*\s*/, "").trim() || "branch"
      : null;
  const target = committed ?? pushTarget ?? targetOf(call, cwd);
  const isWholeRead = call.name === "Read" && !(call.input as { offset?: number; limit?: number })?.offset && !(call.input as { limit?: number })?.limit && !failed;
  const expandable = hasBody && !isWholeRead;
  const input = (call.input ?? {}) as Record<string, unknown>;
  const searchedIn = call.toolType === "search" && typeof input.pattern === "string" && input.pattern && typeof input.path === "string" && input.path ? shortPath(input.path, cwd) : null;
  // The folder a `cd <dir> && …` ran the command in, unless it is the session's own folder.
  const shellDir = shell && !committed ? shellCommandParts(command).dir : null;
  const ranIn = shellDir && shellDir !== cwd && shellDir !== "." ? shortPath(shellDir, cwd) : null;
  const searchFound = call.toolType === "search" && call.result && !failed ? searchCounts(call.result.text) : null;
  const readLines = call.toolType === "file_read" && call.result?.text && !failed ? readLineCount(call.result.text) : null;
  const readRange = call.toolType === "file_read" && !failed ? readLineRange(call, readLines) : null;
  // A commit that names itself has said how it went; any other command says its exit status and run time.
  const exit = shell && done && !call.abandoned && !committed ? exitCodeOf(call) : null;
  const ran = shell ? callDuration(call) : null;
  const verb = call.abandoned && !call.result ? "Interrupted" : git ? (done ? git.done : git.running) : toolVerb(call.name, done);
  const longVerb = verb.length > 28;
  // Calm settled shell rows omit noisy icons (even on non-zero exits, where the inline exit note explains it).
  const shellNonZeroExit = shell && exit != null && exit !== 0;
  const isHumanizedShellTarget = shell && !committed && !pushTarget;
  // The agent's own safety check held this call for a person (#775): which one, and whether it was let past.
  const safetyCheck = call.result?.safetyCheck;
  const SafetyIcon = failed ? ShieldX : ShieldCheck;

  if (step) return <StepResultRow result={step} durationMs={callDuration(call)} linkContext={linkContext} className="-mx-2" />;

  const rowIcon = pending ? (
    paused ? (
      <Clock className="size-3.5 shrink-0 text-warning" data-testid="tool-paused" />
    ) : (
      <StatusPinwheel state="working" decorative data-testid="tool-running" />
    )
  ) : failed && !shellNonZeroExit ? (
    <CircleAlert className="size-3.5 shrink-0 text-destructive" />
  ) : mcpCall ? (
    <McpServerBadge name={mcpCall.server} className="size-3.5" />
  ) : !shell ? (
    <Icon className={cn("size-3.5 shrink-0", toneFor(call.toolType))} />
  ) : null;

  return (
    <div className="group/tool min-w-0">
      <div
        onClick={() => { if (expandable) setOpen((o) => !o); }}
        className={cn(
          "flex min-w-0 items-center rounded-control -mx-2 px-2 py-1 text-left text-sm transition-colors",
          isHumanizedShellTarget ? "gap-1" : "gap-1.5",
          expandable && "cursor-pointer hover:bg-surface-hover",
        )}
        aria-busy={pending && !paused}
        data-testid="tool-row"
      >
        {expandable ? (
          <button
            type="button"
            onClick={(event) => { event.stopPropagation(); setOpen((o) => !o); }}
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} ${verb}${target ? ` ${target}` : ""}`}
            className={cn(
              "flex min-w-0 items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
              longVerb ? "shrink" : "shrink-0",
            )}
          >
            {!shell && rowIcon}
            <span
              className={cn(
                longVerb ? "min-w-0 truncate" : "shrink-0",
                pending
                  ? paused ? "text-warning" : "text-foreground"
                  : failed && !shellNonZeroExit
                    ? "text-destructive"
                    : isHumanizedShellTarget
                      ? "text-muted-foreground transition-colors group-hover/tool:text-foreground"
                      : "text-foreground/85",
              )}
            >
              {verb}
            </span>
          </button>
        ) : (
          <span className={cn("flex min-w-0 items-center gap-1.5", longVerb ? "shrink" : "shrink-0")}>
            {!shell && rowIcon}
            <span
              className={cn(
                longVerb ? "min-w-0 truncate" : "shrink-0",
                pending
                  ? paused ? "text-warning" : "text-foreground"
                  : failed && !shellNonZeroExit
                    ? "text-destructive"
                    : isHumanizedShellTarget
                      ? "text-muted-foreground"
                      : "text-foreground/85",
              )}
            >
              {verb}
            </span>
          </span>
        )}
        {/* Three kinds of text, each its own look: the step (plain), what it acted on,
            and the facts about how it went (quieter still). */}
        {target && (
          <span
            className={isHumanizedShellTarget ? STEP_SUMMARY : STEP_TARGET}
            title={isHumanizedShellTarget ? cleanedCommand || target : target}
          >
            {isHumanizedShellTarget ? target : <LinkedText text={target} context={linkContext} />}
          </span>
        )}
        {searchedIn && <span className={cn(STEP_TARGET, "shrink")} title={searchedIn}><span className="font-sans text-faint">in </span><LinkedText text={searchedIn} context={linkContext} /></span>}
        {ranIn && <span className={cn(STEP_TARGET, "shrink")} title={shellDir ?? undefined} data-testid="tool-shell-dir"><span className="font-sans text-faint">in </span><LinkedText text={ranIn} context={linkContext} /></span>}
        {searchFound && <span className={STEP_FACT}>· {searchFound}</span>}
        {readRange ? (
          <span className={STEP_FACT} data-testid="tool-read-range">{readRange}</span>
        ) : readLines ? (
          <span className={STEP_FACT}>· {readLines} {readLines === 1 ? "line" : "lines"}</span>
        ) : null}
        {safetyCheck && (
          <span className="flex min-w-0 max-w-[45%] items-center gap-1 text-xs text-warning" title={safetyCheck} data-testid="tool-safety-check">
            <SafetyIcon className="size-3 shrink-0" />
            <span className="truncate">{safetyCheck}</span>
          </span>
        )}
        {call.edits?.length ? <EditCounts edits={call.edits} /> : null}
        {/* Non-zero exit failures stay visibly surfaced even while collapsed so errors are never hidden. */}
        {exit != null && exit !== 0 && (
          <span className="shrink-0 text-xs tabular-nums text-destructive/80" data-testid="tool-exit">
            · Exited with code {exit}
          </span>
        )}
        {/* Keep shell verbs aligned across running, paused and finished commands. */}
        {shell && rowIcon}
        {expandable && <RowChevron open={open} />}
        {/* Quiet exit 0 timing stays hidden at rest to avoid green clutter on collapsed rows, revealing gently on hover. */}
        {exit === 0 && (
          <span
            className="shrink-0 font-mono text-xs tabular-nums text-faint opacity-0 transition-opacity duration-150 group-hover/tool:opacity-100"
            data-testid="tool-exit"
          >
            exit {exit}{ran != null ? ` · ${stepDuration(ran)}` : ""}
          </span>
        )}
      </div>
      {open && hasBody && (
        <div className="mb-1.5 min-w-0 pl-4">
          {call.edits?.length ? (
            <InlineEditDiffs key={rowKey} edits={call.edits} cwd={cwd} resultText={call.result?.text} />
          ) : null}
          {shell && (
            <ShellLeafCard
              command={command}
              output={call.result?.text}
              promptDir={shellDir ?? cwd}
              exit={exit}
              durationMs={ran}
              failed={failed}
              commandSection={commandSection}
              outputSection={outputSection}
              linkContext={linkContext}
            />
          )}
          {rawInputJson && (
            <div className="mt-1 space-y-1">
              <div className="flex items-center gap-2 text-xs text-faint">
                <span className="rounded-control bg-veil-raised px-1.5 py-0.5 font-mono">raw call</span>
                <span>This tool has no card yet, so its input and output are shown as sent.</span>
              </div>
              <pre className="max-h-48 overflow-auto scrollbar-thin rounded-control border border-border-subtle bg-well px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground select-text">
                {rawInputJson}
              </pre>
            </div>
          )}
          {/* An edit's diff is its result: the tool's "ok" is only shown when the edit failed. */}
          {prettyOutput && (!call.edits?.length || failed) && (
            <FoldedJson json={prettyOutput} failed={!!failed} linkContext={linkContext} className="mt-1" sectionProps={{ ...outputSection, "data-chat-search-tool": "" }} />
          )}
          {!shell && !prettyOutput && call.result?.text && (!call.edits?.length || failed) && (
            <pre
              className={cn(
                "mt-1 max-h-[280px] overflow-y-auto overflow-x-auto scrollbar-thin rounded-xl border border-hairline bg-well/60 px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap select-text",
                failed && "border-pill-error-border text-destructive",
              )}
            >
              <span {...outputSection} data-chat-search-tool><LinkedText text={searching ? call.result.text : call.result.text.slice(0, 20000)} context={linkContext} /></span>
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Inline edit diffs stay collapsed behind a quiet toggle even when the enclosing tool row is expanded
 * (including Verbose mode and bulk expand) so large red/green diffs never clutter chat by default.
 */
function InlineEditDiffs({
  edits,
  cwd,
  resultText,
}: {
  edits: NonNullable<ToolCall["edits"]>;
  cwd?: string;
  resultText?: string;
}) {
  const [showDiff, setShowDiff] = useState(false);
  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={() => setShowDiff((open) => !open)}
        aria-expanded={showDiff}
        data-testid="tool-diff-toggle"
        className="inline-flex items-center gap-1.5 rounded-control px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", showDiff && "rotate-90")} />
        <span>{showDiff ? "Hide diff" : "Show diff"}</span>
      </button>
      {showDiff && (
        <div className="space-y-2">
          {edits.map((e, i) =>
            e.unified && e.oldText == null && e.newText == null ? (
              <UnifiedBlock key={i} path={e.path} unified={e.unified} kind={e.kind} cwd={cwd} />
            ) : (
              <DiffBlock key={i} path={e.path} oldText={e.oldText ?? ""} newText={e.newText ?? ""} kind={e.kind} cwd={cwd} resultText={resultText} />
            ),
          )}
        </div>
      )}
    </div>
  );
}

/** Lines added and removed, each side only when it is not zero: "+3 −1", "+36". */
export function EditCounts({ edits }: { edits: NonNullable<ToolCall["edits"]> }) {
  let add = 0;
  let del = 0;
  for (const e of edits) {
    const { added, removed } = editLineCounts(e);
    add += added;
    del += removed;
  }
  if (!add && !del) return null;
  return (
    <span className="shrink-0 font-mono text-xs tabular-nums" data-testid="edit-counts">
      {add > 0 && <span className="text-add">+{add}</span>}
      {add > 0 && del > 0 && " "}
      {del > 0 && <span className="text-destructive">−{del}</span>}
    </span>
  );
}

export function ToolGroupRow({ name, calls, cwd, sessionId, tabId, linkContext, paused = false }: { name: string; calls: ToolCall[]; cwd?: string; sessionId?: string; tabId?: string; linkContext?: ChatLinkContext; paused?: boolean }) {
  const groupKey = calls[0].callId || `seq-${calls[0].seq}`;
  const [open, setOpen] = useDisclosure(`group:${groupKey}`);
  const done = calls.every((c) => c.result || c.abandoned);
  const orderedCalls = done
    ? calls
    : [
        ...calls.filter((c) => !!c.result || !!c.abandoned),
        ...calls.filter((c) => !c.result && !c.abandoned),
      ];
  const isShellGroup = calls.every(isShell);
  const isToolSearch = name === "ToolSearch" || name === "tool_search";
  const targets = isToolSearch ? [] : groupTargets(calls);
  const noun = isShellGroup ? "command" : isToolSearch ? "tool lookup" : "file";
  const verb = toolVerb(name, done);
  const single = isShellGroup
    ? calls.length === 1 ? shellSummaryOf(calls[0]) : null
    : targets.length === 1 ? shortPath(targets[0], cwd) : null;
  const count = isShellGroup ? calls.length : targets.length || calls.length;
  const label = single ? `${verb} ${single}` : `${verb} ${count} ${noun}${count === 1 ? "" : "s"}`;
  const Icon = iconFor(calls[0].toolType);
  // Red only while the group ended on a failure: one the agent got past is marked on its own row inside, not on the whole group.
  const endedFailed = !!calls[calls.length - 1]?.result?.isError;
  // Never pass shell command strings through fileName(): `/dev/null` or regex slashes produce
  // raw fragments like `null, src -name ...` on the group header.
  const names = isShellGroup
    ? []
    : targets
        .map((t) => fileName(t))
        .filter((n) => Boolean(n) && n !== "null" && n !== "undefined");
  const visibleNames = names.slice(0, 4);
  const hiddenNamesCount = Math.max(0, names.length - visibleNames.length);
  return (
    <div className="group/tool min-w-0">
      <div
        onClick={() => setOpen((o) => !o)}
        className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-control -mx-2 px-2 py-1 text-left text-xs transition-colors hover:bg-surface-hover"
        aria-busy={!done && !paused}
        data-testid="tool-group-row"
      >
        <button type="button" onClick={(event) => { event.stopPropagation(); setOpen((o) => !o); }} aria-expanded={open} aria-label={`${open ? "Collapse" : "Expand"} ${label}`} className="flex shrink-0 items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
          {!done ? (
            open ? null : paused ? (
              <Clock className="size-3.5 shrink-0 text-warning" />
            ) : (
              <StatusPinwheel state="working" decorative data-testid="tool-running" />
            )
          ) : endedFailed ? (
            <CircleAlert className="size-3.5 shrink-0 text-destructive" />
          ) : !isShellGroup ? (
            <Icon className={cn("size-3.5 shrink-0", toneFor(calls[0].toolType))} />
          ) : null}
          <span className={cn("shrink-0", !done ? (paused ? "text-warning" : "text-foreground") : isShellGroup ? "text-muted-foreground transition-colors group-hover/tool:text-foreground" : "text-foreground/85")}>
            {single ? verb : `${verb} ${count} ${noun}${count === 1 ? "" : "s"}`}
          </span>
        </button>
        {single && (
          <span className={isShellGroup ? STEP_SUMMARY : STEP_TARGET} title={single}>
            {isShellGroup ? single : <LinkedText text={single} context={linkContext} />}
          </span>
        )}
        {targets.length > 1 && names.length > 0 && (
          <span className={STEP_TARGET} title={names.join(", ")}>
            {visibleNames.join(", ")}
            {hiddenNamesCount > 0 ? ` +${hiddenNamesCount} more` : ""}
          </span>
        )}
        <RowChevron open={open} />
      </div>
      {open && (
        <ActivityList className="min-w-0 pl-4" testId="tool-group-body" liveCount={!done && !paused ? calls.length : undefined}>
          {orderedCalls.map((c) => (
            <ToolCallRow key={`${c.callId}:${c.seq}`} call={c} cwd={cwd} sessionId={sessionId} tabId={tabId} linkContext={linkContext} paused={paused} />
          ))}
        </ActivityList>
      )}
    </div>
  );
}
