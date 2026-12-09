import { Fragment, useEffect, useRef } from "react";
import { cn } from "@/lib/cn";

export interface PickerItem {
  id: string;
  label: string;
  detail?: string;
  hint?: string;
  ariaLabel?: string;
  /** Optional short pill badge on the right (e.g. "opens terminal view"). */
  badge?: string;
  /** Optional group header label; items sharing consecutive groups appear under one heading. */
  group?: string;
  icon?: React.ReactNode;
  /** Optional icon before the group header label, taken from the first row of the group. */
  groupIcon?: React.ReactNode;
  /** A heading of its own above the first row of each section (People, then Files). */
  section?: string;
  /** Detail on its own line under the label (a person: email, role, where they are). */
  stacked?: boolean;
}

/** `text` with the first case-insensitive match of `query` marked in the accent colour. */
function Highlighted({ text, query }: { text: string; query?: string }) {
  const q = query?.trim();
  const at = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (!q || at === -1) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark data-picker-match className="bg-transparent text-accent">{text.slice(at, at + q.length)}</mark>
      {text.slice(at + q.length)}
    </>
  );
}

/**
 * The composer's inline list for `/` commands and `@` mentions. It never takes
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
  emptyContent = null,
  footer = null,
  highlight,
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
  /** Optional custom empty state content (e.g. Terminal output empty state actions). */
  emptyContent?: React.ReactNode;
  /** A quiet line pinned under the list (the @ menu's hint, design 13.02). */
  footer?: React.ReactNode;
  /** The typed query, marked where it matches each row's label and detail. */
  highlight?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(`[data-index="${highlighted}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [highlighted]);

  const hasGroups = items.some((it) => !!(it.group || it.section));

  return (
    <div
      ref={ref}
      role="listbox"
      aria-label={title}
      className={cn(
        "min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-thin p-1.5",
        embedded ? "max-h-72" : "max-h-[min(18rem,50dvh)]",
        !embedded && "absolute bottom-full left-0 right-0 z-30 mb-2 rounded-xl border-[0.5px] border-hairline bg-popover shadow-[var(--shadow-elevated),inset_0_0_0_0.5px_var(--card-edge,transparent)] animate-fade-in",
      )}
    >
      {!hasGroups && <div className="px-2 py-1 text-xs font-medium uppercase tracking-wide text-faint">{title}</div>}
      {items.length === 0 && (
        emptyContent ?? <div className="px-2 py-2 text-xs text-muted-foreground">{empty}</div>
      )}
      {items.map((it, i) => {
        const groupLabel = it.group ?? it.section;
        const prevGroupLabel = i > 0 ? (items[i - 1].group ?? items[i - 1].section) : undefined;
        const showGroup = !!groupLabel && (i === 0 || prevGroupLabel !== groupLabel);
        return (
          <Fragment key={it.id}>
            {showGroup && (
              <div
                role="presentation"
                data-picker-group={it.group}
                data-testid={it.section ? "picker-section" : undefined}
                className={cn(
                  "px-2 py-1 text-xs font-medium uppercase tracking-wide text-faint",
                  i > 0 && "mt-1 border-t border-hairline pt-2",
                  it.groupIcon && "flex items-center gap-1.5",
                )}
              >
                {it.groupIcon && <span className="flex shrink-0 items-center">{it.groupIcon}</span>}
                {groupLabel}
              </div>
            )}
            <div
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
                "flex cursor-default items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors",
                i === highlighted ? "bg-veil-strong text-foreground" : "text-foreground/90",
              )}
            >
              {it.icon && <span className="shrink-0 text-muted-foreground">{it.icon}</span>}
              {it.stacked ? (
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-medium"><Highlighted text={it.label} query={highlight} /></span>
                  {it.detail && <span className="truncate text-2xs text-muted-foreground"><Highlighted text={it.detail} query={highlight} /></span>}
                </span>
              ) : (
                <>
                  <span className="min-w-0 shrink-0 truncate font-medium"><Highlighted text={it.label} query={highlight} /></span>
                  {it.detail && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground"><Highlighted text={it.detail} query={highlight} /></span>}
                </>
              )}
              {it.badge && (
                <span className="ml-auto shrink-0 rounded bg-veil px-1.5 py-0.5 text-2xs text-muted-foreground">
                  {it.badge}
                </span>
              )}
              {it.hint && (
                <span className={cn("max-w-[35%] shrink-0 truncate font-mono text-2xs text-faint", !it.badge && "ml-auto pl-3")}>
                  {it.hint}
                </span>
              )}
            </div>
          </Fragment>
        );
      })}
      {footer && (
        <div className="mt-1 flex flex-wrap gap-x-4 border-t border-hairline px-2 pt-1.5 pb-0.5 text-2xs text-faint" data-testid="picker-footer">
          {footer}
        </div>
      )}
      {note && (
        <div className="px-2 py-1.5 text-2xs text-muted-foreground" data-testid="picker-note">
          {note}
        </div>
      )}
    </div>
  );
}
