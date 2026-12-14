/**
 * Data hook and pure helpers for PRO-629 Session & Worktree Lifecycle:
 * `sessions.rename`, `sessions.setStatus`, `sessions.setArchived`,
 * `sessions.deletePreflight`, `sessions.delete`, `session.renameTab`,
 * `session.reopenTab`, and `session.addTab`.
 *
 * Strictly gated on both Driver scope (`canDrive`) and host capability
 * (`sync.capabilities.sessionLifecycle === 1`).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ManualStatus } from "@terminalx/portable/manualStatus";
import type {
  AddTabInput,
  DeviceScope,
  HostApi,
  SessionArchivedResult,
  SessionDeletePreflight,
  SessionDeletePreflightResult,
  SessionDeleteResult,
  SessionRenameResult,
  SessionStatusResult,
  TabLifecycleResult,
  TabRenameResult,
} from "./host-api";

export const LIFECYCLE_UNAVAILABLE_MESSAGE = "Update TerminalX on this computer to manage sessions and tabs from your phone.";
export const LIFECYCLE_FORBIDDEN_MESSAGE = "This paired device is view-only and cannot modify sessions or tabs.";

export interface DeleteSafetySummary {
  requiresConfirmDirty: boolean;
  hasOpenPr: boolean;
  warnings: string[];
}

/**
 * Mirrors Rust `sessions.delete`: deleting a session with dirty files or
 * unpushed commits in its worktree requires `confirmDirty: true`. The workspace is kept.
 */
export function requiresDirtyDeleteConfirmation(preflight: SessionDeletePreflight): boolean {
  return preflight.isWorktree && (preflight.dirtyFiles > 0 || preflight.unpushedCommits > 0);
}

/** Human-readable safety summary derived from `sessions.deletePreflight`. */
export function deleteSafetySummary(preflight: SessionDeletePreflight): DeleteSafetySummary {
  const warnings: string[] = [];
  if (preflight.isWorktree && preflight.dirtyFiles > 0) {
    warnings.push(`${preflight.dirtyFiles} uncommitted ${preflight.dirtyFiles === 1 ? "file" : "files"} in worktree`);
  }
  if (preflight.isWorktree && preflight.unpushedCommits > 0) {
    warnings.push(`${preflight.unpushedCommits} unpushed ${preflight.unpushedCommits === 1 ? "commit" : "commits"}`);
  }
  const hasOpenPr = typeof preflight.openPrUrl === "string" && preflight.openPrUrl.trim().length > 0;
  if (hasOpenPr) {
    warnings.push("Linked pull request is still open");
  }
  return {
    requiresConfirmDirty: requiresDirtyDeleteConfirmation(preflight),
    hasOpenPr,
    warnings,
  };
}

export interface UseSessionLifecycleOptions {
  /** Optional known device scope override (avoids extra `status.get` when already known). */
  deviceScope?: DeviceScope | null;
  /** Optional callback invoked after any successful session/tab mutation to refresh summaries. */
  onChanged?: () => void;
}

export interface SessionLifecycleController {
  /** True when the connected host advertises `sync.capabilities.sessionLifecycle === 1`. */
  supported: boolean;
  /** True when the paired phone has Driver authority. */
  canDrive: boolean;
  /** True when both `supported` and `canDrive` hold (safe to show/enable lifecycle actions). */
  canMutate: boolean;
  /** True while capability & scope checks are still loading. */
  checking: boolean;
  /** True while any lifecycle mutation or preflight request is in flight. */
  busy: boolean;
  /** Last error message from a lifecycle operation, if any. */
  error: string | null;
  clearError(): void;
  rename(sessionId: string, title: string): Promise<SessionRenameResult>;
  setStatus(sessionId: string, manualStatus: ManualStatus | null): Promise<SessionStatusResult>;
  setArchived(sessionId: string, archived: boolean): Promise<SessionArchivedResult>;
  deletePreflight(sessionId: string): Promise<SessionDeletePreflightResult>;
  deleteSession(sessionId: string, options?: { confirmDirty?: boolean }): Promise<SessionDeleteResult>;
  renameTab(sessionId: string, tabId: string, title: string | null): Promise<TabRenameResult>;
  reopenTab(sessionId: string, tabId?: string | null): Promise<TabLifecycleResult>;
  addTab(sessionId: string, input: AddTabInput): Promise<TabLifecycleResult>;
}

/**
 * Capability-gated (`sessionLifecycle: 1`) and Driver-gated controller for PRO-629
 * session and tab lifecycle actions.
 */
export function useSessionLifecycle(
  api: HostApi | null | undefined,
  options: UseSessionLifecycleOptions = {},
): SessionLifecycleController {
  const { deviceScope, onChanged } = options;
  const [supported, setSupported] = useState(false);
  const [resolvedCanDrive, setResolvedCanDrive] = useState<boolean>(deviceScope === "driver");
  const [checking, setChecking] = useState<boolean>(!!api);
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [checkedApi, setCheckedApi] = useState<HostApi | null>(null);

  const canDrive = deviceScope !== undefined ? deviceScope === "driver" : resolvedCanDrive;
  const canMutate = !!api && checkedApi === api && !checking && supported && canDrive;
  const current = useRef({ api, supported, canDrive, checking, checkedApi });
  current.current = { api, supported, canDrive, checking, checkedApi };

  useEffect(() => {
    if (!api) {
      setSupported(false);
      setResolvedCanDrive(false);
      setChecking(false);
      return;
    }
    let cancelled = false;
    const refresh = async () => {
      setChecking(true);
      try {
        const [hasLifecycle, drive] = await Promise.all([
          api.hasSessionLifecycle().catch(() => false),
          deviceScope !== undefined ? Promise.resolve(deviceScope === "driver") : api.canDrive().catch(() => false),
        ]);
        if (cancelled) return;
        setSupported(hasLifecycle);
        setResolvedCanDrive(drive);
        setCheckedApi(api);
      } finally {
        if (!cancelled) setChecking(false);
      }
    };
    void refresh();
    const unsub = api.onFeaturesChanged(() => {
      void refresh();
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [api, deviceScope]);

  const checkGate = useCallback((): { ok: true } | { ok: false; message: string; code: string } => {
    const now = current.current;
    if (!api || now.api !== api || now.checkedApi !== api || now.checking || !now.supported) {
      return { ok: false, message: LIFECYCLE_UNAVAILABLE_MESSAGE, code: "unavailable" };
    }
    if (!now.canDrive) {
      return { ok: false, message: LIFECYCLE_FORBIDDEN_MESSAGE, code: "forbidden" };
    }
    return { ok: true };
  }, [api]);

  const runMutation = useCallback(
    async <T extends { done: boolean; message?: string }>(fn: (host: HostApi) => Promise<T>): Promise<T> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return { done: false, message: gate.message, code: gate.code } as unknown as T;
      }
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const result = await fn(api!);
        if (current.current.api !== api) return result;
        if (result.done) {
          onChanged?.();
        } else if (result.message) {
          setError(result.message);
        }
        return result;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "The operation could not be completed.";
        if (current.current.api === api) setError(message);
        return { done: false, message } as unknown as T;
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, checkGate, onChanged],
  );

  const rename = useCallback(
    (sessionId: string, title: string) => runMutation((host) => host.renameSession(sessionId, title)),
    [runMutation],
  );

  const setStatus = useCallback(
    (sessionId: string, manualStatus: ManualStatus | null) =>
      runMutation((host) => host.setSessionStatus(sessionId, manualStatus)),
    [runMutation],
  );

  const setArchived = useCallback(
    (sessionId: string, archived: boolean) => runMutation((host) => host.setSessionArchived(sessionId, archived)),
    [runMutation],
  );

  const deletePreflight = useCallback(
    async (sessionId: string): Promise<SessionDeletePreflightResult> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return { ok: false, message: gate.message, code: gate.code };
      }
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const result = await api!.deleteSessionPreflight(sessionId);
        if (current.current.api === api && !result.ok) setError(result.message);
        return result;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not check worktree safety before delete.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, checkGate],
  );

  const deleteSession = useCallback(
    (sessionId: string, deleteOptions?: { confirmDirty?: boolean }) =>
      runMutation((host) => host.deleteSession(sessionId, deleteOptions)),
    [runMutation],
  );

  const renameTab = useCallback(
    (sessionId: string, tabId: string, title: string | null) =>
      runMutation((host) => host.renameTab(sessionId, tabId, title)),
    [runMutation],
  );

  const reopenTab = useCallback(
    (sessionId: string, tabId?: string | null) => runMutation((host) => host.reopenTab(sessionId, tabId)),
    [runMutation],
  );

  const addTab = useCallback(
    (sessionId: string, input: AddTabInput) => runMutation((host) => host.addTab(sessionId, input)),
    [runMutation],
  );

  const clearError = useCallback(() => setError(null), []);

  return {
    supported,
    canDrive,
    canMutate,
    checking,
    busy: pendingCount > 0,
    error,
    clearError,
    rename,
    setStatus,
    setArchived,
    deletePreflight,
    deleteSession,
    renameTab,
    reopenTab,
    addTab,
  };
}
