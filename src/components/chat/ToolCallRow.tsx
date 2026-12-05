import { useState } from "react";
import { ArrowUpFromLine, ChevronRight, FileCode2, FilePen, FolderSearch, GitCommitHorizontal, Globe, Loader2, Puzzle, Terminal, Users, ListChecks, CircleAlert, ShieldCheck, ShieldX } from "@/icons";
import { cn } from "@/lib/cn";
import { formatDuration } from "@/lib/time";
import { callTarget, groupTargets, type ToolCall } from "@/lib/transcript";
import { fileName, shortPath } from "@/lib/paths";
import { DiffBlock, UnifiedBlock } from "./DiffBlock";
import { LinkedText } from "./LinkedText";
import type { ChatLinkContext } from "@/lib/chatLinks";
import { useDisclosure, useSearchRevealed, useSearchSection } from "./disclosures";
import { editLineCounts } from "@/lib/turnChanges";
import { ReviewCommentCard, reviewComment } from "./ReviewCommentCard";
import { extractCodexPlan, extractPlanText, ReadOnlyPlanCard } from "./PlanCard";
import { extractSecretRequestFromToolCall, SecretRequestCard } from "@/components/session/SecretRequestCard";
import { resolveToolRenderer, ToolErrorBoundary, type ToolCardProps } from "./tools/registry";
import { humanizeToolSearchQuery } from "./tools/OneLineToolCards";
import { McpServerBadge, mcpServerBadgeInfo, parseMcpToolName } from "./mcp/mcpIcons";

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
export const STEP_TARGET = "min-w-0 truncate font-mono text-xs text-muted-foreground";
/** The facts after a target ("301 lines", "6 matches in 3 files"): quieter still. */
const STEP_FACT = "shrink-0 text-xs text-faint";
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

const LEADING_CD = /^cd\s+("[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/;

/**
 * A shell command's summary: its first logical line (a `\` + newline continuation joins the next line, as the shell
 * reads it) without the leading `cd <dir> && ` / `cd <dir>; ` wrappers, and the folder those wrappers ran it in, so the
 * row can say it quietly ("in /repo") instead of dropping it.
 */
export function shellCommandParts(command: string): { label: string; dir: string | null } {
  const joined = command.replace(/[ \t]*\\\r?\n[ \t]*/g, " ");
  const firstLine = joined.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  if (!firstLine) return { label: "", dir: null };
  let rest = firstLine;
  let dir: string | null = null;
  for (let m = LEADING_CD.exec(rest); m; m = LEADING_CD.exec(rest)) {
    const raw = m[1];
    dir = /^["']/.test(raw) ? raw.slice(1, -1) : raw;
    rest = rest.slice(m[0].length);
  }
  const label = rest.trim();
  // A command that is only a `cd` keeps its whole text, and so already says where.
  if (!label) return { label: firstLine, dir: null };
  return { label, dir };
}

/** Strip leading `cd <dir> && ` / `cd <dir>; ` wrapper boilerplate from shell summary labels. */
export function cleanShellCommandLabel(command: string): string {
  return shellCommandParts(command).label;
}

/** The verb the row leads with, in running and done forms. */
export function toolVerb(name: string, done: boolean): string {
  const table: Record<string, [string, string]> = {
    Read: ["Reading", "Read"],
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
    apply_patch: ["Editing", "Edited"],
    fileChange: ["Editing", "Edited"],
    edit: ["Editing", "Edited"],
    read: ["Reading", "Read"],
    search: ["Searching", "Searched"],
    fetch: ["Fetching", "Fetched"],
    web_search: ["Searching", "Searched"],
    webSearch: ["Searching", "Searched"],
    mcpToolCall: ["Running tool", "Ran tool"],
    manage_swarm: ["Updating swarm", "Updated swarm"],
    swarm: ["Updating swarm", "Updated swarm"],
    post_message: ["Posting to board", "Posted to board"],
    read_board: ["Reading swarm board", "Read swarm board"],
    swarm_wait: ["Waiting on swarm board", "Waited on swarm board"],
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
  if (toolName === "Bash" || toolName === "shell") {
    return { verb: "Running", preview: cleanShellCommandLabel(preview) };
  }
  const normalized = parseMcpToolName(toolName)?.tool ?? toolName;
  if (normalized === "manage_swarm" || normalized === "swarm") {
    const actionMatch = /"action"\s*:\s*"([^"]+)"/.exec(partialJson);
    const action = actionMatch?.[1]?.toLowerCase() ?? "";
    const verbByAction: Record<string, string> = {
      add: "Spawning worker",
      kill: "Killing worker",
      status: "Checking swarm status",
      publish_overview: "Updating swarm overview",
      model: "Switching swarm model",
      title: "Titling swarm",
    };
    return { verb: verbByAction[action] ?? "Updating swarm", preview };
  }
  return { verb: toolVerb(toolName, false), preview };
}

function isShell(call: ToolCall): boolean {
  return (
    call.name === "Bash" ||
    call.name === "shell" ||
    call.name === "commandExecution" ||
    call.name === "exec_command" ||
    call.name === "execute"
  );
}

function targetOf(call: ToolCall, cwd?: string): string {
  const input = (call.input ?? {}) as Record<string, unknown>;
  // A search names what it looked for first, then where: "tool_use_id" in src-tauri/src.
  if (call.toolType === "search" && typeof input.pattern === "string" && input.pattern) return `"${input.pattern}"`;
  const t = callTarget(call);
  if (!t) return "";
  if (isShell(call)) return cleanShellCommandLabel(t);
  if (call.toolType === "file_read" || call.toolType === "file_edit" || call.toolType === "file_write") return shortPath(t, cwd);
  return t;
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
}: ToolCardProps) {
  const comment = reviewComment(call);
  if (comment) return <ReviewCommentCard call={call} comment={comment} linkContext={linkContext} />;
  const secretCall = extractSecretRequestFromToolCall(call);
  if (secretCall) {
    return (
      <div className="my-2">
        <SecretRequestCard request={secretCall.data} state={secretCall.state} />
      </div>
    );
  }
  if (call.name === "update_plan" && extractCodexPlan(call.input)) {
    return <ReadOnlyPlanCard input={call.input} label="Plan" linkContext={linkContext} />;
  }
  if (call.name === "ExitPlanMode" && extractPlanText(call.input).trim()) {
    return <ReadOnlyPlanCard input={call.input} label="Proposed plan" linkContext={linkContext} />;
  }

  const Renderer = resolveToolRenderer(call);
  if (Renderer) {
    const fallback = <GenericToolCallRow call={call} cwd={cwd} defaultOpen={defaultOpen} linkContext={linkContext} />;
    return (
      <ToolErrorBoundary callKey={call.callId} fallback={fallback}>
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
        />
      </ToolErrorBoundary>
    );
  }

  return <GenericToolCallRow call={call} cwd={cwd} defaultOpen={defaultOpen} linkContext={linkContext} />;
}

export function GenericToolCallRow({ call, cwd, defaultOpen, linkContext }: { call: ToolCall; cwd?: string; defaultOpen?: boolean; linkContext?: ChatLinkContext }) {
  const [open, setOpen] = useDisclosure(`call:${call.callId}`, defaultOpen ?? false);
  const outputSection = useSearchSection(`output:${call.callId}`);
  const commandSection = useSearchSection(`command:${call.callId}`);
  const searching = useSearchRevealed(`call:${call.callId}`);
  const done = !!call.result || !!call.abandoned;
  const pending = !done;
  const failed = call.result?.isError;
  const shell = isShell(call);
  const command = shell ? callTarget(call) ?? "" : "";
  const git = shell ? gitStep(cleanShellCommandLabel(command)) : null;
  const mcpCall = parseMcpToolName(call.name);
  const Icon = git?.kind === "commit" ? GitCommitHorizontal : git?.kind === "push" ? ArrowUpFromLine : iconFor(call.toolType);
  const rawInputJson =
    call.toolType === "other" && !shell && !call.edits?.length && call.input && typeof call.input === "object" && Object.keys(call.input as Record<string, unknown>).length > 0
      ? JSON.stringify(call.input, null, 2)
      : null;
  const hasBody = !!call.result?.text || !!call.edits?.length || (shell && !!command) || !!rawInputJson;
  // A finished commit names itself: "Committed ede0b4d Make slugify…", not the command that made it.
  const committed = git?.kind === "commit" && done && !failed && call.result ? commitLine(call.result.text) : null;
  const target = committed ?? targetOf(call, cwd);
  const isWholeRead = call.name === "Read" && !(call.input as { offset?: number })?.offset && !failed;
  const expandable = hasBody && !isWholeRead;
  const input = (call.input ?? {}) as Record<string, unknown>;
  const searchedIn = call.toolType === "search" && typeof input.pattern === "string" && input.pattern && typeof input.path === "string" && input.path ? shortPath(input.path, cwd) : null;
  // The folder a `cd <dir> && …` ran the command in, unless it is the session's own folder.
  const shellDir = shell && !committed ? shellCommandParts(command).dir : null;
  const ranIn = shellDir && shellDir !== cwd && shellDir !== "." ? shortPath(shellDir, cwd) : null;
  const searchFound = call.toolType === "search" && call.result && !failed ? searchCounts(call.result.text) : null;
  const readLines = call.toolType === "file_read" && call.result?.text && !failed ? readLineCount(call.result.text) : null;
  // A commit that names itself has said how it went; any other command says its exit status and run time.
  const exit = shell && done && !call.abandoned && !committed ? exitCodeOf(call) : null;
  const ran = shell ? callDuration(call) : null;
  const verb = call.abandoned && !call.result ? "Interrupted" : git ? (done ? git.done : git.running) : toolVerb(call.name, done);
  // The agent's own safety check held this call for a person (#775): which one, and whether it was let past.
  const safetyCheck = call.result?.safetyCheck;
  const SafetyIcon = failed ? ShieldX : ShieldCheck;

  return (
    <div className="group/tool">
      <div
        onClick={() => { if (expandable) setOpen((o) => !o); }}
        className={cn(
          "flex w-full min-w-0 items-center gap-2 rounded-control px-2 py-1.5 text-left text-sm transition-colors",
          expandable && "cursor-pointer hover:bg-surface-hover",
        )}
        data-testid="tool-row"
      >
        {expandable ? (
          <button
            type="button"
            onClick={(event) => { event.stopPropagation(); setOpen((o) => !o); }}
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} ${verb}${target ? ` ${target}` : ""}`}
            className="flex shrink-0 items-center gap-2 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {pending ? (
              <Loader2 className="size-4 shrink-0 animate-spin text-warning" data-testid="tool-running" />
            ) : failed ? (
              <CircleAlert className="size-4 shrink-0 text-destructive" />
            ) : mcpCall ? (
              <McpServerBadge name={mcpCall.server} className="size-4" />
            ) : (
              <Icon className={cn("size-4 shrink-0", toneFor(call.toolType))} />
            )}
            <span className={cn("shrink-0", pending ? "text-warning" : failed ? "text-destructive" : "text-foreground/90")}>
              {verb}
            </span>
          </button>
        ) : (
          <span className="flex shrink-0 items-center gap-2">
            {pending ? (
              <Loader2 className="size-4 shrink-0 animate-spin text-warning" data-testid="tool-running" />
            ) : failed ? (
              <CircleAlert className="size-4 shrink-0 text-destructive" />
            ) : mcpCall ? (
              <McpServerBadge name={mcpCall.server} className="size-4" />
            ) : (
              <Icon className={cn("size-4 shrink-0", toneFor(call.toolType))} />
            )}
            <span className={cn("shrink-0", pending ? "text-warning" : failed ? "text-destructive" : "text-foreground/90")}>
              {verb}
            </span>
          </span>
        )}
        {/* Three kinds of text, each its own look: the step (plain), what it acted on (muted code right after it),
            and the facts about how it went (quieter still). */}
        {target && (
          <span className={STEP_TARGET} title={target}>
            <LinkedText text={target} context={linkContext} />
          </span>
        )}
        {searchedIn && <span className={cn(STEP_TARGET, "shrink")} title={searchedIn}><span className="font-sans text-faint">in </span><LinkedText text={searchedIn} context={linkContext} /></span>}
        {ranIn && <span className={cn(STEP_TARGET, "shrink")} title={shellDir ?? undefined} data-testid="tool-shell-dir"><span className="font-sans text-faint">in </span><LinkedText text={ranIn} context={linkContext} /></span>}
        {searchFound && <span className={STEP_FACT}>· {searchFound}</span>}
        {readLines ? <span className={STEP_FACT}>· {readLines} {readLines === 1 ? "line" : "lines"}</span> : null}
        {safetyCheck && (
          <span className="flex min-w-0 max-w-[45%] items-center gap-1 text-xs text-warning" title={safetyCheck} data-testid="tool-safety-check">
            <SafetyIcon className="size-3 shrink-0" />
            <span className="truncate">{safetyCheck}</span>
          </span>
        )}
        {call.edits?.length ? <EditCounts edits={call.edits} /> : null}
        {exit != null && (
          <span className={cn("shrink-0 font-mono text-xs tabular-nums", exit === 0 ? "text-add" : "text-destructive")} data-testid="tool-exit">
            exit {exit}{ran != null ? ` · ${stepDuration(ran)}` : ""}
          </span>
        )}
        {expandable && <RowChevron open={open} />}
      </div>
      {open && hasBody && (
        <div className="mb-1.5 ml-6 mr-1">
          {call.edits?.length ? (
            <InlineEditDiffs key={call.callId} edits={call.edits} cwd={cwd} resultText={call.result?.text} />
          ) : null}
          {shell && (
            <pre className="mt-1 max-h-72 overflow-auto scrollbar-thin rounded-control border border-border-subtle bg-well px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap select-text">
              <span className="text-faint">$ </span>
              <span {...commandSection} data-chat-search-tool><LinkedText text={command} context={linkContext} /></span>
              {call.result?.text ? <><br /><span {...outputSection} data-chat-search-tool><LinkedText text={call.result.text} context={linkContext} /></span></> : null}
            </pre>
          )}
          {rawInputJson && (
            <div className="mt-1 space-y-1">
              <div className="flex items-center gap-2 text-xs text-faint">
                <span className="rounded-control bg-veil-raised px-1.5 py-0.5 font-mono uppercase">raw call</span>
                <span>This tool has no card yet, so its input and output are shown as sent.</span>
              </div>
              <pre className="max-h-48 overflow-auto scrollbar-thin rounded-control border border-border-subtle bg-well px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground select-text">
                {rawInputJson}
              </pre>
            </div>
          )}
          {/* An edit's diff is its result: the tool's "ok" is only shown when the edit failed. */}
          {!shell && call.result?.text && (!call.edits?.length || failed) && (
            <pre
              className={cn(
                "mt-1 max-h-72 overflow-auto scrollbar-thin rounded-control border border-border-subtle bg-well px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap select-text",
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
        className="inline-flex items-center gap-1.5 rounded-control px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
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

export function ToolGroupRow({ name, calls, cwd, sessionId, tabId, linkContext }: { name: string; calls: ToolCall[]; cwd?: string; sessionId?: string; tabId?: string; linkContext?: ChatLinkContext }) {
  const [open, setOpen] = useDisclosure(`group:${calls[0].callId}`);
  const done = calls.every((c) => c.result || c.abandoned);
  const isShellGroup =
    name === "Bash" ||
    name === "shell" ||
    name === "commandExecution" ||
    name === "exec_command" ||
    name === "execute";
  const isToolSearch = name === "ToolSearch" || name === "tool_search";
  const targets = isToolSearch ? [] : groupTargets(calls);
  const noun = isShellGroup ? "command" : isToolSearch ? "tool lookup" : "file";
  const verb = toolVerb(name, done);
  const single = targets.length === 1 ? (isShellGroup ? cleanShellCommandLabel(targets[0]) : shortPath(targets[0], cwd)) : null;
  const count = targets.length || calls.length;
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
    <div className="min-w-0">
      <div
        onClick={() => setOpen((o) => !o)}
        className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-control px-2 py-1.5 text-left text-sm transition-colors hover:bg-surface-hover"
        data-testid="tool-group-row"
      >
        <button type="button" onClick={(event) => { event.stopPropagation(); setOpen((o) => !o); }} aria-expanded={open} aria-label={`${open ? "Collapse" : "Expand"} ${label}`} className="flex shrink-0 items-center gap-2 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
        {!done ? (
          <Loader2 className="size-4 shrink-0 animate-spin text-warning" />
        ) : endedFailed ? (
          <CircleAlert className="size-4 shrink-0 text-destructive" />
        ) : (
          <Icon className={cn("size-4 shrink-0", toneFor(calls[0].toolType))} />
        )}
        <span className={cn("shrink-0", !done ? "text-warning" : "text-foreground/90")}>{single ? verb : `${verb} ${count} ${noun}${count === 1 ? "" : "s"}`}</span>
        </button>
        {single && <span className={STEP_TARGET} title={single}><LinkedText text={single} context={linkContext} /></span>}
        {targets.length > 1 && names.length > 0 && (
          <span className={STEP_TARGET} title={names.join(", ")}>
            {visibleNames.join(", ")}
            {hiddenNamesCount > 0 ? ` +${hiddenNamesCount} more` : ""}
          </span>
        )}
        <RowChevron open={open} />
      </div>
      {open && (
        <div className="ml-3 border-l border-border-subtle pl-2">
          {calls.map((c) => (
            <ToolCallRow key={c.callId} call={c} cwd={cwd} sessionId={sessionId} tabId={tabId} linkContext={linkContext} />
          ))}
        </div>
      )}
    </div>
  );
}
