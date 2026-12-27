import { useCallback, useEffect, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  hasTauriMcpGatewayRuntime,
  isPendingMcpAdditionList,
  mcpGateway,
  type PendingMcpAdditionView,
} from "@/lib/mcpGateway";
import { McpGatewayApprovalModal } from "./McpGatewayApprovalModal";

const FOCUS_REFRESH_COOLDOWN_MS = 2_000;
const TAURI_PENDING_ADDITION_EVENT = "mcp_gateway_pending_addition";
const DOM_REFRESH_EVENT = "terminalx:mcp-gateway-refresh";

interface ApprovalStoreState {
  queue: PendingMcpAdditionView[];
  gatewayHostLabel: string;
}

let state: ApprovalStoreState = {
  queue: [],
  gatewayHostLabel: "127.0.0.1",
};
let hostMountCount = 0;
let inFlightRefresh: Promise<PendingMcpAdditionView[]> | null = null;
let lastAutoRefreshAt = 0;

const storeListeners = new Set<() => void>();
const updateListeners = new Set<() => void>();

function emitStore() {
  for (const listener of [...storeListeners]) {
    listener();
  }
}

function emitUpdates() {
  for (const listener of [...updateListeners]) {
    listener();
  }
}

function subscribeStore(listener: () => void): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

function getSnapshot(): ApprovalStoreState {
  return state;
}

function setState(next: ApprovalStoreState) {
  state = next;
  emitStore();
}

function isPendingAdditionView(value: unknown): value is PendingMcpAdditionView {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PendingMcpAdditionView>;
  return (
    typeof candidate.approvalId === "string" &&
    typeof candidate.name === "string" &&
    typeof candidate.transportKind === "string" &&
    typeof candidate.target === "string"
  );
}

/**
 * Open or focus a specific pending MCP gateway addition in the global approval
 * modal (for example from Settings → MCP servers → Review).
 */
export function openMcpGatewayApproval(
  proposal: PendingMcpAdditionView,
  gatewayHostLabel?: string,
): void {
  const rest = state.queue.filter((item) => item.approvalId !== proposal.approvalId);
  setState({
    queue: [proposal, ...rest],
    gatewayHostLabel: gatewayHostLabel || state.gatewayHostLabel,
  });
}

/** Remove an already-resolved addition from the pending approval queue. */
export function removeMcpGatewayApproval(approvalId: string): void {
  const nextQueue = state.queue.filter((item) => item.approvalId !== approvalId);
  if (nextQueue.length === state.queue.length) return;
  setState({
    ...state,
    queue: nextQueue,
  });
}

/**
 * Sync the pending approval queue from the backend `mcp_gateway_list_pending_additions`
 * command. Coalesces concurrent refreshes.
 */
export function refreshPendingMcpGatewayAdditions(): Promise<PendingMcpAdditionView[]> {
  if (inFlightRefresh) return inFlightRefresh;
  inFlightRefresh = mcpGateway
    .listPendingAdditions()
    .then((result) => {
      const pending = isPendingMcpAdditionList(result)
        ? result.filter((item) => item.status === "pending")
        : [];
      setState({
        ...state,
        queue: pending,
      });
      return pending;
    })
    .catch(() => state.queue)
    .finally(() => {
      inFlightRefresh = null;
    });
  return inFlightRefresh;
}

/** Subscribe to notifications whenever an MCP gateway approval is resolved. */
export function subscribeMcpGatewayApprovalUpdates(listener: () => void): () => void {
  updateListeners.add(listener);
  return () => {
    updateListeners.delete(listener);
  };
}

/** Notify subscribers (such as Settings) that gateway approval state changed. */
export function notifyMcpGatewayApprovalResolved(): void {
  emitUpdates();
}

/** Whether a global `<McpGatewayApprovalHost />` is currently mounted. */
export function hasMcpGatewayApprovalHost(): boolean {
  return hostMountCount > 0;
}

/** Reset internal state between unit tests. */
export function resetMcpGatewayApprovalStoreForTests(): void {
  state = { queue: [], gatewayHostLabel: "127.0.0.1" };
  inFlightRefresh = null;
  lastAutoRefreshAt = 0;
  emitStore();
}

export interface McpGatewayApprovalHostProps {
  /** Override Tauri runtime detection in unit tests. */
  enableRuntimeListeners?: boolean;
}

/**
 * Lightweight global host mounted once in `App.tsx`.
 *
 * Listens for Tauri `mcp_gateway_pending_addition` events and window focus /
 * visibility changes (throttled, zero idle polling) to surface pending MCP
 * server additions in the anti-clickjacking approval modal.
 */
export function McpGatewayApprovalHost({
  enableRuntimeListeners,
}: McpGatewayApprovalHostProps = {}) {
  const snapshot = useSyncExternalStore(subscribeStore, getSnapshot, getSnapshot);
  const runtimeEnabled = enableRuntimeListeners ?? hasTauriMcpGatewayRuntime();

  useEffect(() => {
    hostMountCount += 1;
    return () => {
      hostMountCount = Math.max(0, hostMountCount - 1);
    };
  }, []);

  useEffect(() => {
    if (!runtimeEnabled) return;
    let active = true;

    const triggerRefresh = (force = false) => {
      if (!active) return;
      const now = Date.now();
      if (!force && now - lastAutoRefreshAt < FOCUS_REFRESH_COOLDOWN_MS) return;
      lastAutoRefreshAt = now;
      void refreshPendingMcpGatewayAdditions();
    };

    triggerRefresh(true);

    const onFocus = () => triggerRefresh(false);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        triggerRefresh(false);
      }
    };
    const onCustomRefresh = () => triggerRefresh(true);

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener(DOM_REFRESH_EVENT, onCustomRefresh);

    let unlistenPromise: Promise<() => void> | null = null;
    try {
      unlistenPromise = listen<unknown>(TAURI_PENDING_ADDITION_EVENT, (event) => {
        if (!active) return;
        if (isPendingAdditionView(event.payload) && event.payload.status === "pending") {
          openMcpGatewayApproval(event.payload);
        } else {
          triggerRefresh(true);
        }
      });
    } catch {
      // Ignore when event bridge is unavailable outside desktop runtime.
    }

    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener(DOM_REFRESH_EVENT, onCustomRefresh);
      if (unlistenPromise) {
        void unlistenPromise.then((stop) => stop()).catch(() => {});
      }
    };
  }, [runtimeEnabled]);

  const handleResolved = useCallback((resolved: PendingMcpAdditionView) => {
    removeMcpGatewayApproval(resolved.approvalId);
    notifyMcpGatewayApprovalResolved();
  }, []);

  const handleStaleProposal = useCallback((approvalId: string) => {
    removeMcpGatewayApproval(approvalId);
    notifyMcpGatewayApprovalResolved();
    void refreshPendingMcpGatewayAdditions();
  }, []);

  const activeProposal = snapshot.queue[0] ?? null;
  if (!activeProposal) return null;

  return (
    <McpGatewayApprovalModal
      open
      proposal={activeProposal}
      gatewayHostLabel={snapshot.gatewayHostLabel}
      pendingCount={snapshot.queue.length}
      onResolved={handleResolved}
      onStaleProposal={handleStaleProposal}
    />
  );
}
