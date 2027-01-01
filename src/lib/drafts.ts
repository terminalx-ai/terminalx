import { useCallback, useSyncExternalStore } from "react";

/**
 * Unsent text per tab, module-level so a remount of the composer (switching
 * tabs, collapsing the panel) never loses what was typed.
 */
const drafts = new Map<string, string>();
const revisions = new Map<string, number>();
let nextRevision = 0;
const listeners = new Map<string, Set<() => void>>();
/** Where a text comes from that was not written in this window: read back from where it was kept, or told by another window. */
export type DraftOrigin = "kept" | "told";
/** Told of every change, e.g. to keep a cloud tab's draft with its cache. */
const changes = new Set<(tabId: string, text: string, from?: DraftOrigin) => void>();
const cleared = new Set<(tabId: string) => void>();
const injectionListeners = new Map<string, Set<() => void>>();

/** Notify the active composer for `tabId` that external content (e.g. diff review comments) was injected into its draft. */
export function notifyDraftInjected(tabId: string): void {
  for (const listener of injectionListeners.get(tabId) ?? []) listener();
}

/** Subscribe to external draft injections targeting `tabId` so the mounted composer can focus and move its caret. */
export function onDraftInjected(tabId: string, listener: () => void): () => void {
  let set = injectionListeners.get(tabId);
  if (!set) injectionListeners.set(tabId, (set = new Set()));
  set.add(listener);
  return () => {
    const cur = injectionListeners.get(tabId);
    cur?.delete(listener);
    if (!cur?.size) injectionListeners.delete(tabId);
  };
}

/** Append external prompt text (e.g. image annotations or review comments) into `tabId`'s draft and notify its composer to focus. */
export function appendToDraftAndFocus(tabId: string, prompt: string): string {
  const trimmed = prompt.trim();
  const existing = getDraft(tabId);
  if (!trimmed) return existing;
  const next = existing.trim().length > 0 ? `${existing.trimEnd()}\n\n${trimmed}` : trimmed;
  setDraft(tabId, next);
  notifyDraftInjected(tabId);
  return next;
}

export function getDraft(tabId: string): string {
  return drafts.get(tabId) ?? "";
}

/** Every unsent tab in this window, including tabs whose composers are unmounted. */
export function snapshotDrafts(): Map<string, string> {
  return new Map([...drafts].filter(([, text]) => text.length > 0));
}

/** Changes on every write, including identical text; forgetting a draft invalidates it. */
export function getDraftRevision(tabId: string): number | undefined {
  return revisions.get(tabId);
}

export function setDraft(tabId: string, text: string, from?: DraftOrigin): number {
  const revision = ++nextRevision;
  revisions.set(tabId, revision);
  drafts.set(tabId, text);
  for (const l of listeners.get(tabId) ?? []) l();
  for (const change of changes) change(tabId, text, from);
  return revision;
}

/** Forget the drafts of the tabs that match, e.g. another account's cloud tabs. Views showing one go empty. */
export function clearDrafts(matches: (tabId: string) => boolean) {
  for (const tabId of [...drafts.keys()]) {
    if (!matches(tabId)) continue;
    drafts.delete(tabId);
    revisions.delete(tabId);
    for (const forget of cleared) forget(tabId);
    for (const l of listeners.get(tabId) ?? []) l();
  }
}

export function subscribeDrafts(change: (tabId: string, text: string, from?: DraftOrigin) => void): () => void {
  changes.add(change);
  return () => changes.delete(change);
}

/** Told of every chat whose draft is forgotten. */
export function clearedDrafts(forget: (tabId: string) => void): () => void {
  cleared.add(forget);
  return () => cleared.delete(forget);
}

/** Views can follow several tabs without treating cache eviction as a new write. */
export function subscribeTabDrafts(tabIds: readonly string[], changed: () => void): () => void {
  const ids = [...new Set(tabIds)];
  for (const id of ids) {
    let set = listeners.get(id);
    if (!set) listeners.set(id, (set = new Set()));
    set.add(changed);
  }
  return () => {
    for (const id of ids) {
      const set = listeners.get(id);
      set?.delete(changed);
      if (!set?.size) listeners.delete(id);
    }
  };
}

export function useDraft(tabId: string): string {
  const subscribe = useCallback((cb: () => void) => subscribeTabDrafts([tabId], cb), [tabId]);
  return useSyncExternalStore(
    subscribe,
    () => drafts.get(tabId) ?? "",
    () => "",
  );
}

// Module state lives here; a hot update would lose it, so edits reload the page.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
