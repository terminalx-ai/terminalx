/**
 * Shared types, validation, SSE stream parsing, and error copy for Grok Build
 * Cloud Agents (`cloud.agents.grok-build.v1`). Used by both the desktop app
 * and the phone app without React, Tauri, or React Native dependencies.
 */

export const GROK_BUILD_PROVIDER_ID = "grok-build" as const;
export const GROK_BUILD_CAPABILITY = "cloud.agents.grok-build.v1" as const;
export const GROK_BUILD_DISCLOSURE_VERSION = "cloud-provider-connections-2026-08-13" as const;
// Grok Build Cloud Agents (formerly Cursor Cloud Agents, rebranded Nov 2026)
// continues to host its Cloud Agents dashboard and API key page on cursor.com.
export const GROK_BUILD_WEB_URL = "https://cursor.com/agents" as const;
export const GROK_BUILD_API_KEY_HELP_URL = "https://cursor.com/dashboard?tab=cloud-agents" as const;
export const GROK_BUILD_PROMPT_MAX_CHARS = 100_000;
export const GROK_BUILD_IDEMPOTENCY_MAX_LEN = 128;

export const GROK_BUILD_PLATFORMS = ["ubuntu", "windows", "macos"] as const;
export type GrokBuildPlatform = (typeof GROK_BUILD_PLATFORMS)[number];

export type GrokBuildConnectionState = "connected" | "attention-required";
export type GrokBuildAvailability = "not-connected" | "available" | "attention-required";
export type GrokBuildKeyOwner = "user" | "service-account";
export type GrokBuildEnvironmentOwner = "personal" | "team";

export type GrokBuildRunStatus =
  | "creating"
  | "running"
  | "waiting"
  | "finished"
  | "error"
  | "cancelled"
  | "expired"
  | "unknown";

export type GrokBuildAgentStatus = GrokBuildRunStatus | "launching" | "archived";

export interface GrokBuildCredentialField {
  name: string;
  kind: "secret" | "text" | string;
  label: string;
  helpUrl?: string | null;
}

export interface GrokBuildPlatformDescriptor {
  id: GrokBuildPlatform;
  label: string;
  beta: boolean;
  branchSelection: boolean;
}

export interface GrokBuildProviderCapabilities {
  followUp: boolean;
  cancel: boolean;
  archive: boolean;
  stream: boolean;
  artifacts: boolean;
  autoCreatePr: boolean;
  webDesktop: boolean;
}

export interface GrokBuildProviderConnection {
  state: GrokBuildConnectionState;
  connectedAt: number;
  lastValidatedAt: number | null;
  credentialFingerprint: string;
  keyName: string | null;
  keyOwner: GrokBuildKeyOwner | null;
}

export interface GrokBuildProviderSummary {
  id: string;
  displayName: string;
  kind: string;
  availability: GrokBuildAvailability;
  canManage: boolean;
  connection?: GrokBuildProviderConnection | null;
  credentialFields: GrokBuildCredentialField[];
  platforms: GrokBuildPlatformDescriptor[];
  capabilities: GrokBuildProviderCapabilities;
  webUrl: string;
}

export interface GrokBuildModel {
  id: string;
  displayName: string;
  description?: string | null;
  aliases: string[];
}

export interface GrokBuildManagedEnvironment {
  repository: string;
  platform: GrokBuildPlatform;
}

export interface GrokBuildEnvironment {
  id: string;
  name: string | null;
  owner: GrokBuildEnvironmentOwner;
  repositories: string[];
  managed: GrokBuildManagedEnvironment | null;
  createdAt: number;
  updatedAt: number;
}

export interface GrokBuildAgent {
  id: string;
  providerAgentId: string;
  name: string | null;
  status: GrokBuildAgentStatus;
  repository: string;
  branch: string | null;
  platform: GrokBuildPlatform;
  model: string | null;
  autoCreatePr: boolean;
  latestRunId: string | null;
  pushedBranch: string | null;
  prUrl: string | null;
  webUrl: string;
  launchedBy: string | null;
  launchedByMe: boolean;
  canManage: boolean;
  createdAt: number;
  updatedAt: number;
  syncedAt: number | null;
}

export interface GrokBuildRunBranch {
  repository: string;
  branch: string | null;
  prUrl: string | null;
}

export interface GrokBuildRun {
  id: string;
  status: GrokBuildRunStatus;
  createdAt: number;
  updatedAt: number;
  durationMs: number | null;
  result: string | null;
  branches: GrokBuildRunBranch[];
}

export interface GrokBuildArtifact {
  path: string;
  sizeBytes: number;
  updatedAt: number;
}

export interface GrokBuildArtifactDownload {
  url: string;
  expiresAt: number;
}

export interface GrokBuildLaunchRequest {
  repository: string;
  platform: GrokBuildPlatform;
  prompt: string;
  branch?: string | null;
  model?: string | null;
  autoCreatePr?: boolean;
}

export interface GrokBuildLaunchValidationErrors {
  repository?: string;
  platform?: string;
  branch?: string;
  prompt?: string;
}

export type GrokBuildStatusTone = "working" | "done" | "attention" | "stopped";

export interface GrokBuildSseFrame {
  id: string | null;
  event: string;
  data: string;
  parsed: unknown;
}

const GITHUB_REPO_PATTERN = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/;
const REFUSED_REPO_SEGMENTS = new Set([".", "..", ".git"]);
const BRANCH_CHARS = /^[A-Za-z0-9._/-]{1,200}$/;

const ACTIVE_STATUSES: ReadonlySet<GrokBuildAgentStatus> = new Set([
  "launching",
  "creating",
  "running",
  "waiting",
]);

const TERMINAL_STATUSES: ReadonlySet<GrokBuildAgentStatus> = new Set([
  "finished",
  "error",
  "cancelled",
  "expired",
  "archived",
]);

export function grokBuildPlatformLabel(platform: GrokBuildPlatform | string): string {
  switch (platform) {
    case "ubuntu":
      return "Ubuntu";
    case "windows":
      return "Windows";
    case "macos":
      return "macOS";
    default:
      return platform;
  }
}

export function grokBuildStatusLabel(status: GrokBuildAgentStatus | string): string {
  switch (status) {
    case "launching":
      return "Starting";
    case "creating":
      return "Starting VM";
    case "running":
      return "Running";
    case "waiting":
      return "Waiting";
    case "finished":
      return "Finished";
    case "error":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "expired":
      return "Expired";
    case "archived":
      return "Archived";
    default:
      return "Unknown";
  }
}

export function grokBuildStatusTone(status: GrokBuildAgentStatus | string): GrokBuildStatusTone {
  switch (status) {
    case "launching":
    case "creating":
    case "running":
    case "waiting":
      return "working";
    case "finished":
      return "done";
    case "error":
      return "attention";
    default:
      return "stopped";
  }
}

export function isGrokBuildActiveStatus(status: GrokBuildAgentStatus | string): boolean {
  return ACTIVE_STATUSES.has(status as GrokBuildAgentStatus);
}

export function isGrokBuildTerminalStatus(status: GrokBuildAgentStatus | string): boolean {
  return TERMINAL_STATUSES.has(status as GrokBuildAgentStatus);
}

/**
 * Normalize a GitHub repository URL (`https://github.com/owner/repo` with or
 * without `.git`), or return null when the input is not a valid GitHub repo URL.
 */
export function normalizeGrokBuildRepository(input: string): string | null {
  const trimmed = input.trim();
  const match = GITHUB_REPO_PATTERN.exec(trimmed);
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  if (!owner || !repo || REFUSED_REPO_SEGMENTS.has(owner) || REFUSED_REPO_SEGMENTS.has(repo)) {
    return null;
  }
  return `https://github.com/${owner}/${repo}`;
}

export function isValidGrokBuildBranch(branch: string): boolean {
  if (!BRANCH_CHARS.test(branch)) return false;
  if (
    branch === "@" ||
    branch.includes("..") ||
    branch.includes("@{") ||
    branch.includes("//") ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".")
  ) {
    return false;
  }
  return branch.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

/**
 * Validate a Grok Build Cloud Agent launch form before sending it to the server.
 * Mirrors the server's rules, including Ubuntu-only branch selection.
 */
export function validateGrokBuildLaunch(input: {
  repository: string;
  platform: GrokBuildPlatform | string;
  branch?: string | null;
  prompt: string;
}): GrokBuildLaunchValidationErrors {
  const errors: GrokBuildLaunchValidationErrors = {};
  if (!normalizeGrokBuildRepository(input.repository)) {
    errors.repository = "Enter a GitHub repository URL (https://github.com/owner/repo).";
  }
  if (!GROK_BUILD_PLATFORMS.includes(input.platform as GrokBuildPlatform)) {
    errors.platform = "Choose Ubuntu, Windows, or macOS.";
  }
  const branch = (input.branch ?? "").trim();
  if (branch) {
    if (input.platform !== "ubuntu") {
      errors.branch = "Choosing a starting branch is only supported on Ubuntu. Clear the branch to start on Windows or macOS.";
    } else if (!isValidGrokBuildBranch(branch)) {
      errors.branch = "Enter a valid git branch name.";
    }
  }
  const prompt = input.prompt.trim();
  if (!prompt) {
    errors.prompt = "Describe the task for the agent.";
  } else if (prompt.length > GROK_BUILD_PROMPT_MAX_CHARS) {
    errors.prompt = `The prompt must be at most ${GROK_BUILD_PROMPT_MAX_CHARS.toLocaleString()} characters.`;
  }
  return errors;
}

export function grokBuildRepoShortName(repositoryUrl: string): string {
  const normalized = normalizeGrokBuildRepository(repositoryUrl);
  if (!normalized) return repositoryUrl;
  return normalized.slice("https://github.com/".length);
}

/**
 * Validate that a server-supplied URL uses strict HTTPS with a non-empty host
 * and no embedded whitespace or control characters before handing it to OS
 * openers (`openUrl`, `Linking.openURL`, or `WebBrowser.openBrowserAsync`).
 */
export function isSafeHttpsUrl(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * Map a server error code to plain, actionable copy for Desktop and Mobile.
 */
export function grokBuildErrorMessage(code: string | null | undefined, options?: { retryAfterSeconds?: number | null }): string {
  switch (code) {
    case "organization_admin_required":
      return "Only an organization owner or administrator can manage the Grok Build connection.";
    case "cloud_provider_connection_required":
      return "Connect a Grok Build API key for this organization first.";
    case "cloud_provider_connection_attention_required":
      return "The Grok Build API key needs attention. Ask an owner or admin of the organization to check or replace it.";
    case "cloud_provider_credential_invalid":
      return "Grok Build rejected this API key. Check the key in your Grok Build dashboard and try again.";
    case "cloud_provider_permission_denied":
      return "This API key lacks Cloud Agents permission. Generate a Cloud Agents API key in your Grok Build dashboard.";
    case "cloud_provider_entry_cancelled":
      return "API key entry was cancelled. The saved connection was not changed.";
    case "cloud_provider_operation_in_progress":
      return "Another Grok Build connection change is already in progress. Wait a moment and try again.";
    case "cloud_provider_secure_input_unavailable":
      return "Secure system credential input is unavailable right now. Restart TerminalX or check system security permissions and try again.";
    case "cloud_provider_rate_limited": {
      const retry = options?.retryAfterSeconds;
      return retry && retry > 0
        ? `Grok Build rate-limited the request. Wait ${retry} seconds and try again.`
        : "Grok Build rate-limited the request. Wait a moment and try again.";
    }
    case "cloud_provider_billing_required":
      return "Your Grok Build account requires an active Cloud Agents billing plan before it can start agents.";
    case "cloud_provider_unavailable":
      return "Grok Build is temporarily unavailable. If you were starting an agent, try again without changing anything, so that a second one is not started.";
    case "cloud_provider_invalid_response":
      return "Grok Build returned an unexpected response. If you were starting an agent, try again without changing anything, so that a second one is not started.";
    case "grok_build_platform_unavailable":
      return "This Grok Build account does not have access to that beta operating system yet. Try Ubuntu or enable preview access in Grok Build.";
    case "grok_build_branch_unsupported":
      return "Starting from a specific branch is only supported on Ubuntu. Leave the branch empty for Windows or macOS.";
    case "grok_build_model_invalid":
      return "That model is not available for your Grok Build API key. Choose another model or leave it on Auto.";
    case "grok_build_repository_not_accessible":
      return "Grok Build cannot access that GitHub repository. Connect the repository in your Grok Build account first.";
    case "grok_build_environment_conflict":
      return "The saved Grok Build environment for this repository and OS was modified externally. Check it in Grok Build and retry.";
    case "grok_build_launch_in_progress":
      return "This agent is already starting. Wait a moment for Grok Build to confirm it.";
    case "grok_build_agent_busy":
      return "This agent is still running. Wait for the current run to finish or cancel it before sending a follow-up.";
    case "grok_build_agent_archived":
      return "This agent is archived and can no longer be given follow-ups.";
    case "grok_build_run_not_cancellable":
      return "This run has already finished and cannot be cancelled.";
    case "grok_build_agent_not_found":
      return "That Grok Build agent was not found or you do not have access to it.";
    case "grok_build_run_not_found":
      return "That Grok Build run was not found.";
    case "grok_build_artifact_not_found":
      return "That artifact is no longer available.";
    case "grok_build_stream_expired":
      return "The live event stream for this run has expired. Refresh the run details to see the final result.";
    case "idempotency_key_reused":
      return "This request was already used for a different task. Start the agent again.";
    case "cloud_workspace_request_invalid":
      return "Check the repository URL, operating system, and prompt, then try again.";
    case "cloud_workspace_not_found":
      return "This organization was not found or you are no longer a member.";
    case "cloud_workspace_unavailable":
      return "Could not reach the TerminalX cloud service. Check your connection. If you were starting an agent, try again without changing anything, so that a second one is not started.";
    case "cloud_organization_unavailable":
    case "account_organization_unavailable":
      return "This organization is no longer available to your account. Switch organizations or refresh your account.";
    case "account_context_changed":
      return "Your signed-in account or organization changed while completing the request. Try again.";
    case "sso_required":
    case "sso_reauth_required":
    case "sso_session_expired":
      return "Your organization requires a fresh SSO sign-in before using Grok Build Cloud Agents. Sign in again and retry.";
    case "account_signed_out":
    case "invalid_access_token":
    case "unauthorized":
    case "access_revoked":
      return "Sign in to TerminalX again to continue.";
    default:
      return "The Grok Build request could not be completed. Refresh and try again.";
  }
}

/**
 * Parse complete Server-Sent Event frames from an accumulated text buffer,
 * returning parsed frames and the remaining incomplete tail.
 */
export function parseGrokBuildSseBuffer(buffer: string): { frames: GrokBuildSseFrame[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const frames: GrokBuildSseFrame[] = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    let id: string | null = null;
    let event = "message";
    const dataLines: string[] = [];

    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "id") id = value;
      else if (field === "event") event = value || "message";
      else if (field === "data") dataLines.push(value);
    }

    if (dataLines.length === 0 && event === "message" && id === null) continue;
    const data = dataLines.join("\n");
    let parsed: unknown = data;
    if (data) {
      try {
        parsed = JSON.parse(data);
      } catch {
        parsed = data;
      }
    }
    frames.push({ id, event, data, parsed });
  }

  return { frames, rest };
}

/**
 * Convert a parsed Grok Build SSE frame into a concise display line for live
 * transcript logs on desktop and mobile. Returns null for heartbeats.
 */
export function describeGrokBuildSseFrame(frame: GrokBuildSseFrame): { kind: string; text: string } | null {
  if (frame.event === "heartbeat") return null;
  const obj = frame.parsed && typeof frame.parsed === "object" ? (frame.parsed as Record<string, unknown>) : null;
  const pickString = (...keys: string[]): string | null => {
    if (!obj) return null;
    for (const key of keys) {
      const value = obj[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    return null;
  };

  switch (frame.event) {
    case "status": {
      const status = pickString("status", "state") ?? (typeof frame.parsed === "string" ? frame.parsed : "updated");
      return { kind: "status", text: `Status: ${grokBuildStatusLabel(status.toLowerCase())}` };
    }
    case "assistant": {
      const text = pickString("delta", "text", "content", "message") ?? (typeof frame.parsed === "string" ? frame.parsed : "");
      return text ? { kind: "assistant", text } : null;
    }
    case "thinking": {
      const text = pickString("delta", "text", "summary", "content") ?? (typeof frame.parsed === "string" ? frame.parsed : "");
      return text ? { kind: "thinking", text } : null;
    }
    case "tool_call": {
      const name = pickString("toolName", "name", "tool") ?? "Tool call";
      const detail = pickString("summary", "command", "path", "status");
      return { kind: "tool_call", text: detail ? `${name}: ${detail}` : name };
    }
    case "result": {
      const text = pickString("result", "summary", "text", "status") ?? "Run finished";
      return { kind: "result", text };
    }
    case "error": {
      const text = pickString("message", "error", "code") ?? (typeof frame.parsed === "string" ? frame.parsed : "Run error");
      return { kind: "error", text };
    }
    case "done":
      return { kind: "done", text: "Stream ended." };
    default: {
      const text = pickString("text", "message", "summary", "status") ?? (typeof frame.parsed === "string" ? frame.parsed : frame.data);
      return text ? { kind: frame.event, text } : null;
    }
  }
}

export function formatArtifactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
