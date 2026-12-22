import { createElement, StrictMode, type ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  WorkspaceConnectionState as LegacyState,
  WorkspaceNotification as LegacyNotification,
} from "@terminalx/portable/workspace";
import { createReplicaCache } from "@/lib/replicaCache";
import {
  WORKSPACE_RPC_PROTOCOL,
  WorkspaceRpcClient,
  adaptUnifiedClientForLegacyConsumers,
  createCloudViewBridge,
  createLocalWorkspaceTransport,
  createRemoteWorkspaceTransport,
  getSwarmStickyUnified,
  hasUnifiedCapability,
  mapLegacyConnectionState,
  mapUnifiedMethodToLegacy,
  resolveUnifiedRpcClient,
  resolveWorkspaceTargetFromKey,
  setSwarmStickyUnified,
  useUnifiedSessionStream,
  useUnifiedWorkspaceClient,
  type LegacyCloudClientLike,
  type WorkspaceRpcStreamFrame,
  type WorkspaceRpcSubscribeParams,
  type WorkspaceRpcTarget,
  type WorkspaceRpcTransport,
} from "@/lib/unifiedWorkspace";

describe("unifiedWorkspace transports, cloud bridge, and React hooks", () => {
  it("bridges local desktop requests and resumable subscriptions through createLocalWorkspaceTransport", async () => {
    const invoked: { command: string; args?: Record<string, unknown> }[] = [];
    const pushedHandlers: ((event: { payload: unknown }) => void)[] = [];

    const transport = createLocalWorkspaceTransport({
      target: { kind: "local", workspaceId: "ws-local-1", socketPath: "/tmp/tx.sock" },
      invoke: async <T = unknown>(command: string, args?: Record<string, unknown>): Promise<T> => {
        invoked.push({ command, args });
        if (command === "workspace_rpc_request") {
          return [{ id: "s1", title: "Local Session", status: "idle" }] as T;
        }
        if (command === "workspace_rpc_subscribe") {
          return {
            subscriptionId: args?.subscriptionId,
            latestSequence: 4,
            replay: [
              {
                kind: "event",
                seq: 4,
                channel: "sessions:s1",
                eventType: "session.updated",
                payload: { title: "Replayed" },
              },
            ],
          } as T;
        }
        return undefined as T;
      },
      listen: async (_event, handler) => {
        const fn = handler as (event: { payload: unknown }) => void;
        pushedHandlers.push(fn);
        return () => {
          const idx = pushedHandlers.indexOf(fn);
          if (idx >= 0) pushedHandlers.splice(idx, 1);
        };
      },
    });

    const client = new WorkspaceRpcClient(transport);
    const sessions = await client.sessions.list();
    expect(sessions[0]?.title).toBe("Local Session");
    expect(invoked[0]).toMatchObject({
      command: "workspace_rpc_request",
      args: {
        protocol: WORKSPACE_RPC_PROTOCOL,
        workspaceId: "ws-local-1",
        method: "sessions.list",
      },
    });

    const received: number[] = [];
    const handle = await client.sessions.subscribe({
      sessionId: "s1",
      afterSequence: 3,
      onEvent: (event) => received.push(event.seq),
    });

    expect(received).toEqual([4]);

    // Push live event via Tauri event listener
    for (const handler of pushedHandlers) {
      handler({
        payload: {
          channel: "sessions:s1",
          frame: {
            kind: "event",
            seq: 5,
            channel: "sessions:s1",
            eventType: "session.updated",
            payload: { title: "Live" },
          },
        },
      });
    }
    expect(received).toEqual([4, 5]);
    expect(handle.getCursor()).toBe(5);

    handle.unsubscribe();
    await client.close();
    expect(invoked.some((entry) => entry.command === "workspace_rpc_unsubscribe")).toBe(true);
  });

  it("adapts legacy cloud WorkspaceRpcClient via createRemoteWorkspaceTransport and createCloudViewBridge", async () => {
    const calls: { method: string; params?: Record<string, unknown> }[] = [];
    const stateListeners = new Set<(state: LegacyState) => void>();
    const notificationListeners = new Set<(notification: LegacyNotification) => void>();
    const closeSpy = vi.fn();

    const legacyClient: LegacyCloudClientLike = {
      async call<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        if (method === "session.list") return [{ id: "cs-1", title: "Cloud", status: "running" }] as T;
        if (method === "fs.read") return { path: "a.ts", content: "export {}", encoding: "utf8", size: 9 } as T;
        if (method === "pty.create") return { ptyId: "p-1", cols: 80, rows: 24, exited: false } as T;
        if (method === "session.send") return { turnId: "t-1", sessionId: "cs-1" } as T;
        return {} as T;
      },
      onState(listener) {
        stateListeners.add(listener);
        listener({
          state: "connected",
          runtimeGeneration: 7,
          runtimeVersion: "0.2.45",
          capabilities: ["session/2", "fs/1", "pty/2"],
          authority: "manage",
        });
        return () => {
          stateListeners.delete(listener);
        };
      },
      onNotification(listener) {
        notificationListeners.add(listener);
        return () => {
          notificationListeners.delete(listener);
        };
      },
      close: closeSpy,
    };

    expect(mapUnifiedMethodToLegacy("files.read")).toBe("fs.read");
    expect(mapUnifiedMethodToLegacy("terminal.create")).toBe("pty.create");
    expect(mapLegacyConnectionState({ state: "waitingForRuntime" })).toEqual({ status: "connecting" });

    const bridged = createCloudViewBridge(
      { kind: "cloud", organizationId: "org-1", workspaceId: "ws-cloud-1" },
      { client: legacyClient },
    );

    expect(bridged.state).toEqual({
      status: "connected",
      protocol: WORKSPACE_RPC_PROTOCOL,
      generation: 7,
    });

    const list = await bridged.sessions.list();
    expect(list[0]?.id).toBe("cs-1");
    await bridged.files.read({ path: "a.ts" });
    await bridged.terminal.create({ cols: 80, rows: 24 });
    await bridged.structuredChat.sendTurn({ sessionId: "cs-1", prompt: "hello" });

    expect(calls.map((c) => c.method)).toEqual(["session.list", "fs.read", "pty.create", "session.send"]);

    const events: string[] = [];
    const sub = await bridged.sessions.subscribe<{ sessionId: string; status: string }>({
      sessionId: "cs-1",
      onEvent: (event) => events.push(`${event.seq}:${event.eventType}`),
    });

    for (const listener of notificationListeners) {
      listener({ event: "session.tabs", params: { sessionId: "cs-1", seq: 15 } });
      listener({ event: "session.tabs", params: { sessionId: "other-session", seq: 16 } });
    }

    expect(events).toEqual(["15:session.tabs"]);
    expect(sub.getCursor()).toBe(15);

    sub.unsubscribe();
    await bridged.close();
    // Cloud view bridge must NOT tear down the shared legacy lease client.
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it("unifies local, ssh, and cloud access in useUnifiedWorkspaceClient with ReplicaCache hydration", async () => {
    const cache = createReplicaCache({ backend: "memory" });
    await cache.put({
      workspaceKey: "ssh:dev@gpu-1:ws-9",
      sessions: [{ id: "s-gpu", title: "Cached GPU session", status: "idle" }],
      lastSeq: 22,
    });

    const createdTargets: string[] = [];
    const createTransport = (target: WorkspaceRpcTarget): WorkspaceRpcTransport => {
      createdTargets.push(`${target.kind}:${target.workspaceId}`);
      if (target.kind === "local") {
        return createLocalWorkspaceTransport({
          target,
          invoke: async () => [] as never,
          listen: async () => () => {},
        });
      }
      return createRemoteWorkspaceTransport({
        target,
        request: async () => ({}) as never,
        subscribe: () => () => {},
        onStateChange(listener) {
          listener({ status: "connecting" });
          return () => {};
        },
      });
    };

    const sshTarget: WorkspaceRpcTarget = {
      kind: "ssh",
      workspaceId: "ws-9",
      host: "gpu-1",
      user: "dev",
    };

    const { result, rerender, unmount } = renderHook(
      ({ target }) =>
        useUnifiedWorkspaceClient(target, {
          createTransport,
          replicaCache: cache,
        }),
      { initialProps: { target: sshTarget as WorkspaceRpcTarget | null } },
    );

    expect(result.current.client?.target.kind).toBe("ssh");
    await waitFor(() => {
      expect(result.current.cachedSnapshot?.lastSeq).toBe(22);
    });
    expect(result.current.isStale).toBe(true);

    const firstClient = result.current.client;

    // Switch target to local -> closes old client and opens local client
    rerender({ target: { kind: "local", workspaceId: "ws-local" } });
    await waitFor(() => {
      expect(result.current.client?.target.kind).toBe("local");
    });
    expect(firstClient?.isClosed).toBe(true);
    expect(createdTargets).toEqual(["ssh:ws-9", "local:ws-local"]);

    unmount();
  });

  it("hydrates useUnifiedSessionStream from ReplicaCache, catches up via afterSequence, and resyncs on cursorGap", async () => {
    const cache = createReplicaCache({ backend: "memory" });
    const target: WorkspaceRpcTarget = {
      kind: "cloud",
      organizationId: "org-1",
      workspaceId: "ws-stream",
    };

    await cache.put({
      workspaceKey: "cloud:org-1:ws-stream",
      sessions: [{ id: "s-1", title: "Stream test", status: "running" }],
      transcripts: {
        "s-1": {
          sessionId: "s-1",
          lastSeq: 10,
          items: [{ id: "m-1", role: "user", content: "Cached prompt", seq: 10 }],
        },
      },
      lastSeq: 10,
    });

    const recordedSubs: WorkspaceRpcSubscribeParams[] = [];
    let emitFrame: ((frame: WorkspaceRpcStreamFrame<{ text: string }>) => void) | null = null;

    const transport = createRemoteWorkspaceTransport({
      target,
      async request<TResult = unknown>(method: string): Promise<TResult> {
        if (method === "structuredChat.getTranscript") {
          return {
            sessionId: "s-1",
            lastSeq: 30,
            items: [
              { id: "m-1", role: "user", content: "Cached prompt", seq: 10 },
              { id: "m-2", role: "assistant", content: "Resynced answer", seq: 30 },
            ],
          } as TResult;
        }
        return {} as TResult;
      },
      subscribe(params, listener) {
        recordedSubs.push(params);
        emitFrame = listener as (frame: WorkspaceRpcStreamFrame<{ text: string }>) => void;
        return () => {
          emitFrame = null;
        };
      },
    });

    const client = new WorkspaceRpcClient(transport);

    const { result, unmount } = renderHook(() =>
      useUnifiedSessionStream<{ text: string }>(client, "s-1", {
        replicaCache: cache,
      }),
    );

    // Wait for replica hydration and subscription with afterSequence: 10
    await waitFor(() => {
      expect(recordedSubs).toHaveLength(1);
    });
    expect(recordedSubs[0]?.afterSequence).toBe(10);
    expect(result.current.cachedTranscript[0]?.content).toBe("Cached prompt");
    expect(result.current.cursor).toBe(10);

    // Deliver live event seq 11
    act(() => {
      emitFrame?.({
        kind: "event",
        seq: 11,
        channel: "structuredChat:s-1",
        eventType: "delta",
        payload: { text: "token-11" },
      });
    });

    expect(result.current.events).toHaveLength(1);
    expect(result.current.cursor).toBe(11);
    expect(result.current.isStale).toBe(false);

    // Trigger cursorGap -> automatically calls structuredChat.getTranscript -> cursor jumps to 30
    act(() => {
      emitFrame?.({
        kind: "cursorGap",
        channel: "structuredChat:s-1",
        requestedAfterSequence: 11,
        oldestAvailableSequence: 25,
        latestSequence: 30,
        reason: "evicted",
      });
    });

    await waitFor(() => {
      expect(result.current.resyncCount).toBe(1);
    });
    expect(result.current.gapCount).toBe(1);
    expect(result.current.cursor).toBe(30);
    expect(result.current.cachedTranscript).toHaveLength(2);
    expect(result.current.cachedTranscript[1]?.content).toBe("Resynced answer");

    // Verify ReplicaCache watermark persisted to 30
    const updatedCache = await cache.get("cloud:org-1:ws-stream");
    expect(updatedCache?.lastSeq).toBe(30);

    unmount();
    await client.close();
  });

  it("adaptUnifiedClientForLegacyConsumers routes .call() through unifiedClient.request() while preserving legacy hooks and error causes", async () => {
    const unifiedRequests: { method: string; params?: unknown }[] = [];
    const customErr = Object.assign(new Error("read only workspace"), { code: "read_only" });
    const unifiedTransport: WorkspaceRpcTransport = {
      target: { kind: "cloud", organizationId: "org-1", workspaceId: "ws-adapt" },
      async request<TResult = unknown, TParams = Record<string, unknown>>(method: string, params?: TParams) {
        unifiedRequests.push({ method, params });
        if (method === "fs.write") throw customErr;
        return { ok: true, method } as TResult;
      },
      subscribe: () => () => {},
    };
    const unifiedClient = new WorkspaceRpcClient(unifiedTransport);

    const legacyCall = vi.fn(async (_method: string, _params?: Record<string, unknown>) => {
      throw new Error("fallbackLegacy.call should not be invoked when unifiedClient is attached");
    });
    const onNotification = vi.fn((_cb: unknown) => () => {});
    const onState = vi.fn((_cb: unknown) => () => {});
    const hasCapability = vi.fn((cap: string) => cap === "fs/1");
    const fallbackLegacy = {
      call: legacyCall as <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>) => Promise<T>,
      onNotification,
      onState,
      hasCapability,
      supports: vi.fn(() => true),
      async listPorts() {
        return this.call<{ ok: boolean; method: string }>("ports.list", { scope: "all" });
      },
    };

    // Null/undefined unifiedClient returns fallbackLegacy directly.
    expect(adaptUnifiedClientForLegacyConsumers(null, fallbackLegacy)).toBe(fallbackLegacy);

    const adapted = adaptUnifiedClientForLegacyConsumers(unifiedClient, fallbackLegacy);
    // Double-wrapping with the same unifiedClient is a no-op.
    expect(adaptUnifiedClientForLegacyConsumers(unifiedClient, adapted)).toBe(adapted);

    // Direct .call() routes through unifiedClient.request(), never fallbackLegacy.call().
    const res = await adapted.call<{ ok: boolean; method: string }>("fs.list", { path: "src" });
    expect(res).toEqual({ ok: true, method: "fs.list" });
    expect(legacyCall).not.toHaveBeenCalled();
    expect(unifiedRequests).toContainEqual({ method: "fs.list", params: { path: "src" } });

    // Helper methods calling this.call() also route through unifiedClient.request().
    const ports = await adapted.listPorts();
    expect(ports).toEqual({ ok: true, method: "ports.list" });
    expect(unifiedRequests).toContainEqual({ method: "ports.list", params: { scope: "all" } });

    // Non-call hooks & capability checks forward cleanly to fallbackLegacy.
    adapted.onNotification(vi.fn());
    adapted.onState(vi.fn());
    expect(adapted.hasCapability("fs/1")).toBe(true);
    expect(adapted.supports()).toBe(true);
    expect(onNotification).toHaveBeenCalledTimes(1);
    expect(onState).toHaveBeenCalledTimes(1);
    expect(hasCapability).toHaveBeenCalledWith("fs/1");

    // Transport cause errors unwrap back to the domain error with `.code`.
    await expect(adapted.call("fs.write", { path: "README.md" })).rejects.toBe(customErr);

    await unifiedClient.close();
  });

  it("maps structuredChat.cancelTurn to session.interrupt, invokes session.subscribe before replayComplete, and rAF-batches burst deltas (P1-3)", async () => {
    expect(mapUnifiedMethodToLegacy("structuredChat.cancelTurn")).toBe("session.interrupt");

    const callOrder: string[] = [];
    const notificationListeners = new Set<(notification: LegacyNotification) => void>();
    const legacyClient: LegacyCloudClientLike = {
      async call<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
        callOrder.push(`call:${method}`);
        if (method === "session.subscribe") {
          expect(params).toMatchObject({ sessionId: "cs-sub", afterSequence: 4 });
          return { latestSequence: 9 } as T;
        }
        return {} as T;
      },
      onState(listener) {
        listener({ state: "connected", runtimeGeneration: 1, runtimeVersion: "0.3.0", capabilities: ["session/3"], authority: "manage" });
        return () => {};
      },
      onNotification(listener) {
        notificationListeners.add(listener);
        return () => notificationListeners.delete(listener);
      },
    };

    const transport = createRemoteWorkspaceTransport({
      target: { kind: "cloud", organizationId: "org-1", workspaceId: "ws-1" },
      legacyClient,
    });
    const frames: WorkspaceRpcStreamFrame[] = [];
    const unsubscribe = await transport.subscribe(
      { channel: "structuredChat:cs-sub", sessionId: "cs-sub", afterSequence: 4 },
      (frame) => {
        callOrder.push(`frame:${frame.kind}`);
        frames.push(frame);
      },
    );
    expect(callOrder).toEqual(["call:session.subscribe", "frame:replayComplete"]);
    expect(frames[0]).toMatchObject({ kind: "replayComplete", latestSequence: 9 });
    unsubscribe();

    // Leading-edge rAF batching coalesces rapid streaming chunks within a frame.
    let emitFrame: ((frame: WorkspaceRpcStreamFrame<{ text: string }>) => void) | null = null;
    const rafCallbacks: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn() as unknown as typeof cancelAnimationFrame;
    try {
      const streamClient = new WorkspaceRpcClient(
        createRemoteWorkspaceTransport({
          target: { kind: "cloud", organizationId: "org-1", workspaceId: "ws-batch" },
          request: async () => ({}) as never,
          subscribe(_params, listener) {
            emitFrame = listener as (frame: WorkspaceRpcStreamFrame<{ text: string }>) => void;
            return () => {
              emitFrame = null;
            };
          },
        }),
      );
      const { result, unmount } = renderHook(() => useUnifiedSessionStream<{ text: string }>(streamClient, "s-batch"));
      await waitFor(() => expect(emitFrame).not.toBeNull());

      act(() => {
        emitFrame?.({ kind: "event", seq: 1, channel: "structuredChat:s-batch", eventType: "delta", payload: { text: "a" } });
        emitFrame?.({ kind: "event", seq: 2, channel: "structuredChat:s-batch", eventType: "delta", payload: { text: "b" } });
        emitFrame?.({ kind: "event", seq: 3, channel: "structuredChat:s-batch", eventType: "delta", payload: { text: "c" } });
      });
      // First chunk flushed immediately; burst chunks 2 & 3 wait for rAF.
      expect(result.current.events.map((e) => e.seq)).toEqual([1]);

      act(() => {
        for (const cb of rafCallbacks.splice(0)) cb(16);
      });
      expect(result.current.events.map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(result.current.cursor).toBe(3);

      unmount();
      await streamClient.close();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });

  it("keeps WorkspaceRpcClient open across React StrictMode effect replay and closes cleanly after real unmount", async () => {
    const legacyCall = vi.fn(async (method: string) => ({ ok: true, method }));
    const legacyClient: LegacyCloudClientLike = {
      call: legacyCall as LegacyCloudClientLike["call"],
      onNotification: () => () => {},
      onState: (listener) => {
        listener({
          state: "connected",
          runtimeGeneration: 1,
          runtimeVersion: "1",
          capabilities: ["pty/1", "fs/1", "cloud-desktop/1"],
          authority: "manage",
          link: 1,
        } as LegacyState);
        return () => {};
      },
    };
    const target: WorkspaceRpcTarget = {
      kind: "cloud",
      organizationId: "org-1",
      workspaceId: "ws-strict",
    };
    const wrapper = ({ children }: { children: ReactNode }) => createElement(StrictMode, null, children);

    const { result, unmount } = renderHook(
      () => useUnifiedWorkspaceClient(target, { legacyClient, replicaCache: null }),
      { wrapper },
    );

    const activeClient = result.current.client!;
    expect(activeClient).not.toBeNull();
    expect(activeClient.isClosed).toBe(false);
    await expect(activeClient.request("pty.create", {})).resolves.toEqual({ ok: true, method: "pty.create" });

    unmount();
    await waitFor(() => expect(activeClient.isClosed).toBe(true));
  });

  it("parses target keys and routes parity namespaces + swarm sticky config across SSH and Cloud transports", async () => {
    expect(resolveWorkspaceTargetFromKey("cloud:org-7:ws-42:sess-9")).toEqual({
      kind: "cloud",
      organizationId: "org-7",
      workspaceId: "ws-42",
    });
    expect(resolveWorkspaceTargetFromKey("machine:studio-1:proj-8:sess-2")).toEqual({
      kind: "machine",
      machineId: "studio-1",
      projectId: "proj-8",
    });
    expect(resolveWorkspaceTargetFromKey("local:/repos/app")).toEqual({
      kind: "local",
    });

    const recorded: { method: string; params: Record<string, unknown> }[] = [];
    const legacyClient: LegacyCloudClientLike = {
      hasCapability: (cap) =>
        ["swarm/1", "semantic-review/1", "verify-pr/1", "automation-reviews/1"].includes(cap),
      call: (async (method: string, params?: Record<string, unknown>) => {
        recorded.push({ method, params: params ?? {} });
        if (method === "swarm.getSticky") return { scopeKey: "sess-1", config: { enabled: true, workers: 3 } };
        if (method === "swarm.setSticky") return { scopeKey: "sess-1", config: { enabled: true, workers: 4 } };
        if (method === "semanticReview.analyze") return { version: 1, summary: { totalFiles: 1 } };
        if (method === "verifyPr.list") return { runs: [{ runId: "vpr-1" }] };
        if (method === "automations.pendingReviews.reject") return { rejected: true };
        return {};
      }) as LegacyCloudClientLike["call"],
      onState: () => () => {},
      onNotification: () => () => {},
    };

    const ctx = await resolveUnifiedRpcClient({
      client: legacyClient,
      targetKey: "machine:studio-1:proj-8|packages/app",
    });
    expect(ctx.isRemote).toBe(true);
    expect(ctx.projectId).toBe("proj-8");
    expect(ctx.repo).toBe("packages/app");
    expect(ctx.hasCapability("swarm/1")).toBe(true);
    expect(ctx.hasCapability("semantic-review/1")).toBe(true);
    expect(ctx.hasCapability("verify-pr/1")).toBe(true);
    expect(ctx.hasCapability("automation-reviews/1")).toBe(true);
    expect(hasUnifiedCapability(ctx.client, "verify-pr/1")).toBe(true);

    const sticky = await getSwarmStickyUnified("sess-1", { client: legacyClient });
    expect(sticky).toEqual({ enabled: true, workers: 3 });

    const updated = await setSwarmStickyUnified("sess-1", { patch: { workers: 4 } }, { client: legacyClient });
    expect(updated).toEqual({ enabled: true, workers: 4 });

    const analysis = await ctx.client!.semanticReview.analyze({ baseRef: "main" });
    expect(analysis).toMatchObject({ version: 1 });
    const runs = await ctx.client!.verifyPr.list({ prNumber: 5 });
    expect(runs).toEqual([{ runId: "vpr-1" }]);
    const rejected = await ctx.client!.automations.pendingReviews.reject({
      automationId: "auto-1",
      reviewId: "pr:5",
      expectedVersion: "v2",
    });
    expect(rejected).toBe(true);

    // Mutating remote calls always carry a clientRequestId.
    const setStickyCall = recorded.find((r) => r.method === "swarm.setSticky");
    expect(typeof setStickyCall?.params.clientRequestId).toBe("string");
    const rejectCall = recorded.find((r) => r.method === "automations.pendingReviews.reject");
    expect(typeof rejectCall?.params.clientRequestId).toBe("string");

    // Older remote client without swarm/1 returns null gracefully for sticky config.
    const oldClient: LegacyCloudClientLike = {
      hasCapability: () => false,
      call: vi.fn() as LegacyCloudClientLike["call"],
      onState: () => () => {},
      onNotification: () => () => {},
    };
    expect(await getSwarmStickyUnified("sess-1", { client: oldClient })).toBeNull();
    expect(await setSwarmStickyUnified("sess-1", { patch: { enabled: true } }, { client: oldClient })).toBeNull();
  });
});
