import { listen } from "@tauri-apps/api/event";
import { invoke } from "@/lib/api";

/** Tauri event emitted when an untrusted automation event is held by `ReviewBeforeSend`. */
export const AUTOMATION_REVIEW_PENDING_EVENT = "automation_review_pending" as const;

/** Trust classification of the actor/source that triggered an automation run. */
export type TriggerTrust = "owner" | "untrusted";

/** Execution policy applied to a classified trigger before agent dispatch. */
export type ExecutionGate = "autoExecute" | "reviewBeforeSend" | "deny";

/** Structured provenance tags explaining why a trigger received its trust level. */
export interface TaintProvenance {
  trust: TriggerTrust;
  sourceKind: string;
  actor?: string | null;
  origin?: string | null;
  tags: string[];
  reason: string;
}

/** Complete taint assessment for one incoming trigger event. */
export interface TaintAssessment {
  trust: TriggerTrust;
  gate: ExecutionGate;
  requiresReview: boolean;
  provenance: TaintProvenance;
}

/** An untrusted event held for explicit human approval (`ExecutionGate::ReviewBeforeSend`). */
export interface PendingReviewEvent {
  reviewId: string;
  subject: string;
  version: string;
  record: [string, string][];
  assessment: TaintAssessment;
  /** Bounded JSON summary of the triggering event for human review. */
  payloadSummary: string;
  queuedAt: string;
  eventAt?: string | null;
  approved: boolean;
  approvedAt?: string | null;
}

/** Payload emitted on `"automation_review_pending"` Tauri events. */
export interface AutomationReviewPendingEvent {
  automationId: string;
  reviewId: string;
  subject: string;
  taint: TaintAssessment;
}

/** A pending review paired with its owning automation identity for UI display. */
export interface AutomationPendingReview {
  automationId: string;
  automationName: string;
  review: PendingReviewEvent;
}

/** Pending unapproved reviews grouped by automation. */
export interface PendingReviewGroup {
  automationId: string;
  automationName: string;
  items: AutomationPendingReview[];
}

export interface ListPendingReviewsInput {
  automationId: string;
}

export interface ApprovePendingReviewInput {
  automationId: string;
  reviewId: string;
  expectedVersion: string;
}

export interface RejectPendingReviewInput {
  automationId: string;
  reviewId: string;
}

export type TaintTagTone = "warning" | "danger" | "neutral";

export interface FormattedTaintTag {
  raw: string;
  prefix: string | null;
  value: string;
  label: string;
  tone: TaintTagTone;
}

export interface FormattedTaintProvenance {
  sourceLabel: string;
  trustLabel: string;
  gateLabel: string;
  actorLabel: string | null;
  originLabel: string | null;
  reason: string;
  tags: FormattedTaintTag[];
}

export interface SanitizedPayloadPreview {
  text: string;
  truncated: boolean;
  originalLength: number;
  isJson: boolean;
}

export interface PayloadPreviewOptions {
  maxChars?: number;
  maxLines?: number;
}

const DEFAULT_PREVIEW_MAX_CHARS = 1200;
const DEFAULT_PREVIEW_MAX_LINES = 24;

// ANSI CSI/OSC escape sequences, C0/C1 control chars (keeping \n and \t), and bidi overrides (Trojan Source).
const ANSI_ESCAPE_RE = /\u001B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\))/g;
const DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** Check whether the current environment exposes Tauri's IPC internals. */
export function hasTauriRuntime(): boolean {
  if (typeof window === "undefined") return false;
  return "__TAURI_INTERNALS__" in window && (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ != null;
}

/** Detect errors thrown when invoking Tauri IPC outside a Tauri webview (browser or unmocked test). */
export function isTauriUnavailableError(error: unknown): boolean {
  if (hasTauriRuntime()) return false;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /__TAURI_INTERNALS__|reading ['"]invoke['"]|reading ['"]transformCallback['"]|tauri/i.test(message);
}

/** Detect stale-version conflict errors returned by `automation_approve_pending_review`. */
export function isStaleVersionConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /version changed since inspection|refresh and re-approve|expected_version/i.test(message);
}

/** List pending human-approval events queued for one automation. */
export async function listPendingReviews(
  input: ListPendingReviewsInput | string,
): Promise<PendingReviewEvent[]> {
  const automationId = typeof input === "string" ? input : input.automationId;
  const trimmed = automationId.trim();
  if (!trimmed) return [];
  const result = await invoke<PendingReviewEvent[]>("automation_list_pending_reviews", {
    automationId: trimmed,
  });
  return Array.isArray(result) ? result : [];
}

/**
 * Explicitly approve one pending `ReviewBeforeSend` event ONLY if its version matches
 * `expectedVersion` (prevents stale approval of a replacement event payload).
 */
export async function approvePendingReview(
  input: ApprovePendingReviewInput,
): Promise<PendingReviewEvent> {
  const automationId = input.automationId.trim();
  const reviewId = input.reviewId.trim();
  const expectedVersion = input.expectedVersion.trim();
  if (!automationId) throw new Error("automationId is required to approve a pending review.");
  if (!reviewId) throw new Error("reviewId is required to approve a pending review.");
  if (!expectedVersion) throw new Error("expectedVersion is required to approve a pending review.");

  return invoke<PendingReviewEvent>("automation_approve_pending_review", {
    automationId,
    reviewId,
    expectedVersion,
  });
}

/** Explicitly reject one pending `ReviewBeforeSend` event so it is marked seen and never dispatched. */
export async function rejectPendingReview(
  input: RejectPendingReviewInput,
): Promise<boolean> {
  const automationId = input.automationId.trim();
  const reviewId = input.reviewId.trim();
  if (!automationId) throw new Error("automationId is required to reject a pending review.");
  if (!reviewId) throw new Error("reviewId is required to reject a pending review.");

  const rejected = await invoke<boolean>("automation_reject_pending_review", {
    automationId,
    reviewId,
  });
  return Boolean(rejected);
}

/**
 * Subscribe to `"automation_review_pending"` Tauri events with race-safe unmount cleanup
 * and a safe no-op fallback when running outside a Tauri webview (browser or test environment).
 */
export function onAutomationReviewPending(
  handler: (event: AutomationReviewPendingEvent) => void,
): () => void {
  let disposed = false;
  let unlisten: (() => void) | null = null;

  try {
    const subscription = listen<AutomationReviewPendingEvent>(
      AUTOMATION_REVIEW_PENDING_EVENT,
      (event) => {
        if (!disposed && event?.payload) {
          handler(event.payload);
        }
      },
    );
    if (subscription && typeof subscription.then === "function") {
      subscription.then(
        (stop) => {
          if (disposed) {
            try {
              stop();
            } catch {
              /* ignore cleanup errors outside webview */
            }
          } else {
            unlisten = stop;
          }
        },
        () => {
          /* outside a Tauri webview */
        },
      );
    }
  } catch {
    /* outside a Tauri webview */
  }

  return () => {
    disposed = true;
    if (unlisten) {
      const stop = unlisten;
      unlisten = null;
      try {
        stop();
      } catch {
        /* ignore cleanup errors outside webview */
      }
    }
  };
}

/** Fetch and flatten unapproved pending reviews across multiple automations. */
export async function listPendingReviewsForAutomations(
  automations: readonly { id: string; name: string }[],
): Promise<AutomationPendingReview[]> {
  if (automations.length === 0) return [];
  const settled = await Promise.allSettled(
    automations.map(async (automation) => {
      const reviews = await listPendingReviews({ automationId: automation.id });
      return reviews.map<AutomationPendingReview>((review) => ({
        automationId: automation.id,
        automationName: automation.name,
        review,
      }));
    }),
  );

  const collected: AutomationPendingReview[] = [];
  for (const entry of settled) {
    if (entry.status === "fulfilled") {
      collected.push(...entry.value);
    }
  }
  return filterAndSortPendingReviews(collected);
}

/** Stable composite key for one pending review item across automations. */
export function pendingReviewKey(automationId: string, reviewId: string): string {
  return `${automationId}:${reviewId}`;
}

/** Whether a pending review record still awaits explicit human approval. */
export function isUnapprovedPendingReview(review: PendingReviewEvent): boolean {
  return !review.approved;
}

function parseTimestampMs(value?: string | null): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function comparePendingReviews(a: AutomationPendingReview, b: AutomationPendingReview): number {
  const queuedDiff = parseTimestampMs(b.review.queuedAt) - parseTimestampMs(a.review.queuedAt);
  if (queuedDiff !== 0) return queuedDiff;
  const eventDiff = parseTimestampMs(b.review.eventAt) - parseTimestampMs(a.review.eventAt);
  if (eventDiff !== 0) return eventDiff;
  const nameDiff = a.automationName.localeCompare(b.automationName);
  if (nameDiff !== 0) return nameDiff;
  return a.review.reviewId.localeCompare(b.review.reviewId);
}

/**
 * Filter to unapproved pending reviews, deduplicate by `(automationId, reviewId)`,
 * and sort deterministically with the most recently queued events first.
 */
export function filterAndSortPendingReviews(
  items: readonly AutomationPendingReview[],
): AutomationPendingReview[] {
  const deduped = new Map<string, AutomationPendingReview>();
  for (const item of items) {
    if (!isUnapprovedPendingReview(item.review)) continue;
    const key = pendingReviewKey(item.automationId, item.review.reviewId);
    const existing = deduped.get(key);
    if (!existing || parseTimestampMs(item.review.queuedAt) >= parseTimestampMs(existing.review.queuedAt)) {
      deduped.set(key, item);
    }
  }
  return [...deduped.values()].sort(comparePendingReviews);
}

/** Group unapproved pending reviews by automation, preserving newest-first priority. */
export function groupPendingReviewsByAutomation(
  items: readonly AutomationPendingReview[],
): PendingReviewGroup[] {
  const sorted = filterAndSortPendingReviews(items);
  const groups = new Map<string, PendingReviewGroup>();
  for (const item of sorted) {
    const existing = groups.get(item.automationId);
    if (existing) {
      existing.items.push(item);
    } else {
      groups.set(item.automationId, {
        automationId: item.automationId,
        automationName: item.automationName,
        items: [item],
      });
    }
  }
  return [...groups.values()];
}

/** Strip ANSI escape sequences, disallowed control characters, and Unicode bidi overrides. */
export function sanitizeUntrustedText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_ESCAPE_RE, "")
    .replace(DISALLOWED_CONTROL_RE, "")
    .replace(BIDI_CONTROL_RE, "");
}

function sanitizeInlineText(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = sanitizeUntrustedText(raw).replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : null;
}

const SOURCE_KIND_LABELS: Record<string, string> = {
  github_issue: "GitHub issue",
  githubissue: "GitHub issue",
  github_pull_request: "GitHub PR",
  githubpullrequest: "GitHub PR",
  pull_request: "GitHub PR",
  pullrequest: "GitHub PR",
  linear_issue: "Linear issue",
  linearissue: "Linear issue",
  jira_issue: "Jira issue",
  jiraissue: "Jira issue",
  webhook: "Webhook",
  external_webhook: "External webhook",
  manual: "Manual",
  scheduled: "Scheduled",
  schedule: "Scheduled",
};

/** Format a Rust `TaintProvenance.sourceKind` value into a readable label. */
export function formatTriggerSourceKind(sourceKind: string): string {
  const cleaned = sanitizeInlineText(sourceKind);
  if (!cleaned) return "External event";
  const key = cleaned.toLowerCase();
  if (SOURCE_KIND_LABELS[key]) return SOURCE_KIND_LABELS[key];
  const words = key.replace(/[_-]+/g, " ").split(/\s+/).filter(Boolean);
  if (words.length === 0) return "External event";
  return words.map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ");
}

/** Format a `TriggerTrust` value for UI badges. */
export function formatTriggerTrust(trust: TriggerTrust): string {
  return trust === "owner" ? "Owner" : "Untrusted";
}

/** Format an `ExecutionGate` value for UI badges. */
export function formatExecutionGate(gate: ExecutionGate): string {
  if (gate === "reviewBeforeSend") return "Review before send";
  if (gate === "deny") return "Denied";
  return "Auto execute";
}

/** Format one structured provenance tag (e.g. `"taint:untrusted"`, `"fork:true"`, `"actor:octocat"`). */
export function formatTaintTag(rawTag: string): FormattedTaintTag {
  const cleaned = sanitizeInlineText(rawTag) ?? "";
  const colonIndex = cleaned.indexOf(":");
  const prefix = colonIndex > 0 ? cleaned.slice(0, colonIndex).toLowerCase() : null;
  const value = colonIndex > 0 ? cleaned.slice(colonIndex + 1).trim() : cleaned;

  if (prefix === "taint") {
    if (value.toLowerCase() === "untrusted") {
      return { raw: cleaned, prefix, value, label: "Untrusted", tone: "warning" };
    }
    if (value.toLowerCase() === "owner") {
      return { raw: cleaned, prefix, value, label: "Owner", tone: "neutral" };
    }
  }
  if (prefix === "fork" && value.toLowerCase() === "true") {
    return { raw: cleaned, prefix, value, label: "Fork PR", tone: "warning" };
  }
  if (prefix === "origin") {
    const label = formatTriggerSourceKind(value);
    const tone: TaintTagTone = value.toLowerCase() === "external_webhook" ? "warning" : "neutral";
    return { raw: cleaned, prefix, value, label: `Origin: ${label}`, tone };
  }
  if (prefix === "actor") {
    if (value.toLowerCase() === "external_or_unverified") {
      return { raw: cleaned, prefix, value, label: "Unverified actor", tone: "warning" };
    }
    if (value.toLowerCase() === "trusted_owner") {
      return { raw: cleaned, prefix, value, label: "Trusted owner", tone: "neutral" };
    }
    return { raw: cleaned, prefix, value, label: `Actor: ${value}`, tone: "neutral" };
  }

  return {
    raw: cleaned,
    prefix,
    value,
    label: cleaned || "Tagged",
    tone: "neutral",
  };
}

/** Format a full `TaintAssessment` into safe, human-readable provenance metadata. */
export function formatTaintProvenance(assessment: TaintAssessment): FormattedTaintProvenance {
  const { provenance } = assessment;
  const seen = new Set<string>();
  const tags: FormattedTaintTag[] = [];
  for (const rawTag of provenance.tags ?? []) {
    const formatted = formatTaintTag(rawTag);
    if (!formatted.raw) continue;
    const dedupeKey = formatted.label.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    tags.push(formatted);
  }

  return {
    sourceLabel: formatTriggerSourceKind(provenance.sourceKind),
    trustLabel: formatTriggerTrust(assessment.trust),
    gateLabel: formatExecutionGate(assessment.gate),
    actorLabel: sanitizeInlineText(provenance.actor),
    originLabel: sanitizeInlineText(provenance.origin),
    reason: sanitizeInlineText(provenance.reason) ?? "Held for human review before execution.",
    tags,
  };
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 16) return value;
  if (typeof value === "string") return sanitizeUntrustedText(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[sanitizeUntrustedText(key)] = sanitizeJsonValue(entry, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Sanitize and bound an untrusted event payload preview for safe human inspection.
 * Strips control/ANSI/bidi characters, pretty-prints valid JSON objects/arrays, and
 * enforces strict line and character caps.
 */
export function sanitizePayloadPreview(
  raw: string,
  options: PayloadPreviewOptions = {},
): SanitizedPayloadPreview {
  const maxChars = Math.max(32, options.maxChars ?? DEFAULT_PREVIEW_MAX_CHARS);
  const maxLines = Math.max(1, options.maxLines ?? DEFAULT_PREVIEW_MAX_LINES);

  const sanitized = sanitizeUntrustedText(raw ?? "").trim();
  if (!sanitized) {
    return {
      text: "(empty payload)",
      truncated: false,
      originalLength: 0,
      isJson: false,
    };
  }

  let formatted = sanitized;
  let isJson = false;
  if (
    (sanitized.startsWith("{") && sanitized.endsWith("}")) ||
    (sanitized.startsWith("[") && sanitized.endsWith("]"))
  ) {
    try {
      const parsed: unknown = JSON.parse(sanitized);
      if (parsed !== null && typeof parsed === "object") {
        formatted = sanitizeUntrustedText(JSON.stringify(sanitizeJsonValue(parsed), null, 2));
        isJson = true;
      }
    } catch {
      /* keep sanitized raw text (e.g. backend-truncated JSON ending with "...") */
    }
  }

  const originalLength = formatted.length;
  const lines = formatted.split("\n");
  let truncated = false;
  let bounded = formatted;

  if (lines.length > maxLines) {
    bounded = lines.slice(0, maxLines).join("\n");
    truncated = true;
  }

  if (bounded.length > maxChars) {
    bounded = bounded.slice(0, maxChars).trimEnd();
    truncated = true;
  }

  if (truncated) {
    bounded = `${bounded}\n…`;
  }

  return {
    text: bounded,
    truncated,
    originalLength,
    isJson,
  };
}
