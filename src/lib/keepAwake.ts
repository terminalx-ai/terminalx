import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { hasWorkingTabs } from "@/lib/idleUpdate";
import { isMac } from "@/lib/platform";
import { subscribeSessions } from "@/lib/sessions";

export interface KeepAwakeStatus {
  supported: boolean;
  agentsEnabled: boolean;
  holding: boolean;
  reasons: string[];
  onAcPower: boolean;
  batteryPercent: number | null;
}

const INITIAL: KeepAwakeStatus = {
  supported: isMac,
  agentsEnabled: true,
  holding: false,
  reasons: [],
  onAcPower: true,
  batteryPercent: null,
};

let status: KeepAwakeStatus = INITIAL;
let lastWorking: boolean | null = null;
let bootPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function getKeepAwakeStatus(): KeepAwakeStatus {
  return status;
}

export function subscribeKeepAwake(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useKeepAwake(): KeepAwakeStatus {
  return useSyncExternalStore(subscribeKeepAwake, getKeepAwakeStatus, getKeepAwakeStatus);
}

export function applyKeepAwakeStatus(next: KeepAwakeStatus): void {
  status = next;
  emit();
}

export async function loadKeepAwakeStatus(): Promise<KeepAwakeStatus> {
  try {
    const next = await invoke<KeepAwakeStatus>("keep_awake_status");
    applyKeepAwakeStatus(next);
  } catch {
    /* keep initial/last known state when native backend is absent in unit tests */
  }
  return status;
}

export async function setKeepAwakeAgents(enabled: boolean): Promise<KeepAwakeStatus> {
  const previous = status;
  status = { ...status, agentsEnabled: enabled };
  emit();
  try {
    const next = await invoke<KeepAwakeStatus>("set_keep_awake_agents", { enabled });
    applyKeepAwakeStatus(next);
    return next;
  } catch (error) {
    status = previous;
    emit();
    throw error;
  }
}

export async function syncAgentsWorking(working: boolean): Promise<void> {
  if (lastWorking === working) return;
  lastWorking = working;
  try {
    const next = await invoke<KeepAwakeStatus>("set_agents_working", { working });
    applyKeepAwakeStatus(next);
  } catch {
    /* ignore in tests without Rust backend */
  }
}

export function bootKeepAwake(): Promise<void> {
  return (bootPromise ??= (async () => {
    try {
      await Promise.all([
        listen<KeepAwakeStatus>("keep_awake_changed", ({ payload }) => applyKeepAwakeStatus(payload)),
        listen("pairing_status", () => { void loadKeepAwakeStatus(); }),
        listen("settings_file_changed", () => { void loadKeepAwakeStatus(); }),
      ]);
    } catch {
      /* event bus unavailable in unit tests */
    }
    subscribeSessions(() => {
      void syncAgentsWorking(hasWorkingTabs());
    });
    await loadKeepAwakeStatus();
    await syncAgentsWorking(hasWorkingTabs());
  })());
}
