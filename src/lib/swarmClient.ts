/**
 * Live Swarm Board Tauri IPC Client & React Hook (PRO-616).
 *
 * Bridges the pure-Rust `swarm_board` runtime (`swarm_*` commands + live
 * `swarm_board_event` pushes) directly into the `SwarmBoardState` model from
 * `src/lib/swarmBoard.ts` so `SwarmBoardView` renders live updates in real time.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  workspaceConnection,
  type WorkspaceTarget,
} from "@/lib/api";
import type {
  RuntimeSwarmBoardEvent,
  RuntimeSwarmMachineTarget,
  RuntimeSwarmMessage,
  RuntimeSwarmSnapshot,
  WorkspaceRpcClient,
} from "@terminalx/portable/workspace";
import {
  markSwarmBoardRead,
  normalizeHandle,
  type PublishedSwarmOverview,
  type SwarmBoardState,
  type SwarmGoalThread,
  type SwarmHostStats,
  type SwarmMachineTarget,
  type SwarmMessage,
  type SwarmOverview,
  type SwarmOverviewGoal,
  type SwarmOverviewTask,
  type SwarmOverviewTaskProgress,
  type SwarmOverviewTaskState,
  type SwarmOverviewThread,
  type SwarmWakeMode,
  type SwarmWorker,
  type SwarmWorkerState,
} from "@/lib/swarmBoard";

export type {
  PublishedSwarmOverview,
  SwarmHostStats,
  SwarmOverview,
  SwarmOverviewGoal,
  SwarmOverviewTask,
  SwarmOverviewTaskProgress,
  SwarmOverviewTaskState,
  SwarmOverviewThread,
  SwarmWakeMode,
};

export const SWARM_BOARD_EVENT = "swarm_board_event";

export type SwarmWorkspaceMode = "inherit" | "share" | "branch";

export type SwarmPlanTaskStatus = "pending" | "inProgress" | "done" | "blocked" | "skipped";

export interface SwarmPlanTask {
  id: string;
  title: string;
  status: SwarmPlanTaskStatus;
  owner?: string;
  dependsOn: string[];
  threadId?: string;
}

export interface SwarmMember extends SwarmWorker {
  role: string;
  workspaceMode: SwarmWorkspaceMode;
  worktreePath?: string;
  lastPostSeq: number;
  brief?: string;
}

export interface SwarmPlan {
  swarmId: string;
  title: string;
  goal: string;
  rootDir: string;
  createdAt: string;
  updatedAt: string;
  members: SwarmMember[];
  tasks: SwarmPlanTask[];
  threads: SwarmGoalThread[];
  lastReadSeq: number;
}

/** Full snapshot returned by `swarm_create` / `swarm_get_snapshot` (assignable to `SwarmBoardState`). */
export interface SwarmSnapshot extends SwarmBoardState {
  goal: string;
  rootDir: string;
  workers: SwarmMember[];
  tasks: SwarmPlanTask[];
  overview?: PublishedSwarmOverview | null;
  hostStats?: SwarmHostStats | null;
  supersededBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SwarmSummary {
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

export type SwarmBoardEvent =
  | {
      kind: "swarmCreated";
      swarmId: string;
      title: string;
      goal: string;
    }
  | {
      kind: "messagePosted";
      swarmId: string;
      message: SwarmMessage;
    }
  | {
      kind: "memberAdded";
      swarmId: string;
      member: SwarmMember;
    }
  | {
      kind: "memberStateChanged";
      swarmId: string;
      name: string;
      state: SwarmWorkerState;
    }
  | {
      kind: "memberKilled";
      swarmId: string;
      name: string;
    }
  | {
      kind: "planUpdated";
      swarmId: string;
      goal: string;
      tasks: SwarmPlanTask[];
      threads: SwarmGoalThread[];
    }
  | {
      kind: "overviewPublished";
      swarmId: string;
      overview: PublishedSwarmOverview;
    }
  | {
      kind: "memberModelSwitched";
      swarmId: string;
      name: string;
      model: string;
      agent?: string;
      effort?: string;
      desiredModel?: string;
      appliedModel?: string;
    }
  | {
      kind: "hostStatsUpdated";
      swarmId: string;
      hostStats: SwarmHostStats;
    };

export interface CreateSwarmInput {
  title: string;
  goal: string;
  rootDir?: string;
  coordinatorAgent?: string;
  coordinatorModel?: string;
  coordinatorEffort?: string;
  sessionId?: string;
  tabId?: string;
  projectId?: string;
  newTask?: boolean;
  force?: boolean;
}

export interface AddSwarmWorkerInput {
  swarmId: string;
  name: string;
  brief: string;
  role?: string;
  agent?: string;
  model?: string;
  effort?: string;
  workspaceMode?: SwarmWorkspaceMode;
  machineTarget?: SwarmMachineTarget;
  /** Which of the target machine's projects the worker is for: its id, name or path there. */
  project?: string;
  ownedSlice?: string;
  threadId?: string;
  sessionId?: string;
  tabId?: string;
  cwd?: string;
  baseRef?: string;
  maxMembers?: number;
}

export interface ListSwarmsParams {
  sessionId?: string;
  projectId?: string;
}

export type SwarmRpcClient = Pick<
  WorkspaceRpcClient,
  | "hasCapability"
  | "listSwarms"
  | "getSwarmSnapshot"
  | "createSwarm"
  | "postSwarmMessage"
  | "addSwarmWorker"
  | "killSwarmWorker"
  | "onSwarmEvent"
> &
  Partial<Pick<WorkspaceRpcClient, "getSwarmSticky" | "setSwarmSticky" | "switchSwarmWorkerModel">>;

export interface SwarmRemoteOptions {
  target?: WorkspaceTarget | null;
  client?: SwarmRpcClient | null;
  projectId?: string;
  sessionId?: string;
  remote?: boolean;
}

export type SwarmTransportTarget =
  | WorkspaceTarget
  | SwarmRpcClient
  | SwarmRemoteOptions
  | null
  | undefined;

export interface PostSwarmMessageInput {
  swarmId: string;
  author: string;
  text: string;
  threadId?: string;
  replyToSeq?: number;
  tags?: string[];
}

export interface ReadSwarmBoardOptions {
  since?: number;
  limit?: number;
  seqs?: number[];
}

export interface UpdateSwarmPlanInput {
  swarmId: string;
  goal?: string;
  tasks?: SwarmPlanTask[];
  threads?: SwarmGoalThread[];
}

// ---------------------------------------------------------------------------
// Remote Target / RPC Client Resolution & Normalization
// ---------------------------------------------------------------------------

function isSwarmRpcClient(value: unknown): value is SwarmRpcClient {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as SwarmRpcClient).hasCapability === "function" &&
      typeof (value as SwarmRpcClient).getSwarmSnapshot === "function",
  );
}

function isWorkspaceTarget(value: unknown): value is WorkspaceTarget {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "local" || kind === "cloud" || kind === "machine";
}

function normalizeRemoteOptions(remote?: SwarmTransportTarget): SwarmRemoteOptions | null {
  if (!remote) return null;
  if (isSwarmRpcClient(remote)) {
    return { client: remote, remote: true };
  }
  if (isWorkspaceTarget(remote)) {
    return remote.kind === "local" ? null : { target: remote, remote: true };
  }
  const hasRemoteTarget = Boolean(remote.target && remote.target.kind !== "local");
  if (!remote.remote && !remote.client && !hasRemoteTarget) {
    return null;
  }
  return remote;
}

function targetCacheKey(target: WorkspaceTarget | null | undefined): string {
  if (!target || target.kind === "local") return "";
  if (target.kind === "machine") return `machine:${target.machineId}:${target.projectId ?? ""}`;
  return `cloud:${target.organizationId}:${target.workspaceId}`;
}

export async function resolveRemoteSwarmClient(
  remote?: SwarmTransportTarget,
): Promise<{ client: SwarmRpcClient; projectId?: string; sessionId?: string } | null> {
  const opts = normalizeRemoteOptions(remote);
  if (!opts) return null;

  let client = opts.client ?? null;
  if (!client && opts.target && opts.target.kind !== "local") {
    const connection = await workspaceConnection(opts.target, "connect");
    client = connection?.client ?? null;
  }
  if (!client) {
    throw new Error("Remote workspace is not connected.");
  }
  if (!client.hasCapability("swarm/1")) {
    throw new Error("Remote workspace does not advertise swarm/1 capability.");
  }
  return {
    client,
    projectId: opts.projectId ?? (opts.target?.kind === "machine" ? opts.target.projectId : undefined),
    sessionId: opts.sessionId,
  };
}

function normalizeRuntimeSwarmMessage(
  msg: RuntimeSwarmMessage | SwarmMessage,
): SwarmMessage {
  const raw = msg as RuntimeSwarmMessage & Partial<SwarmMessage>;
  const createdAt = raw.createdAt ?? raw.timestamp ?? "";
  return {
    seq: raw.seq,
    sender: raw.sender,
    text: raw.text,
    createdAt,
    ...(raw.threadId !== undefined ? { threadId: raw.threadId } : {}),
    ...(raw.mentions !== undefined ? { mentions: raw.mentions } : {}),
    ...(raw.replyToSeq !== undefined ? { replyToSeq: raw.replyToSeq } : {}),
    ...(raw.isDone !== undefined ? { isDone: raw.isDone } : {}),
    ...(raw.tags !== undefined ? { tags: raw.tags } : {}),
  };
}

function normalizeRuntimeSwarmSnapshot(
  snap: RuntimeSwarmSnapshot | SwarmSnapshot,
): SwarmSnapshot {
  const raw = snap as RuntimeSwarmSnapshot & Partial<SwarmSnapshot>;
  return {
    swarmId: raw.swarmId,
    title: raw.title,
    goal: raw.goal,
    rootDir: raw.rootDir,
    workers: (Array.isArray(raw.workers) ? raw.workers : []) as SwarmMember[],
    threads: (Array.isArray(raw.threads) ? raw.threads : []) as SwarmGoalThread[],
    messages: Array.isArray(raw.messages) ? raw.messages.map(normalizeRuntimeSwarmMessage) : [],
    ...(raw.earlierMessages ? { earlierMessages: raw.earlierMessages } : {}),
    tasks: (Array.isArray(raw.tasks) ? raw.tasks : []) as SwarmPlanTask[],
    lastReadSeq: typeof raw.lastReadSeq === "number" ? raw.lastReadSeq : 0,
    overview: (raw.overview ?? null) as PublishedSwarmOverview | null,
    hostStats: (raw.hostStats ?? null) as SwarmHostStats | null,
    ...(raw.supersededBy !== undefined ? { supersededBy: raw.supersededBy } : {}),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

function normalizeRuntimeSwarmEvent(
  event: RuntimeSwarmBoardEvent,
  fallbackSwarmId?: string,
): SwarmBoardEvent | null {
  switch (event.kind) {
    case "stickyUpdated":
      return null;
    case "swarmCreated":
      return {
        kind: "swarmCreated",
        swarmId: event.swarmId || fallbackSwarmId || "",
        title: event.title,
        goal: event.goal,
      };
    case "messagePosted":
      return {
        kind: "messagePosted",
        swarmId: event.swarmId || fallbackSwarmId || "",
        message: normalizeRuntimeSwarmMessage(event.message),
      };
    case "memberAdded":
      return {
        kind: "memberAdded",
        swarmId: event.swarmId || fallbackSwarmId || "",
        member: event.member as SwarmMember,
      };
    case "memberStateChanged":
      return {
        kind: "memberStateChanged",
        swarmId: event.swarmId || fallbackSwarmId || "",
        name: event.name,
        state: event.state,
      };
    case "memberKilled":
      return {
        kind: "memberKilled",
        swarmId: event.swarmId || fallbackSwarmId || "",
        name: event.name,
      };
    case "planUpdated":
      return {
        kind: "planUpdated",
        swarmId: event.swarmId || fallbackSwarmId || "",
        goal: event.goal,
        tasks: event.tasks as SwarmPlanTask[],
        threads: event.threads as SwarmGoalThread[],
      };
    case "overviewPublished":
      return {
        kind: "overviewPublished",
        swarmId: event.swarmId || fallbackSwarmId || "",
        overview: event.overview as unknown as PublishedSwarmOverview,
      };
    case "memberModelSwitched":
      return {
        kind: "memberModelSwitched",
        swarmId: event.swarmId || fallbackSwarmId || "",
        name: event.name,
        model: event.model,
        ...(typeof event.agent === "string" ? { agent: event.agent } : {}),
        ...(typeof event.effort === "string" ? { effort: event.effort } : {}),
        ...(event.desiredModel !== undefined ? { desiredModel: event.desiredModel } : {}),
        ...(event.appliedModel !== undefined ? { appliedModel: event.appliedModel } : {}),
      };
    case "hostStatsUpdated":
      return {
        kind: "hostStatsUpdated",
        swarmId: event.swarmId || fallbackSwarmId || "",
        hostStats: event.hostStats as unknown as SwarmHostStats,
      };
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Typed Tauri IPC / Remote RPC Wrappers
// ---------------------------------------------------------------------------

export async function createSwarm(
  input: CreateSwarmInput,
  remote?: SwarmTransportTarget,
): Promise<SwarmSnapshot> {
  const remoteCtx = await resolveRemoteSwarmClient(remote);
  if (remoteCtx) {
    const projectId = input.projectId ?? remoteCtx.projectId;
    const sessionId = input.sessionId ?? remoteCtx.sessionId;
    const snap = await remoteCtx.client.createSwarm({
      title: input.title,
      goal: input.goal,
      ...(input.rootDir !== undefined ? { rootDir: input.rootDir } : {}),
      ...(input.coordinatorAgent !== undefined ? { coordinatorAgent: input.coordinatorAgent } : {}),
      ...(input.coordinatorModel !== undefined ? { coordinatorModel: input.coordinatorModel } : {}),
      ...(input.coordinatorEffort !== undefined ? { coordinatorEffort: input.coordinatorEffort } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(input.newTask !== undefined ? { newTask: input.newTask } : {}),
      ...(input.force !== undefined ? { force: input.force } : {}),
    });
    return normalizeRuntimeSwarmSnapshot(snap);
  }

  const payload: Record<string, unknown> = {
    title: input.title,
    goal: input.goal,
    rootDir: input.rootDir ?? ".",
  };
  if (input.coordinatorAgent !== undefined) payload.coordinatorAgent = input.coordinatorAgent;
  if (input.coordinatorModel !== undefined) payload.coordinatorModel = input.coordinatorModel;
  if (input.coordinatorEffort !== undefined) payload.coordinatorEffort = input.coordinatorEffort;
  if (input.sessionId !== undefined) payload.sessionId = input.sessionId;
  if (input.tabId !== undefined) payload.tabId = input.tabId;
  if (input.newTask !== undefined) payload.newTask = input.newTask;
  if (input.force !== undefined) payload.force = input.force;
  return invoke<SwarmSnapshot>("swarm_create", payload);
}

function isRemoteTransportArg(value: unknown): value is SwarmTransportTarget {
  if (!value || typeof value !== "object") return false;
  return (
    isSwarmRpcClient(value) ||
    isWorkspaceTarget(value) ||
    "target" in value ||
    "client" in value ||
    "remote" in value
  );
}

export async function listSwarms(
  paramsOrRemote?: ListSwarmsParams | SwarmTransportTarget,
  remote?: SwarmTransportTarget,
): Promise<SwarmSummary[]> {
  let params: ListSwarmsParams | undefined;
  let transport: SwarmTransportTarget;
  if (remote !== undefined) {
    params = paramsOrRemote as ListSwarmsParams | undefined;
    transport = remote;
  } else if (isRemoteTransportArg(paramsOrRemote)) {
    transport = paramsOrRemote;
  } else {
    params = paramsOrRemote as ListSwarmsParams | undefined;
    transport = undefined;
  }

  const remoteCtx = await resolveRemoteSwarmClient(transport);
  if (remoteCtx) {
    const sessionId = params?.sessionId ?? remoteCtx.sessionId;
    const projectId = params?.projectId ?? remoteCtx.projectId;
    return remoteCtx.client.listSwarms({
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
    });
  }
  return invoke<SwarmSummary[]>("swarm_list");
}

/**
 * A team as it is now. Its messages can be many megabytes: whoever needs only its members or its plan asks
 * `withMessages: false` and gets the newest message alone. A long board comes in pieces, newest first: `before` asks
 * for those before that message.
 */
export async function getSwarmSnapshot(
  swarmId: string,
  remote?: SwarmTransportTarget,
  only: { withMessages?: false; before?: number } = {},
): Promise<SwarmSnapshot> {
  const remoteCtx = await resolveRemoteSwarmClient(remote);
  if (remoteCtx) {
    const snap = await remoteCtx.client.getSwarmSnapshot(
      swarmId,
      { ...(remoteCtx.projectId ? { projectId: remoteCtx.projectId } : {}), ...only },
    );
    return normalizeRuntimeSwarmSnapshot(snap);
  }
  return invoke<SwarmSnapshot>("swarm_get_snapshot", { swarmId, ...only });
}

export async function addSwarmWorker(
  input: AddSwarmWorkerInput,
  remote?: SwarmTransportTarget,
): Promise<SwarmMember> {
  const remoteCtx = await resolveRemoteSwarmClient(remote);
  if (remoteCtx) {
    const member = await remoteCtx.client.addSwarmWorker({
      swarmId: input.swarmId,
      name: input.name,
      brief: input.brief,
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.workspaceMode !== undefined ? { workspaceMode: input.workspaceMode } : {}),
      ...(input.machineTarget !== undefined
        ? { machineTarget: input.machineTarget as unknown as RuntimeSwarmMachineTarget }
        : {}),
      ...(input.project !== undefined ? { project: input.project } : {}),
      ...(input.ownedSlice !== undefined ? { ownedSlice: input.ownedSlice } : {}),
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
      ...(input.maxMembers !== undefined ? { maxMembers: input.maxMembers } : {}),
    });
    return member as SwarmMember;
  }

  return invoke<SwarmMember>("swarm_add_worker", {
    swarmId: input.swarmId,
    name: input.name,
    role: input.role ?? null,
    ...(input.agent !== undefined ? { agent: input.agent } : {}),
    model: input.model ?? null,
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
    workspaceMode: input.workspaceMode ?? null,
    brief: input.brief,
    machineTarget: input.machineTarget ?? null,
    ...(input.project !== undefined ? { project: input.project } : {}),
    ownedSlice: input.ownedSlice ?? null,
    threadId: input.threadId ?? null,
  });
}

export async function postSwarmMessage(
  input: PostSwarmMessageInput,
  remote?: SwarmTransportTarget,
): Promise<SwarmMessage> {
  const remoteCtx = await resolveRemoteSwarmClient(remote);
  if (remoteCtx) {
    const msg = await remoteCtx.client.postSwarmMessage({
      swarmId: input.swarmId,
      author: input.author,
      text: input.text,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.replyToSeq !== undefined ? { replyToSeq: input.replyToSeq } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
    });
    return normalizeRuntimeSwarmMessage(msg);
  }

  return invoke<SwarmMessage>("swarm_post_message", {
    swarmId: input.swarmId,
    author: input.author,
    text: input.text,
    threadId: input.threadId ?? null,
    replyToSeq: input.replyToSeq ?? null,
    tags: input.tags ?? null,
  });
}

export async function readSwarmBoard(
  swarmId: string,
  options: ReadSwarmBoardOptions = {},
): Promise<SwarmMessage[]> {
  return invoke<SwarmMessage[]>("swarm_read_board", {
    swarmId,
    since: options.since ?? null,
    limit: options.limit ?? null,
    seqs: options.seqs ?? null,
  });
}

export async function updateSwarmPlan(input: UpdateSwarmPlanInput): Promise<SwarmPlan> {
  return invoke<SwarmPlan>("swarm_update_plan", {
    swarmId: input.swarmId,
    goal: input.goal ?? null,
    tasks: input.tasks ?? null,
    threads: input.threads ?? null,
  });
}

export async function updateSwarmMemberState(
  swarmId: string,
  name: string,
  state: SwarmWorkerState,
): Promise<SwarmMember> {
  return invoke<SwarmMember>("swarm_update_member_state", {
    swarmId,
    name,
    state,
  });
}

export async function killSwarmWorker(
  swarmId: string,
  name: string,
  remote?: SwarmTransportTarget,
): Promise<SwarmMember> {
  const remoteCtx = await resolveRemoteSwarmClient(remote);
  if (remoteCtx) {
    const member = await remoteCtx.client.killSwarmWorker(swarmId, name);
    return member as SwarmMember;
  }

  return invoke<SwarmMember>("swarm_kill_worker", {
    swarmId,
    name,
  });
}

export async function switchSwarmWorkerModel(
  swarmId: string,
  name: string,
  model: string,
  options?: { agent?: string | null; effort?: string | null },
  remote?: SwarmTransportTarget,
): Promise<SwarmMember> {
  const payload: Record<string, unknown> = {
    swarmId,
    name,
    model,
  };
  if (options?.agent !== undefined) payload.agent = options.agent;
  if (options?.effort !== undefined) payload.effort = options.effort;
  const remoteCtx = await resolveRemoteSwarmClient(remote);
  if (remoteCtx) {
    if (typeof remoteCtx.client.switchSwarmWorkerModel === "function") {
      const member = await remoteCtx.client.switchSwarmWorkerModel({
        swarmId,
        name,
        model,
        ...(options?.agent !== undefined ? { agent: options.agent } : {}),
        ...(options?.effort !== undefined ? { effort: options.effort } : {}),
      });
      return member as SwarmMember;
    }
    throw new Error("Remote host does not support swarm.switchModel RPC.");
  }
  return invoke<SwarmMember>("swarm_switch_model", payload);
}

export async function publishSwarmOverview(
  swarmId: string,
  overview: SwarmOverview,
): Promise<PublishedSwarmOverview> {
  return invoke<PublishedSwarmOverview>("swarm_publish_overview", {
    swarmId,
    overview,
  });
}

export async function getSwarmOverview(swarmId: string): Promise<PublishedSwarmOverview | null> {
  return invoke<PublishedSwarmOverview | null>("swarm_get_overview", {
    swarmId,
  });
}

export async function getSwarmHostStats(swarmId: string): Promise<SwarmHostStats | null> {
  return invoke<SwarmHostStats | null>("swarm_host_stats", {
    swarmId,
  });
}

export async function subscribeSwarmBoardEvents(
  handler: (event: SwarmBoardEvent) => void,
  remote?: SwarmTransportTarget,
): Promise<() => void> {
  const opts = normalizeRemoteOptions(remote);
  if (opts) {
    let client = opts.client ?? null;
    if (!client && opts.target && opts.target.kind !== "local") {
      try {
        const connection = await workspaceConnection(opts.target, "connect");
        client = connection?.client ?? null;
      } catch {
        client = null;
      }
    }
    if (!client || !client.hasCapability("swarm/1")) {
      return () => {};
    }
    return client.onSwarmEvent((notification) => {
      const normalized = normalizeRuntimeSwarmEvent(notification.event, notification.swarmId);
      if (normalized) {
        handler(normalized);
      }
    });
  }

  return listen<SwarmBoardEvent>(SWARM_BOARD_EVENT, (event) => {
    handler(event.payload);
  });
}

// ---------------------------------------------------------------------------
// Pure Live Event Reducer
// ---------------------------------------------------------------------------

/** Apply a live `SwarmBoardEvent` immutably and idempotently to a `SwarmSnapshot`. */
export function applySwarmBoardEvent(
  snapshot: SwarmSnapshot,
  event: SwarmBoardEvent,
): SwarmSnapshot {
  if (event.swarmId !== snapshot.swarmId) {
    return snapshot;
  }

  switch (event.kind) {
    case "swarmCreated":
      return {
        ...snapshot,
        title: event.title,
        goal: event.goal,
      };

    case "messagePosted": {
      const incoming = event.message;
      const newest = snapshot.messages[snapshot.messages.length - 1];
      const alreadyPresent = !!newest && newest.seq >= incoming.seq && snapshot.messages.some((m) => m.seq === incoming.seq);
      const messages = !newest || newest.seq < incoming.seq
        ? [...snapshot.messages, incoming]
        : alreadyPresent
        ? snapshot.messages.map((m) => (m.seq === incoming.seq ? incoming : m))
        : [...snapshot.messages, incoming].sort((a, b) => a.seq - b.seq);

      const senderHandle = normalizeHandle(incoming.sender);
      const workers = snapshot.workers.map((w) =>
        normalizeHandle(w.name) === senderHandle
          ? {
              ...w,
              lastPostSeq: Math.max(w.lastPostSeq, incoming.seq),
              lastActiveAt: incoming.createdAt,
            }
          : w,
      );

      return {
        ...snapshot,
        messages,
        workers,
        updatedAt: incoming.createdAt,
      };
    }

    case "memberAdded": {
      const target = normalizeHandle(event.member.name);
      const exists = snapshot.workers.some((w) => normalizeHandle(w.name) === target);
      const workers = exists
        ? snapshot.workers.map((w) => (normalizeHandle(w.name) === target ? event.member : w))
        : [...snapshot.workers, event.member];
      return {
        ...snapshot,
        workers,
      };
    }

    case "memberStateChanged": {
      const target = normalizeHandle(event.name);
      const workers = snapshot.workers.map((w) =>
        normalizeHandle(w.name) === target
          ? { ...w, state: event.state, lastActiveAt: new Date().toISOString(), ...(event.state === "working" ? { heldWake: null } : {}) }
          : w,
      );
      return {
        ...snapshot,
        workers,
      };
    }

    case "memberKilled": {
      const target = normalizeHandle(event.name);
      const workers = snapshot.workers.map((w) =>
        normalizeHandle(w.name) === target ? { ...w, state: "killed" as const, heldWake: null } : w,
      );
      return {
        ...snapshot,
        workers,
      };
    }

    case "planUpdated":
      return {
        ...snapshot,
        goal: event.goal,
        tasks: event.tasks,
        threads: event.threads,
      };

    case "overviewPublished":
      return {
        ...snapshot,
        overview: event.overview,
        updatedAt: event.overview.updatedAt || snapshot.updatedAt,
      };

    case "memberModelSwitched": {
      const target = normalizeHandle(event.name);
      const workers = snapshot.workers.map((w) =>
        normalizeHandle(w.name) === target
          ? {
              ...w,
              model: event.appliedModel || event.desiredModel || event.model,
              desiredModel: event.desiredModel ?? event.model,
              ...(event.appliedModel !== undefined ? { appliedModel: event.appliedModel } : {}),
              ...(event.agent !== undefined ? { agent: event.agent } : {}),
              ...(event.effort !== undefined ? { effort: event.effort } : {}),
            }
          : w,
      );
      return {
        ...snapshot,
        workers,
      };
    }

    case "hostStatsUpdated":
      return {
        ...snapshot,
        hostStats: event.hostStats,
      };
  }
}

// ---------------------------------------------------------------------------
// Live React Hook (`useLiveSwarmBoard`)
// ---------------------------------------------------------------------------

export interface UseLiveSwarmBoardResult {
  /** Direct `SwarmBoardState` view ready to pass into `SwarmBoardView`. */
  state: SwarmBoardState | null;
  /** Full backend snapshot including `goal`, `rootDir`, `tasks`, `overview`, and `hostStats`. */
  snapshot: SwarmSnapshot | null;
  overview: PublishedSwarmOverview | null;
  hostStats: SwarmHostStats | null;
  loading: boolean;
  error: string | null;
  sendMessage: (
    text: string,
    options?: {
      author?: string;
      threadId?: string;
      replyToSeq?: number;
      tags?: string[];
    },
  ) => Promise<SwarmMessage | null>;
  addWorker: (
    input: Omit<AddSwarmWorkerInput, "swarmId">,
  ) => Promise<SwarmMember | null>;
  updateMemberState: (
    name: string,
    state: SwarmWorkerState,
  ) => Promise<SwarmMember | null>;
  switchWorkerModel: (
    name: string,
    model: string,
    options?: { agent?: string | null; effort?: string | null },
  ) => Promise<SwarmMember | null>;
  killWorker: (name: string) => Promise<SwarmMember | null>;
  publishOverview: (overview: SwarmOverview) => Promise<PublishedSwarmOverview | null>;
  markRead: (upToSeq?: number) => void;
  refresh: () => Promise<void>;
  /** Read the next piece of messages older than those here. Does nothing while one is read, or when there are none. */
  loadEarlier: () => void;
  loadingEarlier: boolean;
  /** Why the older messages could not be read. */
  earlierError: string | null;
}

/**
 * Subscribe to a live swarm session by `swarmId`, streaming `swarm_board_event`
 * updates directly into a `SwarmBoardState` consumable by `SwarmBoardView`.
 */
export function useLiveSwarmBoard(
  swarmId: string | null,
  defaultAuthor = "coordinator",
  remote?: SwarmTransportTarget,
): UseLiveSwarmBoardResult {
  const [snapshot, setSnapshot] = useState<SwarmSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(swarmId));
  const [error, setError] = useState<string | null>(null);
  const [earlier, setEarlier] = useState<{ loading: boolean; error: string | null }>({ loading: false, error: null });
  const readingEarlier = useRef<object | null>(null);
  const localReadSeqRef = useRef<number>(0);

  const normalizedRemote = normalizeRemoteOptions(remote);
  const remoteClient = normalizedRemote?.client ?? null;
  const remoteTargetKey = targetCacheKey(normalizedRemote?.target);
  const remoteProjectId =
    normalizedRemote?.projectId ??
    (normalizedRemote?.target?.kind === "machine" ? normalizedRemote.target.projectId ?? "" : "");
  const remoteFlag = Boolean(normalizedRemote);
  const remoteCapable = remoteClient ? remoteClient.hasCapability("swarm/1") : false;
  const remoteRef = useRef<SwarmTransportTarget>(remote);
  remoteRef.current = remote;

  const loadSnapshot = useCallback(async () => {
    if (!swarmId) {
      setSnapshot(null);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const next = await getSwarmSnapshot(swarmId, remoteRef.current);
      const mergedReadSeq = Math.max(next.lastReadSeq, localReadSeqRef.current);
      localReadSeqRef.current = mergedReadSeq;
      setSnapshot({ ...next, lastReadSeq: mergedReadSeq });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [swarmId, remoteFlag, remoteClient, remoteCapable, remoteTargetKey, remoteProjectId]);

  useEffect(() => {
    localReadSeqRef.current = 0;
    readingEarlier.current = null;
    setEarlier((prev) => (prev.error === null && !prev.loading ? prev : { loading: false, error: null }));
    let active = true;
    let unlisten: (() => void) | null = null;
    let initialLoaded = false;
    const bufferedEvents: SwarmBoardEvent[] = [];

    if (!swarmId) {
      setSnapshot(null);
      setLoading(false);
      setError(null);
      return undefined;
    }

    const activeRemote = remoteRef.current;

    const applyLiveEvent = (event: SwarmBoardEvent) => {
      if (!active || event.swarmId !== swarmId) return;
      if (!initialLoaded) {
        bufferedEvents.push(event);
        return;
      }
      setSnapshot((prev) => {
        if (!prev) return prev;
        const updated = applySwarmBoardEvent(prev, event);
        return {
          ...updated,
          lastReadSeq: Math.max(updated.lastReadSeq, localReadSeqRef.current),
        };
      });
    };

    const hydrate = async () => {
      setLoading(true);
      setError(null);
      try {
        const stop = await subscribeSwarmBoardEvents(applyLiveEvent, activeRemote);
        if (!active) {
          stop();
          return;
        }
        unlisten = stop;
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }

      if (!active) return;
      try {
        const fetched = await getSwarmSnapshot(swarmId, activeRemote);
        if (!active) return;
        let next = fetched;
        for (const ev of bufferedEvents) {
          next = applySwarmBoardEvent(next, ev);
        }
        bufferedEvents.length = 0;
        initialLoaded = true;
        const mergedReadSeq = Math.max(next.lastReadSeq, localReadSeqRef.current);
        localReadSeqRef.current = mergedReadSeq;
        setSnapshot({ ...next, lastReadSeq: mergedReadSeq });
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    };

    void hydrate();

    return () => {
      active = false;
      bufferedEvents.length = 0;
      unlisten?.();
    };
  }, [swarmId, remoteFlag, remoteClient, remoteCapable, remoteTargetKey, remoteProjectId]);

  const sendMessage = useCallback(
    async (
      text: string,
      options?: {
        author?: string;
        threadId?: string;
        replyToSeq?: number;
        tags?: string[];
      },
    ): Promise<SwarmMessage | null> => {
      if (!swarmId || !text.trim()) return null;
      const message = await postSwarmMessage(
        {
          swarmId,
          author: options?.author ?? defaultAuthor,
          text,
          threadId: options?.threadId,
          replyToSeq: options?.replyToSeq,
          tags: options?.tags,
        },
        remoteRef.current,
      );
      // Apply immediately so the UI updates even if the broadcast event arrives later.
      setSnapshot((prev) =>
        prev
          ? applySwarmBoardEvent(prev, {
              kind: "messagePosted",
              swarmId,
              message,
            })
          : prev,
      );
      return message;
    },
    [swarmId, defaultAuthor],
  );

  const addWorker = useCallback(
    async (input: Omit<AddSwarmWorkerInput, "swarmId">): Promise<SwarmMember | null> => {
      if (!swarmId) return null;
      const member = await addSwarmWorker({ ...input, swarmId }, remoteRef.current);
      setSnapshot((prev) =>
        prev
          ? applySwarmBoardEvent(prev, {
              kind: "memberAdded",
              swarmId,
              member,
            })
          : prev,
      );
      return member;
    },
    [swarmId],
  );

  const updateMemberState = useCallback(
    async (name: string, state: SwarmWorkerState): Promise<SwarmMember | null> => {
      if (!swarmId) return null;
      if (remoteFlag) {
        throw new Error("Updating worker state directly is not supported over swarm/1 remote RPC.");
      }
      const member = await updateSwarmMemberState(swarmId, name, state);
      setSnapshot((prev) =>
        prev
          ? applySwarmBoardEvent(prev, {
              kind: "memberStateChanged",
              swarmId,
              name: member.name,
              state: member.state,
            })
          : prev,
      );
      return member;
    },
    [swarmId, remoteFlag],
  );

  const killWorker = useCallback(
    async (name: string): Promise<SwarmMember | null> => {
      if (!swarmId) return null;
      const member = await killSwarmWorker(swarmId, name, remoteRef.current);
      setSnapshot((prev) =>
        prev
          ? applySwarmBoardEvent(prev, {
              kind: "memberKilled",
              swarmId,
              name: member.name,
            })
          : prev,
      );
      return member;
    },
    [swarmId],
  );

  const switchWorkerModel = useCallback(
    async (
      name: string,
      model: string,
      options?: { agent?: string | null; effort?: string | null },
    ): Promise<SwarmMember | null> => {
      if (!swarmId || !model.trim()) return null;
      const member = await switchSwarmWorkerModel(
        swarmId,
        name,
        model.trim(),
        options,
        remoteRef.current,
      );
      setSnapshot((prev) =>
        prev
          ? applySwarmBoardEvent(prev, {
              kind: "memberModelSwitched",
              swarmId,
              name: member.name,
              model: member.model,
              ...(member.agent !== undefined
                ? { agent: member.agent }
                : options?.agent
                  ? { agent: options.agent }
                  : {}),
              ...(member.effort !== undefined
                ? { effort: member.effort }
                : options?.effort
                  ? { effort: options.effort }
                  : {}),
              desiredModel: member.desiredModel ?? model.trim(),
              appliedModel: member.appliedModel,
            })
          : prev,
      );
      return member;
    },
    [swarmId],
  );

  const publishOverview = useCallback(
    async (overview: SwarmOverview): Promise<PublishedSwarmOverview | null> => {
      if (!swarmId) return null;
      if (remoteFlag) {
        throw new Error("Publishing overview directly is not supported over swarm/1 remote RPC.");
      }
      const published = await publishSwarmOverview(swarmId, overview);
      setSnapshot((prev) =>
        prev
          ? applySwarmBoardEvent(prev, {
              kind: "overviewPublished",
              swarmId,
              overview: published,
            })
          : prev,
      );
      return published;
    },
    [swarmId],
  );

  const oldestSeq = snapshot?.earlierMessages ? snapshot.messages[0]?.seq : undefined;
  const loadEarlier = useCallback(() => {
    if (!swarmId || oldestSeq === undefined || readingEarlier.current) return;
    // A read of the team shown before neither holds this one's back nor tells its error here.
    const read = {};
    readingEarlier.current = read;
    setEarlier({ loading: true, error: null });
    getSwarmSnapshot(swarmId, remoteRef.current, { before: oldestSeq })
      .then((page) => {
        setSnapshot((prev) => {
          // Another team, or read anew meanwhile: this piece does not join on.
          if (!prev || prev.swarmId !== page.swarmId || prev.messages[0]?.seq !== oldestSeq) return prev;
          const older = page.messages.filter((m) => m.seq < oldestSeq);
          return { ...prev, messages: [...older, ...prev.messages], earlierMessages: page.earlierMessages ?? 0 };
        });
        if (readingEarlier.current === read) setEarlier({ loading: false, error: null });
      })
      .catch((err) => {
        if (readingEarlier.current === read) setEarlier({ loading: false, error: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => { if (readingEarlier.current === read) readingEarlier.current = null; });
  }, [swarmId, oldestSeq]);

  const markRead = useCallback((upToSeq?: number) => {
    setSnapshot((prev) => {
      if (!prev) return prev;
      const next = markSwarmBoardRead(prev, upToSeq) as SwarmSnapshot;
      localReadSeqRef.current = next.lastReadSeq;
      return next;
    });
  }, []);

  return {
    state: snapshot,
    snapshot,
    overview: snapshot?.overview ?? null,
    hostStats: snapshot?.hostStats ?? null,
    loading,
    error,
    sendMessage,
    addWorker,
    updateMemberState,
    switchWorkerModel,
    killWorker,
    publishOverview,
    markRead,
    refresh: loadSnapshot,
    loadEarlier,
    loadingEarlier: earlier.loading,
    earlierError: earlier.error,
  };
}
