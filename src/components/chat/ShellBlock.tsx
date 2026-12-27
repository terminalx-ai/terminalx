import { useEffect, useState } from "react";
import { foldShellOutput } from "@terminalx/portable/harnessText";
import type { WorkItem } from "@/lib/transcript";
import { copyText } from "@/lib/clipboard";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { CopySwap } from "@/components/ui/CopySwap";
import { LinkedText } from "./LinkedText";
import { useDisclosure, useSearchSection } from "./disclosures";
import { formatPromptPath } from "./tools/shellSummary";

type Shell = Extract<WorkItem, { kind: "shell" }>;

/** Disclosure name of a shell block's long output; chat search opens it to show a match inside. */
export function shellOutputDisclosure(key: string): string {
  return `shell:${key}`;
}

/** What Copy puts on the clipboard: the command as typed at a prompt, then what it printed. */
export function shellCopyText(item: Shell): string {
  return [item.command !== undefined ? `$ ${item.command}` : "", item.stdout, item.stderr].filter(Boolean).join("\n");
}

/**
 * A command the reader ran through Claude Code's `!` (#1294), drawn as a sleek
 * bordered leaf card: monospace `~/.../repo $ command` header bar, hairline
 * divider, and bounded scrollable output with stderr in red.
 */
export function ShellBlock({ item, linkContext }: { item: Shell; linkContext?: { sessionId: string; cwd: string } }) {
  const [open, setOpen] = useDisclosure(shellOutputDisclosure(item.key));
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);
  const commandSection = useSearchSection(`${item.key}:command`);
  const outputSection = useSearchSection(`${item.key}:output`);
  const stdout = foldShellOutput(item.stdout);
  const stderr = foldShellOutput(item.stderr);
  const folded = stdout.folded || stderr.folded;
  const failed = item.exitCode !== undefined && item.exitCode !== 0;
  const hasOutput = Boolean(item.stdout || item.stderr);
  const promptPath = formatPromptPath(linkContext?.cwd);

  return (
    <div
      className="group/shell relative my-2.5 overflow-hidden rounded-xl font-mono hairline text-xs leading-relaxed"
      data-testid="shell-block"
    >
      <div className="flex items-start gap-2 px-3 py-2 select-text">
        <div className="min-w-0 flex-1 whitespace-pre-wrap break-all sm:break-words">
          {item.author && (
            <span className="block font-sans text-faint" data-user-id={item.author.userId}>
              {item.author.displayName} ran
            </span>
          )}
          {item.command !== undefined && (
            <span>
              <span className="text-faint select-none">{promptPath ? `${promptPath} $ ` : "$ "}</span>
              <span {...commandSection} className="text-foreground/90">
                <LinkedText text={item.command} context={linkContext} />
              </span>
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5 pl-1">
          {failed && (
            <span className="font-sans text-xs tabular-nums text-destructive" data-testid="shell-exit">
              Exited with code {item.exitCode}
            </span>
          )}
          <WithTooltip label={copied ? "Copied" : "Copy command and output"}><Button
            variant="ghost"
            size="icon-xs"
            aria-label={copied ? "Copied" : "Copy command and output"}
            onClick={() => void copyText(shellCopyText(item)).then(() => setCopied(true))}
            className="opacity-0 group-hover/shell:opacity-100 focus-visible:opacity-100 data-[copied=true]:opacity-100"
            data-copied={copied}
          >
            <CopySwap copied={copied} />
          </Button></WithTooltip>
        </div>
      </div>
      {hasOutput && (
        <div className="border-t border-hairline">
          <pre
            {...outputSection}
            className="max-h-[280px] overflow-y-auto overflow-x-auto scrollbar-thin px-3 py-2.5 whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text"
          >
            {item.stdout && (
              <span className="block" data-testid="shell-stdout">
                <LinkedText text={open ? item.stdout : stdout.shown} context={linkContext} />
              </span>
            )}
            {item.stderr && (
              <span className="block text-destructive" data-testid="shell-stderr">
                <LinkedText text={open ? item.stderr : stderr.shown} context={linkContext} />
              </span>
            )}
          </pre>
        </div>
      )}
      {folded && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="w-full border-t border-hairline px-3 py-1.5 text-left font-sans text-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        >
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}
