import { AlarmClock, ChevronRight, CircleAlert, Loader2, Send, Sparkles, Terminal } from "@/icons";
import { cn } from "@/lib/cn";
import { formatDuration } from "@/lib/time";
import { useDisclosure } from "../disclosures";
import { LinkedText } from "../LinkedText";
import type { ToolCardProps } from "./types";

/** Specialized card for `BashOutput` tool calls (PRO-227). */
export function BashOutputCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`bash-output:${call.callId}`, defaultOpen ?? false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const bashId = typeof input.bash_id === "string" ? input.bash_id : typeof input.shell_id === "string" ? input.shell_id : "";
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;
  const hasBody = !!call.result?.text?.trim();

  return (
    <div className="group/tool" data-testid="bash-output-card">
      <div
        onClick={() => { if (hasBody) setOpen((o) => !o); }}
        className={cn("flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-sm transition-colors", hasBody && "cursor-pointer hover:bg-surface-hover")}
      >
        {!done ? (
          <Loader2 className="size-4 shrink-0 animate-spin text-warning" />
        ) : failed ? (
          <CircleAlert className="size-4 shrink-0 text-destructive" />
        ) : (
          <Terminal className="size-4 shrink-0 text-add" />
        )}
        <span className={cn("shrink-0", !done ? "text-warning" : failed ? "text-destructive" : "text-foreground/90")}>
          {done ? "Read shell output" : "Reading shell output"}
        </span>
        {bashId && <span className="rounded bg-well px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">{bashId}</span>}
        {hasBody && <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform", open && "rotate-90")} />}
      </div>
      {open && hasBody && (
        <pre className={cn("mb-1 ml-6 mr-1 max-h-72 overflow-auto scrollbar-thin rounded-md bg-well px-2.5 py-2 font-mono text-xs whitespace-pre-wrap select-text", failed && "text-destructive")}>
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

  return (
    <div className="group/tool" data-testid="skill-card">
      <div
        onClick={() => { if (hasBody) setOpen((o) => !o); }}
        className={cn("flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-sm transition-colors", hasBody && "cursor-pointer hover:bg-surface-hover")}
      >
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
          <span className="rounded bg-well px-1.5 py-0.5 font-mono text-xs text-foreground/90">
            /{skillName.replace(/^\//, "")}
          </span>
        )}
        {args && <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{args}</span>}
        {hasBody && <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform", open && "rotate-90")} />}
      </div>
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
    <div className="my-1.5 flex items-center gap-2 rounded-control border border-border-subtle bg-surface-subtle px-3 py-1.5 text-xs" data-testid="schedule-wakeup-card">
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

  return (
    <div className="my-1.5 overflow-hidden rounded-control border border-border-subtle bg-surface-subtle" data-testid="send-message-card">
      <div
        onClick={() => { if (hasBody) setOpen((o) => !o); }}
        className={cn("flex items-center gap-2 px-3 py-1.5 text-xs transition-colors", hasBody && "cursor-pointer hover:bg-surface-hover")}
      >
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
        {hasBody && <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform", !preview && "ml-auto", open && "rotate-90")} />}
      </div>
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
