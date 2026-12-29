import { useSyncExternalStore } from "react";
import { agent, type ModelInfo } from "@/lib/api";
import { prettyModelId, upgradeHint } from "@terminalx/portable/agentSettings";

// The pickers' models, efforts, modes and pending note are shared with the
// phone, which offers the same choices.
export * from "@terminalx/portable/agentSettings";

/** How many models a menu shows of an agent that has no aliases, before the rest folds away. */
const SHOWN_MODELS = 5;

/**
 * The models a menu shows at once, and the ones it folds away: first the aliases, which follow the latest release,
 * or the first few of an agent without them. A model being retired, and the pinned versions, wait in the rest. The
 * chosen one is always in view, and a fold of one is not worth its own row.
 */
export function foldedModels(models: ModelInfo[], chosen: string | null): { main: ModelInfo[]; rest: ModelInfo[] } {
  const latest = models.filter((m) => m.alias);
  const first = latest.length ? latest : models.filter((m) => !upgradeHint(m, models)).slice(0, SHOWN_MODELS);
  const main = models.filter((m) => first.includes(m) || m.id === chosen);
  const rest = models.filter((m) => !main.includes(m));
  return rest.length > 1 ? { main, rest } : { main: models, rest: [] };
}

const MODELS_CACHE_KEY = "terminalx.models.cache.v1";

function readCachedModels(): ModelInfo[] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(MODELS_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ModelInfo[]) : [];
  } catch {
    return [];
  }
}

function writeCachedModels(next: ModelInfo[]): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (next.length > 0) window.localStorage.setItem(MODELS_CACHE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

let models: ModelInfo[] = readCachedModels();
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
        writeCachedModels(models);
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
    writeCachedModels(models);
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

// A CLI started in the shell can report the model that answered without reporting its window.
// Claude Code's defaults: https://code.claude.com/docs/en/model-config#extended-context
const claudeContextWindows: Readonly<Partial<Record<string, number>>> = {
  "claude-fable-5": 1_000_000, "claude-fable-5-1": 1_000_000, "claude-fable-5-2": 1_000_000,
  "claude-mythos-5": 1_000_000, "claude-mythos-5-1": 1_000_000, "claude-mythos-5-2": 1_000_000,
  "claude-opus-5": 1_000_000, "claude-opus-5-5": 1_000_000, "claude-opus-5-6": 1_000_000,
  "claude-opus-4-7": 1_000_000, "claude-opus-4-8": 1_000_000,
  "claude-sonnet-5": 1_000_000, "claude-sonnet-5-5": 1_000_000, "claude-sonnet-5-6": 1_000_000, "claude-haiku-5-5": 1_000_000,
  "claude-opus-4": 200_000, "claude-opus-4-1": 200_000, "claude-opus-4-5": 200_000,
  "claude-sonnet-4": 200_000, "claude-sonnet-4-5": 200_000,
  "claude-haiku-4-5": 200_000,
};

export function estimatedClaudeContextWindow(model: string, used: number, selectedModel: string): number | undefined {
  if (model.endsWith("[1m]")) return 1_000_000;
  const id = model.replace(/-\d{8}$/, "");
  // The response drops the [1m] suffix. For 4.6 the active selection or an
  // occupancy beyond the standard window can still identify the extended variant.
  const family = /^claude-(opus|sonnet)-4-6$/.exec(id)?.[1];
  if (family) {
    const selectedExtended = selectedModel === `${id}[1m]` || selectedModel === `${family}[1m]`;
    return used > 200_000 || selectedExtended ? 1_000_000 : 200_000;
  }
  return Object.hasOwn(claudeContextWindows, id) ? claudeContextWindows[id] : undefined;
}

// Module state lives here; a hot update would lose it, so edits reload the page.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());

const agentSettingsListeners = new Set<() => void>();

/** Ask the app shell to open Settings → Agents, where an agent's sign-in is checked (the empty model picker's way out). */
export function requestAgentSettings() {
  for (const listener of [...agentSettingsListeners]) listener();
}

export function onAgentSettingsRequest(listener: () => void): () => void {
  agentSettingsListeners.add(listener);
  return () => {
    agentSettingsListeners.delete(listener);
  };
}
