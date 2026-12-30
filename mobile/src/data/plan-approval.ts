/**
 * Feature plan approval parsing and state helpers for mobile companion parity
 * with Desktop Screen 02b (`Plan needs you`, numbered steps, `Ask for changes`, `Approve plan`).
 */

export const PLAN_NEEDS_YOU_LABEL = "Plan needs you";

export interface FeaturePlanStep {
  number: number;
  title: string;
  detail?: string | null;
}

export interface PipelinePlanWire {
  title?: string | null;
  summary?: string | null;
  note?: string | null;
  planNote?: string | null;
  status?: string | null;
  state?: string | null;
  planSteps?: readonly (string | { number?: number; title?: string; text?: string; summary?: string; detail?: string | null; description?: string | null })[] | null;
  steps?: readonly (string | { number?: number; title?: string; text?: string; summary?: string; detail?: string | null; description?: string | null })[] | null;
  planFiles?: readonly string[] | null;
  files?: readonly string[] | null;
  approvedAt?: string | null;
  markdown?: string | null;
  text?: string | null;
}

export interface FeaturePlanApproval {
  id: string;
  title?: string | null;
  note?: string | null;
  steps: FeaturePlanStep[];
  files?: string[];
  issueIdentifier?: string | null;
  pipelineId?: string | null;
}

export interface PlanApprovalSource {
  issue?: {
    id?: string;
    identifier?: string;
    title?: string;
    state?: string | null;
    plan?: PipelinePlanWire | null;
  } | null;
  pipeline?: {
    id?: string;
    state?: string | null;
    stage?: string | null;
    reason?: { kind?: string; detail?: string } | string | null;
    note?: string | null;
    summary?: string | null;
    issue?: { identifier?: string; title?: string } | null;
    plan?: PipelinePlanWire | null;
  } | null;
}

const PLAN_REASON_KINDS = new Set([
  "planneedsyou",
  "plan_needs_you",
  "planapproval",
  "plan_approval",
  "planreview",
  "plan_review",
  "plan",
]);

const PLAN_PENDING_STATUSES = new Set([
  "needsyou",
  "needs_you",
  "planneedsyou",
  "plan_needs_you",
  "pending",
  "awaitingapproval",
  "awaiting_approval",
]);

function normalizeToken(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
}

function readReasonKind(reason: unknown): string {
  if (typeof reason === "string") return normalizeToken(reason);
  if (reason && typeof reason === "object" && "kind" in reason) {
    return normalizeToken((reason as { kind?: unknown }).kind);
  }
  return "";
}

/** Whether a pipeline or issue is currently waiting in `Plan needs you`. */
export function isPlanNeedsYou(source: PlanApprovalSource | null | undefined): boolean {
  if (!source) return false;

  const pipeline = source.pipeline;
  if (pipeline) {
    const state = normalizeToken(pipeline.state);
    const stage = normalizeToken(pipeline.stage);
    const reasonKind = readReasonKind(pipeline.reason);
    const planStatus = normalizeToken(pipeline.plan?.status ?? pipeline.plan?.state);

    if (state === "planneedsyou" || state === "plan_needs_you" || state === "awaitingplanapproval") {
      return true;
    }
    if (state === "needsyou" || state === "needs_you") {
      if (stage === "plan" || PLAN_REASON_KINDS.has(reasonKind)) return true;
      if (planStatus && PLAN_PENDING_STATUSES.has(planStatus)) return true;
    }
    if (planStatus && (planStatus === "planneedsyou" || planStatus === "plan_needs_you")) {
      return true;
    }
  }

  const issue = source.issue;
  if (issue) {
    const issueState = normalizeToken(issue.state);
    if (issueState === "plan_needs_you" || issueState === "planneedsyou") return true;
    const planStatus = normalizeToken(issue.plan?.status ?? issue.plan?.state);
    if (planStatus && PLAN_PENDING_STATUSES.has(planStatus)) return true;
  }

  return false;
}

/** Extracts clean numbered plan steps from a structured step array or numbered/bulleted markdown text. */
export function parsePlanSteps(input: unknown): FeaturePlanStep[] {
  if (Array.isArray(input)) {
    const out: FeaturePlanStep[] = [];
    for (const raw of input) {
      if (typeof raw === "string") {
        const clean = raw.trim().replace(/^\d+[.)]\s+/, "");
        if (clean) out.push({ number: out.length + 1, title: clean, detail: null });
        continue;
      }
      if (raw && typeof raw === "object") {
        const obj = raw as Record<string, unknown>;
        const title =
          (typeof obj.title === "string" && obj.title.trim()) ||
          (typeof obj.text === "string" && obj.text.trim()) ||
          (typeof obj.summary === "string" && obj.summary.trim()) ||
          "";
        if (!title) continue;
        const detail =
          (typeof obj.detail === "string" && obj.detail.trim()) ||
          (typeof obj.description === "string" && obj.description.trim()) ||
          null;
        out.push({ number: out.length + 1, title, detail });
      }
    }
    return out;
  }

  if (typeof input === "string") {
    const lines = input
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const out: FeaturePlanStep[] = [];
    for (const line of lines) {
      const numbered = line.match(/^\d+[.)]\s+(.+)$/);
      const bulleted = !numbered ? line.match(/^[-*•]\s+(.+)$/) : null;
      const matched = numbered?.[1] ?? bulleted?.[1];
      if (matched && matched.trim()) {
        out.push({ number: out.length + 1, title: matched.trim(), detail: null });
      }
    }
    return out;
  }

  return [];
}

/** Builds a `FeaturePlanApproval` view model when the issue or pipeline is in `Plan needs you`, or null otherwise. */
export function readFeaturePlanApproval(
  source: PlanApprovalSource | null | undefined,
): FeaturePlanApproval | null {
  if (!source || !isPlanNeedsYou(source)) return null;

  const pipeline = source.pipeline ?? null;
  const issue = source.issue ?? null;
  const planWire = pipeline?.plan ?? issue?.plan ?? null;

  const stepsFromWire = parsePlanSteps(planWire?.planSteps ?? planWire?.steps);
  const stepsFromText =
    stepsFromWire.length > 0
      ? stepsFromWire
      : parsePlanSteps(planWire?.markdown ?? planWire?.text ?? pipeline?.summary ?? pipeline?.note);

  const rawFiles = planWire?.planFiles ?? planWire?.files;
  const files = Array.isArray(rawFiles)
    ? rawFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0).map((f) => f.trim())
    : [];

  const id = pipeline?.id ?? issue?.id ?? issue?.identifier ?? "plan";
  const title =
    (planWire?.title?.trim() || null) ??
    (planWire?.summary?.trim() || null) ??
    (pipeline?.issue?.title?.trim() || null) ??
    null;
  const note =
    (planWire?.planNote?.trim() || null) ??
    (planWire?.note?.trim() || null) ??
    (pipeline?.note?.trim() || null) ??
    null;
  const issueIdentifier =
    (issue?.identifier?.trim() || null) ??
    (pipeline?.issue?.identifier?.trim() || null) ??
    null;

  return {
    id,
    title,
    note,
    steps: stepsFromText,
    ...(files.length > 0 ? { files } : {}),
    issueIdentifier,
    pipelineId: pipeline?.id ?? null,
  };
}
