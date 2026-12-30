/**
 * Phase 3 Phone RPC Wire Contract Types (PRO-638, PRO-639, PRO-640).
 *
 * Strictly aligned 1:1 with `src-tauri/src/phone/phase3_*.rs` (`camelCase` and
 * `deny_unknown_fields` on every request payload). Raw host filesystem paths and
 * chat-app/API secrets are never sent or returned.
 */
import type {
  Bot,
  BotAccess,
  BotAsker,
  BotPatch,
  BotRoleTemplate,
  BotRunsOn,
} from "../../../src/types/bots";
import type { BotItem } from "../../../src/types/botItems";
import type { BotChange, BotRoleVersion } from "../../../src/types/botMemory";
import type { Handoff, UndeliveredMessage } from "../../../src/types/botHandoffs";
import type {
  ChatAppCode,
  ChatAppMadeCode,
  ChatAppMessage,
  ChatAppService,
  ChatAppState,
} from "../../../src/types/botChatApps";
import type {
  Run,
  RunPiece,
  RunState,
  RunWaiting,
} from "../../../src/types/orchestration";

export type {
  Bot,
  BotAccess,
  BotAsker,
  BotChange,
  BotItem,
  BotPatch,
  BotRoleTemplate,
  BotRoleVersion,
  BotRunsOn,
  ChatAppCode,
  ChatAppMadeCode,
  ChatAppMessage,
  ChatAppService,
  ChatAppState,
  Handoff as BotHandoff,
  RunPiece,
  RunState,
  RunWaiting,
  UndeliveredMessage as UndeliveredHandoffMessage,
};

// ---------------------------------------------------------------------------
// Self-contained Automation, Duty & Suggestion Wire Types (no desktop `@/` alias)
// ---------------------------------------------------------------------------

export type ScheduleKind = "preset" | "cron" | "once";
export type SchedulePreset = "hourly" | "daily" | "weekdays" | "weekly";

export interface AutomationSchedule {
  kind: ScheduleKind;
  preset?: SchedulePreset;
  cron?: string;
  hour?: number;
  minute?: number;
  weekdays: string[];
  timezone: string;
  dtstart: string;
}

export type AutomationWorkspace = "newWorktree" | "session";

export interface AutomationPrecheck {
  command: string;
  timeoutSeconds: number;
}

export interface AutomationFailureReport {
  comment: boolean;
  addLabels: string[];
}

export interface AutomationIssueReport {
  comment: boolean;
  addLabels: string[];
  removeLabels: string[];
  openPr: boolean;
  onFailure: AutomationFailureReport;
}

export interface AutomationIssueTrigger {
  provider: "github";
  repo: string;
  query: string;
  pollIntervalMinutes: number;
  maxRunsPerTick: number;
  runOnExisting: boolean;
  report: AutomationIssueReport;
  maxRunsPerDay?: number;
}

export type IssueEvent = "created" | "updated" | "deleted";

export type PullRequestEvent =
  | "opened"
  | "pushed"
  | "updated"
  | "closed"
  | "reviewRequested"
  | "checkFailed";

export interface LinearIssueReport {
  comment: boolean;
  moveToStateId?: string | null;
  moveToStateName?: string | null;
  commentOnFailure: boolean;
}

export interface LinearIssueSource {
  kind: "linearIssue";
  teamId: string;
  teamName?: string | null;
  state?: string | null;
  labels: string[];
  assignee?: string | null;
  text?: string | null;
  events?: IssueEvent[];
  report: LinearIssueReport;
}

export interface GithubIssueSource {
  kind: "githubIssue";
  repo: string;
  events?: IssueEvent[];
  state?: string | null;
  labels: string[];
  assignee?: string | null;
  query?: string | null;
}

export interface JiraIssueSource {
  kind: "jiraIssue";
  projectKey: string;
  events?: IssueEvent[];
  state?: string | null;
  labels: string[];
  assignee?: string | null;
  text?: string | null;
  jql?: string | null;
}

export interface PullRequestSource {
  kind: "githubPullRequest";
  repo: string;
  events: PullRequestEvent[];
  base?: string | null;
  author?: string | null;
  labels: string[];
  draft?: boolean | null;
  fromForks?: boolean;
}

export type AutomationEventSource =
  | LinearIssueSource
  | PullRequestSource
  | GithubIssueSource
  | JiraIssueSource;

export interface AutomationEventTrigger {
  source: AutomationEventSource;
  pollIntervalMinutes: number;
  maxRunsPerTick: number;
  maxRunsPerDay?: number;
}

export type AutomationRunStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "timedOut"
  | "skippedPrecheck"
  | "skippedMissed"
  | "skippedUnavailable";

export type AutomationTrigger =
  | "scheduled"
  | "manual"
  | "issue"
  | "linearIssue"
  | "jiraIssue"
  | "pullRequest";

export interface AutomationRunPullRequest {
  number: number;
  title: string;
  url: string;
  head: string;
  headSha: string;
  base: string;
  event: PullRequestEvent;
}

export interface AutomationUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheTokens?: number | null;
  model: string;
}

export interface AutomationPrecheckResult {
  exitCode?: number | null;
  stdoutTail: string;
  stderrTail: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

export interface AutomationIssueRef {
  provider: string;
  id: string;
  identifier: string;
  title: string;
  url: string;
}

export interface AutomationReported {
  comment?: string | null;
  labels?: string[];
  prUrl?: string | null;
}

export interface DutyRunReport {
  reportedTo?: string;
  nothingNew?: boolean;
  urgent?: boolean;
  quiet?: boolean;
  notified?: boolean;
  note?: string | null;
}

export interface AutomationRun {
  runId: string;
  runNumber: number;
  automationId: string;
  trigger: AutomationTrigger;
  scheduledFor?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  status: AutomationRunStatus;
  sessionId?: string | null;
  tabId?: string | null;
  worktreeName?: string | null;
  issue?: AutomationIssueRef | null;
  pullRequest?: AutomationRunPullRequest | null;
  finalMessage?: string | null;
  changedFiles?: number | null;
  usage?: AutomationUsage | null;
  precheck?: AutomationPrecheckResult | null;
  error?: string | null;
  reported?: AutomationReported | null;
  repeatCount: number;
  lastRepeatAt?: string | null;
  duty?: DutyRunReport | null;
}

export type DutyReportsTo = "terminalx" | "lead" | (string & {});

export interface DutyOwner {
  id: string;
  reportsTo: DutyReportsTo;
  template?: string | null;
  builtin?: "lookAround" | "tidyMemory" | (string & {}) | null;
  focus?: string | null;
}

export type BotMessageKind = "handoff" | "question" | "status";
export type BotWakeKind =
  | "githubMention"
  | "githubSecurityAlert"
  | "githubBranchCheck"
  | "linearMention"
  | "botMessage"
  | "slackMessage"
  | "slackMention"
  | "watch";

export interface BotWakeSource {
  kind: BotWakeKind;
  repo?: string | null;
  handle?: string | null;
  branch?: string | null;
  teamId?: string | null;
  teamName?: string | null;
  from?: string[];
  kinds?: BotMessageKind[];
  target?: "url" | "file" | "command" | null;
  value?: string | null;
  timeoutSeconds?: number | null;
  onlyFrom?: string | null;
  [unknown: string]: unknown;
}

export type DutyWakeSource = AutomationEventSource | BotWakeSource;

export interface DutyWake {
  source: DutyWakeSource;
  pollIntervalMinutes: number;
  maxRunsPerTick: number;
}

export interface DutyInput {
  name: string;
  prompt: string;
  schedule: AutomationSchedule;
  precheck: AutomationPrecheck | null;
  reportsTo: DutyReportsTo;
  enabled: boolean;
  wake: DutyWake | null;
  focus?: string | null;
}

export interface BotQuietHours {
  from: string;
  to: string;
}

export interface SuggestionFrom {
  kind: "lookAround" | "chat" | (string & {});
  session?: string | null;
  run?: string | null;
  runNumber?: number | null;
}

export interface BotSuggestion {
  number: number;
  title: string;
  why: string;
  state: "open" | "started" | "dismissed" | (string & {});
  created: string;
  closed?: string | null;
  from: SuggestionFrom;
  item?: number | null;
}

export interface BuiltinLast {
  runId: string;
  runNumber: number;
  at: string | null;
  status: AutomationRunStatus;
  why: string | null;
  suggestions: number;
  refused: number;
  refusedWhat: string[];
}

export interface BuiltinStatus {
  dutyId: string;
  enabled: boolean;
  nextRunAt: string;
  running: boolean;
  focus: string | null;
  last: BuiltinLast | null;
}

export interface SuggestionsStatus {
  lookAround: BuiltinStatus | null;
  tidyMemory: BuiltinStatus | null;
  paused: boolean;
  readOnly: boolean;
}

export type Phase3RpcErrorCode =
  | "invalid_params"
  | "not_found"
  | "forbidden"
  | "conflict"
  | "unsupported"
  | "unavailable";

// ---------------------------------------------------------------------------
// PRO-638 — Bots Authoring & Management (`botsManage: 1`)
// ---------------------------------------------------------------------------

export interface BotsTemplatesResult {
  templates: BotRoleTemplate[];
}

export interface BotsSuggestionsParams {
  id: string;
}

export interface BotsSuggestionsResult {
  botId: string;
  suggestions: BotSuggestion[];
  unreadable: number;
  status?: SuggestionsStatus | unknown;
  /** Optional bot fixes payload sent by hosts that support Bot Fixes. */
  fixes?: import("./bot-fixes").BotFix[];
  appliedCount?: number;
}

export interface BotsFixDismissParams {
  id?: string;
  fixId: string;
}

export interface BotsFixDismissResult {
  fixId: string;
  dismissed: boolean;
}

export interface BotsCheckInActionParams {
  id: string;
  checkInId?: string;
  sessionId?: string;
}

export interface BotsCheckInActionResult {
  ok?: boolean;
  checkIn?: import("./bot-checkins").BotCheckIn | null;
}

export interface BotsMemoryParams {
  id: string;
}

/** Role view with mtimeMs for optimistic concurrency (`bots.memory` / `bots.writeRole`). */
export interface PhoneBotRoleView {
  path: string;
  text: string;
  limit: number;
  shownLimit: number;
  cut: number;
  hash: string;
  mtimeMs: number | null;
  editable: boolean;
  bytes: number;
  overLimit: boolean;
  problem?: string | null;
  templateTitle: string | null;
  versions: BotRoleVersion[];
}

/** Sanitized memory place (bot-home-relative path only, never absolute). */
export interface PhoneBotMemoryPlace {
  key: string;
  path: string;
  hash: string;
  mtimeMs: number | null;
  text: string;
  lines: string[];
  read: boolean;
  readLines: number;
  notRead: number;
  archiveLines: number;
  notice?: string | null;
  bytes: number;
  overLimit: boolean;
  problem?: string | null;
}

export interface PhoneBotMemoryTopic {
  place: string;
  name: string;
  path: string;
  lines: number;
  modified: string | null;
}

export interface PhoneBotMemoryView {
  off: boolean;
  budget: number;
  readLimit: number;
  workingPlace: string;
  read: number;
  places: PhoneBotMemoryPlace[];
  topics: PhoneBotMemoryTopic[];
}

export interface BotsMemoryResult {
  botId: string;
  role: PhoneBotRoleView;
  memory: PhoneBotMemoryView;
  changes: BotChange[];
  totalChanges: number;
  unreadableChanges: number;
  /** Bot-home-relative paths flagged as potentially holding secrets. */
  secrets: string[];
}

export interface BotsBriefResult {
  text: string;
  hash: string;
  mtimeMs: number | null;
  lines: number;
  modified: string;
  outside: boolean;
  cut: boolean;
  unreadable: string | null;
  limit: number;
}

export interface BotsHandoffsParams {
  id?: string;
}

export interface BotsHandoffsResult {
  revision: number;
  handoffs: Handoff[];
  waitingMessages: number;
  undelivered: UndeliveredMessage[];
  unreadable: number;
  unreadableHandoffs: number;
  unreadableMessages: number;
  maxDepth: number;
}

export interface BotsSpendParams {
  id?: string;
}

export interface BotSpendEntry {
  botId: string;
  name: string;
  usd: number;
}

export interface BotsSpendResult {
  day: string;
  totalUsd: number;
  bots: BotSpendEntry[];
}

export interface BotsChatAppsParams {
  id: string;
}

export interface PhoneChatAppLink {
  chat: string;
  name: string;
  direct: boolean;
  user?: string;
  userName?: string;
  by?: string;
  linked: string;
}

export interface PhoneChatAppServiceView {
  service: ChatAppService;
  connected: boolean;
  state: ChatAppState;
  why: string | null;
  account: { name: string } | null;
  links: PhoneChatAppLink[];
  code: ChatAppCode | null;
}

export interface BotsChatAppsResult {
  botId: string;
  services: PhoneChatAppServiceView[];
  alsoSendsTo: string[];
  activity: ChatAppMessage[];
  made?: ChatAppMadeCode;
}

export interface BotsQuietHoursParams {
  id: string;
}

export interface BotsQuietHoursResult {
  botId: string;
  quietHours: BotQuietHours | null;
}

export interface BotsCreateParams {
  roleTemplateId: string;
  name: string;
  roleTitle?: string;
  harness?: string;
  model?: string;
  effort?: string | null;
  access?: "full" | "askOutward" | "readReport";
  reportsTo?: string;
  worksIn?: string[];
  roleText?: string;
  quietHours?: BotQuietHours | null;
}

export interface BotsCreateResult {
  bot: Bot;
  homeChat?: { sessionId: string; tabId: string } | null;
  quietHours: BotQuietHours | null;
}

export interface BotsUpdateParams {
  id: string;
  patch: BotPatch;
}

export interface BotsUpdateResult {
  bot: Bot;
}

export interface BotsDeleteParams {
  id: string;
}

export interface BotsDeleteResult {
  id: string;
  deleted: true;
}

export interface BotsMoveParams {
  id: string;
  /** `"thisMac"`, `"cloud:<org>:<workspace>"`, or `"machine:<id>"`. */
  destination: string;
}

export interface BotsMoveResult {
  bot: Bot;
  destination: string;
}

export interface BotsResumeAllResult {
  revision: number;
  bots: Bot[];
  unreadable: number;
}

export interface BotsWriteRoleParams {
  id: string;
  text: string;
  expectedHash?: string;
  expectedMtimeMs?: number;
}

export interface BotsWriteRoleResult {
  bot: Bot;
  hash: string;
  mtimeMs: number | null;
}

export interface BotsWriteMemoryParams {
  id: string;
  place?: string;
  text?: string;
  addNote?: string;
  forgetLine?: string;
  forgetIndex?: number;
  undoChange?: string;
  expectedHash?: string;
  expectedMtimeMs?: number;
}

export interface BotsWriteMemoryResult {
  botId: string;
  place: string;
  hash: string;
  mtimeMs: number | null;
  text: string;
  changes: BotChange[];
}

export interface BotsWriteBriefParams {
  text: string;
  expectedHash?: string;
  expectedMtimeMs?: number;
}

/** Duty input accepted by `bots.dutyCreate` and `bots.dutyUpdate`. */
export interface PhoneDutyInput {
  name: string;
  prompt: string;
  schedule: AutomationSchedule;
  precheck?: AutomationPrecheck | null;
  reportsTo?: DutyReportsTo;
  enabled?: boolean;
  wake?: DutyWake | null;
  focus?: string | null;
}

/** Sanitized bot duty (`projectPath` stripped on the host). */
export interface SanitizedDuty {
  id: string;
  name: string;
  enabled: boolean;
  harness?: string;
  model?: string;
  effort?: string | null;
  mode?: string;
  prompt: string;
  schedule: AutomationSchedule;
  precheck?: AutomationPrecheck | null;
  missedRunGraceMinutes?: number;
  runTimeoutMinutes?: number | null;
  nextRunAt: string;
  lastRunAt?: string | null;
  lastOutcome?: AutomationRunStatus | null;
  issueTrigger?: AutomationIssueTrigger | null;
  eventTrigger?: AutomationEventTrigger | null;
  bot?: DutyOwner | null;
  projectId?: string | null;
  projectName?: string | null;
  created?: string;
  modified?: string;
}

export interface BotsDutyCreateParams {
  id: string;
  input: PhoneDutyInput;
}

export interface BotsDutyUpdateParams {
  id: string;
  dutyId: string;
  input: PhoneDutyInput;
}

export interface BotsDutyMutationResult {
  duty: SanitizedDuty;
}

export interface BotsDutyDeleteParams {
  id: string;
  dutyId: string;
}

export interface BotsDutyDeleteResult {
  id: string;
  dutyId: string;
  deleted: true;
}

export interface BotsDutyToggleParams {
  id: string;
  dutyId: string;
  enabled: boolean;
}

export interface BotsDutyRunNowParams {
  id: string;
  dutyId: string;
}

export interface BotsDutyRunNowResult {
  run: AutomationRun;
}

export interface BotsItemGiveParams {
  id: string;
  title: string;
  summary?: string;
  start?: boolean;
}

export interface BotsItemCommentParams {
  id: string;
  number: number;
  text: string;
}

export interface BotsItemStopParams {
  id: string;
  number: number;
}

export interface BotsItemResendParams {
  id: string;
  number: number;
}

export interface BotsItemReopenParams {
  id: string;
  number: number;
}

export interface BotsItemDeliveryResult {
  item: BotItem | null;
  delivery: unknown;
}

export interface BotsItemStopResult {
  item: BotItem | null;
  stopped: string[];
}

export type BotsHandoffActionParams =
  | { action: "stop"; number: number }
  | { action: "resend"; message: string }
  | { action: "handItem"; id: string; to: string; number: number; note?: string; due?: string };

export interface BotsHandoffActionResult {
  action: string;
  handoff?: Handoff;
  delivery?: unknown;
}

export type BotsChatAppUpdateParams =
  | { id: string; action: "alsoSends"; services: string[] }
  | { id: string; action: "link"; service: ChatAppService }
  | { id: string; action: "unlink"; service: ChatAppService; chat: string }
  | {
      id: string;
      action: "connect";
      service: ChatAppService;
      token?: string;
      botToken?: string;
      appToken?: string;
    }
  | { id: string; action: "disconnect"; service: ChatAppService };

export interface BotsSetQuietHoursParams {
  id: string;
  quietHours: BotQuietHours | null;
}

// ---------------------------------------------------------------------------
// PRO-639 — Live swarm Board & Orchestrator Runs (`swarmOrchestration: 1`)
// ---------------------------------------------------------------------------

export type SwarmMemberState = "working" | "waiting" | "blocked" | "stopped" | "done" | "killed";
export type SwarmWakeMode = "working" | "mentions" | "anything";
export type SwarmWorkspaceMode = "inherit" | "share" | "branch";
export type SwarmMachineKind = "local" | "auto" | "machine" | "ssh" | "cloud-vm";

export interface SwarmMachineTarget {
  kind: SwarmMachineKind;
  hostId: string;
  label?: string;
}

/** Sanitized swarm member (`worktreePath` stripped, replaced with `hasIsolatedWorktree`). */
export interface SanitizedSwarmMember {
  id: string;
  name: string;
  role: string;
  model: string;
  desiredModel: string;
  appliedModel: string;
  state: SwarmMemberState;
  wakeMode: SwarmWakeMode;
  waitSince: number;
  lastReadSeq: number;
  lastNudgedSeq: number;
  lastParkBlockedSeq: number;
  desiredState: string;
  phase: string;
  channels?: string[];
  sessionId?: string;
  tabId?: string;
  ownedSlice: string;
  workspaceMode: SwarmWorkspaceMode;
  hasIsolatedWorktree: boolean;
  machineTarget: SwarmMachineTarget;
  lastActiveAt?: string;
  activeThreadId?: string;
  lastPostSeq: number;
  brief?: string;
}

export type SwarmThreadStatus = "active" | "blocked" | "completed";

export interface SwarmThread {
  id: string;
  title: string;
  goal?: string;
  status: SwarmThreadStatus;
  ownerWorker?: string;
  createdAt: string;
}

export type SwarmPlanTaskStatus = "pending" | "inProgress" | "done" | "blocked" | "skipped";

export interface SwarmPlanTask {
  id: string;
  title: string;
  status: SwarmPlanTaskStatus;
  owner?: string;
  dependsOn: string[];
  threadId?: string;
}

export interface SwarmBoardMessage {
  seq: number;
  sender: string;
  text: string;
  createdAt: string;
  threadId?: string;
  mentions: string[];
  replyToSeq?: number;
  isDone: boolean;
  tags?: string[];
  channel?: string;
  isControl?: boolean;
}

export interface SwarmOverviewGoal {
  title: string;
  line?: string;
}

export interface SwarmOverviewProgress {
  done: number;
  total: number;
}

export type SwarmOverviewTaskState =
  | "queued"
  | "active"
  | "blocked"
  | "needs_you"
  | "review"
  | "done"
  | "failed";

export interface SwarmOverviewTask {
  id: string;
  title: string;
  owners: string[];
  state?: SwarmOverviewTaskState | string;
  progress?: SwarmOverviewProgress;
  note?: string;
}

export interface SwarmOverviewThread {
  id: string;
  title: string;
  goal?: string;
  tasks: string[];
}

export interface SwarmOverviewInput {
  version: number;
  goal?: SwarmOverviewGoal;
  tasks: SwarmOverviewTask[];
  threads: SwarmOverviewThread[];
}

export interface PublishedSwarmOverview {
  overview: SwarmOverviewInput;
  revision: number;
  source: string;
  updatedAt: string;
}

export interface SwarmHostStats {
  adapter?: string;
  model?: string;
  modelProvider?: string;
  busy: boolean;
  toolEvents: number;
  toolFailures: number;
  errors: string[];
}

export interface SwarmMemberCounts {
  total: number;
  live: number;
  working: number;
  waiting: number;
  blocked: number;
  stopped: number;
  done: number;
  killed: number;
}

export interface SanitizedSwarmSummary {
  swarmId: string;
  title: string;
  goal: string;
  projectId?: string;
  createdAt: string;
  updatedAt: string;
  latestSeq: number;
  lastReadSeq: number;
  memberCounts: SwarmMemberCounts;
}

export interface SanitizedSwarmOverview {
  swarmId: string;
  title: string;
  goal: string;
  projectId?: string;
  createdAt: string;
  updatedAt: string;
  latestSeq: number;
  lastReadSeq: number;
  overview: PublishedSwarmOverview | null;
  tasks: SwarmPlanTask[];
  threads: SwarmThread[];
  memberCounts: SwarmMemberCounts;
  hostStats: SwarmHostStats;
  workers: SanitizedSwarmMember[];
}

export interface SwarmOverviewParams {
  swarmId?: string;
  sessionId?: string;
}

export interface SwarmOverviewResult {
  swarm: SanitizedSwarmOverview | null;
  swarms?: SanitizedSwarmSummary[];
}

export interface SwarmBoardParams {
  swarmId?: string;
  sessionId?: string;
  since?: number;
  limit?: number;
  channel?: string;
  threadId?: string;
}

export interface SwarmBoardResult {
  swarmId: string;
  messages: SwarmBoardMessage[];
  head: number;
  nextSince: number;
  hasMore: boolean;
}

export interface SwarmMembersParams {
  swarmId?: string;
  sessionId?: string;
  includeKilled?: boolean;
}

export interface SwarmMembersResult {
  swarmId: string;
  members: SanitizedSwarmMember[];
  head: number;
}

export interface SwarmSubscribeParams {
  swarmId?: string;
  sessionId?: string;
}

export interface SwarmSubscribeResult {
  subscriptionId: string;
  swarmId: string | null;
  head: number;
}

export interface SwarmUnsubscribeParams {
  subscriptionId: string;
}

export interface SwarmUnsubscribeResult {
  removed: boolean;
}

export interface SwarmPostMessageParams {
  swarmId?: string;
  sessionId?: string;
  text: string;
  author?: string;
  threadId?: string;
  replyToSeq?: number;
  tags?: string[];
  channel?: string;
}

export interface SwarmPostMessageResult {
  swarmId: string;
  message: SwarmBoardMessage;
  head: number;
}

export interface SwarmAddWorkerParams {
  swarmId?: string;
  sessionId?: string;
  name: string;
  brief: string;
  role?: string;
  model?: string;
  workspaceMode?: SwarmWorkspaceMode;
  ownedSlice?: string;
  threadId?: string;
}

export interface SwarmSwitchModelParams {
  swarmId?: string;
  sessionId?: string;
  name: string;
  model?: string | null;
}

export interface SwarmKillWorkerParams {
  swarmId?: string;
  sessionId?: string;
  name: string;
}

export interface SwarmMemberMutationResult {
  swarmId: string;
  member: SanitizedSwarmMember;
}

export interface SwarmSetTitleParams {
  swarmId?: string;
  sessionId?: string;
  title: string;
}

export interface SwarmSetTitleResult {
  swarmId: string;
  title: string;
  updatedAt: string;
}

/** Sanitized orchestration run (`projectPath` stripped, replaced with `projectId`). */
export type SanitizedRun = Omit<Run, "projectPath" | "ready" | "waiting" | "estimate" | "unestimated"> & {
  projectId?: string | null;
  ready?: string[];
  waiting?: RunWaiting[];
  estimate?: Run["estimate"];
  unestimated?: number;
};

export interface RunNotStarted {
  piece: string;
  error: string;
}

export interface RunsListParams {
  sessionId?: string;
  state?: RunState;
}

export interface RunsListResult {
  runs: SanitizedRun[];
}

export interface RunsGetParams {
  runId?: string;
  sessionId?: string;
}

export interface RunsGetResult {
  run: SanitizedRun | null;
}

export interface RunsPiecesParams {
  runId: string;
}

export interface RunsPiecesResult {
  runId: string;
  state: RunState;
  pieces: RunPiece[];
  mergeOrder: string[];
  ready: string[];
  waiting: RunWaiting[];
}

export interface RunsCreateParams {
  sessionId: string;
  plan: unknown;
}

export interface RunsCreateResult {
  run: SanitizedRun;
}

export interface RunsApprovePlanParams {
  runId: string;
}

export interface RunsApprovePlanResult {
  run: SanitizedRun;
  started: string[];
  waiting: RunWaiting[];
  failed: RunNotStarted[];
}

export interface RunsRejectPlanParams {
  runId: string;
  reason?: string;
}

export interface RunsRejectPlanResult {
  run: SanitizedRun;
  stopped: string[];
  rejected: true;
  reason: string | null;
}

export interface RunsRetryPieceParams {
  runId: string;
  pieceId: string;
  note?: string;
}

export interface RunsRetryPieceResult {
  run: SanitizedRun;
  pieceId: string;
  retried: true;
}

export interface RunsSendBackPieceParams {
  runId: string;
  pieceId: string;
  note?: string;
}

export interface RunsSendBackPieceResult {
  run: SanitizedRun;
  pieceId: string;
  freshWorker: boolean;
  blocked: boolean;
  failed: RunNotStarted[];
}

export interface RunsTakeOverPieceParams {
  runId: string;
  pieceId: string;
}

export interface RunsTakeOverPieceResult {
  run: SanitizedRun;
  pieceId: string;
}

export interface RunsWidenScopeParams {
  runId: string;
  pieceId: string;
  own: string[];
}

export interface RunsWidenScopeResult {
  run: SanitizedRun;
  pieceId: string;
  added: string[];
}

export interface RunsMergeParams {
  runId: string;
  skip?: string[];
  recheck?: boolean;
}

export interface RunsMergeResult {
  run: SanitizedRun;
  mergeUnderWay: boolean;
}

export interface RunsCancelParams {
  runId: string;
}

export interface RunsCancelResult {
  run: SanitizedRun;
  stopped: string[];
}

// ---------------------------------------------------------------------------
// PRO-640 — Standalone Automations & Resident Personas (`automations: 1`)
// ---------------------------------------------------------------------------

/** Sanitized local automation (`projectPath` stripped → `projectId`, `projectName`, `isDuty`). */
export interface SanitizedAutomation {
  id: string;
  name: string;
  enabled: boolean;
  projectId?: string | null;
  projectName?: string | null;
  isDuty: boolean;
  harness: string;
  model: string;
  effort?: string | null;
  mode: string;
  prompt: string;
  workspace: AutomationWorkspace;
  sessionId?: string | null;
  reuseSession: boolean;
  archiveOnComplete: boolean;
  keepLatestRunVisible: boolean;
  baseRef?: string | null;
  schedule: AutomationSchedule;
  precheck?: AutomationPrecheck | null;
  missedRunGraceMinutes: number;
  runTimeoutMinutes?: number | null;
  nextRunAt: string;
  lastRunAt?: string | null;
  lastOutcome?: AutomationRunStatus | null;
  issueTrigger?: AutomationIssueTrigger | null;
  eventTrigger?: AutomationEventTrigger | null;
  pipeline?: unknown;
  bot?: DutyOwner | null;
  created: string;
  modified: string;
}

export interface PhoneAutomationInput {
  name: string;
  enabled?: boolean;
  projectId?: string;
  sessionId?: string;
  harness: string;
  model?: string;
  effort?: string | null;
  mode?: string;
  prompt: string;
  workspace: AutomationWorkspace;
  reuseSession?: boolean;
  archiveOnComplete?: boolean;
  keepLatestRunVisible?: boolean;
  baseRef?: string | null;
  schedule: AutomationSchedule;
  precheck?: AutomationPrecheck | null;
  missedRunGraceMinutes?: number;
  runTimeoutMinutes?: number | null;
  issueTrigger?: AutomationIssueTrigger | null;
  eventTrigger?: AutomationEventTrigger | null;
  pipeline?: unknown;
}

export interface AutomationsListParams {
  includeDuties?: boolean;
}

export interface AutomationsListResult {
  automations: SanitizedAutomation[];
}

export interface AutomationsGetParams {
  id: string;
}

export interface AutomationsGetResult {
  automation: SanitizedAutomation;
}

export interface AutomationsRunsParams {
  id: string;
  limit?: number;
}

export interface AutomationsRunsResult {
  automationId: string;
  runs: AutomationRun[];
}

export interface AutomationsCreateParams {
  input: PhoneAutomationInput;
}

export interface AutomationsUpdateParams {
  id: string;
  input: PhoneAutomationInput;
}

export interface AutomationsDeleteParams {
  id: string;
}

export interface AutomationsDeleteResult {
  id: string;
  deleted: true;
}

export interface AutomationsSetEnabledParams {
  id: string;
  enabled: boolean;
}

export interface AutomationsRunNowParams {
  id: string;
}

export interface AutomationsRunNowResult {
  run: AutomationRun;
}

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

export type HeartbeatStatus =
  | { kind: "disabled" }
  | { kind: "scheduled"; nextBeatAt: string; effectiveIntervalMinutes: number }
  | { kind: "due"; overdueBySeconds: number; effectiveIntervalMinutes: number }
  | { kind: "missed"; missedBeats: number; overdueBySeconds: number; effectiveIntervalMinutes: number };

export interface OperatorScope {
  enabled: boolean;
  allowedTools: string[];
  allowedRepoPaths: string[];
  denyDestructive: boolean;
  maxConcurrentSessions: number;
}

export interface ContextRotationPolicy {
  thresholdRatio: number;
  keepRecentExchanges: number;
  maxEarlierExchanges: number;
  maxHandoffChars: number;
}

export interface ResidentNextHabit {
  habitId: string;
  name: string;
  nextRunAt: string;
}

export interface ResidentPersonaView {
  id: string;
  name: string;
  role: string;
  model: string;
  enabled: boolean;
  sessionGeneration: number;
  habits: HabitSchedule[];
  heartbeat: HeartbeatConfig;
  heartbeatStatus: HeartbeatStatus;
  nextHabits: ResidentNextHabit[];
  operatorScope: OperatorScope;
  rotationPolicy: ContextRotationPolicy;
  activeSessions: number;
}

export interface ResidentsListResult {
  residents: ResidentPersonaView[];
}

export interface ResidentsUpdateParams {
  id: string;
  name?: string;
  role?: string;
  model?: string;
  enabled?: boolean;
  habits?: HabitSchedule[];
  heartbeat?: HeartbeatConfig;
  operatorScope?: OperatorScope;
  rotationPolicy?: ContextRotationPolicy;
}

export interface ResidentsSetEnabledParams {
  id: string;
  enabled: boolean;
}

export interface ResidentsMutationResult {
  resident: ResidentPersonaView;
}
