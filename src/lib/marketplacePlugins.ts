import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { ALL_CATALOG_ITEMS, resolvePluginDetail } from "@/lib/pluginCatalog";

const MARKETPLACE_STATE_KEY = "terminalx.plugins.marketplaceState";

export interface MarketplacePluginState {
  added: string[];
  disabled: string[];
}

export interface ActivePluginSlashCommand {
  /** Command name without leading slash (e.g. `gdocs`, `gsheets`, `gmail`). */
  name: string;
  description: string;
  pluginName: string;
  pluginTitle: string;
  icon: string;
  tint: string;
}

const EMPTY_STATE: MarketplacePluginState = { added: [], disabled: [] };

function normalizeState(raw: Partial<MarketplacePluginState> | null | undefined): MarketplacePluginState {
  const dedupe = (items: unknown): string[] => {
    if (!Array.isArray(items)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  };
  return {
    added: dedupe(raw?.added),
    disabled: dedupe(raw?.disabled),
  };
}

function statesEqual(a: MarketplacePluginState, b: MarketplacePluginState): boolean {
  return (
    a.added.length === b.added.length
    && a.disabled.length === b.disabled.length
    && a.added.every((v, i) => v === b.added[i])
    && a.disabled.every((v, i) => v === b.disabled[i])
  );
}

function readFromStorage(): MarketplacePluginState {
  try {
    if (typeof window === "undefined" || !window.localStorage) return EMPTY_STATE;
    const raw = window.localStorage.getItem(MARKETPLACE_STATE_KEY);
    if (!raw) return EMPTY_STATE;
    return normalizeState(JSON.parse(raw) as Partial<MarketplacePluginState>);
  } catch {
    return EMPTY_STATE;
  }
}

function writeToStorage(next: MarketplacePluginState): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(MARKETPLACE_STATE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function persistToBackend(next: MarketplacePluginState): void {
  void Promise.resolve()
    .then(() => invoke<MarketplacePluginState>("marketplace_plugins_set", {
      added: [...next.added],
      disabled: [...next.disabled],
    }))
    .catch(() => {
      // Ignore outside Tauri runtime (e.g., pure browser preview or jsdom tests).
    });
}

let snapshot: MarketplacePluginState = readFromStorage();
let storageLoadedRaw: string | null | undefined = undefined;
let mutationEpoch = 0;
let hydratedFromBackend = false;
let hydrationInFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function syncFromStorageIfChanged(): MarketplacePluginState {
  try {
    if (typeof window === "undefined" || !window.localStorage) return snapshot;
    const raw = window.localStorage.getItem(MARKETPLACE_STATE_KEY);
    if (raw !== storageLoadedRaw) {
      storageLoadedRaw = raw;
      snapshot = readFromStorage();
    }
  } catch {
    // Keep existing snapshot.
  }
  return snapshot;
}

function applyState(next: MarketplacePluginState, persistBackend: boolean): void {
  const normalized = normalizeState(next);
  snapshot = normalized;
  writeToStorage(normalized);
  try {
    storageLoadedRaw = typeof window !== "undefined" && window.localStorage
      ? window.localStorage.getItem(MARKETPLACE_STATE_KEY)
      : null;
  } catch {
    storageLoadedRaw = null;
  }
  if (persistBackend) {
    mutationEpoch += 1;
    persistToBackend(normalized);
  }
  for (const listener of listeners) listener();
}

/**
 * Hydrate Marketplace plugin state from Rust app config (`~/.raccoon/marketplace-plugins.json`).
 * If Rust config is empty while `localStorage` already has entries (pre-Phase-2 migration),
 * pushes the local entries into Rust config so they survive webview resets.
 */
export function hydrateMarketplacePlugins(): Promise<void> {
  if (hydratedFromBackend) return Promise.resolve();
  if (hydrationInFlight) return hydrationInFlight;

  const epochAtStart = mutationEpoch;
  hydrationInFlight = Promise.resolve()
    .then(() => invoke<MarketplacePluginState>("marketplace_plugins_get"))
    .then((remote) => {
      hydratedFromBackend = true;
      if (!remote || mutationEpoch !== epochAtStart) return;
      const remoteState = normalizeState(remote);
      const localState = getMarketplacePluginState();
      if (remoteState.added.length === 0 && remoteState.disabled.length === 0) {
        if (localState.added.length > 0 || localState.disabled.length > 0) {
          persistToBackend(localState);
        }
        return;
      }
      if (!statesEqual(localState, remoteState)) {
        applyState(remoteState, false);
      }
    })
    .catch(() => {
      // Outside Tauri (browser dev preview / jsdom unit tests): fall back to localStorage cleanly.
    })
    .finally(() => {
      hydrationInFlight = null;
    });

  return hydrationInFlight;
}

export function getMarketplacePluginState(): MarketplacePluginState {
  return syncFromStorageIfChanged();
}

export function subscribeMarketplacePlugins(listener: () => void): () => void {
  listeners.add(listener);
  void hydrateMarketplacePlugins();
  const onStorage = (event: StorageEvent) => {
    if (event.key !== MARKETPLACE_STATE_KEY) return;
    syncFromStorageIfChanged();
    listener();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function useMarketplacePlugins(): MarketplacePluginState {
  return useSyncExternalStore(
    subscribeMarketplacePlugins,
    getMarketplacePluginState,
    () => EMPTY_STATE,
  );
}

export function addMarketplacePlugin(name: string): void {
  const prev = getMarketplacePluginState();
  applyState(
    {
      added: prev.added.includes(name) ? prev.added : [...prev.added, name],
      disabled: prev.disabled.filter((item) => item !== name),
    },
    true,
  );
}

export function setMarketplacePluginDisabled(name: string, disabled: boolean): void {
  const prev = getMarketplacePluginState();
  applyState(
    {
      added: prev.added.includes(name) ? prev.added : [...prev.added, name],
      disabled: disabled
        ? (prev.disabled.includes(name) ? prev.disabled : [...prev.disabled, name])
        : prev.disabled.filter((item) => item !== name),
    },
    true,
  );
}

export function removeMarketplacePlugin(name: string): void {
  const prev = getMarketplacePluginState();
  applyState(
    {
      added: prev.added.filter((item) => item !== name),
      disabled: prev.disabled.filter((item) => item !== name),
    },
    true,
  );
}

/** Return slash commands for every added, enabled Marketplace plugin (e.g. `/gdocs`, `/gsheets`, `/gmail`). */
export function getActivePluginSlashCommands(state: MarketplacePluginState): ActivePluginSlashCommand[] {
  if (state.added.length === 0) return [];
  const addedSet = new Set(state.added);
  const disabledSet = new Set(state.disabled);
  const seen = new Set<string>();
  const commands: ActivePluginSlashCommand[] = [];

  for (const item of ALL_CATALOG_ITEMS) {
    if (!addedSet.has(item.name) || disabledSet.has(item.name)) continue;
    const detail = resolvePluginDetail(item);
    for (const entry of detail.commands) {
      const normalized = entry.command.replace(/^\/+/, "").trim();
      if (!normalized || seen.has(normalized.toLowerCase())) continue;
      seen.add(normalized.toLowerCase());
      commands.push({
        name: normalized,
        description: entry.description,
        pluginName: item.name,
        pluginTitle: item.title,
        icon: item.icon,
        tint: item.tint,
      });
    }
  }
  return commands;
}
