import { useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ChordCap, SHORTCUT_GROUP_TITLE } from "@/components/settings/Keycap";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { useHotkey } from "@/lib/hotkeys";
import { cn } from "@/lib/cn";
import { filterShortcutsByQuery, groupShortcuts } from "@/lib/shortcutSearch";
import { SHORTCUT_ACTIONS, actionAvailable, isCustomized, useKeymap } from "@/lib/shortcuts";

/**
 * Read-only Keyboard shortcuts cheat sheet dialog (PRO-138, screens 09.18 / 09.36).
 * Opens from anywhere via ⌘⌥/, displays the user's current bindings grouped as in Settings,
 * filters by action or key name, and links to Settings → Keyboard shortcuts for rebinding.
 */
export function ShortcutCheatSheet({
  open,
  onOpenChange,
  onOpenSettings,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenSettings: () => void;
}) {
  const keymap = useKeymap();
  const switches = useExperimentalSettings();
  const [query, setQuery] = useState("");
  const [all, setAll] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setAll(false);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  useHotkey(
    "escape",
    () => {
      if (!open) return false;
      if (query.trim()) {
        setQuery("");
        inputRef.current?.focus();
        return true;
      }
      onOpenChange(false);
      return true;
    },
    { enabled: open, global: true },
  );

  const visibleActions = useMemo(
    () => SHORTCUT_ACTIONS.filter((action) => actionAvailable(action, switches)),
    [switches],
  );
  const filtering = !!query.trim();
  // One looks here for keys: what has none waits behind one press, and is found by searching.
  const unset = visibleActions.filter((action) => !keymap[action.id]?.length).length;
  const filtered = useMemo(
    () => filterShortcutsByQuery(visibleActions, keymap, query).filter((action) => filtering || all || keymap[action.id]?.length),
    [visibleActions, keymap, query, filtering, all],
  );
  const groups = useMemo(() => groupShortcuts(filtered), [filtered]);
  const customizedCount = useMemo(
    () => visibleActions.filter((action) => !action.fixed && isCustomized(action.id, keymap)).length,
    [visibleActions, keymap],
  );
  const sheetBindings = keymap["app.shortcutCheatSheet"] ?? [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        width="max-w-[42rem]"
        className="flex max-h-[80dvh] flex-col gap-0 overflow-hidden p-0"
        data-testid="shortcut-cheat-sheet"
      >
        <div className="flex items-center justify-between gap-3 px-5 pt-4 pb-2 pe-11">
          <div className="flex min-w-0 items-center gap-2.5">
            <DialogTitle className="text-heading font-semibold">Keyboard shortcuts</DialogTitle>
            {sheetBindings[0] && <ChordCap binding={sheetBindings[0]} />}
          </div>
          <DialogDescription className="sr-only">
            Read-only reference of your current keyboard shortcuts.
          </DialogDescription>
        </div>

        <div className="border-b border-hairline px-5 pt-1 pb-3">
          <div className="tx-field flex h-8 items-center gap-2 rounded-[10px] px-3">
            <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter shortcuts…"
              aria-label="Filter shortcuts"
              autoComplete="off"
              spellCheck={false}
              className="h-7 min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-faint"
            />
            {query && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Clear filter"
                className="-me-1.5 size-6"
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
              >
                <X />
              </Button>
            )}
          </div>
          {filtering && filtered.length > 0 && (
            <p className="mt-1.5 text-support text-muted-foreground" role="status">
              {filtered.length} {filtered.length === 1 ? "shortcut matches" : "shortcuts match"} “{query.trim()}”
            </p>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 scrollbar-thin">
          {groups.length ? (
            <div className="gap-10 sm:columns-2">
              {groups.map(({ group, actions }) => (
                <section key={group} className="mb-5" aria-label={`${group} shortcuts`}>
                  <div className={cn(SHORTCUT_GROUP_TITLE, "break-after-avoid")}>
                    {group}
                    {filtering && <span className="ml-1.5 font-normal text-faint">· {actions.length}</span>}
                  </div>
                  <ul>
                    {actions.map((action) => {
                      const bindings = keymap[action.id] ?? [];
                      return (
                        <li
                          key={action.id}
                          data-cheatsheet-shortcut={action.id}
                          className="flex min-h-8 break-inside-avoid items-center justify-between gap-3 text-body"
                        >
                          <span className="min-w-0 flex-1 truncate">{action.label}</span>
                          <span className="flex shrink-0 items-center gap-1">
                            {bindings.length ? (
                              bindings.map((binding) => <ChordCap key={binding} binding={binding} />)
                            ) : (
                              <span className="text-support text-faint">Not set</span>
                            )}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
              {!filtering && !all && unset > 0 && <Button variant="ghost" size="sm" className="-ms-2.5" onClick={() => setAll(true)}>Show {unset} without a shortcut</Button>}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 py-10 text-center" role="status" data-testid="cheatsheet-empty">
              <p className="text-body text-muted-foreground">No shortcuts match “{query.trim()}”</p>
              <p className="text-support text-faint">To find a shortcut by its keys, use Press keys to find in Settings.</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="mt-1"
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
              >
                Clear filter
              </Button>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline px-5 py-2.5 text-support text-muted-foreground">
          <button
            type="button"
            onClick={() => {
              onOpenChange(false);
              onOpenSettings();
            }}
            className="rounded text-start text-link underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/45"
          >
            Change any of these in Settings → Keyboard shortcuts
          </button>
          {customizedCount > 0 && (
            <span className="text-faint" data-testid="cheatsheet-customized">
              {customizedCount} changed by you {customizedCount === 1 ? "is" : "are"} shown with your keys
            </span>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
