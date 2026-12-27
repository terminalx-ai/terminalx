import { useEffect, useRef, useState } from "react";
import { BookmarkPlus, Check, X } from "@/icons";
import { ProjectGlyph } from "@/components/layout/ProjectRail";
import { cn } from "@/lib/cn";
import type { SessionFilterChip } from "@/lib/commandPaletteFilters";

/**
 * Filter chip strip for the command palette's Sessions tab (PRO-197, screen 07.03):
 * All, Needs you · N, Mine, project chips, Working, saved custom filters, and Save filter.
 */
export function SessionFilterChips({
  chips,
  activeChipId,
  query,
  onSelect,
  onSave,
  onRemove,
  onReturnFocus,
}: {
  chips: readonly SessionFilterChip[];
  activeChipId: string;
  query: string;
  onSelect: (chipId: string) => void;
  onSave: (label: string) => void;
  onRemove: (chipId: string) => void;
  onReturnFocus: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [label, setLabel] = useState("");
  const saveInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (saving) saveInputRef.current?.focus();
  }, [saving]);

  const startSave = () => {
    const active = chips.find((chip) => chip.id === activeChipId);
    const suggested = query.trim() || (active && active.id !== "all" ? active.label : "");
    setLabel(suggested);
    setSaving(true);
  };

  const commitSave = () => {
    const trimmed = label.trim();
    if (!trimmed) return;
    onSave(trimmed);
    setSaving(false);
    setLabel("");
    onReturnFocus();
  };

  const cancelSave = () => {
    setSaving(false);
    setLabel("");
    onReturnFocus();
  };

  return (
    <div
      role="toolbar"
      aria-label="Session filters"
      className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-hairline px-3 py-2"
    >
      {chips.map((chip) => {
        const active = chip.id === activeChipId;
        return (
          <span key={chip.id} className="inline-flex items-center">
            <button
              type="button"
              aria-pressed={active}
              onClick={() => {
                onSelect(chip.id);
                onReturnFocus();
              }}
              className={cn(
                "inline-flex h-6 items-center gap-1.5 rounded-[8px] border px-2.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40",
                chip.kind === "saved" && "rounded-r-none border-r-0",
                active
                  ? "border-border bg-selected text-foreground"
                  : "border-hairline bg-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
              )}
            >
              {chip.kind === "project" && chip.project && (
                <ProjectGlyph project={chip.project} size={12} />
              )}
              <span className="max-w-32 truncate">{chip.label}</span>
              {chip.kind === "needs" && chip.count > 0 && (
                <span className="font-mono text-2xs tabular-nums text-accent">· {chip.count}</span>
              )}
            </button>
            {chip.kind === "saved" && (
              <button
                type="button"
                aria-label={`Remove filter ${chip.label}`}
                onClick={() => {
                  onRemove(chip.id);
                  onReturnFocus();
                }}
                className={cn(
                  "inline-flex h-6 items-center rounded-r-full border px-1.5 text-faint outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
                  active
                    ? "border-border bg-selected"
                    : "border-hairline bg-transparent hover:bg-veil-raised",
                )}
              >
                <X className="size-3" aria-hidden />
              </button>
            )}
          </span>
        );
      })}

      {saving ? (
        <form
          className="inline-flex items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            commitSave();
          }}
        >
          <input
            ref={saveInputRef}
            type="text"
            aria-label="Filter name"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancelSave();
              }
            }}
            placeholder="Filter name…"
            className="h-6 w-28 rounded-md border border-border bg-transparent px-2 text-xs text-foreground outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40"
          />
          <button
            type="submit"
            disabled={!label.trim()}
            aria-label="Confirm save filter"
            className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-selected px-2 text-xs text-foreground outline-none disabled:opacity-40"
          >
            <Check className="size-3" aria-hidden />
            Save
          </button>
          <button
            type="button"
            aria-label="Cancel save filter"
            onClick={cancelSave}
            className="inline-flex h-6 items-center rounded-md px-1.5 text-xs text-faint hover:text-foreground"
          >
            <X className="size-3" aria-hidden />
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={startSave}
          className="ml-auto inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs text-faint outline-none hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <BookmarkPlus className="size-3" aria-hidden />
          Save filter
        </button>
      )}
    </div>
  );
}
