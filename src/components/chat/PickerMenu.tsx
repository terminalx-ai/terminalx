import { useEffect, useRef } from "react";
import { cn } from "@/lib/cn";

export interface PickerItem {
  id: string;
  label: string;
  detail?: string;
  hint?: string;
  ariaLabel?: string;
  icon?: React.ReactNode;
}

/**
 * The composer's inline list for `/` commands and `@` files. It never takes
 * focus: the textarea keeps it so typing keeps filtering, and every key the
 * list answers to is handled by the composer's own onKeyDown.
 */
export function PickerMenu({
  items,
  highlighted,
  onPick,
  onHover,
  title,
  empty,
  note = null,
  embedded = false,
}: {
  items: PickerItem[];
  highlighted: number;
  onPick: (item: PickerItem) => void;
  onHover: (index: number) => void;
  title: string;
  empty: string;
  /** Why the list is shorter than the reader may expect; said under it. */
  note?: string | null;
  /** Render inside an external popover container (e.g. CaretPopover) instead of absolute-positioning above a composer. */
  embedded?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(`[data-index="${highlighted}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [highlighted]);
  return (
    <div
      ref={ref}
      role="listbox"
      aria-label={title}
      className={cn(
        "max-h-72 overflow-y-auto scrollbar-thin p-1",
        !embedded && "absolute bottom-full left-0 right-0 z-30 mb-2 rounded-lg bg-popover shadow-surface hairline animate-fade-in",
      )}
    >
      <div className="px-2 py-1 text-2xs font-medium uppercase tracking-wide text-faint">{title}</div>
      {items.length === 0 && <div className="px-2 py-2 text-xs text-muted-foreground">{empty}</div>}
      {items.map((it, i) => (
        <div
          key={it.id}
          role="option"
          aria-label={it.ariaLabel}
          aria-selected={i === highlighted}
          data-index={i}
          onMouseEnter={() => onHover(i)}
          onMouseDown={(e) => {
            e.preventDefault();
            onPick(it);
          }}
          className={cn(
            "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-xs",
            i === highlighted ? "bg-veil-strong text-foreground" : "text-foreground/90",
          )}
        >
          {it.icon && <span className="shrink-0 text-muted-foreground">{it.icon}</span>}
          <span className="min-w-0 truncate">{it.label}</span>
          {it.detail && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{it.detail}</span>}
          {it.hint && <span className="ml-auto max-w-[35%] shrink-0 truncate pl-3 font-mono text-2xs text-faint">{it.hint}</span>}
        </div>
      ))}
      {note && (
        <div className="px-2 py-1.5 text-2xs text-muted-foreground" data-testid="picker-note">
          {note}
        </div>
      )}
    </div>
  );
}
