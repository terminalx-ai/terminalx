/**
 * Phase 2 Phone RPC Wire Contract Types (PRO-634, PRO-635, PRO-636, PRO-637).
 *
 * Strictly aligned 1:1 with `src-tauri/src/phone/rpc.rs` (`camelCase` and
 * `deny_unknown_fields` on every request payload). No raw host absolute paths
 * are ever sent or returned.
 */

export type Phase2RpcErrorCode =
  | "invalid_params"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "too_large"
  | "path_forbidden"
  | "backpressure"
  | "unsupported"
  | "unavailable"
  | "internal";

export type RpcMutationResult<T> =
  | { ok: true; value: T }
  | { ok: false; message: string; code?: string };

// ---------------------------------------------------------------------------
// PRO-634 — PRs, CI checks & Git Sync (`gitNetworkPr: 1`)
// ---------------------------------------------------------------------------

export type PrForgeKind = "github" | "gitlab" | "none";
export type PrMergeStrategy = "merge" | "squash" | "rebase";

export interface PrMergeMethods {
  default: string | null;
  merge: boolean;
  squash: boolean;
  rebase: boolean;
}

export interface PrCheck {
  name: string;
  state: string;
  url: string | null;
  actions?: { runId: number; jobId: number | null };
  startedAt?: string;
  completedAt?: string;
  summary?: string;
}

export interface PullRequest {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED" | string;
  isDraft: boolean;
  base: string;
  head: string;
  additions: number;
  deletions: number;
  mergeable: string;
  mergeState: string;
  mergeBlockedBy?: string;
  headSha: string;
  mergeQueueEnabled: boolean | null;
  mergeQueueEntry: { position: number; state: string } | null;
  autoMergeEnabled: boolean;
  requiredChecks: string[] | null;
  deployments: PrCheck[];
  detailsError: string | null;
  reviewDecision: string | null;
  checks: PrCheck[];
  body: string;
  author: string;
  headRepository?: string;
  mergeMethods?: PrMergeMethods;
}

export interface PrInfoParams {
  sessionId: string;
  number?: number;
  url?: string;
}

export interface PrInfoResult {
  sessionId: string;
  forge: PrForgeKind;
  branch: string | null;
  pr: PullRequest | null;
  prs: PullRequest[];
}

export interface PrChecksSummary {
  total: number;
  passed: number;
  failed: number;
  pending: number;
  skipped: number;
}

export interface PrChecksParams {
  sessionId: string;
  number?: number;
  url?: string;
}

export interface PrChecksResult {
  sessionId: string;
  prNumber: number;
  prUrl: string;
  headSha: string;
  checks: PrCheck[];
  deployments: PrCheck[];
  requiredChecks: string[] | null;
  summary: PrChecksSummary;
}

export interface PrCheckLogParams {
  sessionId: string;
  prUrl: string;
  checkUrl?: string;
  failedOnly?: boolean;
  offsetLines?: number;
  maxLines?: number;
  tailLines?: number;
  stripAnsi?: boolean;
}

export interface PrCheckLogResult {
  text: string;
  lines: string[];
  offsetLines: number;
  returnedLines: number;
  totalLines: number;
  nextOffset: number | null;
  truncated: boolean;
  upstreamTruncated: boolean;
}

export interface PrReviewer {
  login: string;
  kind: string;
  state: string;
  requested: boolean;
  name?: string;
  at?: string;
}

export interface PrActivityItem {
  id: string;
  kind: string;
  author: string;
  body: string;
  at: string;
  url: string | null;
  state: string | null;
  before: string | null;
  after: string | null;
}

export interface PrMergedInfo {
  at: string | null;
  by: string | null;
  commit: string | null;
  mergeCommit: boolean;
  branchDeleted: boolean;
}

export interface PrConversation {
  url: string;
  title: string;
  body: string;
  state: string;
  author: string;
  viewer: string;
  canEdit: boolean;
  reviewers: PrReviewer[];
  unresolvedThreads: number;
  activity: PrActivityItem[];
  base: string;
  commits: number | null;
  merged: PrMergedInfo | null;
  mergeMethods: PrMergeMethods | null;
}

export interface PrConversationParams {
  sessionId: string;
  prUrl: string;
}

export interface PrConversationResult {
  sessionId: string;
  conversation: PrConversation;
}

export interface PrReviewThreadComment {
  id: string;
  author: { login: string; name?: string } | null;
  body: string;
  url: string;
  createdAt: string;
  diffHunk: string;
}

export interface PrReviewThread {
  id: string;
  path: string;
  line: number | null;
  originalLine: number | null;
  startLine: number | null;
  originalStartLine: number | null;
  diffSide: "LEFT" | "RIGHT";
  startDiffSide: "LEFT" | "RIGHT" | null;
  isOutdated: boolean;
  isResolved: boolean;
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
  viewerCanReply: boolean;
  comments: PrReviewThreadComment[];
}

export interface PrReviewThreadsParams {
  sessionId: string;
  prUrl: string;
  unresolvedOnly?: boolean;
}

export interface PrReviewThreadsResult {
  sessionId: string;
  url: string;
  headOid: string;
  baseOid: string;
  unresolvedCount: number;
  threads: PrReviewThread[];
}

export interface GithubPrStackItem {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  base: string;
  head: string;
  headSha: string;
  isCurrent: boolean;
  blockedBy?: number;
  needsRebase: boolean;
  retargetedTo?: string;
  position: number;
}

export interface GithubPrStack {
  rootBase: string;
  items: GithubPrStackItem[];
  openCount: number;
  currentNumber: number;
  nextOpenNumber?: number;
  source: string;
}

export interface GraphiteStackBranch {
  name: string;
  parent: string;
  needsRestack: boolean;
  isCurrent: boolean;
  prNumber?: number;
}

export type GraphiteStackState =
  | { status: "disabled" }
  | { status: "missing_cli"; installCommand: string; instructions: string }
  | { status: "not_stacked" }
  | {
      status: "ready";
      stack: {
        rootBase: string;
        currentBranch: string;
        currentParent: string;
        branches: GraphiteStackBranch[];
        stackUrl?: string;
      };
    };

export interface PrStackParams {
  sessionId: string;
  number?: number;
}

export interface PrStackResult {
  sessionId: string;
  github: GithubPrStack | null;
  graphite: GraphiteStackState;
}

export interface GitConflictBlock {
  index: number;
  ours: string;
  base: string | null;
  theirs: string;
  oursLabel: string;
  theirsLabel: string;
  startLine: number;
  endLine: number;
}

export interface GitMergeSummary {
  head: string;
  mergeHead: string;
  names: string[];
  incoming: number;
  conflicted: string[];
  changedHere: string[];
  fromBase: string[];
  branch: string | null;
  conflictCounts: Record<string, number>;
}

export interface GitConflictFile {
  path: string;
  version: string;
  binary: boolean;
  blocks: GitConflictBlock[];
}

export interface GitConflictsParams {
  sessionId?: string;
  repo?: string;
  path?: string;
}

export interface GitConflictsResult {
  repo: string;
  operation: string | null;
  merge: GitMergeSummary | null;
  conflictFile: GitConflictFile | null;
}

export interface PrCreateParams {
  sessionId: string;
  title: string;
  body?: string;
  base?: string;
  draft?: boolean;
}

export interface PrCreateResult {
  sessionId: string;
  url: string;
  number: number | null;
  draft: boolean;
}

export interface PrMarkReadyParams {
  sessionId: string;
  number: number;
  url?: string;
}

export interface PrMarkReadyResult {
  sessionId: string;
  number: number;
  ready: true;
}

export interface PrMergeParams {
  sessionId: string;
  number: number;
  strategy: PrMergeStrategy;
  url?: string;
  headSha?: string;
}

export interface PrMergeResult {
  sessionId: string;
  number: number;
  strategy: PrMergeStrategy;
  merged: true;
}

export interface PrCommentParams {
  sessionId: string;
  number: number;
  body: string;
}

export interface PrCommentResult {
  sessionId: string;
  number: number;
  url: string;
}

export interface PrReplyThreadParams {
  sessionId: string;
  prUrl: string;
  threadId: string;
  body: string;
  resolve?: boolean;
}

export interface PrReplyThreadResult {
  sessionId: string;
  prUrl: string;
  threadId: string;
  replied: true;
  resolved: boolean | null;
}

export interface PrSetAutopilotParams {
  sessionId: string;
  number: number;
  enable: boolean;
  method?: PrMergeStrategy;
  url?: string;
}

export interface PrSetAutopilotResult {
  sessionId: string;
  number: number;
  enabled: boolean;
  method: string | null;
}

export interface GitPushParams {
  sessionId?: string;
  repo?: string;
  branch?: string;
  head?: string;
  setUpstream?: boolean;
  force?: boolean;
  forceWithLease?: boolean;
}

export interface GitPushResult {
  repo: string;
  branch: string;
  head: string;
  pushed: boolean;
  reconciled: boolean;
}

export interface GitPullParams {
  sessionId?: string;
  repo?: string;
  rebase?: boolean;
}

export interface GitPullResult {
  repo: string;
  output: string;
  head: string | null;
}

export interface GitFetchParams {
  sessionId?: string;
  repo?: string;
  prune?: boolean;
}

export interface GitFetchResult {
  repo: string;
  ahead: number;
  behind: number;
}

export interface GitCheckoutParams {
  sessionId?: string;
  repo?: string;
  branch: string;
  create?: boolean;
  from?: string;
}

export interface GitCheckoutResult {
  repo: string;
  branch: string;
}

export interface GitRenameBranchParams {
  sessionId?: string;
  repo?: string;
  oldName?: string;
  newName: string;
}

export interface GitRenameBranchResult {
  repo: string;
  oldName: string;
  newName: string;
}

export interface GitDiscardParams {
  sessionId?: string;
  repo?: string;
  paths?: string[];
  includeUntracked?: boolean;
}

export interface GitDiscardResult {
  repo: string;
  discarded: string[];
  all: boolean;
}

export interface GitAbortMergeParams {
  sessionId?: string;
  repo?: string;
  head?: string;
  mergeHead?: string;
}

export interface GitAbortMergeResult {
  repo: string;
  aborted: string;
}

// ---------------------------------------------------------------------------
// PRO-635 — Inline Diff Comments, Reviewed Files (`diffReview: 1`) & Scoped FS Writes (`fsWrite: 1`)
// ---------------------------------------------------------------------------

export type ReviewCommentSide = "before" | "after";

export interface ReviewCommentAuthor {
  kind: "user" | "agent" | "github";
  sessionId?: string;
  tabId?: string;
  name?: string;
  login?: string;
}

export interface ReviewComment {
  id: string;
  revision: number;
  path: string;
  side: ReviewCommentSide;
  startLine: number;
  endLine: number;
  lineText: string;
  base?: string;
  originalPath?: string;
  contextBefore: string[];
  contextAfter: string[];
  textHash: string;
  anchorHash: string;
  author: ReviewCommentAuthor;
  createdAt: string;
  note: string;
  sent: boolean;
  outdated: boolean;
}

export interface ReviewedFileEntry {
  path: string;
  reviewed: boolean;
  reviewedAt: string;
  fingerprint?: string;
}

export interface ReviewListCommentsParams {
  sessionId: string;
  path?: string;
  includeSent?: boolean;
}

export interface ReviewListCommentsResult {
  sessionId: string;
  comments: ReviewComment[];
  pendingCount: number;
}

export interface ReviewReviewedFilesParams {
  sessionId: string;
}

export interface ReviewReviewedFilesResult {
  sessionId: string;
  files: ReviewedFileEntry[];
}

export interface ReviewAddCommentParams {
  sessionId: string;
  path: string;
  side: ReviewCommentSide;
  startLine: number;
  endLine: number;
  lineText: string;
  note: string;
  base?: string;
  originalPath?: string;
  contextBefore?: string[];
  contextAfter?: string[];
}

export interface ReviewUpdateCommentParams {
  sessionId: string;
  id: string;
  revision: number;
  note: string;
}

export interface ReviewMutateCommentResult {
  sessionId: string;
  comment: ReviewComment;
  comments: ReviewComment[];
  pendingCount: number;
}

export interface ReviewDeleteCommentParams {
  sessionId: string;
  id: string;
  revision: number;
}

export interface ReviewDeleteCommentResult {
  sessionId: string;
  deletedId: string;
  comments: ReviewComment[];
  pendingCount: number;
}

export interface ReviewSetFileReviewedParams {
  sessionId: string;
  path: string;
  reviewed: boolean;
  fingerprint?: string;
}

export interface ReviewSetFileReviewedResult {
  sessionId: string;
  path: string;
  reviewed: boolean;
  files: ReviewedFileEntry[];
}

export interface ReviewSubmitToAgentParams {
  sessionId: string;
  tabId: string;
  commentIds?: string[];
  preamble?: string;
}

export interface ReviewSubmitToAgentResult {
  sessionId: string;
  tabId: string;
  submittedCount: number;
  submittedIds: string[];
  queued: boolean;
  comments: ReviewComment[];
  pendingCount: number;
}

/** Max inline payload accepted by Rust `fs.write` (384 KiB). */
export const MAX_FS_WRITE_BYTES = 384 * 1024;

export interface FsWriteParams {
  sessionId?: string;
  path: string;
  text?: string;
  dataB64?: string;
  /** Pass `null` to require that the file does not already exist. Stale mtime returns `code: "conflict"`. */
  expectedMtimeMs?: number | null;
  expectedEtag?: string | null;
  createParents?: boolean;
}

export interface FsWriteResult {
  path: string;
  etag: string;
  size: number;
  mtimeMs: number | null;
  version: string | null;
}

export interface FsMkdirParams {
  sessionId?: string;
  path: string;
  recursive?: boolean;
}

export interface FsMkdirResult {
  path: string;
  created: boolean;
}

export interface FsRenameParams {
  sessionId?: string;
  from: string;
  to: string;
}

export interface FsRenameResult {
  from: string;
  to: string;
}

export interface FsDeleteParams {
  sessionId?: string;
  path: string;
  recursive?: boolean;
}

export interface FsDeleteResult {
  path: string;
  deleted: true;
}

// ---------------------------------------------------------------------------
// PRO-636 — Multi-Tracker Issues & Issue Pipeline (`issuesPipeline: 1`)
// ---------------------------------------------------------------------------

export type IssueProvider = "github" | "linear" | "jira";

export interface NewSessionIssueRef {
  provider: IssueProvider;
  id: string;
  identifier: string;
  title: string;
  url: string;
}

export interface IssueLabel {
  id?: string;
  name: string;
  color: string;
}

export interface IssueAssignee {
  name: string;
  avatarUrl?: string;
}

export interface IssueUser {
  id: string;
  name: string;
  login?: string;
  avatarUrl?: string;
}

export interface IssueTeam {
  id: string;
  key: string;
  name: string;
}

export interface IssueCapabilities {
  workflowStates: boolean;
  closeReasons: boolean;
  priority: boolean;
  multiAssignee: boolean;
  maxAssignees: number;
  readOnly?: boolean;
}

export interface Issue {
  provider: IssueProvider | string;
  id: string;
  nodeId?: string;
  identifier: string;
  number: number;
  title: string;
  url: string;
  state: string;
  stateType: string;
  workflowStateType?: string;
  labels: IssueLabel[];
  assignee?: IssueAssignee;
  assignees: IssueUser[];
  updatedAt: string;
  body?: string;
  team?: IssueTeam;
  priorityName?: string;
}

export interface IssueDetails extends Issue {
  description: string;
  stateId?: string;
  stateColor?: string;
  closeReason?: "completed" | "not_planned";
  priority?: number;
  author?: IssueUser;
  createdAt: string;
  repo?: string;
  capabilities: IssueCapabilities;
  /** Optional proposed implementation plan awaiting approval (`Plan needs you`). */
  plan?: import("./plan-approval").PipelinePlanWire | null;
}

export interface IssueComment {
  id: string;
  author?: IssueUser;
  body: string;
  createdAt: string;
  editedAt?: string;
  url?: string;
  viewerCanEdit: boolean;
  viewerCanDelete: boolean;
}

export type IssueAssigneeFilter =
  | { kind: "me" }
  | { kind: "unassigned" }
  | { kind: "person"; id: string };

export interface IssuesListParams {
  provider: IssueProvider;
  projectId?: string;
  sessionId?: string;
  state?: string;
  search?: string;
  assignedToMe?: boolean;
  assignee?: IssueAssigneeFilter;
  labels?: string[];
  teamId?: string;
  jiraProjectKey?: string;
  sort?: string;
}

export interface IssuesListResult {
  provider: IssueProvider;
  issues: Issue[];
  capabilities: IssueCapabilities;
}

export interface IssuesGetParams {
  provider: IssueProvider;
  id: string;
  projectId?: string;
  sessionId?: string;
}

export interface IssuesGetResult {
  issue: IssueDetails;
}

export interface IssuesCommentsParams {
  provider: IssueProvider;
  id: string;
  cursor?: string;
  projectId?: string;
  sessionId?: string;
}

export interface IssuesCommentsResult {
  comments: IssueComment[];
  nextCursor: string | null;
}

export interface WorkClaim {
  sessionId: string | null;
  issue: { provider: string; id: string; identifier: string };
  title: string;
  branch: string | null;
  state: "working" | "waiting" | "idle" | "pull_request";
  isLocal: boolean;
  cloud: boolean;
  personName: string;
  isYou: boolean;
  deviceLabel: string | null;
  idleSeconds: number;
}

export interface IssuesClaimsParams {
  provider: IssueProvider;
  projectId?: string;
  sessionId?: string;
  issueUrls?: string[];
}

export interface IssuesClaimsResult {
  provider: IssueProvider;
  available: boolean;
  reason: string | null;
  now: number;
  claims: WorkClaim[];
}

export interface IssuesCreateParams {
  provider: IssueProvider;
  projectId?: string;
  sessionId?: string;
  title: string;
  description?: string;
  teamId?: string;
  assignees?: string[];
  labels?: string[];
  stateId?: string;
  priority?: number;
}

export type IssueUpdateState =
  | { kind: "workflow_state"; stateId: string }
  | { kind: "close"; reason: "completed" | "not_planned" }
  | { kind: "reopen" };

export interface IssuesUpdateParams {
  provider: IssueProvider;
  id: string;
  projectId?: string;
  sessionId?: string;
  title?: string;
  description?: string;
  expectedUpdatedAt?: string;
  expectedDescription?: string;
  state?: IssueUpdateState;
  assignees?: string[];
  labels?: string[];
  priority?: number;
}

export interface IssuesCommentParams {
  provider: IssueProvider;
  id: string;
  body: string;
  projectId?: string;
  sessionId?: string;
}

export interface IssuesCommentResult {
  comment: IssueComment;
}

export interface IssuesCommentEditParams {
  provider: IssueProvider;
  id: string;
  commentId: string;
  body: string;
  projectId?: string;
  sessionId?: string;
}

export interface IssuesCommentDeleteParams {
  provider: IssueProvider;
  id: string;
  commentId: string;
  projectId?: string;
  sessionId?: string;
}

export interface IssuesCommentDeleteResult {
  deleted: boolean;
}

export interface IssueWorkflowState {
  id: string;
  name: string;
  type: string;
  color: string;
  position: number;
}

export interface IssueLabelOption {
  id: string;
  name: string;
  color: string;
  description?: string | null;
  group?: string | null;
  groupId?: string | null;
  isGroup: boolean;
}

export interface IssuePriorityOption {
  value: number;
  label: string;
}

export interface IssueOptions {
  provider: IssueProvider;
  states: IssueWorkflowState[];
  closeReasons: ("completed" | "not_planned")[];
  members: IssueUser[];
  labels: IssueLabelOption[];
  priorities: IssuePriorityOption[];
  capabilities: IssueCapabilities;
}

export interface IssuesOptionsParams {
  provider: IssueProvider;
  id?: string;
  teamId?: string;
  refresh?: boolean;
  projectId?: string;
  sessionId?: string;
}

export interface IssuesOptionsResult {
  options: IssueOptions;
}

export interface IssueProject {
  id: string;
  key: string;
  name: string;
}

export interface IssuesProjectsParams {
  provider: IssueProvider;
}

export interface IssuesProjectsResult {
  provider: IssueProvider;
  projects: IssueProject[];
}

export type PipelineStage = "reproduce" | "plan" | "work" | "pullRequest" | "review" | "address" | "resolve" | "merge";
export type PipelineState = "working" | "waiting" | "readyToMerge" | "needsYou" | "planNeedsYou" | "merged" | "answered" | "stopped";

export interface PipelineSessionRef {
  sessionId: string;
  tabId: string;
}

export interface PipelinePrLink {
  number: number;
  url: string;
  base: string;
}

export interface PipelineEvent {
  at: string;
  stage: PipelineStage;
  kind: string;
  message: string;
  commit?: string;
  url?: string;
  sessionId?: string;
  actor?: { kind: string; sessionId?: string | null; tabId?: string | null };
}

export interface PipelineChecks {
  commit: string;
  checks: PrCheck[];
  required: string[];
  since?: string;
  until?: string;
  limitMinutes: number;
}

export interface SanitizedPipeline {
  id: string;
  projectId: string;
  issue?: NewSessionIssueRef;
  branch: string;
  author: PipelineSessionRef;
  reviewer?: PipelineSessionRef;
  autoMerge: boolean;
  /** The record of a run that is in Trial, or was until `leftAt`: `inTrial` says which. */
  trial?: { decisions?: { commit: string; at: string; would: string; reason?: { kind: string; text: string } | null; outcome?: string | null }[]; leftAt?: string | null } | null;
  resolveConflicts: boolean;
  resolutions: number;
  resolver?: PipelineSessionRef;
  cloud?: boolean;
  stopped: boolean;
  stage: PipelineStage;
  state: PipelineState;
  reason?: string;
  note?: string;
  pr?: PipelinePrLink;
  round: number;
  maxRounds: number;
  reviewCommit?: string;
  reviewRequestedAt?: string;
  summary?: string;
  checks?: PipelineChecks;
  merged?: { commit: string; at: string; by: "pipeline" | "person" | "elsewhere" };
  /** The pull requests of this branch merged before `pr`: the run went on with another one. */
  earlier?: { pr: PipelinePrLink; merged: { commit: string; at: string; by: "pipeline" | "person" | "elsewhere" }; rounds: number }[];
  /** Optional issue classification (`bug`, `feature`, `question`, `chore`). */
  issueKind?: "bug" | "feature" | "question" | "chore" | string | null;
  /** Optional bug reproduction record captured before editing production code. */
  reproduction?: { reproLocation: string; reproSummary: string; reproOutput: string } | null;
  /** Optional proposed implementation plan when the pipeline pauses at `Plan needs you`. */
  plan?: import("./plan-approval").PipelinePlanWire | null;
  /** Optional summary for question issues answered without creating a branch. */
  answerSummary?: string | null;
  events: PipelineEvent[];
  created: string;
  modified: string;
}

export interface IssuePipelineSettings {
  enabled: boolean;
  autoMerge?: boolean;
  /** The project is in Trial: what it starts stops at Ready to merge. */
  trial?: boolean;
  resolveConflicts?: boolean;
  maxResolutions: number;
  requirePerson: boolean;
  maxRounds: number;
  mergeMethod: PrMergeStrategy | string;
}

export interface PipelineStatusParams {
  sessionId?: string;
  pipelineId?: string;
  projectId?: string;
}

export interface PipelineStatusResult {
  pipeline: SanitizedPipeline | null;
  pipelines: SanitizedPipeline[];
  settings: IssuePipelineSettings | null;
}

export interface PipelineStartParams {
  sessionId: string;
  tabId: string;
  autoMerge?: boolean;
  resolveConflicts?: boolean;
  adoptPr?: boolean;
}

export interface PipelineStartResult {
  pipeline: SanitizedPipeline;
  authorBrief: string;
}

export interface PipelineControlResult {
  pipeline: SanitizedPipeline;
}

export interface PipelineCancelResult {
  pipeline: SanitizedPipeline;
  cancelled: true;
}

export interface PipelineConfigureParams {
  pipelineId?: string;
  projectId?: string;
  autoMerge?: boolean;
  resolveConflicts?: boolean;
  enabled?: boolean;
  requirePerson?: boolean;
  maxRounds?: number;
  maxResolutions?: number;
  mergeMethod?: PrMergeStrategy;
}

export interface PipelineConfigureResult {
  pipeline: SanitizedPipeline | null;
  settings: IssuePipelineSettings | null;
}

export interface PipelineRequestPlanChangesParams {
  pipelineId: string;
  feedback: string;
}

// ---------------------------------------------------------------------------
// PRO-637 — SSH Fleet & Workspace Transfer (`multiMachineTransfer: 1`)
// ---------------------------------------------------------------------------

export type FleetOs = "macos" | "linux" | "windows";
export type FleetRoute = "auto" | "direct" | "relay";

export interface SshFleetMachine {
  machineId: string;
  name: string;
  os: FleetOs;
  version: string;
  route: FleetRoute;
  lastRoute: "direct" | "relay" | null;
  lastSeenAt: number | null;
  hasSsh: boolean;
  sshTarget: string | null;
  sshPort: number | null;
  tunnelActive: boolean;
  tunnelHealthy: boolean;
}

export interface SshFleetTunnel {
  tunnelId: string;
  target: string;
  remotePort: number;
  alive: boolean;
  healthy: boolean;
  latencyMs: number;
}

export interface SshDiscoveredHost {
  alias: string;
  hostName: string;
  user: string | null;
  port: number;
  hasIdentityFile: boolean;
  proxyJump: string | null;
}

export interface SshFleetListParams {
  includeDiscovered?: boolean;
}

export interface SshFleetListResult {
  pairedMachines: SshFleetMachine[];
  tunnels: SshFleetTunnel[];
  discoveredHosts: SshDiscoveredHost[];
}

export interface TransferTarget {
  id: string;
  kind: "machine" | "ssh_machine";
  name: string;
  os: FleetOs;
  available: boolean;
  route: FleetRoute;
  sshTarget: string | null;
  lastSeenAt: number | null;
}

export interface TransferTargetsParams {
  sessionId?: string;
}

export interface TransferTargetsResult {
  sessionId: string | null;
  sourceProjectName: string | null;
  sourceBranch: string | null;
  targets: TransferTarget[];
}

export type TransferJobState =
  | "queued"
  | "packing"
  | "transferring"
  | "applying"
  | "completed"
  | "cancelled"
  | "failed";

export interface TransferJobStatus {
  transferId: string;
  sessionId: string;
  targetId: string;
  targetName: string;
  projectName: string;
  branch: string | null;
  kind: "gitBundle" | "folderArchive" | null;
  state: TransferJobState;
  bytesTransferred: number;
  totalBytes: number;
  percent: number;
  includeConversation: boolean;
  message: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TransferStatusParams {
  transferId?: string;
  sessionId?: string;
}

export interface TransferStatusResult {
  transfer: TransferJobStatus | null;
  transfers: TransferJobStatus[];
}

export interface TransferStartParams {
  sessionId: string;
  targetId: string;
  includeUncommitted?: boolean;
  includeConversation?: boolean;
  createWorktree?: boolean;
  branch?: string;
}

export interface TransferStartResult {
  transfer: TransferJobStatus;
}

export interface TransferCancelParams {
  transferId: string;
}

export interface TransferCancelResult {
  transferId: string;
  cancelled: boolean;
  transfer: TransferJobStatus | null;
}
