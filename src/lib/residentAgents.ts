import { invoke } from "@tauri-apps/api/core";

/** Capability policy restricting what a resident persona can do under `/operator`. */
export interface OperatorScope {
  enabled: boolean;
  allowedTools: string[];
  allowedRepoPaths: string[];
  denyDestructive: boolean;
  maxConcurrentSessions: number;
}

/** A cron-scheduled recurring habit owned by a resident persona. */
export interface HabitSchedule {
  id: string;
  name: string;
  cronExpression: string;
  timezone: string;
  prompt: string;
  enabled: boolean;
  quietIfNothingToReport: boolean;
  lastRunAt: string | null;
}

/** Periodic heartbeat configuration and runtime cursor for a resident persona. */
export interface HeartbeatConfig {
  enabled: boolean;
  intervalMinutes: number;
  missedBeatGraceMinutes: number;
  maxBackoffMinutes: number;
  quietStreak: number;
  lastBeatAt: string | null;
  lastActivityAt: string | null;
  recentReports: string[];
}

/** Policy governing automatic context-window rotation and bounded handoff generation. */
export interface ContextRotationPolicy {
  thresholdRatio: number;
  keepRecentExchanges: number;
  maxEarlierExchanges: number;
  maxHandoffChars: number;
}

/** A long-lived TerminalX resident agent persona. */
export interface ResidentPersona {
  id: string;
  name: string;
  role: string;
  model: string;
  sessionGeneration: number;
  habits: HabitSchedule[];
  heartbeat: HeartbeatConfig;
  operatorScope: OperatorScope;
  rotationPolicy: ContextRotationPolicy;
}

/** Outcome of evaluating whether a resident session must rotate its context window. */
export interface ContextRotationDecision {
  shouldRotate: boolean;
  utilization: number;
  thresholdRatio: number;
  remainingTokens: number;
  currentGeneration: number;
  nextGeneration: number;
  reason: string;
}

export interface EvaluateResidentRotationInput {
  usedTokens: number;
  maxContextTokens: number;
  sessionGeneration?: number | null;
  thresholdRatio?: number | null;
}

export interface NextHabitOccurrencesInput {
  cronExpression: string;
  timezone?: string | null;
  afterRfc3339?: string | null;
  count?: number | null;
}

/** List built-in and configured resident agent personas. */
export async function listResidentPersonas(): Promise<ResidentPersona[]> {
  return invoke<ResidentPersona[]>("list_resident_personas");
}

/** Evaluate whether a persona's token usage triggers automatic context-window rotation. */
export async function evaluateResidentRotation(
  input: EvaluateResidentRotationInput,
): Promise<ContextRotationDecision> {
  return invoke<ContextRotationDecision>("evaluate_resident_rotation", {
    usedTokens: input.usedTokens,
    maxContextTokens: input.maxContextTokens,
    sessionGeneration: input.sessionGeneration ?? null,
    thresholdRatio: input.thresholdRatio ?? null,
  });
}

/** Compute upcoming RFC3339 UTC firing timestamps for a cron habit schedule. */
export async function nextHabitOccurrences(
  input: NextHabitOccurrencesInput,
): Promise<string[]> {
  return invoke<string[]>("next_habit_occurrences", {
    cronExpression: input.cronExpression,
    timezone: input.timezone ?? null,
    afterRfc3339: input.afterRfc3339 ?? null,
    count: input.count ?? null,
  });
}

/** Format a `[0, 1]` utilization or threshold ratio as a concise percentage string. */
export function formatRotationPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return "0.0%";
  const clamped = Math.max(0, Math.min(1, ratio));
  return `${(clamped * 100).toFixed(1)}%`;
}

const UTC_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const UTC_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** Format an RFC3339 timestamp deterministically in UTC (e.g. `Mon, Dec 8 · 09:00 UTC`). */
export function formatHabitOccurrence(rfc3339: string): string {
  const date = new Date(rfc3339);
  if (Number.isNaN(date.getTime())) return rfc3339;
  const weekday = UTC_WEEKDAYS[date.getUTCDay()];
  const month = UTC_MONTHS[date.getUTCMonth()];
  const day = date.getUTCDate();
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  return `${weekday}, ${month} ${day} · ${hours}:${minutes} UTC`;
}
