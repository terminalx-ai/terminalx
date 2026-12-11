/**
 * PRO-634: Data hooks and pure helpers for PRs, CI Checks, Paginated Check Logs,
 * PR Conversation & Review Threads, Graphite/GitHub Stacks, Git Sync, and Merge Conflicts.
 *
 * Strictly gated on `sync.capabilities.gitNetworkPr === 1` and Driver scope for mutations.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DeviceScope,
  GitAbortMergeParams,
  GitAbortMergeResult,
  GitCheckoutParams,
  GitCheckoutResult,
  GitConflictsResult,
  GitDiscardParams,
  GitDiscardResult,
  GitFetchParams,
  GitFetchResult,
  GitPullParams,
  GitPullResult,
  GitPushParams,
  GitPushResult,
  GitRenameBranchParams,
  GitRenameBranchResult,
  HostApi,
  PrCheck,
  PrCheckLogResult,
  PrChecksResult,
  PrChecksSummary,
  PrCommentResult,
  PrConversation,
  PrCreateParams,
  PrCreateResult,
  PrInfoResult,
  PrMarkReadyResult,
  PrMergeResult,
  PrMergeStrategy,
  PrReplyThreadResult,
  PrReviewThread,
  PrReviewThreadsResult,
  PrSetAutopilotResult,
  PrStackResult,
  PullRequest,
  RpcMutationResult,
  SendResult,
} from "./host-api";

export const PR_SYNC_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer to manage pull requests, CI checks, and Git sync from your phone.";
export const PR_SYNC_FORBIDDEN_MESSAGE =
  "This paired device is view-only and cannot push, merge, or modify pull requests.";
export const PROTECTED_BRANCH_FORCE_PUSH_MESSAGE =
  "Force-pushing to a protected or default branch is not allowed from mobile.";

const DEFAULT_PROTECTED_BRANCHES = new Set(["main", "master"]);
const DEFAULT_LOG_PAGE_LINES = 400;
const DEFAULT_FIX_PROMPT_MAX_LOG_CHARS = 6_000;

/**
 * Matches Rust `git.push` policy: rejects `force` / `forceWithLease` against
 * `main`, `master`, or the repository's default branch.
 */
export function isProtectedBranch(branch: string | null | undefined, defaultBranch?: string | null): boolean {
  const normalized = branch?.trim().toLowerCase();
  if (!normalized) return false;
  if (DEFAULT_PROTECTED_BRANCHES.has(normalized)) return true;
  const def = defaultBranch?.trim().toLowerCase();
  return Boolean(def && normalized === def);
}

/** Local summary helper for CI check lists. */
export function summarizePrChecks(checks: readonly PrCheck[]): PrChecksSummary {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let skipped = 0;
  for (const check of checks) {
    const state = check.state.toUpperCase();
    if (state === "SUCCESS" || state === "PASS" || state === "PASSED" || state === "COMPLETED") {
      passed += 1;
    } else if (
      state === "FAILURE" ||
      state === "ERROR" ||
      state === "FAILED" ||
      state === "TIMED_OUT" ||
      state === "ACTION_REQUIRED" ||
      state === "STARTUP_FAILURE"
    ) {
      failed += 1;
    } else if (state === "SKIPPED" || state === "NEUTRAL" || state === "CANCELLED" || state === "STALE") {
      skipped += 1;
    } else {
      pending += 1;
    }
  }
  return { total: checks.length, passed, failed, pending, skipped };
}

export interface FormatFixCheckErrorsInput {
  prNumber?: number | null;
  prUrl?: string | null;
  checkName?: string | null;
  failedChecks?: readonly PrCheck[];
  logExcerpt?: string | null;
  maxExcerptChars?: number;
}

/**
 * Deterministic prompt formatter for "Ask agent to fix errors" on failing CI checks.
 */
export function formatFixCheckErrorsPrompt(input: FormatFixCheckErrorsInput): string {
  const lines: string[] = [];
  const prRef = input.prNumber ? `PR #${input.prNumber}` : "the current pull request";
  lines.push(`Please investigate and fix the failing CI checks on ${prRef}.`);
  if (input.prUrl?.trim()) {
    lines.push(`PR URL: ${input.prUrl.trim()}`);
  }
  if (input.checkName?.trim()) {
    lines.push(`Focused check: ${input.checkName.trim()}`);
  }
  const failing = [...(input.failedChecks ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  if (failing.length > 0) {
    lines.push("", "Failing checks:");
    for (const check of failing) {
      const detail = check.summary?.trim() ? ` — ${check.summary.trim()}` : "";
      lines.push(`- ${check.name} (${check.state})${detail}`);
    }
  }
  const rawLog = input.logExcerpt?.trim();
  if (rawLog) {
    const maxChars = Math.max(200, input.maxExcerptChars ?? DEFAULT_FIX_PROMPT_MAX_LOG_CHARS);
    const trimmedLog = rawLog.length > maxChars
      ? `... (truncated, showing last ${maxChars} chars)\n${rawLog.slice(rawLog.length - maxChars)}`
      : rawLog;
    lines.push("", "Relevant CI log output:", "```text", trimmedLog, "```");
  }
  lines.push("", "After fixing the issue, run the relevant tests/checks locally and summarize the root cause and fix.");
  return lines.join("\n");
}

export interface FormatUnresolvedReviewThreadsInput {
  prNumber?: number | null;
  prUrl?: string | null;
  threads: readonly PrReviewThread[];
}

/**
 * Deterministic prompt formatter for "Send unresolved review threads to agent".
 * Filters to unresolved threads and sorts deterministically by file path, line, and thread ID.
 */
export function formatUnresolvedReviewThreadsPrompt(input: FormatUnresolvedReviewThreadsInput): string {
  const unresolved = input.threads
    .filter((thread) => !thread.isResolved)
    .sort((left, right) => {
      const pathCmp = left.path.localeCompare(right.path);
      if (pathCmp !== 0) return pathCmp;
      const leftLine = left.line ?? left.originalLine ?? 0;
      const rightLine = right.line ?? right.originalLine ?? 0;
      if (leftLine !== rightLine) return leftLine - rightLine;
      return left.id.localeCompare(right.id);
    });

  if (unresolved.length === 0) {
    return "";
  }

  const prRef = input.prNumber ? `PR #${input.prNumber}` : "this pull request";
  const lines: string[] = [
    `Please address the following ${unresolved.length} unresolved review ${unresolved.length === 1 ? "thread" : "threads"} on ${prRef}:`,
  ];
  if (input.prUrl?.trim()) {
    lines.push(`PR URL: ${input.prUrl.trim()}`);
  }

  for (let i = 0; i < unresolved.length; i += 1) {
    const thread = unresolved[i]!;
    const lineNum = thread.line ?? thread.originalLine;
    const location = lineNum !== null ? `${thread.path}:${lineNum}` : thread.path;
    const outdatedTag = thread.isOutdated ? " (outdated)" : "";
    lines.push("", `${i + 1}. \`${location}\`${outdatedTag}`);
    for (const comment of thread.comments) {
      const author = comment.author?.login ?? comment.author?.name ?? "reviewer";
      lines.push(`   - @${author}: ${comment.body.trim()}`);
    }
  }

  lines.push("", "Apply the requested changes, verify tests pass, and summarize how each thread was addressed.");
  return lines.join("\n");
}

export interface FormatResolveConflictsInput {
  conflicts: GitConflictsResult;
  branch?: string | null;
}

/**
 * Deterministic prompt formatter for "Ask agent to resolve conflicts".
 */
export function formatResolveConflictsPrompt(input: FormatResolveConflictsInput): string {
  const { conflicts } = input;
  const conflictedFiles = [...(conflicts.merge?.conflicted ?? [])].sort((a, b) => a.localeCompare(b));
  const operation = conflicts.operation ?? "merge";
  const branch = input.branch ?? conflicts.merge?.branch ?? null;
  const header = branch
    ? `Please resolve the active Git ${operation} conflicts on branch \`${branch}\`.`
    : `Please resolve the active Git ${operation} conflicts in this workspace.`;
  const lines: string[] = [header];

  if (conflictedFiles.length > 0) {
    lines.push("", `Conflicted files (${conflictedFiles.length}):`);
    for (const file of conflictedFiles) {
      const count = conflicts.merge?.conflictCounts?.[file];
      const suffix = typeof count === "number" && count > 0
        ? ` (${count} ${count === 1 ? "conflict" : "conflicts"})`
        : "";
      lines.push(`- \`${file}\`${suffix}`);
    }
  } else if (conflicts.conflictFile) {
    lines.push("", `Conflicted file: \`${conflicts.conflictFile.path}\` (${conflicts.conflictFile.blocks.length} blocks)`);
  }

  lines.push(
    "",
    "Preserve intended changes from both sides where appropriate, remove all conflict markers, run tests/typecheck to verify the resolution, and report the result.",
  );
  return lines.join("\n");
}

export interface UsePrSyncOptions {
  repo?: string;
  defaultBranch?: string | null;
  number?: number;
  url?: string;
  deviceScope?: DeviceScope | null;
  enabled?: boolean;
  onMutated?: () => void;
}

export interface PrSyncController {
  supported: boolean;
  canDrive: boolean;
  canMutate: boolean;
  checking: boolean;
  loading: boolean;
  busy: boolean;
  error: string | null;
  info: PrInfoResult | null;
  pr: PullRequest | null;
  checks: PrChecksResult | null;
  stack: PrStackResult | null;
  conflicts: GitConflictsResult | null;
  hasConflicts: boolean;
  conversation: PrConversation | null;
  reviewThreads: PrReviewThreadsResult | null;
  clearError(): void;
  refresh(): Promise<void>;
  loadConversation(prUrl?: string): Promise<PrConversation | null>;
  loadReviewThreads(prUrl?: string, unresolvedOnly?: boolean): Promise<PrReviewThreadsResult | null>;
  createPr(params: Omit<PrCreateParams, "sessionId">): Promise<RpcMutationResult<PrCreateResult>>;
  markReady(number: number, url?: string): Promise<RpcMutationResult<PrMarkReadyResult>>;
  mergePr(number: number, strategy: PrMergeStrategy, options?: { url?: string; headSha?: string }): Promise<RpcMutationResult<PrMergeResult>>;
  commentOnPr(number: number, body: string): Promise<RpcMutationResult<PrCommentResult>>;
  replyToThread(prUrl: string, threadId: string, body: string, resolve?: boolean): Promise<RpcMutationResult<PrReplyThreadResult>>;
  setAutopilot(number: number, enable: boolean, options?: { method?: PrMergeStrategy; url?: string }): Promise<RpcMutationResult<PrSetAutopilotResult>>;
  push(params?: Omit<GitPushParams, "sessionId">): Promise<RpcMutationResult<GitPushResult>>;
  pull(params?: Omit<GitPullParams, "sessionId">): Promise<RpcMutationResult<GitPullResult>>;
  fetch(params?: Omit<GitFetchParams, "sessionId">): Promise<RpcMutationResult<GitFetchResult>>;
  checkout(params: Omit<GitCheckoutParams, "sessionId">): Promise<RpcMutationResult<GitCheckoutResult>>;
  renameBranch(params: Omit<GitRenameBranchParams, "sessionId">): Promise<RpcMutationResult<GitRenameBranchResult>>;
  discard(params?: Omit<GitDiscardParams, "sessionId">): Promise<RpcMutationResult<GitDiscardResult>>;
  abortMerge(params?: Omit<GitAbortMergeParams, "sessionId">): Promise<RpcMutationResult<GitAbortMergeResult>>;
  askAgentToFixChecks(tabId: string, input?: { checkName?: string | null; logExcerpt?: string | null }): Promise<SendResult>;
  sendUnresolvedThreadsToAgent(tabId: string, threads?: readonly PrReviewThread[]): Promise<SendResult>;
  askAgentToResolveConflicts(tabId: string): Promise<SendResult>;
}

/**
 * Capability-gated (`gitNetworkPr: 1`) and Driver-gated controller for PRO-634.
 */
export function usePrSync(
  api: HostApi | null | undefined,
  sessionId: string | null | undefined,
  options: UsePrSyncOptions = {},
): PrSyncController {
  const { repo, defaultBranch, number, url, deviceScope, enabled = true, onMutated } = options;
  const [supported, setSupported] = useState(false);
  const [resolvedCanDrive, setResolvedCanDrive] = useState<boolean>(deviceScope === "driver");
  const [checking, setChecking] = useState<boolean>(Boolean(api && enabled));
  const [loading, setLoading] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<PrInfoResult | null>(null);
  const [checks, setChecks] = useState<PrChecksResult | null>(null);
  const [stack, setStack] = useState<PrStackResult | null>(null);
  const [conflicts, setConflicts] = useState<GitConflictsResult | null>(null);
  const [conversation, setConversation] = useState<PrConversation | null>(null);
  const [reviewThreads, setReviewThreads] = useState<PrReviewThreadsResult | null>(null);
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
        const [hasPr, drive] = await Promise.all([
          api.hasGitNetworkPr().catch(() => false),
          deviceScope !== undefined ? Promise.resolve(deviceScope === "driver") : api.canDrive().catch(() => false),
        ]);
        if (cancelled) return;
        setSupported(hasPr);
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
      const [prInfoResult, stackResult, conflictsResult] = await Promise.all([
        api.prInfo({ sessionId, number, url }),
        api.prStack({ sessionId, number }).catch(() => null),
        api.gitConflicts({ sessionId, repo }).catch(() => null),
      ]);
      if (seq !== seqRef.current) return;
      setInfo(prInfoResult);
      setStack(stackResult);
      setConflicts(conflictsResult);

      if (prInfoResult.pr) {
        const checksResult = await api
          .prChecks({ sessionId, number: prInfoResult.pr.number, url: prInfoResult.pr.url })
          .catch(() => null);
        if (seq !== seqRef.current) return;
        setChecks(checksResult);
      } else {
        setChecks(null);
      }
    } catch (cause: unknown) {
      if (seq !== seqRef.current) return;
      setError(cause instanceof Error ? cause.message : "Could not load PR and Git status.");
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [api, sessionId, supported, enabled, number, url, repo]);

  useEffect(() => {
    if (supported && enabled && sessionId) {
      void refresh();
    }
  }, [supported, enabled, sessionId, refresh]);

  const loadConversation = useCallback(async (prUrl?: string): Promise<PrConversation | null> => {
    const targetUrl = prUrl ?? info?.pr?.url;
    if (!api || !sessionId || !supported || !targetUrl) return null;
    try {
      const result = await api.prConversation({ sessionId, prUrl: targetUrl });
      setConversation(result.conversation);
      return result.conversation;
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not load PR conversation.");
      return null;
    }
  }, [api, sessionId, supported, info?.pr?.url]);

  const loadReviewThreads = useCallback(
    async (prUrl?: string, unresolvedOnly?: boolean): Promise<PrReviewThreadsResult | null> => {
      const targetUrl = prUrl ?? info?.pr?.url;
      if (!api || !sessionId || !supported || !targetUrl) return null;
      try {
        const result = await api.prReviewThreads({ sessionId, prUrl: targetUrl, unresolvedOnly });
        setReviewThreads(result);
        return result;
      } catch (cause: unknown) {
        setError(cause instanceof Error ? cause.message : "Could not load review threads.");
        return null;
      }
    },
    [api, sessionId, supported, info?.pr?.url],
  );

  const checkGate = useCallback((): { ok: true } | { ok: false; message: string; code: string } => {
    if (!api || !sessionId || !supported) {
      return { ok: false, message: PR_SYNC_UNAVAILABLE_MESSAGE, code: "unavailable" };
    }
    if (!canDrive) {
      return { ok: false, message: PR_SYNC_FORBIDDEN_MESSAGE, code: "forbidden" };
    }
    return { ok: true };
  }, [api, sessionId, supported, canDrive]);

  const runMutation = useCallback(
    async <T,>(fn: (host: HostApi, sid: string) => Promise<RpcMutationResult<T>>, refreshAfter = true): Promise<RpcMutationResult<T>> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return gate;
      }
      setPendingCount((n) => n + 1);
      setError(null);
      try {
        const res = await fn(api!, sessionId!);
        if (res.ok) {
          onMutated?.();
          if (refreshAfter) void refresh();
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "The operation failed.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingCount((n) => Math.max(0, n - 1));
      }
    },
    [api, sessionId, checkGate, onMutated, refresh],
  );

  const createPr = useCallback(
    (params: Omit<PrCreateParams, "sessionId">) =>
      runMutation((host, sid) => host.prCreate({ ...params, sessionId: sid })),
    [runMutation],
  );

  const markReady = useCallback(
    (prNumber: number, prUrl?: string) =>
      runMutation((host, sid) => host.prMarkReady({ sessionId: sid, number: prNumber, url: prUrl })),
    [runMutation],
  );

  const mergePr = useCallback(
    (prNumber: number, strategy: PrMergeStrategy, mergeOpts?: { url?: string; headSha?: string }) =>
      runMutation((host, sid) => host.prMerge({
        sessionId: sid,
        number: prNumber,
        strategy,
        url: mergeOpts?.url,
        headSha: mergeOpts?.headSha,
      })),
    [runMutation],
  );

  const commentOnPr = useCallback(
    (prNumber: number, body: string) =>
      runMutation((host, sid) => host.prComment({ sessionId: sid, number: prNumber, body }), false),
    [runMutation],
  );

  const replyToThread = useCallback(
    (prUrl: string, threadId: string, body: string, resolve?: boolean) =>
      runMutation((host, sid) => host.prReplyThread({ sessionId: sid, prUrl, threadId, body, resolve }), false),
    [runMutation],
  );

  const setAutopilot = useCallback(
    (prNumber: number, enable: boolean, autoOpts?: { method?: PrMergeStrategy; url?: string }) =>
      runMutation((host, sid) => host.prSetAutopilot({
        sessionId: sid,
        number: prNumber,
        enable,
        method: autoOpts?.method,
        url: autoOpts?.url,
      })),
    [runMutation],
  );

  const push = useCallback(
    async (params: Omit<GitPushParams, "sessionId"> = {}): Promise<RpcMutationResult<GitPushResult>> => {
      const targetBranch = params.branch ?? info?.branch;
      if ((params.force || params.forceWithLease) && isProtectedBranch(targetBranch, defaultBranch)) {
        setError(PROTECTED_BRANCH_FORCE_PUSH_MESSAGE);
        return { ok: false, message: PROTECTED_BRANCH_FORCE_PUSH_MESSAGE, code: "forbidden" };
      }
      return runMutation((host, sid) => host.gitPush({ repo, ...params, sessionId: sid }));
    },
    [info?.branch, defaultBranch, repo, runMutation],
  );

  const pull = useCallback(
    (params: Omit<GitPullParams, "sessionId"> = {}) =>
      runMutation((host, sid) => host.gitPull({ repo, ...params, sessionId: sid })),
    [repo, runMutation],
  );

  const fetch = useCallback(
    (params: Omit<GitFetchParams, "sessionId"> = {}) =>
      runMutation((host, sid) => host.gitFetch({ repo, ...params, sessionId: sid }), false),
    [repo, runMutation],
  );

  const checkout = useCallback(
    (params: Omit<GitCheckoutParams, "sessionId">) =>
      runMutation((host, sid) => host.gitCheckout({ repo, ...params, sessionId: sid })),
    [repo, runMutation],
  );

  const renameBranch = useCallback(
    (params: Omit<GitRenameBranchParams, "sessionId">) =>
      runMutation((host, sid) => host.gitRenameBranch({ repo, ...params, sessionId: sid })),
    [repo, runMutation],
  );

  const discard = useCallback(
    (params: Omit<GitDiscardParams, "sessionId"> = {}) =>
      runMutation((host, sid) => host.gitDiscard({ repo, ...params, sessionId: sid })),
    [repo, runMutation],
  );

  const abortMerge = useCallback(
    (params: Omit<GitAbortMergeParams, "sessionId"> = {}) =>
      runMutation((host, sid) => host.gitAbortMerge({ repo, ...params, sessionId: sid })),
    [repo, runMutation],
  );

  const askAgentToFixChecks = useCallback(
    async (tabId: string, input?: { checkName?: string | null; logExcerpt?: string | null }): Promise<SendResult> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return { sent: false, message: gate.message, code: gate.code };
      }
      const allChecks = checks?.checks ?? info?.pr?.checks ?? [];
      const failedChecks = allChecks.filter((c) => {
        const s = c.state.toUpperCase();
        return s === "FAILURE" || s === "ERROR" || s === "FAILED" || s === "TIMED_OUT";
      });
      const prompt = formatFixCheckErrorsPrompt({
        prNumber: info?.pr?.number ?? checks?.prNumber ?? null,
        prUrl: info?.pr?.url ?? checks?.prUrl ?? null,
        checkName: input?.checkName ?? null,
        failedChecks,
        logExcerpt: input?.logExcerpt ?? null,
      });
      return api!.sendSession(tabId, prompt);
    },
    [api, checkGate, checks, info?.pr],
  );

  const sendUnresolvedThreadsToAgent = useCallback(
    async (tabId: string, threadsOverride?: readonly PrReviewThread[]): Promise<SendResult> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return { sent: false, message: gate.message, code: gate.code };
      }
      const source = threadsOverride ?? reviewThreads?.threads ?? [];
      const prompt = formatUnresolvedReviewThreadsPrompt({
        prNumber: info?.pr?.number ?? null,
        prUrl: info?.pr?.url ?? reviewThreads?.url ?? null,
        threads: source,
      });
      if (!prompt) {
        return { sent: false, message: "There are no unresolved review threads to send.", code: "invalid_params" };
      }
      return api!.sendSession(tabId, prompt);
    },
    [api, checkGate, info?.pr, reviewThreads],
  );

  const askAgentToResolveConflicts = useCallback(
    async (tabId: string): Promise<SendResult> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return { sent: false, message: gate.message, code: gate.code };
      }
      if (!conflicts || (!conflicts.merge?.conflicted.length && !conflicts.conflictFile)) {
        return { sent: false, message: "No active merge conflicts were detected.", code: "invalid_params" };
      }
      const prompt = formatResolveConflictsPrompt({ conflicts, branch: info?.branch });
      return api!.sendSession(tabId, prompt);
    },
    [api, checkGate, conflicts, info?.branch],
  );

  const clearError = useCallback(() => setError(null), []);
  const hasConflicts = Boolean(conflicts?.merge?.conflicted.length || conflicts?.conflictFile);

  return {
    supported,
    canDrive,
    canMutate,
    checking,
    loading,
    busy: pendingCount > 0,
    error,
    info,
    pr: info?.pr ?? null,
    checks,
    stack,
    conflicts,
    hasConflicts,
    conversation,
    reviewThreads,
    clearError,
    refresh,
    loadConversation,
    loadReviewThreads,
    createPr,
    markReady,
    mergePr,
    commentOnPr,
    replyToThread,
    setAutopilot,
    push,
    pull,
    fetch,
    checkout,
    renameBranch,
    discard,
    abortMerge,
    askAgentToFixChecks,
    sendUnresolvedThreadsToAgent,
    askAgentToResolveConflicts,
  };
}

export interface UsePrCheckLogOptions {
  checkUrl?: string;
  failedOnly?: boolean;
  stripAnsi?: boolean;
  pageLines?: number;
  initialTailLines?: number;
  enabled?: boolean;
}

export interface PrCheckLogController {
  lines: string[];
  text: string;
  totalLines: number;
  offsetLines: number;
  nextOffset: number | null;
  hasMore: boolean;
  truncated: boolean;
  upstreamTruncated: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  reload(): Promise<PrCheckLogResult | null>;
  loadMore(): Promise<PrCheckLogResult | null>;
  loadTail(tailLines?: number): Promise<PrCheckLogResult | null>;
}

/**
 * Paginated & tailed check log loader wrapping `pr.checkLog` (bounded well under Relay 1 MiB limit).
 */
export function usePrCheckLog(
  api: HostApi | null | undefined,
  sessionId: string | null | undefined,
  prUrl: string | null | undefined,
  options: UsePrCheckLogOptions = {},
): PrCheckLogController {
  const {
    checkUrl,
    failedOnly = false,
    stripAnsi = true,
    pageLines = DEFAULT_LOG_PAGE_LINES,
    initialTailLines,
    enabled = true,
  } = options;

  const [lines, setLines] = useState<string[]>([]);
  const [totalLines, setTotalLines] = useState(0);
  const [offsetLines, setOffsetLines] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [upstreamTruncated, setUpstreamTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const fetchPage = useCallback(
    async (mode: "initial" | "more" | "tail", customTail?: number): Promise<PrCheckLogResult | null> => {
      if (!api || !sessionId || !prUrl || !enabled) return null;
      if (mode === "more" && nextOffset === null) return null;
      const seq = ++seqRef.current;
      if (mode === "more") setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const maxLines = Math.max(1, Math.min(2000, Math.floor(pageLines)));
        const tailLines = mode === "tail"
          ? Math.max(1, Math.min(2000, Math.floor(customTail ?? pageLines)))
          : mode === "initial" && initialTailLines
            ? Math.max(1, Math.min(2000, Math.floor(initialTailLines)))
            : undefined;
        const result = await api.prCheckLog({
          sessionId,
          prUrl,
          checkUrl,
          failedOnly,
          stripAnsi,
          maxLines,
          ...(tailLines !== undefined
            ? { tailLines }
            : { offsetLines: mode === "more" ? (nextOffset ?? 0) : 0 }),
        });
        if (seq !== seqRef.current) return null;
        if (mode === "more") {
          setLines((prev) => [...prev, ...result.lines]);
        } else {
          setLines(result.lines);
          setOffsetLines(result.offsetLines);
        }
        setTotalLines(result.totalLines);
        setNextOffset(result.nextOffset);
        setTruncated(result.truncated);
        setUpstreamTruncated(result.upstreamTruncated);
        return result;
      } catch (cause: unknown) {
        if (seq !== seqRef.current) return null;
        setError(cause instanceof Error ? cause.message : "Could not load CI check log.");
        return null;
      } finally {
        if (seq === seqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [api, sessionId, prUrl, checkUrl, failedOnly, stripAnsi, pageLines, initialTailLines, enabled, nextOffset],
  );

  const reload = useCallback(() => fetchPage("initial"), [fetchPage]);
  const loadMore = useCallback(() => fetchPage("more"), [fetchPage]);
  const loadTail = useCallback((tailLines?: number) => fetchPage("tail", tailLines), [fetchPage]);

  useEffect(() => {
    if (enabled && api && sessionId && prUrl) {
      void fetchPage("initial");
    }
    // Intentionally re-run when target check or filter options change, not when nextOffset advances.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, sessionId, prUrl, checkUrl, failedOnly, stripAnsi, pageLines, initialTailLines, enabled]);

  return {
    lines,
    text: lines.join("\n"),
    totalLines,
    offsetLines,
    nextOffset,
    hasMore: nextOffset !== null,
    truncated,
    upstreamTruncated,
    loading,
    loadingMore,
    error,
    reload,
    loadMore,
    loadTail,
  };
}
