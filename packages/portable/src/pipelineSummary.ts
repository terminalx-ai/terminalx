/**
 * What a session's Autopilot pipeline asks of a person, for every list that
 * sorts sessions by it: the Overview's columns, the sidebar, the dock badge,
 * notices and the phone's lanes. They all use `needsPerson` and
 * `pipelineGroup`, so their counts agree.
 *
 * The app's Rust side has a twin of `needsPerson` for phone notices; both are
 * checked against `pipelineNeedsPersonCases.json`, so the two cannot drift.
 */

/** The parts of a pipeline the rules read, by their wire names. A state this build does not know asks for nobody. */
export interface PipelineFacts {
  state: string;
  /** On by default and with nothing to carry yet: it works on nothing and waits for nobody. */
  standby?: boolean;
  stage?: string | null;
  reason?: { kind: string } | null;
  note?: string | null;
  /** The stop a person answered the author out of; the author works on that answer. */
  answered?: { kind: string } | null;
  /** Automatic CI fixing, once a failed check was handled: only what a headline needs of it. */
  ciFix?: { round?: number; maxRounds?: number; phase?: string | null } | null;
  /** Intake triage classification for this issue, when known. */
  issueKind?: "bug" | "feature" | "question" | null;
  /** Structured reproduction recorded before editing production code. */
  reproduction?: { reproLocation: string; reproSummary: string; reproOutput: string } | null;
}

/** Closed without merging: an ending, not a request. */
const endedUnmerged = (pipeline: PipelineFacts) => pipeline.state === "needsYou" && pipeline.reason?.kind === "pullRequestClosed";

/** Whether the pipeline waits for a person: to merge it, or to settle what stopped it. */
export function needsPerson(pipeline: PipelineFacts): boolean {
  return pipeline.state === "readyToMerge" || (pipeline.state === "needsYou" && !endedUnmerged(pipeline));
}

/** RFC 3339 with a zone, as the runtime writes times. */
const TIME = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * Whether a run is in Trial: Autopilot stops at Ready to merge, and automatic
 * merge cannot be turned on. This alone decides it, for the switch, the words
 * and the refusals; the Rust side has a twin, and both are checked against
 * `pipelineInTrialCases.json`. A person leaving Trial keeps the record and sets
 * `leftAt`. One that cannot be read counts as still in Trial, so that a bad
 * value never lets a run merge.
 */
export function inTrial(pipeline: { trial?: { leftAt?: unknown } | null }): boolean {
  if (!pipeline.trial) return false;
  const { leftAt } = pipeline.trial;
  return !(typeof leftAt === "string" && TIME.test(leftAt) && Number.isFinite(Date.parse(leftAt)));
}

/** Where a pipeline puts its session: waiting for a person, at work, or no say in it. */
export type PipelineGroup = "needs" | "working" | null;

export function pipelineGroup(pipeline: PipelineFacts): PipelineGroup {
  if (needsPerson(pipeline)) return "needs";
  if (pipeline.standby) return null;
  return pipeline.state === "working" || pipeline.state === "waiting" ? "working" : null;
}

/** `failed`: a required check failed. */
export type PipelineTone = "add" | "warning" | "info" | "merged" | "faint" | "failed";
export interface PipelineHeadline { label: string; tone: PipelineTone }

const WORKING: Record<string, string> = {
  reproduce: "Reproducing",
  plan: "Planning",
  work: "Working",
  pullRequest: "Opening pull request",
  review: "In review",
  address: "Addressing findings",
  resolve: "Resolving conflicts",
  merge: "Checking",
};

/**
 * What a run at work on a failed check is doing; null where the ordinary words say it: checks awaited, a fix in
 * review, a phase this build does not know. An older build has only `note`, whose word "checks" it looks for below.
 */
function ciFixHeadline({ stage, ciFix }: PipelineFacts): PipelineHeadline | null {
  if (!ciFix || stage !== "merge") return null;
  switch (ciFix.phase) {
    case "rerun":
      return { label: "Running checks again", tone: "info" };
    case "authorBusy":
      return { label: "Waiting for the author", tone: "info" };
    // A round is counted when it is sent: until then the number is the last one's.
    case "reading":
      return { label: "Fixing CI", tone: "info" };
    case "fixing":
      return { label: ciFix.round && ciFix.maxRounds ? `Fixing CI · ${ciFix.round} of ${ciFix.maxRounds}` : "Fixing CI", tone: "info" };
    default:
      return null;
  }
}

/** Where a pipeline stands, in the two or three words a chip can hold. */
export function pipelineHeadline(pipeline: PipelineFacts): PipelineHeadline {
  const fixing = pipeline.state === "waiting" || pipeline.state === "working" ? ciFixHeadline(pipeline) : null;
  if (fixing) return fixing;
  switch (pipeline.state) {
    case "merged":
      return { label: "Merged", tone: "merged" };
    case "readyToMerge":
      return { label: "Ready to merge", tone: "add" };
    case "needsYou":
      if (pipeline.reason?.kind === "planApproval") return { label: "Plan needs you", tone: "warning" };
      return { label: "Needs you", tone: "warning" };
    case "answered":
      return { label: "Answered", tone: "faint" };
    case "stopped":
      return { label: "Stopped", tone: "faint" };
    case "waiting":
      // Checks running, or not listed yet; otherwise it is GitHub itself: mergeability, a merge queue.
      return { label: pipeline.note?.includes("checks") ? "Waiting for checks" : "Waiting for GitHub", tone: "info" };
    default:
      if (pipeline.standby) return { label: "On", tone: "faint" };
      // Answered out of a stop, the author is at work on that, at whatever stage it stopped (#725).
      if (pipeline.answered) return { label: "Working", tone: "info" };
      if ((pipeline.stage ?? "") === "work" && (pipeline.issueKind === "bug" || pipeline.reproduction != null)) {
        return { label: "Fixing", tone: "info" };
      }
      return { label: pipeline.note === "Merging the pull request." ? "Merging" : WORKING[pipeline.stage ?? ""] ?? "Working", tone: "info" };
  }
}

/** The headline in a list of sessions, where a closed pull request is not filed under Needs you and so does not say it. */
export function pipelineListHeadline(pipeline: PipelineFacts): PipelineHeadline {
  return endedUnmerged(pipeline) ? { label: "Pull request closed", tone: "faint" } : pipelineHeadline(pipeline);
}

/** How one part of the five-part stage bar is drawn. */
export type StageMark = "done" | "current" | "attention" | "ready" | "failed" | "stopped" | "pending";
export interface PipelineStagePart { label: string; mark: StageMark }

/** A pipeline as a session's card and table row show it. */
export interface PipelineSummary {
  group: PipelineGroup;
  headline: PipelineHeadline;
  /** What it is doing, waiting for, or stopped on, in a sentence. */
  note: string | null;
  issue: { identifier: string; title: string; url: string } | null;
  pr: { number: number; url: string; state: "open" | "merged" | "closed" } | null;
  /** The required checks as last read; null when there are none to tell of. */
  checks: { passed: number; total: number; failed: boolean } | null;
  /** Always five: Work, Pull request, Review, Address, Merge. */
  stages: PipelineStagePart[];
  /** When a cloud workspace's runtime last said this, in ms; null for a pipeline on this computer. */
  readAt: number | null;
}

/** What Auto PR does with a session's work, said before there is any. It promises a merge only where it makes one. */
export function autoPrPromise(merges: boolean, from: "nextMessage" | "firstCommit" | "button" = "nextMessage"): string {
  if (from === "button") return merges ? "Creates, reviews, fixes and merges the pull request for you" : "Creates, reviews and fixes the pull request. You merge it.";
  const start = from === "nextMessage" ? "From your next message, this session's work" : "The first finished commit";
  return merges ? `${start} goes all the way to a merged pull request.` : `${start} goes to a reviewed pull request. You merge it.`;
}

/** Input accepted by `pipelineAttention`, covering desktop pipelines and phone summaries. */
export interface PipelineAttentionInput {
  state: string;
  standby?: boolean;
  stage?: string | null;
  reason?: { kind?: string; detail?: string; role?: string } | string | null;
  note?: string | null;
  pr?: { number: number; url: string } | null;
}

export interface PipelineAttention {
  label: string;
  tone: "warning" | "add" | "failed";
  detail: string;
  pr?: { number: number; url: string };
}

function attentionReasonKind(reason: PipelineAttentionInput["reason"]): string | null {
  if (!reason) return null;
  if (typeof reason === "string") return reason.trim() || null;
  return typeof reason.kind === "string" ? reason.kind : null;
}

/**
 * Whether a `needsYou` stop is on the author's own pre-merge work, so a live
 * turn in the author tab supersedes the stop while it runs. Mirrors the Rust
 * engine's `answerable` check before the merge stage (excluding `merge`,
 * `review`, `resolve`, and GitHub-external stops).
 */
export function isAuthorWorkStop(pipeline: PipelineAttentionInput | null | undefined): boolean {
  if (!pipeline || pipeline.standby || pipeline.state !== "needsYou") return false;
  if (pipeline.stage === "review" || pipeline.stage === "resolve" || pipeline.stage === "merge") return false;
  const kind = attentionReasonKind(pipeline.reason);
  switch (kind) {
    case "authorNotDone":
    case "bugNotReproducible":
    case "localChecksFailed":
    case "noChangesMade":
    case "uncommittedChanges":
    case "nothingToReview":
    case "workspaceMoved":
      return true;
    case "sessionStopped": {
      const role = typeof pipeline.reason === "object" && pipeline.reason ? pipeline.reason.role : undefined;
      return role === undefined || role === "author";
    }
    case "failed":
      return pipeline.stage === "pullRequest";
    default:
      return false;
  }
}

function attentionDetailText(pipeline: PipelineAttentionInput): string {
  const note = pipeline.note?.trim() || "";
  if (note) return note;
  return typeof pipeline.reason === "object" && pipeline.reason && typeof pipeline.reason.detail === "string"
    ? pipeline.reason.detail.trim()
    : "";
}

/**
 * Stable dismissal key for a pipeline attention banner. Intentionally omits
 * `modified` so closing a notice keeps it hidden across unrelated turns that
 * restore the same stop, while including `reason.detail` when `note` is empty
 * so a new detail with the same reason kind surfaces again.
 */
export function pipelineAttentionDismissKey(scopeKey: string, pipeline: PipelineAttentionInput): string {
  const kind = attentionReasonKind(pipeline.reason) ?? "";
  return `${scopeKey}:${pipeline.state}:${pipeline.stage ?? ""}:${kind}:${attentionDetailText(pipeline)}`;
}

/**
 * Why a session's Auto PR pipeline needs a person, for the banner inside the
 * chat view on desktop and mobile. Returns null when the pipeline is working,
 * standing by, merged, stopped, closed without merging, or paused on a
 * pre-merge author stop while the author tab is actively working.
 */
export function pipelineAttention(
  pipeline: PipelineAttentionInput | null | undefined,
  options?: { authorWorking?: boolean },
): PipelineAttention | null {
  if (!pipeline || pipeline.standby) return null;
  if (options?.authorWorking && isAuthorWorkStop(pipeline)) return null;
  const kind = attentionReasonKind(pipeline.reason);
  if (!needsPerson({ state: pipeline.state, standby: pipeline.standby, stage: pipeline.stage, reason: kind ? { kind } : null, note: pipeline.note })) {
    return null;
  }
  const detail = attentionDetailText(pipeline)
    || (pipeline.state === "readyToMerge" ? "Reviewed and checks passed. Ready to merge." : "Autopilot paused and needs your attention.");
  const failed = pipeline.state === "needsYou" && kind === "checksFailed";
  const label = pipeline.state === "readyToMerge" ? "Ready to merge" : kind === "planApproval" ? "Plan needs you" : failed ? "Required check failed" : "Needs you";
  const tone: PipelineAttention["tone"] = pipeline.state === "readyToMerge" ? "add" : failed ? "failed" : "warning";
  return {
    label,
    tone,
    detail,
    ...(pipeline.pr ? { pr: pipeline.pr } : {}),
  };
}
