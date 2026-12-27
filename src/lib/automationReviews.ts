import { listen } from "@tauri-apps/api/event";
import { invoke } from "@/lib/api";
import {
  WorkspaceRpcClientError,
  resolveUnifiedRpcClient,
  type UnifiedWorkspaceRoutingInput,
} from "@/lib/unifiedWorkspace";
import type { Automation } from "@/types/automations";

export const AUTOMATION_REVIEWS_CAPABILITY = "automation-reviews/1" as const;

export type AutomationReviewsRemoteOptions = UnifiedWorkspaceRoutingInput;

/** Tauri event emitted when an untrusted automation event is held by `ReviewBeforeSend`. */
export const AUTOMATION_REVIEW_PENDING_EVENT = "automation_review_pending" as const;

/**
 * The agents TerminalX can hold to their own tools while they work on text
 * from outside. The program decides by its own list (`AGENTS` in
 * `src-tauri/src/outside_work.rs`); a test compares the two.
 */
export const AGENTS_HELD_TO_OWN_TOOLS: readonly string[] = ["claude", "codex", "gemini", "antigravity"];

/**
 * An automation of this computer that is on and starts nothing: it takes
 * tickets, or looks for upkeep, with an agent that may not do that by itself.
 * On a machine it depends on the TerminalX there, which this one cannot know.
 */
export function isRefusedItsAgent(automation: Automation): boolean {
  return automation.enabled && !automation.machine && Boolean(automation.issueTrigger || automation.tickets) && !AGENTS_HELD_TO_OWN_TOOLS.includes(automation.harness);
}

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
  expectedVersion: string;
}

export interface PendingReviewLoadFailure {
  automationId: string;
  automationName: string;
  message: string;
  /** True when the failure came from running outside a Tauri webview (browser or unmocked test). */
  tauriUnavailable: boolean;
}

export interface PendingReviewsBatchResult {
  items: AutomationPendingReview[];
  errors: PendingReviewLoadFailure[];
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

/** Check whether a remote workspace advertises `automation-reviews/1`. */
export async function isRemoteAutomationReviewsSupported(
  remote?: AutomationReviewsRemoteOptions,
): Promise<boolean> {
  const ctx = await resolveUnifiedRpcClient(remote);
  if (!ctx.isRemote) return true;
  return Boolean(ctx.client && ctx.hasCapability(AUTOMATION_REVIEWS_CAPABILITY));
}

/** Detect capability-not-granted errors when talking to an older remote runtime. */
export function isAutomationReviewsCapabilityError(error: unknown): boolean {
  if (error instanceof WorkspaceRpcClientError && error.code === "capability_not_granted") {
    return true;
  }
  if (error && typeof error === "object" && (error as { code?: unknown }).code === "capability_not_granted") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /automation-reviews\/1|capability_not_granted/i.test(message);
}

/** Detect stale-version conflict errors returned by approve/reject pending review commands. */
export function isStaleVersionConflictError(error: unknown): boolean {
  if (error instanceof WorkspaceRpcClientError && error.code === "conflict") {
    return true;
  }
  if (error && typeof error === "object" && (error as { code?: unknown }).code === "conflict") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /version changed since inspection|refresh and re-(?:approve|review)|expected_version/i.test(message);
}

/**
 * List pending human-approval events queued for one automation locally, or via
 * `automations.pendingReviews.list` on a remote workspace advertising
 * `automation-reviews/1`.
 */
export async function listPendingReviews(
  input: ListPendingReviewsInput | string,
  remote?: AutomationReviewsRemoteOptions,
): Promise<PendingReviewEvent[]> {
  const automationId = typeof input === "string" ? input : input.automationId;
  const trimmed = automationId.trim();
  if (!trimmed) return [];
  if (remote) {
    const ctx = await resolveUnifiedRpcClient(remote);
    if (ctx.isRemote) {
      if (!ctx.client || !ctx.hasCapability(AUTOMATION_REVIEWS_CAPABILITY)) {
        throw new WorkspaceRpcClientError(
          "capability_not_granted",
          "Remote workspace does not advertise automation-reviews/1 capability.",
          "automations.pendingReviews.list",
        );
      }
      const res = await ctx.client.automations.pendingReviews.list<
        PendingReviewEvent[] | { reviews?: PendingReviewEvent[] }
      >({ automationId: trimmed });
      if (Array.isArray(res)) return res;
      return Array.isArray(res?.reviews) ? res.reviews : [];
    }
  }
  const result = await invoke<PendingReviewEvent[]>("automation_list_pending_reviews", {
    automationId: trimmed,
  });
  return Array.isArray(result) ? result : [];
}

/**
 * Explicitly approve one pending `ReviewBeforeSend` event ONLY if its version matches
 * `expectedVersion` (prevents stale approval of a replacement event payload).
 * Routes to `automations.pendingReviews.approve` (Manager-only) on remote workspaces.
 */
export async function approvePendingReview(
  input: ApprovePendingReviewInput,
  remote?: AutomationReviewsRemoteOptions,
): Promise<PendingReviewEvent> {
  const automationId = input.automationId.trim();
  const reviewId = input.reviewId.trim();
  const expectedVersion = input.expectedVersion.trim();
  if (!automationId) throw new Error("automationId is required to approve a pending review.");
  if (!reviewId) throw new Error("reviewId is required to approve a pending review.");
  if (!expectedVersion) throw new Error("expectedVersion is required to approve a pending review.");

  if (remote) {
    const ctx = await resolveUnifiedRpcClient(remote);
    if (ctx.isRemote) {
      if (!ctx.client || !ctx.hasCapability(AUTOMATION_REVIEWS_CAPABILITY)) {
        throw new WorkspaceRpcClientError(
          "capability_not_granted",
          "Remote workspace does not advertise automation-reviews/1 capability.",
          "automations.pendingReviews.approve",
        );
      }
      return ctx.client.automations.pendingReviews.approve<PendingReviewEvent>({
        automationId,
        reviewId,
        expectedVersion,
      });
    }
  }

  return invoke<PendingReviewEvent>("automation_approve_pending_review", {
    automationId,
    reviewId,
    expectedVersion,
  });
}

/**
 * Explicitly reject one pending `ReviewBeforeSend` event ONLY if its version matches
 * `expectedVersion`, marking it seen so it is never dispatched.
 * Routes to `automations.pendingReviews.reject` (Manager-only) on remote workspaces.
 */
export async function rejectPendingReview(
  input: RejectPendingReviewInput,
  remote?: AutomationReviewsRemoteOptions,
): Promise<boolean> {
  const automationId = input.automationId.trim();
  const reviewId = input.reviewId.trim();
  const expectedVersion = input.expectedVersion.trim();
  if (!automationId) throw new Error("automationId is required to reject a pending review.");
  if (!reviewId) throw new Error("reviewId is required to reject a pending review.");
  if (!expectedVersion) throw new Error("expectedVersion is required to reject a pending review.");

  if (remote) {
    const ctx = await resolveUnifiedRpcClient(remote);
    if (ctx.isRemote) {
      if (!ctx.client || !ctx.hasCapability(AUTOMATION_REVIEWS_CAPABILITY)) {
        throw new WorkspaceRpcClientError(
          "capability_not_granted",
          "Remote workspace does not advertise automation-reviews/1 capability.",
          "automations.pendingReviews.reject",
        );
      }
      return ctx.client.automations.pendingReviews.reject({
        automationId,
        reviewId,
        expectedVersion,
      });
    }
  }

  const rejected = await invoke<boolean>("automation_reject_pending_review", {
    automationId,
    reviewId,
    expectedVersion,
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
              void Promise.resolve(stop()).catch(() => {});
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
        void Promise.resolve(stop()).catch(() => {});
      } catch {
        /* ignore cleanup errors outside webview */
      }
    }
  };
}

/**
 * Fetch and flatten unapproved pending reviews across multiple automations,
 * returning both collected items and structured per-automation load errors so
 * backend failures never masquerade as an empty approval queue.
 */
export async function listPendingReviewsForAutomations(
  automations: readonly { id: string; name: string }[],
  remote?: AutomationReviewsRemoteOptions,
): Promise<PendingReviewsBatchResult> {
  if (automations.length === 0) return { items: [], errors: [] };
  if (remote) {
    const ctx = await resolveUnifiedRpcClient(remote);
    if (ctx.isRemote && (!ctx.client || !ctx.hasCapability(AUTOMATION_REVIEWS_CAPABILITY))) {
      return { items: [], errors: [] };
    }
  }
  const settled = await Promise.allSettled(
    automations.map(async (automation) => {
      const reviews = await listPendingReviews({ automationId: automation.id }, remote);
      return reviews.map<AutomationPendingReview>((review) => ({
        automationId: automation.id,
        automationName: automation.name,
        review,
      }));
    }),
  );

  const collected: AutomationPendingReview[] = [];
  const errors: PendingReviewLoadFailure[] = [];
  settled.forEach((entry, index) => {
    if (entry.status === "fulfilled") {
      collected.push(...entry.value);
    } else {
      const automation = automations[index]!;
      const reason = entry.reason;
      const message =
        reason instanceof Error
          ? reason.message
          : typeof reason === "string"
            ? reason
            : String(reason ?? "Unknown error");
      errors.push({
        automationId: automation.id,
        automationName: automation.name,
        message,
        tauriUnavailable: isTauriUnavailableError(reason),
      });
    }
  });
  return {
    items: filterAndSortPendingReviews(collected),
    errors,
  };
}

/** Format a concise, user-facing summary of pending-review load failures. */
export function formatPendingReviewLoadErrors(
  errors: readonly PendingReviewLoadFailure[],
): string | null {
  if (errors.length === 0) return null;
  if (errors.length === 1) {
    const only = errors[0]!;
    return `Could not load pending approvals for ${only.automationName}: ${only.message}`;
  }
  const names = errors
    .slice(0, 2)
    .map((entry) => entry.automationName)
    .join(", ");
  const extra = errors.length > 2 ? ` and ${errors.length - 2} more` : "";
  return `Could not load pending approvals for ${errors.length} automations (${names}${extra}).`;
}

/** Stable composite key for one pending review item across automations. */
export function pendingReviewKey(automationId: string, reviewId: string): string {
  return `${automationId}:${reviewId}`;
}

/**
 * Version-scoped composite key (`automationId:reviewId:version`) used for UI card
 * identity and inspection/expansion state so replacement events always reset state.
 */
export function pendingReviewVersionKey(
  automationId: string,
  reviewId: string,
  version: string,
): string {
  return `${automationId}:${reviewId}:${version}`;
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

/** What a held event is about, in the words its tracker has for it. */
export interface PendingReviewSubject {
  title: string;
  /** Its own page, where the reader can see all of it before deciding. */
  url: string | null;
  /** Who opened it, as the tracker names them: for the reader to weigh, never proof of anything. */
  author: string | null;
}

const SUBJECT_KINDS: Record<string, string> = { ghissue: "GitHub issue #", pr: "Pull request #", jira: "Jira issue " };

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * "#12 Add due dates to tasks", read from the event itself: the engine's own
 * subject is a key such as `ghissue:12`. That key, spelled out, is left where
 * the event cannot be read (cut short, or of another kind).
 */
export function pendingReviewSubject(review: Pick<PendingReviewEvent, "subject" | "reviewId" | "payloadSummary">): PendingReviewSubject {
  const text = (value: unknown) => (typeof value === "string" ? sanitizeInlineText(value) : null);
  let payload: Record<string, unknown> | null = null;
  try {
    payload = record(JSON.parse(review.payloadSummary));
  } catch {
    /* cut short by the engine, or not JSON */
  }
  const about = record(payload?.pull_request) ?? record(payload?.issue);
  const title = text(about?.title);
  const url = text(about?.url);
  const link = url && /^https:\/\//i.test(url) ? url : null;
  const author = text(record(about?.author)?.login);
  if (about && title) {
    const name = text(about.identifier) ?? (typeof about.number === "number" ? `#${about.number}` : null);
    return { title: name ? `${name} ${title}` : title, url: link, author };
  }
  const subject = sanitizeInlineText(review.subject) ?? sanitizeInlineText(review.reviewId) ?? "Event";
  const key = /^([a-z]+):([\w-]+)$/i.exec(subject);
  const kind = key ? SUBJECT_KINDS[key[1].toLowerCase()] : undefined;
  return { title: kind ? `${kind}${key![2]}` : subject, url: link, author };
}

/** Format a `TriggerTrust` value for UI badges. */
export function formatTriggerTrust(trust: TriggerTrust): string {
  return trust === "owner" ? "Owner" : "Untrusted";
}

/** Format an `ExecutionGate` value for UI badges. */
export function formatExecutionGate(gate: ExecutionGate): string {
  if (gate === "reviewBeforeSend") return "Waiting for you";
  if (gate === "deny") return "Denied";
  return "Auto execute";
}

/**
 * Format one structured provenance tag (e.g. `"fork:true"`, `"origin:github_pull_request"`,
 * `"actor:octocat"`). Actor-controlled `actor:*` strings are NEVER promoted into trust/role
 * badges (`Trusted owner` / `Untrusted`); those badges are derived exclusively from the
 * authoritative `assessment.trust` field in `formatTaintProvenance`.
 */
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

/**
 * Format a full `TaintAssessment` into safe, human-readable provenance metadata.
 * Trust badges (`Trusted owner` vs `Untrusted`) are derived EXCLUSIVELY from the
 * authoritative `assessment.trust` enum, never from actor-controlled tag text.
 */
export function formatTaintProvenance(assessment: TaintAssessment): FormattedTaintProvenance {
  const { provenance } = assessment;
  const actorLabel = sanitizeInlineText(provenance.actor);
  const actorLower = actorLabel?.toLowerCase() ?? null;
  const seen = new Set<string>();
  const tags: FormattedTaintTag[] = [];

  const pushUnique = (tag: FormattedTaintTag) => {
    if (!tag.raw) return;
    const dedupeKey = tag.label.toLowerCase();
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    tags.push(tag);
  };

  // Authoritative trust badge derived solely from `assessment.trust`.
  if (assessment.trust === "owner") {
    pushUnique({
      raw: "trust:owner",
      prefix: "trust",
      value: "owner",
      label: "Trusted owner",
      tone: "neutral",
    });
  } else {
    pushUnique({
      raw: "trust:untrusted",
      prefix: "trust",
      value: "untrusted",
      label: "Untrusted",
      tone: "warning",
    });
  }

  for (const rawTag of provenance.tags ?? []) {
    const formatted = formatTaintTag(rawTag);
    if (!formatted.raw) continue;
    // Ignore untrusted/redundant `taint:*` tags — trust badge is already emitted authoritatively above.
    if (formatted.prefix === "taint") continue;
    // Skip backend's synthetic sentinel actor tags unless they are the actual actor identifier.
    if (formatted.prefix === "actor") {
      const valueLower = formatted.value.toLowerCase();
      if (
        assessment.trust === "owner" &&
        valueLower === "trusted_owner" &&
        actorLower !== "trusted_owner"
      ) {
        continue;
      }
      if (
        assessment.trust === "untrusted" &&
        valueLower === "external_or_unverified" &&
        actorLower !== "external_or_unverified"
      ) {
        if (!actorLabel) {
          pushUnique({
            raw: "trust:unverified_actor",
            prefix: "trust",
            value: "unverified_actor",
            label: "Unverified actor",
            tone: "warning",
          });
        }
        continue;
      }
    }
    pushUnique(formatted);
  }

  return {
    sourceLabel: formatTriggerSourceKind(provenance.sourceKind),
    trustLabel: formatTriggerTrust(assessment.trust),
    gateLabel: formatExecutionGate(assessment.gate),
    actorLabel,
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
