import type { PrCheck } from "@/lib/api";
import type { IssueRef } from "@/types/session";

/** Work, review, conflict resolution, and merge stages for a Git branch session. */
export type PipelineStage = "reproduce" | "plan" | "work" | "pullRequest" | "review" | "address" | "resolve" | "merge";
export type PipelineState = "working" | "waiting" | "readyToMerge" | "needsYou" | "merged" | "stopped" | "answered";
export type IssueKind = "bug" | "feature" | "question";
export type FindingSeverity = "nit" | "low" | "medium" | "high" | "critical";

/** Structured reproduction recorded before editing production code on a bug issue. */
export interface ReproductionRecord {
  reproLocation: string;
  reproSummary: string;
  reproOutput: string;
}

/** Structured feature plan submitted for human approval before branching or editing. */
export interface FeaturePlan {
  planSteps: string[];
  planFiles: string[];
  planNote?: string | null;
  approvedAt?: string | null;
}
/** What the reviewer's own run of the project's checks came to. */
export type ReviewChecks = "passed" | "failed" | "notRun";

export interface PipelineFinding {
  severity: FindingSeverity;
  title: string;
  detail?: string | null;
  file?: string | null;
  line?: number | null;
  /** Raised by the security pass. */
  security: boolean;
}

/** One review of one commit, with the findings still open at it. */
export interface PipelineVerdict {
  commit: string;
  decision: "merge" | "changes";
  securityPass: "notNeeded" | "clean" | "flagged";
  findings: PipelineFinding[];
  /** Absent only on a verdict stored before reviews said. */
  checks?: ReviewChecks | null;
  /** The reviewer's few words on what ran, or why nothing did. */
  checksNote?: string | null;
  round: number;
  at: string;
  /** The commit this verdict was given for, when it was carried forward over merges of the base branch to `commit` (#947). */
  carriedFrom?: string | null;
}

export interface PipelineSessionRef {
  sessionId: string;
  tabId: string;
}

/** One line of the record. */
export interface PipelineEvent {
  at: string;
  stage: PipelineStage;
  kind: string;
  message: string;
  commit?: string | null;
  url?: string | null;
  sessionId?: string | null;
  actor?: { kind: "person" | "system" } | { kind: "selfUi"; sessionId?: string | null; tabId?: string | null } | { kind: "cli"; sessionId?: string | null; tabId?: string | null };
}

/** Why a pipeline is at Ready to merge or Needs you; `note` says it in words. */
export interface PipelineStopReason {
  kind: string;
  [detail: string]: unknown;
}

/**
 * What Auto would have done with one commit of a run in Trial, and what became
 * of the pull request. Strings a newer build may add to: one not known is read as unknown.
 */
export interface PipelineTrialDecision {
  commit: string;
  at: string;
  /** `merge` or `wait`. */
  would: string;
  /** Why it would have waited; `text` is a whole sentence. */
  reason?: { kind: string; text: string } | null;
  /** `merged` as it was, `mergedAfterChanges`, or `closed`; absent while the pull request is open. */
  outcome?: string | null;
}

/** Why automatic CI fixing stopped. `kind` and the names in `actions` may be newer than this build. */
export interface CiFixStop {
  kind: string;
  /** A whole sentence to show. */
  text: string;
  at: string;
  /** A commit of the author's that was not pushed. */
  commit?: string | null;
  /** What a person can do about it, the main thing first. */
  actions?: string[];
  /** What the checks themselves blame where it is nothing in the code: billing, an outage, a rate limit. */
  cause?: string | null;
}

/** One fix of a failed check: what it was for, and what came of it. */
export interface CiFixRound {
  round: number;
  /** The reviewed commit whose checks failed. */
  commit: string;
  checks: string[];
  /** The commit that was pushed. */
  pushed?: string | null;
  /** `passed`, `failed` or `notPushed`; absent while it is open. */
  outcome?: string | null;
  /** The author's own line on it: untrusted text. */
  summary?: string | null;
}

/** Where automatic CI fixing stands on a pull request. Every string may be newer than this build and is then read as unknown. */
export interface CiFix {
  round: number;
  /** The project's limit, and one more for each fix a person allowed. */
  maxRounds: number;
  commit: string;
  checks: string[];
  /** `settling`, `rerun`, `reading`, `authorBusy`, `fixing` or `waiting`. */
  phase?: string | null;
  phaseSince?: string | null;
  /** A person allowed one more fix, and it has not started yet. */
  allowed?: boolean;
  stop?: CiFixStop | null;
  history?: CiFixRound[];
}

export interface IssuePipeline {
  id: string;
  projectPath: string;
  issue?: IssueRef | null;
  /** The branch the pull request is opened from. */
  branch: string;
  author: PipelineSessionRef;
  /** Never the author's session. */
  reviewer?: PipelineSessionRef | null;
  /** "Merge automatically when the review is addressed", for this issue. Never on in a cloud workspace. */
  autoMerge: boolean;
  /** The record of a run that is in Trial, or was until a person left it at `leftAt`. Only `inTrial` says which. */
  trial?: { decisions?: PipelineTrialDecision[]; leftAt?: string | null } | null;
  resolveConflicts?: boolean;
  /** Started because the chat box has automation on by default: it does nothing until the author reports work done that is new since then. */
  standby?: boolean;
  /** The tabs that have the instructions of a run on standby. One whose reply shows otherwise is taken out, and its next message carries them. */
  told?: string[];
  /** "Fix failed checks", for this run. Never on in a cloud workspace. */
  fixChecks?: boolean;
  ciFix?: CiFix | null;
  resolutions?: number;
  /** Conflict resolver tab for this pipeline, when one was opened. */
  resolver?: PipelineSessionRef | null;
  /** Active conflict-resolution reservation holding this checkout until the resolver finishes. */
  resolution?: { head: string; base: string; baseCommit: string; waitingSince?: string | null } | null;
  /** Carried by a cloud workspace's runtime, which stops at Ready to merge: the merge is made here, with the reader's own `gh`. */
  cloud?: boolean;
  /** Where a cloud workspace's pipeline is, as this desktop placed it; absent for one on this computer. */
  place?: CloudPipelinePlace | null;
  stopped: boolean;
  stage: PipelineStage;
  state: PipelineState;
  reason?: PipelineStopReason | null;
  /** What it is doing, waiting for, or stopped on, in a sentence. */
  note?: string | null;
  /** The stop a person answered the author out of: it is working on that answer, and its turn's end decides again (#725). */
  answered?: PipelineStopReason | null;
  pr?: { number: number; url: string; base: string } | null;
  round: number;
  maxRounds: number;
  reviewCommit?: string | null;
  /** While the reviewer checks only what merges of the base changed at `reviewCommit`: the commit whose passing verdict that check carries forward. Not a review round (#947). */
  mergeCheck?: string | null;
  /** When the reviewer said its own checks were still running; its verdict is waited for a while from then. */
  reviewPendingSince?: string | null;
  /** Reviews in a row set aside because the branch moved while the reviewer read it; each is asked again in the same round (#1018). */
  movedReviews?: number;
  /** The branch moved during a review and is waited on to hold still before the reviewer reads it again (#1018). */
  headWait?: { reviewed: string; head: string; stillSince: string; since: string } | null;
  /** The passed review whose small findings went to the author before the merge. */
  mendedRound?: number;
  /** Somebody wrote to the author meanwhile: its silence no longer sends the reviewed commit on. */
  personSpoke?: boolean;
  /** The issue opened for the small findings the merge left open. */
  followUp?: { identifier: string; url: string; findings: number } | null;
  verdict?: PipelineVerdict | null;
  /** Author-reported local failures, pinned to commits until explicitly passed. */
  failedLocalChecks?: string[];
  localCheck?: { head: string; command: string } | null;
  checkingLocally?: boolean;
  securityAreas: string[];
  /** When its current wait on GitHub began. */
  waitingSince?: string | null;
  /** The checks the merge waits on or stopped on, as last read; absent when it is neither or they could not be read (#881). */
  checks?: PipelineChecks | null;
  merged?: { commit: string; at: string; by: "pipeline" | "person" | "elsewhere" } | null;
  /** The pull requests of this branch merged before `pr`, the oldest first: the run went on with another one. Everything else here is about `pr`. */
  earlier?: EarlierPullRequest[];
  /** Conversations told the pipeline ended while in a turn; each one's agent is stopped when that turn ends. */
  releasing?: PipelineSessionRef[];
  /** Intake triage classification for this issue, when known. */
  issueKind?: IssueKind | null;
  /** Structured reproduction captured before editing production code for a bug issue. */
  reproduction?: ReproductionRecord | null;
  /** Structured short feature plan waiting for or approved by a person. */
  plan?: FeaturePlan | null;
  /** Summary recorded when a question issue is answered directly without a branch. */
  answerSummary?: string | null;
  /** Run answers a question directly without opening a branch or pull request. */
  noBranch?: boolean;
  events: PipelineEvent[];
  created: string;
  modified: string;
}

/** A pull request the run carried to its merge before its branch went on with another one. */
export interface EarlierPullRequest {
  pr: NonNullable<IssuePipeline["pr"]>;
  merged: NonNullable<IssuePipeline["merged"]>;
  rounds: number;
  verdict?: PipelineVerdict | null;
  summary?: string | null;
  followUp?: IssuePipeline["followUp"];
  /** What Auto would have done with it, for a run in Trial. */
  trialDecisions?: PipelineTrialDecision[];
}

/** The checks on a pull request's head while its merge waits on them, or after one failed or they ran out of time. */
export interface PipelineChecks {
  /** The commit they ran on. */
  commit: string;
  /** Every check GitHub reported on it; a required one not reported yet is `expected`. */
  checks: PrCheck[];
  /** The names the merge waits on. The rest are optional and never hold it. */
  required: string[];
  /** When the wait on them began, and when it ended: absent while it goes on. */
  since?: string | null;
  until?: string | null;
  /** How long it waits before stopping for a person. */
  limitMinutes: number;
}

/**
 * A cloud workspace's pipeline as this desktop shows it: under the cloud
 * project its workspace belongs to (`projectPath` is that project's key, and
 * the sessions it names are cloud session keys).
 */
export interface CloudPipelinePlace {
  orgId: string;
  workspaceId: string;
  /** The cloud project's key, `cloud:<orgId>:<identity>`. */
  projectKey: string;
  /** The project's repository, `owner/name`: a pull request anywhere else is never merged. Null for a project without one. */
  repository: string | null;
  /** When the runtime last said this, in ms. */
  readAt: number;
}

/** How merging a cloud workspace's pull request from this computer ended. */
export type CloudMerge =
  | { outcome: "merged"; commit: string }
  /** GitHub took it into a merge queue. */
  | { outcome: "accepted"; commit: string }
  /** Someone merged it already. */
  | { outcome: "alreadyMerged"; commit: string }
  | { outcome: "notMerged"; reason: string };

/** What a person can do to a pipeline from the issue page. */
/** What a person does about a stopped or running CI fix; stopping is anyone's. Never sent to a cloud workspace. */
export type CiFixAction = "allowCiFix" | "approveCiFix" | "pushCiFix" | "stopCiFix";
export type PipelineAction = "stop" | "resume" | "advance" | "review" | "merge" | "refresh" | "restartResolve" | "leaveTrial" | "approvePlan" | "requestPlanChanges";

export interface StartedIssuePipeline {
  pipeline: IssuePipeline;
  /** Added to the author's prompt: how the work is handed over. Null where the tab has it, or has no part in the run. */
  authorBrief: string | null;
}

/** Fixed once before the merge, written into an issue after it, or left in the review. */
export type SmallFindings = "mend" | "ticket" | "leave";

/** A project's issue pipeline; stored with the project by the Rust side. */
export interface IssuePipelineSettings {
  enabled: boolean;
  /**
   * The project's own choice for what "Merge when green" starts at in every
   * new session. Absent until one is made: then a session started from an
   * issue starts with it on and any other with it off (`pipelineLaunchDefaults`).
   */
  autoMerge?: boolean;
  /** The project is in Trial; `autoMerge` is then stored off, so a build that does not know Trial never merges. Only leaving Trial clears it. */
  trial?: boolean;
  /** Which new sessions start in Trial; absent or unknown is "issues". */
  trialSessions?: string;
  /** The same for "Resolve conflicts automatically". */
  resolveConflicts?: boolean;
  /** Sending failed checks to the author without being asked. Absent where the engine cannot (`canFixChecks`). */
  fixChecks?: { enabled: boolean; maxRounds: number; rerunFirst: boolean };
  /** What becomes of findings too small to hold a merge. Absent where the engine cannot (`canChooseSmallFindings`). */
  smallFindings?: SmallFindings;
  maxResolutions?: number;
  /** A person merges whatever the switch says. */
  requirePerson: boolean;
  maxRounds: number;
  mergeMethod: "merge" | "squash" | "rebase";
  protected: { migrations: boolean; deploy: boolean; security: boolean; paths: string[] };
  /** Checks that never hold a merge, by a part of their name. */
  ignoredChecks: string[];
  /** Explicit opt-in for repositories without CI; does not bypass reported validation. */
  allowNoCi?: boolean;
  localCheckCommand?: string | null;
  localChecksOnly?: boolean;
  /** The model the reviewer runs on; absent, the author's own. Used when the author's agent offers it. */
  reviewerModel?: string | null;
  /** The reviewer's effort; absent, the author's with the author's model, the model's default with a reviewer model. */
  reviewerEffort?: string | null;
  /** For bug issues: require reproducing the bug before editing production code. */
  reproduceBugsFirst?: boolean;
  /** For feature issues: pause for human plan approval before branching or editing code. */
  approveFeaturePlans?: boolean;
  /** For question issues: answer directly without starting a branch or pull request. */
  answerQuestionsWithoutBranch?: boolean;
}
