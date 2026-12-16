/**
 * Persistent 4-Layer Swarm Configuration & Sticky Session Inheritance.
 *
 * Inheritance precedence: Task Override > Session Sticky > Project Default > Global Default > Built-in.
 * Strictly separates persistent launch preferences (`enabled`, `workers`, `coordinatorModel`,
 * `workerModel`, `workspaceMode`, `machineTarget`) from task-specific fields (`goal`, `title`, `rootDir`).
 */

import { useEffect, useSyncExternalStore } from "react";
import { orchestration } from "@/lib/api";
import type { SwarmMachineTarget } from "@/lib/swarmBoard";
import type { SwarmWorkspaceMode } from "@/lib/swarmClient";
import type { OrchestratorPatch, OrchestratorSettings } from "@/types/orchestration";
import { parseMachineTargetToken, parseSwarmCommand, type ParsedSwarmCommand } from "@/lib/swarmCommand";

export const DEFAULT_SWARM_WORKSPACE_MODE: SwarmWorkspaceMode = "inherit";
export const DEFAULT_SWARM_MAX_MEMBERS = 6;
const STORAGE_KEY = "terminalx:swarm-sticky-v1";
const MAX_STORED_SCOPES = 80;

export type SwarmConfigSource = "builtin" | "global" | "project" | "session" | "task";

export interface SwarmStickyConfig {
  enabled?: boolean;
  workers?: number | null;
  coordinatorModel?: string | null;
  workerModel?: string | null;
  workspaceMode?: SwarmWorkspaceMode | null;
  machineTarget?: SwarmMachineTarget | null;
}

export interface EffectiveSwarmConfig {
  enabled: boolean;
  workers: number | null;
  coordinatorModel: string | null;
  workerModel: string | null;
  workspaceMode: SwarmWorkspaceMode;
  machineTarget: SwarmMachineTarget | null;
  maxMembers: number;
  sources: {
    enabled: SwarmConfigSource;
    workers: SwarmConfigSource;
    coordinatorModel: SwarmConfigSource;
    workerModel: SwarmConfigSource;
    workspaceMode: SwarmConfigSource;
    machineTarget: SwarmConfigSource;
  };
}

let cachedMap: Map<string, SwarmStickyConfig> | null = null;
const listeners = new Set<() => void>();
let version = 0;

function readStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function sanitizeWorkspaceMode(raw: unknown): SwarmWorkspaceMode | undefined {
  return raw === "inherit" || raw === "share" || raw === "branch" ? raw : undefined;
}

function sanitizeWorkers(raw: unknown): number | null | undefined {
  if (raw === null) return null;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 15) return raw;
  return undefined;
}

function sanitizeModel(raw: unknown): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? trimmed : null;
  }
  return undefined;
}

function sanitizeTarget(raw: unknown): SwarmMachineTarget | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as { kind?: unknown; hostId?: unknown; label?: unknown };
  if (
    (candidate.kind === "local" || candidate.kind === "ssh" || candidate.kind === "cloud-vm") &&
    typeof candidate.hostId === "string" &&
    candidate.hostId.trim()
  ) {
    return {
      kind: candidate.kind,
      hostId: candidate.hostId.trim(),
      ...(typeof candidate.label === "string" && candidate.label.trim()
        ? { label: candidate.label.trim() }
        : {}),
    };
  }
  return undefined;
}

function sanitizeEntry(raw: unknown): SwarmStickyConfig {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  const next: SwarmStickyConfig = {};
  if (typeof obj.enabled === "boolean") next.enabled = obj.enabled;
  const workers = sanitizeWorkers(obj.workers);
  if (workers !== undefined) next.workers = workers;
  const coord = sanitizeModel(obj.coordinatorModel);
  if (coord !== undefined) next.coordinatorModel = coord;
  const worker = sanitizeModel(obj.workerModel);
  if (worker !== undefined) next.workerModel = worker;
  if (obj.workspaceMode === null) next.workspaceMode = null;
  else {
    const mode = sanitizeWorkspaceMode(obj.workspaceMode);
    if (mode) next.workspaceMode = mode;
  }
  const target = sanitizeTarget(obj.machineTarget);
  if (target !== undefined) next.machineTarget = target;
  return next;
}

function loadMap(): Map<string, SwarmStickyConfig> {
  if (cachedMap) return cachedMap;
  const map = new Map<string, SwarmStickyConfig>();
  const storage = readStorage();
  if (storage) {
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (!k.trim()) continue;
            const clean = sanitizeEntry(v);
            if (Object.keys(clean).length > 0) map.set(k, clean);
          }
        }
      }
    } catch {
      // Corrupt JSON falls back cleanly to empty sticky state.
    }
  }
  cachedMap = map;
  return map;
}

function persistMap(map: Map<string, SwarmStickyConfig>): void {
  while (map.size > MAX_STORED_SCOPES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  const storage = readStorage();
  if (storage) {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(map)));
    } catch {
      // Ignore quota / read-only storage failures gracefully.
    }
  }
  version += 1;
  for (const listener of listeners) listener();
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY) return;
    cachedMap = null;
    version += 1;
    for (const listener of listeners) listener();
  });
}

const EMPTY_CONFIG: SwarmStickyConfig = {};

export function getSwarmStickyConfig(scopeKey: string | null | undefined): SwarmStickyConfig {
  const key = scopeKey?.trim();
  if (!key) return EMPTY_CONFIG;
  return loadMap().get(key) ?? EMPTY_CONFIG;
}

export function setSwarmStickyConfig(
  scopeKey: string | null | undefined,
  patch: Partial<SwarmStickyConfig>,
): void {
  const key = scopeKey?.trim();
  if (!key) return;
  const map = loadMap();
  const prev = map.get(key) ?? {};
  const merged = { ...prev };
  if (patch.enabled !== undefined) merged.enabled = patch.enabled;
  if (patch.workers !== undefined) {
    if (patch.workers === null) delete merged.workers;
    else {
      const w = sanitizeWorkers(patch.workers);
      if (w !== undefined) merged.workers = w;
    }
  }
  if (patch.coordinatorModel !== undefined) {
    const c = sanitizeModel(patch.coordinatorModel);
    if (c === null) delete merged.coordinatorModel;
    else if (c !== undefined) merged.coordinatorModel = c;
  }
  if (patch.workerModel !== undefined) {
    const m = sanitizeModel(patch.workerModel);
    if (m === null) delete merged.workerModel;
    else if (m !== undefined) merged.workerModel = m;
  }
  if (patch.workspaceMode !== undefined) {
    if (patch.workspaceMode === null) delete merged.workspaceMode;
    else {
      const mode = sanitizeWorkspaceMode(patch.workspaceMode);
      if (mode) merged.workspaceMode = mode;
    }
  }
  if (patch.machineTarget !== undefined) {
    const t = sanitizeTarget(patch.machineTarget);
    if (t === null) delete merged.machineTarget;
    else if (t !== undefined) merged.machineTarget = t;
  }
  // Delete and re-insert so active keys move to LRU tail.
  map.delete(key);
  if (Object.keys(merged).length > 0) {
    map.set(key, merged);
  }
  persistMap(map);
}

export function resetSwarmStickyConfig(scopeKey: string | null | undefined): void {
  const key = scopeKey?.trim();
  if (!key) return;
  const map = loadMap();
  if (!map.has(key)) return;
  map.delete(key);
  persistMap(map);
}

export function clearAllSwarmStickyConfigs(): void {
  cachedMap = new Map();
  const storage = readStorage();
  if (storage) {
    try {
      storage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  version += 1;
  for (const listener of listeners) listener();
}

export function promoteSessionStickyToNewSession(
  fromScopeKey: string | null | undefined,
  newSessionId: string | null | undefined,
): void {
  const toKey = newSessionId?.trim();
  if (!toKey) return;
  const from = getSwarmStickyConfig(fromScopeKey);
  if (Object.keys(from).length === 0) return;
  setSwarmStickyConfig(toKey, from);
}

function subscribeSticky(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getStickyVersion(): number {
  return version;
}

function getServerZero(): number {
  return 0;
}

export function useSwarmStickyConfig(scopeKey: string | null | undefined): SwarmStickyConfig {
  useSyncExternalStore(subscribeSticky, getStickyVersion, getServerZero);
  return getSwarmStickyConfig(scopeKey);
}

let cachedOrchSettings: OrchestratorSettings | null = null;
let orchLoadPromise: Promise<void> | null = null;
const orchListeners = new Set<() => void>();
let orchVersion = 0;

function notifyOrchListeners(): void {
  orchVersion += 1;
  for (const l of orchListeners) l();
}

export function getCachedOrchestratorSettings(): OrchestratorSettings | null {
  return cachedOrchSettings;
}

export function clearCachedOrchestratorSettings(): void {
  cachedOrchSettings = null;
  orchLoadPromise = null;
  notifyOrchListeners();
}

export async function refreshOrchestratorSettingsCache(): Promise<OrchestratorSettings | null> {
  if (orchLoadPromise) {
    await orchLoadPromise;
    return cachedOrchSettings;
  }
  const run = (async () => {
    try {
      const next = await orchestration.settings();
      if (next && typeof next === "object") {
        cachedOrchSettings = next;
        notifyOrchListeners();
      }
    } catch {
      // Tests without Tauri invoke or detached contexts keep cached/null safely.
    } finally {
      orchLoadPromise = null;
    }
  })();
  orchLoadPromise = run;
  await run;
  return cachedOrchSettings;
}

export async function saveOrchestratorSwarmPatch(
  patch: OrchestratorPatch,
): Promise<OrchestratorSettings | null> {
  const updated = await orchestration.setSettings(patch);
  if (updated && typeof updated === "object") {
    cachedOrchSettings = updated;
    notifyOrchListeners();
  }
  return cachedOrchSettings;
}

function subscribeOrchSettings(listener: () => void): () => void {
  orchListeners.add(listener);
  return () => orchListeners.delete(listener);
}

function getOrchVersion(): number {
  return orchVersion;
}

export function useCachedOrchestratorSettings(fetchEnabled = true): OrchestratorSettings | null {
  useSyncExternalStore(subscribeOrchSettings, getOrchVersion, getServerZero);
  useEffect(() => {
    if (fetchEnabled && !cachedOrchSettings) {
      void refreshOrchestratorSettingsCache();
    }
  }, [fetchEnabled]);
  return cachedOrchSettings;
}

export function newSessionSwarmScopeKey(opts: {
  projectPath?: string | null;
  cloudWorkspaceKey?: string | null;
  machineId?: string | null;
  quick?: boolean;
}): string {
  if (opts.cloudWorkspaceKey?.trim()) return `new-session:cloud:${opts.cloudWorkspaceKey.trim()}`;
  if (opts.machineId?.trim()) return `new-session:machine:${opts.machineId.trim()}`;
  if (opts.projectPath?.trim()) return `new-session:project:${opts.projectPath.trim()}`;
  return opts.quick ? "new-session:quick" : "new-session:chat";
}

export function formatMachineTargetToken(target: SwarmMachineTarget | null | undefined): string {
  if (!target) return "";
  if (target.kind === "local") return target.hostId && target.hostId !== "local" ? `local:${target.hostId}` : "local";
  return `${target.kind}:${target.hostId}`;
}

export function commitSwarmTaskLaunchToStickyConfig(
  scopeKey: string | null | undefined,
  parsed: Pick<
    ParsedSwarmCommand,
    "goal" | "title" | "rootDir" | "workerCount" | "model" | "coordinatorModel" | "workspaceMode" | "machineTarget" | "once"
  >,
): void {
  if (parsed.once) return;
  const patch: Partial<SwarmStickyConfig> = { enabled: true };
  if (parsed.workerCount !== undefined && Number.isInteger(parsed.workerCount)) {
    patch.workers = parsed.workerCount;
  }
  if (parsed.model) patch.workerModel = parsed.model;
  if (parsed.coordinatorModel) patch.coordinatorModel = parsed.coordinatorModel;
  if (parsed.workspaceMode) patch.workspaceMode = parsed.workspaceMode;
  if (parsed.machineTarget) patch.machineTarget = parsed.machineTarget;
  setSwarmStickyConfig(scopeKey, patch);
}

export interface ResolvedSwarmLaunch {
  parsed: ParsedSwarmCommand;
  explicitCommand: boolean;
}

/**
 * Resolve whether submitting `text` should launch a Swarm task, merging explicit `/swarm`
 * flags over sticky session / project / global defaults without persisting task-specific fields.
 */
export function resolveSwarmTaskLaunch(opts: {
  text: string;
  hasAttachments?: boolean;
  swarmAllowed: boolean;
  effectiveConfig: EffectiveSwarmConfig;
}): ResolvedSwarmLaunch | null {
  const { text, hasAttachments = false, swarmAllowed, effectiveConfig } = opts;
  const parsedCommand = swarmAllowed ? parseSwarmCommand(text) : null;
  if (parsedCommand !== null) {
    const parsed: ParsedSwarmCommand = {
      goal: parsedCommand.goal,
      ...(parsedCommand.title ? { title: parsedCommand.title } : {}),
      ...(parsedCommand.rootDir ? { rootDir: parsedCommand.rootDir } : {}),
      ...(parsedCommand.once ? { once: true } : {}),
      workerCount:
        parsedCommand.workerCount ??
        (effectiveConfig.workers !== null ? effectiveConfig.workers : undefined),
      model: parsedCommand.model ?? (effectiveConfig.workerModel || undefined),
      coordinatorModel:
        parsedCommand.coordinatorModel ?? (effectiveConfig.coordinatorModel || undefined),
      workspaceMode: parsedCommand.workspaceMode ?? effectiveConfig.workspaceMode,
      machineTarget:
        parsedCommand.machineTarget ?? (effectiveConfig.machineTarget || undefined),
    };
    return { parsed, explicitCommand: true };
  }

  const trimmed = text.trim();
  if (!swarmAllowed || !effectiveConfig.enabled) return null;
  if (!trimmed && !hasAttachments) return null;
  if (trimmed.startsWith("/")) return null;

  const parsed: ParsedSwarmCommand = {
    goal: trimmed,
    ...(effectiveConfig.workers !== null ? { workerCount: effectiveConfig.workers } : {}),
    ...(effectiveConfig.workerModel ? { model: effectiveConfig.workerModel } : {}),
    ...(effectiveConfig.coordinatorModel
      ? { coordinatorModel: effectiveConfig.coordinatorModel }
      : {}),
    workspaceMode: effectiveConfig.workspaceMode,
    ...(effectiveConfig.machineTarget ? { machineTarget: effectiveConfig.machineTarget } : {}),
  };
  return { parsed, explicitCommand: false };
}

/**
 * Resolve effective Swarm configuration across Global -> Project -> Session Sticky -> Task Override.
 */
export function resolveEffectiveSwarmConfig(opts: {
  global?: OrchestratorSettings | null;
  projectPath?: string | null;
  session?: SwarmStickyConfig | null;
  taskOverride?: SwarmStickyConfig | null;
}): EffectiveSwarmConfig {
  const global = opts.global ?? null;
  const project =
    opts.projectPath && global?.projects
      ? global.projects[opts.projectPath] ?? null
      : null;
  const session = opts.session ?? null;
  const task = opts.taskOverride ?? null;

  const pick = <T,>(
    taskVal: T | null | undefined,
    sessionVal: T | null | undefined,
    projectVal: T | null | undefined,
    globalVal: T | null | undefined,
    builtinVal: T,
  ): { value: T; source: SwarmConfigSource } => {
    if (taskVal !== undefined && taskVal !== null) return { value: taskVal, source: "task" };
    if (sessionVal !== undefined && sessionVal !== null) return { value: sessionVal, source: "session" };
    if (projectVal !== undefined && projectVal !== null) return { value: projectVal, source: "project" };
    if (globalVal !== undefined && globalVal !== null) return { value: globalVal, source: "global" };
    return { value: builtinVal, source: "builtin" };
  };

  const enabledRes = pick<boolean>(
    task?.enabled,
    session?.enabled,
    project?.swarmEnabledByDefault,
    global?.swarmEnabledByDefault,
    false,
  );
  const workersRes = pick<number | null>(
    task?.workers,
    session?.workers,
    project?.swarmDefaultWorkers,
    global?.swarmDefaultWorkers,
    null,
  );
  const coordRes = pick<string | null>(
    task?.coordinatorModel,
    session?.coordinatorModel,
    project?.swarmCoordinatorModel,
    global?.swarmCoordinatorModel,
    null,
  );
  const workerModelRes = pick<string | null>(
    task?.workerModel,
    session?.workerModel,
    project?.swarmWorkerModel,
    global?.swarmWorkerModel,
    null,
  );
  const workspaceRes = pick<SwarmWorkspaceMode>(
    task?.workspaceMode,
    session?.workspaceMode,
    project?.swarmWorkspaceMode,
    global?.swarmWorkspaceMode,
    DEFAULT_SWARM_WORKSPACE_MODE,
  );

  const projectTarget = project?.swarmDefaultTarget
    ? parseMachineTargetToken(project.swarmDefaultTarget) ?? null
    : undefined;
  const globalTarget = global?.swarmDefaultTarget
    ? parseMachineTargetToken(global.swarmDefaultTarget) ?? null
    : undefined;
  const targetRes = pick<SwarmMachineTarget | null>(
    task?.machineTarget,
    session?.machineTarget,
    projectTarget,
    globalTarget,
    null,
  );

  const maxMembers =
    project?.swarmMaxMembers ?? global?.swarmMaxMembers ?? DEFAULT_SWARM_MAX_MEMBERS;

  return {
    enabled: enabledRes.value,
    workers: workersRes.value,
    coordinatorModel: coordRes.value,
    workerModel: workerModelRes.value,
    workspaceMode: workspaceRes.value,
    machineTarget: targetRes.value,
    maxMembers,
    sources: {
      enabled: enabledRes.source,
      workers: workersRes.source,
      coordinatorModel: coordRes.source,
      workerModel: workerModelRes.source,
      workspaceMode: workspaceRes.source,
      machineTarget: targetRes.source,
    },
  };
}
