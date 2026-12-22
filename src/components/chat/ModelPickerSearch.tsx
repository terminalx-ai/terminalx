import type { RefObject } from "react";
import { Search } from "@/icons";
import type { ModelInfo } from "@/lib/api";

/** Filter models by label, id, or description (case-insensitive, PRO-208). */
export function filterModels(models: readonly ModelInfo[], rawQuery: string): ModelInfo[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [...models];
  return models.filter(
    (m) =>
      m.label.toLowerCase().includes(query) ||
      m.id.toLowerCase().includes(query) ||
      (m.description?.toLowerCase().includes(query) ?? false),
  );
}

/**
 * Pick the next effort level in `efforts`, wrapping back to the first entry.
 * Returns null when fewer than two effort choices exist.
 */
export function nextEffortChoice(
  efforts: readonly string[],
  current: string | null | undefined,
  defaultEffort: string | null | undefined,
): string | null {
  if (efforts.length < 2) return null;
  const active = current ?? defaultEffort ?? efforts[0];
  const index = efforts.indexOf(active);
  return efforts[(index + 1) % efforts.length] ?? null;
}

/**
 * Filter input embedded at the top of the composer's model picker (PRO-208,
 * screens 04.02 & 04.03). Stops printable keydown propagation so Radix menu
 * typeahead does not steal characters while typing a filter query.
 */
export function ModelSearchInput({
  value,
  onChange,
  inputRef,
  shortcutHint,
}: {
  value: string;
  onChange: (next: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  shortcutHint?: string;
}) {
  return (
    <div className="sticky -top-1.5 z-10 bg-popover px-0.5 pb-1.5 pt-0.5" data-testid="model-picker-search-wrap">
      <label className="flex h-8 items-center gap-2 rounded-lg border border-hairline bg-well px-2.5 text-xs focus-within:border-ring/50">
        <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
        <input
          ref={inputRef}
          type="text"
          aria-label="Search models"
          data-testid="model-picker-search"
          value={value}
          placeholder="Search all agents & models…"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape") {
              event.stopPropagation();
            }
          }}
          className="w-full min-w-0 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
        />
        {shortcutHint && !value && (
          <span className="shrink-0 font-mono text-2xs text-faint" aria-hidden>
            {shortcutHint}
          </span>
        )}
      </label>
    </div>
  );
}
