import type {
  ArtifactKind,
  ChatArtifactKind,
  McpHealthStatus,
  SetupScriptStatus,
  TeamArtifactKind,
  UpdaterState,
} from "@mobile/data/host-api";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import type { Palette } from "@mobile/ui/theme";

export type HostAdminTone = "accent" | "info" | "success" | "warning" | "danger" | "neutral";

export interface ToneStyle {
  fg: string;
  bg: string;
  border: string;
}

/** Resolves semantic badge/chip foreground, soft background, and border colors for Dark & Light themes. */
export function hostAdminTone(palette: Palette, tone: HostAdminTone): ToneStyle {
  switch (tone) {
    case "accent":
      return {
        fg: palette.accent,
        bg: paletteTint(palette.accent, "24") ?? palette.raised,
        border: paletteTint(palette.accent, "57") ?? palette.border,
      };
    case "info":
      return {
        fg: palette.info,
        bg: paletteTint(palette.info, "24") ?? palette.raised,
        border: paletteTint(palette.info, "57") ?? palette.border,
      };
    case "success":
      return {
        fg: palette.success,
        bg: paletteTint(palette.success, "24") ?? palette.raised,
        border: paletteTint(palette.success, "57") ?? palette.border,
      };
    case "warning":
      return {
        fg: palette.warning,
        bg: paletteTint(palette.warning, "24") ?? palette.raised,
        border: paletteTint(palette.warning, "57") ?? palette.border,
      };
    case "danger":
      return {
        fg: palette.danger,
        bg: paletteTint(palette.danger, "24") ?? palette.raised,
        border: paletteTint(palette.danger, "5c") ?? palette.border,
      };
    case "neutral":
    default:
      return {
        fg: palette.muted,
        bg: palette.raised,
        border: palette.border,
      };
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0 tok";
  return `${Math.round(tokens).toLocaleString("en-US")} tok`;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens < 1000) return String(Math.round(tokens));
  return `${(tokens / 1000).toFixed(1)}k`;
}

export function formatRelativeTimeAgo(iso?: string | null, nowMs: number = Date.now()): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const diffSec = Math.max(0, Math.round((nowMs - parsed) / 1000));
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay === 1) return "yesterday";
  return `${diffDay}d ago`;
}

export function formatResetCountdown(epochMs?: number | null, nowMs: number = Date.now()): string | null {
  if (!epochMs || !Number.isFinite(epochMs)) return null;
  const diffSec = Math.round((epochMs - nowMs) / 1000);
  if (diffSec <= 0) return "resets soon";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `resets in ${diffMin}m`;
  const hr = Math.floor(diffMin / 60);
  const remMin = diffMin % 60;
  return remMin > 0 ? `resets in ${hr}h ${remMin}m` : `resets in ${hr}h`;
}

/**
 * Defense-in-depth sanitizer for host-derived customization strings so raw host
 * filesystem paths or token-like secrets never render on mobile surfaces.
 */
const RAW_PATH_PATTERN = /(?:\/Users\/[^\s"']+|\/home\/[^\s"']+|\/var\/[^\s"']+|\/etc\/[^\s"']+|[A-Za-z]:\\[^\s"']+)/g;
const SECRET_TOKEN_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{12,}|lin_api_[A-Za-z0-9]{12,})\b/g;

export function sanitizeDisplayText(raw?: string | null): string {
  if (!raw) return "";
  return raw
    .replace(SECRET_TOKEN_PATTERN, "[credential on host]")
    .replace(RAW_PATH_PATTERN, "[host path]")
    .trim();
}

export function artifactKindMeta(kind: ArtifactKind | TeamArtifactKind | ChatArtifactKind): {
  label: string;
  tone: HostAdminTone;
  viewerHint: string;
} {
  switch (kind) {
    case "markdown":
      return { label: "Markdown", tone: "info", viewerHint: "Native render" };
    case "image":
      return { label: "Image", tone: "success", viewerHint: "Fullscreen zoom" };
    case "video":
      return { label: "Video", tone: "accent", viewerHint: "Native player" };
    case "pdf":
      return { label: "PDF", tone: "danger", viewerHint: "Native viewer" };
    case "html":
      return { label: "Sandboxed HTML", tone: "warning", viewerHint: "CSP-locked preview" };
    case "document":
      return { label: "Document", tone: "info", viewerHint: "Preview & share" };
    case "excalidraw":
      return { label: "Diagram", tone: "accent", viewerHint: "Preview & share" };
    case "text":
    default:
      return { label: "Text", tone: "neutral", viewerHint: "Plain text" };
  }
}

export function mcpHealthMeta(
  health: McpHealthStatus,
  enabled: boolean,
): { label: string; tone: HostAdminTone } {
  if (!enabled || health === "disabled") {
    return { label: "Offline", tone: "neutral" };
  }
  switch (health) {
    case "connected":
      return { label: "Healthy", tone: "success" };
    case "degraded":
      return { label: "Degraded", tone: "warning" };
    case "needs_auth":
      return { label: "Needs Auth", tone: "danger" };
    case "pending":
      return { label: "Pending", tone: "info" };
    case "unknown":
    default:
      return { label: "Offline", tone: "danger" };
  }
}

export function setupStatusMeta(status: SetupScriptStatus): {
  heading: string;
  badge: string;
  tone: HostAdminTone;
} {
  switch (status) {
    case "failed":
      return { heading: "Setup Script Failed", badge: "Failed", tone: "danger" };
    case "running":
      return { heading: "Setup Script Running", badge: "Running", tone: "info" };
    case "stopping":
      return { heading: "Setup Script Stopping", badge: "Stopping", tone: "warning" };
    case "stopped":
      return { heading: "Setup Script Stopped", badge: "Stopped", tone: "warning" };
    case "succeeded":
      return { heading: "Setup Script Succeeded", badge: "Passed", tone: "success" };
    case "pending":
      return { heading: "Setup Script Pending", badge: "Pending", tone: "neutral" };
    case "none":
    default:
      return { heading: "Setup Script", badge: "Not configured", tone: "neutral" };
  }
}

export function updaterStateMeta(
  state: UpdaterState,
  availableVersion: string | null,
): { label: string; tone: HostAdminTone; canInstall: boolean } {
  switch (state) {
    case "ready":
      return {
        label: availableVersion ? `v${availableVersion} Ready` : "Update Ready",
        tone: "info",
        canInstall: true,
      };
    case "available":
      return {
        label: availableVersion ? `v${availableVersion} Available` : "Update Available",
        tone: "info",
        canInstall: true,
      };
    case "downloading":
      return { label: "Downloading…", tone: "info", canInstall: false };
    case "installing":
      return { label: "Installing…", tone: "accent", canInstall: false };
    case "checking":
      return { label: "Checking…", tone: "neutral", canInstall: false };
    case "up_to_date":
      return { label: "Up to date", tone: "success", canInstall: false };
    case "unsupported":
      return { label: "Managed externally", tone: "neutral", canInstall: false };
    case "error":
      return { label: "Check failed", tone: "danger", canInstall: false };
    case "idle":
    default:
      return { label: "Ready to check", tone: "neutral", canInstall: false };
  }
}

export function formatAgentLabel(agentId: string | null | undefined): string {
  if (!agentId) return "Auto (Host default)";
  switch (agentId.toLowerCase()) {
    case "claude":
    case "claude-code":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "cursor":
      return "Cursor";
    case "gemini":
      return "Gemini";
    case "antigravity":
      return "Antigravity";
    case "opencode":
      return "OpenCode";
    default:
      return agentId;
  }
}

export function formatEffortLabel(effort: string | null | undefined): string {
  if (!effort) return "Auto";
  switch (effort.toLowerCase()) {
    case "low":
      return "Low";
    case "medium":
    case "med":
      return "Med";
    case "high":
      return "High";
    case "xhigh":
      return "Extra high";
    case "max":
      return "Max";
    case "ultra":
      return "Ultra";
    default:
      return effort;
  }
}
