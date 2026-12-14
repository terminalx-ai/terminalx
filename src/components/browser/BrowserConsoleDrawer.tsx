import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { AlertCircle, Globe, Send, Terminal, Trash2, TriangleAlert, X } from "@/icons";
import { Button } from "@/components/ui/button";
import type { BrowserConsoleEntry } from "@/lib/browser";
import { cn } from "@/lib/cn";

export type ConsoleFilter = "all" | "errors" | "network";

export interface BrowserConsoleDrawerProps {
  entries: readonly BrowserConsoleEntry[];
  onClear: () => void;
  onSendToChat: (entries: readonly BrowserConsoleEntry[]) => void;
  onClose: () => void;
}

const MIN_DRAWER_HEIGHT = 112;
const MAX_DRAWER_HEIGHT = 360;
const DEFAULT_DRAWER_HEIGHT = 176;

function isErrorEntry(entry: BrowserConsoleEntry): boolean {
  return entry.level === "error" || entry.kind === "exception";
}

function isIssueEntry(entry: BrowserConsoleEntry): boolean {
  return entry.level === "error" || entry.level === "warning" || entry.kind === "exception";
}

function formatTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  try {
    const d = new Date(timestamp);
    return d.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

/**
 * Collapsible & resizable bottom Console & Network drawer for BrowserView.
 * Displays live console messages, uncaught exceptions, and failed network
 * requests with quick filtering, Clear, and one-click "Send errors to chat".
 */
export function BrowserConsoleDrawer({
  entries,
  onClear,
  onSendToChat,
  onClose,
}: BrowserConsoleDrawerProps) {
  const [filter, setFilter] = useState<ConsoleFilter>("all");
  const [height, setHeight] = useState(DEFAULT_DRAWER_HEIGHT);
  const dragRef = useRef<{ startY: number; startHeight: number } | null>(null);

  const counts = useMemo(() => {
    let errors = 0;
    let network = 0;
    for (const entry of entries) {
      if (isErrorEntry(entry)) errors += 1;
      if (entry.kind === "network") network += 1;
    }
    return { all: entries.length, errors, network };
  }, [entries]);

  const filtered = useMemo(() => {
    if (filter === "errors") return entries.filter(isErrorEntry);
    if (filter === "network") return entries.filter((e) => e.kind === "network");
    return entries;
  }, [entries, filter]);

  const sendableEntries = useMemo(() => {
    const issues = filtered.filter(isIssueEntry);
    if (issues.length > 0) return issues;
    const allIssues = entries.filter(isIssueEntry);
    if (allIssues.length > 0) return allIssues;
    return filtered;
  }, [entries, filtered]);

  const onResizePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    dragRef.current = { startY: e.clientY, startHeight: height };
  };

  const onResizePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const next = Math.max(
      MIN_DRAWER_HEIGHT,
      Math.min(MAX_DRAWER_HEIGHT, drag.startHeight + (drag.startY - e.clientY)),
    );
    setHeight(next);
  };

  const onResizePointerUp = () => {
    dragRef.current = null;
  };

  const filters: { id: ConsoleFilter; label: string; count: number }[] = [
    { id: "all", label: "All", count: counts.all },
    { id: "errors", label: "Errors", count: counts.errors },
    { id: "network", label: "Network", count: counts.network },
  ];

  return (
    <section
      aria-label="Console and network"
      data-testid="browser-console-drawer"
      style={{ height }}
      className="flex shrink-0 flex-col border-t border-hairline bg-card"
    >
      {/* Top resize handle */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize console drawer"
        onPointerDown={onResizePointerDown}
        onPointerMove={onResizePointerMove}
        onPointerUp={onResizePointerUp}
        onPointerCancel={onResizePointerUp}
        className="h-1.5 shrink-0 cursor-row-resize bg-transparent transition-colors hover:bg-accent/30"
      />

      {/* Drawer header */}
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-hairline px-2.5">
        <div className="flex items-center gap-1.5 text-2xs font-medium text-foreground">
          <Terminal className="size-3.5 text-muted-foreground" aria-hidden />
          <span className="hidden @[440px]:inline">Console</span>
        </div>

        <div
          role="tablist"
          aria-label="Console filters"
          className="flex items-center gap-0.5 rounded-full bg-well p-0.5 shadow-hairline"
        >
          {filters.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={filter === item.id}
              data-testid={`browser-console-filter-${item.id}`}
              onClick={() => setFilter(item.id)}
              className={cn(
                "flex h-5 items-center gap-1 rounded-full px-2 text-2xs font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                filter === item.id
                  ? "bg-selected text-foreground shadow-hairline"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span>{item.label}</span>
              {item.count > 0 && (
                <span className="font-mono text-3xs text-faint tabular-nums">{item.count}</span>
              )}
            </button>
          ))}
        </div>

        <div className="ml-auto flex items-center gap-1">
          <Button
            type="button"
            variant="secondary"
            size="xs"
            disabled={sendableEntries.length === 0}
            data-testid="browser-console-send-chat"
            onClick={() => onSendToChat(sendableEntries)}
            className="h-6 gap-1 rounded-full px-2 text-2xs"
          >
            <Send className="size-3" />
            <span>Send errors to chat</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Clear console"
            data-testid="browser-console-clear"
            disabled={entries.length === 0}
            onClick={onClear}
          >
            <Trash2 className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close console"
            data-testid="browser-console-close"
            onClick={onClose}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Entries list */}
      <div
        data-testid="browser-console-list"
        className="min-h-0 flex-1 overflow-y-auto scrollbar-thin bg-well/40 font-mono text-2xs"
      >
        {filtered.length === 0 ? (
          <div className="flex h-full items-center justify-center px-3 text-xs font-sans text-faint">
            {entries.length === 0
              ? "No console or network events recorded yet."
              : "No entries match the current filter."}
          </div>
        ) : (
          <ul className="divide-y divide-hairline">
            {filtered.map((entry, idx) => {
              const isErr = isErrorEntry(entry);
              const isWarn = !isErr && entry.level === "warning";
              const loc = entry.url
                ? entry.line != null
                  ? `${entry.url}:${entry.line}`
                  : entry.url
                : null;
              return (
                <li
                  key={`${entry.timestamp}-${idx}`}
                  data-testid="browser-console-entry"
                  className={cn(
                    "flex items-start gap-2 px-2.5 py-1.5 leading-snug",
                    isErr && "bg-destructive/5 text-destructive",
                    isWarn && "bg-warning/5 text-warning",
                    !isErr && !isWarn && "text-foreground",
                  )}
                >
                  <span className="mt-0.5 shrink-0" aria-hidden>
                    {entry.kind === "network" ? (
                      <Globe className="size-3" />
                    ) : isErr ? (
                      <AlertCircle className="size-3" />
                    ) : isWarn ? (
                      <TriangleAlert className="size-3" />
                    ) : (
                      <Terminal className="size-3 text-faint" />
                    )}
                  </span>

                  <div className="min-w-0 flex-1 break-words">
                    {entry.kind === "network" && (entry.method || entry.status != null) && (
                      <span className="mr-1.5 inline-flex items-center gap-1 rounded bg-veil px-1 py-0.5 text-3xs font-semibold tabular-nums">
                        {entry.method ? entry.method.toUpperCase() : "REQ"}
                        {entry.status != null ? ` ${entry.status}` : ""}
                      </span>
                    )}
                    <span className="whitespace-pre-wrap">{entry.text || "(empty message)"}</span>
                    {loc && (
                      <span className="ml-2 text-3xs text-faint" title={loc}>
                        {loc}
                      </span>
                    )}
                  </div>

                  {entry.timestamp > 0 && (
                    <span className="shrink-0 text-3xs text-faint tabular-nums">
                      {formatTime(entry.timestamp)}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
