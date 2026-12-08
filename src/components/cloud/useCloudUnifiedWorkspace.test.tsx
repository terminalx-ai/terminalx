import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudWorkspaceConnection } from "@/lib/api";
import { createReplicaCache } from "@/lib/replicaCache";
import {
  setCloudReplicaCacheForTest,
  toUnifiedWorkspaceTarget,
  useCloudUnifiedWorkspace,
} from "./useCloudUnifiedWorkspace";
import { CloudAgentSessions } from "./CloudAgents";
import { resetCloudAgents } from "@/lib/cloudAgents";

vi.mock("@/lib/cloudAgentApi", async (original) => ({
  ...(await original<typeof import("@/lib/cloudAgentApi")>()),
  cloudAgentApi: {
    cacheLoad: vi.fn(async () => ({ tabs: {} })),
    cacheSave: vi.fn(async () => undefined),
    checkpoints: vi.fn(async () => []),
    outbox: vi.fn(async () => []),
    outboxSync: vi.fn(async () => []),
    enqueue: vi.fn(),
  },
}));

function makeFakeConnection(workspaceId = "ws-unified-1") {
  const call = vi.fn(async (method: string) => {
    if (method === "git.status") {
      return { branch: "main", dirty: false, ahead: 0, behind: 0, files: [] };
    }
    return {};
  });
  const close = vi.fn();
  const connection = {
    target: { kind: "cloud" as const, organizationId: "org-1", workspaceId },
    client: {
      connection: { state: "connected", runtimeGeneration: 3 },
      call,
      onNotification: vi.fn(() => () => {}),
      onState: vi.fn((cb: (s: unknown) => void) => {
        cb({ state: "connected", runtimeGeneration: 3 });
        return () => {};
      }),
      listAgentTabs: vi.fn(async () => []),
      listRuntimeAgents: vi.fn(async () => []),
      hasCapability: vi.fn(() => false),
      close,
    },
    activate: vi.fn(),
    close,
  } as unknown as CloudWorkspaceConnection;

  return { connection, call, close };
}

afterEach(() => {
  cleanup();
  setCloudReplicaCacheForTest(null);
  resetCloudAgents();
});

describe("useCloudUnifiedWorkspace + ReplicaCache cloud bridge (PRO-614)", () => {
  it("maps cloud and machine targets into unified WorkspaceRpcTarget values", () => {
    expect(
      toUnifiedWorkspaceTarget({ kind: "cloud", organizationId: "org-a", workspaceId: "ws-1" }),
    ).toEqual({ kind: "cloud", organizationId: "org-a", workspaceId: "ws-1" });

    expect(
      toUnifiedWorkspaceTarget({ kind: "machine", machineId: "mac-studio", projectId: "proj-7" }),
    ).toEqual({ kind: "ssh", host: "mac-studio", workspaceId: "proj-7" });
  });

  it("hydrates cached sessions from ReplicaCache, bridges RPC via createCloudViewBridge, and preserves lease on unmount", async () => {
    const cache = createReplicaCache({ backend: "memory" });
    await cache.put({
      workspaceKey: "cloud:org-1:ws-unified-1",
      sessions: [
        { id: "sess-cached-1", title: "Cached cloud agent", status: "idle" },
      ],
      lastSeq: 12,
    });

    const { connection, call, close } = makeFakeConnection("ws-unified-1");

    const { result, unmount } = renderHook(() =>
      useCloudUnifiedWorkspace(connection, { replicaCache: cache }),
    );

    await waitFor(() => expect(result.current.cachedSessions).toHaveLength(1));
    expect(result.current.cachedSessions[0]?.title).toBe("Cached cloud agent");
    expect(result.current.isStale).toBe(true);
    expect(result.current.client).not.toBeNull();

    // Unified RPC call routes through createCloudViewBridge onto legacy client.call
    const status = await result.current.client!.request<{ branch: string }>("git.status", {});
    expect(status.branch).toBe("main");
    expect(call).toHaveBeenCalledWith("git.status", expect.any(Object));

    // Persisting sessions updates ReplicaCache and clears stale flag
    await act(async () => {
      await result.current.persistSessions(
        [{ id: "sess-live-2", title: "Live synced session", status: "in_progress" }],
        15,
      );
    });
    expect(result.current.isStale).toBe(false);
    const saved = await cache.get("cloud:org-1:ws-unified-1");
    expect(saved?.sessions[0]?.id).toBe("sess-live-2");
    expect(saved?.lastSeq).toBe(15);

    // Unmounting disposes only the lightweight bridge, never closing the underlying lease
    unmount();
    expect(close).not.toHaveBeenCalled();
  });

  it("renders instant ReplicaCache sessions in CloudAgentSessions before live rows arrive", () => {
    const { connection } = makeFakeConnection("ws-replica-ui");
    const onOpenSession = vi.fn();

    render(
      <CloudAgentSessions
        scope={{ organizationId: "org-1", workspaceId: "ws-replica-ui" }}
        client={connection.client}
        state={{ state: "connecting", attempt: 0 }}
        workspaceState="ready"
        replicaSessions={[
          { id: "sess-cached-99", title: "Hydrated from ReplicaCache", status: "idle" },
        ]}
        replicaStale
        onOpenSession={onOpenSession}
      />,
    );

    const row = screen.getByTestId("cloud-agent-replica-session");
    expect(row.textContent).toContain("Hydrated from ReplicaCache");
    expect(row.textContent).toContain("Cached");

    fireEvent.click(row);
    expect(onOpenSession).toHaveBeenCalledWith("sess-cached-99", null);
  });

  it("marks CloudAgentSessions with data-unified-bridge when unifiedClient is attached", () => {
    const { connection } = makeFakeConnection("ws-bridge-attr");
    const { result } = renderHook(() =>
      useCloudUnifiedWorkspace(connection, { replicaCache: null }),
    );

    render(
      <CloudAgentSessions
        scope={{ organizationId: "org-1", workspaceId: "ws-bridge-attr" }}
        client={connection.client}
        unifiedClient={result.current.client}
        state={{ state: "connecting", attempt: 0 }}
        workspaceState="ready"
        onOpenSession={vi.fn()}
      />,
    );

    expect(screen.getByTestId("cloud-agents").getAttribute("data-unified-bridge")).toBe("active");
  });

  it("exposes unified connection state, reconnect, and ReplicaCache diffSummaries hydration/persistence", async () => {
    const cache = createReplicaCache({ backend: "memory" });
    await cache.put({
      workspaceKey: "cloud:org-1:ws-diffs",
      sessions: [],
      diffSummaries: {
        app: { branch: "main", filesChanged: 2, additions: 14, deletions: 3 },
      },
      lastSeq: 5,
    });

    const { connection } = makeFakeConnection("ws-diffs");
    const { result } = renderHook(() =>
      useCloudUnifiedWorkspace(connection, { replicaCache: cache }),
    );

    await waitFor(() => expect(result.current.cachedDiffSummaries.app?.filesChanged).toBe(2));
    expect(result.current.state.status).toBe("connected");
    expect(typeof result.current.reconnect).toBe("function");
    await expect(result.current.reconnect()).resolves.toBeUndefined();

    await act(async () => {
      await result.current.persistDiffSummary("app", {
        branch: "feat/unify",
        filesChanged: 4,
        additions: 40,
        deletions: 7,
      });
    });

    expect(result.current.cachedDiffSummaries.app).toMatchObject({
      branch: "feat/unify",
      filesChanged: 4,
      additions: 40,
      deletions: 7,
    });
    expect(result.current.isStale).toBe(false);
    const stored = await cache.get("cloud:org-1:ws-diffs");
    expect(stored?.diffSummaries.app?.branch).toBe("feat/unify");
  });
});
