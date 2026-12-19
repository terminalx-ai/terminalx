import { useEffect, useState } from "react";
import { Check, ChevronRight, Copy } from "@/icons";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import type { ChatLinkContext } from "@/lib/chatLinks";
import type { WorkItem } from "@/lib/transcript";
import { useDisclosure, useSearchSection } from "./disclosures";
import { LinkedText } from "./LinkedText";
import { ShellCommandText } from "./Markdown";
import { MessageTime } from "./MessageTime";
import { formatPromptPath } from "./tools/shellSummary";

type CancelledTask = Extract<WorkItem, { kind: "background_task_cancelled" }>;

/** Disclosure name of a cancelled background task's trace card; chat search opens it on match. */
export function cancelledTaskDisclosure(key: string): string {
  return `bg-cancelled:${key}`;
}

/**
 * Persisted timeline row for a background task or shell pane cancelled by the reader.
 * Expands into the same `ShellLeafCard`-style terminal card used for command steps so
 * its command and captured output traces remain inspectable in future reloads.
 */
export function CancelledBackgroundTaskRow({
  item,
  cwd,
  linkContext,
}: {
  item: CancelledTask;
  cwd?: string;
  linkContext?: ChatLinkContext;
}) {
  const [open, setOpen] = useDisclosure(cancelledTaskDisclosure(item.key), false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);

  const headerSection = useSearchSection(item.key);
  const commandSection = useSearchSection(`${item.key}:command`);
  const outputSection = useSearchSection(`${item.key}:output`);
  const promptPath = formatPromptPath(item.cwd ?? cwd);
  const command = item.command?.trim() || "";
  const output = item.output ?? "";
  const copyPayload = [command ? `$ ${command}` : item.label, output.trim() ? output : ""].filter(Boolean).join("\n");

  return (
    <div className="my-2" data-testid={`cancelled-background-task-${item.taskId}`}>
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((was) => !was)}
          aria-expanded={open}
          data-testid={`cancelled-background-task-toggle-${item.taskId}`}
          className="group/cancelled -mx-2 inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        >
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")}
          />
          <StatusPinwheel state="stopped" decorative className="size-3 shrink-0" />
          <span {...headerSection} className="min-w-0 truncate">
            <span className="font-medium text-muted-foreground">Cancelled</span>
            <span aria-hidden className="mx-1 text-faint">·</span>
            <span className="font-mono text-2xs text-foreground/85">{item.label}</span>
          </span>
        </button>
        {item.ts && <MessageTime ts={item.ts} inline />}
      </div>
      {open && (
        <div
          data-testid={`cancelled-background-task-card-${item.taskId}`}
          className="mt-1.5 overflow-hidden rounded-xl border border-hairline bg-surface-subtle/75"
        >
          <div
            data-testid={`cancelled-background-task-command-${item.taskId}`}
            className="flex min-w-0 items-start gap-2 px-3 py-2 font-mono text-xs leading-relaxed select-text"
          >
            <span className="max-w-[35%] shrink-0 truncate text-faint select-none" title={promptPath}>
              {promptPath ? `${promptPath} $ ` : "$ "}
            </span>
            <code
              {...commandSection}
              data-chat-search-tool
              className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere text-foreground/90"
            >
              {command ? <ShellCommandText command={command} context={linkContext} /> : item.label}
            </code>
            <div className="flex shrink-0 items-center gap-1.5 pl-1">
              <span className="font-mono text-xs text-faint" data-testid={`cancelled-background-task-status-${item.taskId}`}>
                cancelled
              </span>
              <button
                type="button"
                aria-label={copied ? "Copied" : "Copy command and output"}
                title={copied ? "Copied" : "Copy command and output"}
                onClick={() => void copyText(copyPayload).then(() => setCopied(true), () => {})}
                disabled={!copyPayload}
                className="flex size-5 items-center justify-center rounded text-faint transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-40"
              >
                {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
              </button>
            </div>
          </div>
          <div className="border-t border-hairline">
            <pre
              data-testid={`cancelled-background-task-output-${item.taskId}`}
              className="max-h-[280px] overflow-y-auto overflow-x-auto scrollbar-thin bg-well/60 px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text"
            >
              {output ? (
                <span {...outputSection} data-chat-search-tool>
                  <LinkedText text={output} context={linkContext} />
                </span>
              ) : (
                <span className="font-sans text-faint">No output captured before cancellation.</span>
              )}
            </pre>
            {item.outputFile && (
              <div className="truncate border-t border-hairline/60 bg-surface-subtle/40 px-3 py-1 font-mono text-2xs text-faint" title={item.outputFile}>
                log: {item.outputFile}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
