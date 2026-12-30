/**
 * TypeScript client wrappers, types, and React hook for PRO-608:
 * 1-Click SSH Cloud VM Auto-Deploy, Remote Auth & Multi-Instance Fleet Federation.
 */
import { useCallback, useEffect, useState } from "react";
import { invoke, type SshTunnelStatus } from "@/lib/api";
import type { MachineRoute, MachineRouteKind, PairedMachine } from "@/types/machines";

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
  remoteUser?: string | null;
  remoteIsRoot?: boolean;
  healthOk: boolean;
  bootstrapScript: string;
  uploadScript: string;
  sshTunnelArgs: string[];
  message: string;
}

/** What the setup reports while no release for servers is signed yet. The same
 *  code also comes with a look-up that failed or a signature that is wrong. */
const NO_SIGNED_RELEASE = "no_signed_release:there is no signed TerminalX";

/** The message of a setup as people read it. What is not known here is shown
 *  as it came, so that nothing is hidden. */
export function deployMessage(message: string): string {
  if (!message.startsWith(NO_SIGNED_RELEASE)) return message;
  return "TerminalX can't be set up or started again on this server yet. The version for servers that this app installs isn't out yet. Nothing was installed on your server, and servers where TerminalX is running go on as before. Try again later; you won't need a new version of the app for it.";
}

export type RouteKind = MachineRouteKind;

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

/** A server reached over SSH, as `server_look` and `server_bring_up` take it. */
export interface ServerRequest {
  target: string;
  sshPort?: number | null;
  identityFile?: string | null;
  configPath?: string | null;
}

/** What may be done with a server, and what stands in the way (`ssh_fleet::server_look::Way`). */
export type ServerWay =
  | { way: "nothing" }
  | { way: "setUp" }
  | { way: "handOver"; pid: number; from: string }
  | { way: "restartNeeded"; pid: number; from: string | null }
  | { way: "refused"; reason: "system" | "noVersion" | "noService" | "portTaken" }
  | { way: "refused"; reason: "olderThanThere"; there: string; newest: string }
  | { way: "refused"; reason: "noRoom"; freeKb: number }
  | { way: "refused"; reason: "somebodyElses"; path: string };

export interface ServerLooked {
  look: { copies: { path: string; version: string | null; installed: "version" | "byTheApp" | "otherwise"; pid: number | null; current: boolean }[] };
  way: ServerWay;
  /** The signed version it would get. */
  newest: string | null;
  /** Why there is none, when the list could not be read or did not hold. */
  noVersion: string | null;
}

export type ServerBroughtUp =
  | { ended: "done"; version: string; said: string }
  | { ended: "waits"; version: string; said: string }
  | { ended: "notDone"; way: ServerWay }
  | { ended: "failed"; why: string; left: "unchanged" | "back" | "stopping" | "nothingRuns" | "unknown" };

/** Look at a server over SSH. Changes nothing there. */
export function lookAtServer(server: ServerRequest): Promise<ServerLooked> {
  return invoke<ServerLooked>("server_look", { server });
}

/** Bring the copy this app put on a server to the signed version. Without `stop` nothing is ended: it goes on as the new one, or answers `waits`. `stop` is the process a person agreed to stop. */
export function bringServerUp(server: ServerRequest, stop: number | null): Promise<ServerBroughtUp> {
  return invoke<ServerBroughtUp>("server_bring_up", { server, stop });
}

export interface SshHostKeyFingerprint {
  keyType: string;
  sha256: string;
  rawKey: string;
}

export interface InspectSshHostKeyRequest {
  target: string;
  sshPort?: number | null;
  identityFile?: string | null;
  configPath?: string | null;
}

export interface SshHostKeyInspection {
  host: string;
  port: number;
  known: boolean;
  changed: boolean;
  fingerprints: SshHostKeyFingerprint[];
  knownHostsLine?: string | null;
  remediationCommand?: string | null;
}

export interface TrustSshHostKeyRequest {
  host: string;
  port: number;
  keyType: string;
  rawKey: string;
  expectedSha256: string;
}

export interface TrustSshHostKeyResult {
  host: string;
  port: number;
  knownHostsLine: string;
}

export interface SshConnectAndPairRequest {
  target: string;
  sshPort?: number | null;
  identityFile?: string | null;
  configPath?: string | null;
  version?: string;
  launcherId?: string;
  remotePort?: number;
  localPort?: number | null;
  ownershipMode?: OwnershipMode;
  delivery?: BinaryDeliveryStrategy;
  route?: MachineRoute;
  trustHostKey?: TrustSshHostKeyRequest | null;
}

export interface SshConnectAndPairResult {
  machine: PairedMachine | null;
  tunnel: SshTunnelStatus | null;
  deploy: DeployRemoteServeResult;
  fallbackToManualPair: boolean;
  fallbackReason: string | null;
}

export interface SshRemoteAccountLoginRequest {
  target: string;
  sshPort?: number | null;
  identityFile?: string | null;
  configPath?: string | null;
  remotePort?: number;
  binaryPath?: string | null;
  machineId?: string | null;
}

export interface SshRemoteAccountLoginResult {
  loginId: string;
  alreadyAuthenticated: boolean;
  verificationUri: string | null;
  verificationUriComplete: string | null;
  userCode: string | null;
  expiresIn: number | null;
  account: string | null;
  message?: string | null;
}

export interface SshRemoteLoginStatusEvent {
  loginId: string;
  status: "authenticated" | "error";
  account?: string | null;
  message?: string | null;
}

export const SSH_REMOTE_LOGIN_STATUS_EVENT = "ssh_remote_login_status" as const;

export interface SshStartPhonePairRequest {
  target: string;
  sshPort?: number | null;
  identityFile?: string | null;
  configPath?: string | null;
  remotePort?: number;
  binaryPath?: string | null;
  machineId?: string | null;
}

export interface SshStartPhonePairResult {
  sessionId: string;
  code: string;
  link: string;
  expiresAt: number;
}

export interface SshPhonePairEvent {
  sessionId: string;
  event: "pending" | "approved" | "rejected" | "expired" | "error";
  fingerprint?: string | null;
  deviceName?: string | null;
  message?: string | null;
}

export const SSH_PHONE_PAIR_EVENT = "ssh_phone_pair_event" as const;

export interface SshApprovePhonePairRequest {
  sessionId: string;
  approve?: boolean;
}

export interface SshApprovePhonePairResult {
  sessionId: string;
  approved: boolean;
  status: string;
  message: string | null;
}

/** Auto-discover SSH hosts from `~/.ssh/config`, `Include` globs, and `ssh -G`. */
export function discoverSshHosts(
  options?: DiscoverSshHostsOptions,
): Promise<DiscoveredSshHost[]> {
  return invoke<DiscoveredSshHost[]>("discover_ssh_hosts", {
    options: options ?? null,
  });
}

/** Inspect an SSH host's key against `~/.ssh/known_hosts` and fetch its SHA-256 fingerprint(s). */
export function inspectSshHostKey(
  request: InspectSshHostKeyRequest,
): Promise<SshHostKeyInspection> {
  return invoke<SshHostKeyInspection>("inspect_ssh_host_key", { request });
}

/** Persist a user-verified SSH host key into `~/.ssh/known_hosts` after SHA-256 confirmation. */
export function trustSshHostKey(
  request: TrustSshHostKeyRequest,
): Promise<TrustSshHostKeyResult> {
  return invoke<TrustSshHostKeyResult>("trust_ssh_host_key", { request });
}

/** Plan or execute 1-click versioned `terminalx-serve` deployment over SSH. */
export function deployRemoteServe(
  request: DeployRemoteServeRequest,
): Promise<DeployRemoteServeResult> {
  return invoke<DeployRemoteServeResult>("deploy_remote_serve", { request });
}

/** 1-click deploy (loopback-only), ephemeral SSH tunnel, and automatic E2EE pairing into Your machines. */
export function sshConnectAndPair(
  request: SshConnectAndPairRequest,
): Promise<SshConnectAndPairResult> {
  return invoke<SshConnectAndPairResult>("ssh_connect_and_pair", { request });
}

/** Start headless device-code account login on a remote SSH host so it joins Relay & Account Directory. */
export function sshRemoteAccountLogin(
  request: SshRemoteAccountLoginRequest,
): Promise<SshRemoteAccountLoginResult> {
  return invoke<SshRemoteAccountLoginResult>("ssh_remote_account_login", { request });
}

/** Start a remote phone QR pairing session on an SSH-managed `terminalx-serve` host. */
export function sshStartPhonePair(
  request: SshStartPhonePairRequest,
): Promise<SshStartPhonePairResult> {
  return invoke<SshStartPhonePairResult>("ssh_start_phone_pair", { request });
}

/** Approve or reject an incoming phone pairing request on an active SSH phone-pair session. */
export function sshApprovePhonePair(
  request: SshApprovePhonePairRequest,
): Promise<SshApprovePhonePairResult> {
  return invoke<SshApprovePhonePairResult>("ssh_approve_phone_pair", { request });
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

function classifyIpv4Octets(a: number, b: number): RouteKind {
  if (a === 127) return "local";
  if (a === 100 && b >= 64 && b <= 127) return "tailscale";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) {
    return "lan";
  }
  return "direct";
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

/**
 * Parse a normalized IPv6 address (with optional `::` compression, zone ID, or
 * embedded trailing IPv4 such as `::ffff:100.64.0.2`) into its 8 16-bit segments.
 */
function parseIpv6Segments(rawHost: string): number[] | null {
  // Strip optional zone ID (e.g. fe80::1%en0)
  const zoneIdx = rawHost.indexOf("%");
  const host = zoneIdx >= 0 ? rawHost.slice(0, zoneIdx) : rawHost;
  if (!host.includes(":")) return null;

  const halves = host.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string, allowEmbeddedIpv4: boolean): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const segs: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (allowEmbeddedIpv4 && i === tokens.length - 1 && token.includes(".")) {
        const octets = parseIpv4Octets(token);
        if (!octets) return null;
        segs.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        segs.push(parseInt(token, 16));
      }
    }
    return segs;
  };

  if (halves.length === 1) {
    const segs = parseSide(halves[0], true);
    return segs && segs.length === 8 ? segs : null;
  }

  const left = parseSide(halves[0], false);
  const right = parseSide(halves[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function classifyIpv6Segments(segments: readonly number[]): RouteKind {
  const isLoopback =
    segments[0] === 0 &&
    segments[1] === 0 &&
    segments[2] === 0 &&
    segments[3] === 0 &&
    segments[4] === 0 &&
    segments[5] === 0 &&
    segments[6] === 0 &&
    segments[7] === 1;
  if (isLoopback) return "local";

  // IPv4-mapped IPv6 address (::ffff:a.b.c.d)
  const isIpv4Mapped =
    segments[0] === 0 &&
    segments[1] === 0 &&
    segments[2] === 0 &&
    segments[3] === 0 &&
    segments[4] === 0 &&
    segments[5] === 0xffff;
  if (isIpv4Mapped) {
    const a = (segments[6] >> 8) & 0xff;
    const b = segments[6] & 0xff;
    return classifyIpv4Octets(a, b);
  }

  // Tailscale IPv6 ULA prefix fd7a:115c:a1e0::/48
  if (segments[0] === 0xfd7a && segments[1] === 0x115c && segments[2] === 0xa1e0) {
    return "tailscale";
  }

  // fc00::/7 Unique Local Address or fe80::/10 link-local
  if ((segments[0] & 0xfe00) === 0xfc00 || (segments[0] & 0xffc0) === 0xfe80) {
    return "lan";
  }

  return "direct";
}

function extractEndpointHost(trimmed: string): string {
  try {
    return new URL(trimmed).hostname;
  } catch {
    if (trimmed.startsWith("[")) {
      const closing = trimmed.indexOf("]");
      if (closing > 0) return trimmed.slice(1, closing);
    }
    // Bare IPv6 address (multiple colons, no brackets)
    if (trimmed.indexOf(":") !== trimmed.lastIndexOf(":")) {
      return trimmed;
    }
    return trimmed.split(":")[0] ?? trimmed;
  }
}

/**
 * Classify an endpoint URL or host into its canonical [`RouteKind`], aligned with
 * `src-tauri/src/ssh_fleet/federation.rs::classify_endpoint_route_kind`.
 */
export function classifyEndpointRouteKind(endpoint: string, tailscaleHint = false): RouteKind {
  const trimmed = endpoint.trim();
  if (trimmed.startsWith("ssh://")) return "ssh-tunnel";
  if (trimmed.startsWith("relay://") || trimmed.includes(".relay.")) return "relay";
  const lower = extractEndpointHost(trimmed).replace(/^\[|\]$/g, "").toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower === "127.0.0.1" || lower === "::1") {
    return "local";
  }
  if (tailscaleHint || lower.endsWith(".ts.net")) return "tailscale";
  if (lower.endsWith(".local") || lower.endsWith(".local.")) return "lan";
  const ipv4 = parseIpv4Octets(lower);
  if (ipv4) {
    return classifyIpv4Octets(ipv4[0], ipv4[1]);
  }
  const ipv6 = parseIpv6Segments(lower);
  if (ipv6) {
    return classifyIpv6Segments(ipv6);
  }
  return "direct";
}

/**
 * Build candidate routes for a paired machine matching `remote::machine_client::build_route_candidates`
 * so frontend diagnostics and `rankMachineRoutes` share the exact same candidate structure.
 */
export function buildMachineRouteCandidates(
  machine: PairedMachine,
  options?: { signedInUserId?: string | null },
): MachineRouteCandidate[] {
  const seen = new Set<string>();
  const candidates: MachineRouteCandidate[] = [];

  for (const endpoint of machine.directEndpoints) {
    const kind = classifyEndpointRouteKind(endpoint);
    if (machine.ssh != null && kind === "local") continue;
    if (seen.has(endpoint)) continue;
    seen.add(endpoint);
    candidates.push({
      routeId: endpoint,
      kind,
      endpoint,
      learned: false,
      allowsCleartextToken: true,
    });
  }

  if (machine.ssh != null) {
    const sshPort = machine.ssh.sshPort ?? 22;
    const uri = `ssh://${machine.ssh.target.trim()}:${sshPort}/${machine.ssh.remotePort}`;
    if (!seen.has(uri)) {
      seen.add(uri);
      candidates.push({
        routeId: uri,
        kind: "ssh-tunnel",
        endpoint: uri,
        learned: false,
        allowsCleartextToken: true,
      });
    }
  }

  const relayAllowed =
    machine.route === "relayAndNearby" &&
    machine.relay != null &&
    (options?.signedInUserId === undefined || options.signedInUserId === machine.relay.userId);
  if (relayAllowed && !seen.has("relay")) {
    seen.add("relay");
    candidates.push({
      routeId: "relay",
      kind: "relay",
      endpoint: "relay://terminalx-relay",
      learned: false,
      allowsCleartextToken: true,
    });
  }

  return candidates;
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
