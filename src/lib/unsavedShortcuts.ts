import { useSyncExternalStore } from "react";
import { hasPreferenceFileWriter } from "@/lib/prefs";
import {
  currentKeymap,
  saveShortcut,
  saveShortcutAsync,
  shortcutAction,
  type AsyncSaveResult,
  type ShortcutGroup,
  type ShortcutId,
} from "@/lib/shortcuts";

/**
 * Module-level store for unsaved shortcut edits when settings.json cannot be written (PRO-302).
 * Persists across navigating away from and returning to Settings › Keyboard shortcuts
 * within the same app run, while keeping the old keys active until a retry succeeds.
 */
export interface UnsavedShortcut {
  id: ShortcutId;
  desiredBindings: string[];
  previousBindings: string[];
  replace: boolean;
  error: string;
  readOnly: boolean;
  retrying: boolean;
}

export interface UnsavedShortcutsSnapshot {
  entries: Readonly<Partial<Record<ShortcutId, UnsavedShortcut>>>;
  list: readonly UnsavedShortcut[];
  toastVisible: boolean;
}

let entries: Partial<Record<ShortcutId, UnsavedShortcut>> = {};
let toastDismissed = false;
let snapshot: UnsavedShortcutsSnapshot = buildSnapshot();
const listeners = new Set<() => void>();

function buildSnapshot(): UnsavedShortcutsSnapshot {
  const list = Object.values(entries).filter((entry): entry is UnsavedShortcut => !!entry);
  return {
    entries: { ...entries },
    list,
    toastVisible: list.length > 0 && !toastDismissed,
  };
}

function emit() {
  snapshot = buildSnapshot();
  for (const listener of listeners) listener();
}

export function isReadOnlyError(error: string): boolean {
  return /read[- ]?only|permission denied|eacces|eperm|erofs|locked/i.test(error);
}

/**
 * Save a shortcut, retaining an unsaved state for retry if writing settings.json fails.
 * When no preference file writer is connected (e.g. unit tests without Tauri), returns
 * synchronously as `AsyncSaveResult`; otherwise returns a Promise resolved after the write.
 */
export function saveShortcutWithRetry(
  id: ShortcutId,
  bindings: string[],
  opts: { replace?: boolean; mac?: boolean } = {},
): AsyncSaveResult | Promise<AsyncSaveResult> {
  if (!hasPreferenceFileWriter()) {
    const result = saveShortcut(id, bindings, opts);
    if (result.ok && entries[id]) {
      delete entries[id];
      emit();
    }
    return result;
  }
  const previousBindings = entries[id]?.previousBindings ?? [...currentKeymap()[id]];
  return saveShortcutAsync(id, bindings, opts).then((result) => {
    if (result.ok) {
      if (entries[id]) {
        delete entries[id];
        emit();
      }
      return result;
    }
    if ("saveError" in result) {
      entries[id] = {
        id,
        desiredBindings: [...bindings],
        previousBindings,
        replace: !!opts.replace,
        error: result.saveError,
        readOnly: isReadOnlyError(result.saveError),
        retrying: false,
      };
      toastDismissed = false;
      emit();
    }
    return result;
  });
}

/** Retry writing one unsaved shortcut to settings.json. Returns true on success. */
export async function retryUnsavedShortcut(id: ShortcutId): Promise<boolean> {
  const entry = entries[id];
  if (!entry || entry.retrying) return false;
  entries[id] = { ...entry, retrying: true };
  emit();
  const result = await saveShortcutAsync(entry.id, entry.desiredBindings, { replace: entry.replace });
  if (result.ok) {
    delete entries[id];
    emit();
    return true;
  }
  if ("saveError" in result) {
    entries[id] = {
      ...entry,
      error: result.saveError,
      readOnly: isReadOnlyError(result.saveError),
      retrying: false,
    };
    toastDismissed = false;
    emit();
  } else {
    // Conflict/validation failure on retry: stop spinner and keep visible.
    entries[id] = { ...entry, retrying: false };
    emit();
  }
  return false;
}

/** Retry every unsaved shortcut (from the toast's Try again action). */
export async function retryAllUnsavedShortcuts(): Promise<boolean> {
  const ids = Object.keys(entries) as ShortcutId[];
  let allOk = true;
  for (const id of ids) {
    const ok = await retryUnsavedShortcut(id);
    if (!ok) allOk = false;
  }
  return allOk;
}

/** Drop an unsaved shortcut edit and restore the row to its active keys. */
export function cancelUnsavedShortcut(id: ShortcutId): void {
  if (!entries[id]) return;
  delete entries[id];
  emit();
}

/** Dismiss the toast while keeping the unsaved row(s) visible on Settings › Keyboard shortcuts. */
export function dismissUnsavedShortcutToast(): void {
  if (toastDismissed) return;
  toastDismissed = true;
  emit();
}

/** Clear every unsaved shortcut (used by Reset all and tests). */
export function clearUnsavedShortcuts(): void {
  entries = {};
  toastDismissed = false;
  emit();
}

export function unsavedCountForGroup(group: ShortcutGroup, current: UnsavedShortcutsSnapshot = snapshot): number {
  return current.list.filter((entry) => shortcutAction(entry.id).group === group).length;
}

export function getUnsavedShortcuts(): UnsavedShortcutsSnapshot {
  return snapshot;
}

export function subscribeUnsavedShortcuts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useUnsavedShortcuts(): UnsavedShortcutsSnapshot {
  return useSyncExternalStore(
    subscribeUnsavedShortcuts,
    () => snapshot,
    () => snapshot,
  );
}
