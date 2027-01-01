/**
 * Which machine new work should go to, by what each has free: the one rule of the desktop and the phone, and the twin
 * of `src-tauri/src/fleet/placement.rs`. Pure: who asks the machines, and how, is each app's own.
 */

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

export const FLEET_STALE_AFTER_MS = 30_000;
export const FLEET_MAX_CPU_USAGE = 0.95;
export const FLEET_MIN_FREE_MEM_RATIO = 0.05;
export const GIB = 1024 * 1024 * 1024;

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

export function normalizeRouteKind(value: unknown): FleetRouteKind {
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

export function normalizeHostKind(value: unknown): FleetHostKind {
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

export function finiteNumber(value: unknown): number | null {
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
