import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { ChangedFile } from "@/types/session";

export const VIEWED_TTL = 30 * 24 * 60 * 60 * 1000;
export const VIEWED_KEY = "changes-viewed:v1";
type Mark = { blobHash: string; viewedAt: number };
export type ViewedMarks = Record<string, Mark>;
export interface ViewedMarkUpdate {
  path: string;
  blobHash: string | null;
}
const keyFor = (workspace: string, path: string) => JSON.stringify([workspace, path]);

/** Stores identities only: no file contents, and no extension of the TTL on reads. */
export function createViewedStore(storage?: Pick<Storage, "getItem" | "setItem">, now = Date.now) {
  let marks: ViewedMarks = {};
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((listener) => listener());
  let persistent = !!storage;
  // Remember the exact serialized JSON we last wrote so repeated reads skip JSON.parse when no other tab wrote.
  let lastSerialized: string | undefined;
  const persist = () => {
    if (!storage) return;
    try {
      const serialized = JSON.stringify(marks);
      storage.setItem(VIEWED_KEY, serialized);
      lastSerialized = serialized;
      persistent = true;
    } catch {
      lastSerialized = undefined;
      persistent = false; /* Keep working in memory if storage is full or unavailable. */
    }
  };
  const isValidMark = (value: unknown, current: number): value is Mark => {
    const mark = value as Mark | null;
    return !!mark && typeof mark.blobHash === "string" && !!mark.blobHash && Number.isFinite(mark.viewedAt)
      && mark.viewedAt <= current && current - mark.viewedAt < VIEWED_TTL;
  };
  const filterValid = (entries: Record<string, unknown>, current: number): ViewedMarks => {
    const next: ViewedMarks = {};
    for (const key in entries) {
      if (!Object.prototype.hasOwnProperty.call(entries, key)) continue;
      const value = entries[key];
      if (isValidMark(value, current)) next[key] = value;
    }
    return next;
  };
  const read = (current = now()): ViewedMarks => {
    if (!persistent) return filterValid(marks, current);
    let serialized: string | null;
    try { serialized = storage!.getItem(VIEWED_KEY); }
    catch { persistent = false; lastSerialized = undefined; return filterValid(marks, current); }
    if (serialized !== null && serialized === lastSerialized) {
      return filterValid(marks, current);
    }
    try {
      const saved: unknown = JSON.parse(serialized ?? "{}");
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
      return filterValid(saved as Record<string, unknown>, current);
    } catch { return {}; }
  };
  const reload = () => {
    lastSerialized = undefined;
    marks = read();
    persist();
    emit();
  };
  const setMany = (workspace: string, entries: ReadonlyArray<ViewedMarkUpdate>) => {
    if (entries.length === 0) return;
    const current = now();
    const next = read(current);
    for (const { path, blobHash } of entries) {
      const key = keyFor(workspace, path);
      if (blobHash) next[key] = { blobHash, viewedAt: current };
      else delete next[key];
    }
    marks = next;
    persist();
    emit();
  };
  reload();
  return {
    getSnapshot: () => marks,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    reload,
    prune: () => {
      const current = now();
      if (persistent) {
        let serialized: string | null;
        try { serialized = storage!.getItem(VIEWED_KEY); }
        catch { persistent = false; lastSerialized = undefined; serialized = null; }
        if (persistent && serialized !== null && serialized === lastSerialized) {
          let hasExpired = false;
          for (const key in marks) {
            if (Object.prototype.hasOwnProperty.call(marks, key) && !isValidMark(marks[key], current)) {
              hasExpired = true;
              break;
            }
          }
          if (!hasExpired) return;
        }
      }
      const next = read(current);
      if (JSON.stringify(next) === JSON.stringify(marks)) return;
      marks = next;
      persist();
      emit();
    },
    set: (workspace: string, path: string, blobHash: string | null) => {
      const current = now();
      const next = read(current);
      const key = keyFor(workspace, path);
      if (blobHash) next[key] = { blobHash, viewedAt: current };
      else delete next[key];
      marks = next;
      persist();
      emit();
    },
    setMany,
  };
}

export function viewedStatus(marks: ViewedMarks, workspace: string, file: Pick<ChangedFile, "path" | "blobHash">, now = Date.now()) {
  const mark = marks[keyFor(workspace, file.path)];
  const valid = !!mark && now - mark.viewedAt < VIEWED_TTL && mark.viewedAt <= now && !!file.blobHash;
  return { viewed: valid && mark.blobHash === file.blobHash, changed: valid && mark.blobHash !== file.blobHash };
}

let store: ReturnType<typeof createViewedStore> | undefined;
function viewedStore() {
  if (!store) {
    let storage: Storage | undefined;
    try { storage = localStorage; } catch { /* Storage may be unavailable. */ }
    store = createViewedStore(storage);
  }
  return store;
}

export function useViewedChanges(workspace: string) {
  const store = viewedStore();
  const marks = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(() => {
    store.prune();
    const onStorage = (event: StorageEvent) => { if (event.key === VIEWED_KEY || event.key === null) store.reload(); };
    window.addEventListener("storage", onStorage);
    const timer = window.setInterval(store.prune, 60_000);
    return () => { window.removeEventListener("storage", onStorage); window.clearInterval(timer); };
  }, [store]);
  const status = useCallback((file: ChangedFile) => viewedStatus(marks, workspace, file), [marks, workspace]);
  const set = useCallback((file: ChangedFile, viewed: boolean) => {
    if (file.blobHash) store.set(workspace, file.path, viewed ? file.blobHash : null);
  }, [store, workspace]);
  const setMany = useCallback((files: ReadonlyArray<ChangedFile>, viewed: boolean) => {
    const updates: ViewedMarkUpdate[] = [];
    for (const file of files) {
      if (file.blobHash) updates.push({ path: file.path, blobHash: viewed ? file.blobHash : null });
    }
    if (updates.length > 0) store.setMany(workspace, updates);
  }, [store, workspace]);
  return useMemo(() => ({ status, set, setMany }), [status, set, setMany]);
}
