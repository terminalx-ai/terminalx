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
  markSwarmBoardRead,
  normalizeHandle,
  type SwarmBoardState,
  type SwarmGoalThread,
  type SwarmMachineTarget,
  type SwarmMessage,
  type SwarmWorker,
  type SwarmWorkerState,
} from "@/lib/swarmBoard";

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
    };

export interface CreateSwarmInput {
  title: string;
  goal: string;
  rootDir: string;
}

export interface AddSwarmWorkerInput {
  swarmId: string;
  name: string;
  brief: string;
  role?: string;
  model?: string;
  workspaceMode?: SwarmWorkspaceMode;
  machineTarget?: SwarmMachineTarget;
  ownedSlice?: string;
  threadId?: string;
}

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
// Typed Tauri IPC Wrappers
// ---------------------------------------------------------------------------

export async function createSwarm(input: CreateSwarmInput): Promise<SwarmSnapshot> {
  return invoke<SwarmSnapshot>("swarm_create", {
    title: input.title,
    goal: input.goal,
    rootDir: input.rootDir,
  });
}

export async function listSwarms(): Promise<SwarmSummary[]> {
  return invoke<SwarmSummary[]>("swarm_list");
}

export async function getSwarmSnapshot(swarmId: string): Promise<SwarmSnapshot> {
  return invoke<SwarmSnapshot>("swarm_get_snapshot", { swarmId });
}

export async function addSwarmWorker(input: AddSwarmWorkerInput): Promise<SwarmMember> {
  return invoke<SwarmMember>("swarm_add_worker", {
    swarmId: input.swarmId,
    name: input.name,
    role: input.role ?? null,
    model: input.model ?? null,
    workspaceMode: input.workspaceMode ?? null,
    brief: input.brief,
    machineTarget: input.machineTarget ?? null,
    ownedSlice: input.ownedSlice ?? null,
    threadId: input.threadId ?? null,
  });
}

export async function postSwarmMessage(input: PostSwarmMessageInput): Promise<SwarmMessage> {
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

export async function killSwarmWorker(swarmId: string, name: string): Promise<SwarmMember> {
  return invoke<SwarmMember>("swarm_kill_worker", {
    swarmId,
    name,
  });
}

export async function subscribeSwarmBoardEvents(
  handler: (event: SwarmBoardEvent) => void,
): Promise<() => void> {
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
      const alreadyPresent = snapshot.messages.some((m) => m.seq === incoming.seq);
      const messages = alreadyPresent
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
          ? { ...w, state: event.state, lastActiveAt: new Date().toISOString() }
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
        normalizeHandle(w.name) === target ? { ...w, state: "killed" as const } : w,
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
  }
}

// ---------------------------------------------------------------------------
// Live React Hook (`useLiveSwarmBoard`)
// ---------------------------------------------------------------------------

export interface UseLiveSwarmBoardResult {
  /** Direct `SwarmBoardState` view ready to pass into `SwarmBoardView`. */
  state: SwarmBoardState | null;
  /** Full backend snapshot including `goal`, `rootDir`, and `tasks`. */
  snapshot: SwarmSnapshot | null;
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
  killWorker: (name: string) => Promise<SwarmMember | null>;
  markRead: (upToSeq?: number) => void;
  refresh: () => Promise<void>;
}

/**
 * Subscribe to a live swarm session by `swarmId`, streaming `swarm_board_event`
 * updates directly into a `SwarmBoardState` consumable by `SwarmBoardView`.
 */
export function useLiveSwarmBoard(
  swarmId: string | null,
  defaultAuthor = "coordinator",
): UseLiveSwarmBoardResult {
  const [snapshot, setSnapshot] = useState<SwarmSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(swarmId));
  const [error, setError] = useState<string | null>(null);
  const localReadSeqRef = useRef<number>(0);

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
      const next = await getSwarmSnapshot(swarmId);
      const mergedReadSeq = Math.max(next.lastReadSeq, localReadSeqRef.current);
      localReadSeqRef.current = mergedReadSeq;
      setSnapshot({ ...next, lastReadSeq: mergedReadSeq });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [swarmId]);

  useEffect(() => {
    localReadSeqRef.current = 0;
    let active = true;
    let unlisten: (() => void) | null = null;

    if (!swarmId) {
      setSnapshot(null);
      setLoading(false);
      setError(null);
      return undefined;
    }

    void loadSnapshot();

    void subscribeSwarmBoardEvents((event) => {
      if (!active || event.swarmId !== swarmId) return;
      setSnapshot((prev) => {
        if (!prev) return prev;
        const updated = applySwarmBoardEvent(prev, event);
        return {
          ...updated,
          lastReadSeq: Math.max(updated.lastReadSeq, localReadSeqRef.current),
        };
      });
    })
      .then((stop) => {
        if (active) {
          unlisten = stop;
        } else {
          stop();
        }
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [swarmId, loadSnapshot]);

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
      const message = await postSwarmMessage({
        swarmId,
        author: options?.author ?? defaultAuthor,
        text,
        threadId: options?.threadId,
        replyToSeq: options?.replyToSeq,
        tags: options?.tags,
      });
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
      const member = await addSwarmWorker({ ...input, swarmId });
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
    [swarmId],
  );

  const killWorker = useCallback(
    async (name: string): Promise<SwarmMember | null> => {
      if (!swarmId) return null;
      const member = await killSwarmWorker(swarmId, name);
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
    loading,
    error,
    sendMessage,
    addWorker,
    updateMemberState,
    killWorker,
    markRead,
    refresh: loadSnapshot,
  };
}
