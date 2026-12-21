import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/**
 * Per-Mac mobile push notification settings backed by `settings.json#mobilePush` in Rust.
 * Evaluated on desktop before calling `/v1/desktop/push/notify` so disabled kinds
 * never leave this Mac or count against Apple APNs / FCM rate limits.
 */
export interface MobilePushSettings {
  enabled: boolean;
  question: boolean;
  approval: boolean;
  finished: boolean;
  failed: boolean;
  usageLimit: boolean;
  prChecksFailed: boolean;
  prMerged: boolean;
}

export type MobilePushKindKey = Exclude<keyof MobilePushSettings, "enabled">;

export const DEFAULT_MOBILE_PUSH_SETTINGS: MobilePushSettings = {
  enabled: true,
  question: true,
  approval: true,
  finished: true,
  failed: true,
  usageLimit: false,
  prChecksFailed: true,
  prMerged: false,
};

let current: MobilePushSettings = { ...DEFAULT_MOBILE_PUSH_SETTINGS };
let loaded = false;
let bootPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function normalize(raw: Partial<MobilePushSettings> | null | undefined): MobilePushSettings {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_MOBILE_PUSH_SETTINGS };
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_MOBILE_PUSH_SETTINGS.enabled,
    question: typeof raw.question === "boolean" ? raw.question : DEFAULT_MOBILE_PUSH_SETTINGS.question,
    approval: typeof raw.approval === "boolean" ? raw.approval : DEFAULT_MOBILE_PUSH_SETTINGS.approval,
    finished: typeof raw.finished === "boolean" ? raw.finished : DEFAULT_MOBILE_PUSH_SETTINGS.finished,
    failed: typeof raw.failed === "boolean" ? raw.failed : DEFAULT_MOBILE_PUSH_SETTINGS.failed,
    usageLimit: typeof raw.usageLimit === "boolean" ? raw.usageLimit : DEFAULT_MOBILE_PUSH_SETTINGS.usageLimit,
    prChecksFailed:
      typeof raw.prChecksFailed === "boolean" ? raw.prChecksFailed : DEFAULT_MOBILE_PUSH_SETTINGS.prChecksFailed,
    prMerged: typeof raw.prMerged === "boolean" ? raw.prMerged : DEFAULT_MOBILE_PUSH_SETTINGS.prMerged,
  };
}

function sameSettings(a: MobilePushSettings, b: MobilePushSettings): boolean {
  return (
    a.enabled === b.enabled &&
    a.question === b.question &&
    a.approval === b.approval &&
    a.finished === b.finished &&
    a.failed === b.failed &&
    a.usageLimit === b.usageLimit &&
    a.prChecksFailed === b.prChecksFailed &&
    a.prMerged === b.prMerged
  );
}

export function mobilePushSettingsSnapshot(): MobilePushSettings {
  return current;
}

export function mobilePushSettingsLoaded(): boolean {
  return loaded;
}

export function subscribeMobilePushSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMobilePushSettings(): MobilePushSettings {
  return useSyncExternalStore(
    subscribeMobilePushSettings,
    mobilePushSettingsSnapshot,
    mobilePushSettingsSnapshot,
  );
}

/** Apply a value received from Rust or tests without calling IPC. */
export function applyMobilePushSettings(next: Partial<MobilePushSettings> | null | undefined): void {
  loaded = true;
  const normalized = normalize(next);
  if (sameSettings(current, normalized)) return;
  current = normalized;
  emit();
}

/** Read `settings.json#mobilePush` from Rust. */
export async function loadMobilePushSettings(): Promise<MobilePushSettings> {
  try {
    const value = await invoke<Partial<MobilePushSettings>>("get_mobile_push_settings");
    applyMobilePushSettings(value);
    return current;
  } catch {
    loaded = true;
    return current;
  }
}

/** Persist `settings.json#mobilePush` in Rust and update immediately in this window. */
export async function setMobilePushSettings(next: MobilePushSettings): Promise<MobilePushSettings> {
  const previous = current;
  const normalized = normalize(next);
  current = normalized;
  loaded = true;
  emit();
  try {
    const saved = await invoke<Partial<MobilePushSettings>>("set_mobile_push_settings", {
      mobilePush: normalized,
    });
    current = normalize(saved);
    emit();
    return current;
  } catch (error) {
    current = previous;
    emit();
    throw error;
  }
}

export async function updateMobilePushSettings(
  patch: Partial<MobilePushSettings>,
): Promise<MobilePushSettings> {
  return setMobilePushSettings({ ...current, ...patch });
}

/** Listen for cross-window or file-watcher updates to `settings.json#mobilePush`. */
export function bootMobilePushNotifications(): Promise<void> {
  return (bootPromise ??= (async () => {
    try {
      await Promise.all([
        listen<Partial<MobilePushSettings>>("mobile_push_settings_changed", ({ payload }) => {
          applyMobilePushSettings(payload);
        }),
        listen("settings_file_changed", () => {
          void loadMobilePushSettings();
        }),
      ]);
    } catch {
      /* event bus unavailable in unit tests */
    }
    await loadMobilePushSettings();
  })());
}
