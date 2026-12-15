import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  AlertCircle,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Globe,
  Send,
  Terminal,
  Trash2,
  TriangleAlert,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { WithTooltip } from "@/components/ui/tooltip";
import type { BrowserConsoleEntry } from "@/lib/browser";
import {
  buildConsoleJsonExport,
  buildNetworkHarExport,
  formatConsoleEntriesForChat,
  formatConsoleEntryForCopy,
} from "@/lib/browserInput";
import { cn } from "@/lib/cn";

export type ConsoleFilter = "all" | "errors" | "network";

export interface BrowserConsoleDrawerProps {
  entries: readonly BrowserConsoleEntry[];
  pageUrl?: string;
  onClear: () => void;
  onSendToChat: (entries: readonly BrowserConsoleEntry[]) => void;
  onClose: () => void;
}

const MIN_DRAWER_HEIGHT = 112;
const MAX_DRAWER_HEIGHT = 360;
const DEFAULT_DRAWER_HEIGHT = 176;
const RESIZE_KEY_STEP = 24;
const SCROLL_PIN_THRESHOLD_PX = 24;

function isErrorEntry(entry: BrowserConsoleEntry): boolean {
  return entry.level === "error" || entry.kind === "exception";
}

function isIssueEntry(entry: BrowserConsoleEntry): boolean {
  return entry.level === "error" || entry.level === "warning" || entry.kind === "exception";
}

function isLongMessage(text: string): boolean {
  if (!text) return false;
  if (text.length > 260) return true;
  let breaks = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      breaks += 1;
      if (breaks >= 3) return true;
    }
  }
  return false;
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

function statusBadgeTone(status: number | null | undefined, isErr: boolean): string {
  if (isErr || status === 0 || (status != null && status >= 500)) {
    return "bg-destructive/15 text-destructive";
  }
  if (status != null && status >= 400) {
    return "bg-warning/15 text-warning";
  }
  if (status != null && status >= 200 && status < 400) {
    return "bg-add/15 text-add";
  }
  return "bg-veil text-foreground";
}

function triggerFileDownload(filename: string, content: string, mimeType: string) {
  if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return;
  }
  const blob = new Blob([content], { type: mimeType });
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 1000);
}

/**
 * Collapsible & resizable bottom Console & Network drawer for BrowserView.
 * Displays live console messages, uncaught exceptions, and network requests
 * with filtering, scroll-lock, per-entry copy, JSON/HAR export, and send-to-chat.
 */
export function BrowserConsoleDrawer({
  entries,
  pageUrl = "",
  onClear,
  onSendToChat,
  onClose,
}: BrowserConsoleDrawerProps) {
  const [filter, setFilter] = useState<ConsoleFilter>("all");
  const [height, setHeight] = useState(DEFAULT_DRAWER_HEIGHT);
  const [scrollLocked, setScrollLocked] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copiedBundle, setCopiedBundle] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const dragRef = useRef<{ startY: number; startHeight: number } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const bundleTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      if (bundleTimerRef.current != null) window.clearTimeout(bundleTimerRef.current);
    };
  }, []);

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

  const sendLabel = useMemo(() => {
    if (sendableEntries.some(isIssueEntry)) return "Send errors to chat";
    if (filter === "network") return "Send network to chat";
    return "Send logs to chat";
  }, [filter, sendableEntries]);

  // Auto-scroll to newest entry unless the user scrolled up to read history.
  useEffect(() => {
    if (scrollLocked) return;
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [filtered.length, scrollLocked]);

  // Clear scroll-lock when drawer is emptied or filter switches to empty.
  useEffect(() => {
    if (filtered.length === 0) setScrollLocked(false);
  }, [filtered.length]);

  const onListScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distanceFromBottom <= SCROLL_PIN_THRESHOLD_PX;
    setScrollLocked(!atBottom);
  };

  const jumpToLatest = () => {
    setScrollLocked(false);
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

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

  const onResizeKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setHeight((h) => Math.min(MAX_DRAWER_HEIGHT, h + RESIZE_KEY_STEP));
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setHeight((h) => Math.max(MIN_DRAWER_HEIGHT, h - RESIZE_KEY_STEP));
    } else if (e.key === "Home") {
      e.preventDefault();
      setHeight(MIN_DRAWER_HEIGHT);
    } else if (e.key === "End") {
      e.preventDefault();
      setHeight(MAX_DRAWER_HEIGHT);
    }
  };

  const handleCopyEntry = async (key: string, entry: BrowserConsoleEntry) => {
    try {
      await navigator.clipboard?.writeText(formatConsoleEntryForCopy(entry));
      setCopiedKey(key);
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1400);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  const handleCopyDebugBundle = async () => {
    const payload = formatConsoleEntriesForChat(filtered.length ? filtered : entries, pageUrl);
    if (!payload) return;
    try {
      await navigator.clipboard?.writeText(payload);
      setCopiedBundle(true);
      if (bundleTimerRef.current != null) window.clearTimeout(bundleTimerRef.current);
      bundleTimerRef.current = window.setTimeout(() => setCopiedBundle(false), 1400);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleExportJson = () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const json = buildConsoleJsonExport(filtered.length ? filtered : entries, pageUrl);
    triggerFileDownload(`browser-console-${stamp}.json`, json, "application/json");
  };

  const handleExportHar = () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const har = buildNetworkHarExport(entries, pageUrl);
    triggerFileDownload(`browser-network-${stamp}.har`, har, "application/json");
  };

  const toggleExpanded = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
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
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label="Resize console drawer"
        aria-valuemin={MIN_DRAWER_HEIGHT}
        aria-valuemax={MAX_DRAWER_HEIGHT}
        aria-valuenow={height}
        onPointerDown={onResizePointerDown}
        onPointerMove={onResizePointerMove}
        onPointerUp={onResizePointerUp}
        onPointerCancel={onResizePointerUp}
        onKeyDown={onResizeKeyDown}
        className="h-1.5 shrink-0 cursor-row-resize bg-transparent transition-colors outline-none hover:bg-accent/30 focus-visible:bg-accent/40"
      />

      {/* Drawer header — responsive container query keeps 320px panes free of horizontal overflow */}
      <div className="@container/console-header flex h-8 shrink-0 items-center gap-1 border-b border-hairline px-2 @[420px]/console-header:gap-1.5 @[420px]/console-header:px-2.5">
        <div className="hidden items-center gap-1.5 text-2xs font-medium text-foreground @[520px]/console-header:flex">
          <Terminal className="size-3.5 text-muted-foreground" aria-hidden />
          <span>Console</span>
        </div>

        <div
          role="tablist"
          aria-label="Console filters"
          className="flex min-w-0 shrink items-center gap-0.5 rounded-full bg-well p-0.5 shadow-hairline"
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
                "flex h-5 shrink-0 items-center gap-1 rounded-full px-1.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring @[400px]/console-header:px-2",
                filter === item.id
                  ? "bg-selected text-foreground shadow-hairline"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span>{item.label}</span>
              {item.count > 0 && (
                <span className="font-mono text-3xs text-muted-foreground tabular-nums">{item.count}</span>
              )}
            </button>
          ))}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-0.5 @[420px]/console-header:gap-1">
          <WithTooltip label={sendLabel}>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              aria-label={sendLabel}
              disabled={sendableEntries.length === 0}
              data-testid="browser-console-send-chat"
              onClick={() => onSendToChat(sendableEntries)}
              className="h-6 gap-1 rounded-full px-1.5 text-2xs @[420px]/console-header:px-2"
            >
              <Send className="size-3 shrink-0" />
              <span className="hidden @[440px]/console-header:inline">{sendLabel}</span>
            </Button>
          </WithTooltip>

          <DropdownMenu>
            <WithTooltip label={copiedBundle ? "Copied debug bundle" : "Export console & network log"}>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Export console and network log"
                  data-testid="browser-console-export"
                  disabled={entries.length === 0}
                >
                  {copiedBundle ? <Check className="size-3.5 text-success" /> : <Download className="size-3.5" />}
                </Button>
              </DropdownMenuTrigger>
            </WithTooltip>
            <DropdownMenuContent align="end" className="min-w-44" data-testid="browser-console-export-menu">
              <DropdownMenuItem
                data-testid="browser-console-copy-bundle"
                onSelect={() => void handleCopyDebugBundle()}
              >
                <Copy /> Copy debug bundle
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-testid="browser-console-export-json"
                onSelect={handleExportJson}
              >
                <Download /> Export JSON
              </DropdownMenuItem>
              <DropdownMenuItem
                data-testid="browser-console-export-har"
                disabled={counts.network === 0}
                onSelect={handleExportHar}
              >
                <Download /> Export HAR ({counts.network})
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <WithTooltip label="Clear console">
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
          </WithTooltip>
          <WithTooltip label="Close console">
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
          </WithTooltip>
        </div>
      </div>

      {/* Entries list */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={listRef}
          onScroll={onListScroll}
          data-testid="browser-console-list"
          className="min-h-0 flex-1 overflow-y-auto scrollbar-thin bg-well/40 font-mono text-2xs"
        >
          {filtered.length === 0 ? (
            <div className="flex h-full items-center justify-center px-3 text-xs font-sans text-muted-foreground">
              {entries.length === 0
                ? "No console or network events recorded yet."
                : "No entries match the current filter."}
            </div>
          ) : (
            <ul className="divide-y divide-hairline">
              {filtered.map((entry, idx) => {
                const entryKey = entry.id != null ? `entry-${entry.id}` : `${entry.timestamp}-${idx}`;
                const isErr = isErrorEntry(entry);
                const isWarn = !isErr && entry.level === "warning";
                const loc = entry.url
                  ? entry.line != null
                    ? `${entry.url}:${entry.line}`
                    : entry.url
                  : null;
                const message = entry.text || entry.errorText || "(empty message)";
                const collapsible = isLongMessage(message);
                const expanded = expandedKeys.has(entryKey);
                const copied = copiedKey === entryKey;

                return (
                  <li
                    key={entryKey}
                    data-testid="browser-console-entry"
                    className={cn(
                      "group flex items-start gap-2 px-2.5 py-1.5 leading-snug",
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
                        <Terminal className="size-3 text-muted-foreground" />
                      )}
                    </span>

                    <div className="min-w-0 flex-1 break-words">
                      <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                        {entry.kind === "network" && (entry.method || entry.status != null) && (
                          <span
                            data-testid="browser-console-status-badge"
                            className={cn(
                              "inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-3xs font-semibold tabular-nums",
                              statusBadgeTone(entry.status, isErr),
                            )}
                          >
                            {entry.method ? entry.method.toUpperCase() : "REQ"}
                            {entry.status != null ? ` ${entry.status}` : ""}
                          </span>
                        )}
                        {entry.kind === "network" && entry.resourceType && (
                          <span className="shrink-0 text-3xs text-muted-foreground">
                            {entry.resourceType}
                          </span>
                        )}
                        {entry.kind === "network" && entry.durationMs != null && Number.isFinite(entry.durationMs) && (
                          <span
                            data-testid="browser-console-duration"
                            className="shrink-0 text-3xs text-muted-foreground tabular-nums"
                          >
                            {Math.round(entry.durationMs)}ms
                          </span>
                        )}
                        <span
                          className={cn(
                            "whitespace-pre-wrap",
                            collapsible && !expanded && "line-clamp-3",
                          )}
                        >
                          {message}
                        </span>
                        {loc && (
                          <span
                            className="truncate text-3xs text-muted-foreground"
                            title={loc}
                          >
                            {loc}
                          </span>
                        )}
                      </div>
                      {collapsible && (
                        <button
                          type="button"
                          data-testid="browser-console-expand-entry"
                          onClick={() => toggleExpanded(entryKey)}
                          className="mt-0.5 inline-flex items-center gap-0.5 font-sans text-3xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:underline"
                        >
                          {expanded ? (
                            <>
                              <ChevronUp className="size-3" />
                              Show less
                            </>
                          ) : (
                            <>
                              <ChevronDown className="size-3" />
                              Show more
                            </>
                          )}
                        </button>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        aria-label={copied ? "Copied entry" : "Copy entry"}
                        data-testid="browser-console-copy-entry"
                        onClick={() => void handleCopyEntry(entryKey, entry)}
                        className={cn(
                          "grid size-5 place-items-center rounded text-muted-foreground outline-none transition-opacity hover:bg-veil-raised hover:text-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                          copied ? "opacity-100 text-success" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
                        )}
                      >
                        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
                      </button>
                      {entry.timestamp > 0 && (
                        <span className="shrink-0 text-3xs text-muted-foreground tabular-nums">
                          {formatTime(entry.timestamp)}
                        </span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {scrollLocked && filtered.length > 0 && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="browser-console-jump-latest"
            onClick={jumpToLatest}
            className="absolute right-3 bottom-2 z-10 h-6 gap-1 rounded-full px-2 text-2xs shadow-card"
          >
            <ArrowDown className="size-3" />
            <span>Jump to latest</span>
          </Button>
        )}
      </div>
    </section>
  );
}
