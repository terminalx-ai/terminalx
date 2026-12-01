import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/**
 * Desktop notifications setting backed by `settings.json#notifications` in Rust (PRO-147).
 * Honoured immediately in `src/lib/notify.ts` without requiring a restart.
 */
let enabled = true;
let loaded = false;
let bootPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function desktopNotificationsEnabled(): boolean {
  return enabled;
}

export function desktopNotificationsLoaded(): boolean {
  return loaded;
}

export function subscribeDesktopNotifications(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useDesktopNotifications(): boolean {
  return useSyncExternalStore(
    subscribeDesktopNotifications,
    desktopNotificationsEnabled,
    desktopNotificationsEnabled,
  );
}

/** Apply a value received from Rust or tests without calling IPC. */
export function applyDesktopNotifications(next: boolean): void {
  loaded = true;
  if (enabled === next) return;
  enabled = next;
  emit();
}

/** Read `settings.json#notifications` from Rust. */
export async function loadDesktopNotifications(): Promise<boolean> {
  try {
    const value = await invoke<boolean>("get_notifications_enabled");
    applyDesktopNotifications(value !== false);
    return enabled;
  } catch {
    loaded = true;
    return enabled;
  }
}

/** Toggle `settings.json#notifications` in Rust and update immediately in this window. */
export async function setDesktopNotifications(next: boolean): Promise<boolean> {
  const previous = enabled;
  enabled = next;
  loaded = true;
  emit();
  try {
    const saved = await invoke<boolean>("set_notifications_enabled", { enabled: next });
    enabled = saved !== false;
    emit();
    return enabled;
  } catch (error) {
    enabled = previous;
    emit();
    throw error;
  }
}

/** Listen for cross-window or file-watcher updates to `settings.json#notifications`. */
export function bootDesktopNotifications(): Promise<void> {
  return (bootPromise ??= (async () => {
    try {
      await Promise.all([
        listen<boolean>("notifications_setting_changed", ({ payload }) => {
          applyDesktopNotifications(payload !== false);
        }),
        listen("settings_file_changed", () => {
          void loadDesktopNotifications();
        }),
      ]);
    } catch {
      /* event bus unavailable in unit tests */
    }
    await loadDesktopNotifications();
  })());
}
