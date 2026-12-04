/**
 * Bridges `src/components/cloud/*` views onto the unified `WorkspaceRpcClient`
 * (`createCloudViewBridge`) and client-side `ReplicaCache` (PRO-614).
 *
 * Preserves the existing `CloudWorkspaceConnection` lease lifecycle while
 * enabling instant stale-while-revalidate session hydration from `ReplicaCache`
 * and unified RPC transport access across cloud workspaces and paired machines.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { CloudWorkspaceConnection, WorkspaceTarget } from "@/lib/api";
import {
  createReplicaCache,
  type ReplicaCache,
  type ReplicaSessionRecord,
  type WorkspaceReplicaSnapshot,
} from "@/lib/replicaCache";
import {
  createCloudViewBridge,
  workspaceRpcTargetKey,
  type WorkspaceRpcClient,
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

export interface UseCloudUnifiedWorkspaceResult {
  client: WorkspaceRpcClient | null;
  target: Extract<WorkspaceRpcTarget, { kind: "cloud" | "ssh" }>;
  targetKey: string;
  cachedSnapshot: WorkspaceReplicaSnapshot | null;
  cachedSessions: ReplicaSessionRecord[];
  isStale: boolean;
  persistSessions: (sessions: ReplicaSessionRecord[], lastSeq?: number) => Promise<void>;
}

/**
 * React hook for cloud workspace views: wraps the active `CloudWorkspaceConnection`
 * with `createCloudViewBridge` and hydrates/persists session snapshots through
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

  const client = useMemo(() => {
    if (!isBridgeableConnection(connection)) return null;
    return createCloudViewBridge(target, connection);
  }, [target, connection]);

  // Dispose only the lightweight bridge wrapper on unmount; never closes the underlying lease.
  useEffect(() => {
    if (!client) return;
    return () => {
      void client.close();
    };
  }, [client]);

  const [cachedSnapshot, setCachedSnapshot] = useState<WorkspaceReplicaSnapshot | null>(null);
  const [isStale, setIsStale] = useState(false);

  // Hydrate cached snapshot immediately on workspace switch.
  useEffect(() => {
    let cancelled = false;
    if (!cache) {
      setCachedSnapshot(null);
      setIsStale(false);
      return;
    }
    void cache
      .get(targetKey)
      .then((snapshot) => {
        if (cancelled) return;
        setCachedSnapshot(snapshot);
        setIsStale(snapshot !== null);
      })
      .catch(() => {
        if (cancelled) return;
        setCachedSnapshot(null);
        setIsStale(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cache, targetKey]);

  const persistSessions = useCallback(
    async (sessions: ReplicaSessionRecord[], lastSeq?: number) => {
      if (!cache) return;
      const updated = await cache.patch(targetKey, {
        sessions,
        ...(lastSeq !== undefined ? { lastSeq } : {}),
        updatedAt: Date.now(),
      });
      setCachedSnapshot(updated);
      setIsStale(false);
    },
    [cache, targetKey],
  );

  return {
    client,
    target,
    targetKey,
    cachedSnapshot,
    cachedSessions: cachedSnapshot?.sessions ?? [],
    isStale,
    persistSessions,
  };
}
