import { useSyncExternalStore } from "react";
import { agent, type ModelInfo } from "@/lib/api";
import { prettyModelId } from "@terminalx/portable/agentSettings";

// The pickers' models, efforts, modes and pending note are shared with the
// phone, which offers the same choices.
export * from "@terminalx/portable/agentSettings";

let models: ModelInfo[] = [];
const listeners = new Set<() => void>();
let loading: Promise<void> | null = null;
/** True once an agent list has been read: an empty one is then an answer, not a wait. */
let loaded = false;

export function loadModels() {
  if (!loading) {
    loading = Promise.resolve()
      .then(() => agent.listModels())
      .then((m) => {
        models = Array.isArray(m) ? m : [];
        loaded = true;
        for (const l of listeners) l();
      })
      .catch(() => {
        // Not an answer, but nothing more is coming: the picker offers a retry rather than waiting.
        loaded = true;
        for (const l of listeners) l();
      });
  }
  return loading;
}

/** Re-read the list from the agents themselves; the picker does this as it opens. */
export async function refreshModels() {
  try {
    models = await agent.listModels(true);
    loaded = true;
    for (const l of listeners) l();
  } catch {
    /* keep whatever was known */
  }
}

function subscribeAndLoadModels(cb: () => void) {
  listeners.add(cb);
  void loadModels();
  return () => { listeners.delete(cb); };
}

function subscribeModels(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function getModelsSnapshot(): ModelInfo[] {
  return models;
}

function getModelsLoadedSnapshot(): boolean {
  return loaded;
}

export function useModels(harness?: string): ModelInfo[] {
  const all = useSyncExternalStore(subscribeAndLoadModels, getModelsSnapshot, getModelsSnapshot);
  return harness ? all.filter((m) => m.harness === harness) : all;
}

/** False until the first read of the agents' models has come back. */
export function useModelsLoaded(): boolean {
  return useSyncExternalStore(subscribeModels, getModelsLoadedSnapshot, getModelsLoadedSnapshot);
}

export function modelLabel(harness: string, id: string): string {
  const m = models.find((x) => x.harness === harness && x.id === id);
  return m?.label ?? prettyModelId(id);
}

// Module state lives here; a hot update would lose it, so edits reload the page.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());

const agentSettingsListeners = new Set<() => void>();

/** Ask the app shell to open Settings › Agents, where an agent's sign-in is checked (the empty model picker's way out). */
export function requestAgentSettings() {
  for (const listener of [...agentSettingsListeners]) listener();
}

export function onAgentSettingsRequest(listener: () => void): () => void {
  agentSettingsListeners.add(listener);
  return () => {
    agentSettingsListeners.delete(listener);
  };
}
