/**
 * Data hooks and pure helpers for PRO-627 multi-repo Git inspection, staging, and local commits:
 * - `useRepoChanges`: multi-repo switching (`git.repositories`), diff scopes (`working`, `branch`, `commit`),
 *   status & staged/unstaged partitioning (`git.status`), branches (`git.branches`), branch base & diff size
 *   (`git.branchBase`, `git.branchDiffSize`), commit log (`git.log`), review range & changes (`git.reviewRange`,
 *   `git.changesBetween`), unified patch (`git.diff`), media diff reads (`git.mediaContent`), and Driver-gated
 *   staging (`git.stage`, `git.unstage`).
 * - `useGitCommit`: Driver-gated local commit submission (`git.commit`) with validation & error normalization.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WorkspaceRpcError, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import {
  listRepositories,
  RemoteGit,
  type GitAuthor,
  type RemoteBranch,
  type RemoteChangedFile,
  type RemoteCommit,
  type RemoteGitBranchBase,
  type RemoteGitBranchDiffSize,
  type RemoteGitCommitResult,
  type RemoteGitDiff,
  type RemoteGitMediaContent,
  type RemoteGitPathsResult,
  type RemoteGitStatus,
  type RemoteRepository,
  type RemoteStatusFile,
} from "@terminalx/portable/workspaceGit";
import type { DeviceScope } from "./host-api";
import {
  canExecuteMethod,
  driverCapabilities,
  formatWorkspaceRpcError,
  VIEWER_FORBIDDEN_MESSAGE,
  type DriverCapabilities,
} from "./workspace-rpc";

/** Standard Git empty-tree object ID (matches `src/lib/changesScope.ts`), used as base for root commits. */
export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** Maximum commit message size accepted by `WorkspaceGit::commit` (`src-tauri/src/remote/git.rs:1426`). */
export const MAX_COMMIT_MESSAGE_BYTES = 64 * 1024;
/** Default number of commits requested per `git.log` page. */
export const DEFAULT_LOG_LIMIT = 50;

export type DiffScope =
  | { kind: "working" }
  | { kind: "branch"; base: string | null; uncommitted: boolean }
  | { kind: "commit"; sha: string; parent: string | null; tree: string; subject: string };

export interface StatusPartitions {
  staged: RemoteStatusFile[];
  unstaged: RemoteStatusFile[];
  untracked: RemoteStatusFile[];
  conflicted: RemoteStatusFile[];
}

const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/**
 * Partitions Git porcelain v1 status files (`git.status`) into staged, unstaged,
 * untracked, and conflicted buckets. Note that a file modified in both the index
 * and worktree (e.g. `MM`) appears in both `staged` and `unstaged`.
 */
export function partitionStatusFiles(files: readonly RemoteStatusFile[]): StatusPartitions {
  const staged: RemoteStatusFile[] = [];
  const unstaged: RemoteStatusFile[] = [];
  const untracked: RemoteStatusFile[] = [];
  const conflicted: RemoteStatusFile[] = [];

  for (const file of files) {
    const code = `${file.index}${file.worktree}`;
    if (CONFLICT_CODES.has(code)) {
      conflicted.push(file);
      continue;
    }
    if (file.index === "?" && file.worktree === "?") {
      untracked.push(file);
      continue;
    }
    if (file.index !== " " && file.index !== "?") {
      staged.push(file);
    }
    if (file.worktree !== " " && file.worktree !== "?") {
      unstaged.push(file);
    }
  }

  return { staged, unstaged, untracked, conflicted };
}

export interface CommitValidationOptions {
  stagedOnly?: boolean;
  stagedCount?: number;
  paths?: string[];
}

export type CommitValidationResult =
  | { valid: true }
  | { valid: false; message: string };

/** Client-side pre-flight validation matching `WorkspaceGit::commit` (`src-tauri/src/remote/git.rs`). */
export function validateCommitInput(
  message: string,
  author: GitAuthor,
  options: CommitValidationOptions = {},
): CommitValidationResult {
  const trimmed = message.trim();
  if (!trimmed) {
    return { valid: false, message: "Enter a commit message." };
  }
  const byteLength = new TextEncoder().encode(message).length;
  if (byteLength > MAX_COMMIT_MESSAGE_BYTES) {
    return { valid: false, message: "Commit message is too long (64 KB maximum)." };
  }
  if (!author.name.trim() || !author.email.trim()) {
    return { valid: false, message: "Author name and email are required to commit." };
  }
  if (options.stagedOnly && options.stagedCount !== undefined && options.stagedCount <= 0) {
    return { valid: false, message: "Stage at least one file before committing." };
  }
  if (options.paths && options.paths.length === 0) {
    return { valid: false, message: "Select at least one file to commit." };
  }
  return { valid: true };
}

// ---------------------------------------------------------------------------
// `useRepoChanges`
// ---------------------------------------------------------------------------

export interface UseRepoChangesOptions {
  /** Preferred repo path/worktree label passed to `git.repositories`. */
  preferredRepo?: string;
  /** Initial diff scope (defaults to `{ kind: "working" }`). */
  initialScope?: DiffScope;
  /** Ignore whitespace differences in `git.workingChanges` and `git.changesBetween`. */
  hideWhitespace?: boolean;
  /** Paired device scope for gating Driver-only mutations (`git.stage`, `git.unstage`, `git.commit`). */
  deviceScope?: DeviceScope | null;
  /** Page size for `git.log` (default 50, max 500). */
  logLimit?: number;
  /** Optional transport getter for oversized payload error messages. */
  transport?: () => "direct" | "relay" | null;
}

export interface RepoChangesState {
  repositories: RemoteRepository[];
  repo: string;
  setRepo(repo: string): void;
  diffScope: DiffScope;
  setDiffScope(scope: DiffScope): void;
  status: RemoteGitStatus | null;
  partitions: StatusPartitions;
  branches: RemoteBranch[];
  currentBranch: string | null;
  defaultBranch: string | null;
  branchBase: RemoteGitBranchBase | null;
  branchDiffSize: RemoteGitBranchDiffSize | null;
  commits: RemoteCommit[];
  files: RemoteChangedFile[];
  truncated: boolean;
  baseTree: string;
  headTree: string | null;
  loading: boolean;
  mutating: boolean;
  error: string | null;
  isPayloadTooLarge: boolean;
  isForbidden: boolean;
  capabilities: DriverCapabilities;
  refresh(): void;
  loadBranches(): Promise<void>;
  loadCommits(from?: string | null, limit?: number, options?: { append?: boolean }): Promise<RemoteCommit[]>;
  loadDiff(options?: { staged?: boolean; path?: string }): Promise<RemoteGitDiff | null>;
  loadMedia(path: string, tree?: string | null): Promise<RemoteGitMediaContent | null>;
  stage(paths: string[]): Promise<RemoteGitPathsResult | null>;
  unstage(paths: string[]): Promise<RemoteGitPathsResult | null>;
}

const EMPTY_PARTITIONS: StatusPartitions = { staged: [], unstaged: [], untracked: [], conflicted: [] };

export function useRepoChanges(
  client: WorkspaceRpcClient | null,
  options: UseRepoChangesOptions = {},
): RepoChangesState {
  const {
    preferredRepo,
    initialScope = { kind: "working" },
    hideWhitespace = false,
    deviceScope = null,
    logLimit = DEFAULT_LOG_LIMIT,
  } = options;

  const transportRef = useRef(options.transport);
  transportRef.current = options.transport;

  const [repositories, setRepositories] = useState<RemoteRepository[]>([]);
  const [repo, setRepoState] = useState<string>(".");
  const [repoInitialized, setRepoInitialized] = useState<boolean>(false);
  const [diffScope, setDiffScope] = useState<DiffScope>(initialScope);
  const [status, setStatus] = useState<RemoteGitStatus | null>(null);
  const [branches, setBranches] = useState<RemoteBranch[]>([]);
  const [currentBranch, setCurrentBranch] = useState<string | null>(null);
  const [defaultBranch, setDefaultBranch] = useState<string | null>(null);
  const [branchBase, setBranchBase] = useState<RemoteGitBranchBase | null>(null);
  const [branchDiffSize, setBranchDiffSize] = useState<RemoteGitBranchDiffSize | null>(null);
  const [commits, setCommits] = useState<RemoteCommit[]>([]);
  const [files, setFiles] = useState<RemoteChangedFile[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [baseTree, setBaseTree] = useState("HEAD");
  const [headTree, setHeadTree] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isPayloadTooLarge, setIsPayloadTooLarge] = useState(false);
  const [isForbidden, setIsForbidden] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const capabilities = useMemo(() => driverCapabilities(deviceScope), [deviceScope]);
  const git = useMemo(() => (client ? new RemoteGit(client, repo) : null), [client, repo]);
  const partitions = useMemo(
    () => (status ? partitionStatusFiles(status.files) : EMPTY_PARTITIONS),
    [status],
  );

  const setRepo = useCallback((nextRepo: string) => {
    setRepoState(nextRepo);
    setRepoInitialized(true);
    setBranchBase(null);
    setBranchDiffSize(null);
    setCommits([]);
  }, []);

  const refresh = useCallback(() => {
    setReloadTick((tick) => tick + 1);
  }, []);

  // Discover repositories whenever client or preferredRepo changes.
  useEffect(() => {
    if (!client) {
      setRepositories([]);
      setRepoInitialized(false);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const listed = await listRepositories(client, preferredRepo);
        if (cancelled) return;
        setRepositories(listed);
        if (listed.length > 0) {
          setRepoState((current) =>
            repoInitialized && listed.some((item) => item.repo === current) ? current : listed[0]!.repo,
          );
        }
        setRepoInitialized(true);
      } catch {
        if (!cancelled) setRepoInitialized(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, preferredRepo, reloadTick]);

  // Load status + files for the active repo and diffScope.
  useEffect(() => {
    if (!client || !git || !repoInitialized) {
      if (!client) {
        setStatus(null);
        setFiles([]);
        setLoading(false);
      }
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setIsPayloadTooLarge(false);
    setIsForbidden(false);

    void (async () => {
      try {
        const statusPromise = git.status().catch(() => null);

        if (diffScope.kind === "working") {
          const [nextStatus, working] = await Promise.all([
            statusPromise,
            git.workingChanges(hideWhitespace),
          ]);
          if (cancelled) return;
          setStatus(nextStatus);
          setBaseTree(working.head);
          setHeadTree(null);
          setFiles(working.files);
          setTruncated(working.truncated === true);

          const compareBase = nextStatus?.defaultBranch;
          if (compareBase) {
            void Promise.all([
              git.branchBase(compareBase).catch(() => null),
              git.branchDiffSize(compareBase).catch(() => null),
            ]).then(([baseInfo, diffInfo]) => {
              if (cancelled) return;
              if (baseInfo) setBranchBase(baseInfo);
              if (diffInfo) setBranchDiffSize(diffInfo);
            });
          }
        } else if (diffScope.kind === "branch") {
          const [nextStatus, range] = await Promise.all([
            statusPromise,
            git.reviewRange(diffScope.base, diffScope.uncommitted),
          ]);
          if (cancelled) return;
          const [between, baseInfo, diffInfo] = await Promise.all([
            git.changesBetween(range.base, range.head, hideWhitespace),
            git.branchBase(range.target).catch(() => null),
            git.branchDiffSize(range.target).catch(() => null),
          ]);
          if (cancelled) return;
          setStatus(nextStatus);
          setBaseTree(range.base);
          setHeadTree(range.head);
          setFiles(between.files);
          setTruncated(between.truncated === true);
          setBranchBase(baseInfo);
          setBranchDiffSize(diffInfo);
        } else {
          // Commit scope: resolve parent's tree ID so `changesBetween` and `fileContents` compare exact trees.
          const [nextStatus, parentCommits] = await Promise.all([
            statusPromise,
            diffScope.parent ? git.log(1, diffScope.parent).catch(() => []) : Promise.resolve([]),
          ]);
          if (cancelled) return;
          const parentTree = parentCommits[0]?.tree ?? EMPTY_TREE_SHA;
          const between = await git.changesBetween(parentTree, diffScope.tree, hideWhitespace);
          if (cancelled) return;
          setStatus(nextStatus);
          setBaseTree(parentTree);
          setHeadTree(diffScope.tree);
          setFiles(between.files);
          setTruncated(between.truncated === true);
        }
      } catch (cause) {
        if (cancelled) return;
        const formatted = formatWorkspaceRpcError(cause, { transport: transportRef.current?.() ?? null });
        setError(formatted.message);
        setIsPayloadTooLarge(formatted.isPayloadTooLarge);
        setIsForbidden(formatted.isForbidden);
        setFiles([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [client, git, repoInitialized, diffScope, hideWhitespace, reloadTick]);

  const loadBranches = useCallback(async () => {
    if (!git) return;
    try {
      const result = await git.branches();
      setBranches(result.branches);
      setCurrentBranch(result.current);
      setDefaultBranch(result.defaultBranch);
    } catch (cause) {
      const formatted = formatWorkspaceRpcError(cause, { transport: transportRef.current?.() ?? null });
      setError(formatted.message);
      setIsPayloadTooLarge(formatted.isPayloadTooLarge);
    }
  }, [git]);

  const loadCommits = useCallback(
    async (
      from?: string | null,
      limit: number = logLimit,
      loadOptions: { append?: boolean } = {},
    ): Promise<RemoteCommit[]> => {
      if (!git) return [];
      try {
        const list = await git.log(limit, from ?? undefined);
        setCommits((prev) => {
          if (!loadOptions.append) return list;
          const seen = new Set(prev.map((commit) => commit.sha));
          return [...prev, ...list.filter((commit) => !seen.has(commit.sha))];
        });
        return list;
      } catch (cause) {
        const formatted = formatWorkspaceRpcError(cause, { transport: transportRef.current?.() ?? null });
        setError(formatted.message);
        setIsPayloadTooLarge(formatted.isPayloadTooLarge);
        return [];
      }
    },
    [git, logLimit],
  );

  const loadDiff = useCallback(
    async (diffOptions?: { staged?: boolean; path?: string }): Promise<RemoteGitDiff | null> => {
      if (!git) return null;
      try {
        return await git.diff(diffOptions);
      } catch (cause) {
        const formatted = formatWorkspaceRpcError(cause, { transport: transportRef.current?.() ?? null });
        setError(formatted.message);
        setIsPayloadTooLarge(formatted.isPayloadTooLarge);
        return null;
      }
    },
    [git],
  );

  const loadMedia = useCallback(
    async (path: string, tree: string | null = null): Promise<RemoteGitMediaContent | null> => {
      if (!git) return null;
      try {
        return await git.mediaContent(path, tree);
      } catch (cause) {
        const formatted = formatWorkspaceRpcError(cause, { transport: transportRef.current?.() ?? null });
        setError(formatted.message);
        setIsPayloadTooLarge(formatted.isPayloadTooLarge);
        return null;
      }
    },
    [git],
  );

  const runStageOp = useCallback(
    async (method: "git.stage" | "git.unstage", paths: string[]): Promise<RemoteGitPathsResult | null> => {
      if (!git) return null;
      if (deviceScope !== null && !canExecuteMethod(method, deviceScope)) {
        setError(VIEWER_FORBIDDEN_MESSAGE);
        setIsForbidden(true);
        return null;
      }
      if (paths.length === 0) return { repo, paths: [] };
      setMutating(true);
      setError(null);
      setIsForbidden(false);
      setIsPayloadTooLarge(false);
      try {
        const result = method === "git.stage" ? await git.stage(paths) : await git.unstage(paths);
        setReloadTick((tick) => tick + 1);
        return result;
      } catch (cause) {
        const formatted = formatWorkspaceRpcError(cause, { transport: transportRef.current?.() ?? null });
        setError(formatted.message);
        setIsForbidden(formatted.isForbidden);
        setIsPayloadTooLarge(formatted.isPayloadTooLarge);
        return null;
      } finally {
        setMutating(false);
      }
    },
    [git, repo, deviceScope],
  );

  const stage = useCallback((paths: string[]) => runStageOp("git.stage", paths), [runStageOp]);
  const unstage = useCallback((paths: string[]) => runStageOp("git.unstage", paths), [runStageOp]);

  return {
    repositories,
    repo,
    setRepo,
    diffScope,
    setDiffScope,
    status,
    partitions,
    branches,
    currentBranch,
    defaultBranch,
    branchBase,
    branchDiffSize,
    commits,
    files,
    truncated,
    baseTree,
    headTree,
    loading,
    mutating,
    error,
    isPayloadTooLarge,
    isForbidden,
    capabilities,
    refresh,
    loadBranches,
    loadCommits,
    loadDiff,
    loadMedia,
    stage,
    unstage,
  };
}

// ---------------------------------------------------------------------------
// `useGitCommit`
// ---------------------------------------------------------------------------

export interface UseGitCommitOptions {
  deviceScope?: DeviceScope | null;
  transport?: () => "direct" | "relay" | null;
  onCommitted?: (result: RemoteGitCommitResult) => void;
}

export interface GitCommitSubmission {
  message: string;
  author: GitAuthor;
  paths?: string[];
  staged?: boolean;
  stagedCount?: number;
  expectedBranch?: string;
  expectedHead?: string;
}

export type GitCommitOutcome =
  | { ok: true; result: RemoteGitCommitResult }
  | { ok: false; code: string; message: string; isForbidden: boolean; isPayloadTooLarge: boolean };

export interface UseGitCommitResult {
  canCommit: boolean;
  committing: boolean;
  error: string | null;
  isForbidden: boolean;
  isPayloadTooLarge: boolean;
  lastCommit: RemoteGitCommitResult | null;
  commit(input: GitCommitSubmission): Promise<GitCommitOutcome>;
  resetError(): void;
}

export function useGitCommit(
  client: WorkspaceRpcClient | null,
  repo: string,
  options: UseGitCommitOptions = {},
): UseGitCommitResult {
  const { deviceScope = null, onCommitted } = options;
  const transportRef = useRef(options.transport);
  transportRef.current = options.transport;

  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isForbidden, setIsForbidden] = useState(false);
  const [isPayloadTooLarge, setIsPayloadTooLarge] = useState(false);
  const [lastCommit, setLastCommit] = useState<RemoteGitCommitResult | null>(null);

  const canCommit = useMemo(() => canExecuteMethod("git.commit", deviceScope), [deviceScope]);

  const resetError = useCallback(() => {
    setError(null);
    setIsForbidden(false);
    setIsPayloadTooLarge(false);
  }, []);

  const commit = useCallback(
    async (input: GitCommitSubmission): Promise<GitCommitOutcome> => {
      if (deviceScope !== null && !canExecuteMethod("git.commit", deviceScope)) {
        setError(VIEWER_FORBIDDEN_MESSAGE);
        setIsForbidden(true);
        setIsPayloadTooLarge(false);
        return {
          ok: false,
          code: "forbidden",
          message: VIEWER_FORBIDDEN_MESSAGE,
          isForbidden: true,
          isPayloadTooLarge: false,
        };
      }

      if (!client) {
        const message = "Connect to a workspace before committing.";
        setError(message);
        return { ok: false, code: "unavailable", message, isForbidden: false, isPayloadTooLarge: false };
      }

      const validation = validateCommitInput(input.message, input.author, {
        stagedOnly: input.staged,
        stagedCount: input.stagedCount,
        paths: input.paths,
      });
      if (!validation.valid) {
        setError(validation.message);
        setIsForbidden(false);
        setIsPayloadTooLarge(false);
        return {
          ok: false,
          code: "invalid_params",
          message: validation.message,
          isForbidden: false,
          isPayloadTooLarge: false,
        };
      }

      setCommitting(true);
      setError(null);
      setIsForbidden(false);
      setIsPayloadTooLarge(false);

      try {
        const git = new RemoteGit(client, repo);
        const result = await git.commit(input.message, input.author, {
          ...(input.paths !== undefined ? { paths: input.paths } : {}),
          ...(input.staged !== undefined ? { staged: input.staged } : {}),
          ...(input.expectedBranch !== undefined ? { expectedBranch: input.expectedBranch } : {}),
          ...(input.expectedHead !== undefined ? { expectedHead: input.expectedHead } : {}),
        });
        setLastCommit(result);
        onCommitted?.(result);
        return { ok: true, result };
      } catch (cause) {
        const formatted = formatWorkspaceRpcError(
          cause instanceof Error ? cause : new WorkspaceRpcError("git_failed", String(cause), "git.commit"),
          { transport: transportRef.current?.() ?? null },
        );
        setError(formatted.message);
        setIsForbidden(formatted.isForbidden);
        setIsPayloadTooLarge(formatted.isPayloadTooLarge);
        return {
          ok: false,
          code: formatted.code,
          message: formatted.message,
          isForbidden: formatted.isForbidden,
          isPayloadTooLarge: formatted.isPayloadTooLarge,
        };
      } finally {
        setCommitting(false);
      }
    },
    [client, repo, deviceScope, onCommitted],
  );

  return {
    canCommit,
    committing,
    error,
    isForbidden,
    isPayloadTooLarge,
    lastCommit,
    commit,
    resetError,
  };
}
