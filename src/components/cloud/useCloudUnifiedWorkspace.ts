/**
 * Bridges `src/components/cloud/*` views onto the unified `WorkspaceRpcClient`
 * (`createCloudViewBridge`) and client-side `ReplicaCache` (PRO-614).
 *
 * Preserves the existing `CloudWorkspaceConnection` lease lifecycle while
 * enabling instant stale-while-revalidate session hydration from `ReplicaCache`
 * and unified RPC transport access across cloud workspaces and paired machines.
 */
import { useCallback, useMemo, useState } from "react";
import type { CloudWorkspaceConnection, WorkspaceTarget } from "@/lib/api";
import {
  createReplicaCache,
  type ReplicaCache,
  type ReplicaDiffSummary,
  type ReplicaSessionRecord,
  type WorkspaceReplicaSnapshot,
} from "@/lib/replicaCache";
import {
  useUnifiedWorkspaceClient,
  workspaceRpcTargetKey,
  type WorkspaceRpcClient,
  type WorkspaceRpcConnectionState,
  type WorkspaceRpcTarget,
} from "@/lib/unifiedWorkspace";

let sharedReplicaCache: ReplicaCache | null = null;

/** Return the shared desktop `ReplicaCache` used by cloud workspace views. */
export function getCloudReplicaCache(): ReplicaCache {
  if (!sharedReplicaCache) {
    sharedReplicaCache = createReplicaCache();
  }
  return sharedReplicaCache;
}

/** Test helper: override the shared cloud `ReplicaCache` instance. */
export function setCloudReplicaCacheForTest(cache: ReplicaCache | null): void {
  sharedReplicaCache = cache;
}

/** Map a legacy `WorkspaceTarget` onto the unified `WorkspaceRpcTarget` union. */
export function toUnifiedWorkspaceTarget(
  target: WorkspaceTarget,
): Extract<WorkspaceRpcTarget, { kind: "cloud" | "ssh" }> {
  if (target.kind === "cloud") {
    return {
      kind: "cloud",
      organizationId: target.organizationId,
      workspaceId: target.workspaceId,
    };
  }
  if (target.kind === "machine") {
    return {
      kind: "ssh",
      host: target.machineId,
      workspaceId: target.projectId ?? target.machineId,
    };
  }
  return {
    kind: "cloud",
    organizationId: "",
    workspaceId: "local",
  };
}

function isBridgeableConnection(connection: CloudWorkspaceConnection | null | undefined): boolean {
  const client = connection?.client as unknown as Record<string, unknown> | undefined;
  return (
    !!client &&
    typeof client.call === "function" &&
    typeof client.onNotification === "function" &&
    typeof client.onState === "function"
  );
}

const EMPTY_DIFF_SUMMARIES: Record<string, ReplicaDiffSummary> = {};

export interface UseCloudUnifiedWorkspaceResult {
  client: WorkspaceRpcClient | null;
  target: Extract<WorkspaceRpcTarget, { kind: "cloud" | "ssh" }>;
  targetKey: string;
  state: WorkspaceRpcConnectionState;
  reconnect: () => Promise<void>;
  cachedSnapshot: WorkspaceReplicaSnapshot | null;
  cachedSessions: ReplicaSessionRecord[];
  cachedDiffSummaries: Record<string, ReplicaDiffSummary>;
  isStale: boolean;
  persistSessions: (sessions: ReplicaSessionRecord[], lastSeq?: number) => Promise<void>;
  persistDiffSummary: (repoKey: string, summary: ReplicaDiffSummary) => Promise<void>;
  /** Keep only the cached diff summaries of the repositories the workspace has now. */
  pruneDiffSummaries: (repositories: string[]) => Promise<void>;
}

/**
 * React hook for cloud workspace views: delegates to `useUnifiedWorkspaceClient`
 * over the active `CloudWorkspaceConnection` lease (without owning/closing the
 * underlying lease) and hydrates/persists session and diff snapshots through
 * `ReplicaCache`.
 */
export function useCloudUnifiedWorkspace(
  connection: CloudWorkspaceConnection,
  options?: { replicaCache?: ReplicaCache | null },
): UseCloudUnifiedWorkspaceResult {
  const cache = options?.replicaCache === undefined ? getCloudReplicaCache() : options.replicaCache;
  const target = useMemo(
    () => toUnifiedWorkspaceTarget(connection.target),
    [
      connection.target.kind,
      connection.target.kind === "cloud" ? connection.target.organizationId : undefined,
      connection.target.kind === "cloud" ? connection.target.workspaceId : undefined,
      connection.target.kind === "machine" ? connection.target.machineId : undefined,
      connection.target.kind === "machine" ? connection.target.projectId : undefined,
    ],
  );
  const targetKey = useMemo(() => workspaceRpcTargetKey(target), [target]);

  const legacyClient = useMemo(
    () => (isBridgeableConnection(connection) ? connection.client : null),
    [connection],
  );

  const unified = useUnifiedWorkspaceClient(target, {
    legacyClient,
    replicaCache: cache,
  });

  const [persisted, setPersisted] = useState<{
    targetKey: string;
    snapshot: WorkspaceReplicaSnapshot | null;
  } | null>(null);

  const effectiveSnapshot =
    persisted && persisted.targetKey === targetKey ? persisted.snapshot : unified.cachedSnapshot;
  const isStale =
    persisted && persisted.targetKey === targetKey ? false : unified.isStale;

  const persistSessions = useCallback(
    async (sessions: ReplicaSessionRecord[], lastSeq?: number) => {
      if (!cache) return;
      const updated = await cache.patch(targetKey, {
        sessions,
        ...(lastSeq !== undefined ? { lastSeq } : {}),
        updatedAt: Date.now(),
      });
      setPersisted({ targetKey, snapshot: updated });
    },
    [cache, targetKey],
  );

  const persistDiffSummary = useCallback(
    async (repoKey: string, summary: ReplicaDiffSummary) => {
      if (!cache || !repoKey) return;
      const updated = await cache.patch(targetKey, {
        diffSummaries: {
          [repoKey]: {
            ...summary,
            updatedAt: summary.updatedAt ?? Date.now(),
          },
        },
        updatedAt: Date.now(),
      });
      setPersisted({ targetKey, snapshot: updated });
    },
    [cache, targetKey],
  );

  const pruneDiffSummaries = useCallback(
    async (repositories: string[]) => {
      if (!cache) return;
      const updated = await cache.pruneDiffSummaries(targetKey, repositories);
      if (updated) setPersisted({ targetKey, snapshot: updated });
    },
    [cache, targetKey],
  );

  return {
    client: unified.client,
    target,
    targetKey,
    state: unified.state,
    reconnect: unified.reconnect,
    cachedSnapshot: effectiveSnapshot,
    cachedSessions: effectiveSnapshot?.sessions ?? [],
    cachedDiffSummaries: effectiveSnapshot?.diffSummaries ?? EMPTY_DIFF_SUMMARIES,
    isStale,
    persistSessions,
    persistDiffSummary,
    pruneDiffSummaries,
  };
}
