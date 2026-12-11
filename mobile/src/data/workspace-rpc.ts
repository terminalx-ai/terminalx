/**
 * Typed Phone RPC client & adapter layer for `git.*`, `fs.*`, and `chat.promoteToAgent`
 * (PRO-627, matching `src-tauri/src/phone/rpc.rs` lines 1247–1310 and allowlist in
 * `src-tauri/src/phone/mod.rs` lines 810–928).
 *
 * Bridges mobile's `HostConnection` to `@terminalx/portable`'s `WorkspaceRpcClient`,
 * adds Driver-scope gating for mutating RPCs, and normalizes oversized wire payload
 * errors (1 MiB Relay frame limit / 10 MiB fragmented limit).
 */
import type { RpcCallResult } from "@terminalx/portable/rpc";
import { WorkspaceRpcError, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import {
  cancelRemoteSearch,
  listRemoteDir,
  readRemoteFile,
  remoteFilePath,
  searchRemote,
  statRemote,
  type PathScope,
  type ReadOptions,
  type RemoteCancelSearchResult,
  type RemoteFile,
  type RemoteListing,
  type RemoteSearchQuery,
  type RemoteSearchResult,
  type RemoteStat,
} from "@terminalx/portable/workspaceFiles";
import {
  gitErrorMessage,
  listRepositories,
  type GitAuthor,
  type RemoteChangedFile,
  type RemoteCommit,
  type RemoteGitBranchBase,
  type RemoteGitBranchDiffSize,
  type RemoteGitBranchesResult,
  type RemoteGitCommitResult,
  type RemoteGitDiff,
  type RemoteGitMediaContent,
  type RemoteGitPathsResult,
  type RemoteGitReviewRange,
  type RemoteGitStatusResult,
  type RemoteRepository,
} from "@terminalx/portable/workspaceGit";
import { connectionProblem } from "../transport/connection-errors";
import { FRAGMENTED_MESSAGE_BYTES_LIMIT, megabytes, RELAY_MESSAGE_BYTES_LIMIT } from "../transport/wire";
import { MAX_PROMOTE_NOTES, type AttachmentInput, type DeviceScope, type HostApi, type PromoteNotesResult } from "./host-api";
import { HostRefusal } from "./host-refusal";

/** Driver-only mutating RPC methods wired for PRO-627 (`src-tauri/src/phone/mod.rs`). */
export const PHONE_DRIVER_WRITE_METHODS = [
  "git.stage",
  "git.unstage",
  "git.commit",
  "chat.promoteToAgent",
] as const;

/** Viewer-accessible read RPC methods wired for PRO-627 (`src-tauri/src/phone/mod.rs`). */
export const PHONE_VIEWER_READ_METHODS = [
  "git.status",
  "git.diff",
  "git.mediaContent",
  "git.reviewRange",
  "git.changesBetween",
  "git.log",
  "git.branches",
  "git.branchBase",
  "git.branchDiffSize",
  "fs.stat",
  "fs.search",
  "fs.cancel",
] as const;

export type PhoneDriverWriteMethod = (typeof PHONE_DRIVER_WRITE_METHODS)[number];
export type PhoneViewerReadMethod = (typeof PHONE_VIEWER_READ_METHODS)[number];
export type PhoneWorkspaceRpcMethod = PhoneDriverWriteMethod | PhoneViewerReadMethod;

const DRIVER_WRITE_METHOD_SET: ReadonlySet<string> = new Set(PHONE_DRIVER_WRITE_METHODS);

/** Returns `true` when the method requires `DeviceScope::Driver` on the paired host. */
export function isDriverOnlyMethod(method: string): method is PhoneDriverWriteMethod {
  return DRIVER_WRITE_METHOD_SET.has(method);
}

/**
 * Whether `method` may be invoked under `scope`.
 * - Viewer reads are permitted on every scope (`driver`, `viewer`, `session`, or unknown).
 * - Driver writes require `scope === "driver"`.
 */
export function canExecuteMethod(method: string, scope: DeviceScope | null | undefined): boolean {
  if (!isDriverOnlyMethod(method)) return true;
  return scope === "driver";
}

/** Precomputed UI capability flags for hiding or disabling Driver-only actions on Viewer pairings. */
export interface DriverCapabilities {
  scope: DeviceScope | null;
  isDriver: boolean;
  canStage: boolean;
  canUnstage: boolean;
  canCommit: boolean;
  canPromoteNotes: boolean;
}

export function driverCapabilities(scope: DeviceScope | null | undefined): DriverCapabilities {
  const normalized = scope ?? null;
  const isDriver = normalized === "driver";
  return {
    scope: normalized,
    isDriver,
    canStage: isDriver,
    canUnstage: isDriver,
    canCommit: isDriver,
    canPromoteNotes: isDriver,
  };
}

export const VIEWER_FORBIDDEN_MESSAGE =
  "This paired device is in view-only mode. Driver access is required for this action.";

const PAYLOAD_TOO_LARGE_PATTERNS = [
  /too large/i,
  /exceeds the host transport limit/i,
  /maxpayloadlength/i,
  /payload.*limit/i,
  /message.*limit/i,
];

/** Returns `true` when `error` represents an oversized wire payload (1 MiB Relay / 10 MiB fragmented / `too_large`). */
export function isPayloadTooLargeError(error: unknown): boolean {
  if (error instanceof WorkspaceRpcError) {
    if (error.code === "too_large" || error.code === "payload_too_large") return true;
  }
  if (error instanceof HostRefusal) {
    if (error.code === "too_large" || error.code === "payload_too_large") return true;
  }
  if (connectionProblem(error) === "too-large") return true;
  if (error instanceof Error) {
    return PAYLOAD_TOO_LARGE_PATTERNS.some((pattern) => pattern.test(error.message));
  }
  return false;
}

/** Returns `true` when `error` indicates a Driver-scope or capability permission refusal. */
export function isForbiddenError(error: unknown): boolean {
  if (error instanceof WorkspaceRpcError) {
    return error.code === "forbidden" || error.code === "capability_not_granted";
  }
  if (error instanceof HostRefusal) {
    return error.code === "forbidden" || error.code === "capability_not_granted";
  }
  return false;
}

export interface FormattedWorkspaceRpcError {
  code: string;
  message: string;
  isForbidden: boolean;
  isPayloadTooLarge: boolean;
  isNotFound: boolean;
  isConflict: boolean;
}

export interface FormatErrorOptions {
  transport?: "direct" | "relay" | null;
  fragmented?: boolean;
}

/**
 * Formats any Phone RPC / `WorkspaceRpcError` / transport error into a consistent,
 * user-presentable shape with explicit flags for Viewer refusals and oversized payloads.
 */
export function formatWorkspaceRpcError(
  error: unknown,
  options: FormatErrorOptions = {},
): FormattedWorkspaceRpcError {
  const isPayloadTooLarge = isPayloadTooLargeError(error);
  const isForbidden = isForbiddenError(error);

  if (isPayloadTooLarge) {
    const limitLabel =
      options.transport === "relay" && !options.fragmented
        ? `${megabytes(RELAY_MESSAGE_BYTES_LIMIT)} Relay`
        : `${megabytes(FRAGMENTED_MESSAGE_BYTES_LIMIT)} transport`;
    const detail =
      error instanceof WorkspaceRpcError && error.message.trim()
        ? error.message.trim()
        : `This payload exceeds the ${limitLabel} size limit. Try narrowing the file, diff, or search scope.`;
    return {
      code: "too_large",
      message: detail,
      isForbidden: false,
      isPayloadTooLarge: true,
      isNotFound: false,
      isConflict: false,
    };
  }

  if (isForbidden) {
    return {
      code: error instanceof WorkspaceRpcError || error instanceof HostRefusal ? error.code : "forbidden",
      message: VIEWER_FORBIDDEN_MESSAGE,
      isForbidden: true,
      isPayloadTooLarge: false,
      isNotFound: false,
      isConflict: false,
    };
  }

  if (error instanceof WorkspaceRpcError) {
    return {
      code: error.code,
      message: gitErrorMessage(error),
      isForbidden: false,
      isPayloadTooLarge: false,
      isNotFound: error.code === "not_found",
      isConflict: error.code === "conflict",
    };
  }

  if (error instanceof HostRefusal) {
    return {
      code: error.code,
      message: error.message || "The host refused this request.",
      isForbidden: false,
      isPayloadTooLarge: false,
      isNotFound: error.code === "not_found",
      isConflict: error.code === "conflict",
    };
  }

  const message =
    error instanceof Error && error.message.trim()
      ? error.message.trim()
      : "The request could not be completed.";
  return {
    code: "unavailable",
    message,
    isForbidden: false,
    isPayloadTooLarge: false,
    isNotFound: false,
    isConflict: false,
  };
}

export interface HostRequestTransport {
  request(method: string, params?: Record<string, unknown>): Promise<RpcCallResult<unknown>>;
  transport?: () => "direct" | "relay" | null;
}

export interface HostWorkspaceRpcClientOptions {
  /**
   * Session ID attached as `sessionId` on `git.*` and `fs.*` requests so the Mac
   * resolves the exact worktree root (`extract_session_and_clean_params` in `phone/rpc.rs`).
   */
  sessionId?: string;
  /**
   * Static device scope when already known. If `"viewer"` or `"session"`, driver-only
   * writes fail fast locally with `WorkspaceRpcError("forbidden", ...)`.
   */
  scope?: DeviceScope | null;
  /** Dynamic scope accessor (takes precedence over static `scope` when provided). */
  getScope?: () => DeviceScope | null;
}

function shouldAttachSessionId(method: string): boolean {
  return method.startsWith("git.") || method.startsWith("fs.");
}

/**
 * Adapts a mobile `HostConnection` request channel to the `WorkspaceRpcClient`
 * surface (`call`, `mutate`, `hasCapability`) consumed by `@terminalx/portable/workspaceGit`
 * and `@terminalx/portable/workspaceFiles`.
 *
 * - Supports both reads (`call`) and Driver-gated writes (`mutate`).
 * - Preserves Rust error codes via `WorkspaceRpcError`.
 * - Normalizes Relay/transport oversized-frame failures (`4413` / `too-large`) into `WorkspaceRpcError("too_large", ...)`.
 * - Optionally pins every `git.*` / `fs.*` request to `sessionId`.
 */
export function hostWorkspaceRpcClient(
  connection: HostRequestTransport,
  options: HostWorkspaceRpcClientOptions = {},
): WorkspaceRpcClient {
  const resolveScope = (): DeviceScope | null =>
    options.getScope ? options.getScope() : (options.scope ?? null);

  const invoke = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
    const scope = resolveScope();
    if (scope !== null && !canExecuteMethod(method, scope)) {
      throw new WorkspaceRpcError("forbidden", VIEWER_FORBIDDEN_MESSAGE, method);
    }

    const payload: Record<string, unknown> = params ? { ...params } : {};
    if (options.sessionId && shouldAttachSessionId(method) && payload.sessionId === undefined) {
      payload.sessionId = options.sessionId;
    }

    let result: RpcCallResult<unknown>;
    try {
      result = await connection.request(method, payload);
    } catch (error) {
      if (isPayloadTooLargeError(error)) {
        const transport = connection.transport?.() ?? null;
        const formatted = formatWorkspaceRpcError(error, { transport });
        throw new WorkspaceRpcError("too_large", formatted.message, method);
      }
      throw error;
    }

    if (!result.ok) {
      const code = result.refusal.code || "unavailable";
      const message = result.refusal.message || `Workspace request ${method} failed.`;
      throw new WorkspaceRpcError(code, message, method);
    }
    return result.value as T;
  };

  return {
    call: invoke,
    mutate: <T,>(method: string, params?: Record<string, unknown>): Promise<T> => invoke<T>(method, params),
    hasCapability: (capability: string): boolean => capability === "fs/1" || capability === "git/1",
  } as unknown as WorkspaceRpcClient;
}

// ---------------------------------------------------------------------------
// Typed request inputs & unified facade covering all 16 PRO-627 Phone RPCs
// ---------------------------------------------------------------------------

export interface GitDiffInput {
  repo?: string;
  staged?: boolean;
  path?: string;
}

export interface GitMediaContentInput {
  repo?: string;
  path: string;
  tree?: string | null;
}

export interface GitReviewRangeInput {
  repo?: string;
  target: string | null;
  uncommitted: boolean;
}

export interface GitChangesBetweenInput {
  repo?: string;
  base: string;
  head?: string | null;
  hideWhitespace?: boolean;
}

export interface GitLogInput {
  repo?: string;
  limit?: number;
  from?: string | null;
}

export interface GitCommitInput {
  repo?: string;
  message: string;
  author: GitAuthor;
  paths?: string[];
  staged?: boolean;
  expectedBranch?: string;
  expectedHead?: string;
}

export interface GitStageInput {
  repo?: string;
  paths: string[];
}

export interface FsStatInput extends PathScope {
  path: string;
  etag?: boolean;
}

export interface PromoteToAgentInput {
  sessionId: string;
  tabId: string;
  messageIds: string[];
  attachments?: AttachmentInput[];
}

export interface PhoneWorkspaceRpc {
  readonly client: WorkspaceRpcClient;
  /** Current driver capability snapshot based on the configured device scope. */
  capabilities(): DriverCapabilities;

  // --- Git Viewer reads ---
  gitRepositories(preferredRepo?: string): Promise<RemoteRepository[]>;
  gitStatus(repo?: string): Promise<RemoteGitStatusResult>;
  gitWorkingChanges(repo?: string, hideWhitespace?: boolean): Promise<{ repo?: string; head: string; files: RemoteChangedFile[]; truncated: boolean }>;
  gitFileContents(path: string, base: string, head?: string | null, repo?: string): Promise<{ before: string | null; after: string | null; beforeSize?: number | null; afterSize?: number | null }>;
  gitDiff(input?: GitDiffInput): Promise<RemoteGitDiff>;
  gitMediaContent(input: GitMediaContentInput): Promise<RemoteGitMediaContent | null>;
  gitReviewRange(input: GitReviewRangeInput): Promise<RemoteGitReviewRange>;
  gitChangesBetween(input: GitChangesBetweenInput): Promise<{ repo?: string; files: RemoteChangedFile[]; truncated?: boolean }>;
  gitLog(input?: GitLogInput): Promise<{ repo?: string; commits: RemoteCommit[] }>;
  gitBranches(repo?: string): Promise<RemoteGitBranchesResult>;
  gitBranchBase(base: string, repo?: string): Promise<RemoteGitBranchBase>;
  gitBranchDiffSize(base: string, repo?: string): Promise<RemoteGitBranchDiffSize>;

  // --- Git Driver writes ---
  gitStage(input: GitStageInput): Promise<RemoteGitPathsResult>;
  gitUnstage(input: GitStageInput): Promise<RemoteGitPathsResult>;
  gitCommit(input: GitCommitInput): Promise<RemoteGitCommitResult>;

  // --- FS Viewer reads ---
  fsList(path: string, scope?: PathScope): Promise<RemoteListing>;
  fsRead(path: string, options?: ReadOptions): Promise<RemoteFile>;
  fsStat(input: FsStatInput): Promise<RemoteStat>;
  fsSearch(query: RemoteSearchQuery, signal?: AbortSignal): Promise<RemoteSearchResult>;
  fsCancel(searchId: string): Promise<RemoteCancelSearchResult>;

  // --- Chat Driver write ---
  promoteToAgent(input: PromoteToAgentInput): Promise<PromoteNotesResult>;
}

export interface CreatePhoneWorkspaceRpcOptions {
  /** Known device scope (used by `capabilities()` and local write guards). */
  scope?: DeviceScope | null;
  getScope?: () => DeviceScope | null;
  /** Optional `HostApi` or request transport used for `chat.promoteToAgent`. */
  hostApi?: Pick<HostApi, "promoteNotes">;
}

/**
 * High-level typed RPC facade covering all 16 PRO-627 Phone RPC methods (plus the
 * existing 5 read methods) over any `WorkspaceRpcClient` (paired Mac via
 * `hostWorkspaceRpcClient`, or Cloud workspace `WorkspaceRpcClient`).
 */
export function createPhoneWorkspaceRpc(
  client: WorkspaceRpcClient,
  options: CreatePhoneWorkspaceRpcOptions = {},
): PhoneWorkspaceRpc {
  const resolveScope = (): DeviceScope | null =>
    options.getScope ? options.getScope() : (options.scope ?? null);

  const assertDriver = (method: PhoneDriverWriteMethod): void => {
    const scope = resolveScope();
    if (scope !== null && !canExecuteMethod(method, scope)) {
      throw new WorkspaceRpcError("forbidden", VIEWER_FORBIDDEN_MESSAGE, method);
    }
  };

  const withRepo = (repo: string | undefined, params: Record<string, unknown> = {}): Record<string, unknown> =>
    repo !== undefined ? { ...params, repo } : params;

  return {
    client,
    capabilities: () => driverCapabilities(resolveScope()),

    // --- Git Viewer reads ---
    gitRepositories: (preferredRepo) => listRepositories(client, preferredRepo),

    gitStatus: (repo) => client.call<RemoteGitStatusResult>("git.status", withRepo(repo)),

    gitWorkingChanges: (repo, hideWhitespace = false) =>
      client.call("git.workingChanges", withRepo(repo, hideWhitespace ? { hideWhitespace: true } : {})),

    gitFileContents: (path, base, head = null, repo) =>
      client.call("git.fileContents", withRepo(repo, head ? { path, base, head } : { path, base })),

    gitDiff: (input = {}) =>
      client.call<RemoteGitDiff>(
        "git.diff",
        withRepo(input.repo, {
          ...(input.staged ? { staged: true } : {}),
          ...(input.path ? { path: input.path } : {}),
        }),
      ),

    gitMediaContent: (input) =>
      client.call<RemoteGitMediaContent | null>(
        "git.mediaContent",
        withRepo(input.repo, {
          path: input.path,
          ...(input.tree ? { tree: input.tree } : {}),
        }),
      ),

    gitReviewRange: (input) =>
      client.call<RemoteGitReviewRange>(
        "git.reviewRange",
        withRepo(input.repo, { target: input.target, uncommitted: input.uncommitted }),
      ),

    gitChangesBetween: (input) =>
      client.call(
        "git.changesBetween",
        withRepo(input.repo, {
          base: input.base,
          ...(input.head ? { head: input.head } : {}),
          ...(input.hideWhitespace ? { hideWhitespace: true } : {}),
        }),
      ),

    gitLog: (input = {}) =>
      client.call<{ repo?: string; commits: RemoteCommit[] }>(
        "git.log",
        withRepo(input.repo, {
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.from ? { from: input.from } : {}),
        }),
      ),

    gitBranches: (repo) => client.call<RemoteGitBranchesResult>("git.branches", withRepo(repo)),

    gitBranchBase: (base, repo) => client.call<RemoteGitBranchBase>("git.branchBase", withRepo(repo, { base })),

    gitBranchDiffSize: (base, repo) =>
      client.call<RemoteGitBranchDiffSize>("git.branchDiffSize", withRepo(repo, { base })),

    // --- Git Driver writes ---
    gitStage: async (input) => {
      assertDriver("git.stage");
      return client.mutate<RemoteGitPathsResult>("git.stage", withRepo(input.repo, { paths: input.paths }));
    },

    gitUnstage: async (input) => {
      assertDriver("git.unstage");
      return client.mutate<RemoteGitPathsResult>("git.unstage", withRepo(input.repo, { paths: input.paths }));
    },

    gitCommit: async (input) => {
      assertDriver("git.commit");
      const { repo, message, author, paths, staged, expectedBranch, expectedHead } = input;
      return client.mutate<RemoteGitCommitResult>(
        "git.commit",
        withRepo(repo, {
          message,
          author,
          ...(paths !== undefined ? { paths } : {}),
          ...(staged !== undefined ? { staged } : {}),
          ...(expectedBranch !== undefined ? { expectedBranch } : {}),
          ...(expectedHead !== undefined ? { expectedHead } : {}),
        }),
      );
    },

    // --- FS Viewer reads ---
    fsList: (path, scope = {}) => listRemoteDir(client, path, scope),

    fsRead: (path, readOptions = {}) => readRemoteFile(client, path, readOptions),

    fsStat: (input) =>
      statRemote(client, input.path, {
        etag: input.etag,
        absolute: input.absolute,
        machine: input.machine,
      }),

    fsSearch: (query, signal) => searchRemote(client, query, signal),

    fsCancel: (searchId) => cancelRemoteSearch(client, searchId),

    // --- Chat Driver write ---
    promoteToAgent: async (input) => {
      const scope = resolveScope();
      if (scope !== null && !canExecuteMethod("chat.promoteToAgent", scope)) {
        return { sent: false, message: VIEWER_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      if (options.hostApi) {
        return options.hostApi.promoteNotes(input.sessionId, input.tabId, input.messageIds, input.attachments);
      }
      if (input.messageIds.length === 0) {
        return { sent: false, message: "Select at least one note to promote.", code: "invalid_params" };
      }
      if (input.messageIds.length > MAX_PROMOTE_NOTES) {
        return { sent: false, message: `You can promote at most ${MAX_PROMOTE_NOTES} notes at a time.`, code: "invalid_params" };
      }
      if (new Set(input.messageIds).size !== input.messageIds.length) {
        return { sent: false, message: "Promotion selection contains duplicate notes.", code: "invalid_params" };
      }
      try {
        const reply = await client.mutate<{ status?: unknown; queued?: unknown }>("chat.promoteToAgent", {
          worktreeId: input.sessionId,
          tabId: input.tabId,
          messageIds: input.messageIds,
          ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        });
        if (reply?.status === "sent" && typeof reply.queued === "boolean") {
          return { sent: true, queued: reply.queued };
        }
        return { sent: false, message: "The host did not promote these notes." };
      } catch (error) {
        const formatted = formatWorkspaceRpcError(error);
        return { sent: false, message: formatted.message, code: formatted.code };
      }
    },
  };
}

export { remoteFilePath };
