import {
  finiteNumber,
  GIB,
  normalizeHostKind,
  normalizeRouteKind,
  scoreFleetCandidates,
  type FleetHostCandidateInput,
  type FleetHostTelemetry,
  type FleetPlacementPreview,
  type FleetRouteKind,
} from "@terminalx/portable/fleetPlacement";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { runtimeResources, type RuntimeResources } from "@terminalx/portable/workspaceGit";
import { invoke } from "@/lib/api";
import { getCloudCatalog } from "@/lib/cloudCatalog";
import { connectedCloudClient } from "@/lib/cloudConnections";
import { isArchived } from "@/lib/cloudLifecycle";
import { getMachineCatalog } from "@/lib/machineCatalog";
import { getMachineConnections } from "@/lib/machineConnections";
import { ThisComputer } from "@/lib/platform";
import { getSessionStore } from "@/lib/sessions";
import type { MachineConnectionState, PairedMachine } from "@/types/machines";
import { cloudWorkspaceKey } from "@/types/target";

export * from "@terminalx/portable/fleetPlacement";

export interface FetchFleetPlacementOptions {
  requiredAgent?: string | null;
  preferredTarget?: string | null;
  /** Optional target tokens (e.g. current source device) to exclude from recommendation. */
  excludeTargets?: readonly string[];
  /** Timeout for per-host RPC telemetry probes in fallback mode. Defaults to 2500 ms. */
  probeTimeoutMs?: number;
}

const DEFAULT_PROBE_TIMEOUT_MS = 2_500;

function normalizeBackendCandidate(raw: unknown): FleetHostTelemetry | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const hostId = typeof obj.hostId === "string" ? obj.hostId : typeof obj.host_id === "string" ? obj.host_id : null;
  const targetToken =
    typeof obj.targetToken === "string"
      ? obj.targetToken
      : typeof obj.target_token === "string"
        ? obj.target_token
        : null;
  const label = typeof obj.label === "string" ? obj.label : null;
  if (!hostId || !targetToken || !label) return null;

  const cores = finiteNumber(obj.cores);
  const cpuUsage = finiteNumber(obj.cpuUsage ?? obj.cpu_usage);
  const memTotalBytes = finiteNumber(obj.memTotalBytes ?? obj.mem_total_bytes);
  const memAvailableBytes = finiteNumber(obj.memAvailableBytes ?? obj.mem_available_bytes);
  const observedAtMs = finiteNumber(obj.observedAtMs ?? obj.observed_at_ms);
  const weight = finiteNumber(obj.weight);
  const score = finiteNumber(obj.score);
  const availableAgentsRaw = obj.availableAgents ?? obj.available_agents;
  const availableAgents = Array.isArray(availableAgentsRaw)
    ? availableAgentsRaw.filter((a): a is string => typeof a === "string")
    : [];
  const rejectionReason =
    typeof obj.rejectionReason === "string"
      ? obj.rejectionReason
      : typeof obj.rejection_reason === "string"
        ? obj.rejection_reason
        : null;

  return {
    hostId,
    targetToken,
    kind: normalizeHostKind(obj.kind),
    label,
    online: Boolean(obj.online),
    route: normalizeRouteKind(obj.route),
    ...(cores !== null ? { cores } : {}),
    ...(cpuUsage !== null ? { cpuUsage } : {}),
    ...(memTotalBytes !== null ? { memTotalBytes } : {}),
    ...(memAvailableBytes !== null ? { memAvailableBytes } : {}),
    activeTurns: Math.max(0, Math.floor(finiteNumber(obj.activeTurns ?? obj.active_turns) ?? 0)),
    availableAgents,
    ...(observedAtMs !== null ? { observedAtMs } : {}),
    ...(weight !== null ? { weight } : {}),
    ...(score !== null ? { score } : {}),
    eligible: Boolean(obj.eligible),
    ...(rejectionReason !== null ? { rejectionReason } : {}),
    explanation: typeof obj.explanation === "string" ? obj.explanation : "",
  };
}

function normalizeBackendPreview(raw: unknown): FleetPlacementPreview | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawCandidates = obj.candidates;
  if (!Array.isArray(rawCandidates)) return null;
  const candidates = rawCandidates
    .map(normalizeBackendCandidate)
    .filter((item): item is FleetHostTelemetry => item !== null);
  const recommendedTarget =
    typeof obj.recommendedTarget === "string"
      ? obj.recommendedTarget
      : typeof obj.recommended_target === "string"
        ? obj.recommended_target
        : null;
  const recommendedHostId =
    typeof obj.recommendedHostId === "string"
      ? obj.recommendedHostId
      : typeof obj.recommended_host_id === "string"
        ? obj.recommended_host_id
        : null;
  const computedAtMs = finiteNumber(obj.computedAtMs ?? obj.computed_at_ms) ?? Date.now();
  const explanation = typeof obj.explanation === "string" ? obj.explanation : "";

  return {
    recommendedTarget,
    recommendedHostId,
    explanation,
    candidates,
    computedAtMs,
  };
}

function machineRouteKind(
  machine: PairedMachine,
  connState: MachineConnectionState | undefined,
): FleetRouteKind {
  if (connState?.state === "direct") {
    if (connState.route.kind === "ssh-tunnel") return "ssh-tunnel";
    if (connState.route.kind === "tailscale") return "tailnet";
    if (machine.ssh && (!connState.route.endpoint || connState.route.endpoint.includes("127.0.0.1"))) {
      return "ssh-tunnel";
    }
    return "lan";
  }
  if (connState?.state === "relay") return "relay";
  if (machine.ssh) return "ssh-tunnel";
  if (machine.lastRoute?.kind === "ssh-tunnel") return "ssh-tunnel";
  if (machine.lastRoute?.kind === "tailscale") return "tailnet";
  if (machine.lastRoute?.kind === "lan" || machine.lastRoute?.kind === "direct" || machine.lastRoute?.kind === "local") {
    return "lan";
  }
  return "relay";
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  if (timeoutMs <= 0) return promise.catch(() => null);
  return new Promise<T | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, timeoutMs);
    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      },
    );
  });
}

async function probeClientTelemetry(
  client: WorkspaceRpcClient,
  timeoutMs: number,
): Promise<{ resources: RuntimeResources | null; agents: string[] }> {
  const resourcesPromise = withTimeout(runtimeResources(client), timeoutMs);
  const agentsPromise =
    typeof client.hasCapability === "function" &&
    client.hasCapability("agents/1") &&
    typeof client.listRuntimeAgents === "function"
      ? withTimeout(
          client.listRuntimeAgents().then((list) =>
            Array.isArray(list) ? list.map((agent) => agent.id).filter((id): id is string => typeof id === "string") : [],
          ),
          timeoutMs,
        )
      : Promise.resolve(null);

  const [resources, agents] = await Promise.all([resourcesPromise, agentsPromise]);
  return {
    // Stamped with this computer's clock: the machine's own can be minutes off, and a reading just
    // taken would then count as old.
    resources: resources && { ...resources, observedAt: Date.now() },
    // Do not fabricate remote harness availability from the local computer's installed agents.
    agents: agents ?? [],
  };
}

function countActiveTabs(tabs: readonly { status?: string }[] | undefined): number {
  if (!Array.isArray(tabs)) return 0;
  let count = 0;
  for (const tab of tabs) {
    if (tab.status === "in_progress" || tab.status === "waiting") count += 1;
  }
  return count;
}

function filterPreviewExclusions(
  preview: FleetPlacementPreview,
  excludeTargets: readonly string[] | undefined,
  requiredAgent?: string | null,
  preferredTarget?: string | null,
): FleetPlacementPreview {
  if (!excludeTargets || excludeTargets.length === 0) return preview;
  const excluded = new Set(excludeTargets);
  const remaining = preview.candidates.filter(
    (candidate) => !excluded.has(candidate.targetToken) && !excluded.has(candidate.hostId),
  );
  if (
    preview.recommendedTarget &&
    !excluded.has(preview.recommendedTarget) &&
    remaining.length === preview.candidates.length
  ) {
    return preview;
  }
  const scored = scoreFleetCandidates(remaining, preview.computedAtMs, requiredAgent, preferredTarget);
  return scored;
}

export async function buildClientFallbackPreview(
  opts: FetchFleetPlacementOptions,
): Promise<FleetPlacementPreview> {
  const nowMs = Date.now();
  const timeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const sessionStore = getSessionStore();
  const localAgents = sessionStore.harnesses
    .filter((harness) => harness.available)
    .map((harness) => harness.id);

  // 1. Local computer candidate
  let localActiveTurns = 0;
  for (const session of sessionStore.sessions) {
    if (session.archived) continue;
    localActiveTurns += countActiveTabs(session.tabs);
  }
  const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { deviceMemory?: number }) : undefined;
  const localCores =
    nav && typeof nav.hardwareConcurrency === "number" && nav.hardwareConcurrency > 0
      ? nav.hardwareConcurrency
      : 4;
  const localMemTotalBytes =
    nav && typeof nav.deviceMemory === "number" && nav.deviceMemory > 0
      ? nav.deviceMemory * GIB
      : 16 * GIB;
  const localMemAvailableBytes = Math.round(localMemTotalBytes * 0.5);

  const candidates: FleetHostCandidateInput[] = [
    {
      hostId: "local",
      targetToken: "local",
      kind: "local",
      label: ThisComputer,
      online: true,
      route: "loopback",
      cores: localCores,
      cpuUsage: null,
      memTotalBytes: localMemTotalBytes,
      memAvailableBytes: localMemAvailableBytes,
      memAssumed: true,
      activeTurns: localActiveTurns,
      availableAgents: localAgents,
      observedAtMs: nowMs,
      weight: 1.0,
    },
  ];

  // 2. Paired Machines (SSH / Tailnet / LAN / Relay)
  const machineStore = getMachineConnections();
  const machineCatalog = getMachineCatalog();
  const remoteProbes: Promise<FleetHostCandidateInput>[] = [];

  for (const machine of machineStore.machines) {
    const connState = machineStore.states[machine.machineId];
    const client = machineStore.connections[machine.machineId]?.client ?? null;
    const online = !!client && client.connection.state === "connected";
    const route = machineRouteKind(machine, connState);
    const catalogEntry = machineCatalog.machines[machine.machineId];
    let activeTurns = 0;
    for (const session of catalogEntry?.sessions ?? []) {
      if (session.archived) continue;
      activeTurns += countActiveTabs(session.tabs);
    }

    const baseCandidate: FleetHostCandidateInput = {
      hostId: machine.machineId,
      targetToken: `machine:${machine.machineId}`,
      kind: machine.ssh ? "ssh" : "machine",
      label: machine.name,
      online,
      route,
      activeTurns,
      availableAgents: [],
      observedAtMs: online ? nowMs : null,
      weight: 1.0,
    };

    if (online && client) {
      remoteProbes.push(
        probeClientTelemetry(client, timeoutMs).then(({ resources, agents }) => ({
          ...baseCandidate,
          cores: resources?.cpu?.cores ?? null,
          cpuUsage: resources?.cpu?.usage ?? null,
          memTotalBytes: resources?.memory?.totalBytes ?? null,
          memAvailableBytes: resources?.memory?.availableBytes ?? null,
          availableAgents: agents,
          observedAtMs: resources?.observedAt ?? nowMs,
        })),
      );
    } else {
      remoteProbes.push(Promise.resolve(baseCandidate));
    }
  }

  // 3. Connected Cloud VMs
  const cloudCatalog = getCloudCatalog();
  for (const org of Object.values(cloudCatalog.orgs)) {
    for (const item of org.workspaces) {
      const ws = item.workspace;
      if (isArchived(ws) || ws.state === "destroyed") continue;
      const key = cloudWorkspaceKey(ws.orgId, ws.id);
      const client = connectedCloudClient(key);
      const online = !!client && client.connection.state === "connected";
      const cachedSessions = org.sessions?.[ws.id]?.sessions ?? [];
      let activeTurns = 0;
      for (const session of cachedSessions) {
        if (session.archived) continue;
        activeTurns += countActiveTabs(session.tabs);
      }

      const baseCandidate: FleetHostCandidateInput = {
        hostId: `cloud:${ws.orgId}:${ws.id}`,
        targetToken: `cloud:${ws.orgId}:${ws.id}`,
        kind: "cloud-vm",
        label: ws.name,
        online,
        route: "relay",
        activeTurns,
        availableAgents: [],
        observedAtMs: online ? nowMs : null,
        weight: 1.0,
      };

      if (online && client) {
        remoteProbes.push(
          probeClientTelemetry(client, timeoutMs).then(({ resources, agents }) => ({
            ...baseCandidate,
            cores: resources?.cpu?.cores ?? null,
            cpuUsage: resources?.cpu?.usage ?? null,
            memTotalBytes: resources?.memory?.totalBytes ?? null,
            memAvailableBytes: resources?.memory?.availableBytes ?? null,
            availableAgents: agents,
            observedAtMs: resources?.observedAt ?? nowMs,
          })),
        );
      } else {
        remoteProbes.push(Promise.resolve(baseCandidate));
      }
    }
  }

  const probed = await Promise.all(remoteProbes);
  const allCandidates = [...candidates, ...probed];
  const filtered = opts.excludeTargets?.length
    ? allCandidates.filter(
        (candidate) =>
          !opts.excludeTargets!.includes(candidate.targetToken) &&
          !opts.excludeTargets!.includes(candidate.hostId),
      )
    : allCandidates;

  return scoreFleetCandidates(filtered, Date.now(), opts.requiredAgent, opts.preferredTarget);
}

/**
 * Queries live CPU/RAM telemetry and route placement across Local, Paired Machines,
 * and connected Cloud VMs via Tauri `fleet_placement_preview`, with graceful client-side
 * fallback over connected `WorkspaceRpcClient`s when the backend command is unavailable.
 */
export async function fetchFleetPlacementPreview(
  opts: FetchFleetPlacementOptions = {},
): Promise<FleetPlacementPreview> {
  if (typeof invoke === "function") {
    try {
      const payload: Record<string, unknown> = {};
      if (opts.requiredAgent) payload.requiredAgent = opts.requiredAgent;
      if (opts.preferredTarget && opts.preferredTarget !== "auto") {
        payload.preferredTarget = opts.preferredTarget;
      }
      const raw = await invoke<unknown>("fleet_placement_preview", payload);
      const parsed = normalizeBackendPreview(raw);
      if (parsed) {
        const hasRemoteHosts = parsed.candidates.some((c) => c.kind !== "local");
        if (hasRemoteHosts) {
          return filterPreviewExclusions(
            parsed,
            opts.excludeTargets,
            opts.requiredAgent,
            opts.preferredTarget,
          );
        }
        // When backend preview only observed the local host, merge its live OS
        // telemetry with client-probed paired machines & connected Cloud VMs so
        // cross-device Auto placement always sees the full fleet.
        const fallback = await buildClientFallbackPreview(opts);
        const backendLocal = parsed.candidates.find((c) => c.kind === "local");
        if (backendLocal) {
          const merged = [
            backendLocal,
            ...fallback.candidates.filter((c) => c.kind !== "local"),
          ];
          return filterPreviewExclusions(
            scoreFleetCandidates(
              merged,
              parsed.computedAtMs,
              opts.requiredAgent,
              opts.preferredTarget,
            ),
            opts.excludeTargets,
            opts.requiredAgent,
            opts.preferredTarget,
          );
        }
        return fallback;
      }
    } catch {
      // Backend command not yet registered or unavailable (e.g. browser/unit tests): fall back.
    }
  }

  return buildClientFallbackPreview(opts);
}
