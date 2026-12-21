import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Cloud,
  Loader2,
  Monitor,
  Search,
  Server,
  ServerOff,
  Settings,
} from "@/icons";
import { cn } from "@/lib/cn";
import { reconnectMachine } from "@/lib/machineConnections";
import type { BotCreateHostOption } from "./botHostOptions";

const SEARCH_THRESHOLD = 4;

function HostIcon({
  option,
  className = "size-4 shrink-0",
}: {
  option: BotCreateHostOption;
  className?: string;
}) {
  if (!option.available) {
    return <ServerOff className={cn(className, "text-destructive/80")} />;
  }
  if (option.kind === "local") return <Monitor className={className} />;
  if (option.kind === "cloud") return <Cloud className={className} />;
  return <Server className={className} />;
}

export function BotHostPicker({
  options,
  selectedKey,
  open,
  disabled = false,
  invalid = false,
  onOpenChange,
  onSelect,
  onManageHosts,
}: {
  options: readonly BotCreateHostOption[];
  selectedKey: string;
  open: boolean;
  disabled?: boolean;
  invalid?: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (key: string) => void;
  onManageHosts?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [reconnectingIds, setReconnectingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [maxHeight, setMaxHeight] = useState<number>(360);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || typeof window === "undefined") return;
    const rect = triggerRef.current.getBoundingClientRect();
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - 16);
    setMaxHeight(Math.max(210, Math.min(spaceBelow, 390)));
  }, [open, options.length]);

  const selected = options.find((opt) => opt.key === selectedKey) ?? options[0]!;
  const searchable = options.length >= SEARCH_THRESHOLD;

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    if (searchable) {
      const id = window.setTimeout(() => searchRef.current?.focus(), 10);
      return () => window.clearTimeout(id);
    }
  }, [open, searchable]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        (opt.note && opt.note.toLowerCase().includes(q)),
    );
  }, [options, query]);

  const readyRows = useMemo(() => filtered.filter((opt) => opt.available), [filtered]);
  const unavailableRows = useMemo(() => filtered.filter((opt) => !opt.available), [filtered]);

  const handleReconnect = (machineId: string) => {
    if (reconnectingIds.has(machineId)) return;
    setReconnectingIds((prev) => new Set(prev).add(machineId));
    void reconnectMachine(machineId).finally(() => {
      setReconnectingIds((prev) => {
        const next = new Set(prev);
        next.delete(machineId);
        return next;
      });
    });
  };

  const hint =
    !selected.available
      ? selected.hint ?? `${selected.label} is unavailable.`
      : selected.status === "sleeping"
        ? "Sleeping — wakes automatically on create."
        : null;

  return (
    <div className="relative flex min-w-0 flex-col gap-1.5">
      <span className="text-xs font-medium text-muted-foreground">Host</span>
      <button
        ref={triggerRef}
        type="button"
        data-new-bot-trigger
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
        aria-invalid={invalid || undefined}
        className={cn(
          "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-well/50 px-3 text-left text-sm text-foreground outline-none transition-colors hover:border-hairline-strong focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60",
          invalid
            ? "border-destructive ring-2 ring-destructive/20"
            : open
              ? "border-ring/70 ring-2 ring-ring/20"
              : "border-hairline-strong",
        )}
        data-testid="new-bot-host-trigger"
      >
        <HostIcon option={selected} className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate" title={selected.label}>
          {selected.label}
        </span>
        {open ? (
          <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        )}
      </button>

      {hint && (
        <p
          role={invalid || !selected.available ? "alert" : undefined}
          className={cn(
            "text-2xs leading-snug",
            invalid || !selected.available ? "text-destructive" : "text-muted-foreground",
          )}
          data-testid="new-bot-host-hint"
        >
          {hint}
        </p>
      )}

      {open && (
        <div
          data-new-bot-popover
          className="absolute left-0 top-[calc(100%+6px)] z-40 flex w-[min(22rem,calc(100vw-2rem))] flex-col rounded-xl border border-hairline-strong bg-popover shadow-elevated"
          data-testid="new-bot-host-menu"
        >
          {searchable && (
            <div className="shrink-0 border-b border-hairline p-2">
              <label className="flex h-8 items-center gap-2 rounded-lg border border-hairline bg-well px-2.5 text-xs focus-within:border-ring/50">
                <Search className="size-3.5 shrink-0 text-faint" />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search hosts…"
                  aria-label="Search hosts"
                  spellCheck={false}
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
                  data-testid="new-bot-host-search"
                />
              </label>
            </div>
          )}

          <div
            role="listbox"
            aria-label="Host"
            style={{
              maxHeight: `${Math.max(100, maxHeight - (searchable ? 52 : 0) - (onManageHosts ? 56 : 0))}px`,
            }}
            className="flex flex-col gap-0.5 overflow-y-auto p-1.5 scrollbar-thin"
          >
            {filtered.length === 0 ? (
              <p className="px-2.5 py-3 text-center text-xs text-faint">No matching hosts</p>
            ) : (
              <>
                {readyRows.map((item) => {
                  const active = item.key === selected.key;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="option"
                      aria-selected={active}
                      title={item.hint ?? item.label}
                      onClick={() => {
                        onSelect(item.key);
                        onOpenChange(false);
                      }}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                        active
                          ? "bg-selected text-foreground"
                          : "text-foreground/90 hover:bg-surface-hover hover:text-foreground",
                      )}
                      data-testid="new-bot-host-option"
                      data-host-key={item.key}
                    >
                      <HostIcon option={item} className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1">
                        <span
                          className={cn(
                            "block truncate text-sm leading-tight",
                            active && "font-medium",
                          )}
                        >
                          {item.label}
                        </span>
                        {item.note && (
                          <span className="mt-0.5 block truncate text-2xs leading-tight text-faint">
                            {item.note}
                          </span>
                        )}
                      </span>
                      {active && <Check className="size-3.5 shrink-0 text-foreground" />}
                    </button>
                  );
                })}

                {unavailableRows.length > 0 && (
                  <>
                    {readyRows.length > 0 && (
                      <p className="mt-1 px-2.5 pb-0.5 pt-1 text-2xs font-medium uppercase tracking-[.06em] text-faint">
                        Unavailable
                      </p>
                    )}
                    {unavailableRows.map((item) => {
                      const reconnecting = Boolean(item.machineId && reconnectingIds.has(item.machineId));
                      return (
                        <div
                          key={item.key}
                          title={item.hint ?? item.label}
                          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left opacity-80"
                          data-testid="new-bot-host-unavailable"
                          data-host-key={item.key}
                        >
                          <HostIcon option={item} className="size-4 shrink-0" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm leading-tight text-muted-foreground">
                              {item.label}
                            </span>
                            {item.note && (
                              <span className="mt-0.5 block truncate text-2xs leading-tight text-faint">
                                {reconnecting ? "Reconnecting…" : item.note}
                              </span>
                            )}
                          </span>
                          {item.machineId && (
                            <button
                              type="button"
                              disabled={reconnecting}
                              onClick={(event) => {
                                event.stopPropagation();
                                handleReconnect(item.machineId!);
                              }}
                              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-hairline-strong bg-well px-2 text-2xs font-medium text-foreground transition-colors hover:bg-surface-hover disabled:opacity-60"
                              data-testid="new-bot-host-reconnect"
                            >
                              {reconnecting && <Loader2 className="size-3 animate-spin" />}
                              <span>{reconnecting ? "Reconnecting" : "Reconnect"}</span>
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </>
                )}
              </>
            )}
          </div>

          {onManageHosts && (
            <div className="shrink-0 border-t border-hairline p-1.5">
              <button
                type="button"
                onClick={() => {
                  onOpenChange(false);
                  onManageHosts();
                }}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-colors hover:bg-surface-hover"
                data-testid="new-bot-manage-hosts"
              >
                <Settings className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">Manage hosts</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
