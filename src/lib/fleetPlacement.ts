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

export type FleetRouteKind = "loopback" | "lan" | "tailnet" | "ssh-tunnel" | "relay";

export type FleetHostKind = "local" | "machine" | "ssh" | "cloud-vm";

/** Exact camelCase telemetry & placement candidate shape matching the backend contract. */
export interface FleetHostTelemetry {
  hostId: string;
  targetToken: string;
  kind: FleetHostKind;
  label: string;
  online: boolean;
  route: FleetRouteKind;
  cores?: number | null;
  cpuUsage?: number | null;
  memTotalBytes?: number | null;
  memAvailableBytes?: number | null;
  /** The memory is assumed, only to rank by: it is never shown. */
  memAssumed?: boolean;
  activeTurns: number;
  availableAgents: string[];
  observedAtMs?: number | null;
  weight?: number | null;
  score?: number | null;
  eligible: boolean;
  rejectionReason?: string | null;
  explanation: string;
}

/** Raw candidate input before deterministic scoring is applied. */
export type FleetHostCandidateInput = Omit<FleetHostTelemetry, "eligible" | "explanation"> & {
  eligible?: boolean;
  explanation?: string;
};

export interface FleetPlacementPreview {
  recommendedTarget: string | null;
  recommendedHostId: string | null;
  explanation: string;
  candidates: FleetHostTelemetry[];
  computedAtMs: number;
}

export interface FetchFleetPlacementOptions {
  requiredAgent?: string | null;
  preferredTarget?: string | null;
  /** Optional target tokens (e.g. current source device) to exclude from recommendation. */
  excludeTargets?: readonly string[];
  /** Timeout for per-host RPC telemetry probes in fallback mode. Defaults to 2500 ms. */
  probeTimeoutMs?: number;
}

export const FLEET_STALE_AFTER_MS = 30_000;
export const FLEET_MAX_CPU_USAGE = 0.95;
export const FLEET_MIN_FREE_MEM_RATIO = 0.05;
const GIB = 1024 * 1024 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 2_500;

export const FLEET_ROUTE_BONUS: Readonly<Record<FleetRouteKind, number>> = {
  loopback: 1.25,
  lan: 1.15,
  tailnet: 1.05,
  "ssh-tunnel": 1.0,
  relay: 0.75,
};

export function formatRouteLabel(route: FleetRouteKind): string {
  switch (route) {
    case "loopback":
      return "Local";
    case "lan":
      return "LAN";
    case "tailnet":
      return "Tailnet";
    case "ssh-tunnel":
      return "SSH Tunnel";
    case "relay":
      return "Relay";
  }
}

function formatGiB(bytes: number): string {
  const gb = bytes / GIB;
  if (gb >= 100) return `${Math.round(gb)} GB`;
  const rounded = Math.round(gb * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} GB`;
}

export function formatResourceSummary(
  host: Pick<
    FleetHostTelemetry,
    "online" | "cores" | "cpuUsage" | "memAvailableBytes" | "memTotalBytes" | "memAssumed" | "activeTurns"
  >,
): string {
  if (!host.online) return "Offline";

  const parts: string[] = [];
  // Every computer has memory: a size of 0 says that nothing was measured, so a load of 0 beside it is not one either.
  const measured = host.memTotalBytes !== 0;
  if (measured && typeof host.cpuUsage === "number" && Number.isFinite(host.cpuUsage)) {
    const pct = Math.round(Math.min(1, Math.max(0, host.cpuUsage)) * 100);
    parts.push(`${pct}% CPU`);
  } else if (typeof host.cores === "number" && host.cores > 0) {
    parts.push(`${host.cores} ${host.cores === 1 ? "core" : "cores"}`);
  }

  if (!measured || host.memAssumed) {
    // Not known: left out.
  } else if (typeof host.memAvailableBytes === "number" && Number.isFinite(host.memAvailableBytes) && host.memAvailableBytes >= 0) {
    parts.push(`${formatGiB(host.memAvailableBytes)} RAM free`);
  } else if (typeof host.memTotalBytes === "number" && host.memTotalBytes > 0) {
    parts.push(`${formatGiB(host.memTotalBytes)} RAM`);
  }

  if (host.activeTurns > 0) {
    parts.push(`${host.activeTurns} active`);
  }

  return parts.length > 0 ? parts.join(" · ") : "Connected";
}

function normalizeRouteKind(value: unknown): FleetRouteKind {
  switch (value) {
    case "loopback":
    case "lan":
    case "tailnet":
    case "ssh-tunnel":
    case "relay":
      return value;
    case "tailscale":
      return "tailnet";
    case "direct":
    case "local":
      return "lan";
    default:
      return "relay";
  }
}

function normalizeHostKind(value: unknown): FleetHostKind {
  switch (value) {
    case "local":
    case "machine":
    case "ssh":
    case "cloud-vm":
      return value;
    case "cloud":
      return "cloud-vm";
    default:
      return "machine";
  }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function roundScore(score: number): number {
  return Math.round(score * 10_000) / 10_000;
}

function buildEligibleExplanation(host: FleetHostTelemetry): string {
  return `${formatRouteLabel(host.route)} · ${formatResourceSummary(host)}`;
}

/**
 * Deterministic fleet placement scorer matching the backend scoring contract:
 *   score = weight * cores * (1 - cpuUsage) * availMemGb * routeBonus / (1 + activeTurns * 0.25)
 *
 * Rejects hosts that are:
 * - offline
 * - telemetry stale (> 30s old)
 * - CPU saturated (>= 95%)
 * - low free memory (<= 5% of total RAM)
 * - missing the required agent (when `requiredAgent` is specified)
 */
export function scoreFleetCandidates(
  candidates: readonly FleetHostCandidateInput[],
  nowMs: number,
  requiredAgent?: string | null,
  preferredTarget?: string | null,
): FleetPlacementPreview {
  const normalizedAgent = requiredAgent?.trim().toLowerCase() || null;
  const normalizedPreferred =
    preferredTarget && preferredTarget !== "auto" ? preferredTarget.trim() : null;

  const evaluated: FleetHostTelemetry[] = candidates.map((raw) => {
    const activeTurns = Math.max(0, Math.floor(finiteNumber(raw.activeTurns) ?? 0));
    const availableAgents = Array.isArray(raw.availableAgents)
      ? raw.availableAgents.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    const cores = finiteNumber(raw.cores);
    const cpuUsage = finiteNumber(raw.cpuUsage);
    const memTotalBytes = finiteNumber(raw.memTotalBytes);
    const memAvailableBytes = finiteNumber(raw.memAvailableBytes);
    const observedAtMs = finiteNumber(raw.observedAtMs);
    const weight = finiteNumber(raw.weight) ?? 1.0;

    const base: FleetHostTelemetry = {
      hostId: raw.hostId,
      targetToken: raw.targetToken,
      kind: normalizeHostKind(raw.kind),
      label: raw.label,
      online: Boolean(raw.online),
      route: normalizeRouteKind(raw.route),
      ...(cores !== null ? { cores } : {}),
      ...(cpuUsage !== null ? { cpuUsage } : {}),
      ...(memTotalBytes !== null ? { memTotalBytes } : {}),
      ...(memAvailableBytes !== null ? { memAvailableBytes } : {}),
      ...(raw.memAssumed ? { memAssumed: true } : {}),
      activeTurns,
      availableAgents,
      ...(observedAtMs !== null ? { observedAtMs } : {}),
      weight,
      score: null,
      eligible: false,
      rejectionReason: null,
      explanation: "",
    };

    if (!base.online) {
      return {
        ...base,
        eligible: false,
        rejectionReason: "offline",
        explanation: "Offline",
      };
    }

    if (observedAtMs !== null && nowMs - observedAtMs > FLEET_STALE_AFTER_MS) {
      const ageSeconds = Math.max(1, Math.round((nowMs - observedAtMs) / 1000));
      return {
        ...base,
        eligible: false,
        rejectionReason: "stale_telemetry",
        explanation: `Telemetry stale (${ageSeconds}s old)`,
      };
    }

    if (cpuUsage !== null && cpuUsage >= FLEET_MAX_CPU_USAGE) {
      return {
        ...base,
        eligible: false,
        rejectionReason: "cpu_saturated",
        explanation: `CPU saturated (${Math.round(clampUnit(cpuUsage) * 100)}%)`,
      };
    }

    if (
      memTotalBytes !== null &&
      memTotalBytes > 0 &&
      memAvailableBytes !== null &&
      memAvailableBytes / memTotalBytes <= FLEET_MIN_FREE_MEM_RATIO
    ) {
      const freePct = Math.max(0, Math.round((memAvailableBytes / memTotalBytes) * 100));
      return {
        ...base,
        eligible: false,
        rejectionReason: "low_memory",
        explanation: `Low free memory (${freePct}% free)`,
      };
    }

    if (
      normalizedAgent &&
      !availableAgents.some((agent) => agent.trim().toLowerCase() === normalizedAgent)
    ) {
      return {
        ...base,
        eligible: false,
        rejectionReason: "agent_unavailable",
        explanation: `Agent "${requiredAgent?.trim()}" is not available on this host`,
      };
    }

    const effectiveWeight = weight > 0 ? weight : 1.0;
    const effectiveCores = cores !== null && cores > 0 ? cores : 1;
    const effectiveCpu = cpuUsage !== null ? clampUnit(cpuUsage) : 0.25;
    const availMemGb =
      memAvailableBytes !== null && memAvailableBytes > 0
        ? memAvailableBytes / GIB
        : memTotalBytes !== null && memTotalBytes > 0
          ? (memTotalBytes * 0.5) / GIB
          : 1;
    const routeBonus = FLEET_ROUTE_BONUS[base.route];

    const rawScore =
      (effectiveWeight * effectiveCores * (1 - effectiveCpu) * availMemGb * routeBonus) /
      (1 + activeTurns * 0.25);
    const score = roundScore(Math.max(0, rawScore));

    return {
      ...base,
      score,
      eligible: true,
      rejectionReason: null,
      explanation: buildEligibleExplanation(base),
    };
  });

  const sorted = [...evaluated].sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (a.eligible && b.eligible) {
      const scoreDiff = (b.score ?? 0) - (a.score ?? 0);
      if (Math.abs(scoreDiff) > 1e-9) return scoreDiff;
      const routeDiff = FLEET_ROUTE_BONUS[b.route] - FLEET_ROUTE_BONUS[a.route];
      if (Math.abs(routeDiff) > 1e-9) return routeDiff;
      if (a.activeTurns !== b.activeTurns) return a.activeTurns - b.activeTurns;
      return a.hostId.localeCompare(b.hostId);
    }
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.hostId.localeCompare(b.hostId);
  });

  const preferredMatch = normalizedPreferred
    ? sorted.find(
        (candidate) =>
          candidate.targetToken === normalizedPreferred || candidate.hostId === normalizedPreferred,
      )
    : undefined;

  const winner =
    preferredMatch?.eligible
      ? preferredMatch
      : sorted.find((candidate) => candidate.eligible) ?? null;

  let explanation: string;
  if (!winner) {
    explanation =
      sorted.length === 0
        ? "No devices are connected."
        : `No eligible device available (${sorted[0]?.explanation ?? "all hosts ineligible"}).`;
  } else if (preferredMatch?.eligible) {
    explanation = `Preferred device ${winner.label} selected (${winner.explanation}).`;
  } else if (preferredMatch && !preferredMatch.eligible) {
    explanation = `${preferredMatch.label} is unavailable (${preferredMatch.explanation}); selected ${winner.label} (${winner.explanation}).`;
  } else {
    explanation = `Selected ${winner.label} (${winner.explanation}).`;
  }

  return {
    recommendedTarget: winner?.targetToken ?? null,
    recommendedHostId: winner?.hostId ?? null,
    explanation,
    candidates: sorted,
    computedAtMs: nowMs,
  };
}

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
