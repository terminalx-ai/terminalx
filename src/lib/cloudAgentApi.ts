import { invoke } from "@tauri-apps/api/core";
import type { AgentEvent } from "@/types/events";
import type { AgentProcessState, AgentTabInfo, AgentTabReset, AgentTabStatus, HeldFollowUpInfo } from "@terminalx/portable/workspace";

export type { AgentProcessState, AgentTabInfo, AgentTabStatus };

/**
 * The desktop's half of the cloud agent command mailbox and transcript
 * checkpoints (docs/CLOUD-AGENT-TABS.md). The Rust side encrypts commands
 * with the workspace content key, keeps the outbox durably and resends it
 * byte for byte; the web view only ever sees plaintext it wrote itself and
 * decrypted projections, never a key.
 */
export interface CloudAgentScope {
  organizationId: string;
  workspaceId: string;
}

/** `follow-up` (#1328): a change to a follow-up the runtime holds, on a runtime with `follow-ups/1`. */
export type OutboxKind = "send" | "steer" | "stop" | "permission-decision" | "follow-up";
export type OutboxState = "unsent" | "queued" | "leased" | "applied" | "rejected" | "cancelled" | "outcome-unknown" | "expired";
/** What enqueueing did to the workspace's compute (contract §11.2). */
export type WakeResult = "not-requested" | "not-needed" | "queued" | "in-progress" | "unavailable";

export const TERMINAL_OUTBOX_STATES: ReadonlySet<OutboxState> = new Set(["applied", "rejected", "cancelled", "outcome-unknown", "expired"]);

export interface OutboxEntry {
  clientCommandId: string;
  tabId: string;
  kind: OutboxKind;
  /** From the local plaintext, for display. */
  text?: string | null;
  /** How many images the message carries (PRO-22); absent when none. */
  images?: number;
  /** How many other files it carries (#1329); absent when none. */
  files?: number;
  requestId?: string | null;
  state: OutboxState;
  wake?: WakeResult | null;
  outcome?: string | null;
  category?: string | null;
  /** The runtime's decrypted receipt. */
  receipt?: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
  /** The last delivery error while the entry is still unsent. */
  error?: string | null;
  /** Local-only link to the failed command this entry explicitly retried via "Send again" (S9). */
  retryOf?: string | null;
}

/** An image the runtime already holds (`session.attach`), as a message names it. */
export interface CloudImageRef {
  id: string;
  mediaType: string;
  name?: string;
}

/** A file other than an image the runtime already holds (`session.attach` with `kind: "file"`), as a message names it. */
export interface CloudFileRef {
  id: string;
  name: string;
  mediaType?: string;
}

/** The plaintext of a command, without its `v`. */
export type OutboxPayload =
  | { text: string; model?: string; effort?: string | null; mode?: string; images?: CloudImageRef[]; files?: CloudFileRef[] }
  | { requestId: string; optionId: string; message?: string }
  | { requestId: string; answers: Record<string, string> }
  | FollowUpChange
  | Record<string, never>;

/**
 * A change to a held follow-up (#1328), named by the id of the command that
 * sent it: new text, out of the queue unsent, or first in line with the
 * running turn interrupted.
 */
export type FollowUpChange =
  | { op: "edit"; followUpId: string; text: string }
  | { op: "withdraw"; followUpId: string }
  | { op: "release"; followUpId: string }
  | { op: "move"; followUpId: string; beforeId: string | null }
  | { op: "pause"; paused: boolean };

export interface CheckpointMeta {
  tabId: string;
  epoch: number;
  version: number;
  schemaVersion?: number;
  keyId?: string;
  sha256?: string;
  byteSize?: number;
  runtimeGeneration?: number;
  createdAt?: number;
}

/** A decrypted checkpoint projection, schema 1. */
export interface Projection {
  sessionCreated?: string | null;
  sessionLastMessageAt?: string | null;
  sessionHasMessages?: boolean;
  created?: string;
  lastMessageAt?: string | null;
  hasMessages?: boolean;
  v: 1;
  sessionId: string;
  tabId: string;
  title: string | null;
  harness: string;
  model: string;
  effort: string | null;
  /** Asked for and not running yet; absent when nothing is waiting, and from older runtimes. */
  requestedModel?: string | null;
  requestedEffort?: string | null;
  permissionMode: string;
  requestedPermissionMode?: string | null;
  status: AgentTabStatus;
  process: AgentProcessState;
  events: AgentEvent[];
  truncated: boolean;
  followUps: HeldFollowUpInfo[];
  /** The follow-ups wait until the queue is resumed (`follow-ups/2`); absent when they do not. */
  followUpsPaused?: boolean;
  updatedAt: number;
  /** Which history `events` are of, after a reset rewrote it (#1326); absent before the tab's first. */
  history?: string | null;
  /** What the tab's last reset did (#1326). */
  reset?: AgentTabReset | null;
  /** The tab's session, from runtimes with CS-12; sealed with the rest of the projection. */
  session?: { title: string; branch: string | null };
}

export interface Checkpoint {
  epoch: number;
  version: number;
  projection: Projection;
}

/** What the desktop keeps of a tab between runs. */
export interface CachedTab {
  tab: AgentTabInfo;
  /** Committed events in seq order. */
  events: AgentEvent[];
  /** The live stream's resume point (bound to a runtime generation). */
  cursor: string | null;
  /** The newest checkpoint applied. */
  checkpoint: { epoch: number; version: number } | null;
  unread: boolean;
  completed: boolean;
  /** Model, effort or mode chosen offline, still to go with the next send. */
  pendingConfig?: { model?: string; effort?: string | null; mode?: string } | null;
  /** Unsent composer text. */
  draft?: string;
  updatedAt: number;
}

/** The API's refusal of a `wake: false` command for a workspace that is not running. Nothing was stored. */
export const WORKSPACE_STOPPED = "cloud_workspace_stopped";
/** A wait for a connection that cannot come: its workspace needs attention or was deleted (#1582). */
export const WORKSPACE_NOT_REACHABLE = "cloud_workspace_not_reachable";

export const cloudAgentApi = {
  /**
   * `wake: false` (PRO-89, only for a server that takes it): nothing is
   * started. For a workspace that is not running the command is not stored,
   * here or there, and the call fails with `WORKSPACE_STOPPED`.
   */
  enqueue: (scope: CloudAgentScope, tabId: string, kind: OutboxKind, payload: OutboxPayload, options: { wake?: boolean } = {}) =>
    invoke<OutboxEntry>("cloud_agent_enqueue", { ...scope, tabId, kind, payload, ...(options.wake === false ? { wake: false } : {}) }),
  decide: (
    scope: CloudAgentScope,
    tabId: string,
    decision: { requestId: string; optionId: string; message?: string } | { requestId: string; answers: Record<string, string> },
    options: { wake?: boolean } = {},
  ) => invoke<OutboxEntry>("cloud_agent_enqueue", { ...scope, tabId, kind: "permission-decision", payload: decision, ...(options.wake === false ? { wake: false } : {}) }),
  outbox: (scope: CloudAgentScope, tabId?: string) => invoke<OutboxEntry[]>("cloud_agent_outbox", { ...scope, tabId: tabId ?? null }),
  outboxSync: (scope: CloudAgentScope) => invoke<OutboxEntry[]>("cloud_agent_outbox_sync", { ...scope }),
  cancel: (scope: CloudAgentScope, clientCommandId: string) => invoke<OutboxEntry>("cloud_agent_cancel", { ...scope, clientCommandId }),
  dismiss: (scope: CloudAgentScope, clientCommandId: string) => invoke<OutboxEntry>("cloud_agent_cancel", { ...scope, clientCommandId, dismiss: true }),
  checkpoints: (scope: CloudAgentScope) => invoke<CheckpointMeta[]>("cloud_agent_checkpoints", { ...scope }),
  checkpoint: (scope: CloudAgentScope, tabId: string, after?: { epoch: number; version: number } | null) =>
    invoke<Checkpoint | null>("cloud_agent_checkpoint", {
      ...scope,
      tabId,
      afterEpoch: after?.epoch ?? null,
      afterVersion: after?.version ?? null,
    }),
  hasKey: (scope: CloudAgentScope) => invoke<boolean>("cloud_agent_has_key", { ...scope }),
  /**
   * `account` is the one the cache is read or written for (the status's
   * `context.account`): the native side refuses it once another account is
   * signed in, so a save queued before a user change never lands in the
   * next account's cache.
   */
  cacheLoad: (account: string, scope: CloudAgentScope) => invoke<{ tabs: Record<string, CachedTab> }>("cloud_agent_cache_load", { account, ...scope }),
  cacheSave: (account: string, scope: CloudAgentScope, tabId: string, entry: CachedTab | null) => invoke<void>("cloud_agent_cache_save", { account, ...scope, tabId, entry }),
};
