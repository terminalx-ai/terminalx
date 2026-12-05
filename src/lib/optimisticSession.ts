import type { FileInput, ImageInput } from "@/lib/api";
import type { SessionEntry } from "@/types/session";

export const OPTIMISTIC_SESSION_PREFIX = "optimistic:";
export const OPTIMISTIC_TAB_PREFIX = "optimistic-tab:";

let sequence = 0;

function nextSuffix(): string {
  sequence += 1;
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `${sequence}-${crypto.randomUUID()}`;
    }
  } catch {
    // Fall back to monotonic timestamp suffix in restricted environments.
  }
  return `${sequence}-${Date.now().toString(36)}`;
}

export function createOptimisticSessionId(): string {
  return `${OPTIMISTIC_SESSION_PREFIX}${nextSuffix()}`;
}

export function createOptimisticTabId(): string {
  return `${OPTIMISTIC_TAB_PREFIX}${nextSuffix()}`;
}

export function isOptimisticSessionId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(OPTIMISTIC_SESSION_PREFIX);
}

export function isOptimisticTabId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(OPTIMISTIC_TAB_PREFIX);
}

/**
 * Maps a reconciled backend session id back to its originating optimistic id so
 * React keeps the mounted SessionView instance alive across reconciliation with
 * zero unmount/remount flicker.
 */
const MAX_STABLE_KEYS = 128;
const stableKeys = new Map<string, string>();

export function registerReconciledSessionKey(realSessionId: string, optimisticSessionId: string): void {
  if (!realSessionId || !optimisticSessionId) return;
  stableKeys.delete(realSessionId);
  stableKeys.set(realSessionId, optimisticSessionId);
  while (stableKeys.size > MAX_STABLE_KEYS) {
    const oldest = stableKeys.keys().next().value;
    if (oldest === undefined) break;
    stableKeys.delete(oldest);
  }
}

export function stableSessionKey(sessionId: string): string {
  return stableKeys.get(sessionId) ?? sessionId;
}

export interface OptimisticRollback {
  text: string;
  error: string;
  images: ImageInput[];
  files: FileInput[];
  projectPath: string | null;
  quick: boolean;
  modal: boolean;
}

let pendingRollback: OptimisticRollback | null = null;
const rollbackListeners = new Set<() => void>();

export function saveOptimisticRollback(rollback: OptimisticRollback): void {
  pendingRollback = rollback;
  for (const listener of [...rollbackListeners]) listener();
}

export function takeOptimisticRollback(): OptimisticRollback | null {
  const next = pendingRollback;
  pendingRollback = null;
  return next;
}

export function subscribeOptimisticRollback(listener: () => void): () => void {
  rollbackListeners.add(listener);
  return () => {
    rollbackListeners.delete(listener);
  };
}

export interface OptimisticSessionHost {
  begin: (session: SessionEntry) => void;
  reconcile: (optimisticId: string, realSession: SessionEntry) => void;
  rollback: (optimisticId: string, rollback?: OptimisticRollback) => void;
}

let optimisticHost: OptimisticSessionHost | null = null;

export function registerOptimisticSessionHost(host: OptimisticSessionHost): void {
  optimisticHost = host;
}

export function getOptimisticSessionHost(): OptimisticSessionHost | null {
  return optimisticHost;
}

/** Tests only. */
export function resetOptimisticSessionsForTests(): void {
  sequence = 0;
  stableKeys.clear();
  pendingRollback = null;
  rollbackListeners.clear();
}
