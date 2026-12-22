/**
 * Unified desktop workspace RPC transports, React hooks, and cloud migration bridge.
 *
 * Converges local desktop workspaces, SSH workspaces, and cloud workspaces onto
 * a single `WorkspaceRpcClient` (`terminalx-workspace-rpc/1`) + `ReplicaCache`
 * stale-while-revalidate architecture (ADR-007 / PRO-614), while offering a
 * drop-in adapter for existing `src/components/cloud/*` views.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import type {
  WorkspaceConnectionState as LegacyWorkspaceConnectionState,
  WorkspaceNotification as LegacyWorkspaceNotification,
  WorkspaceRpcClient as LegacyWorkspaceRpcClient,
} from "@terminalx/portable/workspace";
import {
  DEFAULT_TRANSCRIPT_TAIL_LIMIT,
  DEFAULT_TRANSCRIPT_TAIL_MAX_BYTES,
  TRANSCRIPT_CHAIN_GENESIS_SEED,
  TailFirstTranscriptSync,
  WORKSPACE_RPC_PROTOCOL,
  WorkspaceRpcClient,
  WorkspaceRpcClientError,
  canonicalJsonString,
  computeEventChainHash,
  computeTranscriptChainHash,
  extendEventChainHash,
  extendTranscriptItemChainHash,
  normalizeTailOrTranscriptResponse,
  sha256Hex,
  transcriptChainGenesisHash,
  transcriptItemFromTailEvent,
  verifyTailPageLink,
  workspaceRpcTargetKey,
  type AutomationsNamespace,
  type AutomationsPendingReviewsNamespace,
  type EventsNamespace,
  type ResumableStreamHandle,
  type SemanticReviewAnalyzeRpcParams,
  type SemanticReviewNamespace,
  type SemanticReviewPostCommentRpcParams,
  type SnapshotResyncResult,
  type StructuredChatGetTranscriptParams,
  type StructuredChatTranscript,
  type StructuredChatTranscriptItem,
  type TailFirstTranscriptSyncOptions,
  type TailFirstTranscriptSyncState,
  type TailPageLinkVerification,
  type TranscriptHydrationMode,
  type VerifyPrListRpcParams,
  type VerifyPrNamespace,
  type VerifyPrSuggestRpcParams,
  type WorkspaceRpcClientOptions,
  type WorkspaceRpcConnectionState,
  type WorkspaceRpcCursorGapFrame,
  type WorkspaceRpcEventFrame,
  type WorkspaceRpcRequestOptions,
  type WorkspaceRpcStreamFrame,
  type WorkspaceRpcSubscribeParams,
  type WorkspaceRpcTarget,
  type WorkspaceRpcTransport,
  type WorkspaceTailEventEnvelope,
  type WorkspaceTailParams,
  type WorkspaceTailResponse,
} from "../../packages/portable/src/workspaceRpcClient";
import type { ReplicaCache, WorkspaceReplicaSnapshot } from "@/lib/replicaCache";
import { workspaceConnection, type WorkspaceTarget } from "@/lib/api";
import { isLocalKey, parseCloudWorkspaceKey, parseMachineKey } from "@/types/target";

export {
  DEFAULT_TRANSCRIPT_TAIL_LIMIT,
  DEFAULT_TRANSCRIPT_TAIL_MAX_BYTES,
  TRANSCRIPT_CHAIN_GENESIS_SEED,
  TailFirstTranscriptSync,
  WORKSPACE_RPC_PROTOCOL,
  WorkspaceRpcClient,
  WorkspaceRpcClientError,
  canonicalJsonString,
  computeEventChainHash,
  computeTranscriptChainHash,
  extendEventChainHash,
  extendTranscriptItemChainHash,
  normalizeTailOrTranscriptResponse,
  sha256Hex,
  transcriptChainGenesisHash,
  transcriptItemFromTailEvent,
  verifyTailPageLink,
  workspaceRpcTargetKey,
};
export type {
  AutomationsNamespace,
  AutomationsPendingReviewsNamespace,
  EventsNamespace,
  ResumableStreamHandle,
  SemanticReviewAnalyzeRpcParams,
  SemanticReviewNamespace,
  SemanticReviewPostCommentRpcParams,
  StructuredChatGetTranscriptParams,
  StructuredChatTranscript,
  StructuredChatTranscriptItem,
  TailFirstTranscriptSyncOptions,
  TailFirstTranscriptSyncState,
  TailPageLinkVerification,
  TranscriptHydrationMode,
  VerifyPrListRpcParams,
  VerifyPrNamespace,
  VerifyPrSuggestRpcParams,
  WorkspaceRpcClientOptions,
  WorkspaceRpcConnectionState,
  WorkspaceRpcCursorGapFrame,
  WorkspaceRpcEventFrame,
  WorkspaceRpcRequestOptions,
  WorkspaceRpcStreamFrame,
  WorkspaceRpcSubscribeParams,
  WorkspaceRpcTarget,
  WorkspaceRpcTransport,
  WorkspaceTailEventEnvelope,
  WorkspaceTailParams,
  WorkspaceTailResponse,
};

// ---------------------------------------------------------------------------
// Local workspace transport (UDS / Tauri IPC bridge)
// ---------------------------------------------------------------------------

export type LocalInvokeFn = <T = unknown>(command: string, args?: Record<string, unknown>) => Promise<T>;
export type LocalListenFn = <T = unknown>(
  event: string,
  handler: (event: { payload: T }) => void,
) => Promise<() => void>;

export interface LocalWorkspaceTransportOptions {
  target?: Extract<WorkspaceRpcTarget, { kind: "local" }>;
  /** Custom Tauri invoke implementation (defaults to `@tauri-apps/api/core` invoke). */
  invoke?: LocalInvokeFn;
  /** Custom Tauri event listener (defaults to `@tauri-apps/api/event` listen). */
  listen?: LocalListenFn;
  /** Tauri command name for JSON-RPC request dispatch (default: `workspace_rpc_request`). */
  requestCommand?: string;
  /** Tauri command name for stream subscription (default: `workspace_rpc_subscribe`). */
  subscribeCommand?: string;
  /** Tauri command name for stream unsubscribe (default: `workspace_rpc_unsubscribe`). */
  unsubscribeCommand?: string;
  /** Tauri event topic carrying pushed `WorkspaceRpcStreamFrame` payloads. */
  eventTopic?: string;
}

interface LocalEventEnvelope<TPayload = unknown> {
  subscriptionId?: string;
  channel: string;
  frame: WorkspaceRpcStreamFrame<TPayload>;
}

/**
 * Creates a `WorkspaceRpcTransport` backed by the local desktop runtime
 * (Tauri IPC -> local Rust UDS `terminalx-workspace-rpc/1` dispatcher).
 */
export function createLocalWorkspaceTransport(
  options: LocalWorkspaceTransportOptions = {},
): WorkspaceRpcTransport {
  const target: Extract<WorkspaceRpcTarget, { kind: "local" }> = options.target ?? {
    kind: "local",
    workspaceId: "local",
  };
  const invokeFn: LocalInvokeFn =
    options.invoke ?? ((cmd, args) => tauriInvoke(cmd, args));
  const listenFn: LocalListenFn =
    options.listen ?? ((event, handler) => tauriListen(event, handler));

  const requestCommand = options.requestCommand ?? "workspace_rpc_request";
  const subscribeCommand = options.subscribeCommand ?? "workspace_rpc_subscribe";
  const unsubscribeCommand = options.unsubscribeCommand ?? "workspace_rpc_unsubscribe";
  const eventTopic = options.eventTopic ?? "workspace_rpc_event";

  const stateListeners = new Set<(state: WorkspaceRpcConnectionState) => void>();
  let currentState: WorkspaceRpcConnectionState = {
    status: "connected",
    protocol: WORKSPACE_RPC_PROTOCOL,
    generation: 1,
  };
  let closed = false;
  let nextSubId = 0;

  const setState = (next: WorkspaceRpcConnectionState) => {
    currentState = next;
    for (const listener of stateListeners) {
      listener(next);
    }
  };

  return {
    target,

    async request<TResult = unknown, TParams = Record<string, unknown>>(
      method: string,
      params?: TParams,
      reqOptions?: WorkspaceRpcRequestOptions,
    ): Promise<TResult> {
      if (closed) {
        throw new WorkspaceRpcClientError("transport_closed", "Local workspace transport is closed", method);
      }
      return invokeFn<TResult>(requestCommand, {
        protocol: WORKSPACE_RPC_PROTOCOL,
        workspaceId: target.workspaceId,
        socketPath: target.socketPath,
        projectPath: target.projectPath,
        method,
        params: params ?? {},
        clientRequestId: reqOptions?.clientRequestId,
      });
    },

    async subscribe<TPayload = unknown>(
      params: WorkspaceRpcSubscribeParams,
      listener: (frame: WorkspaceRpcStreamFrame<TPayload>) => void,
    ): Promise<() => void> {
      if (closed) {
        throw new WorkspaceRpcClientError(
          "transport_closed",
          "Local workspace transport is closed",
          `subscribe:${params.channel}`,
        );
      }
      const subscriptionId = `local-sub-${++nextSubId}`;
      const unlisten = await listenFn<LocalEventEnvelope<TPayload>>(eventTopic, ({ payload }) => {
        if (!payload) return;
        if (payload.subscriptionId && payload.subscriptionId !== subscriptionId) return;
        if (!payload.subscriptionId && payload.channel !== params.channel) return;
        listener(payload.frame);
      });

      try {
        const reply = await invokeFn<{
          subscriptionId?: string;
          replay?: WorkspaceRpcStreamFrame<TPayload>[];
          cursorGap?: WorkspaceRpcCursorGapFrame;
          latestSequence?: number;
        } | null>(subscribeCommand, {
          protocol: WORKSPACE_RPC_PROTOCOL,
          workspaceId: target.workspaceId,
          subscriptionId,
          channel: params.channel,
          afterSequence: params.afterSequence ?? 0,
          sessionId: params.sessionId,
          ptyId: params.ptyId,
          filter: params.filter,
        });

        if (reply?.cursorGap) {
          listener(reply.cursorGap);
        }
        if (reply?.replay) {
          for (const frame of reply.replay) {
            listener(frame);
          }
        }
        if (typeof reply?.latestSequence === "number") {
          listener({
            kind: "replayComplete",
            channel: params.channel,
            latestSequence: reply.latestSequence,
          });
        }
      } catch (error) {
        unlisten();
        throw error;
      }

      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        unlisten();
        void invokeFn(unsubscribeCommand, {
          workspaceId: target.workspaceId,
          subscriptionId,
          channel: params.channel,
        }).catch(() => {});
      };
    },

    hasCapability() {
      return !closed;
    },

    onStateChange(listener) {
      stateListeners.add(listener);
      listener(currentState);
      return () => {
        stateListeners.delete(listener);
      };
    },

    close() {
      if (closed) return;
      closed = true;
      setState({ status: "disconnected", reason: "closed" });
      stateListeners.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Remote workspace transport (SSH + Cloud) & legacy Cloud bridge adapter
// ---------------------------------------------------------------------------

/** Minimal structural slice of legacy `@terminalx/portable/workspace` `WorkspaceRpcClient`. */
export interface LegacyCloudClientLike
  extends Pick<LegacyWorkspaceRpcClient, "call" | "onState" | "onNotification"> {
  hasCapability?(capability: string): boolean;
  connection?: LegacyWorkspaceConnectionState;
  close?: () => void;
}

export interface LegacyCloudConnectionLike {
  client: LegacyCloudClientLike;
  close?: () => void;
}

export interface DirectRemoteTransportOptions {
  target: Extract<WorkspaceRpcTarget, { kind: "ssh" | "cloud" }>;
  request: WorkspaceRpcTransport["request"];
  subscribe: WorkspaceRpcTransport["subscribe"];
  hasCapability?: WorkspaceRpcTransport["hasCapability"];
  onStateChange?: WorkspaceRpcTransport["onStateChange"];
  close?: WorkspaceRpcTransport["close"];
}

export interface LegacyCloudRemoteTransportOptions {
  target: Extract<WorkspaceRpcTarget, { kind: "ssh" | "cloud" }>;
  /** Existing `@terminalx/portable/workspace` `WorkspaceRpcClient` or `CloudWorkspaceConnection`. */
  legacyClient: LegacyCloudClientLike;
  /** Whether closing the unified transport should also close `legacyClient` (default: false). */
  closeLegacyOnClose?: boolean;
}

export type RemoteWorkspaceTransportOptions =
  | DirectRemoteTransportOptions
  | LegacyCloudRemoteTransportOptions;

const UNIFIED_TO_LEGACY_METHOD: Readonly<Record<string, string>> = {
  "sessions.list": "session.list",
  "sessions.get": "session.get",
  "sessions.create": "session.create",
  "sessions.update": "session.update",
  "sessions.delete": "session.delete",
  "sessions.tabs": "session.tabs",
  "sessions.send": "session.send",
  "sessions.steer": "session.steer",
  "sessions.stop": "session.stop",
  "sessions.interrupt": "session.interrupt",
  "files.list": "fs.list",
  "files.read": "fs.read",
  "files.write": "fs.write",
  "files.stat": "fs.stat",
  "files.search": "fs.search",
  "terminal.list": "pty.list",
  "terminal.create": "pty.create",
  "terminal.write": "pty.write",
  "terminal.resize": "pty.resize",
  "terminal.kill": "pty.kill",
  "terminal.snapshot": "pty.snapshot",
  "structuredChat.sendTurn": "session.send",
  "structuredChat.cancelTurn": "session.interrupt",
  "structuredChat.decideTool": "session.decide",
  "structuredChat.queueFollowUp": "session.followUp",
  "structuredChat.getTranscript": "session.transcript",
};

export function mapUnifiedMethodToLegacy(method: string): string {
  return UNIFIED_TO_LEGACY_METHOD[method] ?? method;
}

export function mapLegacyConnectionState(
  state: LegacyWorkspaceConnectionState,
): WorkspaceRpcConnectionState {
  switch (state.state) {
    case "idle":
      return { status: "idle" };
    case "opening":
    case "waitingForRuntime":
    case "connecting":
      return { status: "connecting" };
    case "connected":
      return {
        status: "connected",
        protocol: WORKSPACE_RPC_PROTOCOL,
        generation: state.runtimeGeneration,
      };
    case "reconnecting":
      return {
        status: "reconnecting",
        attempt: state.attempt,
        reason: state.reason,
      };
    case "unavailable":
      return {
        status: "error",
        message: state.reason,
      };
    case "suspended":
    case "updateRequired":
    case "stopped":
      return {
        status: "disconnected",
        reason: state.state,
      };
  }
}

function notificationMatchesChannel(
  notification: LegacyWorkspaceNotification,
  params: WorkspaceRpcSubscribeParams,
): boolean {
  const { channel, sessionId, ptyId } = params;
  const eventName = notification.event;
  const payload = (notification.params ?? {}) as Record<string, unknown>;

  if (channel === "sessions" || channel.startsWith("sessions:")) {
    if (!eventName.startsWith("session.")) return false;
    if (sessionId && payload.sessionId !== undefined && payload.sessionId !== sessionId) {
      return false;
    }
    return true;
  }

  if (channel === "structuredChat" || channel.startsWith("structuredChat:")) {
    if (!eventName.startsWith("session.") && !eventName.startsWith("structuredChat.")) return false;
    if (sessionId && payload.sessionId !== undefined && payload.sessionId !== sessionId) {
      return false;
    }
    return true;
  }

  if (channel.startsWith("terminal:")) {
    if (!eventName.startsWith("pty.")) return false;
    if (ptyId && payload.ptyId !== undefined && payload.ptyId !== ptyId) {
      return false;
    }
    return true;
  }

  if (channel === "files.watch") {
    return eventName.startsWith("fs.");
  }

  return eventName === channel || eventName.startsWith(`${channel}.`);
}

function isLegacyOptions(
  options: RemoteWorkspaceTransportOptions,
): options is LegacyCloudRemoteTransportOptions {
  return "legacyClient" in options;
}

/**
 * Creates a `WorkspaceRpcTransport` for `ssh` or `cloud` targets.
 * Accepts either a direct remote RPC handler pair (`request` + `subscribe`)
 * or a legacy `@terminalx/portable/workspace` `WorkspaceRpcClient` so existing
 * `src/components/cloud/*` views can migrate incrementally without breakage.
 */
export function createRemoteWorkspaceTransport(
  options: RemoteWorkspaceTransportOptions,
): WorkspaceRpcTransport {
  if (!isLegacyOptions(options)) {
    return {
      target: options.target,
      request: options.request,
      subscribe: options.subscribe,
      hasCapability: options.hasCapability,
      onStateChange: options.onStateChange,
      close: options.close,
    };
  }

  const { target, legacyClient, closeLegacyOnClose = false } = options;
  let syntheticSeq = 0;

  return {
    target,

    async request<TResult = unknown, TParams = Record<string, unknown>>(
      method: string,
      params?: TParams,
      reqOptions?: WorkspaceRpcRequestOptions,
    ): Promise<TResult> {
      const legacyMethod = mapUnifiedMethodToLegacy(method);
      const wireParams: Record<string, unknown> = {
        ...((params as Record<string, unknown> | undefined) ?? {}),
        ...(reqOptions?.clientRequestId ? { clientRequestId: reqOptions.clientRequestId } : {}),
      };
      return legacyClient.call<TResult>(legacyMethod, wireParams);
    },

    async subscribe<TPayload = unknown>(
      params: WorkspaceRpcSubscribeParams,
      listener: (frame: WorkspaceRpcStreamFrame<TPayload>) => void,
    ): Promise<() => void> {
      let unsubscribed = false;
      const detach = legacyClient.onNotification((notification) => {
        if (unsubscribed || !notificationMatchesChannel(notification, params)) return;
        const payload = (notification.params ?? {}) as Record<string, unknown>;
        const rawSeq = typeof payload.seq === "number" ? payload.seq : ++syntheticSeq;
        syntheticSeq = Math.max(syntheticSeq, rawSeq);

        listener({
          kind: "event",
          seq: rawSeq,
          channel: params.channel,
          eventType: notification.event,
          payload: notification.params as TPayload,
          timestampMs: Date.now(),
        });
      });

      const isSessionChannel =
        params.channel === "sessions" ||
        params.channel.startsWith("sessions:") ||
        params.channel === "structuredChat" ||
        params.channel.startsWith("structuredChat:");

      let latestSequence = Math.max(syntheticSeq, params.afterSequence ?? 0);
      if (isSessionChannel && params.sessionId) {
        try {
          const result = await legacyClient.call<{ latestSequence?: unknown; replay?: unknown }>("session.subscribe", {
            sessionId: params.sessionId,
            ...(params.afterSequence != null ? { afterSequence: params.afterSequence } : {}),
          });
          if (unsubscribed) {
            detach();
            return () => {};
          }
          if (typeof result?.latestSequence === "number") {
            latestSequence = Math.max(latestSequence, result.latestSequence);
            syntheticSeq = Math.max(syntheticSeq, result.latestSequence);
          }
        } catch (error) {
          detach();
          throw error;
        }
      }

      if (!unsubscribed) {
        listener({
          kind: "replayComplete",
          channel: params.channel,
          latestSequence: Math.max(syntheticSeq, latestSequence),
        });
      }

      return () => {
        unsubscribed = true;
        detach();
      };
    },

    hasCapability(capability) {
      if (typeof legacyClient.hasCapability === "function") {
        return legacyClient.hasCapability(capability);
      }
      const conn = legacyClient.connection;
      if (conn && conn.state === "connected" && Array.isArray(conn.capabilities)) {
        return conn.capabilities.includes(capability);
      }
      return false;
    },

    onStateChange(listener) {
      return legacyClient.onState((legacyState) => {
        listener(mapLegacyConnectionState(legacyState));
      });
    },

    close() {
      if (closeLegacyOnClose) {
        legacyClient.close?.();
      }
    },
  };
}

const cloudViewBridgeCache = new WeakMap<object, Map<string, WorkspaceRpcClient>>();

/**
 * Migration helper for `src/components/cloud/*` views: wraps an existing
 * `CloudWorkspaceConnection` (or legacy `WorkspaceRpcClient`) in a unified
 * `WorkspaceRpcClient` without altering or owning the underlying lease lifecycle.
 */
export function createCloudViewBridge(
  target: Extract<WorkspaceRpcTarget, { kind: "ssh" | "cloud" }>,
  connection: LegacyCloudConnectionLike | LegacyCloudClientLike,
  clientOptions?: WorkspaceRpcClientOptions,
): WorkspaceRpcClient {
  const legacyClient = "client" in connection ? connection.client : connection;
  if (!clientOptions) {
    const key = workspaceRpcTargetKey(target);
    let byTarget = cloudViewBridgeCache.get(legacyClient);
    if (!byTarget) {
      byTarget = new Map();
      cloudViewBridgeCache.set(legacyClient, byTarget);
    }
    const existing = byTarget.get(key);
    if (existing) {
      return existing;
    }
    const transport = createRemoteWorkspaceTransport({
      target,
      legacyClient,
      closeLegacyOnClose: false,
    });
    const bridged = new WorkspaceRpcClient(transport);
    byTarget.set(key, bridged);
    return bridged;
  }
  const transport = createRemoteWorkspaceTransport({
    target,
    legacyClient,
    closeLegacyOnClose: false,
  });
  return new WorkspaceRpcClient(transport, clientOptions);
}

const ADAPTED_UNIFIED_CLIENT = Symbol("terminalx.adaptedUnifiedClient");

/**
 * Adapts a unified `WorkspaceRpcClient` to the legacy `@terminalx/portable/workspace`
 * client shape consumed by `src/components/cloud/*` views and helpers (`cloudFileSource`,
 * `listRepositories`, `RemoteGit`, `usePorts`, `syncCloudTerminals`, etc.).
 *
 * Routes all `.call(method, params)` requests through `unifiedClient.request()` while
 * preserving `.onNotification`, `.onState`, `.hasCapability`, `.supports`, and all other
 * properties/methods from `fallbackLegacy`. Unwraps wrapped transport `cause` errors so
 * legacy domain error handlers (`WorkspaceRpcError`, `gitErrorMessage`, `fileErrorText`)
 * retain their exact error codes.
 */
export function adaptUnifiedClientForLegacyConsumers<
  T extends Pick<LegacyWorkspaceRpcClient, "call"> & object,
>(unifiedClient: WorkspaceRpcClient | null | undefined, fallbackLegacy: T): T {
  if (!unifiedClient) return fallbackLegacy;
  if ((fallbackLegacy as Record<PropertyKey, unknown>)[ADAPTED_UNIFIED_CLIENT] === unifiedClient) {
    return fallbackLegacy;
  }
  return new Proxy(fallbackLegacy, {
    get(target, property, receiver) {
      if (property === ADAPTED_UNIFIED_CLIENT) return unifiedClient;
      if (property === "call") {
        return async <TResult = Record<string, unknown>>(
          method: string,
          params?: Record<string, unknown>,
        ): Promise<TResult> => {
          try {
            return await unifiedClient.request<TResult>(method, params ?? {});
          } catch (error) {
            if (error instanceof WorkspaceRpcClientError) {
              if (error.data instanceof Error) throw error.data;
              if (error.cause instanceof Error) throw error.cause;
            }
            throw error;
          }
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(receiver) : value;
    },
  });
}

// ---------------------------------------------------------------------------
// React hooks: useUnifiedWorkspaceClient & useUnifiedSessionStream
// ---------------------------------------------------------------------------

export interface UseUnifiedWorkspaceClientOptions {
  /** Custom transport factory overriding default local/remote creation. */
  createTransport?: (target: WorkspaceRpcTarget) => WorkspaceRpcTransport;
  /** Optional existing legacy cloud client for `cloud`/`ssh` migration views. */
  legacyClient?: LegacyCloudClientLike | null;
  /** Optional local Tauri/UDS transport options when target.kind === "local". */
  localOptions?: Omit<LocalWorkspaceTransportOptions, "target">;
  /** Optional `ReplicaCache` for instant cached snapshot hydration. */
  replicaCache?: ReplicaCache | null;
  clientOptions?: WorkspaceRpcClientOptions;
}

export interface UseUnifiedWorkspaceClientResult {
  client: WorkspaceRpcClient | null;
  target: WorkspaceRpcTarget | null;
  targetKey: string | null;
  state: WorkspaceRpcConnectionState;
  cachedSnapshot: WorkspaceReplicaSnapshot | null;
  isStale: boolean;
  error: Error | null;
  reconnect: () => Promise<void>;
}

const closedUnifiedClients = new WeakSet<WorkspaceRpcClient>();
const pendingClientCloses = new WeakMap<WorkspaceRpcClient, ReturnType<typeof setTimeout>>();

/**
 * Unified React hook returning a single `WorkspaceRpcClient` for `local`, `ssh`,
 * or `cloud` targets, with optional instant `ReplicaCache` hydration.
 */
export function useUnifiedWorkspaceClient(
  target: WorkspaceRpcTarget | null,
  options: UseUnifiedWorkspaceClientOptions = {},
): UseUnifiedWorkspaceClientResult {
  const { createTransport, legacyClient, localOptions, replicaCache, clientOptions } = options;

  const targetKey = target ? workspaceRpcTargetKey(target) : null;
  const targetRef = useRef(target);
  targetRef.current = target;

  const createTransportRef = useRef(createTransport);
  createTransportRef.current = createTransport;
  const localOptionsRef = useRef(localOptions);
  localOptionsRef.current = localOptions;
  const clientOptionsRef = useRef(clientOptions);
  clientOptionsRef.current = clientOptions;

  const [state, setState] = useState<WorkspaceRpcConnectionState>({ status: "idle" });
  const [cachedSnapshot, setCachedSnapshot] = useState<WorkspaceReplicaSnapshot | null>(null);
  const [isStale, setIsStale] = useState<boolean>(false);
  const [error, setError] = useState<Error | null>(null);
  const [reviveTick, setReviveTick] = useState(0);

  const client = useMemo(() => {
    void reviveTick;
    const activeTarget = targetRef.current;
    if (!activeTarget || !targetKey) return null;

    let transport: WorkspaceRpcTransport;
    if (createTransportRef.current) {
      transport = createTransportRef.current(activeTarget);
    } else if (activeTarget.kind === "local") {
      transport = createLocalWorkspaceTransport({
        ...localOptionsRef.current,
        target: activeTarget,
      });
    } else if (legacyClient) {
      transport = createRemoteWorkspaceTransport({
        target: activeTarget,
        legacyClient,
        closeLegacyOnClose: false,
      });
    } else {
      return null;
    }

    return new WorkspaceRpcClient(transport, clientOptionsRef.current);
  }, [targetKey, legacyClient, reviveTick]);

  // Subscribe to transport connection state and clean up client on unmount/target change.
  useEffect(() => {
    if (!client) {
      setState({ status: "idle" });
      return;
    }
    const pendingClose = pendingClientCloses.get(client);
    if (pendingClose !== undefined) {
      clearTimeout(pendingClose);
      pendingClientCloses.delete(client);
    }
    if (closedUnifiedClients.has(client)) {
      setReviveTick((tick) => tick + 1);
      return;
    }

    setError(null);
    const detach = client.onStateChange((next) => {
      setState(next);
      if (next.status === "connected") {
        setIsStale(false);
      } else if (next.status === "error") {
        setError(new Error(next.message));
      }
    });

    return () => {
      detach();
      // Defer close by one macrotask so React StrictMode's synchronous dev
      // cleanup -> replay cycle keeps the live client open without aborting
      // in-flight RPCs with `client_closed`, while real unmounts and target
      // changes still close cleanly on the next turn.
      const timer = setTimeout(() => {
        pendingClientCloses.delete(client);
        closedUnifiedClients.add(client);
        void client.close();
      }, 0);
      pendingClientCloses.set(client, timer);
    };
  }, [client]);

  // Instant replica cache hydration on target switch.
  useEffect(() => {
    let cancelled = false;
    if (!targetKey || !replicaCache) {
      setCachedSnapshot(null);
      setIsStale(false);
      return;
    }

    void replicaCache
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
  }, [targetKey, replicaCache]);

  const reconnect = useCallback(async () => {
    if (!client) return;
    await client.reconnectAllStreams();
  }, [client]);

  return {
    client,
    target,
    targetKey,
    state,
    cachedSnapshot,
    isStale,
    error,
    reconnect,
  };
}

export interface UseUnifiedSessionStreamOptions<TPayload = unknown> {
  channelKind?: "sessions" | "structuredChat";
  tabId?: string;
  initialAfterSequence?: number;
  strictContiguousSequence?: boolean;
  replicaCache?: ReplicaCache | null;
  /** Maximum items per tail hydration/pagination page (default: 12). */
  tailLimit?: number;
  /** Maximum byte budget per tail hydration/pagination page (default: 24 KiB). */
  tailMaxBytes?: number;
  /** Enable tail-first hydration via `TailFirstTranscriptSync` (default: true for `structuredChat`). */
  enableTailHydration?: boolean;
  /** Optional explicit snapshot loader invoked automatically on `cursorGap`. */
  fetchSnapshot?: (
    gap: WorkspaceRpcCursorGapFrame,
  ) => Promise<{ snapshotSeq: number; events?: WorkspaceRpcEventFrame<TPayload>[] }>;
  onEvent?: (event: WorkspaceRpcEventFrame<TPayload>) => void;
  onCursorGap?: (gap: WorkspaceRpcCursorGapFrame) => void;
  onDivergence?: TailFirstTranscriptSyncOptions["onDivergence"];
}

export interface UseUnifiedSessionStreamResult<TPayload = unknown> {
  events: WorkspaceRpcEventFrame<TPayload>[];
  cachedTranscript: StructuredChatTranscriptItem[];
  cursor: number;
  status: "idle" | "hydrating" | "streaming" | "resyncing" | "error";
  isStale: boolean;
  hasMoreHistory: boolean;
  historyGap: boolean;
  loadingOlder: boolean;
  divergenceDetected: boolean;
  gapCount: number;
  resyncCount: number;
  error: Error | null;
  reconnect: () => Promise<void>;
  loadOlder: () => Promise<{ loaded: number; diverged: boolean }>;
  resyncTail: () => Promise<void>;
}

/**
 * React hook subscribing to a resumable `afterSequence` session event stream
 * across local, SSH, and cloud workspaces. Supports instant stale-while-revalidate
 * hydration from `ReplicaCache`, hash-chained tail-first hydration and backward
 * pagination via `TailFirstTranscriptSync`, automatic `cursorGap` snapshot
 * resync, divergence recovery, and reconnect deduplication.
 */
export function useUnifiedSessionStream<TPayload = unknown>(
  client: WorkspaceRpcClient | null,
  sessionId: string | null,
  options: UseUnifiedSessionStreamOptions<TPayload> = {},
): UseUnifiedSessionStreamResult<TPayload> {
  const {
    channelKind = "structuredChat",
    tabId,
    initialAfterSequence = 0,
    strictContiguousSequence = false,
    replicaCache = null,
    tailLimit,
    tailMaxBytes,
    enableTailHydration = true,
    fetchSnapshot,
    onEvent,
    onCursorGap,
    onDivergence,
  } = options;

  const [events, setEvents] = useState<WorkspaceRpcEventFrame<TPayload>[]>([]);
  const [cachedTranscript, setCachedTranscript] = useState<StructuredChatTranscriptItem[]>([]);
  const [cursor, setCursor] = useState<number>(initialAfterSequence);
  const [status, setStatus] = useState<UseUnifiedSessionStreamResult<TPayload>["status"]>("idle");
  const [isStale, setIsStale] = useState<boolean>(false);
  const [hasMoreHistory, setHasMoreHistory] = useState<boolean>(false);
  const [historyGap, setHistoryGap] = useState<boolean>(false);
  const [loadingOlder, setLoadingOlder] = useState<boolean>(false);
  const [divergenceDetected, setDivergenceDetected] = useState<boolean>(false);
  const [gapCount, setGapCount] = useState<number>(0);
  const [resyncCount, setResyncCount] = useState<number>(0);
  const [error, setError] = useState<Error | null>(null);

  const handleRef = useRef<ResumableStreamHandle | null>(null);
  const tailSyncRef = useRef<TailFirstTranscriptSync | null>(null);
  const fetchSnapshotRef = useRef(fetchSnapshot);
  fetchSnapshotRef.current = fetchSnapshot;
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onCursorGapRef = useRef(onCursorGap);
  onCursorGapRef.current = onCursorGap;
  const onDivergenceRef = useRef(onDivergence);
  onDivergenceRef.current = onDivergence;

  const applyTailSyncState = useCallback(
    (
      syncState: TailFirstTranscriptSyncState,
      workspaceKey: string,
      transcriptKey: string,
      sid: string,
      tid?: string,
    ) => {
      const items = [...syncState.items];
      setCachedTranscript(items);
      setHasMoreHistory(syncState.hasMore);
      setHistoryGap(syncState.historyGap);
      setDivergenceDetected(syncState.divergenceDetected);
      setLoadingOlder(syncState.loading);
      if (replicaCache && (items.length > 0 || syncState.lastSeq > 0)) {
        void replicaCache.patch(workspaceKey, {
          lastSeq: syncState.lastSeq,
          transcripts: {
            [transcriptKey]: {
              sessionId: sid,
              tabId: tid,
              items,
              lastSeq: syncState.lastSeq,
            },
          },
        });
      }
    },
    [replicaCache],
  );

  useEffect(() => {
    if (!client || !sessionId) {
      tailSyncRef.current = null;
      setEvents([]);
      setCachedTranscript([]);
      setCursor(initialAfterSequence);
      setStatus("idle");
      setIsStale(false);
      setHasMoreHistory(false);
      setHistoryGap(false);
      setLoadingOlder(false);
      setDivergenceDetected(false);
      setError(null);
      return;
    }

    let cancelled = false;
    let rafId: number | null = null;
    const queuedEvents: WorkspaceRpcEventFrame<TPayload>[] = [];
    const clearPendingBatch = () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      rafId = null;
      queuedEvents.length = 0;
    };
    const commitBatch = (batch: WorkspaceRpcEventFrame<TPayload>[]) => {
      if (cancelled || batch.length === 0) return;
      const last = batch[batch.length - 1]!;
      setEvents((prev) => [...prev, ...batch]);
      setCursor(last.seq);
      setIsStale(false);
      setStatus("streaming");
      for (const item of batch) {
        onEventRef.current?.(item);
      }
      if (replicaCache) {
        void replicaCache.patch(workspaceKey, {
          lastSeq: last.seq,
        });
      }
    };
    const flushPendingBatch = () => {
      rafId = null;
      if (cancelled || queuedEvents.length === 0) return;
      const batch = queuedEvents.splice(0, queuedEvents.length);
      commitBatch(batch);
    };
    setEvents([]);
    setError(null);
    setGapCount(0);
    setResyncCount(0);
    setHasMoreHistory(false);
    setHistoryGap(false);
    setLoadingOlder(false);
    setDivergenceDetected(false);
    setStatus("hydrating");

    const workspaceKey = client.targetKey;
    const transcriptKey = tabId ? `${sessionId}:${tabId}` : sessionId;
    const tailSync =
      channelKind === "structuredChat"
        ? new TailFirstTranscriptSync(client, {
            sessionId,
            tabId,
            tailLimit,
            tailMaxBytes,
            onDivergence: (info) => {
              onDivergenceRef.current?.(info);
            },
          })
        : null;
    tailSyncRef.current = tailSync;

    const start = async () => {
      let startCursor = initialAfterSequence;
      let hydratedFromReplica = false;

      if (replicaCache) {
        const snapshot = await replicaCache.get(workspaceKey);
        if (cancelled) return;
        const transcript = snapshot?.transcripts[transcriptKey] ?? snapshot?.transcripts[sessionId];
        if (transcript) {
          hydratedFromReplica = true;
          setCachedTranscript(transcript.items);
          setIsStale(true);
          startCursor = Math.max(startCursor, transcript.lastSeq, snapshot?.lastSeq ?? 0);
          setCursor(startCursor);
          if (tailSync) {
            const seeded = tailSync.seedFromCache(transcript.items, startCursor);
            setHasMoreHistory(seeded.hasMore);
            setHistoryGap(seeded.historyGap);
          }
        } else if (snapshot) {
          setIsStale(true);
          startCursor = Math.max(startCursor, snapshot.lastSeq);
          setCursor(startCursor);
        }
      }

      // Cold-open tail-first hydration via `events.tail` (with automatic
      // fallback to `structuredChat.getTranscript` on older runtimes).
      if (tailSync && enableTailHydration && !hydratedFromReplica && startCursor === 0) {
        try {
          const tailState = await tailSync.hydrateTail();
          if (cancelled) return;
          const hasRecoveredEvents =
            tailState.items.length > 0 || (tailState.lastSeq > 0 && !tailState.oversizedItem);
          if (hasRecoveredEvents) {
            applyTailSyncState(tailState, workspaceKey, transcriptKey, sessionId, tabId);
            startCursor = Math.max(startCursor, tailState.lastSeq);
            setCursor(startCursor);
          } else if (tailState.oversizedItem && tailState.items.length === 0) {
            // Preserve the pre-event cursor so live/resync recovery does not skip the oversized event.
            applyTailSyncState(tailState, workspaceKey, transcriptKey, sessionId, tabId);
          }
        } catch {
          // Graceful fallback: live subscription still proceeds if tail RPC is unavailable.
        }
      }

      const subscribeOptions = {
        sessionId,
        afterSequence: startCursor,
        strictContiguousSequence,
        onEvent: (event: WorkspaceRpcEventFrame<TPayload>) => {
          if (cancelled) return;
          // Leading-edge rAF batching: commit the first chunk immediately, then coalesce
          // rapid streaming deltas arriving within the same frame to cap commits at <=60Hz.
          if (rafId === null) {
            commitBatch([event]);
            if (typeof requestAnimationFrame === "function") {
              rafId = requestAnimationFrame(flushPendingBatch);
            }
          } else {
            queuedEvents.push(event);
          }
        },
        onCursorGap: (gap: WorkspaceRpcCursorGapFrame) => {
          if (cancelled) return;
          clearPendingBatch();
          setGapCount((c) => c + 1);
          setStatus("resyncing");
          onCursorGapRef.current?.(gap);
        },
        onSnapshotResync: async (gap: WorkspaceRpcCursorGapFrame): Promise<SnapshotResyncResult> => {
          clearPendingBatch();
          if (fetchSnapshotRef.current) {
            const snap = await fetchSnapshotRef.current(gap);
            if (!cancelled) {
              if (snap.events) {
                setEvents(snap.events);
              }
              setCursor(snap.snapshotSeq);
              setResyncCount((c) => c + 1);
              setIsStale(false);
              setStatus("streaming");
            }
            if (replicaCache) {
              await replicaCache.patch(workspaceKey, { lastSeq: snap.snapshotSeq });
            }
            return { snapshotSeq: snap.snapshotSeq };
          }

          // Default resync via TailFirstTranscriptSync (`events.tail` with
          // automatic fallback to `structuredChat.getTranscript`).
          if (tailSync) {
            const syncState = await tailSync.resync();
            if (!cancelled) {
              applyTailSyncState(syncState, workspaceKey, transcriptKey, sessionId, tabId);
              setEvents([]);
              setCursor(syncState.lastSeq);
              setResyncCount((c) => c + 1);
              setIsStale(false);
              setStatus("streaming");
            }
            return { snapshotSeq: syncState.lastSeq };
          }

          const transcript = await client.structuredChat.getTranscript({ sessionId, tabId });
          if (!cancelled) {
            setCachedTranscript(transcript.items);
            setEvents([]);
            setCursor(transcript.lastSeq);
            setResyncCount((c) => c + 1);
            setIsStale(false);
            setStatus("streaming");
          }
          if (replicaCache) {
            await replicaCache.patch(workspaceKey, {
              lastSeq: transcript.lastSeq,
              transcripts: {
                [transcriptKey]: {
                  sessionId,
                  tabId,
                  items: transcript.items,
                  lastSeq: transcript.lastSeq,
                },
              },
            });
          }
          return { snapshotSeq: transcript.lastSeq };
        },
        onReplayComplete: (latestSequence: number) => {
          if (cancelled) return;
          setCursor((prev) => Math.max(prev, latestSequence));
          setIsStale(false);
          setStatus("streaming");
        },
        onError: (err: Error) => {
          if (cancelled) return;
          setError(err);
          setStatus("error");
        },
      };

      const handle =
        channelKind === "sessions"
          ? await client.sessions.subscribe<TPayload>(subscribeOptions)
          : await client.structuredChat.streamTurn<TPayload>({
              ...subscribeOptions,
              tabId,
            });

      if (cancelled) {
        handle.unsubscribe();
        return;
      }

      handleRef.current = handle;
      setStatus("streaming");
    };

    void start().catch((err: unknown) => {
      if (cancelled) return;
      setError(err instanceof Error ? err : new Error(String(err)));
      setStatus("error");
    });

    return () => {
      cancelled = true;
      clearPendingBatch();
      tailSyncRef.current = null;
      if (handleRef.current) {
        handleRef.current.unsubscribe();
        handleRef.current = null;
      }
    };
  }, [
    client,
    sessionId,
    channelKind,
    tabId,
    initialAfterSequence,
    strictContiguousSequence,
    replicaCache,
    tailLimit,
    tailMaxBytes,
    enableTailHydration,
    applyTailSyncState,
  ]);

  const reconnect = useCallback(async () => {
    if (!handleRef.current) return;
    await handleRef.current.reconnect();
  }, []);

  const loadOlder = useCallback(async (): Promise<{ loaded: number; diverged: boolean }> => {
    const sync = tailSyncRef.current;
    if (!sync || !client || !sessionId) {
      return { loaded: 0, diverged: false };
    }
    const workspaceKey = client.targetKey;
    const transcriptKey = tabId ? `${sessionId}:${tabId}` : sessionId;
    setLoadingOlder(true);
    try {
      const result = await sync.loadOlder();
      if (result.diverged) {
        // Automatic divergence recovery: re-hydrate fresh tail slice cleanly.
        const recovered = await sync.resync();
        applyTailSyncState(recovered, workspaceKey, transcriptKey, sessionId, tabId);
        setCursor((prev) => Math.max(prev, recovered.lastSeq));
        return { loaded: 0, diverged: true };
      }
      applyTailSyncState(result.state, workspaceKey, transcriptKey, sessionId, tabId);
      return { loaded: result.loaded, diverged: false };
    } finally {
      setLoadingOlder(false);
    }
  }, [client, sessionId, tabId, applyTailSyncState]);

  const resyncTail = useCallback(async () => {
    const sync = tailSyncRef.current;
    if (!sync || !client || !sessionId) return;
    const workspaceKey = client.targetKey;
    const transcriptKey = tabId ? `${sessionId}:${tabId}` : sessionId;
    setStatus("resyncing");
    const recovered = await sync.resync();
    applyTailSyncState(recovered, workspaceKey, transcriptKey, sessionId, tabId);
    setCursor((prev) => Math.max(prev, recovered.lastSeq));
    setStatus("streaming");
  }, [client, sessionId, tabId, applyTailSyncState]);

  return {
    events,
    cachedTranscript,
    cursor,
    status,
    isStale,
    hasMoreHistory,
    historyGap,
    loadingOlder,
    divergenceDetected,
    gapCount,
    resyncCount,
    error,
    reconnect,
    loadOlder,
    resyncTail,
  };
}

// ---------------------------------------------------------------------------
// Unified Target / Capability Routing Helpers (Local, Paired SSH, Cloud VM)
// ---------------------------------------------------------------------------

export interface UnifiedRemoteClientOptionObject {
  target?: WorkspaceTarget | null;
  client?: WorkspaceRpcClient | LegacyCloudClientLike | null;
  targetKey?: string | null;
  projectId?: string | null;
  repo?: string | null;
}

export type UnifiedWorkspaceRoutingInput =
  | WorkspaceTarget
  | WorkspaceRpcClient
  | LegacyCloudClientLike
  | UnifiedRemoteClientOptionObject
  | string
  | null
  | undefined;

export interface ResolvedUnifiedRpcContext {
  isRemote: boolean;
  client: WorkspaceRpcClient | null;
  legacyClient: LegacyCloudClientLike | null;
  target: WorkspaceTarget | null;
  projectId?: string;
  repo?: string;
  hasCapability: (capability: string) => boolean;
}

function isUnifiedRpcClientInstance(value: unknown): value is WorkspaceRpcClient {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as WorkspaceRpcClient).request === "function" &&
      typeof (value as WorkspaceRpcClient).mutate === "function" &&
      "swarm" in (value as object),
  );
}

function isLegacyRpcClientLike(value: unknown): value is LegacyCloudClientLike {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as LegacyCloudClientLike).call === "function",
  );
}

function isDesktopWorkspaceTarget(value: unknown): value is WorkspaceTarget {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "local" || kind === "cloud" || kind === "machine";
}

/**
 * Parse a session, project, or GitSource key (`cloud:<org>:<ws>[:<sess>]`,
 * `machine:<machineId>[:<projectId>[:<sess>]]`, or `local:<cwd>`) into a
 * typed `WorkspaceTarget`. Returns `null` when `key` is empty.
 */
export function resolveWorkspaceTargetFromKey(
  key: string | null | undefined,
): WorkspaceTarget | null {
  const raw = key?.trim();
  if (!raw) return null;
  const baseKey = raw.includes("|") ? raw.split("|")[0]!.trim() : raw;
  const parsedCloud = parseCloudWorkspaceKey(baseKey);
  if (parsedCloud) {
    return {
      kind: "cloud",
      organizationId: parsedCloud.orgId,
      workspaceId: parsedCloud.workspaceId,
    };
  }
  const parsedMachine = parseMachineKey(baseKey);
  if (parsedMachine) {
    return {
      kind: "machine",
      machineId: parsedMachine.machineId,
      ...(parsedMachine.projectId ? { projectId: parsedMachine.projectId } : {}),
    };
  }
  if (isLocalKey(baseKey)) {
    return { kind: "local" };
  }
  return null;
}

function toRpcTarget(target: WorkspaceTarget | null): Extract<WorkspaceRpcTarget, { kind: "ssh" | "cloud" }> {
  if (target?.kind === "cloud") {
    return {
      kind: "cloud",
      organizationId: target.organizationId,
      workspaceId: target.workspaceId,
    };
  }
  if (target?.kind === "machine") {
    return {
      kind: "ssh",
      host: target.machineId,
      workspaceId: target.projectId ?? target.machineId,
    };
  }
  return {
    kind: "cloud",
    organizationId: "remote",
    workspaceId: "remote",
  };
}

/** Check whether a unified or legacy `WorkspaceRpcClient` advertises `capability`. */
export function hasUnifiedCapability(
  client: WorkspaceRpcClient | LegacyCloudClientLike | null | undefined,
  capability: string,
): boolean {
  if (!client) return false;
  if (isUnifiedRpcClientInstance(client)) {
    return client.hasCapability(capability);
  }
  if (typeof client.hasCapability === "function") {
    return client.hasCapability(capability);
  }
  const conn = client.connection;
  if (conn && conn.state === "connected" && Array.isArray(conn.capabilities)) {
    return conn.capabilities.includes(capability);
  }
  return false;
}

/**
 * Resolve a `UnifiedWorkspaceRoutingInput` (`WorkspaceTarget`, target key,
 * unified `WorkspaceRpcClient`, or legacy portable `WorkspaceRpcClient`) into
 * a ready unified `WorkspaceRpcClient` + capability check.
 */
export async function resolveUnifiedRpcClient(
  input: UnifiedWorkspaceRoutingInput,
  options?: { activation?: "connect" | "wake" },
): Promise<ResolvedUnifiedRpcContext> {
  if (!input) {
    return {
      isRemote: false,
      client: null,
      legacyClient: null,
      target: null,
      hasCapability: () => true,
    };
  }

  let target: WorkspaceTarget | null = null;
  let unifiedClient: WorkspaceRpcClient | null = null;
  let legacyClient: LegacyCloudClientLike | null = null;
  let projectId: string | undefined;
  let repo: string | undefined;

  if (typeof input === "string") {
    target = resolveWorkspaceTargetFromKey(input);
    if (input.includes("|")) {
      const repoPart = input.split("|")[1]?.trim();
      if (repoPart) repo = repoPart;
    }
  } else if (isUnifiedRpcClientInstance(input)) {
    unifiedClient = input;
  } else if (isLegacyRpcClientLike(input)) {
    legacyClient = input;
  } else if (isDesktopWorkspaceTarget(input)) {
    target = input;
  } else {
    target = input.target ?? resolveWorkspaceTargetFromKey(input.targetKey);
    if (input.projectId) projectId = input.projectId;
    if (input.repo) repo = input.repo;
    if (input.client) {
      if (isUnifiedRpcClientInstance(input.client)) {
        unifiedClient = input.client;
      } else if (isLegacyRpcClientLike(input.client)) {
        legacyClient = input.client;
      }
    }
    if (!repo && input.targetKey && input.targetKey.includes("|")) {
      const repoPart = input.targetKey.split("|")[1]?.trim();
      if (repoPart) repo = repoPart;
    }
  }

  if (target?.kind === "machine" && target.projectId && !projectId) {
    projectId = target.projectId;
  }

  const isRemote = Boolean(
    unifiedClient
      ? unifiedClient.target.kind !== "local"
      : legacyClient || (target && target.kind !== "local"),
  );

  if (!isRemote) {
    return {
      isRemote: false,
      client: unifiedClient,
      legacyClient: null,
      target,
      projectId,
      repo,
      hasCapability: () => true,
    };
  }

  if (!unifiedClient && !legacyClient && target && target.kind !== "local") {
    try {
      const conn = await workspaceConnection(target, options?.activation ?? "connect");
      legacyClient = (conn?.client as LegacyCloudClientLike | undefined) ?? null;
    } catch {
      legacyClient = null;
    }
  }

  if (!unifiedClient && legacyClient) {
    unifiedClient = createCloudViewBridge(toRpcTarget(target), legacyClient);
  }

  const activeClient = unifiedClient;
  const activeLegacy = legacyClient;
  return {
    isRemote: true,
    client: activeClient,
    legacyClient: activeLegacy,
    target,
    projectId,
    repo,
    hasCapability: (capability: string) =>
      hasUnifiedCapability(activeClient ?? activeLegacy, capability),
  };
}

/**
 * Read sticky Swarm configuration through the unified workspace RPC adapter on
 * paired SSH machines and Cloud VMs (when `swarm/1` is advertised), or via the
 * local Tauri command on local workspaces.
 */
export async function getSwarmStickyUnified<TConfig = Record<string, unknown>>(
  scopeKey: string,
  remote?: UnifiedWorkspaceRoutingInput,
): Promise<TConfig | null> {
  const key = scopeKey.trim();
  if (!key) return null;
  const ctx = await resolveUnifiedRpcClient(remote);
  if (ctx.isRemote) {
    if (!ctx.client || !ctx.hasCapability("swarm/1")) return null;
    const cfg = await ctx.client.swarm.getSticky({ scopeKey: key });
    return cfg as unknown as TConfig;
  }
  return tauriInvoke<TConfig>("swarm_get_sticky", { scopeKey: key });
}

/**
 * Persist or reset sticky Swarm configuration through the unified workspace
 * RPC adapter on paired SSH machines and Cloud VMs (when `swarm/1` is
 * advertised), or via the local Tauri command on local workspaces.
 */
export async function setSwarmStickyUnified<TConfig = Record<string, unknown>>(
  scopeKey: string,
  update: { patch?: Record<string, unknown>; reset?: boolean },
  remote?: UnifiedWorkspaceRoutingInput,
): Promise<TConfig | null> {
  const key = scopeKey.trim();
  if (!key) return null;
  const ctx = await resolveUnifiedRpcClient(remote);
  if (ctx.isRemote) {
    if (!ctx.client || !ctx.hasCapability("swarm/1")) return null;
    const cfg = update.reset
      ? await ctx.client.swarm.setSticky({ scopeKey: key, reset: true })
      : await ctx.client.swarm.setSticky({
          scopeKey: key,
          config: (update.patch ?? {}) as Record<string, unknown>,
        });
    return cfg as unknown as TConfig;
  }
  return update.reset
    ? tauriInvoke<TConfig>("swarm_set_sticky", { scopeKey: key, reset: true })
    : tauriInvoke<TConfig>("swarm_set_sticky", { scopeKey: key, patch: update.patch ?? {} });
}
