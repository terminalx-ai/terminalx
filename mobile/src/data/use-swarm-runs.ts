/**
 * PRO-639: Non-UI data hooks and pure helpers for Live Swarm Board & Multi-Agent Orchestrator Runs.
 *
 * Strictly gated on `sync.capabilities.swarmOrchestration === 1` and Driver scope for mutations.
 * Implements cursor-paginated board sync (`since` seq dedup), `@mention` insertion, single-flight
 * coalesced refresh on `swarm.changed` / `runs.changed` invalidations, Plan Approval Gate, and Piece Steering.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DeviceScope,
  HostApi,
  RpcMutationResult,
  RunPiece,
  RunState,
  RunWaiting,
  RunsApprovePlanResult,
  RunsCancelResult,
  RunsCreateResult,
  RunsMergeResult,
  RunsRejectPlanResult,
  RunsRetryPieceResult,
  RunsSendBackPieceResult,
  RunsTakeOverPieceResult,
  RunsWidenScopeResult,
  SanitizedRun,
  SanitizedSwarmMember,
  SanitizedSwarmOverview,
  SanitizedSwarmSummary,
  SwarmAddWorkerParams,
  SwarmBoardMessage,
  SwarmMemberMutationResult,
  SwarmPostMessageResult,
  SwarmSetTitleResult,
} from "./host-api";

export const SWARM_ORCHESTRATION_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer to inspect live swarms and orchestrator runs from your phone.";
export const SWARM_ORCHESTRATION_FORBIDDEN_MESSAGE =
  "This paired device is view-only and cannot post swarm messages, manage workers, or steer runs.";

const DEFAULT_BOARD_LIMIT = 100;

/**
 * Deduplicates swarm board messages by `seq` and sorts them chronologically (ascending `seq`).
 * Incoming records replace older records with the same `seq` if updated.
 */
export function mergeBoardMessages(
  existing: readonly SwarmBoardMessage[],
  incoming: readonly SwarmBoardMessage[],
): { messages: SwarmBoardMessage[]; head: number } {
  const bySeq = new Map<number, SwarmBoardMessage>();
  let head = 0;
  for (const msg of existing) {
    bySeq.set(msg.seq, msg);
    if (msg.seq > head) head = msg.seq;
  }
  for (const msg of incoming) {
    bySeq.set(msg.seq, msg);
    if (msg.seq > head) head = msg.seq;
  }
  const messages = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return { messages, head };
}

/**
 * Inserts an `@mention` token into a board message draft cleanly (supports `@coordinator`, `@all`, `@worker`).
 * If the draft ends with a partial `@foo` token at the insertion point, replaces it cleanly.
 */
export function insertMentionToken(draft: string, target: string, cursor?: number): string {
  const cleanTarget = target.trim().replace(/^@+/, "");
  if (!cleanTarget) return draft;
  const pos = cursor === undefined ? draft.length : Math.max(0, Math.min(draft.length, cursor));
  const before = draft.slice(0, pos);
  const after = draft.slice(pos);
  const replaced = before.replace(/(^|\s)@[a-zA-Z0-9._-]*$/, `$1@${cleanTarget} `);
  if (replaced !== before) {
    return `${replaced}${after.replace(/^\s+/, "")}`;
  }
  const prefix = before.length === 0 || /\s$/.test(before) ? before : `${before} `;
  const suffix = after.length === 0 || /^\s/.test(after) ? after : ` ${after}`;
  return `${prefix}@${cleanTarget} ${suffix.trimStart()}`;
}

/** Builds ordered quick-mention chip targets (`coordinator`, `all`, then live non-killed worker names). */
export function extractMentionTargets(members: readonly SanitizedSwarmMember[]): string[] {
  const targets: string[] = ["coordinator", "all"];
  const seen = new Set<string>(targets);
  for (const member of members) {
    if (member.state === "killed") continue;
    const name = member.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    targets.push(name);
  }
  return targets;
}

export interface PieceDependencyNode {
  piece: RunPiece;
  depth: number;
  dependsOn: string[];
  dependents: string[];
  blockedBy: string[];
}

/**
 * Builds a topological mobile-friendly DAG list for an orchestrator run's pieces.
 * Safely handles missing/cyclic dependencies without infinite recursion.
 */
export function buildPieceDependencyGraph(pieces: readonly RunPiece[]): PieceDependencyNode[] {
  const byId = new Map<string, RunPiece>();
  const dependents = new Map<string, string[]>();
  for (const piece of pieces) {
    byId.set(piece.id, piece);
    dependents.set(piece.id, []);
  }
  for (const piece of pieces) {
    for (const dep of piece.dependsOn) {
      dependents.get(dep)?.push(piece.id);
    }
  }
  const memoDepth = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const cached = memoDepth.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const piece = byId.get(id);
    let maxParent = -1;
    if (piece) {
      for (const dep of piece.dependsOn) {
        if (byId.has(dep)) maxParent = Math.max(maxParent, depthOf(dep));
      }
    }
    visiting.delete(id);
    const d = maxParent + 1;
    memoDepth.set(id, d);
    return d;
  };

  const nodes: PieceDependencyNode[] = pieces.map((piece) => {
    const blockedBy = piece.dependsOn.filter((dep) => {
      const parent = byId.get(dep);
      return parent ? parent.state !== "done" && parent.state !== "skipped" : false;
    });
    return {
      piece,
      depth: depthOf(piece.id),
      dependsOn: [...piece.dependsOn],
      dependents: [...(dependents.get(piece.id) ?? [])],
      blockedBy,
    };
  });

  nodes.sort((a, b) => a.depth - b.depth || a.piece.id.localeCompare(b.piece.id));
  return nodes;
}

export interface RunPieceSummary {
  total: number;
  done: number;
  active: number;
  queued: number;
  needsAttention: number;
  failed: number;
}

/** Summarizes piece counts for progress cards and status badges. */
export function summarizeRunPieces(pieces: readonly RunPiece[]): RunPieceSummary {
  let done = 0;
  let active = 0;
  let queued = 0;
  let needsAttention = 0;
  let failed = 0;
  for (const piece of pieces) {
    switch (piece.state) {
      case "done":
      case "skipped":
        done += 1;
        break;
      case "running":
      case "verifying":
      case "lead":
        active += 1;
        break;
      case "queued":
        queued += 1;
        break;
      case "blocked":
      case "stalled":
        needsAttention += 1;
        break;
      case "failed":
      case "stopped":
        failed += 1;
        break;
    }
  }
  return { total: pieces.length, done, active, queued, needsAttention, failed };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export interface UseSwarmBoardOptions {
  api: HostApi | null;
  swarmId?: string;
  sessionId?: string;
  channel?: string;
  threadId?: string;
  includeKilled?: boolean;
  pageSize?: number;
  enabled?: boolean;
  scope?: DeviceScope | null;
}

export interface UseSwarmBoardResult {
  supported: boolean;
  canDrive: boolean;
  loading: boolean;
  loadingMore: boolean;
  mutating: boolean;
  error: string | null;
  swarm: SanitizedSwarmOverview | null;
  swarms: SanitizedSwarmSummary[];
  members: SanitizedSwarmMember[];
  messages: SwarmBoardMessage[];
  head: number;
  hasMore: boolean;
  mentionTargets: string[];
  refresh: () => Promise<void>;
  fetchNewer: () => Promise<void>;
  loadMore: () => Promise<void>;
  postMessage: (
    text: string,
    options?: { author?: string; threadId?: string; replyToSeq?: number; tags?: string[]; channel?: string },
  ) => Promise<RpcMutationResult<SwarmPostMessageResult>>;
  addWorker: (
    params: Omit<SwarmAddWorkerParams, "swarmId" | "sessionId">,
  ) => Promise<RpcMutationResult<SwarmMemberMutationResult>>;
  switchModel: (name: string, model?: string | null) => Promise<RpcMutationResult<SwarmMemberMutationResult>>;
  killWorker: (name: string) => Promise<RpcMutationResult<SwarmMemberMutationResult>>;
  setTitle: (title: string) => Promise<RpcMutationResult<SwarmSetTitleResult>>;
}

/**
 * Live Swarm Board hook: overview, roster, cursor-paginated message feed (`since` seq dedup),
 * live `swarm.subscribe`/`swarm.unsubscribe`, single-flight coalesced refresh on `swarm.changed`,
 * and Driver-gated board/member mutations.
 */
export function useSwarmBoard(options: UseSwarmBoardOptions): UseSwarmBoardResult {
  const {
    api,
    swarmId,
    sessionId,
    channel,
    threadId,
    includeKilled = true,
    pageSize = DEFAULT_BOARD_LIMIT,
    enabled = true,
    scope: scopeProp,
  } = options;

  const [supported, setSupported] = useState(false);
  const [resolvedScope, setResolvedScope] = useState<DeviceScope | null>(scopeProp ?? null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [swarm, setSwarm] = useState<SanitizedSwarmOverview | null>(null);
  const [swarms, setSwarms] = useState<SanitizedSwarmSummary[]>([]);
  const [members, setMembers] = useState<SanitizedSwarmMember[]>([]);
  const [messages, setMessages] = useState<SwarmBoardMessage[]>([]);
  const [head, setHead] = useState(0);
  const [nextSince, setNextSince] = useState(0);
  const [hasMore, setHasMore] = useState(false);

  const messagesRef = useRef<SwarmBoardMessage[]>([]);
  messagesRef.current = messages;
  const nextSinceRef = useRef(0);
  nextSinceRef.current = nextSince;
  const headRef = useRef(0);
  headRef.current = head;
  const activeSwarmIdRef = useRef<string | undefined>(swarmId);
  activeSwarmIdRef.current = swarmId ?? swarm?.swarmId;

  const genRef = useRef(0);
  const coalescedInFlightRef = useRef(false);
  const coalescedDirtyRef = useRef(false);
  const coalescedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const effectiveScope = scopeProp !== undefined ? scopeProp : resolvedScope;
  const canDrive = effectiveScope === "driver";

  const targetParams = useCallback(
    () => ({
      ...(swarmId ? { swarmId } : {}),
      ...(!swarmId && sessionId ? { sessionId } : {}),
    }),
    [swarmId, sessionId],
  );

  const refresh = useCallback(async () => {
    const gen = ++genRef.current;
    if (!api || !enabled) {
      setSupported(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [hasCap, detectedScope] = await Promise.all([
        api.hasSwarmOrchestration(),
        scopeProp !== undefined ? Promise.resolve(scopeProp) : api.deviceScope().catch(() => null),
      ]);
      if (gen !== genRef.current) return;
      setSupported(hasCap);
      if (scopeProp === undefined) setResolvedScope(detectedScope);
      if (!hasCap) {
        setSwarm(null);
        setSwarms([]);
        setMembers([]);
        setMessages([]);
        setHead(0);
        setNextSince(0);
        setHasMore(false);
        return;
      }

      const target = targetParams();
      const overviewRes = await api.swarmOverview(target);
      if (gen !== genRef.current) return;
      setSwarm(overviewRes.swarm);
      setSwarms(overviewRes.swarms ?? []);

      const resolvedId = overviewRes.swarm?.swarmId ?? swarmId;
      if (!resolvedId) {
        setMembers([]);
        setMessages([]);
        setHead(0);
        setNextSince(0);
        setHasMore(false);
        return;
      }

      const [membersRes, boardRes] = await Promise.all([
        api.swarmMembers({ swarmId: resolvedId, includeKilled }),
        api.swarmBoard({
          swarmId: resolvedId,
          since: 0,
          limit: pageSize,
          channel,
          threadId,
        }),
      ]);
      if (gen !== genRef.current) return;
      setMembers(membersRes.members);
      const merged = mergeBoardMessages([], boardRes.messages);
      setMessages(merged.messages);
      setHead(Math.max(boardRes.head, merged.head));
      setNextSince(boardRes.nextSince);
      setHasMore(boardRes.hasMore);
    } catch (cause) {
      if (gen !== genRef.current) return;
      setError(errorMessage(cause));
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [api, enabled, scopeProp, targetParams, swarmId, includeKilled, pageSize, channel, threadId]);

  /** Incrementally pulls messages after the current cursor (`nextSince`) plus fresh overview & members. */
  const fetchNewer = useCallback(async () => {
    if (!api || !enabled) return;
    const resolvedId = activeSwarmIdRef.current;
    if (!resolvedId) {
      await refresh();
      return;
    }
    try {
      const [overviewRes, membersRes, boardRes] = await Promise.all([
        api.swarmOverview({ swarmId: resolvedId }),
        api.swarmMembers({ swarmId: resolvedId, includeKilled }),
        api.swarmBoard({
          swarmId: resolvedId,
          since: nextSinceRef.current,
          limit: pageSize,
          channel,
          threadId,
        }),
      ]);
      setSwarm(overviewRes.swarm);
      if (overviewRes.swarms) setSwarms(overviewRes.swarms);
      setMembers(membersRes.members);
      const merged = mergeBoardMessages(messagesRef.current, boardRes.messages);
      setMessages(merged.messages);
      setHead(Math.max(headRef.current, boardRes.head, merged.head));
      setNextSince(Math.max(nextSinceRef.current, boardRes.nextSince));
      setHasMore(boardRes.hasMore);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [api, enabled, includeKilled, pageSize, channel, threadId, refresh]);

  const loadMore = useCallback(async () => {
    if (!api || !enabled || loadingMore) return;
    const resolvedId = activeSwarmIdRef.current;
    if (!resolvedId) return;
    setLoadingMore(true);
    try {
      const boardRes = await api.swarmBoard({
        swarmId: resolvedId,
        since: nextSinceRef.current,
        limit: pageSize,
        channel,
        threadId,
      });
      const merged = mergeBoardMessages(messagesRef.current, boardRes.messages);
      setMessages(merged.messages);
      setHead(Math.max(headRef.current, boardRes.head, merged.head));
      setNextSince(Math.max(nextSinceRef.current, boardRes.nextSince));
      setHasMore(boardRes.hasMore);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoadingMore(false);
    }
  }, [api, enabled, loadingMore, pageSize, channel, threadId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Subscribe to host swarm invalidations (`swarm.subscribe` + coalesced `swarm.changed`).
  useEffect(() => {
    if (!api || !enabled || !supported) return;
    let active = true;
    let subscriptionId: string | null = null;

    void api
      .swarmSubscribe(targetParams())
      .then((res) => {
        if (!active) {
          void api.swarmUnsubscribe({ subscriptionId: res.subscriptionId }).catch(() => undefined);
          return;
        }
        subscriptionId = res.subscriptionId;
      })
      .catch(() => undefined);

    const runCoalesced = () => {
      if (coalescedInFlightRef.current) {
        coalescedDirtyRef.current = true;
        return;
      }
      coalescedInFlightRef.current = true;
      coalescedDirtyRef.current = false;
      void fetchNewer().finally(() => {
        coalescedInFlightRef.current = false;
        if (active && coalescedDirtyRef.current) {
          coalescedDirtyRef.current = false;
          runCoalesced();
        }
      });
    };

    const scheduleCoalesced = () => {
      if (coalescedTimerRef.current !== null) {
        coalescedDirtyRef.current = true;
        return;
      }
      coalescedTimerRef.current = setTimeout(() => {
        coalescedTimerRef.current = null;
        if (active) runCoalesced();
      }, 0);
    };

    const unsubSwarm = api.onSwarmChanged(scheduleCoalesced);
    const unsubFeatures = api.onFeaturesChanged(() => { void refresh(); });

    return () => {
      active = false;
      unsubSwarm();
      unsubFeatures();
      if (coalescedTimerRef.current !== null) {
        clearTimeout(coalescedTimerRef.current);
        coalescedTimerRef.current = null;
      }
      if (subscriptionId) {
        void api.swarmUnsubscribe({ subscriptionId }).catch(() => undefined);
      }
    };
  }, [api, enabled, supported, targetParams, fetchNewer, refresh]);

  const guardMutation = useCallback(
    async <T,>(run: (host: HostApi) => Promise<RpcMutationResult<T>>): Promise<RpcMutationResult<T>> => {
      if (!api || !supported) {
        return { ok: false, message: SWARM_ORCHESTRATION_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      if (!canDrive) {
        return { ok: false, message: SWARM_ORCHESTRATION_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setMutating(true);
      setError(null);
      try {
        return await run(api);
      } catch (cause) {
        const message = errorMessage(cause);
        setError(message);
        return { ok: false, message };
      } finally {
        setMutating(false);
      }
    },
    [api, supported, canDrive],
  );

  const postMessage = useCallback(
    async (
      text: string,
      opts: { author?: string; threadId?: string; replyToSeq?: number; tags?: string[]; channel?: string } = {},
    ): Promise<RpcMutationResult<SwarmPostMessageResult>> => {
      const target = activeSwarmIdRef.current ? { swarmId: activeSwarmIdRef.current } : targetParams();
      const res = await guardMutation((host) =>
        host.swarmPostMessage({
          ...target,
          text,
          author: opts.author,
          threadId: opts.threadId ?? threadId,
          replyToSeq: opts.replyToSeq,
          tags: opts.tags,
          channel: opts.channel ?? channel,
        }),
      );
      if (res.ok) {
        const merged = mergeBoardMessages(messagesRef.current, [res.value.message]);
        setMessages(merged.messages);
        const nextHead = Math.max(headRef.current, res.value.head, merged.head);
        setHead(nextHead);
        setNextSince(Math.max(nextSinceRef.current, res.value.message.seq));
      }
      return res;
    },
    [guardMutation, targetParams, threadId, channel],
  );

  const addWorker = useCallback(
    async (
      params: Omit<SwarmAddWorkerParams, "swarmId" | "sessionId">,
    ): Promise<RpcMutationResult<SwarmMemberMutationResult>> => {
      const target = activeSwarmIdRef.current ? { swarmId: activeSwarmIdRef.current } : targetParams();
      const res = await guardMutation((host) => host.swarmAddWorker({ ...target, ...params }));
      if (res.ok) {
        setMembers((prev) => {
          const exists = prev.some((m) => m.name === res.value.member.name);
          return exists
            ? prev.map((m) => (m.name === res.value.member.name ? res.value.member : m))
            : [...prev, res.value.member];
        });
      }
      return res;
    },
    [guardMutation, targetParams],
  );

  const switchModel = useCallback(
    async (name: string, model?: string | null): Promise<RpcMutationResult<SwarmMemberMutationResult>> => {
      const target = activeSwarmIdRef.current ? { swarmId: activeSwarmIdRef.current } : targetParams();
      const res = await guardMutation((host) => host.swarmSwitchModel({ ...target, name, model }));
      if (res.ok) {
        setMembers((prev) => prev.map((m) => (m.name === res.value.member.name ? res.value.member : m)));
      }
      return res;
    },
    [guardMutation, targetParams],
  );

  const killWorker = useCallback(
    async (name: string): Promise<RpcMutationResult<SwarmMemberMutationResult>> => {
      const target = activeSwarmIdRef.current ? { swarmId: activeSwarmIdRef.current } : targetParams();
      const res = await guardMutation((host) => host.swarmKillWorker({ ...target, name }));
      if (res.ok) {
        setMembers((prev) => prev.map((m) => (m.name === res.value.member.name ? res.value.member : m)));
      }
      return res;
    },
    [guardMutation, targetParams],
  );

  const setTitle = useCallback(
    async (title: string): Promise<RpcMutationResult<SwarmSetTitleResult>> => {
      const target = activeSwarmIdRef.current ? { swarmId: activeSwarmIdRef.current } : targetParams();
      const res = await guardMutation((host) => host.swarmSetTitle({ ...target, title }));
      if (res.ok) {
        setSwarm((prev) => (prev ? { ...prev, title: res.value.title, updatedAt: res.value.updatedAt } : prev));
      }
      return res;
    },
    [guardMutation, targetParams],
  );

  const mentionTargets = useMemo(() => extractMentionTargets(members), [members]);

  return {
    supported,
    canDrive,
    loading,
    loadingMore,
    mutating,
    error,
    swarm,
    swarms,
    members,
    messages,
    head,
    hasMore,
    mentionTargets,
    refresh,
    fetchNewer,
    loadMore,
    postMessage,
    addWorker,
    switchModel,
    killWorker,
    setTitle,
  };
}

export interface UseOrchestratorRunsOptions {
  api: HostApi | null;
  sessionId?: string;
  state?: RunState;
  enabled?: boolean;
  scope?: DeviceScope | null;
}

export interface UseOrchestratorRunsResult {
  supported: boolean;
  canDrive: boolean;
  loading: boolean;
  mutating: boolean;
  error: string | null;
  runs: SanitizedRun[];
  refresh: () => Promise<void>;
  createRun: (sessionId: string, plan: unknown) => Promise<RpcMutationResult<RunsCreateResult>>;
}

/** Lists Orchestrator Runs with coalesced `runs.changed` live refresh and Driver-gated `runs.create`. */
export function useOrchestratorRuns(options: UseOrchestratorRunsOptions): UseOrchestratorRunsResult {
  const { api, sessionId, state, enabled = true, scope: scopeProp } = options;
  const [supported, setSupported] = useState(false);
  const [resolvedScope, setResolvedScope] = useState<DeviceScope | null>(scopeProp ?? null);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runs, setRuns] = useState<SanitizedRun[]>([]);

  const genRef = useRef(0);
  const inFlightRef = useRef(false);
  const dirtyRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const effectiveScope = scopeProp !== undefined ? scopeProp : resolvedScope;
  const canDrive = effectiveScope === "driver";

  const refresh = useCallback(async () => {
    const gen = ++genRef.current;
    if (!api || !enabled) {
      setSupported(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [hasCap, detectedScope] = await Promise.all([
        api.hasSwarmOrchestration(),
        scopeProp !== undefined ? Promise.resolve(scopeProp) : api.deviceScope().catch(() => null),
      ]);
      if (gen !== genRef.current) return;
      setSupported(hasCap);
      if (scopeProp === undefined) setResolvedScope(detectedScope);
      if (!hasCap) {
        setRuns([]);
        return;
      }
      const res = await api.runsList({ sessionId, state });
      if (gen !== genRef.current) return;
      setRuns(res.runs);
    } catch (cause) {
      if (gen !== genRef.current) return;
      setError(errorMessage(cause));
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [api, enabled, scopeProp, sessionId, state]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!api || !enabled) return;
    let active = true;
    const runCoalesced = () => {
      if (inFlightRef.current) {
        dirtyRef.current = true;
        return;
      }
      inFlightRef.current = true;
      dirtyRef.current = false;
      void refresh().finally(() => {
        inFlightRef.current = false;
        if (active && dirtyRef.current) {
          dirtyRef.current = false;
          runCoalesced();
        }
      });
    };
    const scheduleCoalesced = () => {
      if (timerRef.current !== null) {
        dirtyRef.current = true;
        return;
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (active) runCoalesced();
      }, 0);
    };
    const unsubRuns = api.onRunsChanged(scheduleCoalesced);
    const unsubFeatures = api.onFeaturesChanged(() => { void refresh(); });
    return () => {
      active = false;
      unsubRuns();
      unsubFeatures();
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [api, enabled, refresh]);

  const createRun = useCallback(
    async (targetSessionId: string, plan: unknown): Promise<RpcMutationResult<RunsCreateResult>> => {
      if (!api || !supported) {
        return { ok: false, message: SWARM_ORCHESTRATION_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      if (!canDrive) {
        return { ok: false, message: SWARM_ORCHESTRATION_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setMutating(true);
      setError(null);
      try {
        const res = await api.runsCreate({ sessionId: targetSessionId, plan });
        if (res.ok) {
          setRuns((prev) => [res.value.run, ...prev.filter((r) => r.id !== res.value.run.id)]);
        }
        return res;
      } catch (cause) {
        const message = errorMessage(cause);
        setError(message);
        return { ok: false, message };
      } finally {
        setMutating(false);
      }
    },
    [api, supported, canDrive],
  );

  return { supported, canDrive, loading, mutating, error, runs, refresh, createRun };
}

export interface UseOrchestratorRunDetailOptions {
  api: HostApi | null;
  runId?: string | null;
  sessionId?: string | null;
  enabled?: boolean;
  scope?: DeviceScope | null;
}

export interface UseOrchestratorRunDetailResult {
  supported: boolean;
  canDrive: boolean;
  loading: boolean;
  mutating: boolean;
  error: string | null;
  run: SanitizedRun | null;
  pieces: RunPiece[];
  mergeOrder: string[];
  ready: string[];
  waiting: RunWaiting[];
  pieceGraph: PieceDependencyNode[];
  pieceSummary: RunPieceSummary;
  awaitingApproval: boolean;
  refresh: () => Promise<void>;
  approvePlan: () => Promise<RpcMutationResult<RunsApprovePlanResult>>;
  rejectPlan: (reason?: string) => Promise<RpcMutationResult<RunsRejectPlanResult>>;
  cancelRun: () => Promise<RpcMutationResult<RunsCancelResult>>;
  retryPiece: (pieceId: string, note?: string) => Promise<RpcMutationResult<RunsRetryPieceResult>>;
  sendBackPiece: (pieceId: string, note?: string) => Promise<RpcMutationResult<RunsSendBackPieceResult>>;
  takeOverPiece: (pieceId: string) => Promise<RpcMutationResult<RunsTakeOverPieceResult>>;
  widenScope: (pieceId: string, own: string[]) => Promise<RpcMutationResult<RunsWidenScopeResult>>;
  mergeRun: (options?: { skip?: string[]; recheck?: boolean }) => Promise<RpcMutationResult<RunsMergeResult>>;
}

/** Single Orchestrator Run detail hook: Plan Approval Gate + Piece Steering + live coalesced `runs.changed` sync. */
export function useOrchestratorRunDetail(
  options: UseOrchestratorRunDetailOptions,
): UseOrchestratorRunDetailResult {
  const { api, runId, sessionId, enabled = true, scope: scopeProp } = options;
  const [supported, setSupported] = useState(false);
  const [resolvedScope, setResolvedScope] = useState<DeviceScope | null>(scopeProp ?? null);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [run, setRun] = useState<SanitizedRun | null>(null);
  const [pieces, setPieces] = useState<RunPiece[]>([]);
  const [mergeOrder, setMergeOrder] = useState<string[]>([]);
  const [ready, setReady] = useState<string[]>([]);
  const [waiting, setWaiting] = useState<RunWaiting[]>([]);

  const activeRunIdRef = useRef<string | null>(runId ?? null);
  activeRunIdRef.current = runId ?? run?.id ?? null;

  const genRef = useRef(0);
  const inFlightRef = useRef(false);
  const dirtyRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const effectiveScope = scopeProp !== undefined ? scopeProp : resolvedScope;
  const canDrive = effectiveScope === "driver";

  const refresh = useCallback(async () => {
    const gen = ++genRef.current;
    if (!api || !enabled || (!runId && !sessionId)) {
      setSupported(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [hasCap, detectedScope] = await Promise.all([
        api.hasSwarmOrchestration(),
        scopeProp !== undefined ? Promise.resolve(scopeProp) : api.deviceScope().catch(() => null),
      ]);
      if (gen !== genRef.current) return;
      setSupported(hasCap);
      if (scopeProp === undefined) setResolvedScope(detectedScope);
      if (!hasCap) {
        setRun(null);
        setPieces([]);
        setMergeOrder([]);
        setReady([]);
        setWaiting([]);
        return;
      }

      const getRes = await api.runsGet({
        ...(runId ? { runId } : {}),
        ...(!runId && sessionId ? { sessionId } : {}),
      });
      if (gen !== genRef.current) return;
      setRun(getRes.run);
      const resolvedRunId = getRes.run?.id ?? runId ?? null;
      if (!resolvedRunId) {
        setPieces([]);
        setMergeOrder([]);
        setReady([]);
        setWaiting([]);
        return;
      }
      const piecesRes = await api.runsPieces({ runId: resolvedRunId });
      if (gen !== genRef.current) return;
      setPieces(piecesRes.pieces);
      setMergeOrder(piecesRes.mergeOrder);
      setReady(piecesRes.ready);
      setWaiting(piecesRes.waiting);
    } catch (cause) {
      if (gen !== genRef.current) return;
      setError(errorMessage(cause));
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [api, enabled, runId, sessionId, scopeProp]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!api || !enabled) return;
    let active = true;
    const runCoalesced = () => {
      if (inFlightRef.current) {
        dirtyRef.current = true;
        return;
      }
      inFlightRef.current = true;
      dirtyRef.current = false;
      void refresh().finally(() => {
        inFlightRef.current = false;
        if (active && dirtyRef.current) {
          dirtyRef.current = false;
          runCoalesced();
        }
      });
    };
    const scheduleCoalesced = () => {
      if (timerRef.current !== null) {
        dirtyRef.current = true;
        return;
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (active) runCoalesced();
      }, 0);
    };
    const unsubRuns = api.onRunsChanged(scheduleCoalesced);
    const unsubFeatures = api.onFeaturesChanged(() => { void refresh(); });
    return () => {
      active = false;
      unsubRuns();
      unsubFeatures();
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [api, enabled, refresh]);

  const guardMutation = useCallback(
    async <T extends { run: SanitizedRun }>(
      call: (host: HostApi, targetRunId: string) => Promise<RpcMutationResult<T>>,
    ): Promise<RpcMutationResult<T>> => {
      const targetRunId = activeRunIdRef.current;
      if (!api || !supported || !targetRunId) {
        return { ok: false, message: SWARM_ORCHESTRATION_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      if (!canDrive) {
        return { ok: false, message: SWARM_ORCHESTRATION_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setMutating(true);
      setError(null);
      try {
        const res = await call(api, targetRunId);
        if (res.ok) {
          setRun(res.value.run);
          setPieces(res.value.run.pieces);
        }
        return res;
      } catch (cause) {
        const message = errorMessage(cause);
        setError(message);
        return { ok: false, message };
      } finally {
        setMutating(false);
      }
    },
    [api, supported, canDrive],
  );

  const approvePlan = useCallback(
    () => guardMutation((host, id) => host.runsApprovePlan({ runId: id })),
    [guardMutation],
  );

  const rejectPlan = useCallback(
    (reason?: string) => guardMutation((host, id) => host.runsRejectPlan({ runId: id, reason })),
    [guardMutation],
  );

  const cancelRun = useCallback(
    () => guardMutation((host, id) => host.runsCancel({ runId: id })),
    [guardMutation],
  );

  const retryPiece = useCallback(
    (pieceId: string, note?: string) =>
      guardMutation((host, id) => host.runsRetryPiece({ runId: id, pieceId, note })),
    [guardMutation],
  );

  const sendBackPiece = useCallback(
    (pieceId: string, note?: string) =>
      guardMutation((host, id) => host.runsSendBackPiece({ runId: id, pieceId, note })),
    [guardMutation],
  );

  const takeOverPiece = useCallback(
    (pieceId: string) => guardMutation((host, id) => host.runsTakeOverPiece({ runId: id, pieceId })),
    [guardMutation],
  );

  const widenScope = useCallback(
    (pieceId: string, own: string[]) =>
      guardMutation((host, id) => host.runsWidenScope({ runId: id, pieceId, own })),
    [guardMutation],
  );

  const mergeRun = useCallback(
    (opts: { skip?: string[]; recheck?: boolean } = {}) =>
      guardMutation((host, id) => host.runsMerge({ runId: id, skip: opts.skip, recheck: opts.recheck })),
    [guardMutation],
  );

  const pieceGraph = useMemo(() => buildPieceDependencyGraph(pieces), [pieces]);
  const pieceSummary = useMemo(() => summarizeRunPieces(pieces), [pieces]);

  return {
    supported,
    canDrive,
    loading,
    mutating,
    error,
    run,
    pieces,
    mergeOrder,
    ready,
    waiting,
    pieceGraph,
    pieceSummary,
    awaitingApproval: run?.state === "awaitingApproval",
    refresh,
    approvePlan,
    rejectPlan,
    cancelRun,
    retryPiece,
    sendBackPiece,
    takeOverPiece,
    widenScope,
    mergeRun,
  };
}
