/**
 * `/swarm` Slash-Command Parser & Live Swarm Bootstrapper (PRO-616).
 *
 * Mirrors `src/lib/goalCommand.ts` conventions so typing
 * `/swarm Build X with parallel workers --workers 3 --model claude-sonnet-4-6 --target ssh:gpu-1`
 * parses cleanly into `{ goal, workerCount?, model?, machineTarget?, title? }`
 * and bootstraps a live swarm session via `createSwarm`.
 */

import { useEffect, useSyncExternalStore } from "react";
import { normalizeHandle, type SwarmMachineTarget } from "@/lib/swarmBoard";
import { isOptimisticSessionId } from "@/lib/optimisticSession";
import { isLocalKey, parseCloudWorkspaceKey, parseMachineKey } from "@/types/target";
import {
  addSwarmWorker,
  createSwarm,
  getSwarmSnapshot,
  listSwarms,
  resolveRemoteSwarmClient,
  subscribeSwarmBoardEvents,
  type SwarmMember,
  type SwarmSnapshot,
  type SwarmSummary,
  type SwarmTransportTarget,
  type SwarmWorkspaceMode,
} from "@/lib/swarmClient";

export const SWARM_LAUNCHED_EVENT = "terminalx:swarm-launched";

export interface ActiveSwarmSelection {
  swarmId: string | null;
  explicit: boolean;
  sessionId: string | null;
}

const EMPTY_ACTIVE_SWARM_SELECTION: ActiveSwarmSelection = {
  swarmId: null,
  explicit: false,
  sessionId: null,
};

let activeSwarmSelection: ActiveSwarmSelection = EMPTY_ACTIVE_SWARM_SELECTION;
let pendingSwarmOpen = false;
const activeSwarmListeners = new Set<() => void>();

export function getActiveSwarmId(): string | null {
  return activeSwarmSelection.swarmId;
}

export function getActiveSwarmSelection(): ActiveSwarmSelection {
  return activeSwarmSelection;
}

export function setActiveSwarmId(
  swarmId: string | null,
  options: { explicit?: boolean; sessionId?: string } = {},
): void {
  if (swarmId === null) {
    resetSwarmSessionCache();
  }
  const explicit = swarmId !== null && options.explicit === true;
  const sessionId = swarmId !== null ? (options.sessionId?.trim() || null) : null;
  if (
    activeSwarmSelection.swarmId === swarmId &&
    activeSwarmSelection.explicit === explicit &&
    activeSwarmSelection.sessionId === sessionId
  ) {
    return;
  }
  activeSwarmSelection =
    swarmId === null
      ? EMPTY_ACTIVE_SWARM_SELECTION
      : { swarmId, explicit, sessionId };
  for (const listener of activeSwarmListeners) {
    listener();
  }
}

export function subscribeActiveSwarmId(listener: () => void): () => void {
  activeSwarmListeners.add(listener);
  return () => {
    activeSwarmListeners.delete(listener);
  };
}

export function useActiveSwarmSelection(): ActiveSwarmSelection {
  return useSyncExternalStore(
    subscribeActiveSwarmId,
    getActiveSwarmSelection,
    () => EMPTY_ACTIVE_SWARM_SELECTION,
  );
}

export function useActiveSwarmId(): string | null {
  return useActiveSwarmSelection().swarmId;
}

// ---------------------------------------------------------------------------
// Persisted Session Swarm Resolution & Legacy Worker Tab Index
// ---------------------------------------------------------------------------

export interface SessionSwarmInfo {
  /** Active or most-recent swarm bound to this session, if any. */
  swarmId: string | null;
  /** Coordinator member `tabId`s across all swarms bound to this session. */
  coordinatorTabIds: ReadonlySet<string>;
  /** Non-coordinator member `tabId`s across all swarms bound to this session. */
  workerTabIds: ReadonlySet<string>;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_SESSION_SWARM_INFO: SessionSwarmInfo = {
  swarmId: null,
  coordinatorTabIds: EMPTY_STRING_SET,
  workerTabIds: EMPTY_STRING_SET,
};
const noopSubscribe = () => () => {};
const MAX_SWARMS_TO_INSPECT = 40;

interface CachedSwarmRecord {
  bucket: string;
  signature: string;
  updatedAt: string;
  activeWorkerCount: number;
  snapshot: SwarmSnapshot;
}

const snapshotCache = new Map<string, CachedSwarmRecord>();
let sessionInfoBySession = new Map<string, SessionSwarmInfo>();
let swarmSessionIds = new Map<string, ReadonlySet<string>>();
/** Swarm ID -> the newer swarm that now owns the same coordinator tab. */
let supersededSwarmIds = new Map<string, string>();
let sessionSwarmVersion = 0;
let hydratedOnce = false;
const hydratedBuckets = new Set<string>();
const inFlightRefreshes = new Map<string, Promise<void>>();
const pendingRefreshBuckets = new Set<string>();
const invalidationEpochs = new Map<string, number>();
const sessionSwarmListeners = new Set<() => void>();
let boardEventUnlisten: (() => void) | null = null;
let boardEventSubscribing = false;

function extractRuntimeSessionId(sessionId: string | undefined): string | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed) return undefined;
  return (
    parseCloudWorkspaceKey(trimmed)?.sessionId ??
    parseMachineKey(trimmed)?.sessionId ??
    trimmed
  );
}

function remoteBucketKey(remoteTarget?: SwarmTransportTarget): string {
  if (!remoteTarget) return "local";
  if ("target" in remoteTarget && remoteTarget.target && remoteTarget.target.kind !== "local") {
    const t = remoteTarget.target;
    return t.kind === "machine"
      ? `machine:${t.machineId}:${t.projectId ?? ""}`
      : `cloud:${t.organizationId}:${t.workspaceId}`;
  }
  if ("kind" in remoteTarget && remoteTarget.kind !== "local") {
    return remoteTarget.kind === "machine"
      ? `machine:${remoteTarget.machineId}:${remoteTarget.projectId ?? ""}`
      : `cloud:${remoteTarget.organizationId}:${remoteTarget.workspaceId}`;
  }
  return "remote-client";
}

function notifySessionSwarmListeners(): void {
  sessionSwarmVersion += 1;
  for (const listener of sessionSwarmListeners) {
    listener();
  }
}

function membersOfSnapshot(snapshot: SwarmSnapshot): readonly SwarmMember[] {
  if (Array.isArray(snapshot.workers)) return snapshot.workers;
  const legacy = (snapshot as unknown as { members?: SwarmMember[] }).members;
  return Array.isArray(legacy) ? legacy : [];
}

function isLiveWorkerState(state: string | undefined): boolean {
  return state === "working" || state === "waiting" || state === "blocked";
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function rebuildSessionSwarmIndex(
  extraTabMatches?: { sessionId: string; tabIds: ReadonlySet<string> },
): void {
  const nextSwarmSessions = new Map<string, Set<string>>();
  // `${sessionId}\u0000${tabId}` -> swarms whose coordinator is bound to that tab.
  const coordinatorTabSwarms = new Map<
    string,
    { id: string; updatedAt: string; live: boolean }[]
  >();
  const sessionMatches = new Map<
    string,
    {
      bestActive: { id: string; updatedAt: string } | null;
      bestAny: { id: string; updatedAt: string } | null;
      coordinatorTabIds: Set<string>;
      workerTabIds: Set<string>;
    }
  >();

  const ensureEntry = (sid: string) => {
    let entry = sessionMatches.get(sid);
    if (!entry) {
      entry = {
        bestActive: null,
        bestAny: null,
        coordinatorTabIds: new Set<string>(),
        workerTabIds: new Set<string>(),
      };
      sessionMatches.set(sid, entry);
    }
    return entry;
  };

  for (const record of snapshotCache.values()) {
    const { snapshot, updatedAt, activeWorkerCount } = record;
    const members = membersOfSnapshot(snapshot);
    const matchedSessions = new Set<string>();

    const summarySessionId = (snapshot as unknown as { sessionId?: string }).sessionId?.trim();
    if (summarySessionId) matchedSessions.add(summarySessionId);

    for (const member of members) {
      const mSid = member.sessionId?.trim();
      if (mSid) matchedSessions.add(mSid);
      if (
        extraTabMatches &&
        member.tabId &&
        extraTabMatches.tabIds.has(member.tabId)
      ) {
        matchedSessions.add(extraTabMatches.sessionId);
      }
    }

    if (matchedSessions.size > 0) {
      nextSwarmSessions.set(snapshot.swarmId, matchedSessions);
    }

    for (const member of members) {
      if (normalizeHandle(member.name) !== "coordinator") continue;
      const mSid = member.sessionId?.trim();
      const tid = member.tabId?.trim();
      if (!mSid || !tid) continue;
      const key = `${mSid}\u0000${tid}`;
      const list = coordinatorTabSwarms.get(key) ?? [];
      list.push({ id: snapshot.swarmId, updatedAt, live: isLiveWorkerState(member.state) });
      coordinatorTabSwarms.set(key, list);
    }

    const hasActive =
      activeWorkerCount > 0 ||
      members.some((m) => normalizeHandle(m.name) !== "coordinator" && isLiveWorkerState(m.state));

    for (const sid of matchedSessions) {
      const entry = ensureEntry(sid);
      if (!entry.bestAny || updatedAt.localeCompare(entry.bestAny.updatedAt) > 0) {
        if (!snapshot.supersededBy) entry.bestAny = { id: snapshot.swarmId, updatedAt };
      }
      if (hasActive && (!entry.bestActive || updatedAt.localeCompare(entry.bestActive.updatedAt) > 0)) {
        if (!snapshot.supersededBy) entry.bestActive = { id: snapshot.swarmId, updatedAt };
      }
      if (!entry.bestAny) {
        entry.bestAny = { id: snapshot.swarmId, updatedAt };
      }
      for (const member of members) {
        const tid = member.tabId?.trim();
        if (!tid) continue;
        const mSid = member.sessionId?.trim();
        if (mSid && mSid !== sid) continue;
        if (normalizeHandle(member.name) === "coordinator") {
          entry.coordinatorTabIds.add(tid);
        } else {
          entry.workerTabIds.add(tid);
        }
      }
    }
  }

  const nextInfo = new Map<string, SessionSwarmInfo>();
  let changed = false;
  for (const [sid, entry] of sessionMatches) {
    const swarmId = entry.bestActive?.id ?? entry.bestAny?.id ?? null;
    const prev = sessionInfoBySession.get(sid);
    if (
      prev &&
      prev.swarmId === swarmId &&
      setsEqual(prev.coordinatorTabIds, entry.coordinatorTabIds) &&
      setsEqual(prev.workerTabIds, entry.workerTabIds)
    ) {
      nextInfo.set(sid, prev);
    } else {
      nextInfo.set(sid, {
        swarmId,
        coordinatorTabIds: entry.coordinatorTabIds,
        workerTabIds: entry.workerTabIds,
      });
      changed = true;
    }
  }
  if (nextInfo.size !== sessionInfoBySession.size) changed = true;

  const nextSuperseded = new Map<string, string>();
  for (const record of snapshotCache.values()) {
    const nextId = record.snapshot.supersededBy?.trim();
    if (nextId) nextSuperseded.set(record.snapshot.swarmId, nextId);
  }
  for (const list of coordinatorTabSwarms.values()) {
    if (list.length < 2) continue;
    const current = list
      .filter((s) => s.live)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (!current) continue;
    for (const s of list) {
      if (s.id !== current.id && !s.live && !nextSuperseded.has(s.id)) nextSuperseded.set(s.id, current.id);
    }
  }

  swarmSessionIds = nextSwarmSessions;
  supersededSwarmIds = nextSuperseded;
  sessionInfoBySession = nextInfo;
  if (changed) notifySessionSwarmListeners();
}

/** Record a known `SwarmSnapshot` immediately into the session swarm index. */
export function registerSwarmSnapshot(snapshot: SwarmSnapshot): void {
  const members = membersOfSnapshot(snapshot);
  const activeWorkerCount = members.filter((m) => isLiveWorkerState(m.state)).length;
  const updatedAt = snapshot.updatedAt || snapshot.createdAt || "";
  const latestSeq = snapshot.messages?.reduce((max, m) => Math.max(max, m.seq), 0) ?? 0;
  snapshotCache.set(`local\u0000${snapshot.swarmId}`, {
    bucket: "local",
    signature: `${updatedAt}:${members.length}:${latestSeq}`,
    updatedAt,
    activeWorkerCount,
    snapshot,
  });
  rebuildSessionSwarmIndex();
}

/** Clear cached session swarm metadata (for unit test isolation). */
export function resetSwarmSessionCache(): void {
  snapshotCache.clear();
  sessionInfoBySession = new Map();
  swarmSessionIds = new Map();
  supersededSwarmIds = new Map();
  hydratedOnce = false;
  hydratedBuckets.clear();
  inFlightRefreshes.clear();
  pendingRefreshBuckets.clear();
  invalidationEpochs.clear();
  if (boardEventUnlisten) {
    boardEventUnlisten();
    boardEventUnlisten = null;
  }
  boardEventSubscribing = false;
  notifySessionSwarmListeners();
}

function ensureBoardEventSubscription(): void {
  if (boardEventUnlisten || boardEventSubscribing || sessionSwarmListeners.size === 0) return;
  boardEventSubscribing = true;
  void subscribeSwarmBoardEvents((event) => {
    if (
      event.kind === "swarmCreated" ||
      event.kind === "memberAdded" ||
      event.kind === "memberKilled" ||
      event.kind === "memberStateChanged"
    ) {
      const cacheKey = `local\u0000${event.swarmId}`;
      // Read again, but known until then: dropped, the session had no team for a moment whenever a second change came
      // during the read, and its board was closed and opened anew.
      const known = snapshotCache.get(cacheKey);
      if (known) snapshotCache.set(cacheKey, { ...known, signature: "" });
      invalidationEpochs.set(cacheKey, (invalidationEpochs.get(cacheKey) ?? 0) + 1);
      void refreshSessionSwarms(undefined, undefined, undefined, { force: true });
    }
  })
    .then((unlisten) => {
      boardEventSubscribing = false;
      if (sessionSwarmListeners.size === 0) {
        unlisten();
      } else {
        boardEventUnlisten = unlisten;
      }
    })
    .catch(() => {
      boardEventSubscribing = false;
    });
}

export function subscribeSessionSwarms(listener: () => void): () => void {
  sessionSwarmListeners.add(listener);
  ensureBoardEventSubscription();
  return () => {
    sessionSwarmListeners.delete(listener);
    if (sessionSwarmListeners.size === 0 && boardEventUnlisten) {
      boardEventUnlisten();
      boardEventUnlisten = null;
    }
  };
}

export function getSessionSwarmInfo(
  sessionId: string | undefined,
  allowRemote = false,
): SessionSwarmInfo {
  if (!sessionId || (!allowRemote && !isLocalKey(sessionId))) return EMPTY_SESSION_SWARM_INFO;
  const direct = sessionInfoBySession.get(sessionId);
  if (direct) return direct;
  const runtimeSid = extractRuntimeSessionId(sessionId);
  if (runtimeSid && runtimeSid !== sessionId) {
    return sessionInfoBySession.get(runtimeSid) ?? EMPTY_SESSION_SWARM_INFO;
  }
  return EMPTY_SESSION_SWARM_INFO;
}

/** Extract all session IDs referenced by a swarm snapshot (summary or member rows). */
export function swarmSnapshotSessionIds(snapshot: SwarmSnapshot | null | undefined): Set<string> {
  const ids = new Set<string>();
  if (!snapshot) return ids;
  const extended = snapshot as SwarmSnapshot & { sessionId?: string; launchedSessionId?: string };
  const launchedSid = extended.launchedSessionId?.trim();
  if (launchedSid) ids.add(launchedSid);
  const summarySid = extended.sessionId?.trim();
  if (summarySid) ids.add(summarySid);
  for (const member of membersOfSnapshot(snapshot)) {
    const mSid = member.sessionId?.trim();
    if (mSid) ids.add(mSid);
  }
  return ids;
}

/**
 * Compare a swarm-recorded session ID against a UI session ID without allowing
 * cross-host or local-vs-remote collisions.
 * - Qualified remote keys (`cloud:...`, `machine:...`) must match identically when
 *   both sides are qualified.
 * - A raw runtime session ID matches a qualified remote key only when explicitly
 *   allowed (e.g. a remote RPC snapshot whose workers carry raw host-local IDs).
 */
function swarmSessionIdMatches(
  recordedSessionId: string,
  targetSessionId: string,
  allowRawAgainstQualified: boolean,
): boolean {
  if (recordedSessionId === targetSessionId) return true;
  if (!allowRawAgainstQualified) return false;
  if (!isLocalKey(recordedSessionId)) return false;
  if (isLocalKey(targetSessionId)) return false;
  return extractRuntimeSessionId(targetSessionId) === recordedSessionId;
}

/**
 * Whether a `SWARM_LAUNCHED_EVENT` snapshot targets `sessionId`.
 * Returns `true` when the event carries no session metadata (legacy/unscoped launches)
 * or when one of its session IDs matches `sessionId`.
 */
export function swarmEventTargetsSession(
  snapshot: SwarmSnapshot | null | undefined,
  sessionId: string,
): boolean {
  const extended = snapshot as (SwarmSnapshot & { launchedSessionId?: string }) | null | undefined;
  const launchedSid = extended?.launchedSessionId?.trim();
  if (launchedSid) {
    return swarmSessionIdMatches(launchedSid, sessionId, isLocalKey(launchedSid) && !isLocalKey(sessionId));
  }
  const ids = swarmSnapshotSessionIds(snapshot);
  if (ids.size === 0) return true;
  for (const id of ids) {
    if (swarmSessionIdMatches(id, sessionId, true)) return true;
  }
  return false;
}

/**
 * Resolve the effective swarm ID to display for `sessionId`.
 * Uses `explicitOrActiveId` when it is not known to belong to a different session;
 * falls back to the persisted swarm resolved for `sessionId` when `explicitOrActiveId`
 * is `null` or belongs to another session. An implicitly active swarm whose
 * coordinator tab now runs a newer live swarm follows that tab to the newer swarm;
 * a swarm the person opened explicitly is never redirected.
 */
export function resolveEffectiveSwarmId(
  explicitOrActiveId: string | null,
  sessionId: string | undefined,
  sessionResolvedId: string | null,
): string | null {
  if (!explicitOrActiveId) return sessionResolvedId;
  if (!sessionId || explicitOrActiveId === sessionResolvedId) return explicitOrActiveId;
  const runtimeSid = extractRuntimeSessionId(sessionId);
  const isCurrentActive = explicitOrActiveId === activeSwarmSelection.swarmId;
  const chosenExplicitly = activeSwarmSelection.explicit && isCurrentActive;
  if (isCurrentActive && activeSwarmSelection.sessionId) {
    if (!swarmSessionIdMatches(activeSwarmSelection.sessionId, sessionId, false)) {
      return sessionResolvedId;
    }
  } else if (isOptimisticSessionId(sessionId)) {
    return sessionResolvedId;
  }
  if (!chosenExplicitly) {
    let current = explicitOrActiveId;
    const seen = new Set<string>([current]);
    let matched: string | null = null;
    while (true) {
      const next = supersededSwarmIds.get(current);
      if (!next || seen.has(next)) break;
      seen.add(next);
      current = next;
      const sessions = swarmSessionIds.get(current);
      if (sessions?.has(sessionId) || (runtimeSid && sessions?.has(runtimeSid))) matched = current;
    }
    if (matched) return matched;
  }
  const boundSessions = swarmSessionIds.get(explicitOrActiveId);
  if (
    boundSessions &&
    boundSessions.size > 0 &&
    !boundSessions.has(sessionId) &&
    !(runtimeSid && boundSessions.has(runtimeSid))
  ) {
    return sessionResolvedId;
  }
  return explicitOrActiveId;
}

/**
 * Refresh persisted swarms from the backend (`swarm_list` + cached `swarm_get_snapshot`)
 * or remote `swarm/1` RPC host and update the per-session swarm & legacy worker tab index.
 */
export async function refreshSessionSwarms(
  sessionId?: string,
  tabIds?: readonly string[],
  remoteTarget?: SwarmTransportTarget,
  options?: { force?: boolean },
): Promise<void> {
  const isRemoteSession = sessionId !== undefined && !isLocalKey(sessionId);
  if (isRemoteSession && !remoteTarget) return;
  const bucket = remoteTarget ? remoteBucketKey(remoteTarget) : "local";
  const inFlight = inFlightRefreshes.get(bucket);
  if (inFlight) {
    if (options?.force) {
      pendingRefreshBuckets.add(bucket);
    }
    await inFlight;
    if (sessionId && tabIds && tabIds.length > 0 && !sessionInfoBySession.has(sessionId)) {
      rebuildSessionSwarmIndex({ sessionId, tabIds: new Set(tabIds) });
    }
    return;
  }

  let rescheduleAfter = false;
  const run = (async () => {
    try {
      let passes = 0;
      do {
        pendingRefreshBuckets.delete(bucket);
        passes += 1;
        if (remoteTarget) {
          const remoteCtx = await resolveRemoteSwarmClient(remoteTarget).catch(() => null);
          if (!remoteCtx || !remoteCtx.client.hasCapability("swarm/1")) {
            hydratedBuckets.add(bucket);
            notifySessionSwarmListeners();
            return;
          }
        }
        const summaries = await listSwarms(undefined, remoteTarget);
        if (!Array.isArray(summaries)) {
          if (bucket === "local") hydratedOnce = true;
          hydratedBuckets.add(bucket);
          notifySessionSwarmListeners();
          return;
        }

        const inspected = summaries.slice(0, MAX_SWARMS_TO_INSPECT);
        const liveKeys = new Set(inspected.map((s) => `${bucket}\u0000${s.swarmId}`));
        for (const [cachedKey, record] of snapshotCache.entries()) {
          if (record.bucket === bucket && !liveKeys.has(cachedKey)) {
            snapshotCache.delete(cachedKey);
          }
        }

        await Promise.all(
          inspected.map(async (summary: SwarmSummary) => {
            const sig = `${summary.updatedAt}:${summary.workerCount}:${summary.activeWorkerCount ?? 0}:${summary.latestSeq}`;
            const cacheKey = `${bucket}\u0000${summary.swarmId}`;
            const existing = snapshotCache.get(cacheKey);
            if (existing && existing.signature === sig) return;
            const epochBefore = invalidationEpochs.get(cacheKey) ?? 0;
            try {
              // Read with each agent that starts or ends a turn, and kept: the members say all that is asked of it here.
              const snapshot = await getSwarmSnapshot(summary.swarmId, remoteTarget, { withMessages: false });
              if (!snapshot || typeof snapshot.swarmId !== "string") return;
              // Do not write a stale snapshot back if a newer board event invalidated this
              // swarm while the fetch was in flight.
              if ((invalidationEpochs.get(cacheKey) ?? 0) !== epochBefore) return;
              snapshotCache.set(cacheKey, {
                bucket,
                signature: sig,
                updatedAt: summary.updatedAt || snapshot.updatedAt || snapshot.createdAt || "",
                activeWorkerCount: summary.activeWorkerCount ?? 0,
                snapshot,
              });
            } catch {
              // Skip unreadable/vanished swarm snapshots gracefully.
            }
          }),
        );

        if (bucket === "local") hydratedOnce = true;
        hydratedBuckets.add(bucket);
        rebuildSessionSwarmIndex(
          sessionId && tabIds && tabIds.length > 0
            ? { sessionId, tabIds: new Set(tabIds) }
            : undefined,
        );
        // Always notify once after hydration so resolving flags settle even when 0 swarms exist.
        notifySessionSwarmListeners();
      } while (pendingRefreshBuckets.has(bucket) && passes < 3);
      rescheduleAfter = pendingRefreshBuckets.has(bucket);
    } catch {
      if (bucket === "local") hydratedOnce = true;
      hydratedBuckets.add(bucket);
      notifySessionSwarmListeners();
    } finally {
      pendingRefreshBuckets.delete(bucket);
      inFlightRefreshes.delete(bucket);
    }
  })();

  inFlightRefreshes.set(bucket, run);
  await run;
  if (rescheduleAfter) {
    await refreshSessionSwarms(sessionId, tabIds, remoteTarget);
  }
}

/**
 * Subscribe to the persisted swarm info (active/most-recent `swarmId` and non-coordinator
 * `workerTabIds`) for `sessionId`, triggering a cached backend lookup on mount/session change.
 */
export function useSessionSwarmInfo(
  sessionId: string | undefined,
  tabIds?: readonly string[],
  remoteTarget?: SwarmTransportTarget,
): SessionSwarmInfo & { resolving: boolean } {
  const allowRemote = Boolean(remoteTarget);
  const lookupSessionId =
    sessionId && (isLocalKey(sessionId) || allowRemote) ? sessionId : undefined;
  const bucket = remoteTarget ? remoteBucketKey(remoteTarget) : "local";
  const tabKeySignature = lookupSessionId && tabIds && tabIds.length > 0 ? tabIds.join("\0") : "";
  useSyncExternalStore(
    lookupSessionId ? subscribeSessionSwarms : noopSubscribe,
    () => (lookupSessionId ? sessionSwarmVersion : 0),
    () => 0,
  );

  useEffect(() => {
    if (!lookupSessionId) return;
    void refreshSessionSwarms(
      lookupSessionId,
      tabKeySignature ? tabKeySignature.split("\0") : undefined,
      remoteTarget,
    );
  }, [lookupSessionId, tabKeySignature, bucket]);

  if (!lookupSessionId) {
    return { ...EMPTY_SESSION_SWARM_INFO, resolving: false };
  }
  const info = getSessionSwarmInfo(lookupSessionId, allowRemote);
  const isHydrated = bucket === "local" ? hydratedOnce || hydratedBuckets.has(bucket) : hydratedBuckets.has(bucket);
  const resolving = !info.swarmId && (!isHydrated || inFlightRefreshes.has(bucket));
  return { ...info, resolving };
}

/**
 * Resolve the effective swarm ID for a view given an explicit/global `swarmId` and an optional
 * `sessionId`. When `explicitSwarmId` is `null` and `sessionId` is provided, automatically
 * resolves the session's active/most-recent persisted swarm ID.
 */
export function useResolvedSwarmId(
  explicitSwarmId: string | null,
  sessionId: string | undefined,
  remoteTarget?: SwarmTransportTarget,
): { swarmId: string | null; resolving: boolean } {
  const { swarmId: activeSwarmId } = useActiveSwarmSelection();
  const eligible = Boolean(sessionId && !isOptimisticSessionId(sessionId));
  const lookupSessionId = explicitSwarmId || !eligible ? undefined : sessionId;
  const sessionInfo = useSessionSwarmInfo(lookupSessionId, undefined, remoteTarget);
  if (explicitSwarmId) {
    return { swarmId: explicitSwarmId, resolving: false };
  }
  if (!eligible) {
    return { swarmId: null, resolving: false };
  }
  const resolved = resolveEffectiveSwarmId(activeSwarmId, sessionId, sessionInfo.swarmId);
  return {
    swarmId: resolved,
    resolving: !resolved && Boolean(lookupSessionId) && sessionInfo.resolving,
  };
}

/**
 * Consume the one-shot flag set when `/swarm` launches a new swarm so a freshly
 * mounted `RunView` opens directly onto the Swarm Board tab.
 */
export function consumePendingSwarmOpen(): boolean {
  if (!pendingSwarmOpen) return false;
  pendingSwarmOpen = false;
  return true;
}

/**
 * Mark a newly bootstrapped swarm as active and dispatch a window event so
 * orchestration views (e.g. `RunView`) can open the live Swarm Board.
 */
export function notifySwarmLaunched(snapshot: SwarmSnapshot, sessionId?: string): void {
  pendingSwarmOpen = true;
  registerSwarmSnapshot(snapshot);
  const members = membersOfSnapshot(snapshot);
  const snapshotSessionId =
    sessionId?.trim() ||
    (snapshot as SwarmSnapshot & { sessionId?: string }).sessionId?.trim() ||
    members.find((m) => normalizeHandle(m.name) === "coordinator")?.sessionId?.trim() ||
    members.find((m) => Boolean(m.sessionId?.trim()))?.sessionId?.trim() ||
    undefined;
  setActiveSwarmId(snapshot.swarmId, snapshotSessionId ? { sessionId: snapshotSessionId } : {});
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    const detail = snapshotSessionId
      ? ({ ...snapshot, launchedSessionId: snapshotSessionId } as SwarmSnapshot)
      : snapshot;
    window.dispatchEvent(new CustomEvent<SwarmSnapshot>(SWARM_LAUNCHED_EVENT, { detail }));
  }
}

export const MAX_SWARM_WORKERS = 16;

export interface ParsedSwarmCommand {
  goal: string;
  workerCount?: number;
  agent?: string;
  model?: string;
  effort?: string;
  coordinatorAgent?: string;
  coordinatorModel?: string;
  coordinatorEffort?: string;
  workspaceMode?: SwarmWorkspaceMode;
  machineTarget?: SwarmMachineTarget;
  title?: string;
  /** Optional target directory / worktree override (`--dir`, `--cwd`, `--root`, `--worktree`). */
  rootDir?: string;
  /** Run only this task in Swarm mode without enabling sticky session persistence (`--once`). */
  once?: boolean;
}

export interface RunningAgentsBeforeSwarm {
  currentTabRunning: boolean;
  otherRunningTabs: Array<{ id: string; title: string }>;
}

/**
 * Inspect tabs in the session before launching `/swarm` (S9) so we warn
 * instead of silently interrupting an active turn or background agents.
 */
export function runningAgentsBeforeSwarmLaunch(
  tabs: ReadonlyArray<{ id: string; title?: string | null; status?: string | null }>,
  currentTabId: string,
  currentTabBusy: boolean,
): RunningAgentsBeforeSwarm {
  let currentTabRunning = currentTabBusy;
  const otherRunningTabs: Array<{ id: string; title: string }> = [];
  for (const t of tabs) {
    const running = t.status === "in_progress";
    if (t.id === currentTabId) {
      if (running) currentTabRunning = true;
    } else if (running) {
      otherRunningTabs.push({ id: t.id, title: t.title?.trim() || t.id });
    }
  }
  return { currentTabRunning, otherRunningTabs };
}

function parseWorkspaceModeToken(raw: string): SwarmWorkspaceMode | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower === "inherit" || lower === "share" || lower === "branch") {
    return lower;
  }
  return undefined;
}

/**
 * Parse a machine target token such as:
 * - `auto` -> `{ kind: "auto", hostId: "auto" }`
 * - `local` -> `{ kind: "local", hostId: "local" }`
 * - `machine:<id>` -> `{ kind: "machine", hostId: "<id>" }`
 * - `ssh:<host>` -> `{ kind: "ssh", hostId: "<host>" }`
 * - `cloud:<org>:<ws>` -> `{ kind: "cloud-vm", hostId: "<org>:<ws>" }`
 * - `vm:<id>` / `cloud-vm:<id>` -> `{ kind: "cloud-vm", hostId: "<id>" }`
 */
export function parseMachineTargetToken(raw: string): SwarmMachineTarget | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "auto") {
    return { kind: "auto", hostId: "auto" };
  }
  if (lower === "local") {
    return { kind: "local", hostId: "local" };
  }
  if (lower.startsWith("local:")) {
    const hostId = trimmed.slice("local:".length).trim() || "local";
    return { kind: "local", hostId };
  }
  if (lower.startsWith("machine:")) {
    const hostId = trimmed.slice("machine:".length).trim();
    return hostId ? { kind: "machine", hostId } : undefined;
  }
  if (lower.startsWith("ssh:")) {
    const hostId = trimmed.slice("ssh:".length).trim();
    return hostId ? { kind: "ssh", hostId } : undefined;
  }
  if (lower.startsWith("cloud:")) {
    const rest = trimmed.slice("cloud:".length).trim();
    if (!rest) return undefined;
    if (rest.includes(":")) {
      const [org, ws, ...extra] = rest.split(":");
      if (!org?.trim() || !ws?.trim() || extra.length > 0) return undefined;
      return { kind: "cloud-vm", hostId: `${org.trim()}:${ws.trim()}` };
    }
    return { kind: "cloud-vm", hostId: rest };
  }
  if (lower.startsWith("cloud-vm:")) {
    const hostId = trimmed.slice("cloud-vm:".length).trim();
    return hostId ? { kind: "cloud-vm", hostId } : undefined;
  }
  if (lower.startsWith("vm:")) {
    const hostId = trimmed.slice("vm:".length).trim();
    return hostId ? { kind: "cloud-vm", hostId } : undefined;
  }
  // Unprefixed non-local identifier defaults to SSH host target.
  return { kind: "ssh", hostId: trimmed };
}

/** Tokenize arguments preserving double- and single-quoted substrings. */
function tokenizeArgs(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Parse a `/swarm` slash command.
 *
 * Returns `null` for non-`/swarm` messages (including `/swarms` or plain text).
 * A bare `/swarm` returns `{ goal: "" }` (mirroring `goalCommand("/goal") === ""`).
 *
 * Supported optional flags (in `--flag value` or `--flag=value` form):
 * - `--workers <N>` / `-w <N>` (integer worker count)
 * - `--model <id>` / `-m <id>` (default worker model hint)
 * - `--coordinator-model <id>` (explicit coordinator model override)
 * - `--workspace <inherit|share|branch>` (worker workspace mode hint)
 * - `--target <local|ssh:host|vm:host|cloud-vm:host>` / `--machine <...>` / `-t <...>`
 * - `--title <text>`
 */
export function parseSwarmCommand(text: string): ParsedSwarmCommand | null {
  const match = /^\/swarm(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;

  const rest = (match[1] ?? "").trim();
  if (!rest) {
    return { goal: "" };
  }

  const tokens = tokenizeArgs(rest);
  const goalParts: string[] = [];
  let workerCount: number | undefined;
  let model: string | undefined;
  let coordinatorModel: string | undefined;
  let workspaceMode: SwarmWorkspaceMode | undefined;
  let machineTarget: SwarmMachineTarget | undefined;
  let title: string | undefined;
  let rootDir: string | undefined;
  let once = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const eqIndex = token.indexOf("=");
    const hasInlineValue = token.startsWith("--") && eqIndex > 2;
    const flag = (hasInlineValue ? token.slice(0, eqIndex) : token).toLowerCase();
    const takeValue = (): string | undefined => {
      if (hasInlineValue) return token.slice(eqIndex + 1);
      if (i + 1 < tokens.length) {
        i += 1;
        return tokens[i];
      }
      return undefined;
    };

    if (flag === "--workers" || flag === "-w") {
      const rawVal = takeValue();
      if (rawVal !== undefined && /^-?\d+$/.test(rawVal.trim())) {
        workerCount = Number.parseInt(rawVal.trim(), 10);
      } else {
        workerCount = Number.NaN;
      }
      continue;
    }

    if (flag === "--model" || flag === "-m") {
      const rawVal = takeValue()?.trim();
      if (rawVal) model = rawVal;
      continue;
    }

    if (flag === "--coordinator-model") {
      const rawVal = takeValue()?.trim();
      if (rawVal) coordinatorModel = rawVal;
      continue;
    }

    if (flag === "--workspace") {
      const rawVal = takeValue();
      if (rawVal) {
        const parsed = parseWorkspaceModeToken(rawVal);
        if (parsed) workspaceMode = parsed;
      }
      continue;
    }

    if (flag === "--target" || flag === "--machine" || flag === "-t") {
      const rawVal = takeValue();
      if (rawVal) {
        const parsed = parseMachineTargetToken(rawVal);
        if (parsed) machineTarget = parsed;
      }
      continue;
    }

    if (flag === "--title") {
      const rawVal = takeValue()?.trim();
      if (rawVal) title = rawVal;
      continue;
    }

    if (flag === "--dir" || flag === "--cwd" || flag === "--root" || flag === "--worktree") {
      const rawVal = takeValue()?.trim();
      if (rawVal) rootDir = rawVal;
      continue;
    }

    if (flag === "--once") {
      once = true;
      continue;
    }

    goalParts.push(token);
  }

  const result: ParsedSwarmCommand = {
    goal: goalParts.join(" ").trim(),
  };
  if (workerCount !== undefined) result.workerCount = workerCount;
  if (model !== undefined) result.model = model;
  if (coordinatorModel !== undefined) result.coordinatorModel = coordinatorModel;
  if (workspaceMode !== undefined) result.workspaceMode = workspaceMode;
  if (machineTarget !== undefined) result.machineTarget = machineTarget;
  if (title !== undefined) result.title = title;
  if (rootDir !== undefined) result.rootDir = rootDir;
  if (once) result.once = true;
  return result;
}

/**
 * Toggle a leading `/swarm ` prefix on a composer draft so clicking the `+` menu Swarm
 * option visibly opts in or out for the current prompt without hijacking future plain messages.
 */
export function toggleSwarmSlashPrefix(draft: string): string {
  const parsed = parseSwarmCommand(draft);
  if (parsed !== null) {
    // Strip the leading `/swarm` token (and at most one following horizontal space run or
    // single newline) while preserving multiline indentation. If inline flags were present,
    // fall back to the parsed goal text so toggling off never leaves orphaned `--flag` tokens.
    const hasInlineFlags =
      parsed.workerCount !== undefined ||
      parsed.model !== undefined ||
      parsed.coordinatorModel !== undefined ||
      parsed.workspaceMode !== undefined ||
      parsed.machineTarget !== undefined ||
      parsed.title !== undefined ||
      parsed.rootDir !== undefined ||
      parsed.once === true;
    if (hasInlineFlags) return parsed.goal;
    return draft.replace(/^\s*\/swarm(?:[ \t]+|\r?\n)?/i, "");
  }
  const rest = draft.replace(/^[ \t]+/, "");
  return rest ? `/swarm ${rest}` : "/swarm ";
}

/** Validate a `/swarm` message before submission (mirroring `goalCommandProblem`). */
export function swarmCommandProblem(
  text: string,
  hasAttachments = false,
): "empty" | "invalid_workers" | null {
  const parsed = parseSwarmCommand(text);
  if (parsed === null) return null;
  if (
    parsed.workerCount !== undefined &&
    (!Number.isInteger(parsed.workerCount) ||
      parsed.workerCount < 1 ||
      parsed.workerCount > MAX_SWARM_WORKERS)
  ) {
    return "invalid_workers";
  }
  if (!parsed.goal && !hasAttachments) {
    return "empty";
  }
  return null;
}

/** Derive a concise human-readable swarm title from a `/swarm` goal. */
export function deriveSwarmTitle(goal: string, explicitTitle?: string): string {
  if (explicitTitle?.trim()) return explicitTitle.trim();
  const singleLine = goal.replace(/\s+/g, " ").trim();
  if (!singleLine) return "Untitled Swarm";
  if (singleLine.length <= 56) return singleLine;
  return `${singleLine.slice(0, 55).trimEnd()}…`;
}

export interface SwarmCoordinatorPromptContext {
  swarmId: string;
  tabAgent?: string | null;
  tabModel?: string | null;
  tabEffort?: string | null;
  title?: string;
  rootDir?: string;
}

/**
 * Build the host-backed `@coordinator` prompt dispatched to the active agent tab
 * when the user launches `/swarm <goal>` (AntiMatter V2 coordinator policy).
 */
export function buildSwarmCoordinatorPrompt(
  parsed: ParsedSwarmCommand,
  context: SwarmCoordinatorPromptContext,
): string {
  const title = deriveSwarmTitle(parsed.goal, parsed.title ?? context.title);
  const swarmLink = `[Open Swarm](terminalx://swarm/${context.swarmId})`;
  const coordinatorAgent = parsed.coordinatorAgent ?? context.tabAgent?.trim() ?? "";
  const coordinatorModel = parsed.coordinatorModel ?? context.tabModel?.trim() ?? "";
  const coordinatorEffort = parsed.coordinatorEffort ?? context.tabEffort?.trim() ?? "";

  const hints: string[] = [];
  if (parsed.workerCount !== undefined) {
    hints.push(`- Target worker count: ${parsed.workerCount}`);
  }
  if (parsed.agent) {
    hints.push(`- Requested worker agent: \`${parsed.agent}\``);
  }
  if (parsed.model) {
    hints.push(`- Requested worker model: \`${parsed.model}\``);
  }
  if (parsed.effort) {
    hints.push(`- Requested worker effort: \`${parsed.effort}\``);
  }
  if (coordinatorAgent) {
    hints.push(`- Coordinator agent: \`${coordinatorAgent}\``);
  }
  if (coordinatorModel) {
    hints.push(`- Coordinator model: \`${coordinatorModel}\``);
  }
  if (coordinatorEffort) {
    hints.push(`- Coordinator effort: \`${coordinatorEffort}\``);
  }
  if (parsed.workspaceMode) {
    hints.push(`- Requested worker workspace mode: \`${parsed.workspaceMode}\``);
  }
  if (parsed.machineTarget) {
    const targetLabel =
      parsed.machineTarget.kind === "auto"
        ? "auto"
        : parsed.machineTarget.kind === "local"
          ? parsed.machineTarget.hostId || "local"
          : parsed.machineTarget.kind === "cloud-vm" && parsed.machineTarget.hostId.includes(":")
            ? `cloud:${parsed.machineTarget.hostId}`
            : `${parsed.machineTarget.kind}:${parsed.machineTarget.hostId}`;
    hints.push(`- Requested machine target: \`${targetLabel}\``);
  }
  if (context.rootDir) {
    hints.push(`- Repository root: \`${context.rootDir}\``);
  }

  const lines = [
    `You are \`@coordinator\` for swarm \`${context.swarmId}\` (${title}). ${swarmLink}`,
    "",
    `Goal: ${parsed.goal || "(see attached context)"}`,
    ...(hints.length > 0 ? ["", "Launch configuration:", ...hints] : []),
    "",
    "Coordinator policy:",
    "1. Inspect the project structure, relevant files, and tests before creating workers so the work splits cleanly.",
    "2. Manage the swarm exclusively with the swarm tools: `manage_swarm`, `post_message`, `read_board`, and `swarm_wait`. Never spawn raw agent CLIs, ad-hoc subprocesses, or standalone sessions outside `manage_swarm`.",
    "3. Spawn focused workers with `manage_swarm(action: \"add\", ...)` using clear role names and strictly non-overlapping file ownership plus concrete verification criteria in each brief.",
    "4. Publish structured goal, task, and thread facts to the live board via `manage_swarm(action: \"publish_overview\", overview: { version: 1, goal, tasks, threads })` and update task states (`queued` | `active` | `blocked` | `needs_you` | `review` | `done` | `failed`; `needs_you` means the task waits on the person) as verified progress occurs.",
    "5. Coordinate on the board via `post_message`, read updates via `read_board`, and park with `swarm_wait` while waiting for workers instead of polling.",
    "6. TerminalX shows one Open Swarm link beside your latest update. Do not repeat the board link in progress messages or final replies.",
  ];

  return lines.join("\n");
}

export interface BootstrapSwarmOptions {
  rootDir: string;
  title?: string;
  defaultAgent?: string;
  defaultModel?: string;
  defaultEffort?: string;
  coordinatorAgent?: string;
  coordinatorModel?: string;
  coordinatorEffort?: string;
  sessionId?: string;
  tabId?: string;
  workspaceMode?: SwarmWorkspaceMode;
  workerBriefs?: string[];
}

/**
 * Parse a `/swarm <goal>` command and bootstrap a live swarm session via `createSwarm`.
 * When `--workers <N>` or `workerBriefs` are specified, registers initial workers and
 * returns the refreshed `SwarmSnapshot`.
 */
export async function bootstrapSwarmFromCommand(
  text: string,
  options: BootstrapSwarmOptions,
): Promise<SwarmSnapshot> {
  const parsed = parseSwarmCommand(text);
  if (!parsed) {
    throw new Error("Input is not a /swarm command.");
  }
  const problem = swarmCommandProblem(text);
  if (problem === "empty") {
    throw new Error("Provide a goal after /swarm (e.g. /swarm Build feature X).");
  }
  if (problem === "invalid_workers") {
    throw new Error(`Worker count must be an integer between 1 and ${MAX_SWARM_WORKERS}.`);
  }

  const title = deriveSwarmTitle(parsed.goal, parsed.title ?? options.title);
  const resolvedCoordinatorAgent = parsed.coordinatorAgent ?? options.coordinatorAgent;
  const resolvedCoordinatorModel = parsed.coordinatorModel ?? options.coordinatorModel;
  const resolvedCoordinatorEffort = parsed.coordinatorEffort ?? options.coordinatorEffort;
  const created = await createSwarm({
    title,
    goal: parsed.goal,
    rootDir: parsed.rootDir || options.rootDir,
    ...(resolvedCoordinatorAgent ? { coordinatorAgent: resolvedCoordinatorAgent } : {}),
    ...(resolvedCoordinatorModel ? { coordinatorModel: resolvedCoordinatorModel } : {}),
    ...(resolvedCoordinatorEffort ? { coordinatorEffort: resolvedCoordinatorEffort } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.tabId ? { tabId: options.tabId } : {}),
  });

  const briefs = options.workerBriefs ?? [];
  const count = Math.max(parsed.workerCount ?? 0, briefs.length);
  if (count <= 0) {
    return created;
  }

  const agent = parsed.agent ?? options.defaultAgent;
  const model = parsed.model ?? options.defaultModel;
  const effort = parsed.effort ?? options.defaultEffort;
  const workspaceMode = parsed.workspaceMode ?? options.workspaceMode ?? "inherit";

  for (let i = 0; i < count; i += 1) {
    const workerName = `worker-${i + 1}`;
    const brief =
      briefs[i]?.trim() ||
      `Work on slice ${i + 1} of ${count} for swarm goal: ${parsed.goal}`;
    await addSwarmWorker({
      swarmId: created.swarmId,
      name: workerName,
      role: "Worker",
      ...(agent ? { agent } : {}),
      model,
      ...(effort ? { effort } : {}),
      workspaceMode,
      brief,
      machineTarget: parsed.machineTarget,
    });
  }

  return getSwarmSnapshot(created.swarmId);
}
