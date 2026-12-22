import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy } from "@/icons";
import { Button } from "@/components/ui/button";
import { copyText as writeClipboardText } from "@/lib/clipboard";
import { cloudStartEventLabel } from "@/lib/cloudStartProgress";
import type { CloudWorkspaceOperation, CloudWorkspaceStartProgress } from "@/lib/api";

function formatTimestamp(occurredAt: unknown): string | null {
  if (occurredAt == null || occurredAt === "") return null;
  const date = new Date(occurredAt as string | number);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString();
}

export function CloudStartLog({ logs, events, connected }: { logs?: CloudWorkspaceOperation["logs"]; events?: CloudWorkspaceStartProgress["events"]; connected: boolean }) {
  const history = useMemo(
    () =>
      events?.flatMap((event) => {
        const label = cloudStartEventLabel(event);
        return label ? [{ ...event, label }] : [];
      }) ?? [],
    [events],
  );
  const listRef = useRef<HTMLOListElement | null>(null);
  const stickToBottom = useRef(true);
  const [copied, setCopied] = useState(false);

  const count = logs?.length ? logs.length : history.length;

  useEffect(() => {
    const node = listRef.current;
    if (node && stickToBottom.current) {
      node.scrollTop = node.scrollHeight;
    }
  }, [count, logs, history]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copyText = useMemo(() => {
    if (logs?.length) {
      return logs
        .map(({ occurredAt, content, source }) => {
          const ts = formatTimestamp(occurredAt);
          return `${ts ? `${ts} ` : ""}${source ? `${source} ` : ""}${content}`;
        })
        .join("\n");
    }
    if (history.length) {
      return history
        .map(({ occurredAt, label }) => {
          const ts = formatTimestamp(occurredAt);
          return `${ts ? `${ts} ` : ""}${label}`;
        })
        .join("\n");
    }
    return "";
  }, [logs, history]);

  const handleScroll = () => {
    const node = listRef.current;
    if (!node) return;
    stickToBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 24;
  };

  const handleCopy = () => {
    if (!copyText) return;
    void writeClipboardText(copyText).then(
      () => setCopied(true),
      () => undefined,
    );
  };

  return (
    <section aria-label="Start log" data-testid="cloud-start-log" className="shrink-0 border-t border-hairline px-4 py-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium">Start log</h3>
        {copyText && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={handleCopy}
            aria-label="Copy start logs"
            data-testid="cloud-start-log-copy"
          >
            {copied ? <Check className="size-3 text-add" /> : <Copy className="size-3" />}
            {copied ? "Copied" : "Copy logs"}
          </Button>
        )}
      </div>
      {logs?.length ? (
        <ol
          ref={listRef}
          onScroll={handleScroll}
          aria-live="polite"
          className="mt-1 max-h-28 overflow-auto font-mono text-2xs text-muted-foreground"
        >
          {logs.map(({ occurredAt, content, source }, index) => {
            const ts = formatTimestamp(occurredAt);
            return (
              <li key={`${occurredAt}:${index}`} className="whitespace-pre-wrap wrap-anywhere">
                <span className="text-faint">{ts ? `${ts} ` : ""}{source} </span>{content}
              </li>
            );
          })}
        </ol>
      ) : history.length ? (
        <ol
          ref={listRef}
          onScroll={handleScroll}
          aria-live="polite"
          className="mt-1 max-h-28 overflow-auto text-2xs text-muted-foreground"
        >
          {history.map(({ id, occurredAt, label }) => {
            const ts = formatTimestamp(occurredAt);
            return (
              <li key={id}><span className="text-faint">{ts ? `${ts} ` : ""}</span>{label}</li>
            );
          })}
        </ol>
      ) : (
        <p className="mt-1 text-xs text-muted-foreground">{connected ? "Waiting for start log output…" : "Waiting for the workspace runtime…"}</p>
      )}
    </section>
  );
}
