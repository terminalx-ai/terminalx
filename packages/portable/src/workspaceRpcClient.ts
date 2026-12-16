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
  | { status: "connected"; protocol: string; generation?: number; latestSequence?: number }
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

export interface StructuredChatTranscriptItem {
  id: string;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  seq: number;
  timestampMs?: number;
  toolName?: string;
  status?: string;
}

export interface StructuredChatTranscript {
  sessionId: string;
  tabId?: string;
  items: StructuredChatTranscriptItem[];
  lastSeq: number;
  hasMore?: boolean;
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

export interface StructuredChatNamespace {
  sendTurn(params: StructuredChatTurnRequest): Promise<StructuredChatTurnResult>;
  streamTurn<TPayload = unknown>(
    options: ResumableSubscribeOptions<TPayload> & { sessionId: string; tabId?: string },
  ): Promise<ResumableStreamHandle>;
  cancelTurn(params: { sessionId: string; tabId?: string; turnId?: string }): Promise<{ cancelled: boolean }>;
  decideTool(params: StructuredChatToolDecision): Promise<{ applied: boolean }>;
  getTranscript(params: { sessionId: string; tabId?: string; afterSequence?: number; limit?: number }): Promise<StructuredChatTranscript>;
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
  readonly sessions: SessionsNamespace;
  readonly git: GitNamespace;
  readonly files: FilesNamespace;
  readonly terminal: TerminalNamespace;
  readonly structuredChat: StructuredChatNamespace;
  readonly swarm: SwarmNamespace;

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

    this.sessions = this.createSessionsNamespace();
    this.git = this.createGitNamespace();
    this.files = this.createFilesNamespace();
    this.terminal = this.createTerminalNamespace();
    this.structuredChat = this.createStructuredChatNamespace();
    this.swarm = this.createSwarmNamespace();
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
      getTranscript: (params) => this.request<StructuredChatTranscript>("structuredChat.getTranscript", params),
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
}
