import { Alert, Linking } from "react-native";
import * as Clipboard from "expo-clipboard";
import { isExternalChatUrl } from "@terminalx/portable/textLinks";
import type { IssueProvider, PipelineStage, PipelineState } from "@mobile/data/host-api";
import { linkConfirmationContent } from "@mobile/ui/LinkedText";

export type IssueSemanticTone = "info" | "success" | "warning" | "danger" | "accent" | "muted";

export function providerLabel(provider: IssueProvider | string): string {
  switch (String(provider).toLowerCase()) {
    case "github":
      return "GitHub";
    case "linear":
      return "Linear";
    case "jira":
      return "Jira";
    default:
      return String(provider || "Issue");
  }
}

export function normalizeProvider(value: unknown, fallback: IssueProvider = "linear"): IssueProvider {
  const normalized = typeof value === "string" ? value.toLowerCase() : "";
  if (normalized === "github" || normalized === "linear" || normalized === "jira") {
    return normalized;
  }
  return fallback;
}

export function formatRelativeTime(iso?: string | null, nowMs = Date.now()): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  return `${months}mo`;
}

export function formatIdleDuration(idleSeconds?: number | null): string {
  if (typeof idleSeconds !== "number" || !Number.isFinite(idleSeconds) || idleSeconds < 60) {
    return "active now";
  }
  const mins = Math.floor(idleSeconds / 60);
  if (mins < 60) return `active ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  return `active ${hours}h ago`;
}

export function initialsOf(name?: string | null): string {
  const cleaned = (name ?? "").trim();
  if (!cleaned) return "?";
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

export function statusTone(stateType?: string | null, state?: string | null): IssueSemanticTone {
  const kind = `${stateType ?? ""} ${state ?? ""}`.toLowerCase();
  if (kind.includes("completed") || kind.includes("done") || kind.includes("merged") || kind.includes("closed")) {
    return "success";
  }
  if (kind.includes("cancel")) {
    return "muted";
  }
  if (kind.includes("started") || kind.includes("progress") || kind.includes("review")) {
    return "info";
  }
  if (kind.includes("blocked") || kind.includes("urgent")) {
    return "warning";
  }
  return "muted";
}

export function priorityMeta(
  priorityName?: string | null,
  priority?: number | null,
): { label: string; tone: IssueSemanticTone } | null {
  const name = (priorityName ?? "").trim();
  if (name && name.toLowerCase() !== "no priority" && name.toLowerCase() !== "none") {
    const lower = name.toLowerCase();
    if (lower.includes("urgent") || lower.includes("critical")) return { label: name, tone: "warning" };
    if (lower.includes("high")) return { label: name, tone: "accent" };
    if (lower.includes("medium") || lower.includes("normal")) return { label: name, tone: "info" };
    return { label: name, tone: "muted" };
  }
  switch (priority) {
    case 1:
      return { label: "Urgent", tone: "warning" };
    case 2:
      return { label: "High", tone: "accent" };
    case 3:
      return { label: "Medium", tone: "info" };
    case 4:
      return { label: "Low", tone: "muted" };
    default:
      return null;
  }
}

export function claimStateLabel(state: string): string {
  switch (state) {
    case "working":
      return "Session active";
    case "waiting":
      return "Waiting";
    case "pull_request":
      return "PR open";
    case "idle":
      return "Idle";
    default:
      return state;
  }
}

export function suggestedBranchSlug(identifier: string, title: string): string {
  const slug = `${identifier}-${title}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42)
    .replace(/-+$/, "");
  return slug || "issue-worktree";
}

export function sanitizeHexColor(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(trimmed)) return `#${trimmed}`;
  if (/^[0-9a-fA-F]{3}$/.test(trimmed)) {
    const [r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return null;
}

export function parseCommaTags(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function isSafeExternalUrl(url?: string | null): boolean {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed || !isExternalChatUrl(trimmed)) return false;
  return /^https?:\/\//i.test(trimmed);
}

/**
 * Guarded external link opener for untrusted issue / PR URLs:
 * validates `http(s):` scheme and always presents a destination confirmation dialog
 * before invoking `Linking.openURL`.
 */
export function openSafeExternalUrlWithConfirmation(url?: string | null): void {
  if (!isSafeExternalUrl(url)) {
    Alert.alert("Unsupported link", "This link uses a scheme that cannot be opened safely.");
    return;
  }
  const href = url!.trim();
  const { title, message, actionLabel } = linkConfirmationContent(href);
  Alert.alert(title, message, [
    { text: "Cancel", style: "cancel" },
    {
      text: "Copy link",
      onPress: () => {
        void Clipboard.setStringAsync(href).catch(() => undefined);
      },
    },
    {
      text: actionLabel,
      onPress: () => {
        void Linking.openURL(href).catch((cause: unknown) => {
          Alert.alert("Could not open link", cause instanceof Error ? cause.message : "Try again.");
        });
      },
    },
  ]);
}

export const PIPELINE_DRAWER_STAGES: readonly { id: PipelineStage; label: string }[] = [
  { id: "work", label: "Working" },
  { id: "pullRequest", label: "PR opened" },
  { id: "review", label: "Reviewing" },
  { id: "address", label: "Addressing feedback" },
  { id: "resolve", label: "CI checks" },
  { id: "merge", label: "Ready to merge / merged" },
];

import { isPlanNeedsYou, PLAN_NEEDS_YOU_LABEL } from "@mobile/data/plan-approval";

export function pipelineStateTone(state: PipelineState, stopped: boolean): IssueSemanticTone {
  if (stopped || state === "stopped") return "warning";
  switch (state) {
    case "merged":
    case "readyToMerge":
      return "success";
    case "needsYou":
    case "planNeedsYou":
      return "warning";
    case "working":
    case "waiting":
    default:
      return "info";
  }
}

export function pipelineBadgeLabel(
  state: PipelineState,
  stopped: boolean,
  context?: { stage?: string | null; reason?: { kind?: string } | string | null },
): string {
  if (stopped || state === "stopped") return "Paused";
  if (isPlanNeedsYou({ pipeline: { state, stage: context?.stage, reason: context?.reason } })) {
    return PLAN_NEEDS_YOU_LABEL;
  }
  switch (state) {
    case "working":
      return "Autopilot running";
    case "waiting":
      return "Waiting on checks";
    case "readyToMerge":
      return "Ready to merge";
    case "needsYou":
      return "Needs you";
    case "merged":
      return "Merged";
    default:
      return state;
  }
}
