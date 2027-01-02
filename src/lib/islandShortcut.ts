import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { islandShortcut, type IslandStatus } from "@/lib/api";

/**
 * The island's system-wide shortcut state, mirrored from the Rust backend (`island_status`).
 */
interface State {
  status: IslandStatus | null;
}

let state: State = { status: null };
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

function set(patch: Partial<State>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function useIslandShortcut(): State {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

let booted: Promise<void> | null = null;

export function bootIslandShortcut(): Promise<void> {
  return (booted ??= (async () => {
    try {
      await listen<IslandStatus>("island_status", (event) => set({ status: event.payload }));
      set({ status: await islandShortcut.status() });
    } catch {
      /* outside a webview */
    }
  })());
}

export async function saveIslandShortcutSettings(patch: { shortcut?: string }): Promise<IslandStatus> {
  const status = await islandShortcut.setSettings(patch);
  set({ status });
  return status;
}

/** Tests only. */
export function resetIslandShortcut(patch: Partial<State> = {}) {
  booted = null;
  state = { status: null, ...patch };
  for (const listener of listeners) listener();
}
