/**
 * PRO-637: Data hooks and pure helpers for SSH Fleet (`sshFleet.list`) and
 * Host-to-Host Workspace Transfers (`transfer.targets`, `transfer.status`,
 * `transfer.start`, `transfer.cancel`).
 *
 * Transfers always execute host-to-host on the paired computer; raw git bundles
 * NEVER stream through the phone.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DeviceScope,
  HostApi,
  RpcMutationResult,
  SshDiscoveredHost,
  SshFleetListResult,
  SshFleetMachine,
  SshFleetTunnel,
  TransferCancelResult,
  TransferJobState,
  TransferJobStatus,
  TransferStartParams,
  TransferStartResult,
  TransferTarget,
  TransferTargetsResult,
} from "./host-api";

export const TRANSFER_FLEET_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer to view SSH Fleet and transfer workspaces from your phone.";
export const TRANSFER_FLEET_FORBIDDEN_MESSAGE =
  "This paired device is view-only and cannot start or cancel workspace transfers.";

const DEFAULT_TRANSFER_POLL_MS = 1_500;

export function isTransferTerminal(state: TransferJobState): boolean {
  return state === "completed" || state === "cancelled" || state === "failed";
}

export function isTransferActive(state: TransferJobState): boolean {
  return state === "queued" || state === "packing" || state === "transferring" || state === "applying";
}

/** Human-readable byte progress formatter (e.g., "1.4 MB"). */
export function formatTransferBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export interface PartitionedSshFleet {
  online: SshFleetMachine[];
  offline: SshFleetMachine[];
  activeTunnels: SshFleetTunnel[];
  discovered: SshDiscoveredHost[];
}

/**
 * Partition an SSH Fleet listing into reachable/online paired machines,
 * offline/stale machines, healthy/alive tunnels, and discovered SSH config hosts.
 */
export function partitionFleetMachines(fleet: SshFleetListResult | null): PartitionedSshFleet {
  if (!fleet) {
    return { online: [], offline: [], activeTunnels: [], discovered: [] };
  }
  const online: SshFleetMachine[] = [];
  const offline: SshFleetMachine[] = [];
  for (const machine of fleet.pairedMachines) {
    if (machine.tunnelHealthy || machine.tunnelActive || machine.lastRoute !== null) {
      online.push(machine);
    } else {
      offline.push(machine);
    }
  }
  const activeTunnels = fleet.tunnels.filter((t) => t.alive);
  return {
    online,
    offline,
    activeTunnels,
    discovered: fleet.discoveredHosts,
  };
}

export interface UseSshFleetOptions {
  includeDiscovered?: boolean;
  enabled?: boolean;
}

export interface SshFleetController {
  supported: boolean;
  checking: boolean;
  loading: boolean;
  error: string | null;
  fleet: SshFleetListResult | null;
  onlineMachines: SshFleetMachine[];
  offlineMachines: SshFleetMachine[];
  activeTunnels: SshFleetTunnel[];
  discoveredHosts: SshDiscoveredHost[];
  refresh(): Promise<void>;
}

/**
 * Capability-gated (`multiMachineTransfer: 1`) SSH Fleet listing hook.
 */
export function useSshFleet(
  api: HostApi | null | undefined,
  options: UseSshFleetOptions = {},
): SshFleetController {
  const { includeDiscovered = true, enabled = true } = options;
  const [supported, setSupported] = useState(false);
  const [checking, setChecking] = useState<boolean>(Boolean(api && enabled));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fleet, setFleet] = useState<SshFleetListResult | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    if (!api || !enabled) {
      setSupported(false);
      setChecking(false);
      return;
    }
    let cancelled = false;
    const check = async () => {
      setChecking(true);
      try {
        const hasTransfer = await api.hasMultiMachineTransfer().catch(() => false);
        if (!cancelled) setSupported(hasTransfer);
      } finally {
        if (!cancelled) setChecking(false);
      }
    };
    void check();
    const unsub = api.onFeaturesChanged(() => { void check(); });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [api, enabled]);

  const refresh = useCallback(async () => {
    if (!api || !supported || !enabled) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.sshFleetList({ includeDiscovered });
      if (seq !== seqRef.current) return;
      setFleet(res);
    } catch (cause: unknown) {
      if (seq !== seqRef.current) return;
      setError(cause instanceof Error ? cause.message : "Could not load SSH Fleet.");
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [api, supported, enabled, includeDiscovered]);

  useEffect(() => {
    if (supported && enabled) {
      void refresh();
    }
  }, [supported, enabled, refresh]);

  const partitioned = useMemo(() => partitionFleetMachines(fleet), [fleet]);

  return {
    supported,
    checking,
    loading,
    error,
    fleet,
    onlineMachines: partitioned.online,
    offlineMachines: partitioned.offline,
    activeTunnels: partitioned.activeTunnels,
    discoveredHosts: partitioned.discovered,
    refresh,
  };
}

export interface UseWorkspaceTransferOptions {
  deviceScope?: DeviceScope | null;
  /** Poll interval while a transfer is active (default 1500ms; 0 disables auto-polling). */
  pollIntervalMs?: number;
  enabled?: boolean;
}

export interface WorkspaceTransferController {
  supported: boolean;
  canDrive: boolean;
  canMutate: boolean;
  checking: boolean;
  loading: boolean;
  busy: boolean;
  error: string | null;
  targetsInfo: TransferTargetsResult | null;
  targets: TransferTarget[];
  availableTargets: TransferTarget[];
  activeTransfer: TransferJobStatus | null;
  transfers: TransferJobStatus[];
  clearError(): void;
  refreshTargets(): Promise<void>;
  refreshStatus(transferId?: string): Promise<TransferJobStatus | null>;
  startTransfer(params: Omit<TransferStartParams, "sessionId">): Promise<RpcMutationResult<TransferStartResult>>;
  cancelTransfer(transferId?: string): Promise<RpcMutationResult<TransferCancelResult>>;
}

/**
 * Capability-gated (`multiMachineTransfer: 1`) and Driver-gated controller for
 * workspace transfer target discovery, host-to-host execution, progress polling, and cancellation.
 */
export function useWorkspaceTransfer(
  api: HostApi | null | undefined,
  sessionId: string | null | undefined,
  options: UseWorkspaceTransferOptions = {},
): WorkspaceTransferController {
  const { deviceScope, pollIntervalMs = DEFAULT_TRANSFER_POLL_MS, enabled = true } = options;
  const [supported, setSupported] = useState(false);
  const [resolvedCanDrive, setResolvedCanDrive] = useState<boolean>(deviceScope === "driver");
  const [checking, setChecking] = useState<boolean>(Boolean(api && enabled));
  const [loading, setLoading] = useState(false);
  const [pendingOps, setPendingOps] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [targetsInfo, setTargetsInfo] = useState<TransferTargetsResult | null>(null);
  const [activeTransfer, setActiveTransfer] = useState<TransferJobStatus | null>(null);
  const [transfers, setTransfers] = useState<TransferJobStatus[]>([]);
  const seqRef = useRef(0);

  const canDrive = deviceScope !== undefined ? deviceScope === "driver" : resolvedCanDrive;
  const canMutate = supported && canDrive;

  useEffect(() => {
    if (!api || !enabled) {
      setSupported(false);
      setResolvedCanDrive(false);
      setChecking(false);
      return;
    }
    let cancelled = false;
    const check = async () => {
      setChecking(true);
      try {
        const [hasTransfer, drive] = await Promise.all([
          api.hasMultiMachineTransfer().catch(() => false),
          deviceScope !== undefined ? Promise.resolve(deviceScope === "driver") : api.canDrive().catch(() => false),
        ]);
        if (cancelled) return;
        setSupported(hasTransfer);
        setResolvedCanDrive(drive);
      } finally {
        if (!cancelled) setChecking(false);
      }
    };
    void check();
    const unsub = api.onFeaturesChanged(() => { void check(); });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [api, deviceScope, enabled]);

  const refreshTargets = useCallback(async () => {
    if (!api || !supported || !enabled) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [targetsRes, statusRes] = await Promise.all([
        api.transferTargets({ sessionId: sessionId ?? undefined }),
        api.transferStatus({ sessionId: sessionId ?? undefined }),
      ]);
      if (seq !== seqRef.current) return;
      setTargetsInfo(targetsRes);
      setTransfers(statusRes.transfers);
      setActiveTransfer(
        statusRes.transfer ?? statusRes.transfers.find((t) => isTransferActive(t.state)) ?? null,
      );
    } catch (cause: unknown) {
      if (seq !== seqRef.current) return;
      setError(cause instanceof Error ? cause.message : "Could not load transfer targets.");
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [api, supported, enabled, sessionId]);

  const refreshStatus = useCallback(
    async (transferId?: string): Promise<TransferJobStatus | null> => {
      if (!api || !supported || !enabled) return null;
      try {
        const res = await api.transferStatus({
          transferId: transferId ?? activeTransfer?.transferId,
          sessionId: sessionId ?? undefined,
        });
        setTransfers(res.transfers);
        const next = res.transfer ?? res.transfers.find((t) => isTransferActive(t.state)) ?? null;
        setActiveTransfer(next);
        return next;
      } catch (cause: unknown) {
        setError(cause instanceof Error ? cause.message : "Could not check transfer progress.");
        return null;
      }
    },
    [api, supported, enabled, activeTransfer?.transferId, sessionId],
  );

  useEffect(() => {
    if (supported && enabled) {
      void refreshTargets();
    }
  }, [supported, enabled, refreshTargets]);

  // Poll automatically while an active transfer is running.
  const activeTransferId = activeTransfer && isTransferActive(activeTransfer.state)
    ? activeTransfer.transferId
    : null;

  useEffect(() => {
    if (!activeTransferId || !supported || !enabled || pollIntervalMs <= 0) return;
    const timer = setInterval(() => {
      void refreshStatus(activeTransferId);
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [activeTransferId, supported, enabled, pollIntervalMs, refreshStatus]);

  const checkGate = useCallback((): { ok: true } | { ok: false; message: string; code: string } => {
    if (!api || !supported) {
      return { ok: false, message: TRANSFER_FLEET_UNAVAILABLE_MESSAGE, code: "unavailable" };
    }
    if (!canDrive) {
      return { ok: false, message: TRANSFER_FLEET_FORBIDDEN_MESSAGE, code: "forbidden" };
    }
    return { ok: true };
  }, [api, supported, canDrive]);

  const startTransfer = useCallback(
    async (
      params: Omit<TransferStartParams, "sessionId">,
    ): Promise<RpcMutationResult<TransferStartResult>> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return gate;
      }
      if (!sessionId) {
        const message = "Select a session to transfer.";
        setError(message);
        return { ok: false, message, code: "invalid_params" };
      }
      setPendingOps((n) => n + 1);
      setError(null);
      try {
        const res = await api!.transferStart({ ...params, sessionId });
        if (res.ok) {
          setActiveTransfer(res.value.transfer);
          setTransfers((prev) => [
            res.value.transfer,
            ...prev.filter((t) => t.transferId !== res.value.transfer.transferId),
          ]);
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Could not start transfer.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingOps((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, checkGate],
  );

  const cancelTransfer = useCallback(
    async (transferId?: string): Promise<RpcMutationResult<TransferCancelResult>> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return gate;
      }
      const targetTransferId = transferId ?? activeTransfer?.transferId;
      if (!targetTransferId) {
        return { ok: false, message: "No active transfer to cancel.", code: "invalid_params" };
      }
      setPendingOps((n) => n + 1);
      setError(null);
      try {
        const res = await api!.transferCancel({ transferId: targetTransferId });
        if (res.ok) {
          if (res.value.transfer) {
            setActiveTransfer(res.value.transfer);
            setTransfers((prev) =>
              prev.map((t) => (t.transferId === res.value.transfer!.transferId ? res.value.transfer! : t)),
            );
          }
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Could not cancel transfer.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingOps((n) => Math.max(0, n - 1));
      }
    },
    [api, activeTransfer?.transferId, checkGate],
  );

  const targets = useMemo(() => targetsInfo?.targets ?? [], [targetsInfo]);
  const availableTargets = useMemo(() => targets.filter((t) => t.available), [targets]);
  const clearError = useCallback(() => setError(null), []);

  return {
    supported,
    canDrive,
    canMutate,
    checking,
    loading,
    busy: pendingOps > 0,
    error,
    targetsInfo,
    targets,
    availableTargets,
    activeTransfer,
    transfers,
    clearError,
    refreshTargets,
    refreshStatus,
    startTransfer,
    cancelTransfer,
  };
}
