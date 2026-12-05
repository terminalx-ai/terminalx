import { Check, ChevronRight, CircleAlert, Clock, Loader2, MessageSquare, Users } from "@/icons";
import { cn } from "@/lib/cn";
import { useDisclosure } from "../disclosures";
import { LinkedText } from "../LinkedText";
import type { ToolCardProps } from "./types";

export const SWARM_MCP_TOOLS = [
  "manage_swarm",
  "post_message",
  "read_board",
  "swarm_wait",
  "swarm",
] as const;

export type SwarmMcpToolName = (typeof SWARM_MCP_TOOLS)[number];

const SWARM_TOOL_SET: ReadonlySet<string> = new Set(SWARM_MCP_TOOLS);

/** Normalize prefixed swarm tool names (`mcp__terminalx__manage_swarm`, `mcp.manage_swarm`, etc.). */
export function swarmMcpToolName(name: string): SwarmMcpToolName | null {
  let candidate = name.trim();
  for (const prefix of ["mcp__terminalx__", "terminalx__", "terminalx.", "terminalx/", "mcp."]) {
    if (candidate.startsWith(prefix)) {
      candidate = candidate.slice(prefix.length);
      break;
    }
  }
  return SWARM_TOOL_SET.has(candidate) ? (candidate as SwarmMcpToolName) : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseJson(text?: string): unknown {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function readString(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function firstLine(text: string, maxLen = 110): string {
  const line = text
    .split("\n")
    .map((part) => part.trim())
    .find(Boolean) ?? "";
  if (line.length <= maxLen) return line;
  return `${line.slice(0, maxLen - 1).trimEnd()}…`;
}

function extractLeadingMentions(text: string): { mentions: string[]; done: boolean; rest: string } {
  let remaining = text.trim();
  const mentions: string[] = [];
  while (true) {
    const match = /^(@[a-zA-Z0-9._-]+)\s*/.exec(remaining);
    if (!match) break;
    mentions.push(match[1]);
    remaining = remaining.slice(match[0].length);
  }
  let done = false;
  if (/^\[done\]\s*/i.test(remaining)) {
    done = true;
    remaining = remaining.replace(/^\[done\]\s*/i, "");
  }
  return { mentions, done, rest: remaining.trim() };
}

/**
 * Calm single-line tool card for `manage_swarm` / `swarm` tool calls so spawning
 * workers, checking status, or publishing an overview never dumps raw JSON onto
 * the main chat timeline.
 */
export function ManageSwarmToolCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`swarm-tool:${call.callId}`, defaultOpen ?? false);
  const input = asRecord(call.input);
  const resultObj = asRecord(parseJson(call.result?.text));
  const action = readString(input, "action").toLowerCase();
  const memberName = readString(input, "name").replace(/^@/, "");
  const model = readString(input, "model");
  const workspace = readString(input, "workspace", "workspace_mode");
  const title = readString(input, "title");
  const brief = readString(input, "brief");
  const overview = asRecord(input.overview);
  const overviewTasks = Array.isArray(overview.tasks) ? overview.tasks.length : 0;
  const overviewThreads = Array.isArray(overview.threads) ? overview.threads.length : 0;
  const workersList = Array.isArray(resultObj.workers) ? resultObj.workers : Array.isArray(resultObj.members) ? resultObj.members : null;

  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;

  let verb = done ? "Updated swarm" : "Updating swarm";
  let target = "";
  let fact = "";

  switch (action) {
    case "add": {
      verb = done ? "Spawned worker" : "Spawning worker";
      target = memberName ? `@${memberName}` : "";
      const extras = [workspace, model].filter(Boolean);
      fact = extras.join(" · ");
      break;
    }
    case "kill": {
      verb = done ? "Killed worker" : "Killing worker";
      target = memberName ? `@${memberName}` : "";
      break;
    }
    case "status": {
      verb = done ? "Checked swarm status" : "Checking swarm status";
      if (workersList) {
        fact = `${workersList.length} ${workersList.length === 1 ? "member" : "members"}`;
      }
      break;
    }
    case "publish_overview": {
      verb = done ? "Updated swarm overview" : "Updating swarm overview";
      const counts = [
        overviewTasks > 0 ? `${overviewTasks} ${overviewTasks === 1 ? "task" : "tasks"}` : "",
        overviewThreads > 0 ? `${overviewThreads} ${overviewThreads === 1 ? "thread" : "threads"}` : "",
      ].filter(Boolean);
      fact = counts.join(" · ");
      break;
    }
    case "model": {
      verb = done ? "Switched swarm model" : "Switching swarm model";
      target = memberName ? `@${memberName}` : "";
      fact = model;
      break;
    }
    case "title": {
      verb = done ? "Titled swarm" : "Titling swarm";
      target = title ? `"${title}"` : "";
      break;
    }
    default: {
      if (action) {
        verb = done ? `Swarm ${action}` : `Running swarm ${action}`;
      }
      target = memberName ? `@${memberName}` : title;
      break;
    }
  }

  const hasBody = !!brief || !!call.result?.text?.trim();

  return (
    <div className="group/tool" data-testid="swarm-manage-tool-card">
      <div
        onClick={() => {
          if (hasBody) setOpen((o) => !o);
        }}
        className={cn(
          "flex w-full items-center gap-1.5 rounded-control px-2 py-1 text-left text-xs transition-colors",
          hasBody && "cursor-pointer hover:bg-surface-hover",
        )}
      >
        <button
          type="button"
          disabled={!hasBody}
          onClick={(event) => {
            event.stopPropagation();
            if (hasBody) setOpen((o) => !o);
          }}
          aria-expanded={hasBody ? open : undefined}
          aria-label={`${open ? "Collapse" : "Expand"} ${verb}${target ? ` ${target}` : ""}`}
          className="flex shrink-0 items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {!done ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
          ) : failed ? (
            <CircleAlert className="size-3.5 shrink-0 text-destructive" />
          ) : (
            <Users className="size-3.5 shrink-0 text-thinking/80" />
          )}
          <span className={cn("shrink-0", !done ? "text-warning" : failed ? "text-destructive" : "text-muted-foreground transition-colors group-hover/tool:text-foreground")}>
            {verb}
          </span>
        </button>
        {target && (
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
            {target}
          </span>
        )}
        {fact && <span className="min-w-0 truncate text-xs text-faint">· {fact}</span>}
        {hasBody && (
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")}
          />
        )}
      </div>

      {open && hasBody && (
        <div className="mb-1.5 ml-6 mr-1 space-y-1.5">
          {brief && (
            <div className="rounded-lg border-[0.5px] border-hairline bg-surface-subtle px-3 py-2 text-xs leading-relaxed text-foreground/90 whitespace-pre-wrap break-words select-text">
              <LinkedText text={brief} context={linkContext} />
            </div>
          )}
          {call.result?.text?.trim() && (failed || !brief) && (
            <pre
              className={cn(
                "max-h-56 overflow-auto scrollbar-thin rounded-lg border-[0.5px] border-hairline bg-well px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap select-text",
                failed ? "border-pill-error-border text-destructive" : "text-muted-foreground",
              )}
            >
              <LinkedText text={call.result.text.slice(0, 8000)} context={linkContext} />
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Calm single-line tool card for `post_message` swarm board posts.
 */
export function SwarmPostMessageCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`swarm-post:${call.callId}`, defaultOpen ?? false);
  const input = asRecord(call.input);
  const resultObj = asRecord(parseJson(call.result?.text));
  const postedSeq = typeof resultObj.seq === "number" ? resultObj.seq : null;
  const text = readString(input, "text", "message");
  const { mentions, done: isDonePost, rest } = extractLeadingMentions(text);
  const preview = firstLine(rest || text);
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;
  const hasBody = !!text || !!call.result?.text?.trim();

  return (
    <div className="group/tool" data-testid="swarm-post-tool-card">
      <div
        onClick={() => {
          if (hasBody) setOpen((o) => !o);
        }}
        className={cn(
          "flex w-full items-center gap-1.5 rounded-control px-2 py-1 text-left text-xs transition-colors",
          hasBody && "cursor-pointer hover:bg-surface-hover",
        )}
      >
        <button
          type="button"
          disabled={!hasBody}
          onClick={(event) => {
            event.stopPropagation();
            if (hasBody) setOpen((o) => !o);
          }}
          aria-expanded={hasBody ? open : undefined}
          aria-label={`${open ? "Collapse" : "Expand"} swarm board message`}
          className="flex shrink-0 items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {!done ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
          ) : failed ? (
            <CircleAlert className="size-3.5 shrink-0 text-destructive" />
          ) : (
            <MessageSquare className="size-3.5 shrink-0 text-info/80" />
          )}
          <span className={cn("shrink-0", !done ? "text-warning" : failed ? "text-destructive" : "text-muted-foreground transition-colors group-hover/tool:text-foreground")}>
            {done ? "Posted to board" : "Posting to board"}
          </span>
        </button>
        {postedSeq != null && (
          <span className="shrink-0 font-mono text-xs text-faint">#{postedSeq}</span>
        )}
        {mentions.slice(0, 2).map((mention) => (
          <span
            key={mention}
            className="shrink-0 rounded-full bg-surface-subtle px-2 py-0.5 font-mono text-xs text-foreground/90"
          >
            {mention}
          </span>
        ))}
        {isDonePost && (
          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-pill-success-bg px-2 py-0.5 text-xs font-medium text-pill-success-fg">
            <Check className="size-3 shrink-0" aria-hidden />
            Done
          </span>
        )}
        {preview && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{preview}</span>}
        {hasBody && (
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")}
          />
        )}
      </div>

      {open && hasBody && (
        <div className="mb-1.5 ml-6 mr-1 space-y-1.5">
          {text && (
            <div className="rounded-lg border-[0.5px] border-hairline bg-surface-subtle px-3 py-2 text-xs leading-relaxed text-foreground/90 whitespace-pre-wrap break-words select-text">
              <LinkedText text={text} context={linkContext} />
            </div>
          )}
          {failed && call.result?.text && (
            <pre className="max-h-48 overflow-auto scrollbar-thin rounded-lg border-[0.5px] border-pill-error-border bg-well px-3 py-2 font-mono text-xs text-destructive whitespace-pre-wrap select-text">
              {call.result.text}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Calm single-line tool card for `read_board` calls.
 */
export function SwarmReadBoardCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`swarm-read:${call.callId}`, defaultOpen ?? false);
  const input = asRecord(call.input);
  const since = typeof input.since === "number" ? input.since : null;
  const parsed = parseJson(call.result?.text);
  const parsedRec = asRecord(parsed);
  const messages = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsedRec.messages)
      ? parsedRec.messages
      : null;
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;
  const hasBody = (messages && messages.length > 0) || !!call.result?.text?.trim();

  const seqNumbers = messages
    ? messages
        .map((entry) => asRecord(entry).seq)
        .filter((value): value is number => typeof value === "number" && Number.isFinite(value))
    : [];
  const seqRange =
    seqNumbers.length > 0
      ? seqNumbers[0] === seqNumbers[seqNumbers.length - 1]
        ? ` (#${seqNumbers[0]})`
        : ` (#${seqNumbers[0]}–#${seqNumbers[seqNumbers.length - 1]})`
      : "";

  const fact = messages
    ? messages.length === 0
      ? "no new messages"
      : `${messages.length} ${messages.length === 1 ? "message" : "messages"}${seqRange}`
    : since != null
      ? `since #${since}`
      : "";

  return (
    <div className="group/tool" data-testid="swarm-read-tool-card">
      <div
        onClick={() => {
          if (hasBody) setOpen((o) => !o);
        }}
        className={cn(
          "flex w-full items-center gap-1.5 rounded-control px-2 py-1 text-left text-xs transition-colors",
          hasBody && "cursor-pointer hover:bg-surface-hover",
        )}
      >
        <button
          type="button"
          disabled={!hasBody}
          onClick={(event) => {
            event.stopPropagation();
            if (hasBody) setOpen((o) => !o);
          }}
          aria-expanded={hasBody ? open : undefined}
          aria-label={`${open ? "Collapse" : "Expand"} swarm board read`}
          className="flex shrink-0 items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {!done ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
          ) : failed ? (
            <CircleAlert className="size-3.5 shrink-0 text-destructive" />
          ) : (
            <MessageSquare className="size-3.5 shrink-0 text-thinking/80" />
          )}
          <span className={cn("shrink-0", !done ? "text-warning" : failed ? "text-destructive" : "text-muted-foreground transition-colors group-hover/tool:text-foreground")}>
            {done ? "Read swarm board" : "Reading swarm board"}
          </span>
        </button>
        {fact && <span className="min-w-0 truncate text-xs text-faint">· {fact}</span>}
        {hasBody && (
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")}
          />
        )}
      </div>

      {open && hasBody && (
        <div className="mb-1.5 ml-6 mr-1">
          {messages && messages.length > 0 ? (
            <div className="max-h-60 space-y-1.5 overflow-y-auto scrollbar-thin rounded-lg border-[0.5px] border-hairline bg-surface-subtle p-2.5 text-xs">
              {messages.map((entry, idx) => {
                const rec = asRecord(entry);
                const seq = typeof rec.seq === "number" ? rec.seq : null;
                const agent = readString(rec, "agent", "sender", "from");
                const body = readString(rec, "text", "body", "message");
                return (
                  <div key={seq ?? idx} className="flex items-start gap-2">
                    {seq != null && <span className="shrink-0 font-mono text-faint">#{seq}</span>}
                    {agent && <span className="shrink-0 font-mono font-medium text-foreground">@{agent.replace(/^@/, "")}</span>}
                    <span className="min-w-0 flex-1 text-muted-foreground break-words">
                      <LinkedText text={firstLine(body, 180)} context={linkContext} />
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <pre
              className={cn(
                "max-h-56 overflow-auto scrollbar-thin rounded-lg border-[0.5px] border-hairline bg-well px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap select-text",
                failed ? "border-pill-error-border text-destructive" : "text-muted-foreground",
              )}
            >
              <LinkedText text={(call.result?.text ?? "").slice(0, 8000)} context={linkContext} />
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Calm single-line tool card for `swarm_wait` calls.
 */
export function SwarmWaitCard({ call }: ToolCardProps) {
  const input = asRecord(call.input);
  const since = typeof input.since === "number" ? input.since : null;
  const mode = readString(input, "mode");
  const mentionsOnly = input.mentions_only !== false && mode !== "anything";
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;

  const details = [
    mentionsOnly ? "mentions" : "all updates",
    since != null ? `since #${since}` : "",
  ].filter(Boolean).join(" · ");

  return (
    <div className="flex w-full items-center gap-1.5 rounded-control px-2 py-1 text-left text-xs" data-testid="swarm-wait-tool-card">
      {!done ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
      ) : failed ? (
        <CircleAlert className="size-3.5 shrink-0 text-destructive" />
      ) : (
        <Clock className="size-3.5 shrink-0 text-faint" />
      )}
      <span className={cn("shrink-0", !done ? "text-warning" : failed ? "text-destructive" : "text-muted-foreground")}>
        {done ? "Waited on swarm board" : "Waiting on swarm board"}
      </span>
      {details && <span className="min-w-0 truncate text-xs text-faint">· {details}</span>}
    </div>
  );
}
