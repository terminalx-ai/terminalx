import { RegisteredSetting } from "./settingsRegistry";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { suspendHotkeys, useHotkey } from "@/lib/hotkeys";
import { useOrganizationSwitchingEnabled } from "@/lib/organizationVisibilityGate";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { dictationAvailable } from "@/lib/dictation";
import { useSettingsFile } from "@/lib/settingsFile";
import { revealSettingsPath, shownPath } from "./SettingSources";
import { SystemShortcutSection } from "./FloatingWindowSettings";
import { ChordCap, SHORTCUT_CARD, SHORTCUT_GROUP_TITLE } from "./Keycap";
import { AlertCircle, FolderOpen, Keyboard, Pencil, Plus, RotateCw, Search, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import {
  filterShortcutsByQuery,
  findShortcutsByChord,
  groupShortcuts,
} from "@/lib/shortcutSearch";
import {
  cancelUnsavedShortcut,
  clearUnsavedShortcuts,
  retryUnsavedShortcut,
  saveShortcutWithRetry,
  unsavedCountForGroup,
  useUnsavedShortcuts,
  type UnsavedShortcut,
} from "@/lib/unsavedShortcuts";
import {
  HOLD_CODES,
  ORGANIZATION_SHORTCUTS,
  SHORTCUT_ACTIONS,
  bindingProblem,
  bindingText,
  chordOf,
  conflictOf,
  holdBinding,
  holdCode,
  isCustomized,
  isMac,
  actionAvailable,
  isModifierKey,
  physicalChordOf,
  physicalCode,
  resetAllShortcuts,
  resetShortcut,
  useKeymap,
  type AsyncSaveResult,
  type Keymap,
  type ShortcutAction,
  type StandardShortcutId,
} from "@/lib/shortcuts";

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return !!value && typeof (value as Promise<T>).then === "function";
}

/**
 * Settings → Keyboard shortcuts: every shortcut with its keys, search and
 * press-keys-to-find (PRO-138), physical key recording, and keep-and-retry when
 * settings.json cannot be written (PRO-302).
 */
export function ShortcutsTab() {
  const keymap = useKeymap();
  const switches = useExperimentalSettings();
  const unsaved = useUnsavedShortcuts();
  const switchingEnabled = useOrganizationSwitchingEnabled();
  // The binding being changed: which action, and which of its bindings (its count for a new one).
  const [editing, setEditing] = useState<{ id: string; slot: number } | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [said, setSaid] = useState("");
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [keySearchOpen, setKeySearchOpen] = useState(false);
  const [keySearchChord, setKeySearchChord] = useState<{ chord: string; physical: string } | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const keyCaptureRef = useRef<HTMLButtonElement>(null);

  const visibleActions = useMemo(() => {
    const actions: readonly ShortcutAction[] = switchingEnabled
      ? [...SHORTCUT_ACTIONS, ...ORGANIZATION_SHORTCUTS]
      : SHORTCUT_ACTIONS;
    return actions.filter((action) => actionAvailable(action, switches));
  }, [switchingEnabled, switches]);
  const customized = visibleActions.some((action) => !action.fixed && isCustomized(action.id, keymap));

  useEffect(() => {
    if (!keySearchOpen) return;
    keyCaptureRef.current?.focus();
    return suspendHotkeys();
  }, [keySearchOpen]);

  const stopKeySearch = useCallback(() => {
    setKeySearchOpen(false);
    setKeySearchChord(null);
  }, []);

  const filteringText = !keySearchOpen && !!query.trim();
  const filteringByKeys = keySearchOpen && keySearchChord !== null;
  const activeFilter = filteringText || filteringByKeys;

  const displayedActions = useMemo(() => {
    if (keySearchOpen) {
      if (!keySearchChord) return visibleActions;
      return findShortcutsByChord(visibleActions, keymap, keySearchChord.chord, keySearchChord.physical);
    }
    if (!query.trim()) return visibleActions;
    return filterShortcutsByQuery(visibleActions, keymap, query);
  }, [keySearchOpen, keySearchChord, visibleActions, keymap, query]);

  const groups = useMemo(() => groupShortcuts(displayedActions), [displayedActions]);
  const flatDisplayed = useMemo(() => groups.flatMap((group) => group.actions), [groups]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, keySearchOpen, keySearchChord]);

  const clearFilter = useCallback(() => {
    setQuery("");
    setKeySearchOpen(false);
    setKeySearchChord(null);
    searchInputRef.current?.focus();
  }, []);

  const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape" && query.trim()) {
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
      return;
    }
    if (!filteringText || !flatDisplayed.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex((current) => (current + 1) % flatDisplayed.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((current) => (current - 1 + flatDisplayed.length) % flatDisplayed.length);
    } else if (e.key === "Enter") {
      const target = flatDisplayed[selectedIndex];
      if (target && !target.fixed) {
        e.preventDefault();
        setEditing({ id: target.id, slot: 0 });
      }
    }
  };

  const onKeySearchKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      stopKeySearch();
      return;
    }
    const native = e.nativeEvent;
    if (isModifierKey(native)) return;
    const chord = chordOf(native);
    const physical = physicalChordOf(native);
    if (chord || physical) {
      setKeySearchChord({ chord, physical });
      setEditing(null);
    }
  };

  return (
    <div className="flex flex-col gap-5" data-testid="shortcuts-tab">
      {/* PRO-138: filter by action/key name or press keys to find, with inline reset */}
      <div className="flex flex-col gap-2" data-testid="shortcuts-search-bar">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex h-9 min-w-44 flex-1 items-center gap-2 rounded-xl border border-hairline bg-veil-card/40 px-3 transition-colors focus-within:border-hairline-strong focus-within:ring-2 focus-within:ring-ring/30">
            <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              disabled={keySearchOpen}
              onChange={(event) => {
                setQuery(event.target.value);
                setEditing(null);
              }}
              onKeyDown={onSearchKeyDown}
              placeholder="Search shortcuts…"
              aria-label="Filter shortcuts"
              autoComplete="off"
              spellCheck={false}
              className="h-7 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint disabled:opacity-50"
            />
            {query && !keySearchOpen && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Clear search"
                className="-mr-1.5 size-6"
                onClick={clearFilter}
              >
                <X />
              </Button>
            )}
          </div>
          <Button
            type="button"
            size="sm"
            variant={keySearchOpen ? "accent" : "outline"}
            aria-pressed={keySearchOpen}
            onClick={() => {
              if (keySearchOpen) {
                stopKeySearch();
              } else {
                setEditing(null);
                setKeySearchChord(null);
                setKeySearchOpen(true);
              }
            }}
            className="h-9 shrink-0 gap-1.5 rounded-xl"
          >
            <Keyboard aria-hidden className="size-3.5" />
            Press keys to find
          </Button>
          <RegisteredSetting setting="shortcuts.reset">
            <span className="flex shrink-0 items-center gap-1.5">
              {confirmAll ? (
                <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                  Reset every shortcut?
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => {
                      resetAllShortcuts();
                      clearUnsavedShortcuts();
                      setEditing(null);
                      setConfirmAll(false);
                      setSaid("All shortcuts are back to their defaults.");
                    }}
                  >
                    Reset all
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmAll(false)}>
                    Cancel
                  </Button>
                </span>
              ) : (
                <Button size="sm" variant="outline" className="h-9 shrink-0 rounded-xl" disabled={!customized} onClick={() => setConfirmAll(true)}>
                  Reset all to defaults
                </Button>
              )}
            </span>
          </RegisteredSetting>
        </div>

        {keySearchOpen && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline bg-veil-card/40 px-4 py-2.5 text-xs"
            data-testid="press-keys-to-find-bar"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <button
                ref={keyCaptureRef}
                type="button"
                aria-label="Press keys to find a shortcut. Escape stops."
                onKeyDown={onKeySearchKeyDown}
                className="flex h-7 items-center gap-2 rounded-md bg-background px-2.5 text-xs text-muted-foreground outline-none ring-2 ring-ring/40 hairline"
              >
                {keySearchChord ? (
                  <>
                    <ChordCap binding={keySearchChord.chord || keySearchChord.physical} />
                    <span>Press keys…</span>
                  </>
                ) : (
                  <span>Press keys…</span>
                )}
              </button>
              {keySearchChord && (
                <span className="text-muted-foreground" data-testid="press-keys-result">
                  {flatDisplayed.length === 0
                    ? `No shortcut uses ${bindingText(keySearchChord.chord || keySearchChord.physical)}.`
                    : `${flatDisplayed.length} ${flatDisplayed.length === 1 ? "shortcut uses" : "shortcuts use"} ${bindingText(keySearchChord.chord || keySearchChord.physical)}.`}
                </span>
              )}
            </div>
            <Button type="button" size="sm" variant="ghost" onClick={stopKeySearch}>
              Stop
            </Button>
          </div>
        )}

        {filteringText && flatDisplayed.length > 0 && (
          <p className="text-xs text-muted-foreground" data-testid="shortcuts-search-summary">
            {flatDisplayed.length} {flatDisplayed.length === 1 ? "shortcut matches" : "shortcuts match"} “{query.trim()}” · ↑↓ to move · ↵ to change · esc clears
          </p>
        )}
      </div>

      {!activeFilter && <SystemShortcutSection />}

      {groups.length > 0 ? (
        groups.map(({ group, actions }) => {
          const unsavedCount = unsavedCountForGroup(group, unsaved);
          return (
            <section key={group} aria-label={`${group} shortcuts`} data-shortcut-group={group}>
              <div className={cn(SHORTCUT_GROUP_TITLE, "flex items-center gap-1.5")} data-testid={`shortcut-group-heading-${group}`}>
                <span>{group}</span>
                {activeFilter && <span className="font-normal text-faint">· {actions.length}</span>}
                {unsavedCount > 0 && (
                  <span className="font-normal text-warning" data-testid={`shortcut-group-unsaved-${group}`}>
                    · {unsavedCount} not saved
                  </span>
                )}
              </div>
              <ul className={SHORTCUT_CARD}>
                {actions.map((action) => {
                  const rowIndex = flatDisplayed.indexOf(action);
                  const highlighted = filteringText && rowIndex === selectedIndex;
                  return (
                    <ShortcutRow
                      key={action.id}
                      action={action}
                      keymap={keymap}
                      unsaved={unsaved.entries[action.id] ?? null}
                      highlighted={highlighted}
                      slot={editing?.id === action.id ? editing.slot : null}
                      onEdit={(slot) => setEditing(slot == null ? null : { id: action.id, slot })}
                      onSaid={setSaid}
                    />
                  );
                })}
              </ul>
            </section>
          );
        })
      ) : (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-hairline bg-veil-card/40 py-8 text-center" data-testid="shortcuts-no-match">
          <p className="text-sm text-muted-foreground">
            {filteringByKeys && keySearchChord
              ? `No shortcut uses ${bindingText(keySearchChord.chord || keySearchChord.physical)}.`
              : `0 of ${visibleActions.length} shortcuts match “${query.trim()}”`}
          </p>
          <Button type="button" size="sm" variant="outline" onClick={clearFilter}>
            Clear search
          </Button>
        </div>
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        A terminal keeps the keys a shell needs, such as {isMac ? "⌃C and ⌃D" : "Ctrl+C and Ctrl+D"}: they cannot be used as shortcuts.
      </p>
      <span className="sr-only" role="status" aria-live="polite">
        {said}
      </span>
    </div>
  );
}

const ROW_BUTTON = "grid size-6 shrink-0 place-items-center rounded-md text-faint outline-none transition-all hover:bg-veil-raised hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/40 [&_svg]:size-3.5";

const spoken = (binding: string) => (holdCode(binding) != null ? `hold ${bindingText(binding)}` : bindingText(binding));

/** Beside the dictation shortcut where dictation cannot run: the keys are kept, and do nothing here. */
function DictationOffNote() {
  const [available, setAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void dictationAvailable().then((ok) => { if (live) setAvailable(ok); });
    return () => { live = false; };
  }, []);
  return available === false ? <span className="ml-2 text-xs text-muted-foreground">{isMac ? "Not available" : "macOS only"}</span> : null;
}

function ShortcutRow({
  action,
  keymap,
  unsaved,
  highlighted,
  slot,
  onEdit,
  onSaid,
}: {
  action: ShortcutAction;
  keymap: Keymap;
  unsaved: UnsavedShortcut | null;
  highlighted: boolean;
  /** The binding being changed, when this row is the one being edited. */
  slot: number | null;
  onEdit: (slot: number | null) => void;
  onSaid: (text: string) => void;
}) {
  const bindings = keymap[action.id];
  const { file } = useSettingsFile();
  const row = useRef<HTMLLIElement>(null);
  // A default this row needs that another action uses now: Reset asks before taking it.
  const [resetConflict, setResetConflict] = useState<{ owner: ShortcutAction; binding: string } | null>(null);
  const custom = !action.fixed && isCustomized(action.id, keymap);

  const focusRow = () => requestAnimationFrame(() => row.current?.querySelector<HTMLElement>("button[data-binding]")?.focus());
  const close = () => {
    onEdit(null);
    focusRow();
  };
  const reset = (replace: boolean) => {
    const result = resetShortcut(action.id, { replace });
    if (!result.ok && "conflict" in result) {
      setResetConflict({ owner: result.conflict, binding: result.binding });
      return;
    }
    setResetConflict(null);
    cancelUnsavedShortcut(action.id);
    onEdit(null);
    onSaid(`${action.label} is back to its default.`);
    focusRow();
  };

  const oldKeysLabel = unsaved
    ? (unsaved.previousBindings.length ? unsaved.previousBindings.map((b) => bindingText(b)).join(", ") : "Not set")
    : "";
  const displayPath = file ? shownPath(file) : "settings.json";

  const item = (
    <li
      ref={row}
      className={cn("group flex flex-col px-4 text-xs transition-colors hover:bg-veil-raised/40", highlighted && "bg-selected")}
      data-shortcut={action.id}
      data-unsaved-shortcut={unsaved ? "true" : undefined}
    >
      <div className="flex min-h-[35px] min-w-0 items-center gap-3 py-1">
        <span className="min-w-0 flex-1 text-foreground">
          {action.label}
          {action.id === "composer.send" && <span className="ml-2 text-xs text-muted-foreground">Follows Send key in General</span>}
          {action.id === "composer.dictate" && <DictationOffNote />}
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {action.fixed ? (
            <span className="px-0.5" title="Typed in the composer">
              <ChordCap binding={bindings[0]} />
            </span>
          ) : unsaved ? (
            <>
              {unsaved.desiredBindings.length ? (
                unsaved.desiredBindings.map((binding) => (
                  <ChordCap key={binding} binding={binding} className="border-warning/50 text-foreground" />
                ))
              ) : (
                <span className="text-xs text-muted-foreground">Not set</span>
              )}
              <span className="rounded bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning">
                not saved
              </span>
            </>
          ) : (
            <>
              {custom && (
                <Button variant="ghost" size="xs" className="text-xs" aria-label={`Reset ${action.label}`} onClick={() => reset(false)}>
                  Reset
                </Button>
              )}
              {bindings.length > 0 && (
                <button
                  type="button"
                  aria-label={`Change the shortcut for ${action.label}`}
                  title="Change"
                  aria-expanded={slot === 0}
                  onClick={() => onEdit(slot === 0 ? null : 0)}
                  className={cn(
                    ROW_BUTTON,
                    slot === 0
                      ? "opacity-100"
                      : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100",
                  )}
                >
                  <Pencil aria-hidden />
                </button>
              )}
              {bindings.map((binding, i) => (
                <button
                  key={binding}
                  type="button"
                  data-binding
                  aria-label={`${action.label}: ${spoken(binding)}. Change`}
                  aria-expanded={slot === i}
                  onClick={() => onEdit(slot === i ? null : i)}
                  className={cn(
                    "rounded-md p-0.5 outline-none transition-colors hover:bg-veil-raised focus-visible:ring-2 focus-visible:ring-ring/40",
                    slot === i && "bg-selected",
                  )}
                >
                  <ChordCap binding={binding} />
                </button>
              ))}
              {!bindings.length && (
                // "Not set" and its + are one button: the whole of it sets the keys.
                <button
                  type="button"
                  data-binding
                  aria-label={`${action.label}: no shortcut. Set one`}
                  title="Set a shortcut"
                  aria-expanded={slot === 0}
                  onClick={() => onEdit(slot === 0 ? null : 0)}
                  className={cn(
                    "group/unset flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-faint outline-none transition-colors hover:bg-veil-raised hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
                    slot === 0 && "bg-selected",
                  )}
                >
                  <span className="grid size-4 place-items-center opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 group-hover/unset:text-foreground [&_svg]:size-3.5"><Plus aria-hidden /></span>
                  Not set
                </button>
              )}
            </>
          )}
        </span>
      </div>
      {unsaved && (
        <div
          className="mb-2 flex flex-col gap-2 rounded-md border border-destructive/30 bg-well p-2.5 text-xs"
          role="alert"
          data-testid={`unsaved-shortcut-alert-${action.id}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-medium text-destructive">
              <AlertCircle aria-hidden className="size-3.5 shrink-0" />
              Couldn&apos;t save the shortcut
            </span>
            <span className="text-muted-foreground">Still works: {oldKeysLabel}</span>
          </div>
          <p className="leading-relaxed text-muted-foreground">
            {unsaved.readOnly ? (
              <>
                <span className="font-mono text-foreground">{displayPath}</span> is read-only. Your new keys will stay here until you allow writing and try again.
              </>
            ) : (
              <>
                {unsaved.error}. Your new keys will stay here until you try again.
              </>
            )}
          </p>
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {file && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void revealSettingsPath(file.path, displayPath)}
                className="gap-1.5"
              >
                <FolderOpen className="size-3.5" />
                Reveal settings.json
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={unsaved.retrying}
              onClick={() => {
                cancelUnsavedShortcut(action.id);
                onSaid(`Kept ${action.label} as ${oldKeysLabel}.`);
              }}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              variant="accent"
              disabled={unsaved.retrying}
              onClick={() => {
                void retryUnsavedShortcut(action.id).then((ok) => {
                  if (ok) {
                    const label = unsaved.desiredBindings[0] ? spoken(unsaved.desiredBindings[0]) : "removed";
                    onSaid(`${action.label} is now ${label}.`);
                  }
                });
              }}
              className="gap-1.5"
            >
              {unsaved.retrying ? <ProcessingMark tone="current" decorative className="size-3.5" /> : <RotateCw className="size-3.5" />}
              Try again
            </Button>
          </div>
        </div>
      )}
      {resetConflict && (
        <div className="mb-2 flex flex-wrap items-center justify-end gap-1.5 rounded-md bg-well p-2 text-xs" role="alert">
          <span className="min-w-0 text-warning">
            {bindingText(resetConflict.binding)} is used by “{resetConflict.owner.label}” now.
          </span>
          <Button size="sm" variant="accent" onClick={() => reset(true)}>
            Replace
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setResetConflict(null)}>
            Cancel
          </Button>
        </div>
      )}
      {slot != null && !action.fixed && !unsaved && (
        <ShortcutEditor action={action} bindings={bindings} slot={slot} keymap={keymap} onClose={close} onSaid={onSaid} />
      )}
    </li>
  );
  return action.group === "Organizations" ? item : <RegisteredSetting setting={`shortcuts.${action.id as StandardShortcutId}`}>{item}</RegisteredSetting>;
}

/**
 * The recorder under a row. While its box has the focus every key is the
 * reader's new shortcut, so the app's own shortcuts are off; Tab and Shift+Tab
 * still move the focus, which is how the keyboard leaves it. A modifier key
 * pressed and released on its own is a held key (dictation only).
 */
function ShortcutEditor({
  action,
  bindings,
  slot,
  keymap,
  onClose,
  onSaid,
}: {
  action: ShortcutAction;
  bindings: string[];
  slot: number;
  keymap: Keymap;
  onClose: () => void;
  onSaid: (text: string) => void;
}) {
  const recorder = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const [recording, setRecording] = useState(false);
  const [captured, setCaptured] = useState<string | null>(null);
  const [capturedPhysical, setCapturedPhysical] = useState<string | null>(null);
  const existing = bindings[slot];
  const [usePhysical, setUsePhysical] = useState(() => !!existing && physicalCode(existing) != null);
  /** The modifier that is down on its own, which becomes a held key if it comes up that way. */
  const solo = useRef<string | null>(null);

  useEffect(() => {
    recorder.current?.focus();
  }, []);

  // The app's shortcuts stay out of the way only while keys are being recorded.
  useEffect(() => {
    if (!recording) return;
    return suspendHotkeys();
  }, [recording]);

  // Outside the recorder, Escape cancels this change instead of closing Settings (priority 25).
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const cancel = useCallback(() => closeRef.current(), []);
  useHotkey("escape", cancel, { priority: 30 });

  const effectiveCaptured = captured == null
    ? null
    : usePhysical && capturedPhysical && holdCode(captured) == null
      ? capturedPhysical
      : captured;

  const own = effectiveCaptured != null && effectiveCaptured !== existing && bindings.includes(effectiveCaptured);
  const problem = effectiveCaptured == null
    ? null
    : own
      ? `${bindingText(effectiveCaptured)} is already a shortcut for this.`
      : bindingProblem(action.id, effectiveCaptured);
  const conflict = effectiveCaptured == null || problem ? null : conflictOf(effectiveCaptured, action.id, keymap);

  // Keys that can be saved hand the focus to the button that saves them; keys that cannot stay in the box to be pressed again.
  useEffect(() => {
    if (effectiveCaptured != null && !problem) confirm.current?.focus();
  }, [effectiveCaptured, problem]);

  const finishSave = (result: AsyncSaveResult, message: string) => {
    if (result.ok) {
      onSaid(message);
      onClose();
      return;
    }
    if ("saveError" in result) {
      // Unsaved state is now shown on the row itself.
      onClose();
    }
  };

  const save = (replace: boolean) => {
    if (effectiveCaptured == null || problem) return;
    const next = [...bindings];
    next[slot] = effectiveCaptured;
    const message = `${action.label} is now ${spoken(effectiveCaptured)}.`;
    const result = saveShortcutWithRetry(action.id, next, { replace });
    if (isPromiseLike(result)) {
      void result.then((resolved) => finishSave(resolved, message));
    } else {
      finishSave(result, message);
    }
  };

  const remove = () => {
    const message = `${spoken(existing)} no longer runs ${action.label}.`;
    const result = saveShortcutWithRetry(action.id, bindings.filter((_, i) => i !== slot));
    if (isPromiseLike(result)) {
      void result.then((resolved) => finishSave(resolved, message));
    } else {
      finishSave(result, message);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Tab leaves the box; every other key is the shortcut.
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    const native = e.nativeEvent;
    if (isModifierKey(native)) {
      const family = e.code.replace(/(Left|Right)$/, "");
      const others = (family !== "Alt" && e.altKey) || (family !== "Control" && e.ctrlKey) || (family !== "Shift" && e.shiftKey) || (family !== "Meta" && e.metaKey);
      solo.current = !others && (HOLD_CODES as readonly string[]).includes(e.code) ? e.code : null;
      return;
    }
    solo.current = null;
    const chord = chordOf(native);
    const physical = physicalChordOf(native);
    if (chord) {
      setCaptured(chord);
      setCapturedPhysical(physical || null);
    }
  };
  const onKeyUp = (e: React.KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (solo.current && e.code === solo.current) {
      setCaptured(holdBinding(e.code));
      setCapturedPhysical(null);
    }
    solo.current = null;
  };

  const physicalTag = capturedPhysical ? physicalCode(capturedPhysical) : null;
  const hint = action.hold
    ? `Press the keys together, or press and release one modifier key on its own (such as ${isMac ? "Right ⌥" : "Right Ctrl"}) to hold it to talk. Tab leaves the box.`
    : "Press the keys together. Tab leaves the box.";

  return (
    <div className="mb-2 flex flex-col items-end gap-1.5 rounded-md bg-well p-2" role="group" aria-label={`Change the shortcut for ${action.label}`} data-testid="shortcut-editor">
      <div className="flex max-w-full flex-wrap items-center justify-end gap-1.5">
        <button
          ref={recorder}
          type="button"
          aria-label={`New keys for ${action.label}. Press them now; Tab leaves without recording`}
          onFocus={() => setRecording(true)}
          onBlur={() => {
            setRecording(false);
            solo.current = null;
          }}
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          className={cn(
            "flex h-7 min-w-40 items-center justify-center rounded-md bg-background px-2 text-xs text-muted-foreground outline-none hairline",
            recording && "ring-2 ring-ring/40",
          )}
        >
          {effectiveCaptured != null ? <ChordCap binding={effectiveCaptured} /> : recording ? "Press the new keys…" : "Click, then press the new keys"}
        </button>
        {conflict ? (
          <Button ref={confirm} size="sm" variant="accent" onClick={() => save(true)}>
            Replace
          </Button>
        ) : (
          <Button ref={confirm} size="sm" variant="accent" disabled={effectiveCaptured == null || !!problem} onClick={() => save(false)}>
            Save
          </Button>
        )}
        {existing && (
          <Button size="sm" variant="ghost" onClick={remove}>
            Remove
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
      {/* PRO-138: optional layout-independent physical key recording */}
      {capturedPhysical && holdCode(captured ?? "") == null && (
        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={usePhysical}
            onChange={(event) => setUsePhysical(event.target.checked)}
            className="accent-accent"
          />
          <span>
            Use physical key{physicalTag ? <span className="ml-1 font-mono text-2xs text-faint">({physicalTag})</span> : null}
          </span>
        </label>
      )}
      {problem ? (
        <p className="text-right text-xs leading-relaxed text-destructive" role="alert">
          {problem}
        </p>
      ) : conflict && effectiveCaptured != null ? (
        <p className="text-right text-xs leading-relaxed text-warning" role="alert">
          {bindingText(effectiveCaptured)} is already used by “{conflict.label}”. Replace takes it from there; Cancel keeps both as they are.
        </p>
      ) : (
        <p className="text-right text-xs leading-relaxed text-muted-foreground">{hint}</p>
      )}
    </div>
  );
}
