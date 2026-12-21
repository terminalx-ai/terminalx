import { invoke } from "@tauri-apps/api/core";

export const DEFAULT_EXTERNAL_MCP_PORT = 7742;
export const MIN_EXTERNAL_MCP_PORT = 1024;
export const MAX_EXTERNAL_MCP_PORT = 65535;

export interface ExternalMcpSettings {
  enabled: boolean;
  port: number;
  readOnly: boolean;
  allowPairedMachines: boolean;
  allowCloud: boolean;
  publicUrl?: string | null;
}

export interface ConsentPinView {
  pin: string;
  expiresAt: number;
  remainingAttempts: number;
}

export interface AuthorizedClientView {
  clientId: string;
  clientName: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt?: number | null;
  accessExpiresAt: number;
}

export interface McpAuditEntry {
  timestamp: string;
  client: string;
  authKind: string;
  method: string;
  target: string;
  allowed: boolean;
  reason?: string | null;
}

export interface ExternalMcpStatusView {
  running: boolean;
  bindUrl?: string | null;
  effectiveUrl?: string | null;
  oauthMetadataUrl?: string | null;
  tunnelRunning: boolean;
  tunnelUrl?: string | null;
  cloudflaredAvailable: boolean;
  tokenFilePath?: string | null;
  lastError?: string | null;
  settings: ExternalMcpSettings;
  activePin?: ConsentPinView | null;
  authorizedClients: AuthorizedClientView[];
  recentAudit: McpAuditEntry[];
}

export interface ExternalMcpClientSnippets {
  mcpUrl: string;
  stdioJson: string;
  httpJson: string;
  responsesApiJson: string;
  bearerToken?: string | null;
}

export function validateExternalMcpPort(port: number): string | null {
  if (!Number.isInteger(port) || port < MIN_EXTERNAL_MCP_PORT || port > MAX_EXTERNAL_MCP_PORT) {
    return `Port must be a whole number between ${MIN_EXTERNAL_MCP_PORT} and ${MAX_EXTERNAL_MCP_PORT}.`;
  }
  return null;
}

export function validateExternalMcpPublicUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.length > 1024) return "Public URL is too long.";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "Public URL must be a valid https:// URL.";
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return "Public URL must not include credentials or a fragment.";
  }
  if (parsed.protocol !== "https:") {
    const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    const isLoopback =
      parsed.protocol === "http:" &&
      (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host));
    if (!isLoopback) {
      return "Public URL must use https:// (for example a Cloudflare Tunnel or Tailscale Funnel URL).";
    }
  }
  return null;
}

export const externalMcp = {
  status: () => invoke<ExternalMcpStatusView>("external_mcp_status"),
  updateSettings: (settings: ExternalMcpSettings) =>
    invoke<ExternalMcpStatusView>("external_mcp_update_settings", { settingsInput: settings }),
  generateConsentPin: () => invoke<ExternalMcpStatusView>("external_mcp_generate_consent_pin"),
  rotateToken: () => invoke<ExternalMcpStatusView>("external_mcp_rotate_token"),
  revokeClient: (clientId: string) =>
    invoke<ExternalMcpStatusView>("external_mcp_revoke_client", { clientId }),
  revokeAllClients: () => invoke<ExternalMcpStatusView>("external_mcp_revoke_all_clients"),
  clearAudit: () => invoke<ExternalMcpStatusView>("external_mcp_clear_audit"),
  tunnelStart: () => invoke<ExternalMcpStatusView>("external_mcp_tunnel_start"),
  tunnelStop: () => invoke<ExternalMcpStatusView>("external_mcp_tunnel_stop"),
  clientConfig: (includeToken = false) =>
    invoke<ExternalMcpClientSnippets>("external_mcp_client_config", { includeToken }),
};
