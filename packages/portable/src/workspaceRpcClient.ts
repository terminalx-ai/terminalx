/**
 * Unified, transport-agnostic `WorkspaceRpcClient` (`terminalx-workspace-rpc/1`).
 *
 * Serves local (UDS / desktop bridge), SSH, and cloud workspaces through one
 * `WorkspaceRpcTransport` contract with typed method namespaces (`sessions`,
 * `git`, `files`, `terminal`, `structuredChat`, `swarm`) and resumable `afterSequence`
 * streaming featuring monotonic cursor tracking, `cursorGap` detection,
 * automatic snapshot resync, and reconnect deduplication.
 */

export const WORKSPACE_RPC_PROTOCOL = "terminalx-workspace-rpc/1" as const;
export const DEFAULT_TRANSCRIPT_TAIL_LIMIT = 12 as const;
export const DEFAULT_TRANSCRIPT_TAIL_MAX_BYTES = 24_576 as const;
export const TRANSCRIPT_CHAIN_GENESIS_SEED = "terminalx-transcript-chain-v1" as const;

export type TranscriptHydrationMode = "tail" | "full";

export type WorkspaceRpcTargetKind = "local" | "ssh" | "cloud";

export type WorkspaceRpcTarget =
  | {
      kind: "local";
      workspaceId: string;
      socketPath?: string;
      projectPath?: string;
    }
  | {
      kind: "ssh";
      workspaceId: string;
      host: string;
      port?: number;
      user?: string;
      remotePath?: string;
    }
  | {
      kind: "cloud";
      workspaceId: string;
      organizationId: string;
      endpoint?: string;
    };

export function workspaceRpcTargetKey(target: WorkspaceRpcTarget): string {
  switch (target.kind) {
    case "local":
      return `local:${target.workspaceId}`;
    case "ssh":
      return `ssh:${target.user ? `${target.user}@` : ""}${target.host}${target.port ? `:${target.port}` : ""}:${target.workspaceId}`;
    case "cloud":
      return `cloud:${target.organizationId}:${target.workspaceId}`;
  }
}

export type WorkspaceRpcConnectionState =
  | { status: "idle" }
  | { status: "connecting" }
  | {
      status: "connected";
      protocol: string;
      generation?: number;
      latestSequence?: number;
      capabilities?: readonly string[];
    }
  | { status: "reconnecting"; attempt: number; reason?: string }
  | { status: "disconnected"; reason?: string }
  | { status: "error"; message: string; code?: string };

export class WorkspaceRpcClientError extends Error {
  readonly code: string;
  readonly method: string;
  readonly data?: unknown;

  constructor(code: string, message: string, method: string, data?: unknown) {
    super(message);
    this.name = "WorkspaceRpcClientError";
    this.code = code;
    this.method = method;
    this.data = data;
  }
}

export interface WorkspaceRpcRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  clientRequestId?: string;
}

export interface WorkspaceRpcSubscribeParams {
  channel: string;
  afterSequence?: number;
  sessionId?: string;
  ptyId?: string;
  filter?: Record<string, unknown>;
}

export interface WorkspaceRpcEventFrame<TPayload = unknown> {
  kind: "event";
  seq: number;
  channel: string;
  eventType: string;
  payload: TPayload;
  eventId?: string;
  timestampMs?: number;
  generation?: number;
}

export interface WorkspaceRpcCursorGapFrame {
  kind: "cursorGap";
  channel: string;
  requestedAfterSequence: number;
  oldestAvailableSequence: number;
  latestSequence: number;
  reason?: "evicted" | "generation_changed" | "cursor_ahead" | "sequence_jump" | string;
}

export interface WorkspaceRpcReplayCompleteFrame {
  kind: "replayComplete";
  channel: string;
  latestSequence: number;
}

export interface WorkspaceRpcHeartbeatFrame {
  kind: "heartbeat";
  latestSequence: number;
  timestampMs?: number;
}

export type WorkspaceRpcStreamFrame<TPayload = unknown> =
  | WorkspaceRpcEventFrame<TPayload>
  | WorkspaceRpcCursorGapFrame
  | WorkspaceRpcReplayCompleteFrame
  | WorkspaceRpcHeartbeatFrame;

export interface WorkspaceRpcTransport {
  readonly target: WorkspaceRpcTarget;
  request<TResult = unknown, TParams = Record<string, unknown>>(
    method: string,
    params?: TParams,
    options?: WorkspaceRpcRequestOptions,
  ): Promise<TResult>;
  subscribe<TPayload = unknown>(
    params: WorkspaceRpcSubscribeParams,
    listener: (frame: WorkspaceRpcStreamFrame<TPayload>) => void,
  ): Promise<() => void> | (() => void);
  hasCapability?: (capability: string) => boolean;
  onStateChange?: (listener: (state: WorkspaceRpcConnectionState) => void) => () => void;
  close?: () => void | Promise<void>;
}

export interface SnapshotResyncResult {
  snapshotSeq: number;
}

export interface StreamCursorStats {
  cursor: number;
  deliveredCount: number;
  deduplicatedCount: number;
  gapCount: number;
  resyncCount: number;
  reconnectCount: number;
  active: boolean;
  replaying: boolean;
}

export interface ResumableSubscribeOptions<TPayload = unknown> {
  afterSequence?: number;
  sessionId?: string;
  ptyId?: string;
  filter?: Record<string, unknown>;
  /**
   * When true, any incoming event with `seq > cursor + 1` (once `cursor > 0`)
   * is treated as a `cursorGap` even if the transport did not emit an explicit
   * `cursorGap` frame. Useful for dense per-channel monotonic sequences.
   */
  strictContiguousSequence?: boolean;
  /** Maximum number of recent `eventId` values retained for secondary deduplication. */
  maxSeenEventIds?: number;
  onEvent: (event: WorkspaceRpcEventFrame<TPayload>) => void;
  onCursorGap?: (gap: WorkspaceRpcCursorGapFrame) => void;
  /**
   * Called automatically when a `cursorGap` is detected (explicit server frame,
   * runtime generation jump, or strict contiguous sequence jump). Return the
   * authoritative snapshot sequence watermark so buffered events can be safely
   * drained without gaps or duplicates.
   */
  onSnapshotResync?: (
    gap: WorkspaceRpcCursorGapFrame,
  ) => Promise<SnapshotResyncResult | number | void> | SnapshotResyncResult | number | void;
  onReplayComplete?: (latestSequence: number) => void;
  onError?: (error: Error) => void;
}

export interface ResumableStreamHandle {
  readonly channel: string;
  unsubscribe(): void;
  reconnect(): Promise<void>;
  getCursor(): number;
  setCursor(seq: number): void;
  getStats(): StreamCursorStats;
}

// ---------------------------------------------------------------------------
// Unified domain payload types (shared across local, SSH, and cloud targets)
// ---------------------------------------------------------------------------

export interface WorkspaceHelloResult {
  protocol: string;
  targetKind?: WorkspaceRpcTargetKind;
  capabilities: string[];
  generation: number;
  latestSequence: number;
}

export interface UnifiedSessionSummary {
  id: string;
  title: string;
  status: string;
  branch?: string;
  cwd?: string;
  updatedAt?: number;
  unreadCount?: number;
  targetKind?: WorkspaceRpcTargetKind;
}

export interface UnifiedSessionTab {
  id: string;
  sessionId: string;
  title?: string;
  agent?: string;
  status: string;
  model?: string;
}

export interface SessionCreateParams {
  title?: string;
  branch?: string;
  baseRef?: string;
  cwd?: string;
  agent?: string;
  prompt?: string;
}

export interface SessionUpdateParams {
  sessionId: string;
  title?: string;
  manualStatus?: string | null;
  archived?: boolean;
}

export interface SessionPromptParams {
  sessionId: string;
  tabId?: string;
  text: string;
  clientRequestId?: string;
  attachments?: { id: string; kind: "image" | "file"; name?: string }[];
}

export interface UnifiedGitStatus {
  branch: string;
  ahead: number;
  behind: number;
  clean: boolean;
  staged: string[];
  unstaged: string[];
  untracked: string[];
}

export interface UnifiedGitDiff {
  patch: string;
  filesChanged: number;
  additions: number;
  deletions: number;
  truncated?: boolean;
}

export interface UnifiedGitBranch {
  name: string;
  current: boolean;
  upstream?: string;
}

export interface UnifiedGitCommitInfo {
  sha: string;
  summary: string;
  author: string;
  timestampMs: number;
}

export interface UnifiedFileEntry {
  path: string;
  kind: "file" | "dir" | "symlink";
  size?: number;
  mtimeMs?: number;
}

export interface UnifiedFileReadResult {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
  size: number;
  truncated?: boolean;
}

export interface UnifiedFileSearchHit {
  path: string;
  line?: number;
  preview?: string;
}

export interface UnifiedTerminalInfo {
  ptyId: string;
  sessionId?: string;
  title?: string;
  cols: number;
  rows: number;
  exited: boolean;
  exitCode?: number | null;
}

export interface UnifiedTerminalSnapshot {
  ptyId: string;
  seq: number;
  cols: number;
  rows: number;
  data: string;
}

export interface StructuredChatTurnRequest {
  sessionId: string;
  tabId?: string;
  prompt: string;
  model?: string;
  mode?: "queue" | "steer" | "interrupt";
  clientRequestId?: string;
}

export interface StructuredChatTurnResult {
  turnId: string;
  sessionId: string;
  tabId?: string;
  acceptedSeq?: number;
}

export interface StructuredChatToolDecision {
  sessionId: string;
  tabId?: string;
  callId: string;
  decision: "approve" | "deny" | "approve_for_session";
  reason?: string;
  clientRequestId?: string;
}

export interface WorkspaceTailEventEnvelope<TPayload = unknown> {
  seq: number;
  channel: string;
  eventType: string;
  payload: TPayload;
  eventId?: string;
  timestampMs?: number;
  generation?: number;
}

export interface WorkspaceTailParams {
  channel: string;
  tailLimit?: number;
  maxItems?: number;
  tailMaxBytes?: number;
  maxBytes?: number;
  beforeSeq?: number;
  expectedTailHash?: string;
}

export interface WorkspaceTailResponse<TPayload = unknown> {
  mode: "tail";
  channel: string;
  events: WorkspaceTailEventEnvelope<TPayload>[];
  prefixHash: string;
  tailHash: string;
  beforeSeq?: number | null;
  hasMore: boolean;
  historyGap?: boolean;
  oldestAvailableSequence: number;
  latestSequence: number;
  totalBytes: number;
  truncatedByBytes: boolean;
  oversizedItem?: boolean;
  prefixHashMismatch: boolean;
}

export interface StructuredChatTranscriptItem {
  id: string;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  seq: number;
  timestampMs?: number;
  toolName?: string;
  status?: string;
}

export interface StructuredChatGetTranscriptParams {
  sessionId: string;
  tabId?: string;
  afterSequence?: number;
  limit?: number;
  /** Hydration mode: `"tail"` fetches the newest bounded slice + rolling prefixHash. */
  mode?: TranscriptHydrationMode;
  /** Maximum items returned in `"tail"` mode (defaults to `12`). */
  tailLimit?: number;
  /** Maximum serialized byte budget in `"tail"` mode (defaults to `24_576`). */
  tailMaxBytes?: number;
  /** Exclusive backward pagination cursor (`seq < beforeSeq`). */
  beforeSeq?: number;
  /** Expected rolling hash through the end of the returned page (verifies prior page `prefixHash`). */
  expectedTailHash?: string;
}

export interface StructuredChatTranscript {
  sessionId: string;
  tabId?: string;
  mode?: TranscriptHydrationMode;
  items: StructuredChatTranscriptItem[];
  /** Canonical Rust `events.tail` envelopes when hydrated via `events.tail`. */
  events?: WorkspaceTailEventEnvelope[];
  lastSeq: number;
  hasMore?: boolean;
  /** True when backward pagination reached or crossed evicted ring-buffer history. */
  historyGap?: boolean;
  /** Deterministic rolling SHA-256 hash chain over all turns strictly before `items[0]`. */
  prefixHash?: string;
  /** Deterministic rolling SHA-256 hash chain through the last item in `items`. */
  tailHash?: string;
  /** Backward pagination cursor (`seq` of oldest returned item) when `hasMore` is true. */
  beforeSeq?: number | null;
  totalBytes?: number;
  truncatedByBytes?: boolean;
  /** True when the single newest event exceeded `tailMaxBytes` / `maxBytes`. */
  oversizedItem?: boolean;
  /** Set true if the server detected that `expectedTailHash` diverged from history. */
  prefixHashMismatch?: boolean;
}

export type UnifiedSwarmMemberState =
  | "working"
  | "waiting"
  | "blocked"
  | "stopped"
  | "done"
  | "killed";

export type UnifiedSwarmWorkspaceMode = "inherit" | "share" | "branch";

export type UnifiedSwarmWakeMode = "working" | "mentions" | "anything";

export type UnifiedSwarmMachineKind = "local" | "ssh" | "cloud-vm";

export interface UnifiedSwarmMachineTarget {
  kind: UnifiedSwarmMachineKind;
  hostId: string;
  label?: string;
}

export interface UnifiedSwarmMember {
  id: string;
  name: string;
  role: string;
  model: string;
  desiredModel?: string;
  appliedModel?: string;
  state: UnifiedSwarmMemberState;
  wakeMode?: UnifiedSwarmWakeMode;
  waitSince?: number;
  lastReadSeq?: number;
  lastNudgedSeq?: number;
  lastParkBlockedSeq?: number;
  desiredState?: string;
  phase?: string;
  channels?: string[];
  sessionId?: string;
  tabId?: string;
  ownedSlice: string;
  workspaceMode: UnifiedSwarmWorkspaceMode;
  worktreePath?: string;
  machineTarget: UnifiedSwarmMachineTarget;
  lastActiveAt?: string;
  activeThreadId?: string;
  lastPostSeq: number;
  brief?: string;
  keptWorktree?: string;
}

export interface UnifiedSwarmMessage {
  seq: number;
  sender: string;
  text: string;
  threadId?: string;
  replyToSeq?: number;
  mentions: string[];
  channel?: string;
  tags: string[];
  isControl?: boolean;
  timestamp: string;
}

export interface UnifiedSwarmThread {
  id: string;
  title: string;
  goal?: string;
  status: "active" | "blocked" | "completed";
  ownerWorker?: string;
  createdAt: string;
}

export interface UnifiedSwarmPlanTask {
  id: string;
  title: string;
  status: "pending" | "inProgress" | "done" | "blocked" | "skipped";
  owner?: string;
  dependsOn: string[];
  threadId?: string;
}

export interface UnifiedSwarmSummary {
  swarmId: string;
  title: string;
  goal: string;
  rootDir: string;
  workerCount: number;
  activeWorkerCount: number;
  messageCount: number;
  latestSeq: number;
  supersededBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UnifiedSwarmSnapshot {
  swarmId: string;
  title: string;
  goal: string;
  rootDir: string;
  workers: UnifiedSwarmMember[];
  threads: UnifiedSwarmThread[];
  messages: UnifiedSwarmMessage[];
  tasks: UnifiedSwarmPlanTask[];
  lastReadSeq: number;
  overview?: Record<string, unknown> | null;
  hostStats?: Record<string, unknown> | null;
  supersededBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UnifiedSwarmStickyConfig {
  enabled?: boolean;
  workers?: number | null;
  coordinatorModel?: string | null;
  workerModel?: string | null;
  workspaceMode?: UnifiedSwarmWorkspaceMode | null;
  machineTarget?: UnifiedSwarmMachineTarget | null;
}

export type UnifiedSwarmBoardEvent =
  | { kind: "swarmCreated"; swarmId: string; title: string; goal: string }
  | { kind: "messagePosted"; swarmId: string; message: UnifiedSwarmMessage }
  | { kind: "memberAdded"; swarmId: string; member: UnifiedSwarmMember }
  | { kind: "memberStateChanged"; swarmId: string; name: string; state: UnifiedSwarmMemberState }
  | { kind: "memberKilled"; swarmId: string; name: string }
  | {
      kind: "planUpdated";
      swarmId: string;
      goal: string;
      tasks: UnifiedSwarmPlanTask[];
      threads: UnifiedSwarmThread[];
    }
  | { kind: "overviewPublished"; swarmId: string; overview: Record<string, unknown> }
  | {
      kind: "memberModelSwitched";
      swarmId: string;
      name: string;
      model: string;
      desiredModel?: string;
      appliedModel?: string;
    }
  | { kind: "hostStatsUpdated"; swarmId: string; hostStats: Record<string, unknown> }
  | { kind: "stickyUpdated"; scopeKey: string; config: UnifiedSwarmStickyConfig };

export interface SwarmListParams {
  sessionId?: string;
  projectId?: string;
}

export interface SwarmCreateParams {
  title: string;
  goal: string;
  rootDir?: string;
  coordinatorModel?: string;
  sessionId?: string;
  tabId?: string;
  projectId?: string;
  newTask?: boolean;
  force?: boolean;
  clientRequestId?: string;
}

export interface SwarmPostMessageParams {
  swarmId: string;
  author?: string;
  text: string;
  threadId?: string;
  replyToSeq?: number;
  tags?: string[];
  channel?: string;
  clientRequestId?: string;
}

export interface SwarmAddWorkerParams {
  swarmId: string;
  name: string;
  brief: string;
  role?: string;
  model?: string;
  workspaceMode?: UnifiedSwarmWorkspaceMode;
  machineTarget?: UnifiedSwarmMachineTarget;
  ownedSlice?: string;
  threadId?: string;
  sessionId?: string;
  tabId?: string;
  cwd?: string;
  baseRef?: string;
  maxMembers?: number;
  clientRequestId?: string;
}

export interface SwarmKillWorkerParams {
  swarmId: string;
  name: string;
  clientRequestId?: string;
}

export interface SwarmGetStickyParams {
  scopeKey?: string;
  sessionId?: string;
}

export interface SwarmSetStickyParams {
  scopeKey?: string;
  sessionId?: string;
  config?: UnifiedSwarmStickyConfig;
  reset?: boolean;
  enabled?: boolean;
  workers?: number | null;
  coordinatorModel?: string | null;
  workerModel?: string | null;
  workspaceMode?: UnifiedSwarmWorkspaceMode | null;
  machineTarget?: UnifiedSwarmMachineTarget | null;
  clientRequestId?: string;
}

// ---------------------------------------------------------------------------
// Typed namespace interfaces
// ---------------------------------------------------------------------------

export interface SessionsNamespace {
  list(params?: { includeArchived?: boolean }): Promise<UnifiedSessionSummary[]>;
  get(sessionId: string): Promise<UnifiedSessionSummary | null>;
  create(params?: SessionCreateParams): Promise<UnifiedSessionSummary>;
  update(params: SessionUpdateParams): Promise<UnifiedSessionSummary>;
  delete(sessionId: string): Promise<{ deleted: boolean }>;
  tabs(sessionId: string): Promise<UnifiedSessionTab[]>;
  send(params: SessionPromptParams): Promise<{ accepted: boolean; seq?: number }>;
  steer(params: SessionPromptParams): Promise<{ accepted: boolean; seq?: number }>;
  stop(params: { sessionId: string; tabId?: string }): Promise<{ stopped: boolean }>;
  interrupt(params: { sessionId: string; tabId?: string }): Promise<{ interrupted: boolean }>;
  subscribe<TPayload = unknown>(
    options: ResumableSubscribeOptions<TPayload> & { sessionId?: string },
  ): Promise<ResumableStreamHandle>;
}

export interface GitNamespace {
  status(params?: { sessionId?: string; cwd?: string }): Promise<UnifiedGitStatus>;
  diff(params?: { sessionId?: string; cwd?: string; staged?: boolean; path?: string; baseRef?: string }): Promise<UnifiedGitDiff>;
  branches(params?: { sessionId?: string; cwd?: string }): Promise<UnifiedGitBranch[]>;
  checkout(params: { branch: string; create?: boolean; sessionId?: string; cwd?: string }): Promise<{ branch: string }>;
  commit(params: { message: string; sessionId?: string; cwd?: string; amend?: boolean }): Promise<{ sha: string }>;
  log(params?: { sessionId?: string; cwd?: string; limit?: number }): Promise<UnifiedGitCommitInfo[]>;
  stage(params: { paths: string[]; sessionId?: string; cwd?: string }): Promise<{ staged: string[] }>;
  unstage(params: { paths: string[]; sessionId?: string; cwd?: string }): Promise<{ unstaged: string[] }>;
}

export interface FilesNamespace {
  list(params?: { path?: string; sessionId?: string; recursive?: boolean }): Promise<UnifiedFileEntry[]>;
  read(params: { path: string; sessionId?: string; maxBytes?: number }): Promise<UnifiedFileReadResult>;
  write(params: { path: string; content: string; encoding?: "utf8" | "base64"; sessionId?: string }): Promise<{ bytesWritten: number }>;
  stat(params: { path: string; sessionId?: string }): Promise<UnifiedFileEntry | null>;
  search(params: { query: string; path?: string; sessionId?: string; limit?: number }): Promise<UnifiedFileSearchHit[]>;
  watch<TPayload = { paths: string[] }>(
    params: { path?: string; sessionId?: string } & ResumableSubscribeOptions<TPayload>,
  ): Promise<ResumableStreamHandle>;
}

export interface TerminalNamespace {
  list(params?: { sessionId?: string }): Promise<UnifiedTerminalInfo[]>;
  create(params?: { sessionId?: string; cols?: number; rows?: number; cwd?: string; command?: string[] }): Promise<UnifiedTerminalInfo>;
  write(params: { ptyId: string; data: string; seq?: number }): Promise<{ accepted: boolean }>;
  resize(params: { ptyId: string; cols: number; rows: number }): Promise<{ resized: boolean }>;
  kill(params: { ptyId: string; signal?: string }): Promise<{ killed: boolean }>;
  snapshot(params: { ptyId: string }): Promise<UnifiedTerminalSnapshot>;
  subscribe<TPayload = { ptyId: string; data?: string; exitCode?: number | null }>(
    options: ResumableSubscribeOptions<TPayload> & { ptyId: string },
  ): Promise<ResumableStreamHandle>;
}

export interface EventsNamespace {
  tail<TPayload = unknown>(params: WorkspaceTailParams): Promise<WorkspaceTailResponse<TPayload>>;
}

export interface StructuredChatNamespace {
  sendTurn(params: StructuredChatTurnRequest): Promise<StructuredChatTurnResult>;
  streamTurn<TPayload = unknown>(
    options: ResumableSubscribeOptions<TPayload> & { sessionId: string; tabId?: string },
  ): Promise<ResumableStreamHandle>;
  cancelTurn(params: { sessionId: string; tabId?: string; turnId?: string }): Promise<{ cancelled: boolean }>;
  decideTool(params: StructuredChatToolDecision): Promise<{ applied: boolean }>;
  getTranscript(params: StructuredChatGetTranscriptParams): Promise<StructuredChatTranscript>;
  getTranscriptTail(
    params: Omit<StructuredChatGetTranscriptParams, "mode">,
  ): Promise<StructuredChatTranscript>;
  queueFollowUp(params: { sessionId: string; tabId?: string; prompt: string; clientRequestId?: string }): Promise<{ queuedId: string }>;
  subscribe<TPayload = unknown>(
    options: ResumableSubscribeOptions<TPayload> & { sessionId?: string },
  ): Promise<ResumableStreamHandle>;
}

export interface SwarmNamespace {
  list(params?: SwarmListParams): Promise<UnifiedSwarmSummary[]>;
  getSnapshot(params: { swarmId: string } | string): Promise<UnifiedSwarmSnapshot>;
  create(params: SwarmCreateParams): Promise<UnifiedSwarmSnapshot>;
  postMessage(params: SwarmPostMessageParams): Promise<UnifiedSwarmMessage>;
  addWorker(params: SwarmAddWorkerParams): Promise<UnifiedSwarmMember>;
  killWorker(params: SwarmKillWorkerParams): Promise<UnifiedSwarmMember>;
  getSticky(params: SwarmGetStickyParams | string): Promise<UnifiedSwarmStickyConfig>;
  setSticky(params: SwarmSetStickyParams): Promise<UnifiedSwarmStickyConfig>;
  subscribe<TPayload = UnifiedSwarmBoardEvent>(
    options: ResumableSubscribeOptions<TPayload> & { swarmId?: string },
  ): Promise<ResumableStreamHandle>;
}

export interface SemanticReviewAnalyzeRpcParams {
  baseRef?: string | null;
  headRef?: string | null;
  rawDiff?: string | null;
  repo?: string | null;
  checkout?: string | null;
  projectId?: string;
}

export interface SemanticReviewPostCommentRpcParams {
  prNumber: number;
  commitSha: string;
  filePath: string;
  line: number;
  side: "LEFT" | "RIGHT";
  body: string;
  repo?: string | null;
  prRepo?: string | null;
  checkout?: string | null;
  projectId?: string;
}

export interface SemanticReviewNamespace {
  analyze<TReport = Record<string, unknown>>(
    params?: SemanticReviewAnalyzeRpcParams,
  ): Promise<TReport>;
  postComment<TResult = Record<string, unknown>>(
    params: SemanticReviewPostCommentRpcParams,
  ): Promise<TResult>;
}

export interface VerifyPrSuggestRpcParams {
  targetRuntime?: string | null;
  repo?: string | null;
  projectId?: string;
}

export interface VerifyPrListRpcParams {
  repoSlug?: string | null;
  prNumber?: number | null;
  projectId?: string;
}

export interface VerifyPrNamespace {
  suggest<TPlan = Record<string, unknown>>(params?: VerifyPrSuggestRpcParams): Promise<TPlan>;
  run<TRecord = Record<string, unknown>>(params: Record<string, unknown>): Promise<TRecord>;
  status<TRecord = Record<string, unknown>>(runId: string): Promise<TRecord>;
  cancel<TRecord = Record<string, unknown>>(runId: string): Promise<TRecord>;
  list<TSummary = Record<string, unknown>>(params?: VerifyPrListRpcParams): Promise<TSummary[]>;
}

export interface AutomationsPendingReviewsNamespace {
  list<TResponse = Record<string, unknown>>(params?: { automationId?: string }): Promise<TResponse>;
  approve<TReview = Record<string, unknown>>(params: {
    automationId: string;
    reviewId: string;
    expectedVersion: string;
  }): Promise<TReview>;
  reject(params: {
    automationId: string;
    reviewId: string;
    expectedVersion: string;
  }): Promise<boolean>;
}

export interface AutomationsNamespace {
  readonly pendingReviews: AutomationsPendingReviewsNamespace;
}

// ---------------------------------------------------------------------------
// Internal resumable subscription engine
// ---------------------------------------------------------------------------

const DEFAULT_MAX_SEEN_EVENT_IDS = 2048;

class ManagedResumableStream<TPayload> implements ResumableStreamHandle {
  readonly channel: string;
  private cursor: number;
  private active = true;
  private replaying = true;
  private deliveredCount = 0;
  private deduplicatedCount = 0;
  private gapCount = 0;
  private resyncCount = 0;
  private reconnectCount = 0;
  private observedGeneration: number | undefined;
  private detachTransport: (() => void) | null = null;
  private resyncInFlight: Promise<void> | null = null;
  private bufferedDuringResync: WorkspaceRpcEventFrame<TPayload>[] = [];
  private readonly seenEventIds = new Set<string>();
  private readonly seenEventIdOrder: string[] = [];
  private readonly maxSeenEventIds: number;

  constructor(
    private readonly transport: WorkspaceRpcTransport,
    channel: string,
    private readonly options: ResumableSubscribeOptions<TPayload>,
    private readonly onDispose: () => void,
  ) {
    this.channel = channel;
    this.cursor = Math.max(0, Math.floor(options.afterSequence ?? 0));
    this.maxSeenEventIds = Math.max(16, options.maxSeenEventIds ?? DEFAULT_MAX_SEEN_EVENT_IDS);
  }

  async start(): Promise<void> {
    await this.attach(false);
  }

  async reconnect(): Promise<void> {
    if (!this.active) return;
    this.reconnectCount += 1;
    this.detachCurrent();
    await this.attach(true);
  }

  unsubscribe(): void {
    if (!this.active) return;
    this.active = false;
    this.replaying = false;
    this.bufferedDuringResync = [];
    this.detachCurrent();
    this.onDispose();
  }

  getCursor(): number {
    return this.cursor;
  }

  setCursor(seq: number): void {
    if (Number.isFinite(seq) && seq >= 0) {
      this.cursor = Math.floor(seq);
    }
  }

  getStats(): StreamCursorStats {
    return {
      cursor: this.cursor,
      deliveredCount: this.deliveredCount,
      deduplicatedCount: this.deduplicatedCount,
      gapCount: this.gapCount,
      resyncCount: this.resyncCount,
      reconnectCount: this.reconnectCount,
      active: this.active,
      replaying: this.replaying,
    };
  }

  private detachCurrent(): void {
    if (this.detachTransport) {
      try {
        this.detachTransport();
      } finally {
        this.detachTransport = null;
      }
    }
  }

  private async attach(_isReconnect: boolean): Promise<void> {
    if (!this.active) return;
    this.replaying = true;
    const params: WorkspaceRpcSubscribeParams = {
      channel: this.channel,
      afterSequence: this.cursor,
      ...(this.options.sessionId !== undefined ? { sessionId: this.options.sessionId } : {}),
      ...(this.options.ptyId !== undefined ? { ptyId: this.options.ptyId } : {}),
      ...(this.options.filter !== undefined ? { filter: this.options.filter } : {}),
    };

    const detach = await this.transport.subscribe<TPayload>(params, (frame) => {
      this.handleFrame(frame);
    });

    if (!this.active) {
      detach();
      return;
    }
    this.detachTransport = detach;
  }

  private handleFrame(frame: WorkspaceRpcStreamFrame<TPayload>): void {
    if (!this.active) return;

    if (frame.kind === "heartbeat") {
      return;
    }

    if (frame.kind === "replayComplete") {
      this.replaying = false;
      if (frame.latestSequence > this.cursor && this.deliveredCount === 0 && this.cursor === 0) {
        this.cursor = frame.latestSequence;
      }
      this.options.onReplayComplete?.(frame.latestSequence);
      return;
    }

    if (frame.kind === "cursorGap") {
      this.triggerGap(frame);
      return;
    }

    // Event frame
    if (this.resyncInFlight) {
      this.bufferedDuringResync.push(frame);
      return;
    }

    // Detect runtime generation jump as a gap.
    if (
      frame.generation !== undefined &&
      this.observedGeneration !== undefined &&
      frame.generation !== this.observedGeneration
    ) {
      const gap: WorkspaceRpcCursorGapFrame = {
        kind: "cursorGap",
        channel: this.channel,
        requestedAfterSequence: this.cursor,
        oldestAvailableSequence: frame.seq,
        latestSequence: frame.seq,
        reason: "generation_changed",
      };
      this.observedGeneration = frame.generation;
      this.bufferedDuringResync.push(frame);
      this.triggerGap(gap);
      return;
    }

    if (frame.generation !== undefined) {
      this.observedGeneration = frame.generation;
    }

    // Strict contiguous sequence jump detection (opt-in per subscription).
    if (
      this.options.strictContiguousSequence &&
      this.cursor > 0 &&
      frame.seq > this.cursor + 1
    ) {
      const gap: WorkspaceRpcCursorGapFrame = {
        kind: "cursorGap",
        channel: this.channel,
        requestedAfterSequence: this.cursor,
        oldestAvailableSequence: frame.seq,
        latestSequence: frame.seq,
        reason: "sequence_jump",
      };
      this.bufferedDuringResync.push(frame);
      this.triggerGap(gap);
      return;
    }

    this.deliverEvent(frame);
  }

  private deliverEvent(frame: WorkspaceRpcEventFrame<TPayload>): void {
    if (!this.active) return;

    // Primary deduplication: monotonic cursor guard.
    if (frame.seq <= this.cursor) {
      this.deduplicatedCount += 1;
      return;
    }

    // Secondary deduplication: bounded eventId set.
    if (frame.eventId !== undefined) {
      if (this.seenEventIds.has(frame.eventId)) {
        this.deduplicatedCount += 1;
        return;
      }
      this.rememberEventId(frame.eventId);
    }

    this.cursor = frame.seq;
    this.deliveredCount += 1;
    this.options.onEvent(frame);
  }

  private rememberEventId(eventId: string): void {
    this.seenEventIds.add(eventId);
    this.seenEventIdOrder.push(eventId);
    if (this.seenEventIdOrder.length > this.maxSeenEventIds) {
      const oldest = this.seenEventIdOrder.shift();
      if (oldest !== undefined) {
        this.seenEventIds.delete(oldest);
      }
    }
  }

  private triggerGap(gap: WorkspaceRpcCursorGapFrame): void {
    this.gapCount += 1;
    this.options.onCursorGap?.(gap);

    if (!this.options.onSnapshotResync) {
      // Without a resync callback, advance cursor to just before oldest available so
      // subsequent events can flow without getting stuck.
      if (gap.reason === "cursor_ahead" || gap.reason === "generation_changed") {
        this.cursor = Math.max(0, gap.oldestAvailableSequence - 1);
      }
      this.drainBuffered();
      return;
    }

    if (this.resyncInFlight) {
      return;
    }

    this.resyncCount += 1;
    let initial: Promise<SnapshotResyncResult | number | void>;
    try {
      initial = Promise.resolve(this.options.onSnapshotResync(gap));
    } catch (error) {
      initial = Promise.reject(error);
    }

    const resyncPromise = initial
      .then((result) => {
        if (!this.active) return;
        const snapshotSeq =
          typeof result === "number"
            ? result
            : result && typeof result.snapshotSeq === "number"
              ? result.snapshotSeq
              : gap.latestSequence;

        if (gap.reason === "cursor_ahead" || gap.reason === "generation_changed") {
          this.cursor = Math.max(0, Math.floor(snapshotSeq));
        } else {
          this.cursor = Math.max(this.cursor, Math.floor(snapshotSeq));
        }
      })
      .catch((error: unknown) => {
        const err = error instanceof Error ? error : new Error(String(error));
        this.options.onError?.(err);
      })
      .finally(() => {
        this.resyncInFlight = null;
        if (this.active) {
          this.drainBuffered();
        }
      });

    this.resyncInFlight = resyncPromise;
  }

  private drainBuffered(): void {
    if (this.bufferedDuringResync.length === 0) return;
    const queued = this.bufferedDuringResync.splice(0, this.bufferedDuringResync.length);
    queued.sort((a, b) => a.seq - b.seq);
    for (const event of queued) {
      if (!this.active) break;
      this.deliverEvent(event);
    }
  }
}

// ---------------------------------------------------------------------------
// Unified WorkspaceRpcClient
// ---------------------------------------------------------------------------

export interface WorkspaceRpcClientOptions {
  defaultTimeoutMs?: number;
  newRequestId?: () => string;
  autoReconnectStreamsOnConnect?: boolean;
}

function defaultRequestId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.bind(globalThis.crypto);
  if (randomUuid) return randomUuid();
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export class WorkspaceRpcClient {
  readonly protocol = WORKSPACE_RPC_PROTOCOL;
  readonly target: WorkspaceRpcTarget;
  readonly events: EventsNamespace;
  readonly sessions: SessionsNamespace;
  readonly git: GitNamespace;
  readonly files: FilesNamespace;
  readonly terminal: TerminalNamespace;
  readonly structuredChat: StructuredChatNamespace;
  readonly swarm: SwarmNamespace;
  readonly semanticReview: SemanticReviewNamespace;
  readonly verifyPr: VerifyPrNamespace;
  readonly automations: AutomationsNamespace;

  private readonly transport: WorkspaceRpcTransport;
  private readonly defaultTimeoutMs: number;
  private readonly newRequestId: () => string;
  private readonly activeStreams = new Set<ManagedResumableStream<unknown>>();
  private readonly stateListeners = new Set<(state: WorkspaceRpcConnectionState) => void>();
  private connectionState: WorkspaceRpcConnectionState = { status: "idle" };
  private detachTransportState: (() => void) | null = null;
  private closed = false;

  constructor(transport: WorkspaceRpcTransport, options: WorkspaceRpcClientOptions = {}) {
    this.transport = transport;
    this.target = transport.target;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.newRequestId = options.newRequestId ?? defaultRequestId;

    const autoReconnect = options.autoReconnectStreamsOnConnect ?? true;

    if (transport.onStateChange) {
      this.detachTransportState = transport.onStateChange((next) => {
        const prev = this.connectionState;
        this.connectionState = next;
        for (const listener of this.stateListeners) {
          listener(next);
        }
        if (
          autoReconnect &&
          next.status === "connected" &&
          (prev.status === "reconnecting" || prev.status === "disconnected")
        ) {
          void this.reconnectAllStreams();
        }
      });
    }

    this.events = this.createEventsNamespace();
    this.sessions = this.createSessionsNamespace();
    this.git = this.createGitNamespace();
    this.files = this.createFilesNamespace();
    this.terminal = this.createTerminalNamespace();
    this.structuredChat = this.createStructuredChatNamespace();
    this.swarm = this.createSwarmNamespace();
    this.semanticReview = this.createSemanticReviewNamespace();
    this.verifyPr = this.createVerifyPrNamespace();
    this.automations = this.createAutomationsNamespace();
  }

  hasCapability(capability: string): boolean {
    if (typeof this.transport.hasCapability === "function") {
      return this.transport.hasCapability(capability);
    }
    if (this.connectionState.status === "connected" && Array.isArray(this.connectionState.capabilities)) {
      return this.connectionState.capabilities.includes(capability);
    }
    return this.target.kind === "local";
  }

  get targetKey(): string {
    return workspaceRpcTargetKey(this.target);
  }

  get state(): WorkspaceRpcConnectionState {
    return this.connectionState;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onStateChange(listener: (state: WorkspaceRpcConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.connectionState);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  hello(): Promise<WorkspaceHelloResult> {
    return this.request<WorkspaceHelloResult>("rpc.hello", {
      protocol: WORKSPACE_RPC_PROTOCOL,
      targetKind: this.target.kind,
    });
  }

  async request<TResult = unknown, TParams = Record<string, unknown>>(
    method: string,
    params?: TParams,
    options: WorkspaceRpcRequestOptions = {},
  ): Promise<TResult> {
    if (this.closed) {
      throw new WorkspaceRpcClientError("client_closed", "WorkspaceRpcClient is closed", method);
    }

    const requestOptions: WorkspaceRpcRequestOptions = {
      timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.clientRequestId ? { clientRequestId: options.clientRequestId } : {}),
    };

    try {
      return await this.transport.request<TResult, TParams>(method, params, requestOptions);
    } catch (error) {
      if (error instanceof WorkspaceRpcClientError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new WorkspaceRpcClientError("transport_error", message, method, error);
    }
  }

  async mutate<TResult = unknown, TParams extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params: TParams,
    options: WorkspaceRpcRequestOptions = {},
  ): Promise<TResult> {
    const clientRequestId =
      options.clientRequestId ??
      (typeof params.clientRequestId === "string" ? params.clientRequestId : this.newRequestId());
    return this.request<TResult, TParams & { clientRequestId: string }>(
      method,
      { ...params, clientRequestId },
      { ...options, clientRequestId },
    );
  }

  async subscribe<TPayload = unknown>(
    channel: string,
    options: ResumableSubscribeOptions<TPayload>,
  ): Promise<ResumableStreamHandle> {
    if (this.closed) {
      throw new WorkspaceRpcClientError("client_closed", "WorkspaceRpcClient is closed", `subscribe:${channel}`);
    }

    const stream = new ManagedResumableStream<TPayload>(
      this.transport,
      channel,
      options,
      () => {
        this.activeStreams.delete(stream as ManagedResumableStream<unknown>);
      },
    );
    this.activeStreams.add(stream as ManagedResumableStream<unknown>);
    try {
      await stream.start();
      return stream;
    } catch (error) {
      this.activeStreams.delete(stream as ManagedResumableStream<unknown>);
      throw error;
    }
  }

  async reconnectAllStreams(): Promise<void> {
    if (this.closed) return;
    await Promise.all(Array.from(this.activeStreams, (stream) => stream.reconnect()));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const stream of Array.from(this.activeStreams)) {
      stream.unsubscribe();
    }
    this.activeStreams.clear();
    if (this.detachTransportState) {
      this.detachTransportState();
      this.detachTransportState = null;
    }
    this.connectionState = { status: "disconnected", reason: "closed" };
    for (const listener of this.stateListeners) {
      listener(this.connectionState);
    }
    this.stateListeners.clear();
    await this.transport.close?.();
  }

  private createSessionsNamespace(): SessionsNamespace {
    return {
      list: (params) => this.request<UnifiedSessionSummary[]>("sessions.list", params ?? {}),
      get: (sessionId) => this.request<UnifiedSessionSummary | null>("sessions.get", { sessionId }),
      create: (params) => this.mutate<UnifiedSessionSummary>("sessions.create", { ...(params ?? {}) }),
      update: (params) => this.mutate<UnifiedSessionSummary>("sessions.update", { ...params }),
      delete: (sessionId) => this.mutate<{ deleted: boolean }>("sessions.delete", { sessionId }),
      tabs: (sessionId) => this.request<UnifiedSessionTab[]>("sessions.tabs", { sessionId }),
      send: (params) => this.mutate<{ accepted: boolean; seq?: number }>("sessions.send", { ...params }),
      steer: (params) => this.mutate<{ accepted: boolean; seq?: number }>("sessions.steer", { ...params }),
      stop: (params) => this.mutate<{ stopped: boolean }>("sessions.stop", { ...params }),
      interrupt: (params) => this.request<{ interrupted: boolean }>("sessions.interrupt", params),
      subscribe: (options) =>
        this.subscribe(options.sessionId ? `sessions:${options.sessionId}` : "sessions", options),
    };
  }

  private createGitNamespace(): GitNamespace {
    return {
      status: (params) => this.request<UnifiedGitStatus>("git.status", params ?? {}),
      diff: (params) => this.request<UnifiedGitDiff>("git.diff", params ?? {}),
      branches: (params) => this.request<UnifiedGitBranch[]>("git.branches", params ?? {}),
      checkout: (params) => this.mutate<{ branch: string }>("git.checkout", { ...params }),
      commit: (params) => this.mutate<{ sha: string }>("git.commit", { ...params }),
      log: (params) => this.request<UnifiedGitCommitInfo[]>("git.log", params ?? {}),
      stage: (params) => this.mutate<{ staged: string[] }>("git.stage", { ...params }),
      unstage: (params) => this.mutate<{ unstaged: string[] }>("git.unstage", { ...params }),
    };
  }

  private createFilesNamespace(): FilesNamespace {
    return {
      list: (params) => this.request<UnifiedFileEntry[]>("files.list", params ?? {}),
      read: (params) => this.request<UnifiedFileReadResult>("files.read", params),
      write: (params) => this.mutate<{ bytesWritten: number }>("files.write", { ...params }),
      stat: (params) => this.request<UnifiedFileEntry | null>("files.stat", params),
      search: (params) => this.request<UnifiedFileSearchHit[]>("files.search", params),
      watch: ({ path, sessionId, ...subscribeOptions }) =>
        this.subscribe("files.watch", {
          ...subscribeOptions,
          sessionId,
          filter: {
            ...(subscribeOptions.filter ?? {}),
            ...(path !== undefined ? { path } : {}),
          },
        }),
    };
  }

  private createTerminalNamespace(): TerminalNamespace {
    return {
      list: (params) => this.request<UnifiedTerminalInfo[]>("terminal.list", params ?? {}),
      create: (params) => this.mutate<UnifiedTerminalInfo>("terminal.create", { ...(params ?? {}) }),
      write: (params) => this.request<{ accepted: boolean }>("terminal.write", params),
      resize: (params) => this.request<{ resized: boolean }>("terminal.resize", params),
      kill: (params) => this.mutate<{ killed: boolean }>("terminal.kill", { ...params }),
      snapshot: (params) => this.request<UnifiedTerminalSnapshot>("terminal.snapshot", params),
      subscribe: (options) =>
        this.subscribe(`terminal:${options.ptyId}`, {
          ...options,
          ptyId: options.ptyId,
        }),
    };
  }

  private createEventsNamespace(): EventsNamespace {
    return {
      tail: <TPayload = unknown>(params: WorkspaceTailParams) => {
        const tailLimit = params.tailLimit ?? params.maxItems ?? DEFAULT_TRANSCRIPT_TAIL_LIMIT;
        const tailMaxBytes =
          params.tailMaxBytes ?? params.maxBytes ?? DEFAULT_TRANSCRIPT_TAIL_MAX_BYTES;
        return this.request<WorkspaceTailResponse<TPayload>>("events.tail", {
          channel: params.channel,
          mode: "tail",
          tailLimit,
          tailMaxBytes,
          maxItems: tailLimit,
          maxBytes: tailMaxBytes,
          ...(params.beforeSeq !== undefined ? { beforeSeq: params.beforeSeq } : {}),
          ...(params.expectedTailHash !== undefined
            ? { expectedTailHash: params.expectedTailHash }
            : {}),
        });
      },
    };
  }

  private createStructuredChatNamespace(): StructuredChatNamespace {
    return {
      sendTurn: (params) => this.mutate<StructuredChatTurnResult>("structuredChat.sendTurn", { ...params }),
      streamTurn: ({ sessionId, tabId, ...options }) =>
        this.subscribe(`structuredChat:${sessionId}`, {
          ...options,
          sessionId,
          filter: {
            ...(options.filter ?? {}),
            ...(tabId !== undefined ? { tabId } : {}),
          },
        }),
      cancelTurn: (params) => this.mutate<{ cancelled: boolean }>("structuredChat.cancelTurn", { ...params }),
      decideTool: (params) => this.mutate<{ applied: boolean }>("structuredChat.decideTool", { ...params }),
      getTranscript: (params) => this.request<StructuredChatTranscript>("structuredChat.getTranscript", { ...params }),
      getTranscriptTail: async (params) => {
        const tailLimit = params.tailLimit ?? DEFAULT_TRANSCRIPT_TAIL_LIMIT;
        const tailMaxBytes = params.tailMaxBytes ?? DEFAULT_TRANSCRIPT_TAIL_MAX_BYTES;
        const channel = params.tabId
          ? `structuredChat:${params.sessionId}:${params.tabId}`
          : `structuredChat:${params.sessionId}`;
        try {
          const tailRaw = await this.request<unknown>("events.tail", {
            channel,
            sessionId: params.sessionId,
            ...(params.tabId !== undefined ? { tabId: params.tabId } : {}),
            mode: "tail",
            tailLimit,
            tailMaxBytes,
            maxItems: tailLimit,
            maxBytes: tailMaxBytes,
            ...(params.beforeSeq !== undefined ? { beforeSeq: params.beforeSeq } : {}),
            ...(params.expectedTailHash !== undefined
              ? { expectedTailHash: params.expectedTailHash }
              : {}),
          });
          const normalized = normalizeTailOrTranscriptResponse(
            tailRaw,
            params.sessionId,
            params.tabId,
          );
          if (normalized) {
            return normalized;
          }
        } catch (err: unknown) {
          if (!isUnsupportedTailMethodError(err)) {
            throw err;
          }
        }

        const fallbackRaw = await this.request<unknown>("structuredChat.getTranscript", {
          ...params,
          mode: "tail",
          tailLimit,
          tailMaxBytes,
        });
        return (
          normalizeTailOrTranscriptResponse(fallbackRaw, params.sessionId, params.tabId) ?? {
            sessionId: params.sessionId,
            ...(params.tabId !== undefined ? { tabId: params.tabId } : {}),
            mode: "tail",
            items: [],
            lastSeq: 0,
            hasMore: false,
            beforeSeq: null,
          }
        );
      },
      queueFollowUp: (params) => this.mutate<{ queuedId: string }>("structuredChat.queueFollowUp", { ...params }),
      subscribe: (options) =>
        this.subscribe(options.sessionId ? `structuredChat:${options.sessionId}` : "structuredChat", options),
    };
  }

  private createSwarmNamespace(): SwarmNamespace {
    const unwrapSnapshot = (
      res: UnifiedSwarmSnapshot | { snapshot: UnifiedSwarmSnapshot },
    ): UnifiedSwarmSnapshot => ("snapshot" in res ? res.snapshot : res);
    const unwrapMember = (
      res:
        | UnifiedSwarmMember
        | { member: UnifiedSwarmMember; keptWorktree?: string | null },
    ): UnifiedSwarmMember => {
      if ("member" in res) {
        return res.keptWorktree
          ? { ...res.member, keptWorktree: res.keptWorktree }
          : res.member;
      }
      return res;
    };
    const unwrapSticky = (
      res: UnifiedSwarmStickyConfig | { scopeKey?: string; config: UnifiedSwarmStickyConfig },
    ): UnifiedSwarmStickyConfig => ("config" in res ? res.config : res);

    return {
      list: async (params) => {
        const res = await this.request<
          UnifiedSwarmSummary[] | { swarms: UnifiedSwarmSummary[] }
        >("swarm.list", { ...(params ?? {}) });
        return Array.isArray(res) ? res : res.swarms;
      },
      getSnapshot: async (params) => {
        const wireParams = typeof params === "string" ? { swarmId: params } : { ...params };
        const res = await this.request<
          UnifiedSwarmSnapshot | { snapshot: UnifiedSwarmSnapshot }
        >("swarm.getSnapshot", wireParams);
        return unwrapSnapshot(res);
      },
      create: async (params) => {
        const res = await this.mutate<
          UnifiedSwarmSnapshot | { snapshot: UnifiedSwarmSnapshot }
        >("swarm.create", { ...params });
        return unwrapSnapshot(res);
      },
      postMessage: async (params) => {
        const res = await this.mutate<
          UnifiedSwarmMessage | { message: UnifiedSwarmMessage }
        >("swarm.postMessage", { ...params });
        return "message" in res ? res.message : res;
      },
      addWorker: async (params) => {
        const res = await this.mutate<
          UnifiedSwarmMember | { member: UnifiedSwarmMember }
        >("swarm.addWorker", { ...params });
        return unwrapMember(res);
      },
      killWorker: async (params) => {
        const res = await this.mutate<
          UnifiedSwarmMember | { member: UnifiedSwarmMember; keptWorktree?: string | null }
        >("swarm.killWorker", { ...params });
        return unwrapMember(res);
      },
      getSticky: async (params) => {
        const wireParams = typeof params === "string" ? { scopeKey: params } : { ...params };
        const res = await this.request<
          UnifiedSwarmStickyConfig | { scopeKey?: string; config: UnifiedSwarmStickyConfig }
        >("swarm.getSticky", wireParams);
        return unwrapSticky(res);
      },
      setSticky: async (params) => {
        const res = await this.mutate<
          UnifiedSwarmStickyConfig | { scopeKey?: string; config: UnifiedSwarmStickyConfig }
        >("swarm.setSticky", { ...params });
        return unwrapSticky(res);
      },
      subscribe: ({ swarmId, ...options }) =>
        this.subscribe(swarmId ? `swarm:${swarmId}` : "swarm", {
          ...options,
          filter: {
            ...(options.filter ?? {}),
            ...(swarmId !== undefined ? { swarmId } : {}),
          },
        }),
    };
  }

  private createSemanticReviewNamespace(): SemanticReviewNamespace {
    return {
      analyze: async <TReport = Record<string, unknown>>(
        params?: SemanticReviewAnalyzeRpcParams,
      ): Promise<TReport> => {
        const res = await this.request<TReport | { report: TReport }>(
          "semanticReview.analyze",
          { ...(params ?? {}) },
        );
        return res && typeof res === "object" && "report" in res
          ? (res as { report: TReport }).report
          : (res as TReport);
      },
      postComment: async <TResult = Record<string, unknown>>(
        params: SemanticReviewPostCommentRpcParams,
      ): Promise<TResult> => {
        return this.mutate<TResult>("semanticReview.postComment", { ...params });
      },
    };
  }

  private createVerifyPrNamespace(): VerifyPrNamespace {
    return {
      suggest: <TPlan = Record<string, unknown>>(params?: VerifyPrSuggestRpcParams) =>
        this.request<TPlan>("verifyPr.suggest", { ...(params ?? {}) }),
      run: <TRecord = Record<string, unknown>>(params: Record<string, unknown>) =>
        this.mutate<TRecord>("verifyPr.run", { ...params }),
      status: <TRecord = Record<string, unknown>>(runId: string) =>
        this.request<TRecord>("verifyPr.status", { runId }),
      cancel: <TRecord = Record<string, unknown>>(runId: string) =>
        this.mutate<TRecord>("verifyPr.cancel", { runId }),
      list: async <TSummary = Record<string, unknown>>(
        params?: VerifyPrListRpcParams,
      ): Promise<TSummary[]> => {
        const res = await this.request<TSummary[] | { runs: TSummary[] }>(
          "verifyPr.list",
          { ...(params ?? {}) },
        );
        return Array.isArray(res) ? res : res.runs;
      },
    };
  }

  private createAutomationsNamespace(): AutomationsNamespace {
    return {
      pendingReviews: {
        list: <TResponse = Record<string, unknown>>(params?: { automationId?: string }) =>
          this.request<TResponse>("automations.pendingReviews.list", { ...(params ?? {}) }),
        approve: async <TReview = Record<string, unknown>>(params: {
          automationId: string;
          reviewId: string;
          expectedVersion: string;
        }): Promise<TReview> => {
          const res = await this.mutate<TReview | { review: TReview }>(
            "automations.pendingReviews.approve",
            { ...params },
          );
          return res && typeof res === "object" && "review" in res
            ? (res as { review: TReview }).review
            : (res as TReview);
        },
        reject: async (params: {
          automationId: string;
          reviewId: string;
          expectedVersion: string;
        }): Promise<boolean> => {
          const res = await this.mutate<boolean | { rejected: boolean }>(
            "automations.pendingReviews.reject",
            { ...params },
          );
          return typeof res === "boolean" ? res : Boolean(res?.rejected);
        },
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Hash-Chained Tail-First Transcript Sync (pure-TS SHA-256 + lazy paginator)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Synchronous pure-TS SHA-256 hex digest matching Rust `sha2::Sha256` bit-for-bit. */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLenHi = Math.floor(bytes.length / 0x20000000);
  const bitLenLo = (bytes.length << 3) >>> 0;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

/** Deterministic canonical JSON serialization with sorted object keys. */
export function canonicalJsonString(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonString(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonString(obj[k])}`);
  return `{${entries.join(",")}}`;
}

let cachedGenesisHash: string | null = null;

/** Genesis digest anchoring an empty transcript hash chain. */
export function transcriptChainGenesisHash(): string {
  if (cachedGenesisHash === null) {
    cachedGenesisHash = sha256Hex(TRANSCRIPT_CHAIN_GENESIS_SEED);
  }
  return cachedGenesisHash;
}

/**
 * Extend a rolling SHA-256 event hash chain matching Rust
 * `workspace_rpc_uds::extend_event_chain_hash` bit-for-bit.
 */
export function extendEventChainHash(
  prevHash: string,
  envelope: Pick<WorkspaceTailEventEnvelope, "seq" | "channel" | "eventType" | "payload">,
): string {
  const canonicalPayload = canonicalJsonString(envelope.payload);
  return sha256Hex(
    `${prevHash}|${envelope.seq}|${envelope.channel}|${envelope.eventType}|${canonicalPayload}`,
  );
}

/** Compute the rolling SHA-256 hash chain over canonical `events.tail` envelopes. */
export function computeEventChainHash(
  events: readonly Pick<WorkspaceTailEventEnvelope, "seq" | "channel" | "eventType" | "payload">[],
  seedHash = transcriptChainGenesisHash(),
): string {
  let rolling = seedHash;
  for (const ev of events) {
    rolling = extendEventChainHash(rolling, ev);
  }
  return rolling;
}

/** Extend a rolling transcript hash chain by one transcript item. */
export function extendTranscriptItemChainHash(
  prevHash: string,
  item: StructuredChatTranscriptItem,
): string {
  return sha256Hex(
    `${prevHash}|${item.seq}|${item.id}|${item.role}|${item.content}|${item.toolName ?? ""}|${item.status ?? ""}`,
  );
}

/** Compute the rolling SHA-256 hash chain over a sequence of transcript items. */
export function computeTranscriptChainHash(
  items: readonly StructuredChatTranscriptItem[],
  seedHash = transcriptChainGenesisHash(),
): string {
  let rolling = seedHash;
  for (const item of items) {
    rolling = extendTranscriptItemChainHash(rolling, item);
  }
  return rolling;
}

function isUnsupportedTailMethodError(err: unknown): boolean {
  if (err instanceof WorkspaceRpcClientError) {
    const code = err.code.toLowerCase();
    if (
      code === "method_not_found" ||
      code === "unknown_method" ||
      code === "unsupported" ||
      code === "not_implemented"
    ) {
      return true;
    }
  }
  const msg = (
    err instanceof Error ? err.message : typeof err === "string" ? err : String(err)
  ).toLowerCase();
  return (
    msg.includes("method_not_found") ||
    msg.includes("unknown workspace rpc method") ||
    msg.includes("unknown method") ||
    msg.includes("not supported") ||
    msg.includes("not implemented")
  );
}

function isTranscriptRole(value: unknown): value is StructuredChatTranscriptItem["role"] {
  return value === "user" || value === "assistant" || value === "tool" || value === "system";
}

/** Project a canonical `WorkspaceTailEventEnvelope` into a `StructuredChatTranscriptItem`. */
export function transcriptItemFromTailEvent(
  event: WorkspaceTailEventEnvelope,
): StructuredChatTranscriptItem {
  const obj =
    event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
      ? (event.payload as Record<string, unknown>)
      : null;
  const id =
    (typeof obj?.id === "string" && obj.id.length > 0 ? obj.id : null) ??
    event.eventId ??
    `ev-${event.seq}`;
  const role: StructuredChatTranscriptItem["role"] = isTranscriptRole(obj?.role)
    ? obj.role
    : event.eventType.includes("tool")
      ? "tool"
      : event.eventType.includes("user")
        ? "user"
        : event.eventType.includes("system")
          ? "system"
          : "assistant";
  const content =
    typeof obj?.content === "string"
      ? obj.content
      : typeof obj?.text === "string"
        ? obj.text
        : typeof event.payload === "string"
          ? event.payload
          : canonicalJsonString(event.payload);
  return {
    id,
    role,
    content,
    seq: event.seq,
    ...(typeof event.timestampMs === "number"
      ? { timestampMs: event.timestampMs }
      : typeof obj?.timestampMs === "number"
        ? { timestampMs: obj.timestampMs }
        : {}),
    ...(typeof obj?.toolName === "string" ? { toolName: obj.toolName } : {}),
    ...(typeof obj?.status === "string" ? { status: obj.status } : {}),
  };
}

/**
 * Normalize either a canonical Rust `events.tail` response (`events[]`) or a
 * legacy `structuredChat.getTranscript` response (`items[]`) into one unified
 * `StructuredChatTranscript` shape.
 */
export function normalizeTailOrTranscriptResponse(
  raw: unknown,
  sessionId: string,
  tabId?: string,
): StructuredChatTranscript | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;

  if (Array.isArray(candidate.events)) {
    const events = candidate.events as WorkspaceTailEventEnvelope[];
    const items = events.map(transcriptItemFromTailEvent);
    const latestSeq =
      typeof candidate.latestSequence === "number"
        ? candidate.latestSequence
        : typeof candidate.lastSeq === "number"
          ? candidate.lastSeq
          : items.length > 0
            ? items[items.length - 1].seq
            : 0;
    const hasMore = Boolean(candidate.hasMore);
    const beforeSeq =
      typeof candidate.beforeSeq === "number"
        ? candidate.beforeSeq
        : candidate.beforeSeq === null
          ? null
          : hasMore && items.length > 0
            ? items[0].seq
            : null;
    return {
      sessionId,
      ...(tabId !== undefined ? { tabId } : {}),
      mode: "tail",
      items,
      events,
      lastSeq: latestSeq,
      hasMore,
      historyGap: Boolean(candidate.historyGap),
      ...(typeof candidate.prefixHash === "string" ? { prefixHash: candidate.prefixHash } : {}),
      ...(typeof candidate.tailHash === "string" ? { tailHash: candidate.tailHash } : {}),
      beforeSeq,
      ...(typeof candidate.totalBytes === "number" ? { totalBytes: candidate.totalBytes } : {}),
      truncatedByBytes: Boolean(candidate.truncatedByBytes),
      oversizedItem: Boolean(candidate.oversizedItem),
      prefixHashMismatch: Boolean(candidate.prefixHashMismatch),
    };
  }

  if (Array.isArray(candidate.items)) {
    const transcript = candidate as unknown as StructuredChatTranscript;
    return {
      ...transcript,
      sessionId: transcript.sessionId || sessionId,
      ...(tabId !== undefined && transcript.tabId === undefined ? { tabId } : {}),
    };
  }

  return null;
}

export interface TailPageLinkVerification {
  valid: boolean;
  computedTailHash: string;
  reason?: "server_mismatch" | "prefix_hash_mismatch" | "internal_chain_mismatch";
}

/**
 * Verify that an older transcript page returned for `beforeSeq` chains cleanly
 * into the previously observed `expectedPrefixHash`. Uses canonical Rust
 * `extendEventChainHash` whenever `events` are present (the unified `events.tail`
 * contract) and falls back to item hashing for legacy transcript responses.
 */
export function verifyTailPageLink(
  olderPage: Pick<
    StructuredChatTranscript,
    "items" | "events" | "prefixHash" | "tailHash" | "prefixHashMismatch"
  >,
  expectedPrefixHash: string,
): TailPageLinkVerification {
  const seed = olderPage.prefixHash ?? transcriptChainGenesisHash();
  const computedTailHash = Array.isArray(olderPage.events)
    ? computeEventChainHash(olderPage.events, seed)
    : computeTranscriptChainHash(olderPage.items, seed);

  if (olderPage.prefixHashMismatch) {
    return { valid: false, computedTailHash, reason: "server_mismatch" };
  }
  if (olderPage.tailHash !== undefined && olderPage.tailHash !== computedTailHash) {
    return { valid: false, computedTailHash, reason: "internal_chain_mismatch" };
  }
  const effectiveTailHash = olderPage.tailHash ?? computedTailHash;
  if (effectiveTailHash !== expectedPrefixHash) {
    return { valid: false, computedTailHash: effectiveTailHash, reason: "prefix_hash_mismatch" };
  }
  return { valid: true, computedTailHash: effectiveTailHash };
}

export interface TailFirstTranscriptSyncOptions {
  sessionId: string;
  tabId?: string;
  tailLimit?: number;
  tailMaxBytes?: number;
  onDivergence?: (info: {
    reason: "server_mismatch" | "prefix_hash_mismatch" | "internal_chain_mismatch";
    expectedPrefixHash: string;
    actualTailHash: string;
    beforeSeq: number;
  }) => void;
}

export interface TailFirstTranscriptSyncState {
  items: readonly StructuredChatTranscriptItem[];
  events: readonly WorkspaceTailEventEnvelope[];
  lastSeq: number;
  beforeSeq: number | null;
  hasMore: boolean;
  historyGap: boolean;
  oversizedItem: boolean;
  truncatedByBytes: boolean;
  prefixHash: string | null;
  tailHash: string | null;
  divergenceDetected: boolean;
  loading: boolean;
  pagesLoaded: number;
}

/**
 * Invisible data-layer controller for hash-chained tail-first transcript
 * hydration and lazy backward pagination on scroll.
 */
export class TailFirstTranscriptSync {
  private readonly tailLimit: number;
  private readonly tailMaxBytes: number;
  private items: StructuredChatTranscriptItem[] = [];
  private events: WorkspaceTailEventEnvelope[] = [];
  private lastSeq = 0;
  private beforeSeq: number | null = null;
  private hasMore = false;
  private historyGap = false;
  private oversizedItem = false;
  private truncatedByBytes = false;
  private prefixHash: string | null = null;
  private tailHash: string | null = null;
  private divergenceDetected = false;
  private loading = false;
  private pagesLoaded = 0;

  constructor(
    private readonly client: Pick<WorkspaceRpcClient, "structuredChat">,
    private readonly options: TailFirstTranscriptSyncOptions,
  ) {
    this.tailLimit = Math.max(1, options.tailLimit ?? DEFAULT_TRANSCRIPT_TAIL_LIMIT);
    this.tailMaxBytes = Math.max(256, options.tailMaxBytes ?? DEFAULT_TRANSCRIPT_TAIL_MAX_BYTES);
  }

  getState(): TailFirstTranscriptSyncState {
    return {
      items: this.items,
      events: this.events,
      lastSeq: this.lastSeq,
      beforeSeq: this.beforeSeq,
      hasMore: this.hasMore,
      historyGap: this.historyGap,
      oversizedItem: this.oversizedItem,
      truncatedByBytes: this.truncatedByBytes,
      prefixHash: this.prefixHash,
      tailHash: this.tailHash,
      divergenceDetected: this.divergenceDetected,
      loading: this.loading,
      pagesLoaded: this.pagesLoaded,
    };
  }

  /**
   * Seed the synchronizer from a locally cached replica transcript so cached
   * opens still support lazy backward pagination (`loadOlder`) without forcing
   * an extra eager tail round-trip before subscribing.
   */
  seedFromCache(
    items: readonly StructuredChatTranscriptItem[],
    lastSeq: number,
  ): TailFirstTranscriptSyncState {
    const sorted = [...items].sort((a, b) => a.seq - b.seq);
    this.items = sorted;
    this.events = [];
    this.lastSeq = Math.max(lastSeq, sorted.length > 0 ? sorted[sorted.length - 1].seq : 0);
    const oldestSeq = sorted.length > 0 ? sorted[0].seq : null;
    this.hasMore = oldestSeq !== null && oldestSeq > 1;
    this.beforeSeq = this.hasMore ? oldestSeq : null;
    this.historyGap = false;
    this.oversizedItem = false;
    this.truncatedByBytes = false;
    this.prefixHash = null;
    this.tailHash = null;
    this.divergenceDetected = false;
    return this.getState();
  }

  /** Hydrate only the newest bounded tail slice so giant sessions open instantaneously. */
  async hydrateTail(): Promise<TailFirstTranscriptSyncState> {
    this.loading = true;
    try {
      let page = await this.client.structuredChat.getTranscriptTail({
        sessionId: this.options.sessionId,
        ...(this.options.tabId !== undefined ? { tabId: this.options.tabId } : {}),
        tailLimit: this.tailLimit,
        tailMaxBytes: this.tailMaxBytes,
      });
      if (page.oversizedItem && page.items.length === 0) {
        const expandedBytes = Math.max(this.tailMaxBytes * 8, 512 * 1024);
        if (expandedBytes > this.tailMaxBytes) {
          page = await this.client.structuredChat.getTranscriptTail({
            sessionId: this.options.sessionId,
            ...(this.options.tabId !== undefined ? { tabId: this.options.tabId } : {}),
            tailLimit: 1,
            tailMaxBytes: expandedBytes,
          });
        }
        if (page.oversizedItem && page.items.length === 0) {
          page = await this.client.structuredChat.getTranscript({
            sessionId: this.options.sessionId,
            ...(this.options.tabId !== undefined ? { tabId: this.options.tabId } : {}),
          });
        }
      }
      this.applyFreshTail(page);
    } finally {
      this.loading = false;
    }
    return this.getState();
  }

  /**
   * Lazily load the next older page using `beforeSeq` and verify that its
   * rolling `tailHash` matches our current `prefixHash`.
   */
  async loadOlder(): Promise<{ loaded: number; diverged: boolean; state: TailFirstTranscriptSyncState }> {
    if (this.loading || !this.hasMore || this.beforeSeq === null || this.divergenceDetected) {
      return { loaded: 0, diverged: this.divergenceDetected, state: this.getState() };
    }
    this.loading = true;
    const requestedBeforeSeq = this.beforeSeq;
    const expectedPrefixHash = this.prefixHash;
    let loaded = 0;
    let diverged = false;
    try {
      const older = await this.client.structuredChat.getTranscriptTail({
        sessionId: this.options.sessionId,
        ...(this.options.tabId !== undefined ? { tabId: this.options.tabId } : {}),
        tailLimit: this.tailLimit,
        tailMaxBytes: this.tailMaxBytes,
        beforeSeq: requestedBeforeSeq,
        ...(expectedPrefixHash !== null ? { expectedTailHash: expectedPrefixHash } : {}),
      });

      if (expectedPrefixHash !== null) {
        const verification = verifyTailPageLink(older, expectedPrefixHash);
        if (!verification.valid) {
          this.divergenceDetected = true;
          diverged = true;
          this.options.onDivergence?.({
            reason: verification.reason ?? "prefix_hash_mismatch",
            expectedPrefixHash,
            actualTailHash: verification.computedTailHash,
            beforeSeq: requestedBeforeSeq,
          });
        }
      }

      if (!diverged) {
        const existingSeqs = new Set(this.items.map((item) => item.seq));
        const olderUnique = older.items.filter((item) => !existingSeqs.has(item.seq));
        this.items = [...olderUnique, ...this.items].sort((a, b) => a.seq - b.seq);
        if (Array.isArray(older.events)) {
          const existingEvSeqs = new Set(this.events.map((ev) => ev.seq));
          const olderEvents = older.events.filter((ev) => !existingEvSeqs.has(ev.seq));
          this.events = [...olderEvents, ...this.events].sort((a, b) => a.seq - b.seq);
        }
        this.prefixHash = older.prefixHash ?? null;
        this.historyGap = Boolean(older.historyGap);
        this.oversizedItem = Boolean(older.oversizedItem);
        this.truncatedByBytes = Boolean(older.truncatedByBytes);
        this.hasMore = Boolean(older.hasMore) && !this.historyGap;
        this.beforeSeq = this.hasMore
          ? (older.beforeSeq ?? (this.items.length > 0 ? this.items[0].seq : null))
          : null;
        this.pagesLoaded += 1;
        loaded = olderUnique.length;
      }
    } finally {
      this.loading = false;
    }
    return { loaded, diverged, state: this.getState() };
  }

  /** Reset divergence state and re-hydrate cleanly from the latest tail. */
  async resync(): Promise<TailFirstTranscriptSyncState> {
    this.divergenceDetected = false;
    return this.hydrateTail();
  }

  private applyFreshTail(page: StructuredChatTranscript): void {
    const sorted = [...page.items].sort((a, b) => a.seq - b.seq);
    const sortedEvents = Array.isArray(page.events)
      ? [...page.events].sort((a, b) => a.seq - b.seq)
      : [];
    this.items = sorted;
    this.events = sortedEvents;
    this.lastSeq = page.lastSeq;
    this.historyGap = Boolean(page.historyGap);
    this.oversizedItem = Boolean(page.oversizedItem);
    this.truncatedByBytes = Boolean(page.truncatedByBytes);
    this.hasMore = Boolean(page.hasMore) && !this.historyGap;
    this.beforeSeq = this.hasMore
      ? (page.beforeSeq ?? (sorted.length > 0 ? sorted[0].seq : null))
      : null;
    this.prefixHash = page.prefixHash ?? null;
    this.tailHash =
      page.tailHash ??
      (page.prefixHash !== undefined
        ? Array.isArray(page.events)
          ? computeEventChainHash(sortedEvents, page.prefixHash)
          : computeTranscriptChainHash(sorted, page.prefixHash)
        : null);
    this.divergenceDetected = Boolean(page.prefixHashMismatch);
    this.pagesLoaded = 1;
  }
}
