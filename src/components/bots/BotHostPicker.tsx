import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Cloud,
  Monitor,
  Search,
  Server,
  ServerOff,
  Settings,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { cn } from "@/lib/cn";
import { reconnectMachine } from "@/lib/machineConnections";
import { filterBotHostOptions, type BotHostOption } from "./botHostOptions";

function HostIcon({ option, className = "size-4 shrink-0" }: { option: BotHostOption; className?: string }) {
  if (option.unavailable) return <ServerOff className={cn(className, "text-destructive")} />;
  if (option.kind === "local") return <Monitor className={cn(className, "text-muted-foreground")} />;
  if (option.kind === "cloud") return <Cloud className={cn(className, "text-muted-foreground")} />;
  return <Server className={cn(className, "text-muted-foreground")} />;
}

export function BotHostPicker({
  open,
  onOpenChange,
  options,
  selectedKey,
  onSelect,
  onManageHosts,
  errorText,
  disabled = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  options: readonly BotHostOption[];
  selectedKey: string;
  onSelect: (key: string) => void;
  onManageHosts?: () => void;
  errorText?: string | null;
  disabled?: boolean;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [reconnectingIds, setReconnectingIds] = useState<ReadonlySet<string>>(new Set());
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null);

  const selected = options.find((opt) => opt.key === selectedKey) ?? options[0]!;
  const filtered = useMemo(() => filterBotHostOptions(options, query), [options, query]);
  const readyOptions = useMemo(() => filtered.filter((opt) => opt.group === "ready"), [filtered]);
  const unavailableOptions = useMemo(() => filtered.filter((opt) => opt.group === "unavailable"), [filtered]);
  const showSearch = options.length > 3;

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    if (showSearch) {
      const id = window.setTimeout(() => searchRef.current?.focus(), 10);
      return () => window.clearTimeout(id);
    }
  }, [open, showSearch]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const update = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const pad = 12;
      const width = Math.min(Math.max(rect.width, 280), vw - pad * 2);
      const left = Math.max(pad, Math.min(rect.left, vw - width - pad));
      const top = rect.bottom + 6;
      const maxHeight = Math.max(180, vh - top - pad);
      setPos({ top, left, width, maxHeight });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open]);

  const handleReconnect = (machineId: string) => {
    setReconnectingIds((prev) => new Set(prev).add(machineId));
    void reconnectMachine(machineId)
      .catch(() => {})
      .finally(() => {
        setReconnectingIds((prev) => {
          const next = new Set(prev);
          next.delete(machineId);
          return next;
        });
      });
  };

  const renderRow = (item: BotHostOption) => {
    const active = item.key === selected.key;
    const isReconnecting = Boolean(item.machineId && reconnectingIds.has(item.machineId));
    const canReconnect = Boolean(item.unavailable && item.machineId);

    return (
      <div
        key={item.key}
        className={cn(
          "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors",
          active ? "bg-selected font-medium text-foreground" : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
          item.unavailable && !canReconnect && "opacity-70",
        )}
      >
        <button
          type="button"
          onClick={() => {
            if (canReconnect && !isReconnecting) {
              handleReconnect(item.machineId!);
              return;
            }
            onSelect(item.key);
            onOpenChange(false);
          }}
          data-testid={`new-bot-host-option-${item.key}`}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left outline-none"
        >
          <HostIcon option={item} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm text-foreground">{item.label}</span>
            {item.detail && (
              <span className={cn("block truncate text-2xs", item.unavailable ? "text-destructive/90" : "text-faint")}>
                {isReconnecting ? "Reconnecting…" : item.detail}
              </span>
            )}
          </span>
        </button>

        {canReconnect ? (
          <button
            type="button"
            disabled={isReconnecting}
            onClick={(event) => {
              event.stopPropagation();
              handleReconnect(item.machineId!);
            }}
            data-testid={`new-bot-host-reconnect-${item.machineId}`}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-hairline-strong bg-well px-2 py-0.5 text-2xs font-medium text-foreground transition-colors hover:bg-surface-hover disabled:opacity-60"
          >
            {isReconnecting && <ProcessingMark size={12} tone="current" decorative />}
            <span>{isReconnecting ? "Reconnecting" : "Reconnect"}</span>
          </button>
        ) : active ? (
          <Check className="size-3.5 shrink-0 text-foreground" />
        ) : null}
      </div>
    );
  };

  const popover =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            data-new-bot-popover="host"
            data-testid="new-bot-host-menu"
            style={
              pos
                ? { top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }
                : { top: 0, left: 0, visibility: "hidden" }
            }
            className="pointer-events-auto fixed z-(--z-menu) flex flex-col overflow-hidden rounded-xl border border-hairline-strong bg-popover shadow-elevated"
          >
            {showSearch && (
              <div className="border-b border-hairline p-2">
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
                  />
                </label>
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-y-auto p-1.5 scrollbar-thin">
              {readyOptions.length === 0 && unavailableOptions.length === 0 ? (
                <p className="px-2.5 py-3 text-center text-xs text-faint">No matching hosts</p>
              ) : (
                <>
                  {readyOptions.length > 0 && (
                    <div className="flex flex-col gap-0.5">
                      {readyOptions.map(renderRow)}
                    </div>
                  )}
                  {unavailableOptions.length > 0 && (
                    <div className={cn("flex flex-col gap-0.5", readyOptions.length > 0 && "mt-1.5 border-t border-hairline pt-1.5")}>
                      <p className="px-2.5 py-1 text-2xs font-medium uppercase tracking-[.06em] text-faint">
                        Unavailable
                      </p>
                      {unavailableOptions.map(renderRow)}
                    </div>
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
                  data-testid="new-bot-manage-hosts"
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-colors hover:bg-surface-hover"
                >
                  <Settings className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">Manage hosts</span>
                </button>
              </div>
            )}
          </div>,
          document.body,
        )
      : null;

  return (
    <div className="relative flex flex-col gap-1.5">
      <span className="text-xs font-medium text-muted-foreground">Host</span>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        data-new-bot-trigger
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
        aria-invalid={Boolean(errorText) || undefined}
        className={cn(
          "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-well/50 px-3 text-left text-sm text-foreground outline-none transition-colors hover:border-hairline-strong focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60",
          errorText
            ? "border-destructive ring-2 ring-destructive/20"
            : open
              ? "border-ring/70 ring-2 ring-ring/20"
              : "border-hairline-strong",
        )}
        data-testid="new-bot-host-trigger"
      >
        <HostIcon option={selected} />
        <span className="min-w-0 flex-1 truncate">{selected.label}</span>
        {open ? (
          <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        )}
      </button>
      {errorText ? (
        <p role="alert" data-testid="new-bot-host-error" className="text-2xs text-destructive">
          {errorText}
        </p>
      ) : selected.unavailable ? (
        <p className="text-2xs text-destructive/90">{selected.unavailable}</p>
      ) : selected.kind !== "local" && selected.detail ? (
        <p className="text-2xs text-muted-foreground">{selected.detail}</p>
      ) : null}
      {popover}
    </div>
  );
}
