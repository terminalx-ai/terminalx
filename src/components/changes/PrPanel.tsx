import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Circle, CircleCheck, CircleDot, CircleX, Clock, EllipsisVertical, ExternalLink, GitBranch, GitCommitHorizontal, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, ListChecks, Maximize2, MessageSquare, RefreshCw, Sparkles, Unplug, Users, VideoCamera, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import type { PrConversation as Conversation } from "@terminalx/portable/workspaceGit";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { PRIVACY_MESSAGE } from "@/lib/dataPrivacy";
import { api, fs, graphite, type GitHubConnectionStatus, type GraphiteState, type PrStack, type ProjectForge, type PullRequest, type PrAssociation, type StackItem } from "@/lib/api";
import { openCheckLog, openPr, useEditors } from "@/lib/editors";
import { showError } from "@/lib/errorToasts";
import { useVisibleSessionTab } from "@/lib/visibleTab";
import { checksMarkOf, noteChecksMark, noteDraftPushes } from "@/lib/panelMarks";
import { showRerunFailed } from "@/lib/checkToasts";
import type { PrReviewer } from "@terminalx/portable/workspaceGit";
import { WithTooltip } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { prErrorKind } from "@/lib/prErrors";
import { AddRemote, CommandDetails, GitError, GitHubSetup, GitLabSetup } from "./GitRecovery";
import { prIdentity, sessionPrs, type SessionPr } from "@/lib/sessionPrs";
import { onPrLinksChanged, unlinkPr } from "@/lib/prLinks";
import { localGitSource, type GitSource } from "@/lib/gitSource";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { getMergedCleanup, holdMergedWorkspace, LOCAL_HOST, mergedCleanupOn, requestMergedSweep, useMergedCleanup } from "@/lib/mergedCleanup";
import { noteMerge } from "@/lib/mergeMethods";
import { useSessionStore } from "@/lib/sessions";
import { pipelineSettings } from "@/lib/issuePipeline";
import { openWorkspaceDelete } from "@/lib/dialogs";
import { canDeleteMergedWorkspace, offersWorkspaceDelete, type RemovableWorkspace } from "@/lib/workspaceRemoval";
import type { Landed, WorkspaceDisposition, WorkStatus } from "@/types/session";
import { isRemotePath, parseCloudWorkspaceKey } from "@/types/target";
import { VERIFY_PR_CAPABILITY } from "@/lib/verifyPr";
import { hasUnifiedCapability } from "@/lib/unifiedWorkspace";
import { Deployments, PrChecks, webUrl } from "./PrChecks";
import { actionsRuns, checkCounts, isFailingCheck, runSignature, withPendingChecks, type PendingCheckRun } from "@/lib/checks";
import type { PrCheck } from "@/lib/api";
import { NextLine } from "./NextStep";
import { PrConversation, useDocumentVisible } from "./PrConversation";
import { MergeButton, type MergeChoices, type MergeStackOffer } from "./MergeDialog";
import { MergedWorkspaceStep } from "./MergedWorkspaceStep";
import { ReviewThreads } from "./ReviewThreads";
import { noteSessionPrs } from "@/lib/reviewThreads";
import { buildCreatePrPrompt, githubCompareUrl, gitlabNewMergeRequestUrl } from "@/lib/gitPrompts";
import { forgeName, isGitlab, isMergeRequestUrl, prNoun, prNounTitle, prShort } from "@/lib/forgeWords";
import { getPrefs, usePrefs } from "@/lib/prefs";
import { openPrTargetLabel, prExternalUrl, type OpenPrTarget } from "@/lib/prUrl";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { buildGraphitePrStack } from "@/lib/graphiteStack";
import { showPanelTab } from "@/lib/panelTab";
import { buildSyncStackPrompt, requestStackChangesScope } from "@/lib/stackScope";
import { withActionPrompt } from "@/lib/sharedSetups";
import { PrStackCard } from "./PrStackCard";
import { VerifyPrCard, parseGithubPrTarget } from "./VerifyPrCard";
import { useAgentTab } from "./useAgentTab";

type WorkspaceCleanup = {
  projectPath: string;
  onDelete: () => void;
};

/**
 * What "Archive this session after merge" asks of this session's workspace once the merge is through: where clean-up
 * archives merged sessions, unticking it keeps this one; where it does not, ticking it opens the archive dialog. Only
 * the session's own pull request offers the choice: merging a linked one says nothing about this workspace.
 */
export function afterMerge(current: boolean, choices: MergeChoices | undefined, cleanupOn: boolean): "hold" | "archive" | null {
  if (!current || !choices) return null;
  if (!choices.archive && cleanupOn) return "hold";
  if (choices.archive && !cleanupOn) return "archive";
  return null;
}

/** GitHub's lifecycle and queue take precedence over head-branch checks. */
export function mergeReadiness(
  pr: PullRequest,
  options?: { treatOptionalChecksAsBlocking?: boolean },
): { ok: boolean; label: string; waiting?: number } {
  const blocked = (label: string) => ({ ok: false, label });
  if (pr.state === "MERGED") return blocked("Merged");
  if (pr.state === "CLOSED") return blocked("Closed");
  if (pr.isDraft) return blocked("Draft");
  if (pr.detailsError) return blocked("Merge details unavailable");
  if (pr.mergeQueueEntry) {
    switch (pr.mergeQueueEntry.state) {
      case "AWAITING_CHECKS": return blocked("Checks running in queue");
      case "UNMERGEABLE": return blocked("Blocked in queue");
      case "LOCKED": return blocked("Locked");
      default: return blocked(`Queued (position ${pr.mergeQueueEntry.position})`);
    }
  }
  if (pr.mergeable === "CONFLICTING" || pr.mergeState === "DIRTY") return blocked("Has conflicts");
  if (pr.mergeQueueEnabled && pr.autoMergeEnabled) return blocked("Waiting to enter merge queue");
  const treatOptional = options?.treatOptionalChecksAsBlocking === true;
  const counts = checkCounts(
    treatOptional ? pr.checks : pr.checks.filter((check) => pr.requiredChecks == null || pr.requiredChecks.includes(check.name)),
  );
  if (counts.failed) return blocked("Checks failing");
  // Checks still running are the wait only when nothing else holds the PR: review and a stale base
  // are said first. GitHub reports BLOCKED while required checks run, so that alone is still a wait.
  if (pr.mergeState === "BEHIND") return blocked("Behind base");
  if (pr.reviewDecision === "CHANGES_REQUESTED" || pr.reviewDecision === "REVIEW_REQUIRED") return blocked("Blocked");
  if (counts.running) return { ok: false, label: `Waiting for ${counts.running} ${counts.running === 1 ? "check" : "checks"}`, waiting: counts.running };
  if (pr.mergeState === "BLOCKED") return blocked(pr.mergeBlockedBy ? `Blocked: ${pr.mergeBlockedBy}` : "Blocked");
  if (pr.mergeState === "UNSTABLE" && !counts.unknown && pr.mergeable === "MERGEABLE") {
    if (treatOptional) return blocked("Checks failing");
    return { ok: true, label: "Unstable: optional checks failing" };
  }
  if (counts.unknown || pr.mergeable === "UNKNOWN" || pr.mergeState === "UNKNOWN") return blocked("Checking mergeability");
  return { ok: true, label: "Ready to merge" };
}

function canQueue(pr: PullRequest): boolean {
  return pr.state === "OPEN" && pr.mergeQueueEnabled === true && !pr.mergeQueueEntry && !pr.autoMergeEnabled
    && !pr.isDraft && !pr.detailsError && pr.mergeable !== "CONFLICTING" && pr.mergeState !== "DIRTY";
}

/**
 * Derive a GitHub PR stack client-side from already-fetched PRs' `base -> head` chain (D6).
 * Used for cloud workspaces where local `gh.stack` is unavailable.
 */
export function buildPrStackFromPrs(prs: readonly PullRequest[], primaryNumber: number): PrStack | null {
  const byNumber = new Map<number, PullRequest>();
  const byHead = new Map<string, PullRequest>();
  const byBase = new Map<string, PullRequest[]>();
  for (const pr of prs) {
    byNumber.set(pr.number, pr);
    if (pr.head) byHead.set(pr.head, pr);
    if (pr.base) {
      const list = byBase.get(pr.base) ?? [];
      list.push(pr);
      byBase.set(pr.base, list);
    }
  }
  const primary = byNumber.get(primaryNumber);
  if (!primary) return null;

  const visited = new Set<number>([primary.number]);
  const ancestors: PullRequest[] = [];
  let cursor: PullRequest | undefined = primary;
  while (cursor?.base) {
    const parent = byHead.get(cursor.base);
    if (!parent || visited.has(parent.number)) break;
    visited.add(parent.number);
    ancestors.unshift(parent);
    cursor = parent;
  }

  const descendants: PullRequest[] = [];
  cursor = primary;
  while (cursor?.head) {
    const children: PullRequest[] = (byBase.get(cursor.head) ?? []).filter((c: PullRequest) => !visited.has(c.number));
    const next: PullRequest | undefined = children.find((c: PullRequest) => c.state === "OPEN") ?? children[0];
    if (!next) break;
    visited.add(next.number);
    descendants.push(next);
    cursor = next;
  }

  const chain = [...ancestors, primary, ...descendants];
  if (chain.length < 2) return null;

  const items = chain.map((pr, index) => {
    const prev = index > 0 ? chain[index - 1] : null;
    const blockedBy = prev && prev.state === "OPEN" ? prev.number : null;
    return {
      number: pr.number,
      title: pr.title,
      url: pr.url,
      state: pr.state,
      isDraft: pr.isDraft,
      base: pr.base,
      head: pr.head,
      headSha: pr.headSha ?? "",
      isCurrent: pr.number === primaryNumber,
      blockedBy,
      needsRebase: false,
      retargetedTo: null,
      position: index + 1,
    };
  });
  const openItems = items.filter((item) => item.state === "OPEN");
  return {
    rootBase: chain[0]!.base,
    items,
    openCount: openItems.length,
    currentNumber: primaryNumber,
    nextOpenNumber: openItems[0]?.number ?? null,
    source: "github",
    stackUrl: null,
  };
}

export function PrPanel({
  cwd,
  sessionId,
  source: given,
  branch,
  active,
  busy,
  onSettle,
  workspace,
  machineWorkspace,
  inline = false,
  held = false,
  selectedPr,
  onFixErrors,
  fixBusy = false,
  forge,
  cloudVmId = null,
  localVmId = null,
}: {
  cwd?: string;
  /** Bound Cloud VM workspace ID for isolated PR verification. */
  cloudVmId?: string | null;
  /** Bound Local VM container ID for isolated PR verification. */
  localVmId?: string | null;
  /**
   * The project's forge. On GitLab the panel says merge request and leaves out
   * what only GitHub has: reviews, the conversation, stacks, check logs,
   * automerge and the merge queue. Unknown, it is GitHub.
   */
  forge?: ProjectForge;
  /** A centre tab stays on this exact PR, even after the branch changes. */
  selectedPr?: PrAssociation;
  onFixErrors?: (pr: PullRequest) => Promise<unknown>;
  fixBusy?: boolean;
  sessionId?: string;
  /** A cloud repository (PRO-27); without it, the local checkout at `cwd`. */
  source?: GitSource;
  branch: string | null;
  active: boolean;
  busy: boolean;
  /** Offered when a PR from this branch has merged and a worktree remains. */
  onSettle?: () => void;
  /** A managed workspace that can use the guarded workspace cleanup flow. */
  workspace?: WorkspaceCleanup;
  machineWorkspace?: RemovableWorkspace;
  /** A section of the Branch tab, scrolled with it, rather than a panel of its own. */
  inline?: boolean;
  /**
   * The branch has a step of its own to take first (inline only): the pull
   * request is shown, but what to do with it (open one, mark ready, merge)
   * waits, so there is one next step on the tab, not two.
   */
  held?: boolean;
}) {
  const documentVisible = useDocumentVisible();
  active = active && documentVisible;
  // A merge request named by its address is GitLab's even before (or without) the project check.
  const gitlab = isGitlab(forge) || isMergeRequestUrl(selectedPr?.url);
  const site = forgeName(forge);
  const noun = prNoun(forge);
  const Noun = prNounTitle(forge);
  const short = prShort(forge);
  const source = useMemo(() => given ?? localGitSource(cwd ?? ""), [given, cwd]);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [connection, setConnection] = useState<GitHubConnectionStatus | null>(null);
  const [loginSource, setLoginSource] = useState<GitSource | null>(null);
  const connecting = loginSource === source;
  const [hasRemote, setHasRemote] = useState<boolean | null>(null);
  const [pendingRuns, setPendingRuns] = useState<PendingCheckRun[]>([]);
  const [rows, setRows] = useState<SessionPr[]>([]);
  const [pendingCreation, setPendingCreation] = useState(false);
  const [pendingCreationUrls, setPendingCreationUrls] = useState<string[]>([]);
  const [branchPrLinks, setBranchPrLinks] = useState(false);
  const [linkUrl, setLinkUrl] = useState<string | null>(null);
  const selection = `${sessionId ?? ""}\0${source.key}\0${branch ?? ""}\0${selectedPr?.url ?? ""}`;
  const selected = useRef({ key: selection, generation: 0 });
  if (selected.current.key !== selection) selected.current = { key: selection, generation: selected.current.generation + 1 };
  const generation = selected.current.generation;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [loadedSelection, setLoadedSelection] = useState<string | null>(null);
  const visibleRows = loadedSelection === selection ? rows.map((row) => row.pr ? { ...row, pr: withPendingChecks(row.pr, pendingRuns) } : row) : [];
  const prs = visibleRows.flatMap((row) => row.pr ? [row.pr] : []);
  const [landed, setLanded] = useState<Pick<Landed, "safe" | "head" | "branch"> | null>(null);
  const [status, setStatus] = useState<WorkStatus | null>(null);
  const [checkedWorkspace, setCheckedWorkspace] = useState<{ key: string; disposition: WorkspaceDisposition } | null>(null);
  // Loading from the start: no pull requests is only said once they have been read.
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** A failed read is said quietly inline; a failed click, plainly. */
  const [errorFrom, setErrorFrom] = useState<"load" | "action">("load");
  const actionError = useRef<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(false);
  const [base, setBase] = useState<string | null>(null);
  const [bases, setBases] = useState<string[]>([]);
  // A failed read of the branches to choose a base from, and a way to read them again.
  const [basesError, setBasesError] = useState<string | null>(null);
  const [basesAttempt, setBasesAttempt] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [prStack, setPrStack] = useState<PrStack | null>(null);
  // The pull request whose Merge question is open. Its place in the panel is kept until it is answered, whatever a refresh says.
  const [mergeAsked, setMergeAsked] = useState<string | null>(null);
  const [graphiteState, setGraphiteState] = useState<GraphiteState | null>(null);
  const experimentalSettings = useExperimentalSettings(!source.cloud);
  const graphiteEnabled = !source.cloud && !gitlab && experimentalSettings?.graphiteStacks === true;
  /** Each PR's reviewers and open threads, as its conversation read them, for its header line. */
  const [summaries, setSummaries] = useState<Record<string, PrSummary>>({});
  /** The repository's pull request template, filled into a new PR's description (PRO-394, design 05.06). */
  const [template, setTemplate] = useState<{ path: string; text: string } | null>(null);
  const editors = useEditors();
  const shownTab = useVisibleSessionTab(sessionId ?? "");
  // Conversation pagination is independent of check/discovery polling.
  const [conversationRefresh, setConversationRefresh] = useState(0);
  // What each conversation read said that the panel shows outside it: the merge menu's methods, who approved.
  const [conversations, setConversations] = useState<Record<string, Conversation>>({});
  const [verifyOpenPrs, setVerifyOpenPrs] = useState<Record<string, boolean>>({});
  const cleanup = useMergedCleanup();
  const prefs = usePrefs();
  const agentTab = useAgentTab(sessionId);
  const store = useSessionStore();
  const currentSession = store.sessions.find((entry) => entry.id === sessionId);
  const project = store.projects.find((entry) => entry.path === currentSession?.projectPath);
  const linearIssueUrl = currentSession?.issue?.provider === "linear" ? currentSession.issue.url : null;
  const openPrExternally = (url: string) => openExternalWebUrl(prExternalUrl(url, prefs.openPrIn, linearIssueUrl));
  const shortcutMethod = project ? pipelineSettings(project).mergeMethod : null;
  const boundCloudVmId = useMemo(() => {
    if (cloudVmId?.trim()) return cloudVmId.trim();
    const fromScope =
      source.prScope?.kind === "cloud"
        ? (parseCloudWorkspaceKey(source.prScope.workspace)?.workspaceId ?? null)
        : null;
    if (fromScope) return fromScope;
    return sessionId ? (parseCloudWorkspaceKey(sessionId)?.workspaceId ?? null) : null;
  }, [cloudVmId, source.prScope, sessionId]);
  const workspaceKey = machineWorkspace
    ? `${machineWorkspace.host.key}\0${machineWorkspace.path}\0${selection}`
    : workspace ? `${workspace.projectPath}\0${cwd}\0${branch ?? ""}` : null;

  useEffect(() => { setLoginSource(null); }, [source]);
  // A pull request linked or unlinked from the session's menu shows at once.
  useEffect(() => sessionId ? onPrLinksChanged((changed) => { if (changed === sessionId) setTick((t) => t + 1); }) : undefined, [sessionId]);

  useEffect(() => {
    // Returning from browser authentication must not unmount the login PTY.
    // Recheck after its dialog closes, even if credentials become valid sooner.
    if (!active || connecting) return;
    let cancelled = false;
    setAvailable(null);
    setConnection(null);
    setHasRemote(null);
    if (source.githubStatus) {
      Promise.all([source.githubStatus(), source.hasRemote?.() ?? Promise.resolve(true)]).then(([status, remote]) => {
        if (cancelled) return;
        setConnection(status);
        setHasRemote(remote);
        setAvailable(status.state === "connected" && remote);
      }).catch((error: unknown) => {
        if (!cancelled) setConnection({ state: "unavailable", details: source.errorMessage(error) });
      });
    } else {
      source.ghAvailable().then((value) => !cancelled && setAvailable(value)).catch(() => !cancelled && setAvailable(false));
    }
    return () => { cancelled = true; };
  }, [source, active, tick, connecting]);

  useEffect(() => {
    if (!active || !available) return;
    let cancelled = false;
    setLoading(true);
    setCheckedWorkspace(null);
    const dispositionRequest = workspace && workspaceKey
      ? api.workspaceDisposition(workspace.projectPath, cwd ?? "").then((disposition) => ({ key: workspaceKey, disposition }))
      : Promise.resolve(null);
    Promise.all([
      source.workStatus().then(async (workStatus) => {
        const pullRequests: Awaited<ReturnType<typeof sessionPrs>> = selectedPr
          ? { rows: [{ identity: selectedPr.url, association: selectedPr, current: workStatus.branch === selectedPr.head, pr: await source.prAccess!(selectedPr).read() }] }
          : await sessionPrs(source, sessionId, workStatus.branch !== workStatus.defaultBranch ? workStatus.branch : null, () => !cancelled);
        if (selectedPr && prIdentity(pullRequests.rows[0].pr!.url) !== prIdentity(selectedPr.url)) throw new Error(`${site} returned a different ${noun}.`);
        const needsLandedCheck = (workStatus.aheadOfBase ?? 0) > 0
          && pullRequests.rows.some((row) => row.current && row.pr?.state === "MERGED");
        const landedWork = !cancelled && needsLandedCheck && source.landed ? await source.landed() : null;
        return { workStatus, pullRequests, landedWork };
      }),
      dispositionRequest,
    ])
      .then(([{ pullRequests, workStatus, landedWork }, workspaceCheck]) => {
        if (cancelled) return;
        setRows(pullRequests.rows);
        setPendingCreation(!!pullRequests.pendingCreation);
        setPendingCreationUrls(pullRequests.pendingCreationUrls ?? []);
        setBranchPrLinks(pullRequests.branchPrLinks === true);
        // The Changes view finds the same PR for its review threads without asking GitHub again (PRO-234).
        if (!selectedPr) noteSessionPrs(source, sessionId, pullRequests.rows.flatMap((row) => row.pr ? [row.pr] : []));
        // The panel's Checks tab carries a red dot while the session's own open PR has a failing check (PRO-394).
        if (!selectedPr && sessionId) noteChecksMark(sessionId, checksMarkOf(pullRequests.rows.flatMap((row) => row.pr?.state === "OPEN" && (row.current || !row.association?.linked) ? row.pr.checks : [])));
        setLoadedSelection(selection);
        setStatus(workStatus);
        setLanded(landedWork);
        setCheckedWorkspace(workspaceCheck);
        setError(pullRequests.error ?? actionError.current);
        setErrorFrom(pullRequests.error || !actionError.current ? "load" : "action");
        // The machine's cleanup check can finish independently of PR loading and actions.
        if (machineWorkspace && workspaceKey && !pullRequests.pendingCreation && pullRequests.rows.some((row) => row.current && row.pr?.state === "MERGED")) {
          void machineWorkspace.host.disposition().then((disposition) => {
            if (!cancelled) setCheckedWorkspace({ key: workspaceKey, disposition });
          }).catch(() => {});
        }
      })
      .catch((e) => {
        if (cancelled) return;
        setCheckedWorkspace(null);
        setError(source.errorMessage(e));
        setErrorFrom("load");
      })
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [source, sessionId, selection, branch, active, available, tick, busy, workspaceKey]);

  useEffect(() => {
    setPendingRuns([]);
    actionError.current = null;
    setStatus(null);
    setLanded(null);
    setError(null);
    setNotice(null);
    setCreating(false);
    setLinkUrl(null);
    setTitle("");
    setBody("");
    setWorking(null);
    setPrStack(null);
    setGraphiteState(null);
    setVerifyOpenPrs({});
  }, [selection]);

  // Read Graphite stack via `gt state` only when Settings → Experimental → Graphite stacks is on (PRO-259).
  useEffect(() => {
    if (!active || !graphiteEnabled || !cwd) {
      setGraphiteState(null);
      return;
    }
    let cancelled = false;
    void graphite.state(cwd).then(
      (next) => { if (!cancelled) setGraphiteState(next); },
      () => { if (!cancelled) setGraphiteState(null); },
    );
    return () => { cancelled = true; };
  }, [active, graphiteEnabled, cwd, tick]);

  // Detect stacked PRs from PR base chains when a primary PR is loaded (PRO-257, D6).
  const primaryPrNumber = visibleRows.find((row) => row.current && row.pr)?.pr?.number ?? visibleRows[0]?.pr?.number ?? null;
  useEffect(() => {
    if (!active || !available || !primaryPrNumber || gitlab) {
      setPrStack(null);
      return;
    }
    if (source.cloud || !source.prStack) {
      const loadedPrs = visibleRows.map((row) => row.pr).filter((pr): pr is PullRequest => Boolean(pr));
      setPrStack(buildPrStackFromPrs(loadedPrs, primaryPrNumber));
      return;
    }
    let cancelled = false;
    void source.prStack(primaryPrNumber).then(
      (next) => { if (!cancelled) setPrStack(next); },
      () => { if (!cancelled) setPrStack(null); },
    );
    return () => { cancelled = true; };
  }, [active, available, primaryPrNumber, source, tick, gitlab, visibleRows]);

  // A new pull request's description starts from the repository's template, as GitHub's own form does.
  const wantsTemplate = !!(cwd && !source.cloud && !selectedPr && inline && status && status.branch && status.branch !== status.defaultBranch);
  useEffect(() => {
    if (!wantsTemplate || !cwd) return;
    let cancelled = false;
    void (async () => {
      for (const path of [".github/pull_request_template.md", ".github/PULL_REQUEST_TEMPLATE.md", "docs/pull_request_template.md", "pull_request_template.md"]) {
        try {
          const file = await fs.readText(`${cwd.replace(/\/$/, "")}/${path}`);
          if (cancelled) return;
          if (!file.binary && file.content.trim()) {
            setTemplate({ path, text: file.content });
            setBody((old) => old || file.content);
            return;
          }
        } catch { /* Not there: the next place GitHub looks. */ }
      }
    })();
    return () => { cancelled = true; };
  }, [wantsTemplate, cwd]);

  // Base branches to choose from when creating: the remote's, then local ones.
  useEffect(() => {
    if (!creating) return;
    let cancelled = false;
    source
      .branches()
      .then((all) => {
        if (cancelled || !Array.isArray(all)) return;
        const names = new Set<string>();
        for (const b of all) if (b.remote && b.name.startsWith("origin/")) names.add(b.name.slice("origin/".length));
        for (const b of all) if (!b.remote) names.add(b.name);
        if (branch) names.delete(branch);
        setBases([...names].sort());
        setBasesError(null);
      })
      .catch((e) => !cancelled && setBasesError(source.errorMessage(e)));
    return () => {
      cancelled = true;
    };
  }, [source, creating, branch, basesAttempt]);

  // Also discover externally created follow-ups when all known PRs are closed.
  useEffect(() => {
    if (!active || loading || working) return;
    const id = window.setTimeout(() => setTick((t) => t + 1), pendingRuns.some((p) => p.until > Date.now()) ? 5_000 : 30_000);
    return () => window.clearTimeout(id);
  }, [active, loading, working, tick, pendingRuns]);

  const actionLock = useRef<number | null>(null);
  const act = async (label: string, fn: () => Promise<string | null | void>, reconcile = true) => {
    if (actionLock.current === generation) return false;
    actionLock.current = generation;
    actionError.current = null;
    setWorking(label);
    setError(null);
    setNotice(null);
    try {
      const said = await fn();
      if (!mounted.current || selected.current.generation !== generation) return false;
      if (said) setNotice(said);
      if (reconcile) setTick((t) => t + 1);
      return true;
    } catch (e) {
      if (!mounted.current || selected.current.generation !== generation) return false;
      actionError.current = source.errorMessage(e);
      setError(actionError.current);
      setErrorFrom("action");
      // Reconcile a lost answer, but a revoked action cannot start a fresh
      // generation of reads. Normal refresh/new actions remain available.
      if (reconcile && !actionError.current.includes(PRIVACY_MESSAGE)) setTick((t) => t + 1);
      return false;
    } finally {
      if (actionLock.current === generation) actionLock.current = null;
      if (mounted.current && selected.current.generation === generation) setWorking(null);
    }
  };

  /**
   * Re-run a PR's Actions runs (its failed jobs, with `failedOnly`), or one
   * check's run. GitHub refusing is said as a toast naming the PR with
   * GitHub's reason and the run (PRO-394, design 05.17), not as a Git error.
   */
  const rerun = (pr: PullRequest, failedOnly: boolean, only?: PrCheck) => void act("rerun", async () => {
    if (!source.canWrite || !source.rerunCheck || !source.checkAuthority) throw new Error("Re-running checks is unavailable here.");
    const checks = only ? [only] : actionsRuns(pr, failedOnly);
    let at: PrCheck | undefined = checks[0];
    try {
      const authority = await source.checkAuthority();
      for (const check of checks) {
        at = check;
        // A navigation during a batch cancels the remaining outward actions.
        if (!mounted.current || selected.current.generation !== generation) return;
        await source.rerunCheck(pr.url, check.url!, failedOnly, authority);
        if (!mounted.current || selected.current.generation !== generation) return;
        const runId = check.actions!.runId;
        setPendingRuns((old) => [...old.filter((p) => p.until > Date.now() && !(p.prUrl === pr.url && p.runId === runId)), {
          prUrl: pr.url, runId, failedOnly, signature: runSignature(pr, runId), until: Date.now() + 60_000,
        }]);
      }
    } catch (error) {
      if (mounted.current && selected.current.generation === generation) showRerunFailed({ prNumber: pr.number, error: source.errorMessage(error), runUrl: webUrl(at?.url) });
      return null;
    }
    return `Re-run requested for ${checks.length} Actions ${checks.length === 1 ? "run" : "runs"}.`;
  // An Actions reply can arrive after its ticket expires, including success or
  // an ordinary error. Keep its result, then let independent polling/manual
  // refresh read again; this old action cannot initiate unscoped reconciliation.
  }, false);

  /** Only a link made with "Link pull request…" (PRO-294) is undone; a PR the session opened stays. */
  const unlink = (row: SessionPr): (() => void) | undefined => {
    const association = row.association;
    if (selectedPr || !sessionId || !association?.linked || (source.cloud && (!branchPrLinks || !source.unlinkPr))) return undefined;
    return () => void act("unlink", async () => {
      await (source.unlinkPr ? source.unlinkPr(sessionId, association.url) : unlinkPr(sessionId, association.url));
      return `Unlinked #${association.number}. Its checks and review are no longer shown here.`;
    });
  };

  /** Merged from here: where workspaces are removed once merged, this one is looked at now rather than at the next pass. */
  // `asked` is what the dialog showed and the person agreed to. This panel's own row can be newer by then, so the commit is never read from it.
  const merge = (row: SessionPr, method: "merge" | "squash" | "rebase" | "queue", choices?: MergeChoices, asked?: { number: number; headSha: string | undefined }) =>
    void act("merge", async () => {
      const head = method === "queue" ? undefined : asked?.headSha;
      await (row.association && source.prAccess ? source.prAccess(row.association).merge(method, head) : source.mergePr(asked?.number ?? row.pr!.number, method, head));
      if (method === "queue") return;
      noteMerge(row.pr!.url, method);
      const kept = await deleteBranchOf(row, choices);
      if (kept) return `Merged. ${kept}`;
    }).then(async (done) => {
      if (!done) return;
      // Keep the session when merging a lower stack PR while upper PRs still build on it (PRO-257, design 05.18).
      await settleWorkspace(row, choices, !!prStack && prStack.items.some((item) => item.state === "OPEN" && item.number !== row.pr!.number));
    });
  /** "Delete the branch after merge", for this pull request's own branch. Says why when it stays. */
  const deleteBranchOf = async (row: SessionPr, choices: MergeChoices | undefined): Promise<string | null> => {
    if (!choices?.deleteBranch || !source.deleteMergedBranch) return null;
    try { await source.deleteMergedBranch(row.pr!.number, row.association?.url); return null; }
    catch (e) { return `Its branch on ${site} was kept: ${source.errorMessage(e)}.`; }
  };
  /** What the merge leaves of this session's workspace, as it was ticked. `builtOn` is while open pull requests still build on it. */
  const settleWorkspace = async (row: SessionPr, choices: MergeChoices | undefined, builtOn: boolean) => {
    await requestMergedSweep();
    if (!workspace || !cwd) return;
    if (row.current && builtOn) {
      await holdMergedWorkspace(LOCAL_HOST, cwd, true).catch(() => {});
      return;
    }
    const next = afterMerge(row.current, choices, mergedCleanupOn(getMergedCleanup().settings, workspace.projectPath));
    if (next === "hold") await holdMergedWorkspace(LOCAL_HOST, cwd, true).catch(() => {});
    else if (next === "archive") workspace.onDelete();
  };
  const mergeStack = (row: SessionPr, method: "merge" | "squash" | "rebase", choices: MergeChoices, asked: MergeStackOffer) =>
    void act("merge", async () => {
      if (!source.mergeStack) throw new Error("Merge stack is unavailable here.");
      const result = await source.mergeStack(asked.entries, asked.rootBase, method);
      if (result.failed) {
        const mergedNote = result.merged.length > 0 ? `Merged ${result.merged.map((n) => `#${n}`).join(", ")}. ` : "";
        throw new Error(`${mergedNote}Stopped at #${result.failed.number}: ${result.failed.reason}`);
      }
      // Only now: until the last one is merged, those above still build on this branch and this session.
      const kept = await deleteBranchOf(row, choices);
      return `Merged stack (${result.merged.map((n) => `#${n}`).join(", ")}).${kept ? ` #${row.pr!.number}: ${kept}` : ""}`;
    }).then(async (done) => { if (done) await settleWorkspace(row, choices, false); });
  const toggleAutomerge = (row: SessionPr) =>
    void act("automerge", async () => {
      if (!source.setAutoMerge || !row.pr) throw new Error("Automerge is unavailable here.");
      const next = !row.pr.autoMergeEnabled;
      const methods = conversations[row.identity]?.mergeMethods ?? row.pr.mergeMethods;
      const preferred = (methods?.default?.toLowerCase() as "merge" | "squash" | "rebase" | undefined) ?? "squash";
      await source.setAutoMerge(row.pr.number, next, preferred, row.association?.url);
      return next ? `Automerge enabled for #${row.pr.number}.` : `Automerge disabled for #${row.pr.number}.`;
    });
  const archiveDefault = (row: SessionPr) => workspace && cwd && row.current ? mergedCleanupOn(cleanup.settings, workspace.projectPath) : null;
  const mergeMenu = (row: SessionPr, size: "xs" | "sm", ready: ReturnType<typeof mergeReadiness>, offered: boolean) => {
    const pr = row.pr!;
    const read = conversations[row.identity];
    const openInStack = prStack && source.mergeStack && prStack.items.some((item) => item.number === pr.number)
      ? prStack.items.filter((item) => item.state === "OPEN")
      : [];
    const stackProp = prStack && openInStack.length >= 2 ? { rootBase: prStack.rootBase, entries: openInStack, onMergeStack: (method: Parameters<typeof mergeStack>[1], choices: MergeChoices, asked: MergeStackOffer) => mergeStack(row, method, choices, asked) } : null;
    return <MergeButton number={pr.number} url={pr.url} base={pr.base} headSha={pr.headSha} methods={read?.mergeMethods ?? pr.mergeMethods} commits={read?.commits} size={size}
      disabled={!!working || loading || !fresh || !ready.ok} blocked={!ready.ok ? ready.label : offered ? null : "it goes through a merge queue"} working={working === "merge"} offered={offered}
      onAsking={(asking) => setMergeAsked((was) => asking ? row.identity : was === row.identity ? null : was)}
      archive={archiveDefault(row)} canDeleteBranch={!!source.deleteMergedBranch && !source.cloud && !gitlab} shortcutMethod={row.current ? shortcutMethod : null}
      stack={stackProp}
      onMerge={(method, choices, asked) => merge(row, method, choices, asked)} />;
  };

  if (connection && connection.state !== "connected" && gitlab) {
    return <GitLabSetup key={source.key} status={connection} onRefresh={() => setTick((value) => value + 1)} />;
  }
  if (connection && connection.state !== "connected") {
    return <GitHubSetup key={source.key} status={connection} onConnectingChange={(value) => setLoginSource(value ? source : null)} onRefresh={() => setTick((value) => value + 1)} />;
  }
  if (connection?.state === "connected" && hasRemote === false && source.addRemote) {
    return <AddRemote key={source.key} source={source} onDone={() => setTick((value) => value + 1)} />;
  }
  if (available === false) {
    const cli = gitlab ? "glab" : "gh";
    if (inline) return held ? null : <div><NextLine tone="muted" text={<>Install <span className="font-mono">{cli}</span> and run <span className="font-mono">{cli} auth login</span> to open a {noun}</>} /></div>;
    return (
      <div className="px-3 py-4 text-xs text-muted-foreground">
        {site} is unavailable. Check the workspace’s {site} connection and refresh.
      </div>
    );
  }

  const openInTab = !selectedPr && !source.cloud && !gitlab && cwd ? (row: SessionPr) => {
    const pr = row.pr!;
    openPr(sessionId ?? `checkout:${cwd}`, cwd, row.association ?? { url: pr.url, number: pr.number, head: pr.head, scope: { kind: "local", cwd } });
  } : undefined;
  // The session's own pull requests: one linked from another branch (PRO-294) is only shown here, and says nothing of whether this branch is done.
  const ownWork = (row: SessionPr) => row.current || !row.association?.linked;
  // GitHub's merge queue; GitLab's merge trains are not offered here.
  const queueable = (pr: PullRequest) => !gitlab && canQueue(pr);
  const open = visibleRows.filter((row) => ownWork(row) && row.pr?.state === "OPEN");
  const currentBranch = status?.branch ?? branch;
  const branchFresh = loadedSelection === selection && !loading && (!error || errorFrom === "action");
  const fresh = branchFresh && !visibleRows.some((row) => row.error);
  const currentOpen = visibleRows.some((row) => row.current && row.pr?.state === "OPEN");
  const workLanded = status?.aheadOfBase === 0 || !!(landed?.safe && landed.head === status?.head && landed.branch === currentBranch);
  const needsLandedProof = visibleRows.some((row) => row.current && row.pr?.state === "MERGED");
  const canCreate = !selectedPr && fresh && (!needsLandedProof || landed !== null) && !workLanded && !currentOpen && status && status.defaultBranch && currentBranch && currentBranch !== status.defaultBranch && (status.aheadOfBase ?? 0) > 0;
  const latestCurrent = visibleRows.filter((row) => row.current && row.pr?.head === currentBranch).sort((a, b) => (b.pr?.number ?? 0) - (a.pr?.number ?? 0))[0]?.pr;
  const merged = fresh && !busy && !pendingCreation && latestCurrent?.state === "MERGED" && open.length === 0
    && status && !status.dirty && status.ahead === 0 && workLanded;
  const showDraft = inline && !selectedPr && fresh && !!status && !!currentBranch && !!status.defaultBranch && currentBranch !== status.defaultBranch && !currentOpen && !merged;
  const linkBranchPr = source.linkBranchPr;
  // The runtime verifies the submitted URL against the current branch.
  const canLinkBranchPr = branchPrLinks && !selectedPr && branchFresh && !currentOpen && sessionId && currentBranch && status?.defaultBranch && currentBranch !== status.defaultBranch && linkBranchPr;
  const disposition = !!workspaceKey && checkedWorkspace?.key === workspaceKey
    && checkedWorkspace.disposition.branch === currentBranch && checkedWorkspace.disposition.pr?.url === latestCurrent?.url
    ? checkedWorkspace.disposition : null;
  const canDelete = canDeleteMergedWorkspace(disposition);
  const deleteOnMachine = machineWorkspace && fresh && !pendingCreation && open.length === 0 && offersWorkspaceDelete(
    disposition, busy || machineWorkspace.host.turnRunning(disposition?.sessionIds ?? []),
  ) ? () => openWorkspaceDelete(machineWorkspace.projectPath, machineWorkspace.path, machineWorkspace.name, machineWorkspace.host) : undefined;

  return (
    <div className={cn("flex flex-col", inline ? "gap-2" : "h-full min-h-0 overflow-y-auto scrollbar-thin")}>
      {/* Inline, the tab's own refresh reads it again, and it is read every 30 seconds besides. */}
      {!inline && (
        <div className="flex items-center justify-end px-3 pt-2">
          <Button size="xs" className="text-xs" variant="ghost" disabled={loading || !!working} onClick={() => { setTick((t) => t + 1); setConversationRefresh((value) => value + 1); }} aria-label={`Refresh ${noun}s`}>
            {loading ? <ProcessingMark tone="current" decorative className="size-3.5" /> : <RefreshCw className="size-3.5" />} Refresh
          </Button>
        </div>
      )}
      {error && inline && errorFrom === "load" && !prErrorKind(error) ? (
        // Not reaching GitHub is no fault of the reader's: said once, quietly, the detail on hover.
        <p className="px-4 text-xs text-faint" title={error} data-testid="pr-unreachable">Can't reach {site} right now. {Noun}s will show when it answers.</p>
      ) : error && (source.cloud ? <div role="alert" className="mx-3 mt-2 rounded-md bg-destructive/10 px-2 py-1 text-xs text-destructive">{error} <Button size="xs" variant="outline" onClick={() => setTick((value) => value + 1)}>Retry</Button></div> : <GitError details={error} onRetry={() => setTick((value) => value + 1)} onConnect={() => setConnection({ state: "signed_out", details: null, hostname: connection?.hostname })} />)}
      {notice && <div role="status" className="mx-3 mt-2 rounded-md bg-well px-2 py-1 text-xs text-muted-foreground">{notice}</div>}
      {loadedSelection === selection && pendingCreation && (
        <div className="space-y-1 px-4 text-xs text-muted-foreground" data-testid="pr-pending-creation">
          <p>{source.reconcilePrCreation
            ? `A recently created ${noun} is awaiting verification. Once it is merged or closed, verify it to allow removing this workspace.`
            : `A recently created ${noun} is awaiting verification. Retry creation from its branch before removing this workspace.`}</p>
          {source.reconcilePrCreation && pendingCreationUrls.map((url) => (
            <Button key={url} size="xs" variant="outline" disabled={!!working} title={url}
              onClick={() => void act("verify", () => source.reconcilePrCreation!(url).then(() => `Verified ${url}.`))}>
              Verify {url.replace(/^https:\/\/[^/]+\//, "")}
            </Button>
          ))}
        </div>
      )}
      {canLinkBranchPr && (linkUrl === null ? (
        <Button size="xs" variant="outline" className="mx-3 self-start" disabled={!!working} onClick={() => setLinkUrl("")}>Link existing branch {short}</Button>
      ) : (
        <form className="mx-3 space-y-2 rounded-md bg-well p-2 text-xs" onSubmit={(event) => {
          event.preventDefault();
          const url = linkUrl.trim();
          if (url) void act("link", () => linkBranchPr(sessionId, url, currentBranch)).then((saved) => { if (saved) setLinkUrl(null); });
        }}>
          <label className="flex flex-col gap-1">
            {Noun} URL
            <input className="min-w-0 rounded-md border border-hairline bg-background px-2 py-1" type="url" value={linkUrl} disabled={!!working} onChange={(event) => setLinkUrl(event.target.value)} />
          </label>
          <div className="flex gap-2">
            <Button type="submit" size="xs" variant="secondary" disabled={!!working || !linkUrl.trim()}>Link {noun}</Button>
            <Button type="button" size="xs" variant="ghost" disabled={!!working} onClick={() => setLinkUrl(null)}>Cancel</Button>
          </div>
        </form>
      ))}
      {/* In the Branch tab, the merged card's WHAT NEXT says this (design 05.12). */}
      {!inline && (workspace || onSettle) && merged && (
        <div className="mx-3 mt-2 flex items-center gap-2 rounded-md bg-merged/10 px-2 py-1.5 text-xs">
          <GitMerge className="size-3.5 shrink-0 text-merged" />
          <span className="flex-1 text-foreground">This branch has been merged.</span>
          {canDelete ? (
            <Button size="xs" variant="outline" onClick={workspace?.onDelete}>
              Archive the session
            </Button>
          ) : onSettle && !workspace ? (
            <Button size="xs" className="text-xs" variant="outline" onClick={onSettle}>
              Settle worktree
            </Button>
          ) : null}
        </div>
      )}
      {/* Clean-up's word on a merged workspace goes under the merged pull request's WHAT NEXT; with no such row shown
          (GitHub unreachable, say), it stands on its own here. */}
      {inline && cwd && !source.cloud && !visibleRows.some((row) => row.current && row.pr?.state === "MERGED") && <div className="px-3 empty:hidden"><MergedWorkspaceStep cwd={cwd} /></div>}
      {loading && prs.length === 0 && !inline && <div className="tx-late px-3 py-3 text-xs text-faint">Loading…</div>}
      {graphiteEnabled && graphiteState?.status === "missing_cli" && (
        <section
          data-testid="graphite-missing-cli"
          aria-label="Graphite CLI required"
          className="flex flex-col gap-1.5 border-b border-hairline bg-well/40 px-3 py-2.5 text-xs"
        >
          <div className="flex items-center gap-2">
            <span className="font-medium text-foreground">Graphite CLI (<span className="font-mono">gt</span>) not found</span>
            <Button size="xs" variant="outline" className="ml-auto" onClick={() => setTick((t) => t + 1)}>Retry</Button>
          </div>
          <p className="text-muted-foreground">{graphiteState.instructions}</p>
          <code className="rounded border border-hairline bg-background px-2 py-1 font-mono text-xs text-foreground">
            {graphiteState.installCommand}
          </code>
        </section>
      )}
      {(() => {
        const effectiveStack = graphiteEnabled && graphiteState?.status === "ready"
          ? (buildGraphitePrStack(graphiteState.stack, prs, prStack) ?? prStack)
          : prStack;
        if (!effectiveStack || gitlab) return null;
        return (
          <PrStackCard
            stack={effectiveStack}
            syncing={working === "sync-stack"}
            onStackChanges={(baseBranch) => {
              const stackBase = effectiveStack.source === "graphite" && graphiteState?.status === "ready"
                ? graphiteState.stack.currentParent
                : baseBranch;
              requestStackChangesScope(source.key, stackBase);
              showPanelTab("changes");
            }}
            onSyncStack={effectiveStack.source === "graphite" && cwd
              ? () => void act("sync-stack", async () => {
                  const res = await graphite.sync(cwd);
                  return res.output || "Synced Graphite stack.";
                }, true)
              : !agentTab.unavailable && currentBranch ? () => void act("sync-stack", async () => {
                  const prompt = buildSyncStackPrompt(effectiveStack, currentBranch);
                  const sent = await agentTab.send(prompt);
                  return sent.queued ? "Sync stack prompt queued in the active agent tab." : "Asked agent to rebase and sync the stack.";
                }, false) : undefined}
            onOpenPr={(item: StackItem) => {
              if (!source.cloud && cwd && item.url) {
                openPr(sessionId ?? `checkout:${cwd}`, cwd, { url: item.url, number: item.number, head: item.head, scope: { kind: "local", cwd } });
              } else if (item.url) {
                void openPrExternally(item.url).catch((e) => showError(`Open ${noun}`, e));
              }
            }}
            onOpenGraphite={effectiveStack.stackUrl ? () => void openExternalWebUrl(effectiveStack.stackUrl!).catch((e) => showError("Open in Graphite", e)) : undefined}
            showSessionKept={!!workspace}
            onArchiveAnyway={workspace?.onDelete}
          />
        );
      })()}
      {visibleRows.map((row) => {
        const pr = row.pr;
        const onUnlink = unlink(row);
        if (!pr) return <div key={row.identity} role="alert" className="border-b border-hairline px-3 py-3 text-xs">
          <button type="button" onClick={() => void openExternalWebUrl(row.identity).catch((e) => showError(`Open ${noun}`, e))} className="hover:underline">{row.identity}</button>
          <div className="text-destructive">Could not refresh this {noun}.</div>
          <CommandDetails details={row.error} />
          {onUnlink && <Button size="xs" variant="outline" disabled={!!working} onClick={onUnlink}>Unlink #{row.association?.number}</Button>}
        </div>;
        const ready = mergeReadiness(pr, { treatOptionalChecksAsBlocking: prefs.treatOptionalChecksAsBlocking });
        // GitHub's reviews and conversation are never read for a merge request, known by its address
        // while the project check is still pending.
        const githubOnly = !gitlab && !isMergeRequestUrl(pr.url);
        const reviews = !githubOnly ? null : <ReviewThreads source={source} url={pr.url} number={pr.number} sessionId={sessionId} active={active} prState={pr.state} />;
        // A check's log opens in a centre tab beside the chat (PRO-394, design 05.09, D6).
        const logSession = sessionId ?? (cwd ? `checkout:${cwd}` : undefined);
        const failures = pr.checks.filter(isFailingCheck).length;
        const onOpenLog = !gitlab && logSession && (source.cloud || cwd) ? (check: PrCheck) => {
          if (!check.url || !check.actions) return;
          openCheckLog(logSession, cwd ?? "", pr, { name: check.name, url: check.url, state: check.state, runId: check.actions.runId, jobId: check.actions.jobId, startedAt: check.startedAt, completedAt: check.completedAt, summary: check.summary }, failures, { cloud: Boolean(source.cloud) });
        } : undefined;
        const shown = editors.editors.find((entry) => entry.kind === "checkLog" && entry.sessionId === logSession && shownTab?.kind === "review" && shownTab.id === entry.id);
        const checks = <PrChecks pr={pr} source={source} disabled={!!working || loading || !fresh} fixBusy={fixBusy}
          onRerun={(failedOnly) => rerun(pr, failedOnly)}
          onRerunCheck={(check) => rerun(pr, isFailingCheck(check), check)}
          onOpenLog={onOpenLog}
          viewing={shown?.kind === "checkLog" && shown.check.prUrl === pr.url ? shown.check.url : null}
          onFix={onFixErrors && pr.state === "OPEN" && ownWork(row) ? () => { void onFixErrors(pr).catch((e) => showError("Fix check errors", e)); } : undefined} />;
        const isMerged = pr.state === "MERGED";
        // Once merged: what to do with this session next, said under WHAT NEXT (design 05.12).
        const whatNext = isMerged && inline && row.current
          ? deleteOnMachine && pr.url === latestCurrent?.url
            ? <Button size="xs" variant="outline" className="self-start" onClick={deleteOnMachine}>Delete workspace</Button>
            : cwd && !source.cloud
              ? <MergedWorkspaceStep cwd={cwd} embedded onArchive={canDelete && merged ? workspace?.onDelete : undefined} />
              : undefined
          : undefined;
        // This owns the description as well as its editor, including in a PR tab.
        const conversation = !githubOnly ? whatNext ?? null : <PrConversation key={`${selection}:${row.identity}`} source={source} row={row} active={active} refresh={conversationRefresh}
          merged={isMerged} whatNext={whatNext}
          onSummary={(summary) => { if (selected.current.generation === generation) setSummaries((old) => ({ ...old, [row.identity]: summary })); }}
          onRead={(read) => { if (selected.current.generation === generation) setConversations((previous) => previous[row.identity] === read ? previous : { ...previous, [row.identity]: read }); }}
          onEdited={(title, body) => {
            if (selected.current.generation !== generation) return;
            setRows((previous) => previous.map((entry) => entry.identity === row.identity && entry.pr && (entry.pr.title !== title || entry.pr.body !== body) ? { ...entry, pr: { ...entry.pr, title, body } } : entry));
          }} />;
        const showAutomerge = !gitlab && prefs.showAutomergeButton && source.canWrite && !!source.setAutoMerge && pr.state === "OPEN" && !pr.isDraft && !pr.mergeQueueEnabled;
        const automergeButton = showAutomerge ? (
          <Button size={inline ? "xs" : "sm"} variant={pr.autoMergeEnabled ? "secondary" : "outline"} disabled={!!working || loading || !fresh}
            onClick={() => toggleAutomerge(row)} aria-pressed={pr.autoMergeEnabled}>
            {working === "automerge" && <ProcessingMark size="icon" tone="current" decorative />}
            {pr.autoMergeEnabled ? "Automerge on" : "Automerge"}
          </Button>
        ) : null;
        const remoteVerifyCapable = Boolean(
          source.cloud && hasUnifiedCapability(source.remoteClient, VERIFY_PR_CAPABILITY),
        );
        const remoteVerifyRouting =
          source.cloud && remoteVerifyCapable
            ? {
                client: source.remoteClient ?? null,
                targetKey: source.key,
                repo: source.remoteRepo ?? null,
              }
            : undefined;
        const verifyWorkspaceDir = !source.cloud
          ? (cwd ?? null)
          : remoteVerifyCapable || boundCloudVmId
            ? (cwd && !isRemotePath(cwd) ? cwd : "/workspace")
            : null;
        const verifyTarget = githubOnly && pr.state === "OPEN" && verifyWorkspaceDir
          ? parseGithubPrTarget(pr.url)
          : null;
        const verifyOpen = Boolean(verifyTarget && verifyOpenPrs[row.identity]);
        const toggleVerify = verifyTarget
          ? () => setVerifyOpenPrs((old) => ({ ...old, [row.identity]: !old[row.identity] }))
          : undefined;
        const verifyCard = verifyTarget && verifyOpen && verifyWorkspaceDir ? (
          <VerifyPrCard
            repoSlug={verifyTarget.repoSlug}
            prNumber={pr.number}
            branch={pr.head}
            headSha={pr.headSha ?? ""}
            workspaceDir={verifyWorkspaceDir}
            githubHost={verifyTarget.githubHost}
            defaultRuntime={source.cloud ? (remoteVerifyCapable ? "localHost" : "cloudVm") : undefined}
            isRemoteWorkspace={Boolean(source.cloud)}
            remoteVerify={remoteVerifyRouting}
            remoteVerifyCapable={remoteVerifyCapable}
            cloudVmId={boundCloudVmId}
            localVmId={localVmId}
            onClose={() => setVerifyOpenPrs((old) => ({ ...old, [row.identity]: false }))}
            onPublished={() => setConversationRefresh((value) => value + 1)}
          />
        ) : null;
        if (inline) return <div key={row.identity}><InlinePr linked={row.association?.linked} onUnlink={onUnlink} unlinkDisabled={!!working} reviews={reviews} onOpen={openInTab ? () => openInTab(row) : undefined} onOpenExternal={() => void openPrExternally(pr.url).catch((e) => showError(`Open ${noun}`, e))} openPrTarget={prefs.openPrIn} forge={forge} pr={pr} ready={ready} held={held && mergeAsked !== row.identity} checks={isMerged ? null : checks}
          verifyOpen={verifyOpen} onToggleVerify={toggleVerify} verifyCard={verifyCard}
          commits={row.current && status?.branch === pr.head ? status.aheadOfBase : null} summary={summaries[row.identity]} actions={pr.state === "OPEN" && source.canWrite && ((pr.isDraft && !gitlab) || queueable(pr) || (ready.ok && !pr.mergeQueueEnabled) || showAutomerge || mergeAsked === row.identity) && (
          <>
            {pr.isDraft && !gitlab && (
              <Button size="sm" variant="secondary" disabled={!!working || loading || !fresh} onClick={() => void act("ready", () => row.association && source.prAccess ? source.prAccess(row.association).ready() : source.readyPr(pr.number))}>
                {working === "ready" && <ProcessingMark size="icon" tone="current" decorative />} Mark ready
              </Button>
            )}
            {queueable(pr) && <Button size="xs" disabled={!!working || loading || !fresh} onClick={() => merge(row, "queue")}>Add to merge queue</Button>}
            {automergeButton}
            {((ready.ok && !pr.mergeQueueEnabled) || mergeAsked === row.identity) && mergeMenu(row, "xs", ready, ready.ok && !pr.mergeQueueEnabled)}
          </>
        )} /><div className="px-3 pt-2 pb-3">{conversation}</div>{isMerged && checks}</div>;
        return (
          <div key={row.identity} className="border-b border-hairline px-3 py-3">
            <div className="flex items-start gap-2">
              {pr.state === "MERGED" ? (
                <GitMerge className="mt-0.5 size-4 shrink-0 text-merged" />
              ) : pr.state === "OPEN" && pr.isDraft ? (
                <GitPullRequestDraft className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              ) : pr.state === "OPEN" ? (
                <CircleDot className="mt-0.5 size-4 shrink-0 text-add" />
              ) : (
                <X className="mt-0.5 size-4 shrink-0 text-destructive" />
              )}
              {openInTab && <WithTooltip label={`Open PR #${pr.number} in its own tab`}><Button size="icon-xs" variant="ghost" aria-label={`Open PR #${pr.number} in its own tab`} onClick={() => openInTab(row)}><Maximize2 /></Button></WithTooltip>}
              {onUnlink && <WithTooltip label={`Unlink #${pr.number}`}><Button size="icon-xs" variant="ghost" aria-label={`Unlink #${pr.number}`} disabled={!!working} onClick={onUnlink}><Unplug /></Button></WithTooltip>}
              <div className="min-w-0 flex-1">
                <button type="button" onClick={() => void openPrExternally(pr.url).catch((e) => showError(`Open ${noun}`, e))} className="group flex items-center gap-1 text-left text-xs font-medium hover:underline">
                  <span className="truncate">{pr.title}</span>
                  <ExternalLink className="size-3 shrink-0 text-faint opacity-0 group-hover:opacity-100" />
                </button>
                <div className="text-xs text-faint">
                  {row.association?.linked && <LinkedTag />}
                  #{pr.number} · {pr.state === "OPEN" ? (pr.isDraft ? "Draft" : "Open") : pr.state === "MERGED" ? "Merged" : "Closed"} · {pr.url.replace(/^https:\/\//, "").replace(/\/pull\/\d+\/?$/, "").replace(/\/-\/merge_requests\/\d+\/?$/, "")}
                  <br /><span className="font-mono">{pr.head}</span> into <span className="font-mono">{pr.base}</span> · <span className="text-add">+{pr.additions}</span>{" "}
                  <span className="text-destructive">−{pr.deletions}</span>
                </div>
              </div>
            </div>
            {pr.state === "OPEN" && pr.mergeQueueEntry && <p className="mt-2 text-xs text-faint">Queue position {pr.mergeQueueEntry.position}</p>}
            {pr.checks.length > 0 && <div className="mt-2">{checks}</div>}
            <Deployments pr={pr} />
            {pr.detailsError && <p role="alert" className="mt-2 text-xs text-destructive">Could not refresh merge details: {pr.detailsError}</p>}
            {pr.state === "OPEN" && (
              <div className="mt-3 flex items-center gap-2">
                <span className={cn("text-xs", ready.ok && pr.mergeState !== "UNSTABLE" ? "text-add" : "text-muted-foreground")}>{ready.label}</span>
                <div className="ml-auto flex items-center gap-1">
                  {pr.isDraft && !gitlab && source.canWrite && (
                    <Button size="sm" variant="secondary" disabled={!!working || loading || !fresh} onClick={() => void act("ready", () => row.association && source.prAccess ? source.prAccess(row.association).ready() : source.readyPr(pr.number))}>
                      Mark ready
                    </Button>
                  )}
                  {source.canWrite && queueable(pr) && <Button size="sm" disabled={!!working || loading || !fresh} onClick={() => merge(row, "queue")}>Add to merge queue</Button>}
                  {automergeButton}
                  {source.canWrite && (!pr.mergeQueueEnabled || mergeAsked === row.identity) && mergeMenu(row, "sm", ready, !pr.mergeQueueEnabled)}
                </div>
              </div>
            )}
            {toggleVerify && (
              <div className="mt-2.5 flex flex-col gap-2">
                <div>
                  <Button
                    size="xs"
                    variant={verifyOpen ? "secondary" : "outline"}
                    aria-expanded={verifyOpen}
                    data-testid="pr-verify-toggle"
                    className="text-xs"
                    onClick={toggleVerify}
                  >
                    <VideoCamera className="size-3" />
                    Verify and record
                  </Button>
                </div>
                {verifyCard}
              </div>
            )}
            <div className="mt-3">{conversation}</div>
            {!isMerged && reviews}
          </div>
        );
      })}

      {/* No pull request yet: its draft, filled in here, in place of a step to push first (PRO-394, design 05.06). */}
      {showDraft && status && currentBranch && status.defaultBranch && (
        <PrDraft
          cwd={cwd}
          forge={forge}
          head={currentBranch}
          base={base ?? status.defaultBranch}
          bases={[...new Set([base ?? status.defaultBranch, ...bases])]}
          onBase={setBase}
          onOpenBases={() => setCreating(true)}
          ahead={status.aheadOfBase ?? 0}
          pushed={!!status.upstream && status.ahead === 0}
          title={title}
          body={body}
          template={template?.path ?? null}
          onTitle={setTitle}
          onBody={setBody}
          draft={draft}
          onDraft={setDraft}
          canCreate={!!canCreate && source.canWrite}
          working={working === "create"}
          disabled={!!working || !fresh || !!currentOpen}
          onCreateWithAgent={!gitlab && !agentTab.unavailable && canCreate ? (asDraft) => void act("create", async () => {
            const prompt = withActionPrompt(
              buildCreatePrPrompt({
                branch: currentBranch,
                base: base ?? status.defaultBranch,
                draft: asDraft,
                title: title.trim() || null,
                body: body.trim() && body !== template?.text ? body : null,
                templatePath: template?.path ?? null,
                extraInstructions: getPrefs().createPrInstructions,
              }),
              "createPr",
              sessionId ?? null,
            );
            const result = await agentTab.send(prompt);
            return result.queued ? "Create PR prompt queued in the active agent tab." : "Asked agent to create the pull request.";
          }, false) : undefined}
          onCreateManually={source.remoteUrl ? () => void (async () => {
            try {
              const remoteUrl = await source.remoteUrl!();
              if (gitlab) {
                const create = gitlabNewMergeRequestUrl(remoteUrl, currentBranch);
                if (!create) throw new Error("Could not build a GitLab merge request URL from this repository's remote.");
                await openExternalWebUrl(create);
                return;
              }
              const compare = githubCompareUrl(remoteUrl, base ?? status.defaultBranch, currentBranch);
              if (!compare) throw new Error("Could not build a GitHub compare URL from this repository's remote.");
              await openExternalWebUrl(compare);
            } catch (e) {
              showError(`Create ${short} manually`, e);
            }
          })() : undefined}
          onCreate={() => void act("create", async () => {
            const request = { title: title.trim(), body, base: base ?? status.defaultBranch ?? null, draft, sessionId, branch: currentBranch };
            if (!status.upstream || status.ahead > 0) {
              if (source.createPrWithPush) {
                if (!status.head) throw new Error("Refresh the branch before publishing.");
                return source.createPrWithPush(request, status.head);
              }
              await source.push();
            }
            return source.createPr(request);
          }).then((ok) => {
            if (!ok) return;
            setTitle("");
            setBody(template?.text ?? "");
          })}
        />
      )}
      {showDraft && creating && basesError && <div role="alert" className="mx-3 mb-2 text-xs text-destructive">Couldn’t read the branches to choose from. {basesError} <Button size="xs" variant="outline" onClick={() => { setBasesError(null); setBasesAttempt((n) => n + 1); }}>Retry</Button></div>}
      {!inline && canCreate && !creating && source.canWrite && (
        <div className="px-3 py-3">
          <div className="mb-2 text-xs text-muted-foreground">
            No {noun} for <span className="font-mono">{currentBranch}</span>.
            {status?.aheadOfBase != null && ` ${status.aheadOfBase} commit${status.aheadOfBase === 1 ? "" : "s"} ahead of ${status.defaultBranch}.`}
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setBase(status?.defaultBranch ?? null);
              setCreating(true);
            }}
            disabled={!status?.aheadOfBase}
          >
            Create {noun}
          </Button>
        </div>
      )}
      {creating && !inline && (
        <form
          className="flex flex-col gap-2 px-3 py-3"
          onSubmit={(e) => {
            e.preventDefault();
            void act("create", () => source.createPr({ title: title.trim(), body, base: base ?? status?.defaultBranch ?? null, draft, sessionId, branch: currentBranch ?? undefined })).then((ok) => {
              if (!ok) return;
              setCreating(false);
              setTitle("");
              setBody("");
            });
          }}
        >
          <input
            autoFocus
            aria-label={`${Noun} title`}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Title"
            className="h-8 rounded-md border border-hairline bg-transparent px-2 text-xs outline-none focus:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
          />
          <textarea
            aria-label={`${Noun} description`}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={4}
            placeholder="Description (markdown)"
            className="rounded-md border border-hairline bg-transparent px-2 py-1.5 text-xs outline-none focus:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
          />
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            Into
            <select
              aria-label="Base branch"
              value={base ?? ""}
              onChange={(e) => setBase(e.target.value || null)}
              className="h-7 min-w-0 flex-1 rounded-md border border-hairline bg-transparent px-1 font-mono text-xs outline-none focus:border-ring"
            >
              {[...new Set([base ?? status?.defaultBranch ?? "", ...bases])].filter(Boolean).map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {basesError && <div role="alert" className="text-xs text-destructive">Couldn’t read the branches to choose from. {basesError} <Button size="xs" variant="outline" onClick={() => { setBasesError(null); setBasesAttempt((n) => n + 1); }}>Retry</Button></div>}
          {!gitlab && <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} /> Draft
          </label>}
          <div className="flex items-center gap-1">
            <Button size="sm" variant="accent" type="submit" disabled={!title.trim() || !!working || !fresh || !!currentOpen}>
              {working === "create" ? <ProcessingMark size="icon" tone="current" decorative /> : null} Create
            </Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => setCreating(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {!inline && !loading && !error && prs.length === 0 && !canCreate && status && (
        <div className="px-3 py-4 text-xs text-muted-foreground">
          {status.branch === status.defaultBranch ? `On the default branch; nothing to open a ${noun} from.` : "Nothing here yet."}
        </div>
      )}
    </div>
  );
}

function reviewLabel(decision: string): string {
  return decision === "APPROVED" ? "approved" : decision === "CHANGES_REQUESTED" ? "changes requested" : decision === "REVIEW_REQUIRED" ? "review required" : decision.toLowerCase();
}

/** Said of a pull request linked by hand from another branch (PRO-294). */
function LinkedTag() {
  return (
    <span className="shrink-0 rounded bg-muted px-1.5 text-xs text-muted-foreground" title="Linked to this session. Its checks and review show here; Push still goes to this session's branch." data-testid="pr-linked">
      Linked
    </span>
  );
}

type PrSummary = { reviewers: PrReviewer[]; unresolvedThreads: number };

/** A pull request's state as a pill: Open, Draft, Merged, Closed (PRO-394). */
function StatePill({ pr }: { pr: PullRequest }) {
  const [label, Icon, tone] = pr.state === "MERGED" ? ["Merged", GitMerge, "text-merged"] as const
    : pr.state === "CLOSED" ? ["Closed", GitPullRequestClosed, "text-destructive"] as const
    : pr.isDraft ? ["Draft", GitPullRequestDraft, "text-muted-foreground"] as const
    : ["Open", GitPullRequest, "text-info"] as const;
  return <span className={cn("flex shrink-0 items-center gap-1 text-xs", tone)} data-testid="pr-state"><Icon className="size-3.5" aria-hidden />{label}</span>;
}

const initials = (login: string) => login.replace(/\[bot\]$/i, "").split(/[-_.\s/]+/).filter(Boolean).slice(0, 2).map((part) => part[0]!.toUpperCase()).join("") || login.slice(0, 2).toUpperCase();

/** "Review requested: SR, AK", or who approved or asked for changes, when nobody is still asked. */
function reviewLine(reviewers: PrReviewer[]): string | null {
  const people = reviewers.filter((reviewer) => reviewer.kind !== "bot");
  const requested = people.filter((reviewer) => reviewer.requested);
  if (requested.length) return `Review requested: ${requested.map((reviewer) => initials(reviewer.login)).join(", ")}`;
  const changes = people.filter((reviewer) => reviewer.state === "CHANGES_REQUESTED");
  if (changes.length) return `Changes requested by ${changes.map((reviewer) => reviewer.login).join(", ")}`;
  const approved = people.filter((reviewer) => reviewer.state === "APPROVED");
  if (approved.length) return `Approved by ${approved.map((reviewer) => reviewer.login).join(", ")}`;
  return null;
}

/**
 * The pull request at the top of the Checks tab (PRO-394, design 05.02): its
 * state pill, title and number; its branch into the base, commits and size;
 * who reviews it and its open threads.
 */
function PrHeader({ pr, commits, summary, linked, onOpen, onOpenExternal, openPrTarget = "github", forge, onUnlink, unlinkDisabled, verifyOpen, onToggleVerify }: { verifyOpen?: boolean; onToggleVerify?: () => void; pr: PullRequest; commits?: number | null; summary?: PrSummary; linked?: boolean; onOpen?: () => void; onOpenExternal?: () => void; openPrTarget?: OpenPrTarget; forge?: ProjectForge; onUnlink?: () => void; unlinkDisabled: boolean }) {
  const review = summary ? reviewLine(summary.reviewers) : null;
  const threads = summary?.unresolvedThreads ?? 0;
  const externalAction = onOpenExternal ?? (() => void openExternalWebUrl(pr.url));
  const externalLabel = openPrTargetLabel(openPrTarget, forge);
  return (
    <div className="flex min-w-0 flex-col gap-1.5 border-b border-hairline p-3" data-testid="pr-header">
      <div className="flex min-w-0 items-center gap-2">
        <StatePill pr={pr} />
        <button type="button" onClick={externalAction} className="min-w-0 truncate text-left text-xs font-medium text-foreground hover:underline" title={pr.title}>{pr.title}</button>
        <span className="shrink-0 font-mono text-xs text-faint">#{pr.number}</span>
        {linked && <LinkedTag />}
        <span className="ml-auto flex shrink-0 items-center">
          <WithTooltip label={externalLabel}><Button size="icon-xs" variant="ghost" aria-label={`${externalLabel.replace(/^Open/, `Open #${pr.number}`)}`} onClick={externalAction}><ExternalLink /></Button></WithTooltip>
          {(onOpen || onUnlink || onToggleVerify) && <DropdownMenu>
            <WithTooltip label="More"><DropdownMenuTrigger asChild><Button size="icon-xs" variant="ghost" aria-label={`More for #${pr.number}`}><EllipsisVertical /></Button></DropdownMenuTrigger></WithTooltip>
            <DropdownMenuContent align="end">
              {onOpen && <DropdownMenuItem onSelect={onOpen}><Maximize2 />Open in its own tab</DropdownMenuItem>}
              {onToggleVerify && <DropdownMenuItem data-testid="pr-verify-toggle" onSelect={onToggleVerify}><VideoCamera />{verifyOpen ? "Close verification" : "Verify and record"}</DropdownMenuItem>}
              {onUnlink && <DropdownMenuSeparator />}
              {onUnlink && <DropdownMenuItem disabled={unlinkDisabled} onSelect={onUnlink}><Unplug />Unlink #{pr.number}</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>}
        </span>
      </div>
      <div className="min-w-0 truncate text-xs text-muted-foreground" data-testid="pr-branch-line">
        <span className="font-mono">{pr.head}</span> → <span className="font-mono">{pr.base}</span>
        {commits != null && commits > 0 && <> · {commits} {commits === 1 ? "commit" : "commits"}</>}
        {" · "}<span className="font-mono text-add">+{pr.additions}</span> <span className="font-mono text-destructive">−{pr.deletions}</span>
      </div>
      {(review || threads > 0) && (
        <div className="flex min-w-0 items-center gap-3 text-xs text-muted-foreground" data-testid="pr-review-line">
          {review && <span className="flex min-w-0 items-center gap-1 truncate"><Users className="size-3 shrink-0" aria-hidden />{review}</span>}
          {threads > 0 && <span className="flex shrink-0 items-center gap-1"><MessageSquare className="size-3" aria-hidden />{threads} {threads === 1 ? "thread" : "threads"}</span>}
        </div>
      )}
    </div>
  );
}

/**
 * Where the pull request stands for merging and what to do with it: a clock
 * while checks run ("Waiting for 2 checks"), never "Blocked" for that
 * (PRO-394, design 05.08), with its review and head commit under it.
 */
function StatusCard({ pr, ready, actions }: { pr: PullRequest; ready: ReturnType<typeof mergeReadiness>; actions: ReactNode }) {
  const tone = ready.ok && pr.mergeState !== "UNSTABLE" ? "good" : ready.waiting ? "warn" : pr.mergeable === "CONFLICTING" || pr.reviewDecision === "CHANGES_REQUESTED" || ready.label === "Checks failing" ? "bad" : "muted";
  const Icon = tone === "good" ? CircleCheck : tone === "warn" ? Clock : tone === "bad" ? CircleX : CircleDot;
  // "Blocked" says nothing to do. Where a review is what holds it, say so, and not a second time under it.
  const held = ready.label === "Blocked" && (pr.reviewDecision === "REVIEW_REQUIRED" ? "Needs a review" : pr.reviewDecision === "CHANGES_REQUESTED" ? "Changes requested" : null);
  const title = held || ready.label;
  const detail = [!held && pr.reviewDecision && reviewLabel(pr.reviewDecision), pr.headSha && `head ${pr.headSha.slice(0, 7)}`].filter(Boolean).join(" · ");
  return (
    <div className="flex min-h-12 min-w-0 items-center gap-2.5 border-b border-hairline px-3 py-2" data-testid="next-step" data-tone={tone}>
      <Icon className={cn("size-[15px] shrink-0", tone === "good" && "text-add", tone === "warn" && "text-warning", tone === "bad" && "text-destructive", tone === "muted" && "text-muted-foreground")} aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs text-foreground" data-testid="pr-status">{title}</div>
        {detail && <div className="truncate text-xs text-faint">{detail}</div>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </div>
  );
}

function InlinePr({ pr, ready, held, actions, checks, reviews, linked, onOpen, onOpenExternal, openPrTarget, forge, onUnlink, unlinkDisabled = false, commits, summary, verifyOpen = false, onToggleVerify, verifyCard }: { linked?: boolean; onOpen?: () => void; onOpenExternal?: () => void; openPrTarget?: OpenPrTarget; forge?: ProjectForge; onUnlink?: () => void; unlinkDisabled?: boolean; pr: PullRequest; ready: ReturnType<typeof mergeReadiness>; held: boolean; actions: ReactNode; checks: ReactNode; reviews: ReactNode; commits?: number | null; summary?: PrSummary; verifyOpen?: boolean; onToggleVerify?: () => void; verifyCard?: ReactNode }) {
  const failing = pr.checks.some(isFailingCheck);
  return (
    <div className="flex min-w-0 flex-col" data-testid="branch-pr">
      <PrHeader pr={pr} commits={commits} summary={summary} linked={linked} onOpen={onOpen} onOpenExternal={onOpenExternal} openPrTarget={openPrTarget} forge={forge} onUnlink={onUnlink} unlinkDisabled={unlinkDisabled} verifyOpen={verifyOpen} onToggleVerify={onToggleVerify} />
      {/* With a check failing, the red band under it is the status; the card stays only for what can be done besides (Mark ready). */}
      {pr.state === "OPEN" && !held && (!failing || actions) && <StatusCard pr={pr} ready={ready} actions={actions || undefined} />}
      {pr.state === "OPEN" && held && pr.mergeQueueEntry && <p className="px-3 pt-2 text-xs text-muted-foreground">{ready.label}</p>}
      {pr.state === "OPEN" && pr.mergeQueueEntry && pr.mergeQueueEntry.state !== "QUEUED" && pr.mergeQueueEntry.state !== "MERGEABLE" && <p className="px-3 pt-2 text-xs text-faint">Queue position {pr.mergeQueueEntry.position}</p>}
      {pr.detailsError && <p role="alert" className="px-3 pt-2 text-xs text-destructive">Could not refresh merge details: {pr.detailsError}</p>}
      {verifyCard && <div className="border-b border-hairline px-3 py-2">{verifyCard}</div>}
      {checks}
      <div className="flex min-w-0 flex-col gap-2 px-3 pt-2">
        <Deployments pr={pr} />
        {reviews}
      </div>
    </div>
  );
}

/**
 * No pull request yet (PRO-394, design 05.06): its draft in place of a step
 * to push first. The title and the description (from the repository's
 * template when it has one), the branch against its base, and where checks
 * will show. Creating pushes unpushed commits first.
 */
function PrDraft({ cwd, forge, head, base, bases, onBase, onOpenBases, ahead, pushed, title, body, template, onTitle, onBody, draft, onDraft, canCreate, working, disabled, onCreate, onCreateWithAgent, onCreateManually }: {
  head: string; base: string; bases: string[]; onBase: (base: string) => void; onOpenBases: () => void;
  ahead: number; pushed: boolean; title: string; body: string; template: string | null;
  onTitle: (title: string) => void; onBody: (body: string) => void; draft: boolean; onDraft: (draft: boolean) => void;
  canCreate: boolean; working: boolean; disabled: boolean; onCreate: () => void; cwd?: string; forge?: ProjectForge;
  onCreateWithAgent?: (draft: boolean) => void;
  onCreateManually?: () => void;
}) {
  // While this draft can push and create itself, the branch's Push step below is left to it (PRO-394).
  // Here, not in PrPanel: the panel returns early for GitHub setup, so a hook there would change its hook count.
  useEffect(() => {
    if (!cwd || !canCreate) return;
    noteDraftPushes(cwd, true);
    return () => noteDraftPushes(cwd, false);
  }, [cwd, canCreate]);
  const [changingBase, setChangingBase] = useState(false);
  const noun = prNoun(forge);
  const short = prShort(forge);
  return (
    <form className="flex min-w-0 flex-col gap-3 p-3" data-testid="pr-draft" onSubmit={(event) => { event.preventDefault(); if (canCreate && title.trim()) onCreate(); }}>
      <div className="flex min-w-0 items-center gap-2">
        <Circle className="size-3.5 shrink-0 text-faint" aria-hidden />
        <span className="shrink-0 text-xs font-medium">No {short} open</span>
        <span className="min-w-0 truncate font-mono text-xs text-faint">{head} → {base}</span>
      </div>
      {canCreate && <>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Title
          <input value={title} onChange={(event) => onTitle(event.target.value)} placeholder={onCreateWithAgent ? "Left empty, the agent writes one under 80 characters" : `What this ${noun} does`} disabled={disabled}
            className="h-8 rounded-md border border-border bg-transparent px-2.5 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          <span className="flex items-center gap-2">Description{template && <span className="ml-auto truncate font-mono text-faint" title={template}>{template}</span>}</span>
          <textarea value={body} onChange={(event) => onBody(event.target.value)} rows={8} placeholder={onCreateWithAgent ? "Anything you type here is used as-is" : "Description (Markdown)"} disabled={disabled}
            className="min-h-32 rounded-md border border-border bg-card px-2.5 py-2 font-mono text-xs leading-[18px] text-foreground outline-none placeholder:text-faint focus:border-ring" />
        </label>
      </>}
      <div className="flex flex-col gap-1.5">
        <h4 className="text-xs font-medium text-faint">Branch</h4>
        <div className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="pr-draft-ahead">
          <GitCommitHorizontal className="size-3.5 shrink-0" aria-hidden />
          {ahead} {ahead === 1 ? "commit" : "commits"} ahead of {base}
          <span className="text-faint">· {pushed ? "pushed" : "not pushed"}</span>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <GitBranch className="size-3.5 shrink-0" aria-hidden />
          Base
          {changingBase ? (
            <select aria-label="Base branch" autoFocus value={base} onChange={(event) => { onBase(event.target.value); setChangingBase(false); }} onBlur={() => setChangingBase(false)}
              className="h-6 min-w-0 rounded-md border border-border bg-transparent px-1 font-mono text-xs outline-none focus:border-ring">
              {bases.filter(Boolean).map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          ) : <span className="font-mono text-foreground">{base}</span>}
          {canCreate && !changingBase && <button type="button" className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" onClick={() => { onOpenBases(); setChangingBase(true); }}>Change</button>}
        </div>
      </div>
      {canCreate && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" variant="accent" disabled={disabled || !title.trim()}>
            {working ? <ProcessingMark size="icon" tone="current" decorative /> : <GitPullRequest />}{pushed ? `Create ${noun}` : `Push and create ${noun}`}
          </Button>
          {onCreateWithAgent && (
            <Button type="button" size="sm" variant="secondary" disabled={disabled} onClick={() => onCreateWithAgent(draft)}>
              <Sparkles />{draft ? `Create draft ${short} with agent` : `Create ${short} with agent`}
            </Button>
          )}
          {!isGitlab(forge) && <label className="flex items-center gap-1.5 text-xs text-muted-foreground"><input type="checkbox" checked={draft} onChange={(event) => onDraft(event.target.checked)} /> Draft</label>}
          {onCreateManually && (
            <button type="button" className="ml-auto text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" onClick={onCreateManually}>
              Create {short} manually
            </button>
          )}
        </div>
      )}
      <p className="flex items-center gap-2 text-xs text-faint"><ListChecks className="size-3.5 shrink-0" aria-hidden />Checks show up here once the {short} is open.</p>
    </form>
  );
}
