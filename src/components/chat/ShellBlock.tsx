import { useEffect, useState } from "react";
import { foldShellOutput } from "@terminalx/portable/harnessText";
import type { WorkItem } from "@/lib/transcript";
import { copyText } from "@/lib/clipboard";
import { Check, Copy } from "@/icons";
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
      className="group/shell relative my-2.5 overflow-hidden rounded-xl border border-hairline bg-surface-subtle/75 font-mono text-xs leading-relaxed"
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
            <span className="font-mono text-xs tabular-nums text-destructive" data-testid="shell-exit">
              exit {item.exitCode}
            </span>
          )}
          <button
            type="button"
            aria-label={copied ? "Copied" : "Copy command and output"}
            title={copied ? "Copied" : "Copy command and output"}
            onClick={() => void copyText(shellCopyText(item)).then(() => setCopied(true))}
            className="flex size-5 items-center justify-center rounded-control text-faint opacity-0 transition-[opacity,background-color,color] duration-150 hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 group-hover/shell:opacity-100"
          >
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          </button>
        </div>
      </div>
      {hasOutput && (
        <div className="border-t border-hairline">
          <pre
            {...outputSection}
            className="max-h-[280px] overflow-y-auto overflow-x-auto scrollbar-thin bg-well/60 px-3 py-2.5 whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text"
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
