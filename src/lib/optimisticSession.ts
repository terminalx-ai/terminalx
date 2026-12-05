import type { FileInput, ImageInput, Issue, PullRequest } from "@/lib/api";
import type { PipelineLaunch } from "@/lib/pipelineLaunch";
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

/**
 * Why a session that is still being created takes no send, held-queue change
 * or settings change yet: its id is the window's own until the backend answers.
 * What is typed stays in the composer and moves to the real tab.
 */
export const SESSION_STARTING_REASON = "Starting the session… Your message stays here until it is ready.";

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

/**
 * Everything the New Session form held when an optimistic start was pressed,
 * so a failed start puts the form back exactly as it was.
 */
export interface OptimisticRollback {
  text: string;
  error: string;
  images: ImageInput[];
  files: FileInput[];
  /** The project the start was for; null for a chat or quick chat (see `quick`). */
  projectPath: string | null;
  quick: boolean;
  modal: boolean;
  /** The issue Start from picked. */
  issue?: Issue | null;
  /** The pull request Start from picked. */
  pullRequest?: PullRequest | null;
  /** The existing branch Start from picked. */
  checkoutBranch?: string | null;
  /** Whether the start was cut on a new worktree. */
  useWorktree?: boolean;
  /** Orchestrate was pressed rather than Create. */
  orchestrate?: boolean;
  /** The automation switches as they were. */
  pipeline?: PipelineLaunch | null;
  /** The folder a chat was pointed at. */
  quickCwd?: string | null;
}

/** Where a New Session form is open: a project's form, or a chat's. Machine and cloud drafts take no rollback. */
export type RollbackContext = { kind: "project"; projectPath: string } | { kind: "chat"; quick: boolean };

/** Whether `rollback` belongs to the form open in `context`: the same project, or the same kind of chat. */
export function rollbackMatches(rollback: OptimisticRollback, context: RollbackContext | null): boolean {
  if (!context) return false;
  if (context.kind === "project") return rollback.projectPath === context.projectPath;
  return rollback.projectPath === null && rollback.quick === context.quick;
}

/** Failed starts waiting for their own form; a form for another project never takes one. */
const MAX_PENDING_ROLLBACKS = 16;
let pendingRollbacks: OptimisticRollback[] = [];
const rollbackListeners = new Set<() => void>();

export function saveOptimisticRollback(rollback: OptimisticRollback): void {
  pendingRollbacks = [...pendingRollbacks, rollback].slice(-MAX_PENDING_ROLLBACKS);
  for (const listener of [...rollbackListeners]) listener();
}

/** The oldest failed start for `context`, left in place. */
export function peekOptimisticRollback(context: RollbackContext | null): OptimisticRollback | null {
  return pendingRollbacks.find((rollback) => rollbackMatches(rollback, context)) ?? null;
}

/** The oldest failed start for `context`, taken: no other form gets it. */
export function takeOptimisticRollback(context: RollbackContext | null): OptimisticRollback | null {
  const index = pendingRollbacks.findIndex((rollback) => rollbackMatches(rollback, context));
  if (index < 0) return null;
  const [taken] = pendingRollbacks.splice(index, 1);
  pendingRollbacks = [...pendingRollbacks];
  return taken;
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
  pendingRollbacks = [];
  rollbackListeners.clear();
}
