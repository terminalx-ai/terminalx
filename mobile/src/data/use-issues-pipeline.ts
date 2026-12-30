/**
 * PRO-636: Data hooks and pure helpers for Multi-Tracker Issues (GitHub / Linear / Jira read-only),
 * Team Work-Claim Collision Detection, Start-Session-From-Issue Payload Builder, and Issue Pipeline Controls.
 *
 * Strictly gated on `sync.capabilities.issuesPipeline === 1` and Driver scope for mutations.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isPlanNeedsYou, PLAN_NEEDS_YOU_LABEL } from "./plan-approval";
import type {
  DeviceScope,
  HostApi,
  Issue,
  IssueAssigneeFilter,
  IssueCapabilities,
  IssueComment,
  IssueDetails,
  IssueOptions,
  IssuePipelineSettings,
  IssueProvider,
  IssuesCreateParams,
  IssuesGetResult,
  IssuesUpdateParams,
  NewSessionIssueRef,
  NewSessionRequest,
  PipelineCancelResult,
  PipelineConfigureParams,
  PipelineConfigureResult,
  PipelineControlResult,
  PipelineStage,
  PipelineStartParams,
  PipelineStartResult,
  RpcMutationResult,
  SanitizedPipeline,
  WorkClaim,
} from "./host-api";

export const ISSUES_PIPELINE_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer to browse issues and manage Autopilot from your phone.";
export const ISSUES_PIPELINE_FORBIDDEN_MESSAGE =
  "This paired device is view-only and cannot create, edit, or run Autopilot.";
export const JIRA_READ_ONLY_MESSAGE =
  "This issue tracker is read-only; create and edit issues in the tracker directly.";

export type IssueClaimFilter = "all" | "hide_claimed" | "only_mine";

/** Whether a tracker provider is read-only based on its capabilities. */
export function isProviderReadOnly(
  _provider: IssueProvider,
  capabilities?: IssueCapabilities | null,
): boolean {
  return capabilities?.readOnly === true;
}

export interface WorkClaimCollision {
  hasCollision: boolean;
  /** Active claims held by teammates (`!isYou`). */
  byOthers: WorkClaim[];
  /** Active claims held by the signed-in user (`isYou`). */
  byYou: WorkClaim[];
  /** Human-readable collision warning for confirmation dialogs, or `null` when unclaimed by others. */
  warning: string | null;
}

function claimMatchesIssue(
  claim: WorkClaim,
  issue: Pick<Issue, "provider" | "id" | "identifier">,
): boolean {
  if (claim.issue.provider.toLowerCase() !== String(issue.provider).toLowerCase()) return false;
  return (
    claim.issue.id === issue.id ||
    claim.issue.identifier.toLowerCase() === issue.identifier.toLowerCase()
  );
}

/**
 * Detect active team work claims on an issue, distinguishing teammate collisions
 * (`byOthers`) from your own sessions (`byYou`).
 */
export function detectWorkClaimCollisions(
  issue: Pick<Issue, "provider" | "id" | "identifier">,
  claims: readonly WorkClaim[],
): WorkClaimCollision {
  const matching = claims.filter((claim) => claimMatchesIssue(claim, issue));
  const byOthers = matching.filter((claim) => !claim.isYou);
  const byYou = matching.filter((claim) => claim.isYou);

  if (byOthers.length === 0) {
    return { hasCollision: false, byOthers: [], byYou, warning: null };
  }
  const names = [...new Set(byOthers.map((c) => c.personName || "A teammate"))];
  const who = names.length === 1
    ? names[0]!
    : names.length === 2
      ? `${names[0]} and ${names[1]}`
      : `${names[0]} and ${names.length - 1} others`;
  const verb = names.length === 1 ? "is" : "are";
  return {
    hasCollision: true,
    byOthers,
    byYou,
    warning: `${who} ${verb} already working on ${issue.identifier}. Start another session anyway?`,
  };
}

/** Filter an issues list by team work claims (`all`, `hide_claimed`, `only_mine`). */
export function filterIssuesByClaim(
  issues: readonly Issue[],
  claims: readonly WorkClaim[],
  filter: IssueClaimFilter,
): Issue[] {
  if (filter === "all") return [...issues];
  return issues.filter((issue) => {
    const collision = detectWorkClaimCollisions(issue, claims);
    if (filter === "hide_claimed") {
      return collision.byOthers.length === 0 && collision.byYou.length === 0;
    }
    return collision.byYou.length > 0;
  });
}

export interface StartSessionFromIssueInput {
  issue: Pick<Issue, "provider" | "id" | "identifier" | "title" | "url"> & {
    body?: string;
    description?: string;
  };
  projectId: string;
  agent: string;
  model: string;
  useWorktree?: boolean;
  effort?: string | null;
  mode?: string | null;
  account?: string | null;
  baseRef?: string | null;
  customPrompt?: string | null;
}

/**
 * Build a strongly-typed `NewSessionRequest` linked to an issue (`sessions.create.issue`, PRO-636).
 */
export function buildStartSessionFromIssuePayload(input: StartSessionFromIssueInput): NewSessionRequest {
  const provider: IssueProvider =
    input.issue.provider === "linear"
      ? "linear"
      : input.issue.provider === "jira"
        ? "jira"
        : "github";
  const issueRef: NewSessionIssueRef = {
    provider,
    id: input.issue.id,
    identifier: input.issue.identifier,
    title: input.issue.title,
    url: input.issue.url,
  };
  const body = (input.issue.description ?? input.issue.body ?? "").trim();
  const defaultPrompt = [
    `Work on ${issueRef.identifier}: ${issueRef.title}`,
    `Issue URL: ${issueRef.url}`,
    ...(body ? ["", body] : []),
  ].join("\n");

  return {
    where: { projectId: input.projectId, useWorktree: input.useWorktree ?? true },
    agent: input.agent,
    model: input.model,
    effort: input.effort ?? null,
    mode: input.mode ?? null,
    account: input.account ?? null,
    baseRef: input.baseRef ?? null,
    title: `${issueRef.identifier}: ${issueRef.title}`.slice(0, 200),
    text: input.customPrompt?.trim() ? input.customPrompt.trim() : defaultPrompt,
    issue: issueRef,
  };
}

export const PIPELINE_STAGES: readonly { id: PipelineStage; label: string }[] = [
  { id: "work", label: "Working" },
  { id: "pullRequest", label: "PR opened" },
  { id: "review", label: "Reviewing" },
  { id: "address", label: "Addressing feedback" },
  { id: "resolve", label: "Resolving conflicts" },
  { id: "merge", label: "CI & merge" },
];

export interface PipelineProgressSummary {
  stageIndex: number;
  stageCount: number;
  stageLabel: string;
  stateLabel: string;
  isTerminal: boolean;
  canPause: boolean;
  canResume: boolean;
  canCancel: boolean;
}

/** Pure helper computing display labels & valid control transitions for a `SanitizedPipeline`. */
export function pipelineProgressSummary(pipeline: SanitizedPipeline): PipelineProgressSummary {
  const idx = PIPELINE_STAGES.findIndex((entry) => entry.id === pipeline.stage);
  const stageIndex = idx >= 0 ? idx : 0;
  const stageLabel =
    pipeline.stage === "reproduce"
      ? "Reproducing"
      : (PIPELINE_STAGES[stageIndex]?.label ?? "Working");
  const stateLabels: Record<SanitizedPipeline["state"], string> = {
    working: "Working",
    waiting: "Waiting on checks",
    readyToMerge: "Ready to merge",
    needsYou: "Needs you",
    planNeedsYou: PLAN_NEEDS_YOU_LABEL,
    merged: "Merged",
    answered: "Answered",
    stopped: "Paused",
  };
  const isTerminal = pipeline.state === "merged" || pipeline.state === "answered";
  const isPaused = pipeline.stopped || pipeline.state === "stopped";
  const planNeedsYou = isPlanNeedsYou({ pipeline });
  return {
    stageIndex,
    stageCount: PIPELINE_STAGES.length,
    stageLabel,
    stateLabel: planNeedsYou ? PLAN_NEEDS_YOU_LABEL : stateLabels[pipeline.state] ?? pipeline.state,
    isTerminal,
    canPause: !isTerminal && !isPaused,
    canResume: !isTerminal && (isPaused || pipeline.state === "needsYou" || pipeline.state === "planNeedsYou"),
    canCancel: !isTerminal,
  };
}

export interface UseIssuesBrowserOptions {
  provider: IssueProvider;
  projectId?: string;
  sessionId?: string;
  state?: string;
  search?: string;
  assignedToMe?: boolean;
  assignee?: IssueAssigneeFilter;
  labels?: string[];
  teamId?: string;
  jiraProjectKey?: string;
  sort?: string;
  claimFilter?: IssueClaimFilter;
  deviceScope?: DeviceScope | null;
  enabled?: boolean;
}

export interface IssuesBrowserController {
  supported: boolean;
  canDrive: boolean;
  readOnly: boolean;
  canWrite: boolean;
  checking: boolean;
  loading: boolean;
  busy: boolean;
  error: string | null;
  issues: Issue[];
  filteredIssues: Issue[];
  capabilities: IssueCapabilities | null;
  claims: WorkClaim[];
  claimsAvailable: boolean;
  claimsReason: string | null;
  collisionsFor(issue: Pick<Issue, "provider" | "id" | "identifier">): WorkClaimCollision;
  clearError(): void;
  refresh(): Promise<void>;
  createIssue(params: Omit<IssuesCreateParams, "provider" | "projectId" | "sessionId">): Promise<RpcMutationResult<IssuesGetResult>>;
  updateIssue(params: Omit<IssuesUpdateParams, "provider" | "projectId" | "sessionId">): Promise<RpcMutationResult<IssuesGetResult>>;
}

/**
 * Multi-tracker issues list + work-claim collision hook (PRO-636).
 */
export function useIssuesBrowser(
  api: HostApi | null | undefined,
  options: UseIssuesBrowserOptions,
): IssuesBrowserController {
  const {
    provider,
    projectId,
    sessionId,
    state,
    search,
    assignedToMe,
    assignee,
    labels,
    teamId,
    jiraProjectKey,
    sort,
    claimFilter = "all",
    deviceScope,
    enabled = true,
  } = options;

  const [supported, setSupported] = useState(false);
  const [resolvedCanDrive, setResolvedCanDrive] = useState<boolean>(deviceScope === "driver");
  const [checking, setChecking] = useState<boolean>(Boolean(api && enabled));
  const [loading, setLoading] = useState(false);
  const [pendingOps, setPendingOps] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [capabilities, setCapabilities] = useState<IssueCapabilities | null>(null);
  const [claims, setClaims] = useState<WorkClaim[]>([]);
  const [claimsAvailable, setClaimsAvailable] = useState(false);
  const [claimsReason, setClaimsReason] = useState<string | null>(null);
  const seqRef = useRef(0);
  const providerRef = useRef(provider);

  useEffect(() => {
    if (providerRef.current !== provider) {
      providerRef.current = provider;
      setIssues([]);
      setClaims([]);
      setError(null);
    }
  }, [provider]);

  const canDrive = deviceScope !== undefined ? deviceScope === "driver" : resolvedCanDrive;
  const readOnly = isProviderReadOnly(provider, capabilities);
  const canWrite = supported && canDrive && !readOnly;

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
        const [hasIssues, drive] = await Promise.all([
          api.hasIssuesPipeline().catch(() => false),
          deviceScope !== undefined ? Promise.resolve(deviceScope === "driver") : api.canDrive().catch(() => false),
        ]);
        if (cancelled) return;
        setSupported(hasIssues);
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

  const labelsKey = labels?.join("\0") ?? "";
  const assigneeKey = assignee ? JSON.stringify(assignee) : "";

  const refresh = useCallback(async () => {
    if (!api || !supported || !enabled) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [listRes, claimsRes] = await Promise.all([
        api.issuesList({
          provider,
          projectId,
          sessionId,
          state,
          search,
          assignedToMe,
          assignee,
          labels,
          teamId,
          jiraProjectKey,
          sort,
        }),
        api.issuesClaims({ provider, projectId, sessionId }).catch(() => null),
      ]);
      if (seq !== seqRef.current) return;
      setIssues(listRes.issues);
      setCapabilities(listRes.capabilities);
      if (claimsRes) {
        setClaims(claimsRes.claims);
        setClaimsAvailable(claimsRes.available);
        setClaimsReason(claimsRes.reason);
      }
    } catch (cause: unknown) {
      if (seq !== seqRef.current) return;
      setIssues([]);
      setError(cause instanceof Error ? cause.message : "Could not load issues.");
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, supported, enabled, provider, projectId, sessionId, state, search, assignedToMe, assigneeKey, labelsKey, teamId, jiraProjectKey, sort]);

  useEffect(() => {
    if (supported && enabled) {
      void refresh();
    }
  }, [supported, enabled, refresh]);

  const filteredIssues = useMemo(
    () => filterIssuesByClaim(issues, claims, claimFilter),
    [issues, claims, claimFilter],
  );

  const collisionsFor = useCallback(
    (issue: Pick<Issue, "provider" | "id" | "identifier">) => detectWorkClaimCollisions(issue, claims),
    [claims],
  );

  const checkWriteGate = useCallback((): { ok: true } | { ok: false; message: string; code: string } => {
    if (!api || !supported) {
      return { ok: false, message: ISSUES_PIPELINE_UNAVAILABLE_MESSAGE, code: "unavailable" };
    }
    if (readOnly) {
      return { ok: false, message: JIRA_READ_ONLY_MESSAGE, code: "unsupported" };
    }
    if (!canDrive) {
      return { ok: false, message: ISSUES_PIPELINE_FORBIDDEN_MESSAGE, code: "forbidden" };
    }
    return { ok: true };
  }, [api, supported, readOnly, canDrive]);

  const createIssue = useCallback(
    async (
      params: Omit<IssuesCreateParams, "provider" | "projectId" | "sessionId">,
    ): Promise<RpcMutationResult<IssuesGetResult>> => {
      const gate = checkWriteGate();
      if (!gate.ok) {
        setError(gate.message);
        return gate;
      }
      setPendingOps((n) => n + 1);
      setError(null);
      try {
        const res = await api!.issuesCreate({ ...params, provider, projectId, sessionId });
        if (res.ok) {
          setIssues((prev) => [res.value.issue, ...prev.filter((i) => i.id !== res.value.issue.id)]);
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Could not create issue.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingOps((n) => Math.max(0, n - 1));
      }
    },
    [api, checkWriteGate, provider, projectId, sessionId],
  );

  const updateIssue = useCallback(
    async (
      params: Omit<IssuesUpdateParams, "provider" | "projectId" | "sessionId">,
    ): Promise<RpcMutationResult<IssuesGetResult>> => {
      const gate = checkWriteGate();
      if (!gate.ok) {
        setError(gate.message);
        return gate;
      }
      setPendingOps((n) => n + 1);
      setError(null);
      try {
        const res = await api!.issuesUpdate({ ...params, provider, projectId, sessionId });
        if (res.ok) {
          setIssues((prev) => prev.map((i) => (i.id === res.value.issue.id ? res.value.issue : i)));
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Could not update issue.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingOps((n) => Math.max(0, n - 1));
      }
    },
    [api, checkWriteGate, provider, projectId, sessionId],
  );

  const clearError = useCallback(() => setError(null), []);

  return {
    supported,
    canDrive,
    readOnly,
    canWrite,
    checking,
    loading,
    busy: pendingOps > 0,
    error,
    issues,
    filteredIssues,
    capabilities,
    claims,
    claimsAvailable,
    claimsReason,
    collisionsFor,
    clearError,
    refresh,
    createIssue,
    updateIssue,
  };
}

export interface UseIssueDetailOptions {
  provider: IssueProvider;
  id: string | null | undefined;
  projectId?: string;
  sessionId?: string;
  deviceScope?: DeviceScope | null;
  enabled?: boolean;
}

export interface IssueDetailController {
  issue: IssueDetails | null;
  comments: IssueComment[];
  options: IssueOptions | null;
  hasMoreComments: boolean;
  readOnly: boolean;
  canWrite: boolean;
  loading: boolean;
  loadingMoreComments: boolean;
  busy: boolean;
  error: string | null;
  refresh(): Promise<void>;
  loadMoreComments(): Promise<void>;
  postComment(body: string): Promise<RpcMutationResult<{ comment: IssueComment }>>;
  editComment(commentId: string, body: string): Promise<RpcMutationResult<{ comment: IssueComment }>>;
  deleteComment(commentId: string): Promise<RpcMutationResult<{ deleted: boolean }>>;
  updateIssue(params: Omit<IssuesUpdateParams, "provider" | "id" | "projectId" | "sessionId">): Promise<RpcMutationResult<IssuesGetResult>>;
}

/**
 * Single-issue detail + paginated comments + comment/update controller (PRO-636).
 */
export function useIssueDetail(
  api: HostApi | null | undefined,
  options: UseIssueDetailOptions,
): IssueDetailController {
  const { provider, id, projectId, sessionId, deviceScope, enabled = true } = options;
  const [supported, setSupported] = useState(false);
  const [resolvedCanDrive, setResolvedCanDrive] = useState<boolean>(deviceScope === "driver");
  const [issue, setIssue] = useState<IssueDetails | null>(null);
  const [comments, setComments] = useState<IssueComment[]>([]);
  const [issueOptions, setIssueOptions] = useState<IssueOptions | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMoreComments, setLoadingMoreComments] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const canDrive = deviceScope !== undefined ? deviceScope === "driver" : resolvedCanDrive;
  const readOnly = isProviderReadOnly(provider, issue?.capabilities);
  const canWrite = supported && canDrive && !readOnly;

  useEffect(() => {
    if (!api || !enabled) {
      setSupported(false);
      setResolvedCanDrive(false);
      return;
    }
    let cancelled = false;
    void Promise.all([
      api.hasIssuesPipeline().catch(() => false),
      deviceScope !== undefined ? Promise.resolve(deviceScope === "driver") : api.canDrive().catch(() => false),
    ]).then(([hasIssues, drive]) => {
      if (cancelled) return;
      setSupported(hasIssues);
      setResolvedCanDrive(drive);
    });
    return () => { cancelled = true; };
  }, [api, deviceScope, enabled]);

  const refresh = useCallback(async () => {
    if (!api || !id || !supported || !enabled) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [detailRes, commentsRes, optionsRes] = await Promise.all([
        api.issuesGet({ provider, id, projectId, sessionId }),
        api.issuesComments({ provider, id, projectId, sessionId }),
        typeof api.issuesOptions === "function"
          ? api.issuesOptions({ provider, id, projectId, sessionId }).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (seq !== seqRef.current) return;
      setIssue(detailRes.issue);
      setComments(commentsRes.comments);
      setNextCursor(commentsRes.nextCursor);
      setIssueOptions(optionsRes?.options ?? null);
    } catch (cause: unknown) {
      if (seq !== seqRef.current) return;
      setError(cause instanceof Error ? cause.message : "Could not load issue details.");
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [api, id, supported, enabled, provider, projectId, sessionId]);

  useEffect(() => {
    if (supported && enabled && id) {
      void refresh();
    }
  }, [supported, enabled, id, refresh]);

  const loadMoreComments = useCallback(async () => {
    if (!api || !id || !supported || !nextCursor || loadingMoreComments) return;
    setLoadingMoreComments(true);
    try {
      const res = await api.issuesComments({ provider, id, cursor: nextCursor, projectId, sessionId });
      setComments((prev) => [...prev, ...res.comments]);
      setNextCursor(res.nextCursor);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not load more comments.");
    } finally {
      setLoadingMoreComments(false);
    }
  }, [api, id, supported, nextCursor, loadingMoreComments, provider, projectId, sessionId]);

  const postComment = useCallback(
    async (body: string): Promise<RpcMutationResult<{ comment: IssueComment }>> => {
      if (!api || !id || !supported) {
        return { ok: false, message: ISSUES_PIPELINE_UNAVAILABLE_MESSAGE, code: "unavailable" };
      }
      if (readOnly) {
        setError(JIRA_READ_ONLY_MESSAGE);
        return { ok: false, message: JIRA_READ_ONLY_MESSAGE, code: "unsupported" };
      }
      if (!canDrive) {
        setError(ISSUES_PIPELINE_FORBIDDEN_MESSAGE);
        return { ok: false, message: ISSUES_PIPELINE_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setBusy(true);
      setError(null);
      try {
        const res = await api.issuesComment({ provider, id, body, projectId, sessionId });
        if (res.ok) setComments((prev) => [...prev, res.value.comment]);
        else setError(res.message);
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Could not post comment.";
        setError(message);
        return { ok: false, message };
      } finally {
        setBusy(false);
      }
    },
    [api, id, supported, readOnly, canDrive, provider, projectId, sessionId],
  );

  const editComment = useCallback(
    async (commentId: string, body: string): Promise<RpcMutationResult<{ comment: IssueComment }>> => {
      if (!api || !id || !supported) {
        return { ok: false, message: ISSUES_PIPELINE_UNAVAILABLE_MESSAGE, code: "unavailable" };
      }
      if (readOnly) {
        setError(JIRA_READ_ONLY_MESSAGE);
        return { ok: false, message: JIRA_READ_ONLY_MESSAGE, code: "unsupported" };
      }
      if (!canDrive) {
        setError(ISSUES_PIPELINE_FORBIDDEN_MESSAGE);
        return { ok: false, message: ISSUES_PIPELINE_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setBusy(true);
      setError(null);
      try {
        const res = await api.issuesCommentEdit({ provider, id, commentId, body, projectId, sessionId });
        if (res.ok) setComments((prev) => prev.map((c) => (c.id === res.value.comment.id ? res.value.comment : c)));
        else setError(res.message);
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Could not edit comment.";
        setError(message);
        return { ok: false, message };
      } finally {
        setBusy(false);
      }
    },
    [api, id, supported, readOnly, canDrive, provider, projectId, sessionId],
  );

  const deleteComment = useCallback(
    async (commentId: string): Promise<RpcMutationResult<{ deleted: boolean }>> => {
      if (!api || !id || !supported) {
        return { ok: false, message: ISSUES_PIPELINE_UNAVAILABLE_MESSAGE, code: "unavailable" };
      }
      if (readOnly) {
        setError(JIRA_READ_ONLY_MESSAGE);
        return { ok: false, message: JIRA_READ_ONLY_MESSAGE, code: "unsupported" };
      }
      if (!canDrive) {
        setError(ISSUES_PIPELINE_FORBIDDEN_MESSAGE);
        return { ok: false, message: ISSUES_PIPELINE_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setBusy(true);
      setError(null);
      try {
        const res = await api.issuesCommentDelete({ provider, id, commentId, projectId, sessionId });
        if (res.ok) setComments((prev) => prev.filter((c) => c.id !== commentId));
        else setError(res.message);
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Could not delete comment.";
        setError(message);
        return { ok: false, message };
      } finally {
        setBusy(false);
      }
    },
    [api, id, supported, readOnly, canDrive, provider, projectId, sessionId],
  );

  const updateIssue = useCallback(
    async (
      params: Omit<IssuesUpdateParams, "provider" | "id" | "projectId" | "sessionId">,
    ): Promise<RpcMutationResult<IssuesGetResult>> => {
      if (!api || !id || !supported) {
        return { ok: false, message: ISSUES_PIPELINE_UNAVAILABLE_MESSAGE, code: "unavailable" };
      }
      if (readOnly) {
        setError(JIRA_READ_ONLY_MESSAGE);
        return { ok: false, message: JIRA_READ_ONLY_MESSAGE, code: "unsupported" };
      }
      if (!canDrive) {
        setError(ISSUES_PIPELINE_FORBIDDEN_MESSAGE);
        return { ok: false, message: ISSUES_PIPELINE_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setBusy(true);
      setError(null);
      try {
        const res = await api.issuesUpdate({ ...params, provider, id, projectId, sessionId });
        if (res.ok) {
          setIssue(res.value.issue);
          if (params.state && typeof api.issuesOptions === "function") {
            void api
              .issuesOptions({ provider, id, refresh: true, projectId, sessionId })
              .then((optRes) => setIssueOptions(optRes?.options ?? null))
              .catch(() => undefined);
          }
        } else {
          setError(res.message);
        }
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Could not update issue.";
        setError(message);
        return { ok: false, message };
      } finally {
        setBusy(false);
      }
    },
    [api, id, supported, readOnly, canDrive, provider, projectId, sessionId],
  );

  return {
    issue,
    comments,
    options: issueOptions,
    hasMoreComments: nextCursor !== null,
    readOnly,
    canWrite,
    loading,
    loadingMoreComments,
    busy,
    error,
    refresh,
    loadMoreComments,
    postComment,
    editComment,
    deleteComment,
    updateIssue,
  };
}

export interface UseIssuePipelineOptions {
  sessionId?: string;
  pipelineId?: string;
  projectId?: string;
  deviceScope?: DeviceScope | null;
  enabled?: boolean;
}

export interface IssuePipelineController {
  supported: boolean;
  canDrive: boolean;
  canMutate: boolean;
  checking: boolean;
  loading: boolean;
  busy: boolean;
  error: string | null;
  pipeline: SanitizedPipeline | null;
  pipelines: SanitizedPipeline[];
  settings: IssuePipelineSettings | null;
  progress: PipelineProgressSummary | null;
  clearError(): void;
  refresh(): Promise<void>;
  start(params: PipelineStartParams): Promise<RpcMutationResult<PipelineStartResult>>;
  pause(pipelineId?: string): Promise<RpcMutationResult<PipelineControlResult>>;
  resume(pipelineId?: string): Promise<RpcMutationResult<PipelineControlResult>>;
  cancel(pipelineId?: string): Promise<RpcMutationResult<PipelineCancelResult>>;
  configure(params: PipelineConfigureParams): Promise<RpcMutationResult<PipelineConfigureResult>>;
  approvePlan(pipelineId?: string): Promise<RpcMutationResult<PipelineControlResult>>;
  requestPlanChanges(feedback: string, pipelineId?: string): Promise<RpcMutationResult<PipelineControlResult>>;
}

/**
 * Capability-gated (`issuesPipeline: 1`) and Driver-gated controller for the
 * Issue Pipeline (`pipeline.status/start/pause/resume/cancel/configure`).
 */
export function useIssuePipeline(
  api: HostApi | null | undefined,
  options: UseIssuePipelineOptions = {},
): IssuePipelineController {
  const { sessionId, pipelineId, projectId, deviceScope, enabled = true } = options;
  const [supported, setSupported] = useState(false);
  const [resolvedCanDrive, setResolvedCanDrive] = useState<boolean>(deviceScope === "driver");
  const [checking, setChecking] = useState<boolean>(Boolean(api && enabled));
  const [loading, setLoading] = useState(false);
  const [pendingOps, setPendingOps] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [pipeline, setPipeline] = useState<SanitizedPipeline | null>(null);
  const [pipelines, setPipelines] = useState<SanitizedPipeline[]>([]);
  const [settings, setSettings] = useState<IssuePipelineSettings | null>(null);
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
        const [hasPipeline, drive] = await Promise.all([
          api.hasIssuesPipeline().catch(() => false),
          deviceScope !== undefined ? Promise.resolve(deviceScope === "driver") : api.canDrive().catch(() => false),
        ]);
        if (cancelled) return;
        setSupported(hasPipeline);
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
    if (!api || !supported || !enabled) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.pipelineStatus({ sessionId, pipelineId, projectId });
      if (seq !== seqRef.current) return;
      setPipeline(res.pipeline);
      setPipelines(res.pipelines);
      setSettings(res.settings);
    } catch (cause: unknown) {
      if (seq !== seqRef.current) return;
      setError(cause instanceof Error ? cause.message : "Could not load Autopilot status.");
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [api, supported, enabled, sessionId, pipelineId, projectId]);

  useEffect(() => {
    if (supported && enabled) {
      void refresh();
    }
  }, [supported, enabled, refresh]);

  const checkGate = useCallback((): { ok: true } | { ok: false; message: string; code: string } => {
    if (!api || !supported) {
      return { ok: false, message: ISSUES_PIPELINE_UNAVAILABLE_MESSAGE, code: "unavailable" };
    }
    if (!canDrive) {
      return { ok: false, message: ISSUES_PIPELINE_FORBIDDEN_MESSAGE, code: "forbidden" };
    }
    return { ok: true };
  }, [api, supported, canDrive]);

  const runMutation = useCallback(
    async <T,>(fn: (host: HostApi) => Promise<RpcMutationResult<T>>, apply: (value: T) => void): Promise<RpcMutationResult<T>> => {
      const gate = checkGate();
      if (!gate.ok) {
        setError(gate.message);
        return gate;
      }
      setPendingOps((n) => n + 1);
      setError(null);
      try {
        const res = await fn(api!);
        if (res.ok) apply(res.value);
        else setError(res.message);
        return res;
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : "Pipeline action failed.";
        setError(message);
        return { ok: false, message };
      } finally {
        setPendingOps((n) => Math.max(0, n - 1));
      }
    },
    [api, checkGate],
  );

  const upsertPipeline = useCallback((next: SanitizedPipeline | null) => {
    if (!next) return;
    setPipeline(next);
    setPipelines((prev) => {
      const exists = prev.some((p) => p.id === next.id);
      return exists ? prev.map((p) => (p.id === next.id ? next : p)) : [next, ...prev];
    });
  }, []);

  const start = useCallback(
    (params: PipelineStartParams) =>
      runMutation((host) => host.pipelineStart(params), (val) => upsertPipeline(val.pipeline)),
    [runMutation, upsertPipeline],
  );

  const pause = useCallback(
    (idOverride?: string): Promise<RpcMutationResult<PipelineControlResult>> => {
      const targetId = idOverride ?? pipeline?.id ?? pipelineId;
      if (!targetId) return Promise.resolve({ ok: false, message: "No active pipeline selected.", code: "invalid_params" });
      return runMutation((host) => host.pipelinePause(targetId), (val) => upsertPipeline(val.pipeline));
    },
    [pipeline?.id, pipelineId, runMutation, upsertPipeline],
  );

  const resume = useCallback(
    (idOverride?: string): Promise<RpcMutationResult<PipelineControlResult>> => {
      const targetId = idOverride ?? pipeline?.id ?? pipelineId;
      if (!targetId) return Promise.resolve({ ok: false, message: "No active pipeline selected.", code: "invalid_params" });
      return runMutation((host) => host.pipelineResume(targetId), (val) => upsertPipeline(val.pipeline));
    },
    [pipeline?.id, pipelineId, runMutation, upsertPipeline],
  );

  const cancel = useCallback(
    (idOverride?: string): Promise<RpcMutationResult<PipelineCancelResult>> => {
      const targetId = idOverride ?? pipeline?.id ?? pipelineId;
      if (!targetId) return Promise.resolve({ ok: false, message: "No active pipeline selected.", code: "invalid_params" });
      return runMutation((host) => host.pipelineCancel(targetId), (val) => upsertPipeline(val.pipeline));
    },
    [pipeline?.id, pipelineId, runMutation, upsertPipeline],
  );

  const configure = useCallback(
    (params: PipelineConfigureParams) =>
      runMutation(
        (host) => host.pipelineConfigure({
          pipelineId: params.pipelineId ?? pipeline?.id ?? pipelineId,
          projectId: params.projectId ?? projectId,
          autoMerge: params.autoMerge,
          resolveConflicts: params.resolveConflicts,
          enabled: params.enabled,
          requirePerson: params.requirePerson,
          maxRounds: params.maxRounds,
          maxResolutions: params.maxResolutions,
          mergeMethod: params.mergeMethod,
        }),
        (val) => {
          if (val.pipeline) upsertPipeline(val.pipeline);
          if (val.settings) setSettings(val.settings);
        },
      ),
    [pipeline?.id, pipelineId, projectId, runMutation, upsertPipeline],
  );

  const approvePlan = useCallback(
    (idOverride?: string): Promise<RpcMutationResult<PipelineControlResult>> => {
      const targetId = idOverride ?? pipeline?.id ?? pipelineId;
      if (!targetId) return Promise.resolve({ ok: false, message: "No active pipeline selected.", code: "invalid_params" });
      return runMutation((host) => host.pipelineApprovePlan(targetId), (val) => upsertPipeline(val.pipeline));
    },
    [pipeline?.id, pipelineId, runMutation, upsertPipeline],
  );

  const requestPlanChanges = useCallback(
    (feedback: string, idOverride?: string): Promise<RpcMutationResult<PipelineControlResult>> => {
      const targetId = idOverride ?? pipeline?.id ?? pipelineId;
      if (!targetId) return Promise.resolve({ ok: false, message: "No active pipeline selected.", code: "invalid_params" });
      const clean = feedback.trim();
      if (!clean) return Promise.resolve({ ok: false, message: "Describe what should change in the plan.", code: "invalid_params" });
      return runMutation(
        (host) => host.pipelineRequestPlanChanges({ pipelineId: targetId, feedback: clean }),
        (val) => upsertPipeline(val.pipeline),
      );
    },
    [pipeline?.id, pipelineId, runMutation, upsertPipeline],
  );

  const progress = useMemo(() => (pipeline ? pipelineProgressSummary(pipeline) : null), [pipeline]);
  const clearError = useCallback(() => setError(null), []);

  return {
    supported,
    canDrive,
    canMutate,
    checking,
    loading,
    busy: pendingOps > 0,
    error,
    pipeline,
    pipelines,
    settings,
    progress,
    clearError,
    refresh,
    start,
    pause,
    resume,
    cancel,
    configure,
    approvePlan,
    requestPlanChanges,
  };
}
