import type { KeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from "react";
import { Search, X } from "@/icons";

/** Case-insensitive ascending name comparison with a deterministic tie-breaker. */
export function compareProjectNames(aName: string, bName: string, aKey: string, bKey: string): number {
  return aName.localeCompare(bName, undefined, { sensitivity: "base" }) || aKey.localeCompare(bKey);
}

/** Protect focus inside the search box from Radix hover focus moves while typing. */
export function keepProjectSearchFocus(
  event: ReactPointerEvent,
  query: string,
  inputRef: RefObject<HTMLInputElement | null>,
) {
  if (query && document.activeElement === inputRef.current) event.preventDefault();
}

/** Return focus from the first enabled menu item back to the search input on ArrowUp. */
export function focusProjectSearchOnArrowUp(
  event: KeyboardEvent<HTMLElement>,
  menuContentRef: RefObject<HTMLDivElement | null>,
  inputRef: RefObject<HTMLInputElement | null>,
) {
  if (
    event.key === "ArrowUp" &&
    event.target === menuContentRef.current?.querySelector('[role="menuitem"]:not([data-disabled])')
  ) {
    event.preventDefault();
    inputRef.current?.focus();
  }
}

/** Compact sticky search bar rendered at the top of project-selection dropdown menus. */
export function ProjectPickerSearch({
  query,
  onQueryChange,
  inputRef,
  menuContentRef,
  onEnter,
  testId,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  menuContentRef: RefObject<HTMLDivElement | null>;
  onEnter: () => void;
  testId: string;
}) {
  return (
    <div className="sticky top-0 z-10 -mx-1.5 -mt-1.5 mb-1 bg-popover px-1.5 pb-1 pt-1.5">
      <div className="relative flex items-center">
        <Search aria-hidden className="pointer-events-none absolute left-2 size-3 text-faint" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder="Search projects…"
          aria-label="Search projects"
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          autoComplete="off"
          data-testid={testId}
          onKeyDown={(event) => {
            if (event.key === "Escape") return;
            event.stopPropagation();
            if (event.key === "ArrowDown" || (event.key === "Tab" && !query)) {
              event.preventDefault();
              const items = menuContentRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([data-disabled])');
              items?.[event.shiftKey ? items.length - 1 : 0]?.focus();
            } else if (event.key === "Enter" && query.trim()) {
              event.preventDefault();
              onEnter();
            }
          }}
          className="h-7 w-full rounded-md bg-well pl-7 pr-6 text-xs text-foreground placeholder:text-faint outline-none focus:ring-1 focus:ring-ring/60"
        />
        {query && (
          <button
            type="button"
            aria-label="Clear project search"
            onClick={() => {
              onQueryChange("");
              inputRef.current?.focus();
            }}
            className="absolute right-1 flex size-5 items-center justify-center rounded-sm text-faint hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/60"
          >
            <X className="size-3" />
          </button>
        )}
      </div>
    </div>
  );
}
