import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "@/icons";
import { Button } from "@/components/ui/button";
import { CopySwap } from "@/components/ui/CopySwap";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import {
  CREATE_NON_ROOT_USER_COMMAND,
  SANDBOX_CLAUDE_SETTINGS_SNIPPET,
  claudeRootSummary,
} from "@/lib/machineListen";
import type { MachineRunsAs } from "@/types/machines";

function CopyCommandRow({ command, label }: { command: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => void (timer.current != null && window.clearTimeout(timer.current)), []);
  const copy = async () => {
    try {
      await copyText(command);
    } catch {
      return;
    }
    setCopied(true);
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="flex min-w-0 items-center gap-1.5 rounded-lg bg-(--control) py-1 ps-2.5 pe-1 font-mono text-code text-foreground">
      <code className="min-w-0 flex-1 truncate" title={command}>
        {command}
      </code>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={copied ? `${label} copied` : `Copy ${label}`}
        onClick={() => void copy()}
      >
        <CopySwap copied={copied} />
      </Button>
    </div>
  );
}

/**
 * Extract a valid single-token SSH host/alias for the `dev@<host>` example.
 * Falls back to `"your-server"` when the input is empty, starts with `-`, or
 * contains whitespace (such as local or display names like "This Mac").
 */
export function sshExampleHost(host?: string | null): string {
  const trimmed = host?.trim() ?? "";
  if (!trimmed || /\s/.test(trimmed)) return "your-server";
  const withoutUser = trimmed.includes("@") ? trimmed.slice(trimmed.lastIndexOf("@") + 1) : trimmed;
  const withoutPort = withoutUser.startsWith("[")
    ? withoutUser.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1")
    : withoutUser.replace(/:\d+$/, "");
  if (!withoutPort || /\s/.test(withoutPort) || withoutPort.startsWith("-")) return "your-server";
  return withoutPort;
}

/**
 * Compact upfront notice explaining that Claude Code refuses Full access as root,
 * with a collapsible, copyable setup snippet for creating a non-root user and
 * the disposable-sandbox `IS_SANDBOX=1` opt-in documented in `docs/HEADLESS-SERVER.md`.
 */
export function RootClaudeNotice({
  fallback,
  host,
  compact = false,
  className,
  testId = "root-claude-notice",
}: {
  fallback?: MachineRunsAs["claudeRootFallback"];
  /** Optional SSH host, alias, or target shown in the reconnect example (`dev@<host>`). */
  host?: string | null;
  compact?: boolean;
  className?: string;
  testId?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  if (fallback === "allowed") return null;
  const targetHost = sshExampleHost(host);

  return (
    <div
      role="note"
      data-testid={testId}
      data-tone="attention"
      className={cn(
        "tx-notice grid gap-2 rounded-xl text-support text-muted-foreground",
        compact ? "px-3 py-2.5" : "px-3.5 py-3",
        className,
      )}
    >
      <p className="text-foreground">{claudeRootSummary(fallback)}</p>
      <div>
        <button
          type="button"
          aria-expanded={expanded}
          data-testid={`${testId}-toggle`}
          onClick={() => setExpanded((open) => !open)}
          className="inline-flex items-center gap-1 text-body font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45"
        >
          {expanded ? <ChevronDown className="size-3.5 shrink-0" aria-hidden /> : <ChevronRight className="size-3.5 shrink-0" aria-hidden />}
          <span>How to use Full access</span>
        </button>
      </div>
      {expanded && (
        <div className="grid gap-2.5 pt-0.5" data-testid={`${testId}-guide`}>
          <div className="grid gap-1">
            <p className="text-foreground">Create a non-root user on the server (recommended):</p>
            <CopyCommandRow command={CREATE_NON_ROOT_USER_COMMAND} label="non-root user command" />
            <p className="text-support text-muted-foreground">
              Then connect as <code className="font-mono text-foreground">dev@{targetHost}</code>. Add <code className="font-mono text-foreground">usermod -aG sudo dev</code> if agents need sudo.
            </p>
          </div>
          <div className="grid gap-1">
            <p className="text-foreground">Disposable sandbox VM only:</p>
            <CopyCommandRow command={SANDBOX_CLAUDE_SETTINGS_SNIPPET} label="Claude sandbox setting" />
            <p className="text-support text-muted-foreground">
              Put this in <code className="font-mono text-foreground">~/.claude/settings.json</code> on the server. TerminalX never sets this for you.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
