/**
 * Persistent 4-Layer Swarm Configuration & Sticky Session Inheritance.
 *
 * Inheritance precedence: Task Override > Session Sticky > Project Default > Global Default > Built-in.
 * Strictly separates persistent launch preferences (`enabled`, `workers`, `coordinatorModel`,
 * `workerModel`, `workspaceMode`, `machineTarget`) from task-specific fields (`goal`, `title`, `rootDir`).
 */

import { useEffect, useRef, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { orchestration, workspaceConnection, type WorkspaceTarget } from "@/lib/api";
import type { SwarmMachineTarget } from "@/lib/swarmBoard";
import type { SwarmRpcClient, SwarmTransportTarget, SwarmWorkspaceMode } from "@/lib/swarmClient";
import type { RuntimeSwarmStickyConfig } from "@terminalx/portable/workspace";
import type { OrchestratorPatch, OrchestratorSettings } from "@/types/orchestration";
import { parseMachineTargetToken, parseSwarmCommand, type ParsedSwarmCommand } from "@/lib/swarmCommand";

export const DEFAULT_SWARM_WORKSPACE_MODE: SwarmWorkspaceMode = "inherit";
export const DEFAULT_SWARM_MAX_MEMBERS = 6;
export const SWARM_STICKY_UPDATED_EVENT = "swarm_sticky_updated";
const STORAGE_KEY = "terminalx:swarm-sticky-v1";
const MAX_STORED_SCOPES = 80;

export type SwarmConfigSource = "builtin" | "global" | "project" | "session" | "task";

export interface SwarmStickyConfig {
  enabled?: boolean;
  workers?: number | null;
  coordinatorAgent?: string | null;
  coordinatorModel?: string | null;
  coordinatorEffort?: string | null;
  workerAgent?: string | null;
  workerModel?: string | null;
  workerEffort?: string | null;
  workspaceMode?: SwarmWorkspaceMode | null;
  machineTarget?: SwarmMachineTarget | null;
}

export interface EffectiveSwarmConfig {
  enabled: boolean;
  workers: number | null;
  coordinatorAgent: string | null;
  coordinatorModel: string | null;
  coordinatorEffort: string | null;
  workerAgent: string | null;
  workerModel: string | null;
  workerEffort: string | null;
  workspaceMode: SwarmWorkspaceMode;
  machineTarget: SwarmMachineTarget | null;
  maxMembers: number;
  sources: {
    enabled: SwarmConfigSource;
    workers: SwarmConfigSource;
    coordinatorAgent: SwarmConfigSource;
    coordinatorModel: SwarmConfigSource;
    coordinatorEffort: SwarmConfigSource;
    workerAgent: SwarmConfigSource;
    workerModel: SwarmConfigSource;
    workerEffort: SwarmConfigSource;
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
    (candidate.kind === "local" ||
      candidate.kind === "auto" ||
      candidate.kind === "machine" ||
      candidate.kind === "ssh" ||
      candidate.kind === "cloud-vm") &&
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
  const coordAgent = sanitizeModel(obj.coordinatorAgent);
  if (coordAgent !== undefined) next.coordinatorAgent = coordAgent;
  const coord = sanitizeModel(obj.coordinatorModel);
  if (coord !== undefined) next.coordinatorModel = coord;
  const coordEffort = sanitizeModel(obj.coordinatorEffort);
  if (coordEffort !== undefined) next.coordinatorEffort = coordEffort;
  const workerAgent = sanitizeModel(obj.workerAgent);
  if (workerAgent !== undefined) next.workerAgent = workerAgent;
  const worker = sanitizeModel(obj.workerModel);
  if (worker !== undefined) next.workerModel = worker;
  const workerEffort = sanitizeModel(obj.workerEffort);
  if (workerEffort !== undefined) next.workerEffort = workerEffort;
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

const mutationEpoch = new Map<string, number>();
const scopeRemoteTargets = new Map<string, { target: SwarmTransportTarget; count: number }>();
let localStickyMountCount = 0;
let localStickyUnlisten: (() => void) | null = null;
let localStickySubscribing = false;

function bumpMutationEpoch(key: string): number {
  const next = (mutationEpoch.get(key) ?? 0) + 1;
  mutationEpoch.set(key, next);
  return next;
}

function stickyConfigsEqual(a: SwarmStickyConfig, b: SwarmStickyConfig): boolean {
  return (
    a.enabled === b.enabled &&
    a.workers === b.workers &&
    a.coordinatorAgent === b.coordinatorAgent &&
    a.coordinatorModel === b.coordinatorModel &&
    a.coordinatorEffort === b.coordinatorEffort &&
    a.workerAgent === b.workerAgent &&
    a.workerModel === b.workerModel &&
    a.workerEffort === b.workerEffort &&
    a.workspaceMode === b.workspaceMode &&
    a.machineTarget?.kind === b.machineTarget?.kind &&
    a.machineTarget?.hostId === b.machineTarget?.hostId &&
    a.machineTarget?.label === b.machineTarget?.label
  );
}

function applyServerStickyConfig(scopeKey: string, rawConfig: unknown): SwarmStickyConfig {
  const key = scopeKey.trim();
  if (!key) return EMPTY_CONFIG;
  const clean = sanitizeEntry(rawConfig);
  const map = loadMap();
  const prev = map.get(key) ?? EMPTY_CONFIG;
  if (stickyConfigsEqual(prev, clean)) {
    return prev;
  }
  map.delete(key);
  if (Object.keys(clean).length > 0) {
    map.set(key, clean);
  }
  persistMap(map);
  return getSwarmStickyConfig(key);
}

function isRpcClientLike(value: unknown): value is SwarmRpcClient {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as SwarmRpcClient).hasCapability === "function",
  );
}

function isWorkspaceTargetLike(value: unknown): value is WorkspaceTarget {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "local" || kind === "cloud" || kind === "machine";
}

function parseRemoteStickyTarget(remoteTarget?: SwarmTransportTarget): {
  isRemote: boolean;
  client: SwarmRpcClient | null;
  target: WorkspaceTarget | null;
  targetKey: string;
} {
  if (!remoteTarget) {
    return { isRemote: false, client: null, target: null, targetKey: "" };
  }
  if (isRpcClientLike(remoteTarget)) {
    return { isRemote: true, client: remoteTarget, target: null, targetKey: "client" };
  }
  if (isWorkspaceTargetLike(remoteTarget)) {
    if (remoteTarget.kind === "local") {
      return { isRemote: false, client: null, target: remoteTarget, targetKey: "" };
    }
    const targetKey =
      remoteTarget.kind === "machine"
        ? `machine:${remoteTarget.machineId}:${remoteTarget.projectId ?? ""}`
        : `cloud:${remoteTarget.organizationId}:${remoteTarget.workspaceId}`;
    return { isRemote: true, client: null, target: remoteTarget, targetKey };
  }
  const target = remoteTarget.target ?? null;
  const client = remoteTarget.client ?? null;
  const hasRemoteTarget = Boolean(target && target.kind !== "local");
  const isRemote = Boolean(remoteTarget.remote || client || hasRemoteTarget);
  const targetKey =
    target && target.kind !== "local"
      ? target.kind === "machine"
        ? `machine:${target.machineId}:${target.projectId ?? ""}`
        : `cloud:${target.organizationId}:${target.workspaceId}`
      : "";
  return { isRemote, client, target, targetKey };
}

async function resolveStickyRpcClient(remoteTarget?: SwarmTransportTarget): Promise<{
  isRemote: boolean;
  client: SwarmRpcClient | null;
}> {
  const parsed = parseRemoteStickyTarget(remoteTarget);
  if (!parsed.isRemote) {
    return { isRemote: false, client: null };
  }
  let client = parsed.client;
  if (!client && parsed.target && parsed.target.kind !== "local") {
    try {
      const connection = await workspaceConnection(parsed.target, "connect");
      client = connection?.client ?? null;
    } catch {
      client = null;
    }
  }
  if (!client || !client.hasCapability("swarm/1")) {
    return { isRemote: true, client: null };
  }
  return { isRemote: true, client };
}

async function persistStickyToBackend(
  key: string,
  op: { kind: "patch"; patch: Partial<SwarmStickyConfig> } | { kind: "reset" },
  remoteTarget: SwarmTransportTarget | undefined,
  epoch: number,
): Promise<void> {
  try {
    const resolved = await resolveStickyRpcClient(remoteTarget);
    if (resolved.isRemote) {
      if (!resolved.client) {
        return;
      }
      const unifiedSwarm = (resolved.client as unknown as {
        swarm?: {
          setSticky?: (params: Record<string, unknown>) => Promise<unknown>;
        };
      }).swarm;
      if (typeof resolved.client.setSwarmSticky === "function") {
        const res =
          op.kind === "reset"
            ? await resolved.client.setSwarmSticky({ scopeKey: key, reset: true })
            : await resolved.client.setSwarmSticky({
                scopeKey: key,
                config: op.patch as unknown as RuntimeSwarmStickyConfig,
              });
        if ((mutationEpoch.get(key) ?? 0) === epoch && res && typeof res === "object" && "config" in res) {
          applyServerStickyConfig(res.scopeKey || key, res.config);
        }
      } else if (typeof unifiedSwarm?.setSticky === "function") {
        const res =
          op.kind === "reset"
            ? await unifiedSwarm.setSticky({ scopeKey: key, reset: true })
            : await unifiedSwarm.setSticky({ scopeKey: key, config: op.patch });
        if ((mutationEpoch.get(key) ?? 0) === epoch && res && typeof res === "object") {
          const payload = "config" in res ? (res as { config: unknown }).config : res;
          applyServerStickyConfig(key, payload);
        }
      }
      return;
    }

    const res =
      op.kind === "reset"
        ? await invoke<SwarmStickyConfig>("swarm_set_sticky", { scopeKey: key, reset: true })
        : await invoke<SwarmStickyConfig>("swarm_set_sticky", { scopeKey: key, patch: op.patch });
    if (
      (mutationEpoch.get(key) ?? 0) === epoch &&
      res &&
      typeof res === "object" &&
      !Array.isArray(res)
    ) {
      applyServerStickyConfig(key, res);
    }
  } catch {
    // Keep optimistic localStorage cache intact in offline/mock/jsdom contexts.
  }
}

export async function syncSwarmStickyConfig(
  scopeKey: string | null | undefined,
  remoteTarget?: SwarmTransportTarget,
): Promise<SwarmStickyConfig> {
  const key = scopeKey?.trim();
  if (!key) return EMPTY_CONFIG;
  const epochBefore = mutationEpoch.get(key) ?? 0;

  try {
    const resolved = await resolveStickyRpcClient(remoteTarget);
    if (resolved.isRemote) {
      if (!resolved.client) {
        return getSwarmStickyConfig(key);
      }
      const unifiedSwarm = (resolved.client as unknown as {
        swarm?: {
          getSticky?: (params: Record<string, unknown>) => Promise<unknown>;
        };
      }).swarm;
      if (typeof resolved.client.getSwarmSticky === "function") {
        const res = await resolved.client.getSwarmSticky({ scopeKey: key });
        if ((mutationEpoch.get(key) ?? 0) === epochBefore && res && typeof res === "object" && "config" in res) {
          return applyServerStickyConfig(res.scopeKey || key, res.config);
        }
      } else if (typeof unifiedSwarm?.getSticky === "function") {
        const res = await unifiedSwarm.getSticky({ scopeKey: key });
        if ((mutationEpoch.get(key) ?? 0) === epochBefore && res && typeof res === "object") {
          const payload = "config" in res ? (res as { config: unknown }).config : res;
          return applyServerStickyConfig(key, payload);
        }
      }
      return getSwarmStickyConfig(key);
    }

    const raw = await invoke<SwarmStickyConfig>("swarm_get_sticky", { scopeKey: key });
    if (
      (mutationEpoch.get(key) ?? 0) === epochBefore &&
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw)
    ) {
      return applyServerStickyConfig(key, raw);
    }
  } catch {
    // Graceful fallback to optimistic localStorage cache.
  }
  return getSwarmStickyConfig(key);
}

export function getSwarmStickyConfig(scopeKey: string | null | undefined): SwarmStickyConfig {
  const key = scopeKey?.trim();
  if (!key) return EMPTY_CONFIG;
  return loadMap().get(key) ?? EMPTY_CONFIG;
}

export function setSwarmStickyConfig(
  scopeKey: string | null | undefined,
  patch: Partial<SwarmStickyConfig>,
  remoteTarget?: SwarmTransportTarget,
): void {
  const key = scopeKey?.trim();
  if (!key) return;
  const epoch = bumpMutationEpoch(key);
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
  if (patch.coordinatorAgent !== undefined) {
    const ca = sanitizeModel(patch.coordinatorAgent);
    if (ca === null) delete merged.coordinatorAgent;
    else if (ca !== undefined) merged.coordinatorAgent = ca;
  }
  if (patch.coordinatorModel !== undefined) {
    const c = sanitizeModel(patch.coordinatorModel);
    if (c === null) delete merged.coordinatorModel;
    else if (c !== undefined) merged.coordinatorModel = c;
  }
  if (patch.coordinatorEffort !== undefined) {
    const ce = sanitizeModel(patch.coordinatorEffort);
    if (ce === null) delete merged.coordinatorEffort;
    else if (ce !== undefined) merged.coordinatorEffort = ce;
  }
  if (patch.workerAgent !== undefined) {
    const wa = sanitizeModel(patch.workerAgent);
    if (wa === null) delete merged.workerAgent;
    else if (wa !== undefined) merged.workerAgent = wa;
  }
  if (patch.workerModel !== undefined) {
    const m = sanitizeModel(patch.workerModel);
    if (m === null) delete merged.workerModel;
    else if (m !== undefined) merged.workerModel = m;
  }
  if (patch.workerEffort !== undefined) {
    const we = sanitizeModel(patch.workerEffort);
    if (we === null) delete merged.workerEffort;
    else if (we !== undefined) merged.workerEffort = we;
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

  const effectiveRemote =
    remoteTarget !== undefined ? remoteTarget : scopeRemoteTargets.get(key)?.target;
  void persistStickyToBackend(key, { kind: "patch", patch }, effectiveRemote, epoch);
}

export function resetSwarmStickyConfig(
  scopeKey: string | null | undefined,
  remoteTarget?: SwarmTransportTarget,
): void {
  const key = scopeKey?.trim();
  if (!key) return;
  const epoch = bumpMutationEpoch(key);
  const map = loadMap();
  if (map.has(key)) {
    map.delete(key);
    persistMap(map);
  }
  const effectiveRemote =
    remoteTarget !== undefined ? remoteTarget : scopeRemoteTargets.get(key)?.target;
  void persistStickyToBackend(key, { kind: "reset" }, effectiveRemote, epoch);
}

export function clearAllSwarmStickyConfigs(): void {
  cachedMap = new Map();
  mutationEpoch.clear();
  scopeRemoteTargets.clear();
  if (localStickyUnlisten) {
    localStickyUnlisten();
    localStickyUnlisten = null;
  }
  localStickyMountCount = 0;
  localStickySubscribing = false;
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
  remoteTarget?: SwarmTransportTarget,
): void {
  const toKey = newSessionId?.trim();
  if (!toKey) return;
  const from = getSwarmStickyConfig(fromScopeKey);
  if (Object.keys(from).length === 0) return;
  setSwarmStickyConfig(toKey, from, remoteTarget);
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

function retainLocalStickyListener(): () => void {
  localStickyMountCount += 1;
  if (localStickyMountCount === 1 && !localStickyUnlisten && !localStickySubscribing) {
    localStickySubscribing = true;
    try {
      const pending = listen<{ scopeKey?: string; config?: unknown }>(
        SWARM_STICKY_UPDATED_EVENT,
        (event) => {
          const payload = event?.payload;
          if (payload && typeof payload.scopeKey === "string") {
            applyServerStickyConfig(payload.scopeKey, payload.config ?? {});
          }
        },
      );
      if (pending && typeof pending.then === "function") {
        void pending
          .then((unlisten) => {
            localStickySubscribing = false;
            if (localStickyMountCount <= 0) {
              unlisten?.();
            } else {
              localStickyUnlisten = unlisten;
            }
          })
          .catch(() => {
            localStickySubscribing = false;
          });
      } else {
        localStickySubscribing = false;
      }
    } catch {
      localStickySubscribing = false;
    }
  }

  return () => {
    localStickyMountCount = Math.max(0, localStickyMountCount - 1);
    if (localStickyMountCount === 0 && localStickyUnlisten) {
      localStickyUnlisten();
      localStickyUnlisten = null;
    }
  };
}

/**
 * Subscribe to sticky swarm config for `scopeKey` and synchronize it with the
 * local Tauri backend (`swarm_get_sticky` / `swarm_set_sticky` / `"swarm_sticky_updated"`)
 * or remote runtime (`swarm/1` `getSticky` / `setSticky` / `"swarm.event"` `stickyUpdated`).
 */
export function useSyncedSwarmStickyConfig(
  scopeKey: string | null | undefined,
  remoteTarget?: SwarmTransportTarget,
): SwarmStickyConfig {
  useSyncExternalStore(subscribeSticky, getStickyVersion, getServerZero);

  const key = scopeKey?.trim() ?? "";
  const parsed = parseRemoteStickyTarget(remoteTarget);
  const remoteClient = parsed.client;
  const remoteCapable = remoteClient ? remoteClient.hasCapability("swarm/1") : false;
  const remoteRef = useRef<SwarmTransportTarget>(remoteTarget);
  remoteRef.current = remoteTarget;

  useEffect(() => {
    if (!key) return undefined;

    if (parsed.isRemote) {
      const currentTarget = remoteRef.current;
      const prevEntry = scopeRemoteTargets.get(key);
      scopeRemoteTargets.set(key, {
        target: currentTarget,
        count: (prevEntry?.count ?? 0) + 1,
      });

      let active = true;
      let stopRemote: (() => void) | null = null;

      const startRemoteSync = async () => {
        const resolved = await resolveStickyRpcClient(currentTarget);
        if (!active || !resolved.client) return;
        if (typeof resolved.client.onSwarmEvent === "function") {
          stopRemote = resolved.client.onSwarmEvent((notification) => {
            if (!active || notification.event.kind !== "stickyUpdated") return;
            const evScope = notification.event.scopeKey || notification.scopeKey || "";
            if (evScope.trim() === key) {
              applyServerStickyConfig(key, notification.event.config);
            }
          });
        }
        await syncSwarmStickyConfig(key, currentTarget);
      };

      void startRemoteSync();

      return () => {
        active = false;
        stopRemote?.();
        const existing = scopeRemoteTargets.get(key);
        if (existing) {
          if (existing.count <= 1) {
            scopeRemoteTargets.delete(key);
          } else {
            scopeRemoteTargets.set(key, { ...existing, count: existing.count - 1 });
          }
        }
      };
    }

    const releaseLocal = retainLocalStickyListener();
    void syncSwarmStickyConfig(key);
    return () => {
      releaseLocal();
    };
  }, [key, parsed.isRemote, remoteClient, remoteCapable, parsed.targetKey]);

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

export interface SwarmTargetOption {
  value: string;
  label: string;
  group: "builtin" | "machine" | "cloud" | "custom";
}

export interface SwarmTargetCatalogInput {
  machines?: ReadonlyArray<{ machineId: string; name: string }>;
  machineStates?: Readonly<Record<string, { state?: string } | undefined>>;
  cloudOrgs?: Readonly<
    Record<
      string,
      {
        workspaces?: ReadonlyArray<{
          workspace: {
            id: string;
            orgId: string;
            name: string;
            state?: string;
            archivedAt?: number | null;
          };
        }>;
      }
    >
  >;
  currentToken?: string | null;
}

/**
 * Build structured execution target options (`Local`, `Auto — Best available device`,
 * live Paired Machines `machine:<id>`, and live Cloud VMs `cloud:<org>:<ws>`),
 * preserving any previously saved custom/legacy target token.
 */
export function buildSwarmTargetOptions(input: SwarmTargetCatalogInput = {}): SwarmTargetOption[] {
  const options: SwarmTargetOption[] = [
    { value: "local", label: "Local", group: "builtin" },
    { value: "auto", label: "Auto — Best available device", group: "builtin" },
  ];
  const seen = new Set<string>(["local", "auto"]);

  for (const machine of input.machines ?? []) {
    const id = machine.machineId?.trim();
    if (!id) continue;
    const token = `machine:${id}`;
    if (seen.has(token)) continue;
    seen.add(token);
    const connState = input.machineStates?.[id]?.state;
    const online = connState === "direct" || connState === "relay";
    const name = machine.name?.trim() || id;
    options.push({
      value: token,
      label: online ? `${name} · Online` : `${name} · Paired`,
      group: "machine",
    });
  }

  for (const [orgKey, org] of Object.entries(input.cloudOrgs ?? {})) {
    for (const item of org.workspaces ?? []) {
      const ws = item.workspace;
      if (!ws?.id) continue;
      if (ws.state === "archived" || ws.archivedAt) continue;
      const orgId = ws.orgId?.trim() || orgKey;
      const token = `cloud:${orgId}:${ws.id}`;
      if (seen.has(token)) continue;
      seen.add(token);
      const name = ws.name?.trim() || ws.id;
      options.push({
        value: token,
        label: `${name} · Cloud VM`,
        group: "cloud",
      });
    }
  }

  const current = input.currentToken?.trim();
  if (current && !seen.has(current)) {
    options.push({
      value: current,
      label: current,
      group: "custom",
    });
  }

  return options;
}

export function describeSwarmTargetToken(
  token: string | null | undefined,
  options: readonly SwarmTargetOption[],
): string {
  const trimmed = token?.trim();
  if (!trimmed || trimmed === "local") return "Local";
  if (trimmed === "auto") return "Auto — Best available device";
  const matched = options.find((opt) => opt.value === trimmed);
  return matched?.label ?? trimmed;
}

export function formatMachineTargetToken(target: SwarmMachineTarget | null | undefined): string {
  if (!target) return "";
  if (target.kind === "auto") return "auto";
  if (target.kind === "local") return target.hostId && target.hostId !== "local" ? `local:${target.hostId}` : "local";
  if (target.kind === "cloud-vm" && target.hostId.includes(":")) return `cloud:${target.hostId}`;
  return `${target.kind}:${target.hostId}`;
}

export function commitSwarmTaskLaunchToStickyConfig(
  scopeKey: string | null | undefined,
  parsed: Pick<
    ParsedSwarmCommand,
    | "goal"
    | "title"
    | "rootDir"
    | "workerCount"
    | "agent"
    | "model"
    | "effort"
    | "coordinatorAgent"
    | "coordinatorModel"
    | "coordinatorEffort"
    | "workspaceMode"
    | "machineTarget"
    | "once"
  >,
  remoteTarget?: SwarmTransportTarget,
): void {
  if (parsed.once) return;
  const patch: Partial<SwarmStickyConfig> = { enabled: true };
  if (parsed.workerCount !== undefined && Number.isInteger(parsed.workerCount)) {
    patch.workers = parsed.workerCount;
  }
  if (parsed.agent) patch.workerAgent = parsed.agent;
  if (parsed.model) patch.workerModel = parsed.model;
  if (parsed.effort) patch.workerEffort = parsed.effort;
  if (parsed.coordinatorAgent) patch.coordinatorAgent = parsed.coordinatorAgent;
  if (parsed.coordinatorModel) patch.coordinatorModel = parsed.coordinatorModel;
  if (parsed.coordinatorEffort) patch.coordinatorEffort = parsed.coordinatorEffort;
  if (parsed.workspaceMode) patch.workspaceMode = parsed.workspaceMode;
  if (parsed.machineTarget) patch.machineTarget = parsed.machineTarget;
  setSwarmStickyConfig(scopeKey, patch, remoteTarget);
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
      ...(parsedCommand.agent ?? effectiveConfig.workerAgent
        ? { agent: parsedCommand.agent ?? effectiveConfig.workerAgent ?? undefined }
        : {}),
      model: parsedCommand.model ?? (effectiveConfig.workerModel || undefined),
      ...(parsedCommand.effort ?? effectiveConfig.workerEffort
        ? { effort: parsedCommand.effort ?? effectiveConfig.workerEffort ?? undefined }
        : {}),
      ...(parsedCommand.coordinatorAgent ?? effectiveConfig.coordinatorAgent
        ? { coordinatorAgent: parsedCommand.coordinatorAgent ?? effectiveConfig.coordinatorAgent ?? undefined }
        : {}),
      coordinatorModel:
        parsedCommand.coordinatorModel ?? (effectiveConfig.coordinatorModel || undefined),
      ...(parsedCommand.coordinatorEffort ?? effectiveConfig.coordinatorEffort
        ? { coordinatorEffort: parsedCommand.coordinatorEffort ?? effectiveConfig.coordinatorEffort ?? undefined }
        : {}),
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
    ...(effectiveConfig.workerAgent ? { agent: effectiveConfig.workerAgent } : {}),
    ...(effectiveConfig.workerModel ? { model: effectiveConfig.workerModel } : {}),
    ...(effectiveConfig.workerEffort ? { effort: effectiveConfig.workerEffort } : {}),
    ...(effectiveConfig.coordinatorAgent
      ? { coordinatorAgent: effectiveConfig.coordinatorAgent }
      : {}),
    ...(effectiveConfig.coordinatorModel
      ? { coordinatorModel: effectiveConfig.coordinatorModel }
      : {}),
    ...(effectiveConfig.coordinatorEffort
      ? { coordinatorEffort: effectiveConfig.coordinatorEffort }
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
  const coordAgentRes = pick<string | null>(
    task?.coordinatorAgent,
    session?.coordinatorAgent,
    project?.swarmCoordinatorAgent,
    global?.swarmCoordinatorAgent,
    null,
  );
  const coordRes = pick<string | null>(
    task?.coordinatorModel,
    session?.coordinatorModel,
    project?.swarmCoordinatorModel,
    global?.swarmCoordinatorModel,
    null,
  );
  const coordEffortRes = pick<string | null>(
    task?.coordinatorEffort,
    session?.coordinatorEffort,
    project?.swarmCoordinatorEffort,
    global?.swarmCoordinatorEffort,
    null,
  );
  const workerAgentRes = pick<string | null>(
    task?.workerAgent,
    session?.workerAgent,
    project?.swarmWorkerAgent,
    global?.swarmWorkerAgent,
    null,
  );
  const workerModelRes = pick<string | null>(
    task?.workerModel,
    session?.workerModel,
    project?.swarmWorkerModel,
    global?.swarmWorkerModel,
    null,
  );
  const workerEffortRes = pick<string | null>(
    task?.workerEffort,
    session?.workerEffort,
    project?.swarmWorkerEffort,
    global?.swarmWorkerEffort,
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
    coordinatorAgent: coordAgentRes.value,
    coordinatorModel: coordRes.value,
    coordinatorEffort: coordEffortRes.value,
    workerAgent: workerAgentRes.value,
    workerModel: workerModelRes.value,
    workerEffort: workerEffortRes.value,
    workspaceMode: workspaceRes.value,
    machineTarget: targetRes.value,
    maxMembers,
    sources: {
      enabled: enabledRes.source,
      workers: workersRes.source,
      coordinatorAgent: coordAgentRes.source,
      coordinatorModel: coordRes.source,
      coordinatorEffort: coordEffortRes.source,
      workerAgent: workerAgentRes.source,
      workerModel: workerModelRes.source,
      workerEffort: workerEffortRes.source,
      workspaceMode: workspaceRes.source,
      machineTarget: targetRes.source,
    },
  };
}
