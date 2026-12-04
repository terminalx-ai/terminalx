/**
 * TypeScript client wrappers, types, and React hook for PRO-608:
 * 1-Click SSH Cloud VM Auto-Deploy, Remote Auth & Multi-Instance Fleet Federation.
 */
import { useCallback, useEffect, useState } from "react";
import { invoke } from "@/lib/api";

export interface DiscoveredSshHost {
  alias: string;
  hostName: string;
  user: string | null;
  port: number;
  identityFiles: string[];
  proxyJump: string | null;
  forwardAgent: boolean | null;
  sourceFile: string;
  resolvedViaSshG: boolean;
}

export interface DiscoverSshHostsOptions {
  configPath?: string | null;
  resolveWithSshG?: boolean;
}

export interface RemotePlatform {
  os: string;
  arch: string;
  targetTriple: string;
}

export type InstanceOwnership =
  | { kind: "managed"; launcherId: string }
  | { kind: "external" };

export type OwnershipMode = "auto" | "managed" | "externalOnly";

export type BinaryDeliveryStrategy =
  | {
      strategy: "downloadWithUploadFallback";
      downloadUrlTemplate: string;
      expectedSha256?: string | null;
    }
  | {
      strategy: "airGappedUpload";
    };

export interface DeployRemoteServeRequest {
  target: string;
  sshPort?: number | null;
  identityFile?: string | null;
  version: string;
  launcherId: string;
  remotePort?: number;
  localTunnelPort?: number;
  ownershipMode?: OwnershipMode;
  delivery: BinaryDeliveryStrategy;
  dryRun?: boolean;
}

export type DeployStatus = "ready" | "adopted" | "needUpload" | "planned" | "error";

export interface DeployRemoteServeResult {
  status: DeployStatus;
  target: string;
  platform: RemotePlatform | null;
  binaryPath: string;
  ownership: InstanceOwnership | null;
  remotePort: number;
  localTunnelPort: number | null;
  remotePid: number | null;
  remoteVersion: string | null;
  healthOk: boolean;
  bootstrapScript: string;
  uploadScript: string;
  sshTunnelArgs: string[];
  message: string;
}

export type RouteKind =
  | "local"
  | "direct"
  | "lan"
  | "tailscale"
  | "ssh-tunnel"
  | "relay";

export interface MachineRouteCandidate {
  routeId: string;
  kind: RouteKind;
  endpoint: string;
  learned?: boolean;
  allowsCleartextToken?: boolean;
  observedLatencyMs?: number | null;
  observedHealthy?: boolean | null;
}

export interface RankedMachineRoute {
  routeId: string;
  kind: RouteKind;
  endpoint: string;
  healthy: boolean;
  latencyMs: number | null;
  score: number;
  reason: string;
}

export interface HostResourceSnapshot {
  cpuCores: number;
  cpuUsage: number | null;
  memoryTotalBytes: number;
  memoryAvailableBytes: number;
  storageAvailableBytes?: number | null;
  observedAtMs: number;
}

export interface FleetHostCandidate {
  hostId: string;
  label: string;
  connected: boolean;
  weight?: number;
  receivedAtMs?: number | null;
  resources: HostResourceSnapshot | null;
  minStorageBytes?: number | null;
}

export interface ScoredFleetHost {
  hostId: string;
  label: string;
  eligible: boolean;
  score: number;
  rejectionReason: string | null;
}

export interface FleetPlacementDecision {
  selectedHostId: string | null;
  rankedHosts: ScoredFleetHost[];
}

export interface TranscriptCursor {
  sessionId: string;
  tabId: string;
  lastTurnIndex: number;
  lastMessageId?: string | null;
  byteOffset: number;
  summaryDigest?: string | null;
}

export interface GitTransferState {
  repoUrl?: string | null;
  branch: string;
  baseCommit: string;
  headCommit: string;
  aheadCommits: number;
  dirtyPatch?: string | null;
  untrackedFiles?: string[];
  worktreeRelativePath?: string | null;
}

export interface HandoffEndpoint {
  machineId: string;
  environmentId: string;
  workspacePath: string;
  provider: string;
  model?: string | null;
}

export interface PrepareThreadHandoffRequest {
  origin: HandoffEndpoint;
  target: HandoffEndpoint;
  cursor: TranscriptCursor;
  git: GitTransferState;
  epoch: number;
  ttlMs?: number | null;
  metadata?: Record<string, string>;
}

export interface ThreadHandoffPayload {
  version: number;
  handoffId: string;
  epoch: number;
  createdAtMs: number;
  expiresAtMs: number;
  origin: HandoffEndpoint;
  target: HandoffEndpoint;
  cursor: TranscriptCursor;
  git: GitTransferState;
  metadata: Record<string, string>;
  checksumSha256: string;
}

/** Auto-discover SSH hosts from `~/.ssh/config`, `Include` globs, and `ssh -G`. */
export function discoverSshHosts(
  options?: DiscoverSshHostsOptions,
): Promise<DiscoveredSshHost[]> {
  return invoke<DiscoveredSshHost[]>("discover_ssh_hosts", {
    options: options ?? null,
  });
}

/** Plan or execute 1-click versioned `terminalx-serve` deployment over SSH. */
export function deployRemoteServe(
  request: DeployRemoteServeRequest,
): Promise<DeployRemoteServeResult> {
  return invoke<DeployRemoteServeResult>("deploy_remote_serve", { request });
}

/** Rank candidate machine routes across local, direct, LAN, Tailscale, SSH tunnel, and relay. */
export function rankMachineRoutes(
  candidates: MachineRouteCandidate[],
  options?: { probeTimeoutMs?: number; runNetworkProbes?: boolean },
): Promise<RankedMachineRoute[]> {
  return invoke<RankedMachineRoute[]>("rank_machine_routes", {
    candidates,
    probeTimeoutMs: options?.probeTimeoutMs ?? null,
    runNetworkProbes: options?.runNetworkProbes ?? false,
  });
}

/** Score and select the healthiest connected machine in a fleet from CPU/RAM telemetry. */
export function selectFleetHost(
  candidates: FleetHostCandidate[],
  nowMs?: number,
): Promise<FleetPlacementDecision> {
  return invoke<FleetPlacementDecision>("select_fleet_host", {
    candidates,
    nowMs: nowMs ?? null,
  });
}

/** Build an integrity-checked cross-machine `ThreadHandoff` payload. */
export function prepareThreadHandoff(
  request: PrepareThreadHandoffRequest,
  nowMs?: number,
): Promise<ThreadHandoffPayload> {
  return invoke<ThreadHandoffPayload>("prepare_thread_handoff", {
    request,
    nowMs: nowMs ?? null,
  });
}

/** Human-readable label for a [`RouteKind`]. */
export function formatRouteKind(kind: RouteKind): string {
  switch (kind) {
    case "local":
      return "Local";
    case "direct":
      return "Direct";
    case "lan":
      return "LAN";
    case "tailscale":
      return "Tailscale";
    case "ssh-tunnel":
      return "SSH Tunnel";
    case "relay":
      return "Relay";
  }
}

/** Return the top healthy route from a ranked list, or `null` if none are healthy. */
export function pickBestHealthyRoute(
  ranked: readonly RankedMachineRoute[],
): RankedMachineRoute | null {
  return ranked.find((route) => route.healthy) ?? null;
}

/** React hook to discover and refresh SSH hosts from `~/.ssh/config`. */
export function useSshHostDiscovery(options?: DiscoverSshHostsOptions) {
  const [hosts, setHosts] = useState<DiscoveredSshHost[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const configPath = options?.configPath ?? null;
  const resolveWithSshG = options?.resolveWithSshG;

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const discovered = await discoverSshHosts({
        configPath,
        ...(resolveWithSshG === undefined ? {} : { resolveWithSshG }),
      });
      setHosts(discovered);
      return discovered;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      return [];
    } finally {
      setLoading(false);
    }
  }, [configPath, resolveWithSshG]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { hosts, loading, error, refresh };
}
