import { api, files as filesApi, mcp as mcpApi, type ClaudeSubagent, type McpStatusSnapshot } from "@/lib/api";
import type { BranchInfo, WorkStatus } from "@/types/session";

const MAX_ENTRIES = 64;

export const WORK_STATUS_STALE_MS = 15_000;
export const BRANCHES_STALE_MS = 30_000;
export const MCP_STATUS_STALE_MS = 60_000;
export const SUBAGENTS_STALE_MS = 60_000;

interface CacheEntry<T> {
  value: T;
  at: number;
}

function createSwrCache<T>() {
  const store = new Map<string, CacheEntry<T>>();
  const inflight = new Map<string, Promise<T>>();

  function peek(key: string): CacheEntry<T> | undefined {
    const entry = store.get(key);
    if (entry) {
      store.delete(key);
      store.set(key, entry);
    }
    return entry;
  }

  function put(key: string, value: T): void {
    store.delete(key);
    store.set(key, { value, at: Date.now() });
    while (store.size > MAX_ENTRIES) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  }

  function load(key: string, fetcher: () => Promise<T>, force = false): Promise<T> {
    if (!force) {
      const running = inflight.get(key);
      if (running) return running;
    }
    const promise = Promise.resolve()
      .then(fetcher)
      .then((value) => {
        put(key, value);
        return value;
      })
      .finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key);
      });
    inflight.set(key, promise);
    return promise;
  }

  function clear(): void {
    store.clear();
    inflight.clear();
  }

  return { peek, put, load, clear };
}

const workStatusCache = createSwrCache<WorkStatus>();
const branchesCache = createSwrCache<BranchInfo[]>();
const mcpStatusCache = createSwrCache<McpStatusSnapshot>();
const subagentsCache = createSwrCache<ClaudeSubagent[]>();

const normalizePath = (path: string) => path.replace(/\/+$/, "");

// ---- workStatus

export function peekWorkStatus(cwd: string): WorkStatus | null {
  return workStatusCache.peek(normalizePath(cwd))?.value ?? null;
}

export function isWorkStatusFresh(cwd: string, maxAgeMs = WORK_STATUS_STALE_MS): boolean {
  const entry = workStatusCache.peek(normalizePath(cwd));
  return !!entry && Date.now() - entry.at < maxAgeMs;
}

export function fetchWorkStatus(cwd: string, fetcher: (path: string) => Promise<WorkStatus> = api.workStatus): Promise<WorkStatus> {
  const key = normalizePath(cwd);
  return workStatusCache.load(key, () => fetcher(cwd));
}

// ---- branches

export function peekBranches(projectPath: string): BranchInfo[] | null {
  return branchesCache.peek(normalizePath(projectPath))?.value ?? null;
}

export function fetchBranches(projectPath: string, force = false): Promise<BranchInfo[]> {
  const key = normalizePath(projectPath);
  return branchesCache.load(key, () => api.listBranches(projectPath), force);
}

// ---- MCP status

function mcpKey(cwd: string, harness: string): string {
  return `${normalizePath(cwd)}|${harness}`;
}

export function peekMcpStatus(cwd: string, harness: string): McpStatusSnapshot | null {
  return mcpStatusCache.peek(mcpKey(cwd, harness))?.value ?? null;
}

export function isMcpStatusFresh(cwd: string, harness: string, maxAgeMs = MCP_STATUS_STALE_MS): boolean {
  const entry = mcpStatusCache.peek(mcpKey(cwd, harness));
  return !!entry && Date.now() - entry.at < maxAgeMs;
}

export function storeMcpStatus(cwd: string, harness: string, snapshot: McpStatusSnapshot): void {
  mcpStatusCache.put(mcpKey(cwd, harness), snapshot);
}

const mcpInvalidationListeners = new Set<() => void>();

/**
 * MCP servers changed in Settings: every cached status is out of date. Views
 * showing one keep it on screen and ask again (`subscribeMcpStatusInvalidation`).
 */
export function invalidateMcpStatus(): void {
  mcpStatusCache.clear();
  for (const listener of [...mcpInvalidationListeners]) listener();
}

export function subscribeMcpStatusInvalidation(listener: () => void): () => void {
  mcpInvalidationListeners.add(listener);
  return () => {
    mcpInvalidationListeners.delete(listener);
  };
}

export function fetchMcpStatus(
  cwd: string,
  harness: string,
  refresh = false,
  fetcher: (cwd: string, harness: string, refresh?: boolean) => Promise<McpStatusSnapshot> = mcpApi.status,
): Promise<McpStatusSnapshot> {
  const key = mcpKey(cwd, harness);
  if (fetcher !== mcpApi.status) {
    // Tests supplying a custom mock fetcher still update cache while bypassing shared deduplication.
    return Promise.resolve()
      .then(() => fetcher(cwd, harness, refresh))
      .then((snapshot) => {
        mcpStatusCache.put(key, snapshot);
        return snapshot;
      });
  }
  return mcpStatusCache.load(key, () => fetcher(cwd, harness, refresh), refresh);
}

// ---- Claude subagents

export function peekClaudeSubagents(cwd: string): ClaudeSubagent[] | null {
  return subagentsCache.peek(normalizePath(cwd))?.value ?? null;
}

export function isClaudeSubagentsFresh(cwd: string, maxAgeMs = SUBAGENTS_STALE_MS): boolean {
  const entry = subagentsCache.peek(normalizePath(cwd));
  return !!entry && Date.now() - entry.at < maxAgeMs;
}

export function fetchClaudeSubagents(cwd: string): Promise<ClaudeSubagent[]> {
  const key = normalizePath(cwd);
  return subagentsCache.load(key, () => filesApi.claudeSubagents(cwd));
}

/** Tests only. */
export function resetStartupCachesForTests(): void {
  workStatusCache.clear();
  branchesCache.clear();
  mcpStatusCache.clear();
  subagentsCache.clear();
}
