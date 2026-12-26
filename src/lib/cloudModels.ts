import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { RuntimeAgent, WorkspaceConnectionState, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { ModelInfo } from "@/lib/api";
import { offeredOn, pickerMode, refreshModels, useModelsLoaded } from "@/lib/models";
import { retainCloudConnection, subscribeCloudConnections, type CloudLease, type CloudTarget } from "@/lib/cloudConnections";

export interface Reading {
  agents: RuntimeAgent[];
  models: ModelInfo[];
}

export interface RuntimeModelsState {
  /** Live connected reading; null while disconnected/asleep or before first answer. */
  reading: Reading | null;
  /** Last known reading for this workspace/client, kept across disconnects and sleep (A8). */
  remembered: Reading | null;
  /** True while a connected workspace's agent list is being fetched or retried (A9). */
  loading: boolean;
  /** Last discovery error while connected, cleared on success or disconnect (A9). */
  error: string | null;
  /** Trigger an immediate retry of agent discovery. */
  retry: () => Promise<void>;
}

export interface CloudAntigravityStatusState {
  checked: boolean;
  signedIn: boolean | null;
  installed: boolean | null;
  refresh: () => Promise<void>;
}

/** Standard agents offered as fallback when a cloud workspace has no remembered agent list yet (A8). */
export const STANDARD_CLOUD_AGENTS = ["claude", "codex", "antigravity"] as const;

const rememberedByWorkspace = new Map<string, Reading>();

/** Last known agent/model list remembered for a cloud workspace key. */
export function rememberedRuntimeReading(workspaceKey?: string | null): Reading | null {
  return workspaceKey ? (rememberedByWorkspace.get(workspaceKey) ?? null) : null;
}

/**
 * Fallback agent ids when a cloud workspace is asleep or hasn't answered yet (A8):
 * remembered agents first, else agents already used in the session plus the standard cloud agents.
 */
export function fallbackCloudHarnesses(
  remembered: readonly RuntimeAgent[] | null | undefined,
  sessionHarnesses: readonly string[] = [],
): string[] {
  if (remembered && remembered.length > 0) return remembered.map((agent) => agent.id);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of [...sessionHarnesses, ...STANDARD_CLOUD_AGENTS]) {
    const lower = id.trim().toLowerCase();
    if (!lower || seen.has(lower)) continue;
    seen.add(lower);
    out.push(lower);
  }
  return out;
}

/** For tests: clear remembered per-workspace agent lists. */
export function resetCloudModelsCache(): void {
  rememberedByWorkspace.clear();
}

/** Shared by all pickers on one connection; live reading clears on reconnect while remembered list persists. */
class RuntimeModels {
  private state: WorkspaceConnectionState | null = null;
  private reading: Reading | null = null;
  private lastReading: Reading | null = null;
  private pending: Promise<void> | null = null;
  private loading = false;
  private error: string | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private listeners = new Set<() => void>();
  private workspaceKeys = new Set<string>();
  private unwatch: (() => void) | null = null;
  private cachedStates = new Map<string, RuntimeModelsState>();

  constructor(private client: WorkspaceRpcClient) {}

  registerWorkspaceKey(workspaceKey: string | null | undefined): void {
    if (!workspaceKey) return;
    this.workspaceKeys.add(workspaceKey);
    if (this.lastReading && !rememberedByWorkspace.has(workspaceKey)) {
      rememberedByWorkspace.set(workspaceKey, this.lastReading);
    }
  }

  snapshot = (): Reading | null => (this.client.connection === this.state ? this.reading : null);

  stateSnapshot = (workspaceKey?: string | null): RuntimeModelsState => {
    const live = this.snapshot();
    const remembered = live ?? this.lastReading ?? rememberedRuntimeReading(workspaceKey);
    const key = workspaceKey ?? "";
    const prev = this.cachedStates.get(key);
    const isConnected = this.client.connection.state === "connected";
    const loading = isConnected && !live && (this.loading || this.retryTimer !== null);
    const error = isConnected && !live ? this.error : null;
    if (
      prev
      && prev.reading === live
      && prev.remembered === remembered
      && prev.loading === loading
      && prev.error === error
    ) {
      return prev;
    }
    const next: RuntimeModelsState = {
      reading: live,
      remembered,
      loading,
      error,
      retry: this.refresh,
    };
    this.cachedStates.set(key, next);
    return next;
  };

  private clearRetry() {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private publish() {
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (!this.unwatch) {
      this.unwatch = this.client.onState(() => {
        this.clearRetry();
        this.retryAttempt = 0;
        this.state = null;
        this.reading = null;
        this.pending = null;
        this.loading = false;
        this.error = null;
        this.publish();
        void this.refresh();
      });
      void this.refresh();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        this.clearRetry();
        this.unwatch?.();
        this.unwatch = null;
      }
    };
  };

  refresh = (): Promise<void> => {
    const state = this.client.connection;
    if (state.state !== "connected" || !this.client.hasCapability("agents/1")) return Promise.resolve();
    if (this.state === state && this.pending) return this.pending;
    this.clearRetry();
    if (this.state !== state) {
      this.reading = null;
      this.retryAttempt = 0;
    }
    this.state = state;
    this.loading = true;
    this.publish();
    const pending = this.client.listRuntimeAgents().then((agents) => {
      if (this.client.connection !== state || this.state !== state || this.pending !== pending) return;
      const next: Reading = { agents, models: agents.flatMap((agent) => agent.models.map((model) => ({ ...model, harness: agent.id }))) };
      this.reading = next;
      this.lastReading = next;
      this.loading = false;
      this.error = null;
      this.retryAttempt = 0;
      for (const wsKey of this.workspaceKeys) rememberedByWorkspace.set(wsKey, next);
      this.publish();
    }).catch((err: unknown) => {
      if (this.client.connection !== state || this.state !== state || this.pending !== pending) return;
      this.loading = false;
      this.error = err instanceof Error ? err.message : String(err);
      this.publish();
      if (this.listeners.size > 0 && this.client.connection.state === "connected") {
        const delay = Math.min(10_000, 250 * 2 ** this.retryAttempt++);
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (this.listeners.size > 0 && this.client.connection === state) void this.refresh();
        }, delay);
      }
    }).finally(() => {
      if (this.pending === pending) this.pending = null;
    });
    this.pending = pending;
    return pending;
  };
}

const readings = new WeakMap<WorkspaceRpcClient, RuntimeModels>();
function readingFor(client: WorkspaceRpcClient): RuntimeModels {
  let reading = readings.get(client);
  if (!reading) readings.set(client, reading = new RuntimeModels(client));
  return reading;
}
const noReading = () => null;
const noSubscription = () => () => {};
const noopRefresh = () => Promise.resolve();
const emptyOfflineStates = new Map<string, RuntimeModelsState>();
function offlineStateSnapshot(workspaceKey?: string | null): RuntimeModelsState {
  const remembered = rememberedRuntimeReading(workspaceKey);
  const key = workspaceKey ?? "";
  const prev = emptyOfflineStates.get(key);
  if (prev && prev.remembered === remembered) return prev;
  const next: RuntimeModelsState = {
    reading: null,
    remembered,
    loading: false,
    error: null,
    retry: noopRefresh,
  };
  emptyOfflineStates.set(key, next);
  return next;
}

/**
 * Read the runtime's agents again for every picker on this connection: a
 * sign-in or install on the machine (PRO-350) changed what the new-session
 * form says about them.
 */
export function refreshRuntimeModels(client: WorkspaceRpcClient): Promise<void> {
  return readingFor(client).refresh();
}

export function useRuntimeModels(client: WorkspaceRpcClient | null | undefined, workspaceKey?: string | null): Reading | null {
  const reading = client ? readingFor(client) : null;
  if (reading && workspaceKey) reading.registerWorkspaceKey(workspaceKey);
  return useSyncExternalStore(reading?.subscribe ?? noSubscription, reading?.snapshot ?? noReading, noReading);
}

/**
 * Live + remembered agent/model discovery state for a cloud workspace (A8, A9).
 * Keeps the remembered list across disconnects/sleep and reports loading/error/retry while connected.
 */
export function useRuntimeModelsState(client: WorkspaceRpcClient | null | undefined, workspaceKey?: string | null): RuntimeModelsState {
  const reading = client ? readingFor(client) : null;
  if (reading && workspaceKey) reading.registerWorkspaceKey(workspaceKey);
  const getSnapshot = () => (reading ? reading.stateSnapshot(workspaceKey) : offlineStateSnapshot(workspaceKey));
  return useSyncExternalStore(reading?.subscribe ?? noSubscription, getSnapshot, getSnapshot);
}

/**
 * Query `antigravity.status` when connected with manage access and `antigravity-login/1` (A4).
 * Never queries for view-only / participate attachments.
 */
export function useCloudAntigravityStatus(client: WorkspaceRpcClient | null | undefined): CloudAntigravityStatusState {
  const [status, setStatus] = useState<{ checked: boolean; signedIn: boolean | null; installed: boolean | null }>({
    checked: false,
    signedIn: null,
    installed: null,
  });

  const read = useCallback(async () => {
    if (!client) {
      setStatus({ checked: false, signedIn: null, installed: null });
      return;
    }
    const conn = client.connection;
    if (
      conn.state !== "connected"
      || conn.authority !== "manage"
      || !client.hasCapability("antigravity-login/1")
      || typeof client.antigravityStatus !== "function"
    ) {
      setStatus({ checked: false, signedIn: null, installed: null });
      return;
    }
    try {
      const result = await client.antigravityStatus();
      if (client.connection !== conn) return;
      setStatus({
        checked: true,
        signedIn: typeof result?.signedIn === "boolean" ? result.signedIn : null,
        installed: typeof result?.cliAvailable === "boolean" ? result.cliAvailable : null,
      });
    } catch {
      // Leave unchecked on transient error; caller can refresh.
    }
  }, [client]);

  useEffect(() => {
    if (!client) {
      setStatus({ checked: false, signedIn: null, installed: null });
      return;
    }
    let cancelled = false;
    let lastConn: WorkspaceConnectionState | null = null;
    const run = () => {
      if (cancelled) return;
      if (client.connection === lastConn) return;
      lastConn = client.connection;
      void read();
    };
    const unwatch = client.onState(run);
    run();
    return () => {
      cancelled = true;
      unwatch();
    };
  }, [client, read]);

  return { ...status, refresh: read };
}

/** Local models are only a fallback for cloud: never carry their resolved versions across machines. */
export function usePickerModels(local: ModelInfo[], remote: boolean, client?: WorkspaceRpcClient | null, harness?: string) {
  const runtime = useRuntimeModels(remote ? client : null);
  const localLoaded = useModelsLoaded();
  const models = !remote ? local : runtime
    ? runtime.models.filter((model) => !harness || model.harness === harness)
    : offeredOn(local, false).map((model) => ({ ...model, resolved: null }));
  const refresh = () => remote ? (client ? readingFor(client).refresh() : Promise.resolve()) : refreshModels();
  // Until the agents have answered, an empty list is a wait, not an answer.
  // `foreign`: the list is this computer's, standing in for a machine that
  // has not said what it runs, so a pinned version on it may not run there.
  return { models, refresh, loaded: remote ? !!runtime : localLoaded, foreign: remote && !runtime };
}

/** Inspect the running workspace chosen for a new session. Never wake stopped compute. */
export function useCloudModelClient(target: CloudTarget | null): WorkspaceRpcClient | null {
  const [lease, setLease] = useState<CloudLease | null>(null);
  const key = target ? `cloud:${target.orgId}:${target.workspaceId}` : null;
  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    let held: CloudLease | null = null;
    void retainCloudConnection(target, "connect").then((next) => {
      if (cancelled) next.release();
      else { held = next; setLease(next); }
    }).catch(() => undefined);
    return () => { cancelled = true; held?.release(); };
  }, [key]);
  return useSyncExternalStore(subscribeCloudConnections, () => lease?.key === key && lease.state().state === "connected" ? lease.current()?.client ?? null : null, noReading);
}

/**
 * Why an agent would not start in `mode` on the computer it runs on, as that
 * computer says; null where it would, and where an older one does not say.
 * The mode is spelled as a tab keeps it: blank and `bypass` are one mode.
 */
export function withheldModeReason(agents: readonly Pick<RuntimeAgent, "id" | "withheldModes">[] | null | undefined, harness: string | null | undefined, mode: string): string | null {
  const wanted = pickerMode(mode)?.id ?? mode;
  return agents?.find((agent) => agent.id === harness)?.withheldModes?.find((withheld) => withheld.id === wanted)?.reason ?? null;
}

/**
 * Why an agent on a machine will not work there yet (PRO-350): "Codex is not
 * signed in on dev-server. Sign in from its machine page." Only a definite
 * signed out counts: a sign-in its CLI could not tell, or an older runtime
 * that does not say, is no reason.
 */
export function machineAgentSignInReason(agents: readonly RuntimeAgent[] | null | undefined, harness: string | null | undefined, machineName: string): string | null {
  const agent = harness ? agents?.find((entry) => entry.id === harness) : undefined;
  if (!agent || agent.signIn !== "signedOut") return null;
  return `${agent.name} is not signed in on ${machineName}. Sign in from its machine page.`;
}
