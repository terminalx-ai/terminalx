import { invoke } from "@tauri-apps/api/core";
import { secretStoreShort } from "@/lib/platform";
import { invalidateMcpStatus } from "@/lib/startupCache";

export type McpGatewayMode = "local" | "self_hosted" | "cloud";

export interface McpGatewayProfileOverride {
  enabled?: boolean;
  profile?: string;
  endpointUrl?: string;
}

export interface McpGatewaySettings {
  enabled: boolean;
  mode: McpGatewayMode;
  endpointUrl: string;
  serverName: string;
  defaultProfile?: string | null;
  projectProfiles: Record<string, McpGatewayProfileOverride>;
  accountProfiles: Record<string, McpGatewayProfileOverride>;
}

export interface McpGatewayConfigView {
  config: McpGatewaySettings;
  hasDefaultToken: boolean;
  profileTokens: Record<string, boolean>;
}

export type McpGatewayProbeStatus = "connected" | "needs_auth" | "unreachable" | "invalid_config";

export interface McpGatewayTestResult {
  status: McpGatewayProbeStatus;
  endpointUrl: string;
  profile?: string | null;
  detail: string;
  latencyMs: number;
  serverName?: string | null;
  serverVersion?: string | null;
}

export const DEFAULT_MCP_GATEWAY_ENDPOINT_URL = "http://127.0.0.1:4788/mcp";
export const DEFAULT_MCP_GATEWAY_SERVER_NAME = "executor";
export const DEFAULT_MCP_GATEWAY_MIN_ARM_MS = 400;

export function hasTauriMcpGatewayRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

export function isMcpGatewayNotArmedError(err: unknown): boolean {
  const text = (err instanceof Error ? err.message : typeof err === "string" ? err : String(err)).toLowerCase();
  return (
    text.includes("not_armed_yet") ||
    text.includes("arming_delay_not_elapsed") ||
    text.includes("arming delay")
  );
}

export type McpGatewayStaleProposalErrorCode =
  | "proposal_expired"
  | "proposal_not_found"
  | "proposal_already_resolved";

export function getMcpGatewayStaleProposalErrorCode(
  err: unknown,
): McpGatewayStaleProposalErrorCode | null {
  const text = (
    err instanceof Error ? err.message : typeof err === "string" ? err : String(err)
  ).toLowerCase();
  if (text.includes("proposal_expired") || text.includes("approval_expired")) {
    return "proposal_expired";
  }
  if (text.includes("proposal_not_found") || text.includes("approval_not_found")) {
    return "proposal_not_found";
  }
  if (
    text.includes("proposal_already_resolved") ||
    text.includes("approval_already_resolved")
  ) {
    return "proposal_already_resolved";
  }
  return null;
}

export function isMcpGatewayStaleProposalError(err: unknown): boolean {
  return getMcpGatewayStaleProposalErrorCode(err) !== null;
}

export const MCP_GATEWAY_MODE_OPTIONS: readonly { value: McpGatewayMode; label: string }[] = [
  { value: "local", label: "Local" },
  { value: "self_hosted", label: "Self-hosted" },
  { value: "cloud", label: "Cloud" },
];

const RESERVED_SERVER_NAMES = new Set(["terminalx", "computer", "guest_computer"]);

export function validateGatewayServerName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a server name.";
  if (trimmed.length > 64) return "Server name must be at most 64 characters.";
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(trimmed)) {
    return "Start with a letter or digit and use only letters, digits, '-' or '_'.";
  }
  const lower = trimmed.toLowerCase();
  if (RESERVED_SERVER_NAMES.has(lower) || lower === "cloud_browser" || lower.startsWith("cloud_browser")) {
    return `'${trimmed}' is reserved by TerminalX. Choose another server name.`;
  }
  return null;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  return false;
}

export function validateGatewayEndpointUrl(rawUrl: string, mode: McpGatewayMode): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "Enter an endpoint URL.";
  if (trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return "Endpoint URL is not valid.";
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "Enter a valid URL (for example http://127.0.0.1:4788/mcp or https://gateway.example.com/mcp).";
  }
  if (parsed.username || parsed.password) {
    return `Do not put a password or token in the address. Keep it in ${secretStoreShort} instead.`;
  }
  if (!parsed.hostname) return "Endpoint URL must include a host.";
  if (mode === "local") {
    if (parsed.protocol === "https:") return null;
    if (parsed.protocol === "http:") {
      return isLoopbackHost(parsed.hostname)
        ? null
        : "Local http:// endpoints must target loopback (127.0.0.1, ::1, or localhost). Use https:// for remote hosts.";
    }
    return "Use an http:// (loopback) or https:// URL.";
  }
  if (parsed.protocol !== "https:") {
    return "Self-hosted and cloud endpoints require https://.";
  }
  return null;
}

export function validateGatewayProfileName(profile: string): string | null {
  const trimmed = profile.trim();
  if (!trimmed) return null;
  if (trimmed.length > 128) return "Profile name must be at most 128 characters.";
  if (!/^[A-Za-z0-9._:-]+$/.test(trimmed)) {
    return "Use only letters, digits, '-', '_', '.', and ':'.";
  }
  return null;
}

function invalidateAfter<T>(promise: Promise<T>): Promise<T> {
  return promise.then((result) => {
    invalidateMcpStatus();
    return result;
  });
}

export const mcpGateway = {
  getConfig: () => invoke<McpGatewayConfigView>("mcp_gateway_get_config"),
  saveConfig: (config: McpGatewaySettings) =>
    invalidateAfter(invoke<McpGatewayConfigView>("mcp_gateway_save_config", { config })),
  setToken: (token: string, profile?: string | null) =>
    invalidateAfter(
      invoke<McpGatewayConfigView>("mcp_gateway_set_token", {
        profile: profile?.trim() || null,
        token,
      }),
    ),
  clearToken: (profile?: string | null) =>
    invalidateAfter(
      invoke<McpGatewayConfigView>("mcp_gateway_clear_token", {
        profile: profile?.trim() || null,
      }),
    ),
  testConnection: (params?: {
    endpointUrl?: string;
    mode?: McpGatewayMode;
    profile?: string | null;
  }) =>
    invoke<McpGatewayTestResult>("mcp_gateway_test_connection", {
      endpointUrl: params?.endpointUrl?.trim() || null,
      mode: params?.mode ?? null,
      profile: params?.profile?.trim() || null,
    }),
  loopbackStatus: () => invoke<LoopbackMcpGatewayStatus>("mcp_gateway_loopback_status"),
  issueSessionToken: (sessionId: string, ttlMs?: number) =>
    invoke<IssuedGatewaySessionToken>("mcp_gateway_issue_session_token", {
      sessionId,
      ttlMs: ttlMs ?? null,
    }),
  revokeSessionToken: (sessionId: string) =>
    invoke<{ sessionId: string; revokedTokens: number; releasedLeases: number }>(
      "mcp_gateway_revoke_session_token",
      { sessionId },
    ),
  proposeAddition: (proposal: PendingMcpAdditionProposal) =>
    invoke<PendingMcpAdditionView>("mcp_gateway_propose_addition", { proposal }),
  listPendingAdditions: () =>
    invoke<PendingMcpAdditionView[]>("mcp_gateway_list_pending_additions"),
  decideAddition: (approvalId: string, decision: "approve" | "reject") =>
    invoke<PendingMcpAdditionView>("mcp_gateway_decide_addition", { approvalId, decision }),
};

export function decideMcpGatewayAddition(
  approvalId: string,
  decision: "approve" | "reject",
): Promise<PendingMcpAdditionView> {
  return mcpGateway.decideAddition(approvalId, decision);
}

export function isLoopbackMcpGatewayStatus(value: unknown): value is LoopbackMcpGatewayStatus {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<LoopbackMcpGatewayStatus>;
  return (
    typeof candidate.running === "boolean" &&
    typeof candidate.activeTokens === "number" &&
    typeof candidate.pendingAdditions === "number" &&
    typeof candidate.minArmMs === "number" &&
    Boolean(candidate.poolStats && typeof candidate.poolStats === "object") &&
    Array.isArray(candidate.upstreams)
  );
}

export function isPendingMcpAdditionList(value: unknown): value is PendingMcpAdditionView[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as Partial<PendingMcpAdditionView>).approvalId === "string" &&
        typeof (item as Partial<PendingMcpAdditionView>).name === "string",
    )
  );
}

export interface PooledUpstreamSummary {
  serverId: string;
  name: string;
  transportKind: "http" | "sse" | "stdio" | string;
  refcount: number;
  stdioRunning: boolean;
  stdioPid?: number | null;
  totalRequests: number;
}

export interface UpstreamPoolStats {
  registeredServers: number;
  liveStdioProcesses: number;
  totalSessionLeases: number;
  totalRequests: number;
  stdioSpawns: number;
  oauthRefreshRetries: number;
  idleReaps: number;
}

export interface LoopbackMcpGatewayStatus {
  running: boolean;
  endpointUrl?: string | null;
  boundPort?: number | null;
  activeTokens: number;
  pendingAdditions: number;
  minArmMs: number;
  poolStats: UpstreamPoolStats;
  upstreams: PooledUpstreamSummary[];
}

export interface IssuedGatewaySessionToken {
  tokenId: string;
  sessionId: string;
  bearerToken: string;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface PendingMcpAdditionProposal {
  name: string;
  transportKind: "http" | "sse" | "stdio";
  target: string;
  serverId?: string | null;
  requestedBySession?: string | null;
  source?: string | null;
  requestedScopes?: string[] | null;
}

export interface PendingMcpAdditionView {
  approvalId: string;
  serverId?: string;
  name: string;
  transportKind: string;
  target: string;
  requestedBySession?: string | null;
  source?: string | null;
  requestedScopes?: string[] | null;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAtMs: number;
  armedAtMs: number;
  expiresAtMs: number;
  remainingArmMs: number;
  minArmMs: number;
}
