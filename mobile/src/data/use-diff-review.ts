/**
 * PRO-635: Data hooks and pure helpers for Inline Diff Review Comments,
 * Reviewed-Files Tracking (`diffReview: 1`), and Optimistic-Mtime Worktree File
 * Editing & File Tree Mutations (`fsWrite: 1`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MAX_FS_WRITE_BYTES,
  type DeviceScope,
  type FsDeleteResult,
  type FsMkdirResult,
  type FsRenameResult,
  type FsWriteParams,
  type FsWriteResult,
  type HostApi,
  type ReviewAddCommentParams,
  type ReviewComment,
  type ReviewDeleteCommentResult,
  type ReviewedFileEntry,
  type ReviewMutateCommentResult,
  type ReviewSetFileReviewedResult,
  type ReviewSubmitToAgentResult,
  type RpcMutationResult,
} from "./host-api";

export const DIFF_REVIEW_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer to review diffs and add inline comments from your phone.";
export const DIFF_REVIEW_FORBIDDEN_MESSAGE =
  "This paired device is view-only and cannot add or submit review comments.";
export const FS_WRITE_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer to edit or manage workspace files from your phone.";
export const FS_WRITE_FORBIDDEN_MESSAGE =
  "This paired device is view-only and cannot modify workspace files.";
export const FS_PATH_FORBIDDEN_MESSAGE =
  "File paths must stay inside the session worktree and cannot use absolute paths or parent traversal (..).";

export interface ReviewedProgress {
  reviewedCount: number;
  totalCount: number;
  percent: number;
  reviewedPaths: ReadonlySet<string>;
}

/** Compute `reviewedCount / totalCount` progress for a list of diff file paths. */
export function computeReviewedProgress(
  allPaths: readonly string[],
  reviewedFiles: readonly ReviewedFileEntry[],
): ReviewedProgress {
  const reviewedPaths = new Set(
    reviewedFiles.filter((entry) => entry.reviewed).map((entry) => entry.path),
  );
  const totalCount = allPaths.length;
  let reviewedCount = 0;
  for (const path of allPaths) {
    if (reviewedPaths.has(path)) reviewedCount += 1;
  }
  const percent = totalCount > 0 ? Math.round((reviewedCount / totalCount) * 100) : 0;
  return { reviewedCount, totalCount, percent, reviewedPaths };
}

/** Filter file entries by `hideReviewed` flag without mutating the input array. */
export function filterReviewedFiles<T extends { path: string }>(
  files: readonly T[],
  reviewedFiles: readonly ReviewedFileEntry[],
  hideReviewed: boolean,
): T[] {
  if (!hideReviewed) return [...files];
  const reviewedPaths = new Set(
    reviewedFiles.filter((entry) => entry.reviewed).map((entry) => entry.path),
  );
  return files.filter((file) => !reviewedPaths.has(file.path));
}

/** Group review comments by relative file path, ordered by startLine ascending. */
export function groupCommentsByPath(comments: readonly ReviewComment[]): Map<string, ReviewComment[]> {
  const map = new Map<string, ReviewComment[]>();
  for (const comment of comments) {
    const bucket = map.get(comment.path) ?? [];
    bucket.push(comment);
    map.set(comment.path, bucket);
  }
  for (const bucket of map.values()) {
    bucket.sort((a, b) => a.startLine - b.startLine || a.createdAt.localeCompare(b.createdAt));
  }
  return map;
}

/** True when a `fs.write` refusal indicates an optimistic concurrency mtime/etag conflict. */
export function isFsWriteConflict(result: RpcMutationResult<FsWriteResult>): boolean {
  return !result.ok && result.code === "conflict";
}

/**
 * Client-side worktree-relative path sanity check (mirrors Rust server confinement;
 * the host still enforces canonicalized confinement independently).
 */
export function isPathSafeRelative(path: string): boolean {
  const trimmed = path.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(trimmed)) return false;
  const segments = trimmed.split(/[\\/]+/);
  return !segments.some((segment) => segment === "..");
}

/** Validate UTF-8 payload byte size against Rust `fs.write` 384 KiB inline limit. */
export function validateFsWriteText(
  text: string,
): { ok: true; byteLength: number } | { ok: false; byteLength: number; message: string } {
  const byteLength = new TextEncoder().encode(text).length;
  if (byteLength > MAX_FS_WRITE_BYTES) {
    return {
      ok: false,
      byteLength,
      message: `File is ${Math.ceil(byteLength / 1024)} KiB, which exceeds the ${Math.floor(MAX_FS_WRITE_BYTES / 1024)} KiB mobile edit limit.`,
    };
  }
  return { ok: true, byteLength };
}

export interface UseDiffReviewOptions {
  path?: string;
  includeSent?: boolean;
  deviceScope?: DeviceScope | null;
  enabled?: boolean;
  onChanged?: () => void;
}

export interface DiffReviewController {
  supported: boolean;
  canDrive: boolean;
  canMutate: boolean;
  checking: boolean;
  loading: boolean;
  busy: boolean;
  error: string | null;
  comments: ReviewComment[];
  pendingCount: number;
  commentsByPath: Map<string, ReviewComment[]>;
  reviewedFiles: ReviewedFileEntry[];
  hideReviewed: boolean;
  setHideReviewed(hide: boolean): void;
  reviewedProgress(allPaths: readonly string[]): ReviewedProgress;
  filterFiles<T extends { path: string }>(files: readonly T[]): T[];
  clearError(): void;
  refresh(): Promise<void>;
  addComment(params: Omit<ReviewAddCommentParams, "sessionId">): Promise<RpcMutationResult<ReviewMutateCommentResult>>;
  updateComment(id: string, revision: number, note: string): Promise<RpcMutationResult<ReviewMutateCommentResult>>;
  deleteComment(id: string, revision: number): Promise<RpcMutationResult<ReviewDeleteCommentResult>>;
  setFileReviewed(path: string, reviewed: boolean, fingerprint?: string): Promise<RpcMutationResult<ReviewSetFileReviewedResult>>;
  submitToAgent(tabId: string, options?: { commentIds?: string[]; preamble?: string }): Promise<RpcMutationResult<ReviewSubmitToAgentResult>>;
}

/**
 * Capability-gated (`diffReview: 1`) and Driver-gated controller for PRO-635
 * inline diff review comments and reviewed-files tracking.
 */
export function useDiffReview(
  api: HostApi | null | undefined,
  sessionId: string | null | undefined,
  options: UseDiffReviewOptions = {},
): DiffReviewController {
  const { path, includeSent = true, deviceScope, enabled = true, onChanged } = options;
  const [supported, setSupported] = useState(false);
  const [resolvedCanDrive, setResolvedCanDrive] = useState<boolean>(deviceScope === "driver");
  const [checking, setChecking] = useState<boolean>(Boolean(api && enabled));
  const [loading, setLoading] = useState(false);
  const [pendingOps, setPendingOps] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [comments, setComments] = useState<ReviewComment[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [reviewedFiles, setReviewedFiles] = useState<ReviewedFileEntry[]>([]);
  const [hideReviewed, setHideReviewed] = useState(false);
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
        const [hasReview, drive] = await Promise.all([
          api.hasDiffReview().catch(() => false),
          deviceScope !== undefined ? Promise.resolve(deviceScope === "driver") : api.canDrive().catch(() => false),
        ]);
        if (cancelled) return;
        setSupported(hasReview);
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

  const refresh = useCallback(async () => {
    if (!api || !sessionId || !supported || !enabled) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [commentRes, reviewedRes] = await Promise.all([
        api.reviewListComments({ sessionId, path, includeSent }),
        api.reviewReviewedFiles({ sessionId }),
      ]);
      if (seq !== seqRef.current) return;
      setComments(commentRes.comments);
      setPendingCount(commentRes.pendingCount);
      setReviewedFiles(reviewedRes.files);
    } catch (cause: unknown) {
      if (seq !== seqRef.current) return;
      setError(cause instanceof Error ? cause.message : "Could not load diff review state.");
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [api, sessionId, supported, enabled, path, includeSent]);

  useEffect(() => {
    if (supported && enabled && sessionId) {
      void refresh();
    }
  }, [supported, enabled, sessionId, refresh]);

  const checkGate = useCallback((): { ok: true } | { ok: false; message: string; code: string } => {
    if (!api || !sessionId || !supported) {
      return { ok: false, message: DIFF_REVIEW_UNAVAILABLE_MESSAGE, code: "unavailable" };
    }
    if (!canDrive) {
      return { ok: false, message: DIFF_REVIEW_FORBIDDEN_MESSAGE, code: "forbidden" };
    }
    return { ok: true };
  }, [api, sessionId, supported, canDrive]);

  const runMutation = useCallback(
    async <T,>(fn: (host: HostApi, sid: string) => Promise<RpcMutationResult<T>>, apply: (value: T) => void): Promise<RpcMutationResult<T>> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return gate;
      }
      setPendingOps((n) => n + 1);
      setError(null);
      try {
        const res = await fn(api!, sessionId!);
        if (res.ok) {
          apply(res.value);
          onChanged?.();
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Review update failed.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingOps((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, checkGate, onChanged],
  );

  const addComment = useCallback(
    (params: Omit<ReviewAddCommentParams, "sessionId">) =>
      runMutation(
        (host, sid) => host.reviewAddComment({ ...params, sessionId: sid }),
        (val) => {
          setComments(val.comments);
          setPendingCount(val.pendingCount);
        },
      ),
    [runMutation],
  );

  const updateComment = useCallback(
    (id: string, revision: number, note: string) =>
      runMutation(
        (host, sid) => host.reviewUpdateComment({ sessionId: sid, id, revision, note }),
        (val) => {
          setComments(val.comments);
          setPendingCount(val.pendingCount);
        },
      ),
    [runMutation],
  );

  const deleteComment = useCallback(
    (id: string, revision: number) =>
      runMutation(
        (host, sid) => host.reviewDeleteComment({ sessionId: sid, id, revision }),
        (val) => {
          setComments(val.comments);
          setPendingCount(val.pendingCount);
        },
      ),
    [runMutation],
  );

  const setFileReviewed = useCallback(
    (filePath: string, reviewed: boolean, fingerprint?: string) =>
      runMutation(
        (host, sid) => host.reviewSetFileReviewed({ sessionId: sid, path: filePath, reviewed, fingerprint }),
        (val) => {
          setReviewedFiles(val.files);
        },
      ),
    [runMutation],
  );

  const submitToAgent = useCallback(
    (tabId: string, submitOpts?: { commentIds?: string[]; preamble?: string }) =>
      runMutation(
        (host, sid) => host.reviewSubmitToAgent({
          sessionId: sid,
          tabId,
          commentIds: submitOpts?.commentIds,
          preamble: submitOpts?.preamble,
        }),
        (val) => {
          setComments(val.comments);
          setPendingCount(val.pendingCount);
        },
      ),
    [runMutation],
  );

  const commentsByPath = useMemo(() => groupCommentsByPath(comments), [comments]);
  const reviewedProgress = useCallback(
    (allPaths: readonly string[]) => computeReviewedProgress(allPaths, reviewedFiles),
    [reviewedFiles],
  );
  const filterFiles = useCallback(
    <T extends { path: string }>(files: readonly T[]) => filterReviewedFiles(files, reviewedFiles, hideReviewed),
    [reviewedFiles, hideReviewed],
  );
  const clearError = useCallback(() => setError(null), []);

  return {
    supported,
    canDrive,
    canMutate,
    checking,
    loading,
    busy: pendingOps > 0,
    error,
    comments,
    pendingCount,
    commentsByPath,
    reviewedFiles,
    hideReviewed,
    setHideReviewed,
    reviewedProgress,
    filterFiles,
    clearError,
    refresh,
    addComment,
    updateComment,
    deleteComment,
    setFileReviewed,
    submitToAgent,
  };
}

export interface FsWriteConflictState {
  path: string;
  message: string;
}

export interface UseWorktreeFileMutationsOptions {
  deviceScope?: DeviceScope | null;
  onChanged?: () => void;
}

export interface WorktreeFileMutationsController {
  supported: boolean;
  canDrive: boolean;
  canMutate: boolean;
  checking: boolean;
  busy: boolean;
  error: string | null;
  conflict: FsWriteConflictState | null;
  clearError(): void;
  clearConflict(): void;
  writeFile(params: Omit<FsWriteParams, "sessionId">): Promise<RpcMutationResult<FsWriteResult>>;
  /** Explicit user-confirmed overwrite after an external-edit conflict (`expectedMtimeMs`/`expectedEtag` omitted). */
  overwriteFile(path: string, text: string, createParents?: boolean): Promise<RpcMutationResult<FsWriteResult>>;
  mkdir(path: string, recursive?: boolean): Promise<RpcMutationResult<FsMkdirResult>>;
  rename(from: string, to: string): Promise<RpcMutationResult<FsRenameResult>>;
  deletePath(path: string, recursive?: boolean): Promise<RpcMutationResult<FsDeleteResult>>;
}

/**
 * Capability-gated (`fsWrite: 1`) and Driver-gated controller for worktree-confined
 * `fs.write` (with optimistic mtime/etag conflict detection), `fs.mkdir`, `fs.rename`, and `fs.delete`.
 */
export function useWorktreeFileMutations(
  api: HostApi | null | undefined,
  sessionId: string | null | undefined,
  options: UseWorktreeFileMutationsOptions = {},
): WorktreeFileMutationsController {
  const { deviceScope, onChanged } = options;
  const [supported, setSupported] = useState(false);
  const [resolvedCanDrive, setResolvedCanDrive] = useState<boolean>(deviceScope === "driver");
  const [checking, setChecking] = useState<boolean>(Boolean(api));
  const [pendingOps, setPendingOps] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<FsWriteConflictState | null>(null);

  const canDrive = deviceScope !== undefined ? deviceScope === "driver" : resolvedCanDrive;
  const canMutate = supported && canDrive;

  useEffect(() => {
    if (!api) {
      setSupported(false);
      setResolvedCanDrive(false);
      setChecking(false);
      return;
    }
    let cancelled = false;
    const check = async () => {
      setChecking(true);
      try {
        const [hasWrite, drive] = await Promise.all([
          api.hasFsWrite().catch(() => false),
          deviceScope !== undefined ? Promise.resolve(deviceScope === "driver") : api.canDrive().catch(() => false),
        ]);
        if (cancelled) return;
        setSupported(hasWrite);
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
  }, [api, deviceScope]);

  const checkGate = useCallback((): { ok: true } | { ok: false; message: string; code: string } => {
    if (!api || !supported) {
      return { ok: false, message: FS_WRITE_UNAVAILABLE_MESSAGE, code: "unavailable" };
    }
    if (!canDrive) {
      return { ok: false, message: FS_WRITE_FORBIDDEN_MESSAGE, code: "forbidden" };
    }
    return { ok: true };
  }, [api, supported, canDrive]);

  const writeFile = useCallback(
    async (params: Omit<FsWriteParams, "sessionId">): Promise<RpcMutationResult<FsWriteResult>> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return gate;
      }
      if (!isPathSafeRelative(params.path)) {
        setError(FS_PATH_FORBIDDEN_MESSAGE);
        return { ok: false, message: FS_PATH_FORBIDDEN_MESSAGE, code: "path_forbidden" };
      }
      if (params.text !== undefined) {
        const sizeCheck = validateFsWriteText(params.text);
        if (!sizeCheck.ok) {
          setError(sizeCheck.message);
          return { ok: false, message: sizeCheck.message, code: "too_large" };
        }
      }
      setPendingOps((n) => n + 1);
      setError(null);
      setConflict(null);
      try {
        const res = await api!.fsWrite({ ...params, sessionId: sessionId ?? undefined });
        if (res.ok) {
          onChanged?.();
        } else if (isFsWriteConflict(res)) {
          setConflict({ path: params.path, message: res.message });
          setError(res.message);
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Could not save file.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingOps((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, checkGate, onChanged],
  );

  const overwriteFile = useCallback(
    (path: string, text: string, createParents?: boolean) =>
      writeFile({ path, text, createParents }),
    [writeFile],
  );

  const mkdir = useCallback(
    async (path: string, recursive = true): Promise<RpcMutationResult<FsMkdirResult>> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return gate;
      }
      if (!isPathSafeRelative(path)) {
        setError(FS_PATH_FORBIDDEN_MESSAGE);
        return { ok: false, message: FS_PATH_FORBIDDEN_MESSAGE, code: "path_forbidden" };
      }
      setPendingOps((n) => n + 1);
      setError(null);
      try {
        const res = await api!.fsMkdir({ sessionId: sessionId ?? undefined, path, recursive });
        if (res.ok) onChanged?.();
        else setError(res.message);
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Could not create folder.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingOps((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, checkGate, onChanged],
  );

  const rename = useCallback(
    async (from: string, to: string): Promise<RpcMutationResult<FsRenameResult>> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return gate;
      }
      if (!isPathSafeRelative(from) || !isPathSafeRelative(to)) {
        setError(FS_PATH_FORBIDDEN_MESSAGE);
        return { ok: false, message: FS_PATH_FORBIDDEN_MESSAGE, code: "path_forbidden" };
      }
      setPendingOps((n) => n + 1);
      setError(null);
      try {
        const res = await api!.fsRename({ sessionId: sessionId ?? undefined, from, to });
        if (res.ok) onChanged?.();
        else setError(res.message);
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Could not rename entry.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingOps((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, checkGate, onChanged],
  );

  const deletePath = useCallback(
    async (path: string, recursive = false): Promise<RpcMutationResult<FsDeleteResult>> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return gate;
      }
      if (!isPathSafeRelative(path)) {
        setError(FS_PATH_FORBIDDEN_MESSAGE);
        return { ok: false, message: FS_PATH_FORBIDDEN_MESSAGE, code: "path_forbidden" };
      }
      setPendingOps((n) => n + 1);
      setError(null);
      try {
        const res = await api!.fsDelete({ sessionId: sessionId ?? undefined, path, recursive });
        if (res.ok) onChanged?.();
        else setError(res.message);
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Could not delete entry.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingOps((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, checkGate, onChanged],
  );

  const clearError = useCallback(() => setError(null), []);
  const clearConflict = useCallback(() => setConflict(null), []);

  return {
    supported,
    canDrive,
    canMutate,
    checking,
    busy: pendingOps > 0,
    error,
    conflict,
    clearError,
    clearConflict,
    writeFile,
    overwriteFile,
    mkdir,
    rename,
    deletePath,
  };
}
