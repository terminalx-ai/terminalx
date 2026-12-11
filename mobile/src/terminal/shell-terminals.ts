/**
 * Data hook and helpers for PRO-633 Standalone Shell Terminals:
 * `pty.list`, `pty.spawn`, `pty.resize`, `pty.rename`, and `pty.kill`.
 *
 * Strictly capability-gated on `sync.capabilities.shellTerminals === 1` and
 * Driver-gated for mutations. All dimensions are clamped to `20..300 × 5..120`.
 */
import { useCallback, useEffect, useState } from "react";
import type {
  ControlResult,
  DeviceScope,
  HostApi,
  RenameShellTerminalResult,
  ResizeShellTerminalResult,
  ShellTerminalTab,
  SpawnShellTerminalInput,
  SpawnShellTerminalResult,
} from "../data/host-api";
import { clampTerminalSize } from "./viewport-resize";

export const SHELL_TERMINALS_UNAVAILABLE_MESSAGE = "Update TerminalX on this computer to manage shell terminals from your phone.";
export const SHELL_TERMINALS_FORBIDDEN_MESSAGE = "This paired device is view-only and cannot spawn, resize, rename, or kill shell terminals.";

/** Compact status label for a standalone shell tab badge (`33.01`). */
export function shellTabStatusLabel(tab: Pick<ShellTerminalTab, "running" | "exitCode">): string {
  if (tab.running) return "Running";
  if (typeof tab.exitCode === "number") return `Exited (${tab.exitCode})`;
  return "Exited";
}

export interface ResizePermissionInput {
  /** True for standalone shell tabs (`pty.spawn`), false for shared agent PTY tabs. */
  isStandaloneShell: boolean;
  /** True when host advertises `sync.capabilities.shellTerminals === 1`. */
  supported: boolean;
  /** True when the paired device holds Driver scope. */
  canDrive: boolean;
  /** True when the phone currently holds the `steerLease` on a shared agent PTY. */
  hasSteerLease?: boolean;
  /** True when the user explicitly opted into resizing a shared agent PTY (`allowSharedResize`). */
  allowSharedResize?: boolean;
}

/**
 * Mirrors Rust `pty.resize` authorization rules:
 * - Requires `shellTerminals: 1` and Driver scope.
 * - Standalone shell tabs are always resizable by a Driver.
 * - Shared agent PTY tabs require either holding `steerLease` or explicit `allowSharedResize`.
 */
export function canResizeTerminalTab(input: ResizePermissionInput): boolean {
  if (!input.supported || !input.canDrive) return false;
  if (input.isStandaloneShell) return true;
  return input.hasSteerLease === true || input.allowSharedResize === true;
}

export interface UseShellTerminalsOptions {
  /** Optional known device scope override. */
  deviceScope?: DeviceScope | null;
  /** Automatically fetch `pty.list` on mount/session change (default `true`). */
  autoLoad?: boolean;
}

export interface ShellTerminalsController {
  /** True when the host advertises `sync.capabilities.shellTerminals === 1`. */
  supported: boolean;
  /** True when this phone has Driver scope. */
  canDrive: boolean;
  /** True when `supported && canDrive` (can spawn, resize, rename, kill). */
  canManage: boolean;
  tabs: ShellTerminalTab[];
  loading: boolean;
  busy: boolean;
  error: string | null;
  clearError(): void;
  refresh(): Promise<ShellTerminalTab[]>;
  spawn(input?: SpawnShellTerminalInput): Promise<SpawnShellTerminalResult>;
  resize(
    tabId: string,
    cols: number,
    rows: number,
    options?: { allowSharedResize?: boolean },
  ): Promise<ResizeShellTerminalResult>;
  rename(tabId: string, title: string): Promise<RenameShellTerminalResult>;
  kill(tabId: string): Promise<ControlResult>;
}

export function useShellTerminals(
  api: HostApi | null | undefined,
  sessionId: string | null,
  options: UseShellTerminalsOptions = {},
): ShellTerminalsController {
  const { deviceScope, autoLoad = true } = options;
  const [supported, setSupported] = useState(false);
  const [resolvedCanDrive, setResolvedCanDrive] = useState<boolean>(deviceScope === "driver");
  const [tabs, setTabs] = useState<ShellTerminalTab[]>([]);
  const [loading, setLoading] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const canDrive = deviceScope !== undefined ? deviceScope === "driver" : resolvedCanDrive;
  const canManage = supported && canDrive;

  useEffect(() => {
    if (!api) {
      setSupported(false);
      setResolvedCanDrive(false);
      return;
    }
    let cancelled = false;
    const check = async () => {
      const [hasShell, drive] = await Promise.all([
        api.hasShellTerminals().catch(() => false),
        deviceScope !== undefined ? Promise.resolve(deviceScope === "driver") : api.canDrive().catch(() => false),
      ]);
      if (cancelled) return;
      setSupported(hasShell);
      setResolvedCanDrive(drive);
    };
    void check();
    const unsub = api.onFeaturesChanged(() => {
      void check();
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [api, deviceScope]);

  const refresh = useCallback(async (): Promise<ShellTerminalTab[]> => {
    if (!api || !supported || !sessionId) {
      setTabs([]);
      return [];
    }
    setLoading(true);
    try {
      const list = await api.listShellTerminals(sessionId);
      setTabs(list);
      setError(null);
      return list;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load shell terminals.");
      return [];
    } finally {
      setLoading(false);
    }
  }, [api, supported, sessionId]);

  useEffect(() => {
    if (autoLoad && supported && sessionId) {
      void refresh();
    } else if (!supported || !sessionId) {
      setTabs([]);
    }
  }, [autoLoad, supported, sessionId, refresh]);

  const checkDriverGate = useCallback((): { ok: true } | { ok: false; message: string; code: string } => {
    if (!api || !supported || !sessionId) {
      return { ok: false, message: SHELL_TERMINALS_UNAVAILABLE_MESSAGE, code: "unavailable" };
    }
    if (!canDrive) {
      return { ok: false, message: SHELL_TERMINALS_FORBIDDEN_MESSAGE, code: "forbidden" };
    }
    return { ok: true };
  }, [api, supported, canDrive, sessionId]);

  const spawn = useCallback(
    async (input: SpawnShellTerminalInput = {}): Promise<SpawnShellTerminalResult> => {
      const gate = checkDriverGate();
      if (!gate.ok) {
        setError(gate.message);
        return { done: false, message: gate.message, code: gate.code };
      }
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const clamped = input.cols !== undefined || input.rows !== undefined
          ? clampTerminalSize({ cols: input.cols, rows: input.rows })
          : null;
        const payload: SpawnShellTerminalInput = {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(clamped ? { cols: clamped.cols, rows: clamped.rows } : {}),
        };
        const res = await api!.spawnShellTerminal(sessionId!, payload);
        if (res.done) {
          setTabs((prev) => [...prev.filter((t) => t.tabId !== res.tab.tabId), res.tab]);
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not spawn shell terminal.";
        setError(message);
        return { done: false, message };
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, checkDriverGate],
  );

  const resize = useCallback(
    async (
      tabId: string,
      cols: number,
      rows: number,
      resizeOptions?: { allowSharedResize?: boolean },
    ): Promise<ResizeShellTerminalResult> => {
      const gate = checkDriverGate();
      if (!gate.ok) {
        setError(gate.message);
        return { done: false, message: gate.message, code: gate.code };
      }
      const clamped = clampTerminalSize({ cols, rows });
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const res = await api!.resizeShellTerminal(sessionId!, tabId, clamped.cols, clamped.rows, resizeOptions);
        if (res.done) {
          setTabs((prev) =>
            prev.map((tab) => (tab.tabId === res.tabId ? { ...tab, cols: res.cols, rows: res.rows } : tab)),
          );
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not resize terminal.";
        setError(message);
        return { done: false, message };
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, checkDriverGate],
  );

  const rename = useCallback(
    async (tabId: string, title: string): Promise<RenameShellTerminalResult> => {
      const gate = checkDriverGate();
      if (!gate.ok) {
        setError(gate.message);
        return { done: false, message: gate.message, code: gate.code };
      }
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const res = await api!.renameShellTerminal(sessionId!, tabId, title);
        if (res.done) {
          setTabs((prev) => prev.map((tab) => (tab.tabId === res.tabId ? { ...tab, title: res.title } : tab)));
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not rename shell terminal.";
        setError(message);
        return { done: false, message };
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, checkDriverGate],
  );

  const kill = useCallback(
    async (tabId: string): Promise<ControlResult> => {
      const gate = checkDriverGate();
      if (!gate.ok) {
        setError(gate.message);
        return { done: false, message: gate.message, code: gate.code };
      }
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const res = await api!.killShellTerminal(sessionId!, tabId);
        if (res.done) {
          setTabs((prev) => prev.filter((tab) => tab.tabId !== tabId));
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not close shell terminal.";
        setError(message);
        return { done: false, message };
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, checkDriverGate],
  );

  const clearError = useCallback(() => setError(null), []);

  return {
    supported,
    canDrive,
    canManage,
    tabs,
    loading,
    busy: pendingCount > 0,
    error,
    clearError,
    refresh,
    spawn,
    resize,
    rename,
    kill,
  };
}
