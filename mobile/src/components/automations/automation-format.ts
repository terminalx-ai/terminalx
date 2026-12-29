import type {
  AutomationSchedule,
  ResidentPersonaView,
  SchedulePreset,
} from "@mobile/data/host-api";
import { plainWords } from "@terminalx/portable/ticketRuns";
import { knownGithubEvent, startedByTickets, type UnifiedAutomation, type UnifiedAutomationRun } from "@mobile/data/use-automations";
import type { Palette } from "@mobile/ui/theme";
import { paletteTint } from "@mobile/ui/lifecycle/tint";

export type BadgeTone = "accent" | "info" | "success" | "warning" | "danger" | "neutral";

export type TriggerBadgeIcon =
  | "cron"
  | "schedule"
  | "githubIssue"
  | "githubPr"
  | "linearIssue"
  | "jiraIssue"
  | "webhook";

export interface TriggerBadgeMeta {
  label: string;
  detail: string | null;
  icon: TriggerBadgeIcon;
  tone: BadgeTone;
}

export type RunStatusBucket = "ok" | "failed" | "skipped" | "running";

export interface RunStatusMeta {
  label: string;
  bucket: RunStatusBucket;
  tone: BadgeTone;
}

export interface ToneColors {
  fg: string;
  bg: string;
  border: string;
}

/** Resolves semantic foreground/soft-background/border tokens cleanly in both Dark and Light Den themes. */
export function toneColors(palette: Palette, tone: BadgeTone): ToneColors {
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

/** Whether an organization membership role may manage cloud schedules (`owner` or `admin`). */
export function orgRoleCanManage(role?: string | null): boolean {
  if (!role) return false;
  const normalized = role.toLowerCase();
  return normalized === "owner" || normalized === "admin";
}

/** Human-friendly label for automation lifecycle / GitHub / PR event identifiers. */
export function formatAutomationEventLabel(event: string): string {
  switch (event) {
    case "created":
      return "Created";
    case "updated":
      return "Updated";
    case "deleted":
      return "Deleted";
    case "opened":
      return "Opened";
    case "pushed":
      return "Pushed";
    case "closed":
      return "Closed";
    case "reviewRequested":
    case "review_requested":
      return "Review requested";
    case "checkFailed":
    case "check_failed":
      return "Check failed";
    case "issueOpened":
    case "issue_opened":
      return "Issue opened";
    case "issueEdited":
    case "issue_edited":
      return "Issue edited";
    case "issueDeleted":
    case "issue_deleted":
      return "Issue deleted";
    case "issueClosed":
    case "issue_closed":
      return "Issue closed";
    default: {
      const spaced = event
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/[-_]+/g, " ")
        .trim();
      return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase() : event;
    }
  }
}

export function formatMissedRunPolicy(policy: string): string {
  switch (policy) {
    case "run-once":
      return "Run once";
    case "skip":
      return "Skip";
    default:
      return formatAutomationEventLabel(policy);
  }
}

export function formatCompletionPolicy(policy: string): string {
  switch (policy) {
    case "suspend":
      return "Suspend compute";
    case "keep":
      return "Keep running";
    default:
      return formatAutomationEventLabel(policy);
  }
}

/** Produces the trigger badge label, icon, tone, and concise detail chip for an automation row/detail. */
export function triggerBadgeMeta(item: UnifiedAutomation): TriggerBadgeMeta {
  if (item.source === "local" && item.local) {
    const auto = item.local;
    if (auto.issueTrigger) {
      const detail = auto.issueTrigger.query?.trim() || auto.issueTrigger.repo || null;
      return {
        label: "GitHub Issue",
        detail,
        icon: "githubIssue",
        tone: "success",
      };
    }
    if (auto.eventTrigger?.source.kind === "githubIssue") {
      const src = auto.eventTrigger.source;
      const parts = [
        ...(src.events && src.events.length > 0 ? [src.events.map(formatAutomationEventLabel).join(" · ")] : []),
        src.repo || null,
      ].filter(Boolean);
      return {
        label: "GitHub Issue",
        detail: parts.length > 0 ? parts.join(" · ") : null,
        icon: "githubIssue",
        tone: "success",
      };
    }
    if (auto.eventTrigger?.source.kind === "githubPullRequest") {
      const src = auto.eventTrigger.source;
      const detail = src.events.length > 0 ? src.events.map(formatAutomationEventLabel).join(" · ") : src.repo || null;
      return {
        label: "GitHub PR",
        detail,
        icon: "githubPr",
        tone: "info",
      };
    }
    if (auto.eventTrigger?.source.kind === "linearIssue") {
      const src = auto.eventTrigger.source;
      const parts = [
        src.teamName || null,
        ...(src.events && src.events.length > 0 ? [src.events.map(formatAutomationEventLabel).join(" · ")] : []),
        ...src.labels,
      ].filter(Boolean);
      return {
        label: "Linear Issue",
        detail: parts.length > 0 ? parts.join(" · ") : null,
        icon: "linearIssue",
        tone: "accent",
      };
    }
    if (auto.eventTrigger?.source.kind === "jiraIssue") {
      const src = auto.eventTrigger.source;
      const parts = [
        src.projectKey || null,
        ...(src.events && src.events.length > 0 ? [src.events.map(formatAutomationEventLabel).join(" · ")] : []),
        ...src.labels,
      ].filter(Boolean);
      return {
        label: "Jira Issue",
        detail: parts.length > 0 ? parts.join(" · ") : null,
        icon: "jiraIssue",
        tone: "info",
      };
    }
    if (auto.schedule.kind === "cron") {
      const expr = auto.schedule.cron?.trim();
      return {
        label: expr ? `Cron · ${expr}` : "Cron",
        detail: null,
        icon: "cron",
        tone: "neutral",
      };
    }
    return {
      label: `Schedule · ${item.triggerLabel}`,
      detail: null,
      icon: "schedule",
      tone: "neutral",
    };
  }

  if (item.source === "organization" && item.organization) {
    const org = item.organization;
    if (org.partlyRead) {
      return { label: item.triggerLabel, detail: null, icon: "schedule", tone: "neutral" };
    }
    if (org.githubTrigger && startedByTickets(org)) {
      const label = org.githubTrigger.filters.find((filter) => filter.field === "label" && filter.operator === "is");
      return { label: "A ticket is ready", detail: label?.value ?? null, icon: "githubIssue", tone: "success" };
    }
    if (org.githubTrigger && !knownGithubEvent(org.githubTrigger.event)) {
      return { label: "GitHub", detail: plainWords(org.githubTrigger.event), icon: "githubPr", tone: "neutral" };
    }
    if (org.githubTrigger) {
      return {
        label: "GitHub PR",
        detail: formatAutomationEventLabel(org.githubTrigger.event),
        icon: "githubPr",
        tone: "info",
      };
    }
    if (org.webhookTrigger) {
      return {
        label: "Webhook",
        detail: org.webhookTrigger.path || "Cloud HTTP",
        icon: "webhook",
        tone: "accent",
      };
    }
    return {
      label: `Schedule · ${item.triggerLabel}`,
      detail: org.schedule?.timezone ?? null,
      icon: "schedule",
      tone: "accent",
    };
  }

  if (item.triggerKind === "cron") {
    return { label: "Cron", detail: item.triggerLabel, icon: "cron", tone: "neutral" };
  }
  if (item.triggerKind === "linear") {
    return { label: "Linear Issue", detail: item.triggerLabel, icon: "linearIssue", tone: "accent" };
  }
  if (item.triggerKind === "github") {
    return { label: "GitHub PR", detail: item.triggerLabel, icon: "githubPr", tone: "info" };
  }
  return { label: "Schedule", detail: item.triggerLabel, icon: "schedule", tone: "neutral" };
}

/** Normalizes both local RPC and Cloud REST run status values into mobile status badges. */
export function runStatusMeta(status?: string | null): RunStatusMeta {
  const raw = (status ?? "").trim();
  const lower = raw.toLowerCase();
  if (!lower) {
    return { label: "No runs yet", bucket: "skipped", tone: "neutral" };
  }
  if (lower === "running" || lower === "pending" || lower === "queued" || lower === "active" || lower === "starting") {
    return {
      label: lower === "queued" || lower === "pending" ? "Queued" : "Running",
      bucket: "running",
      tone: "info",
    };
  }
  if (lower === "completed" || lower === "ok" || lower === "succeeded" || lower === "success") {
    return { label: "Completed", bucket: "ok", tone: "success" };
  }
  if (lower === "timedout" || lower === "timed_out" || lower === "timeout") {
    return { label: "Timed Out", bucket: "failed", tone: "warning" };
  }
  if (lower === "failed" || lower === "error") {
    return { label: "Failed", bucket: "failed", tone: "danger" };
  }
  if (lower === "cancelled" || lower === "canceled") {
    return { label: "Cancelled", bucket: "skipped", tone: "neutral" };
  }
  if (lower === "skippedprecheck") {
    return { label: "Nothing new", bucket: "skipped", tone: "neutral" };
  }
  if (lower === "skippedmissed" || lower === "skippedunavailable" || lower.startsWith("skipped")) {
    return { label: "Skipped", bucket: "skipped", tone: "neutral" };
  }
  return { label: raw, bucket: "ok", tone: "neutral" };
}

/** Formats an ISO timestamp relative to `nowMs` (past timestamps). */
export function formatRelativeTime(iso?: string | null, nowMs: number = Date.now()): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const diffSec = Math.max(0, Math.round((nowMs - parsed) / 1000));
  if (diffSec < 60) return "Just now";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay === 1) return "Yesterday";
  return `${diffDay}d ago`;
}

/** Formats an upcoming ISO timestamp into a concise "Next in ..." or date string. */
export function formatNextRun(iso?: string | null, nowMs: number = Date.now()): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const diffSec = Math.round((parsed - nowMs) / 1000);
  if (diffSec <= 0) return "Due now";
  if (diffSec < 60) return `Next in ${diffSec}s`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `Next in ${diffMin}m`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `Next in ${diffHr}h`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay === 1) return "Tomorrow";
  return `In ${diffDay}d`;
}

/** Formats elapsed duration between two ISO timestamps (or from start to `nowMs` while running). */
export function formatDuration(
  startedAt?: string | null,
  endedAt?: string | null,
  nowMs: number = Date.now(),
): string | null {
  if (!startedAt) return null;
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return null;
  const end = endedAt ? Date.parse(endedAt) : nowMs;
  if (!Number.isFinite(end)) return null;
  const ms = Math.max(0, end - start);
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

/** Summarizes a run's title line for the Run History list. */
export function formatRunTitle(run: UnifiedAutomationRun): string {
  const local = run.local;
  if (local) {
    const prefix = `#${local.runNumber}`;
    if (local.issue?.identifier) return `${prefix} · ${local.issue.identifier}`;
    if (local.pullRequest?.number) return `${prefix} · PR #${local.pullRequest.number}`;
    if (local.status === "skippedPrecheck") return `${prefix} · Precheck skipped`;
    return `${prefix} · ${formatTriggerName(local.trigger)}`;
  }
  const org = run.organization;
  if (org?.workBranch) return org.workBranch;
  return `${formatTriggerName(run.trigger)} run`;
}

export function formatTriggerName(trigger: string): string {
  switch (trigger) {
    case "manual":
      return "Manual";
    case "scheduled":
    case "schedule":
      return "Scheduled";
    case "issue":
      return "GitHub Issue";
    case "linearIssue":
      return "Linear";
    case "pullRequest":
      return "GitHub PR";
    case "webhook":
      return "Webhook";
    default:
      return trigger ? trigger.charAt(0).toUpperCase() + trigger.slice(1) : "Run";
  }
}

/** Builds a concise summary for a Resident Persona card. */
export function summarizeResident(resident: ResidentPersonaView): {
  statusLabel: string;
  tone: BadgeTone;
  detailLine: string;
} {
  if (!resident.enabled) {
    return {
      statusLabel: "Paused",
      tone: "neutral",
      detailLine: `${resident.habits.length} ${resident.habits.length === 1 ? "habit" : "habits"} · ${resident.model || "Default model"}`,
    };
  }
  const active = resident.activeSessions > 0;
  const parts: string[] = [];
  if (resident.habits.length > 0) {
    parts.push(`${resident.habits.length} ${resident.habits.length === 1 ? "habit" : "habits"}`);
  }
  if (resident.heartbeat.enabled) {
    parts.push(`Heartbeat ${resident.heartbeat.intervalMinutes}m`);
  }
  if (resident.rotationPolicy?.thresholdRatio) {
    parts.push(`Rotates at ${Math.round(resident.rotationPolicy.thresholdRatio * 100)}%`);
  }
  if (parts.length === 0) {
    parts.push(resident.role || resident.model || "Ready");
  }
  return {
    statusLabel: active ? "Active" : "Idle",
    tone: active ? "success" : "neutral",
    detailLine: parts.join(" · "),
  };
}

/** Returns a human-readable cron expression preview for Schedule presets. */
export function presetToCronPreview(
  preset: SchedulePreset,
  hour: number,
  minute: number,
  weekdays: readonly string[],
): string {
  const clampedMin = Math.max(0, Math.min(59, Number.isFinite(minute) ? Math.floor(minute) : 0));
  const clampedHour = Math.max(0, Math.min(23, Number.isFinite(hour) ? Math.floor(hour) : 9));
  switch (preset) {
    case "hourly":
      return `${clampedMin} * * * *`;
    case "daily":
      return `${clampedMin} ${clampedHour} * * *`;
    case "weekdays":
      return `${clampedMin} ${clampedHour} * * 1-5`;
    case "weekly": {
      const days = weekdays.length > 0 ? weekdays.join(",") : "MON";
      return `${clampedMin} ${clampedHour} * * ${days}`;
    }
  }
}

export function defaultLocalSchedule(preset: SchedulePreset = "weekdays"): AutomationSchedule {
  return {
    kind: "preset",
    preset,
    hour: 9,
    minute: 0,
    weekdays: preset === "weekly" ? ["MON"] : [],
    timezone: "UTC",
    dtstart: new Date().toISOString(),
  };
}

export function parseCommaList(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part, idx, arr) => part.length > 0 && arr.indexOf(part) === idx);
}
