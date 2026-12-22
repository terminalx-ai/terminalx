import { useSyncExternalStore } from "react";

/**
 * A switch of agent opens the new agent's tab and waits for the reader: the handoff (the history it is
 * to read) is held here, by tab, until their next message carries it. Kept across restarts, so a switch
 * made before quitting still hands the history over.
 */
const STORAGE_KEY = "terminalx.pendingHandoffs";

let held: Record<string, string> = read();
const listeners = new Set<() => void>();

function read(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function write(next: Record<string, string>) {
  held = next;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage full or unavailable: the handoff is still held for this run.
  }
  for (const listener of listeners) listener();
}

export function holdHandoff(tabId: string, handoff: string) {
  write({ ...held, [tabId]: handoff });
}

export function pendingHandoff(tabId: string): string | undefined {
  return held[tabId];
}

export function releaseHandoff(tabId: string) {
  if (!(tabId in held)) return;
  const { [tabId]: _, ...rest } = held;
  write(rest);
}

/** Let go of what is held for tabs that no longer exist (closed, or their session deleted). */
export function pruneHandoffs(liveTabIds: ReadonlySet<string>) {
  const kept = Object.fromEntries(Object.entries(held).filter(([tabId]) => liveTabIds.has(tabId)));
  if (Object.keys(kept).length !== Object.keys(held).length) write(kept);
}

export function hasHeldHandoffs(): boolean {
  return Object.keys(held).length > 0;
}

// Another window that switched or sent changes what is held: read it again, so neither overwrites the other.
globalThis.addEventListener?.("storage", (event: StorageEvent) => {
  if (event.key !== STORAGE_KEY) return;
  held = read();
  for (const listener of listeners) listener();
});

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function usePendingHandoff(tabId: string): string | undefined {
  return useSyncExternalStore(
    subscribe,
    () => held[tabId],
    () => undefined,
  );
}

/** For tests: start from nothing held. */
export function resetPendingHandoffs() {
  write({});
}
