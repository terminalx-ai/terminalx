import { AlarmClock, ChevronRight, CircleAlert, Loader2, Puzzle, Send, Sparkles, Terminal } from "@/icons";
import { cn } from "@/lib/cn";
import { formatDuration } from "@/lib/time";
import { useDisclosure } from "../disclosures";
import { LinkedText } from "../LinkedText";
import { mcpServerBadgeInfo } from "../mcp/mcpIcons";
import type { ToolCardProps } from "./types";

/** Specialized card for `BashOutput` tool calls (PRO-227). */
export function BashOutputCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`bash-output:${call.callId}`, defaultOpen ?? false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const bashId = typeof input.bash_id === "string" ? input.bash_id : typeof input.shell_id === "string" ? input.shell_id : "";
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;
  const hasBody = !!call.result?.text?.trim();

  const headerContent = (
    <>
      {!done ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
      ) : failed ? (
        <CircleAlert className="size-3.5 shrink-0 text-destructive" />
      ) : (
        <Terminal className="size-3.5 shrink-0 text-faint" />
      )}
      <span className={cn("shrink-0", !done ? "text-warning" : failed ? "text-destructive" : "text-muted-foreground transition-colors group-hover/tool:text-foreground")}>
        {done ? "Read shell output" : "Reading shell output"}
      </span>
      {bashId && <span className="min-w-0 truncate rounded bg-well px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">{bashId}</span>}
      {hasBody && <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")} />}
    </>
  );

  return (
    <div className="group/tool min-w-0" data-testid="bash-output-card">
      {hasBody ? (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-control px-2 py-1 text-left text-xs transition-colors outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {headerContent}
        </button>
      ) : (
        <div className="flex w-full min-w-0 items-center gap-1.5 rounded-control px-2 py-1 text-left text-xs">
          {headerContent}
        </div>
      )}
      {open && hasBody && (
        <pre className={cn("mb-1 ml-3 mr-1 max-h-[280px] overflow-y-auto overflow-x-auto scrollbar-thin rounded-xl border border-hairline bg-well/60 px-3 py-2 font-mono text-xs whitespace-pre-wrap select-text", failed && "text-destructive")}>
          <LinkedText text={call.result!.text.slice(0, 12000)} context={linkContext} />
        </pre>
      )}
    </div>
  );
}

/** Specialized card for `Skill` tool calls (PRO-227). */
export function SkillCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`skill:${call.callId}`, defaultOpen ?? false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const skillName = typeof input.skill === "string" ? input.skill.trim() : typeof input.name === "string" ? input.name.trim() : "";
  const args = typeof input.args === "string" ? input.args.trim() : "";
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;
  const hasBody = !!call.result?.text?.trim();

  const headerContent = (
    <>
      {!done ? (
        <Loader2 className="size-4 shrink-0 animate-spin text-warning" />
      ) : failed ? (
        <CircleAlert className="size-4 shrink-0 text-destructive" />
      ) : (
        <Sparkles className="size-4 shrink-0 text-thinking" />
      )}
      <span className={cn("shrink-0", !done ? "text-warning" : failed ? "text-destructive" : "text-foreground/90")}>
        {done ? "Ran skill" : "Running skill"}
      </span>
      {skillName && (
        <span className="shrink-0 rounded bg-well px-1.5 py-0.5 font-mono text-xs text-foreground/90">
          /{skillName.replace(/^\//, "")}
        </span>
      )}
      {args && <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{args}</span>}
      {hasBody && <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")} />}
    </>
  );

  return (
    <div className="group/tool min-w-0" data-testid="skill-card">
      {hasBody ? (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-control px-2 py-1.5 text-left text-sm transition-colors outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {headerContent}
        </button>
      ) : (
        <div className="flex w-full min-w-0 items-center gap-2 rounded-control px-2 py-1.5 text-left text-sm">
          {headerContent}
        </div>
      )}
      {open && hasBody && (
        <pre className={cn("mb-1 ml-6 mr-1 max-h-60 overflow-auto scrollbar-thin rounded-md bg-well px-2.5 py-2 font-mono text-xs whitespace-pre-wrap select-text", failed && "text-destructive")}>
          <LinkedText text={call.result!.text.slice(0, 8000)} context={linkContext} />
        </pre>
      )}
    </div>
  );
}

/** Specialized card for `ScheduleWakeup` tool calls (PRO-227). */
export function ScheduleWakeupCard({ call }: ToolCardProps) {
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const stop = input.stop === true;
  const delaySeconds = typeof input.delaySeconds === "number" ? input.delaySeconds : typeof input.delay_seconds === "number" ? input.delay_seconds : null;
  const reason = typeof input.reason === "string" ? input.reason.trim() : typeof input.prompt === "string" ? input.prompt.trim() : "";
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;

  return (
    <div className="my-1.5 flex min-w-0 items-center gap-2 rounded-control border border-border-subtle bg-surface-subtle px-3 py-1.5 text-xs" data-testid="schedule-wakeup-card">
      {!done ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
      ) : failed ? (
        <CircleAlert className="size-3.5 shrink-0 text-destructive" />
      ) : (
        <AlarmClock className="size-3.5 shrink-0 text-info" />
      )}
      <span className="shrink-0 font-medium text-foreground">
        {stop ? "Cancelled wakeup" : delaySeconds != null ? `Scheduled wakeup in ${formatDuration(delaySeconds * 1000)}` : "Scheduled wakeup"}
      </span>
      {reason && <span className="min-w-0 truncate text-muted-foreground" title={reason}>{reason}</span>}
    </div>
  );
}

const SWARM_TOOL_HINT_RE = /(?:^|[^a-z0-9]|__)(?:manage_swarm|post_message|read_board|swarm_wait|swarm)(?:$|[^a-z0-9])/i;

/**
 * Convert noisy deferred-tool loader queries (like
 * `select:mcp__terminalx__manage_swarm,mcp__terminalx__post_message,...`) into
 * calm human labels while keeping the raw query expandable on click.
 */
export function humanizeToolSearchQuery(query: string, done: boolean): { verb: string; target: string } {
  const trimmed = query.trim();
  const baseVerb = done ? "Loaded" : "Loading";

  if (!trimmed) {
    return { verb: `${baseVerb} tools`, target: "" };
  }

  if (SWARM_TOOL_HINT_RE.test(trimmed)) {
    return { verb: `${baseVerb} swarm tools`, target: "" };
  }

  const mcpServers = new Set<string>();
  for (const match of trimmed.matchAll(/mcp__([a-zA-Z0-9_-]+)__/g)) {
    const server = match[1]?.trim();
    if (server) mcpServers.add(server);
  }
  if (mcpServers.size === 1) {
    const [server] = mcpServers;
    const label = mcpServerBadgeInfo(server)?.label ?? server.replace(/[-_]+/g, " ");
    return { verb: `${baseVerb} ${label} tools`, target: "" };
  }
  if (mcpServers.size > 1) {
    return { verb: `${baseVerb} MCP tools`, target: "" };
  }

  if (/^select:/i.test(trimmed)) {
    const names = trimmed
      .slice("select:".length)
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const cleaned = names.slice(0, 3).join(", ") + (names.length > 3 ? ` +${names.length - 3}` : "");
    return { verb: `${baseVerb} tools`, target: cleaned };
  }

  const cleaned = trimmed.replace(/^\+/, "").trim();
  return { verb: `${baseVerb} tools`, target: cleaned };
}

/** Calm single-line card for `ToolSearch` deferred tool discovery calls. */
export function ToolSearchCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`tool-search:${call.callId}`, defaultOpen ?? false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const query = typeof input.query === "string" ? input.query.trim() : "";
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;
  const { verb, target } = humanizeToolSearchQuery(query, done);
  const hasBody = !!query || !!call.result?.text?.trim();

  const iconAndVerb = (
    <>
      {!done ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
      ) : failed ? (
        <CircleAlert className="size-3.5 shrink-0 text-destructive" />
      ) : (
        <Puzzle className="size-3.5 shrink-0 text-faint" />
      )}
      <span className={cn("shrink-0", !done ? "text-warning" : failed ? "text-destructive" : "text-muted-foreground transition-colors group-hover/tool:text-foreground")}>
        {verb}
      </span>
    </>
  );

  return (
    <div className="group/tool min-w-0" data-testid="tool-search-card">
      <div
        onClick={() => {
          if (hasBody) setOpen((o) => !o);
        }}
        className={cn(
          "flex w-full min-w-0 items-center gap-1.5 rounded-control px-2 py-1 text-left text-xs transition-colors",
          hasBody && "cursor-pointer hover:bg-surface-hover",
        )}
      >
        {hasBody ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setOpen((o) => !o);
            }}
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} ${verb}${target ? ` ${target}` : ""}`}
            className="flex shrink-0 items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {iconAndVerb}
          </button>
        ) : (
          <span className="flex shrink-0 items-center gap-1.5">{iconAndVerb}</span>
        )}
        {target && (
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={target}>
            {target}
          </span>
        )}
        {hasBody && (
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")}
          />
        )}
      </div>
      {open && hasBody && (
        <div className="mb-1.5 ml-6 mr-1 space-y-1.5">
          {query && (
            <pre className="max-h-32 overflow-auto scrollbar-thin rounded-control border border-border-subtle bg-well px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground select-text">
              {query}
            </pre>
          )}
          {call.result?.text?.trim() && (
            <pre
              className={cn(
                "max-h-56 overflow-auto scrollbar-thin rounded-control border border-border-subtle bg-well px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap select-text",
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

/** Specialized card for `SendMessage` tool calls (PRO-227). */
export function SendMessageCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`send-msg:${call.callId}`, defaultOpen ?? false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const recipient = typeof input.to === "string" ? input.to.trim() : typeof input.recipient === "string" ? input.recipient.trim() : "";
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  const body = typeof input.message === "string" ? input.message.trim() : typeof input.content === "string" ? input.content.trim() : typeof input.text === "string" ? input.text.trim() : "";
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;
  const preview = summary || body.split("\n")[0] || "";
  const hasBody = !!body || !!call.result?.text?.trim();

  const headerContent = (
    <>
      {!done ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
      ) : failed ? (
        <CircleAlert className="size-3.5 shrink-0 text-destructive" />
      ) : (
        <Send className="size-3.5 shrink-0 text-info" />
      )}
      <span className="shrink-0 font-medium text-foreground">{done ? "Sent message" : "Sending message"}</span>
      {recipient && (
        <span className="shrink-0 rounded bg-veil-raised px-1.5 py-0.5 font-mono text-2xs text-foreground/90">
          to {recipient}
        </span>
      )}
      {preview && <span className="min-w-0 flex-1 truncate text-muted-foreground" title={preview}>{preview}</span>}
      {hasBody && <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", !preview && "ml-auto", open && "rotate-90")} />}
    </>
  );

  return (
    <div className="my-1.5 overflow-hidden rounded-control border border-border-subtle bg-surface-subtle" data-testid="send-message-card">
      {hasBody ? (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        >
          {headerContent}
        </button>
      ) : (
        <div className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-xs">
          {headerContent}
        </div>
      )}
      {open && hasBody && (
        <div className="border-t border-hairline px-3 py-2 text-xs text-muted-foreground">
          {body && <p className="whitespace-pre-wrap break-words"><LinkedText text={body} context={linkContext} /></p>}
          {failed && call.result?.text && (
            <p className="mt-1.5 font-mono text-2xs text-destructive">{call.result.text}</p>
          )}
        </div>
      )}
    </div>
  );
}
