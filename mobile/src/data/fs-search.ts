/**
 * Debounced `fs.search` controller with automatic `fs.cancel` for in-flight searches,
 * `useFileSearch` React hook, and `fs.stat` large-file warning guard (>512 KB threshold).
 *
 * Wire contracts match `src-tauri/src/remote/files.rs`:
 * - `fs.stat`: `{ path, etag? }` -> `RemoteStat`
 * - `fs.search`: `{ searchId, query, regex?, caseSensitive?, wholeWord?, path?, maxResults? }` -> `RemoteSearchResult`
 * - `fs.cancel`: `{ searchId }` -> `{ cancelled: boolean }`
 */
import * as Crypto from "expo-crypto";
import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import {
  cancelRemoteSearch,
  FS_MAX_FILE_BYTES,
  remoteFilePath,
  statRemote,
  type PathScope,
  type RemoteSearchQuery,
  type RemoteSearchResult,
  type RemoteStat,
  type RemoteTextHit,
} from "@terminalx/portable/workspaceFiles";
import { formatWorkspaceRpcError } from "./workspace-rpc";

/** Files larger than 512 KB trigger a mobile large-file warning before loading full contents. */
export const LARGE_FILE_WARNING_BYTES = 512 * 1024;
/** Hard remote read limit enforced by `src-tauri/src/remote/files.rs` (`MAX_FILE_BYTES`). */
export const MAX_REMOTE_READ_BYTES = FS_MAX_FILE_BYTES;
/** Default debounce delay for interactive file search typing. */
export const DEFAULT_SEARCH_DEBOUNCE_MS = 250;
/** Maximum query length accepted by `WorkspaceFiles::search` (`files.rs:596`). */
export const MAX_SEARCH_QUERY_LENGTH = 1000;

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface FileSizeAssessment {
  stat: RemoteStat;
  /** True when the file exceeds `warningThresholdBytes` (default 512 KB). */
  isLarge: boolean;
  /** True when the file exceeds the runtime's 32 MiB remote read cap. */
  exceedsLimit: boolean;
  /** Human-readable warning message when `isLarge` or `exceedsLimit`, otherwise `null`. */
  warningMessage: string | null;
  humanSize: string;
}

/**
 * Evaluates a `RemoteStat` reply against the 512 KB large-file warning threshold
 * and the 32 MiB hard remote read limit.
 */
export function assessFileSize(
  stat: RemoteStat,
  warningThresholdBytes: number = LARGE_FILE_WARNING_BYTES,
): FileSizeAssessment {
  const humanSize = formatByteSize(stat.size);
  if (stat.kind !== "file") {
    return { stat, isLarge: false, exceedsLimit: false, warningMessage: null, humanSize };
  }
  const exceedsLimit = stat.size > MAX_REMOTE_READ_BYTES;
  const isLarge = stat.size > warningThresholdBytes;
  let warningMessage: string | null = null;
  if (exceedsLimit) {
    warningMessage = `This file is ${humanSize}, which exceeds the ${formatByteSize(MAX_REMOTE_READ_BYTES)} remote read limit.`;
  } else if (isLarge) {
    warningMessage = `This file is ${humanSize} (over ${formatByteSize(warningThresholdBytes)}). Loading it over mobile may be slow.`;
  }
  return { stat, isLarge, exceedsLimit, warningMessage, humanSize };
}

export interface StatGuardOptions extends PathScope {
  etag?: boolean;
  warningThresholdBytes?: number;
}

/**
 * Calls `fs.stat` on `path` and returns a `FileSizeAssessment` so UI screens
 * can warn or confirm before calling `fs.read` on large files (>512 KB).
 */
export async function statWithLargeFileGuard(
  client: WorkspaceRpcClient,
  path: string,
  options: StatGuardOptions = {},
): Promise<FileSizeAssessment> {
  const stat = await statRemote(client, path, {
    etag: options.etag,
    absolute: options.absolute,
    machine: options.machine,
  });
  return assessFileSize(stat, options.warningThresholdBytes);
}

// ---------------------------------------------------------------------------
// Debounced `fs.search` controller with automatic `fs.cancel`
// ---------------------------------------------------------------------------

export type FileSearchStatus = "idle" | "debouncing" | "searching" | "done" | "error";

export interface FileSearchState {
  query: string;
  status: FileSearchStatus;
  hits: RemoteTextHit[];
  files: number;
  capped: boolean;
  cancelled: boolean;
  error: string | null;
  isPayloadTooLarge: boolean;
}

export const INITIAL_FILE_SEARCH_STATE: FileSearchState = {
  query: "",
  status: "idle",
  hits: [],
  files: 0,
  capped: false,
  cancelled: false,
  error: null,
  isPayloadTooLarge: false,
};

export interface FileSearchControllerOptions {
  /** Debounce delay in milliseconds (default 250 ms). */
  debounceMs?: number;
  /** Custom `searchId` factory (must produce 8–128 chars of `[A-Za-z0-9_-]`); useful in tests. */
  makeSearchId?: () => string;
  /** Transport hint for oversized payload error messages. */
  transport?: () => "direct" | "relay" | null;
  /** Subscriber called on every state transition. */
  onStateChange?: (state: FileSearchState) => void;
}

export interface FileSearchController {
  getState(): FileSearchState;
  /** Debounced search: cancels any pending timer and any in-flight search via `fs.cancel`. */
  search(query: RemoteSearchQuery): void;
  /** Executes immediately without waiting for debounce, cancelling any prior search. */
  searchImmediate(query: RemoteSearchQuery): Promise<RemoteSearchResult | null>;
  /** Cancels any pending debounce timer and aborts + sends `fs.cancel` for any in-flight search. */
  cancel(): void;
  /** Cancels any active search and resets state back to `"idle"`. */
  clear(): void;
  /** Cleans up timers and cancels in-flight work (call on unmount). */
  dispose(): void;
}

function defaultSearchId(): string {
  return `search-${Crypto.randomUUID().replace(/-/g, "")}`;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * Framework-agnostic debounced `fs.search` controller:
 * - Debounces rapid keystrokes (`debounceMs`, default 250 ms).
 * - Immediately cancels any previous in-flight search via `fs.cancel({ searchId })`.
 * - Guards against out-of-order responses with a monotonic generation counter so
 *   stale responses or errors never overwrite newer search results.
 */
export function createFileSearchController(
  client: WorkspaceRpcClient,
  options: FileSearchControllerOptions = {},
): FileSearchController {
  const debounceMs = options.debounceMs ?? DEFAULT_SEARCH_DEBOUNCE_MS;
  const makeSearchId = options.makeSearchId ?? defaultSearchId;

  let state: FileSearchState = { ...INITIAL_FILE_SEARCH_STATE };
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: { searchId: string; generation: number } | null = null;
  let disposed = false;

  const emit = (next: FileSearchState): void => {
    state = next;
    if (!disposed) {
      options.onStateChange?.(state);
    }
  };

  const clearDebounce = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const cancelInFlight = (): void => {
    if (!inFlight) return;
    const { searchId } = inFlight;
    inFlight = null;
    void cancelRemoteSearch(client, searchId).catch(() => undefined);
  };

  const runSearch = async (queryInput: RemoteSearchQuery, myGen: number): Promise<RemoteSearchResult | null> => {
    const searchId = makeSearchId();
    inFlight = { searchId, generation: myGen };
    emit({
      ...state,
      query: queryInput.query,
      status: "searching",
      error: null,
      isPayloadTooLarge: false,
      cancelled: false,
    });

    const params: Record<string, unknown> = {
      searchId,
      query: queryInput.query,
      regex: !!queryInput.regex,
      caseSensitive: !!queryInput.caseSensitive,
    };
    if (queryInput.wholeWord) params.wholeWord = true;
    if (queryInput.path) {
      try {
        params.path = remoteFilePath(queryInput.path, queryInput.absolute, queryInput.machine);
      } catch (error) {
        if (inFlight?.generation === myGen) inFlight = null;
        if (generation !== myGen || disposed) return null;
        const formatted = formatWorkspaceRpcError(error);
        emit({
          ...state,
          query: queryInput.query,
          status: "error",
          hits: [],
          files: 0,
          capped: false,
          cancelled: false,
          error: formatted.message,
          isPayloadTooLarge: false,
        });
        return null;
      }
    }
    if (queryInput.maxResults) params.maxResults = queryInput.maxResults;

    try {
      const result = await client.call<RemoteSearchResult>("fs.search", params);
      if (inFlight?.generation === myGen) inFlight = null;
      if (generation !== myGen || disposed) return null;
      emit({
        query: queryInput.query,
        status: "done",
        hits: Array.isArray(result.hits) ? result.hits : [],
        files: typeof result.files === "number" ? result.files : 0,
        capped: result.capped === true,
        cancelled: result.cancelled === true,
        error: null,
        isPayloadTooLarge: false,
      });
      return result;
    } catch (error) {
      if (inFlight?.generation === myGen) inFlight = null;
      if (generation !== myGen || disposed || isAbortError(error)) return null;
      const formatted = formatWorkspaceRpcError(error, { transport: options.transport?.() ?? null });
      emit({
        query: queryInput.query,
        status: "error",
        hits: [],
        files: 0,
        capped: false,
        cancelled: false,
        error: formatted.message,
        isPayloadTooLarge: formatted.isPayloadTooLarge,
      });
      return null;
    }
  };

  const prepare = (queryInput: RemoteSearchQuery): { ok: true; gen: number } | { ok: false } => {
    clearDebounce();
    cancelInFlight();
    generation += 1;
    const myGen = generation;

    if (!queryInput.query.trim()) {
      emit({ ...INITIAL_FILE_SEARCH_STATE, query: queryInput.query });
      return { ok: false };
    }
    if (queryInput.query.length > MAX_SEARCH_QUERY_LENGTH) {
      emit({
        ...INITIAL_FILE_SEARCH_STATE,
        query: queryInput.query,
        status: "error",
        error: `Search query must be at most ${MAX_SEARCH_QUERY_LENGTH} characters.`,
      });
      return { ok: false };
    }
    return { ok: true, gen: myGen };
  };

  return {
    getState: () => state,

    search(queryInput) {
      const prepared = prepare(queryInput);
      if (!prepared.ok) return;
      if (debounceMs <= 0) {
        void runSearch(queryInput, prepared.gen);
        return;
      }
      emit({
        ...state,
        query: queryInput.query,
        status: "debouncing",
        error: null,
        isPayloadTooLarge: false,
      });
      timer = setTimeout(() => {
        timer = null;
        if (generation !== prepared.gen || disposed) return;
        void runSearch(queryInput, prepared.gen);
      }, debounceMs);
    },

    async searchImmediate(queryInput) {
      const prepared = prepare(queryInput);
      if (!prepared.ok) return null;
      return runSearch(queryInput, prepared.gen);
    },

    cancel() {
      clearDebounce();
      cancelInFlight();
      generation += 1;
      if (state.status === "debouncing" || state.status === "searching") {
        emit({ ...state, status: "idle", cancelled: true });
      }
    },

    clear() {
      clearDebounce();
      cancelInFlight();
      generation += 1;
      emit({ ...INITIAL_FILE_SEARCH_STATE });
    },

    dispose() {
      disposed = true;
      clearDebounce();
      cancelInFlight();
      generation += 1;
    },
  };
}

export interface UseFileSearchOptions {
  debounceMs?: number;
  transport?: () => "direct" | "relay" | null;
}

export interface UseFileSearchResult extends FileSearchState {
  search(query: RemoteSearchQuery): void;
  searchImmediate(query: RemoteSearchQuery): Promise<RemoteSearchResult | null>;
  cancel(): void;
  clear(): void;
}

/**
 * React hook wrapping `createFileSearchController` with automatic `fs.cancel`
 * cleanup on unmount or client change.
 */
export function useFileSearch(
  client: WorkspaceRpcClient | null,
  options: UseFileSearchOptions = {},
): UseFileSearchResult {
  const [state, setState] = useState<FileSearchState>(INITIAL_FILE_SEARCH_STATE);
  const controllerRef = useRef<FileSearchController | null>(null);
  const transportRef = useRef(options.transport);
  transportRef.current = options.transport;

  useEffect(() => {
    if (!client) {
      controllerRef.current = null;
      setState(INITIAL_FILE_SEARCH_STATE);
      return;
    }
    const controller = createFileSearchController(client, {
      debounceMs: options.debounceMs,
      transport: () => transportRef.current?.() ?? null,
      onStateChange: (next) => setState(next),
    });
    controllerRef.current = controller;
    setState(INITIAL_FILE_SEARCH_STATE);
    return () => {
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [client, options.debounceMs]);

  const search = useCallback((query: RemoteSearchQuery) => {
    controllerRef.current?.search(query);
  }, []);

  const searchImmediate = useCallback(
    (query: RemoteSearchQuery) => controllerRef.current?.searchImmediate(query) ?? Promise.resolve(null),
    [],
  );

  const cancel = useCallback(() => {
    controllerRef.current?.cancel();
  }, []);

  const clear = useCallback(() => {
    controllerRef.current?.clear();
  }, []);

  return {
    ...state,
    search,
    searchImmediate,
    cancel,
    clear,
  };
}
