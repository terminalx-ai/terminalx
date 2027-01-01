import { automates, keepChoice, usePipelineLaunch } from "@/lib/pipelineLaunch";
import { setPipelineResolveConflicts } from "@/lib/issuePipeline";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Check, ChevronDown, ChevronLeft, Cloud, Copy, EllipsisVertical, ExternalLink, Github, LogoJira, LogoLinear, FolderGit2, Plus, RefreshCw, Settings2, CircleDot } from "@/icons";
import { FoldBody } from "@/components/ui/Fold";
import { Blank, Toolbar } from "@/components/ui/page";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { GH_INSTALL_URL, ghInstallCommand } from "@/lib/ghInstall";
import { Button } from "@/components/ui/button";
import { showError } from "@/lib/errorToasts";
import { bindingText, matchesShortcut, useKeymap } from "@/lib/shortcuts";
import { Segmented, Switch } from "@/components/ui/controls";
import { WithTooltip } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/menu";
import { AutomationEditor, type AutomationEditorPrefill } from "@/components/automations/AutomationEditor";
import { AssigneePicker } from "@/components/issues/AssigneePicker";
import { NewIssueForm } from "@/components/issues/NewIssueForm";
import { IssueListItem } from "@/components/issues/IssueListItem";
import { IssueListFilters, issueFilterChips, type WorkFilter } from "@/components/issues/IssueListFilters";
import { IssuePipelinePanel } from "@/components/issues/IssuePipelinePanel";
import { CloudIssuePipelineSettingsDialog, IssuePipelineSettingsDialog } from "@/components/issues/IssuePipelineSettingsDialog";
import { IssueCommentComposer } from "@/components/issues/IssueCommentComposer";
import { IssueCommentThread } from "@/components/issues/IssueCommentThread";
import { IssueStatusPicker } from "@/components/issues/IssueStatusPicker";
import { IssueWorkPanel, TakenIssueDialog } from "@/components/issues/IssueWork";
import { issueKey as writeKey, useIssueWrites } from "@/components/issues/issueWrites";
import { IssueDescription, IssueLabels, IssuePriority, IssueTitle, editableIssue, useIssueEdits } from "@/components/issues/IssueFields";
import { AgentMenu } from "@/components/session/AgentMenu";
import { ConnectLinear } from "@/components/session/ConnectLinear";
import { ConnectJira } from "@/components/session/ConnectJira";
import { PipelineLaunchControls } from "@/components/session/PipelineLaunchControls";
import { StartOnMachineMenu, openMachineDraft } from "@/components/session/MachineNewSession";
import { AgentLoginsLink } from "@/components/cloud/AgentLoginsLink";
import { cloudStartError, useCloudProjectChoices } from "@/components/session/CloudNewSession";
import { useRuntimeModels } from "@/lib/cloudModels";
import { cloudInstalledHarnesses } from "@/lib/cloudHarnesses";
import { useSessionAgent } from "@/lib/useSessionAgent";
import { Markdown } from "@/components/chat/Markdown";
import { openLocalProject, openProjectStart } from "@/lib/projectStart";
import { api, errorMessage, gh, issues as issuesApi, workStatus, type Issue, type IssueTeam, type JiraStatus, type LinearStatus } from "@/lib/api";
import { DEFAULT_ISSUE_FILTER, filterMiss, issueFilterFor, issueFilterKey, wireFilter, type IssueListFilter } from "@/lib/issueListFilter";
import { openAutomation, selectProject, selectSession, startCloudSessionIn, takeNewIssueRequest, upsertSession, useSessionStore } from "@/lib/sessions";
import { openCloudSession } from "@/lib/cloudDashboard";
import { getCloudAgents } from "@/lib/cloudAgents";
import { useCloudModelClient } from "@/lib/cloudModels";
import { planCloudStart, startInWorkspace, type CloudIssueOutcome } from "@/lib/cloudNewSession";
import { getPrefs, setPrefs, usePrefs } from "@/lib/prefs";
import { cn } from "@/lib/cn";
import { useMachineConnections } from "@/lib/machineConnections";
import { noteSessionStarted } from "@/lib/notify";
import { ORCHESTRATE_TITLE, orchestratePrompt, useOrchestrateOffered } from "@/lib/orchestrateStart";
import { showRunView } from "@/lib/orchestration";
import { issuePrompt, issuePromptWithComments, issueWorktreeName } from "@/lib/issueSession";
import type { IssueThread } from "@/lib/issueComments";
import type { IssueDetails } from "@/lib/issueOps";
import { useIssueViewer } from "@/lib/issueViewer";
import { mine, taken, unavailableText, useIssueWork, workKeyOf, workToWarnAbout, type IssueWorker } from "@/lib/issueWork";
import { classifyIssueKind, cloudPipelineSettings, inTrial, pipelineForIssue, pipelineSettings, startPipeline, unlistedPipelines, useIssuePipelines } from "@/lib/issuePipeline";
import type { IssuePipeline } from "@/types/issuePipeline";
import type { Project, SessionEntry, WorkStatus } from "@/types/session";
import { cloudSessionKey, type CloudProject } from "@/types/target";
import { copyText } from "@/lib/clipboard";

type Provider = "github" | "linear" | "jira";
const PROVIDER_NAME: Record<Provider, string> = { github: "GitHub", linear: "Linear", jira: "Jira" };

/**
 * What the Issues view lists issues of and starts sessions in: a project on
 * this computer, or a cloud project. A cloud project's issues are its
 * repository's, read with the reader's own `gh`; its sessions start in one of
 * its workspaces, where the runtime carries them on to a pull request.
 */
interface IssueTarget {
  /** The project's path, or the cloud project's key: what every issue call is given. */
  path: string;
  name: string;
  isGit: boolean;
  local: Project | null;
  cloud: { project: CloudProject; orgName: string; mayStart: boolean | null } | null;
}

/** Why an issue's cloud session will not be carried on to a pull request, when it will not be. */
function cloudIssueNote(outcome: CloudIssueOutcome): string | null {
  if (!outcome.supported) return "The session started. Its VM runs an older TerminalX, so no pull request is opened for it.";
  if (!outcome.pipeline && outcome.note) return `The session started. No pull request is opened for it: ${outcome.note}`;
  return null;
}

/**
 * GitHub closes an issue a moment after the pull request that closes it is
 * merged, and its lists show that some seconds later still. The list is read
 * again once that has had time to happen, and once more after.
 */
const AFTER_MERGE_MS = [3000, 12000];

/**
 * A row for an issue the tracker's list no longer holds, from what its
 * pipeline remembers of it. What the tracker says of it now is read when the
 * issue is opened, so the row claims no state.
 */
function issueOfPipeline(pipeline: IssuePipeline): Issue {
  const { provider, id, identifier, title, url } = pipeline.issue!;
  return { provider: provider === "linear" ? "linear" : "github", id, identifier, number: Number(id) || 0, title, url, state: "", stateType: "completed", labels: [], updatedAt: pipeline.modified };
}

/**
 * Take the ticket for this computer, and say who has it when that is somebody
 * else. Only an answer that says so holds the person up: Linear and Jira
 * issues are nobody's to take, and a question that fails is no answer.
 */
async function ticketHeldElsewhere({ provider, id, identifier, title, url }: Issue): Promise<string | null> {
  if (provider !== "github") return null;
  try {
    return (await workStatus.takeTicket({ provider, id, identifier, title, url })) ?? null;
  } catch {
    return null;
  }
}

/** True when the target of a key is somewhere text is typed. */
function typingIn(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || !!target.closest('[contenteditable]:not([contenteditable="false"])');
}

/** A row as read, with what a later change made here kept: its status, assignees, labels and title. */
const keepEdits = (read: Issue, shown: Issue): Issue => ({
  ...read,
  title: shown.title,
  state: shown.state,
  stateType: shown.stateType,
  workflowStateType: shown.workflowStateType,
  labels: shown.labels,
  assignee: shown.assignee,
  assignees: shown.assignees,
  updatedAt: shown.updatedAt,
});

/** True when the row shown holds a change the provider made after the row read: its lists lag a write by a few seconds. */
const newerHere = (read: Issue, shown: Issue | undefined) => !!shown && Date.parse(shown.updatedAt) > Date.parse(read.updatedAt);

/**
 * `next`, unless `now` is the same issue read later: an answer that was
 * slower than a write must not put back what the write changed.
 */
function newer(now: Issue | null, next: Issue): Issue {
  const same = now && now.provider === next.provider && now.id === next.id;
  return same && Date.parse(now.updatedAt) > Date.parse(next.updatedAt) ? now : next;
}

/** True when an arrow key on `target` already means something there: a menu, a list box, a radio group. */
function arrowsTaken(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && !!target.closest('[role="menu"],[role="listbox"],[role="radiogroup"],[role="tablist"],[role="slider"]');
}

/**
 * Issues from the project's tracker, and a way to start a session on one.
 * The list is filtered and sorted by the tracker (most recently updated
 * first, unless the reader chose otherwise); the detail column shows the
 * body so the reader can judge before an agent spends a worktree on it. A
 * change made in the detail column shows on its row at once, and a row that
 * no longer matches the filter stays, dimmed, until the next refresh.
 *
 * Keys, while the focus is in the view and not in a text field: Up and Down
 * move through the list (from the list's side; in the detail pane they
 * scroll); the `issues.*` shortcuts open the open issue's
 * status, assignee and label pickers and go to its comment box.
 */
export function IssuesView({
  onCreated,
  useWorktree: controlledUseWorktree,
  onUseWorktreeChange,
  onTargetProjectChange,
}: {
  onCreated?: (sessionId: string, tabId: string, firstPrompt: string) => void;
  useWorktree?: boolean;
  onUseWorktreeChange?: (value: boolean) => void;
  onTargetProjectChange?: (projectPath: string | null) => void;
}) {
  const store = useSessionStore();
  const prefs = usePrefs();
  const settingsKeys = useKeymap()["app.settings"][0];
  const [chosenProvider, setProvider] = useState<Provider>(prefs.issueProvider);
  const [teams, setTeams] = useState<IssueTeam[]>([]);
  const [jiraProjects, setJiraProjects] = useState<IssueTeam[]>([]);
  const [search, setSearch] = useState("");
  const [pipelineSettingsOpen, setPipelineSettingsOpen] = useState(false);
  const [list, setList] = useState<Issue[]>([]);
  const listNow = useRef(list);
  listNow.current = list;
  // Which project and tracker `list` was read for. Until it is this one, nothing can be said to be missing from it.
  const [listOf, setListOf] = useState<string | null>(null);
  // The issues changed here since the list was read, by `provider:id`. One that no longer matches the filter stays
  // until the next read, dimmed, rather than vanish under the pointer.
  const [changedHere, setChangedHere] = useState<ReadonlySet<string>>(new Set());
  // Loading from the start: "no issues" is only said once they have been read.
  const [loading, setLoading] = useState(true);
  // `start` marks a session that failed to start: re-reading the list would not retry it, so it gets no Retry.
  const [error, setError] = useState<{ message: string; organizationId: string | null; start?: boolean } | null>(null);
  // A failed read of what the list depends on (Linear’s connection, its teams, the GitHub repository): kept apart from
  // the list’s own error, which each list read clears.
  const [sideError, setSideError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Issue | null>(null);
  const [detail, setDetail] = useState<Issue | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  // The open issue's own read, apart from the list's: each says it failed where it is shown, and is read again on its own.
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailRetry, setDetailRetry] = useState(0);
  const [linear, setLinear] = useState<LinearStatus | null>(null);
  const [jira, setJira] = useState<JiraStatus | null>(null);
  const [ghOk, setGhOk] = useState<boolean | null>(null);
  const [repo, setRepo] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [localUseWorktree, setLocalUseWorktree] = useState(prefs.useWorktree);
  const [status, setStatus] = useState<WorkStatus | null>(null);
  const [tick, setTick] = useState(0);
  const [automationPrefill, setAutomationPrefill] = useState<AutomationEditorPrefill | null>(null);
  const [statusOpen, setStatusOpen] = useState(false);
  const [workFilter, setWorkFilter] = useState<WorkFilter>("all");
  // Work on the issue to say before a session starts on it.
  const [takenBy, setTakenBy] = useState<IssueWorker[] | null>(null);
  // Another computer or a cloud machine has the ticket: what the account service says of it.
  const [takenElsewhere, setTakenElsewhere] = useState<string | null>(null);
  /** The start in progress, or waiting on the taken-issue warning, is an Orchestrate start (PRO-337). */
  const [orchestrating, setOrchestrating] = useState(false);
  const [assigneeOpen, setAssigneeOpen] = useState(false);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const { machines } = useMachineConnections();
  const root = useRef<HTMLDivElement>(null);
  const detailPane = useRef<HTMLDivElement>(null);
  const listColumn = useRef<HTMLDivElement>(null);
  // The new-issue form, in the detail column in place of the open issue.
  const [composing, setComposing] = useState(false);
  // The issue created here last: listed and open even when the list read since doesn't hold it yet, under
  // the filter it was made under. Let go of once a read holds it or the filter changes.
  const created = useRef<{ projectPath: string; filter: string; issue: Issue } | null>(null);
  const [copied, setCopied] = useState(false);
  const writes = useIssueWrites();
  const setUseWorktree = onUseWorktreeChange ?? setLocalUseWorktree;

  const localProject = store.projects.find((p) => p.path === prefs.lastProject) ?? store.projects[0] ?? null;
  // Cloud projects with a GitHub repository: a blank one has no issues to list.
  const cloudChoices = useCloudProjectChoices();
  const cloudGroups = useMemo(
    () => cloudChoices.map((choice) => ({ ...choice, projects: choice.projects.filter((p) => !p.blank && p.identity.startsWith("github.com/")) })).filter((choice) => choice.projects.length > 0),
    [cloudChoices],
  );
  const cloudChoice = useMemo(() => {
    for (const choice of cloudGroups) {
      const found = choice.projects.find((p) => p.key === prefs.issueCloudProject);
      if (found) return { project: found, orgName: choice.orgName, mayStart: choice.mayStart };
    }
    return null;
  }, [cloudGroups, prefs.issueCloudProject]);
  const project: IssueTarget | null = cloudChoice
    ? { path: cloudChoice.project.key, name: cloudChoice.project.fullName, isGit: true, local: null, cloud: cloudChoice }
    : localProject
      ? { path: localProject.path, name: localProject.name, isGit: localProject.kind !== "folder", local: localProject, cloud: null }
      : null;
  // What the effects below follow: the target, not a copy of it that a catalog poll renews.
  const projectPath = project?.path ?? null;
  const cloud = project?.cloud ?? null;
  // Jira is offered for projects on this computer; cloud projects list their GitHub repository.
  const jiraOffered = !cloud;
  const provider: Provider = chosenProvider === "jira" && !jiraOffered ? "github" : chosenProvider;
  const isGit = project?.isGit ?? true;
  // A cloud issue always gets a worktree of its own: it is what its pull request is opened from.
  const useWorktree = isGit && (cloud ? true : (controlledUseWorktree ?? localUseWorktree));
  // The list's filter, as the reader left it for this project and tracker.
  const filterKey = projectPath ? issueFilterKey(projectPath, provider) : null;
  const filter = issueFilterFor(filterKey ? prefs.issueFilters[filterKey] : undefined, provider);
  const filterAsked = JSON.stringify(wireFilter(filter, ""));
  const pinFilter = `${filterAsked}\n${search}`;
  // Starts keep their rows in this list until the reader refreshes or changes its filters.
  // Record before publishing the session so the store update cannot remove the row even briefly.
  const startedRowScope = JSON.stringify([projectPath, provider, pinFilter, workFilter]);
  const startedRows = useRef({ scope: startedRowScope, keys: new Set<string>() });
  useEffect(() => {
    startedRows.current = { scope: startedRowScope, keys: new Set() };
  }, [startedRowScope]);
  const setFilter = (next: IssueListFilter) => {
    if (filterKey) setPrefs({ issueFilters: { ...getPrefs().issueFilters, [filterKey]: next } });
  };
  const pipelines = useIssuePipelines();
  const pipelineDefaults = cloud ? cloudPipelineSettings(cloud.project.key, prefs) : pipelineSettings(project?.local);
  // The issue's own switch, before its session exists. It starts at the project's default.

  // A pull request needs a branch of its own, so a session on the project's checkout ends at the code.
  // A Jira issue never enters a pipeline: TerminalX reads Jira issues only.
  const pipelineOffered = isGit && useWorktree && pipelineDefaults.enabled && selected?.provider !== "jira";
  const pipeline = selected && projectPath ? pipelineForIssue(pipelines, projectPath, selected.url) : null;
  // Once an issue has a pipeline its switch is the pipeline's, on the panel
  // below; a session started on it again keeps what was chosen there.

  // Read again when the Linear key or its connection changes, and on a refresh (another `gh` login, or a failed read).
  const viewer = useIssueViewer(projectPath ?? undefined, provider, provider === "linear" ? `${linear?.connected}:${linear?.viewer ?? ""}` : provider === "jira" ? `${jira?.connected}:${jira?.email ?? ""}` : `${ghOk}:${tick}`);
  // A cloud session runs the agents and models installed in its workspace, not this computer's. They are
  // read from a running workspace while an issue is open, where they are chosen: browsing the list keeps nothing up.
  const cloudPlan = cloud?.mayStart ? planCloudStart(cloud.project) : null;
  const modelClient = useCloudModelClient(cloudPlan?.kind === "reuse" && selected ? { orgId: cloudPlan.node.item.workspace.orgId, workspaceId: cloudPlan.node.item.workspace.id } : null);
  const cloudRuntime = useRuntimeModels(modelClient);
  const issueHarnesses = useMemo(
    () => (cloud ? cloudInstalledHarnesses(store.harnesses, cloudRuntime?.agents) : store.harnesses),
    [cloud, cloudRuntime?.agents, store.harnesses],
  );
  // The project's default account comes first (#980); a cloud workspace has its own logins.
  const agentSelection = useSessionAgent(issueHarnesses, !cloud, modelClient, undefined, undefined, cloud ? null : projectPath);
  const { harness, modelId, effort, mode, accountId } = agentSelection;
  const pipelineLaunch = usePipelineLaunch(projectPath, pipelineDefaults, !cloud && !pipelineOffered ? "Start on a worktree branch to automate this session." : undefined, cloud ? "Cloud VMs require a person to merge." : undefined, "issue");
  const [startNote, setStartNote] = useState<string | null>(null);
  const linkedIssueUrls = useMemo(
    () => new Set([...store.sessions.flatMap((session) => session.issue?.url ? [session.issue.url] : []), ...pipelines.filter((value) => value.projectPath === projectPath).flatMap((value) => value.issue ? [value.issue.url] : [])]),
    [store.sessions, pipelines, projectPath],
  );
  // Who works on each listed issue: this Mac's sessions, the reader's other machines, teammates.
  const work = useIssueWork(projectPath, provider, list, store.sessions, tick, pipelines);
  const workOf = (issue: Issue) => work.byIssue.get(workKeyOf(issue));
  // The issue just created here stays listed while it is pinned, whoever works on it (PRO-99).
  const pinnedKey = created.current ? writeKey(created.current.issue) : null;
  const shownList = workFilter === "all" ? list : list.filter((issue) => writeKey(issue) === pinnedKey || (startedRows.current.scope === startedRowScope && startedRows.current.keys.has(writeKey(issue))) || (workFilter === "free" ? !taken(workOf(issue)) : mine(workOf(issue))));
  const workNote = unavailableText(work.answer, work.hasCloud);
  // Issues with a pipeline here that the list does not hold: closed by their
  // merge, or outside the search. They stay below it, so the record of what
  // happened to them can still be read on their page.
  const unlisted = useMemo(() => {
    if (!projectPath || listOf !== `${projectPath}\n${provider}`) return [];
    const words = search.trim().toLowerCase();
    return unlistedPipelines(pipelines, projectPath, provider, list.map((issue) => issue.url))
      .filter((value) => !words || `${value.issue?.identifier} ${value.issue?.title}`.toLowerCase().includes(words))
      .map((value) => ({ issue: issueOfPipeline(value), pipeline: value }));
  }, [pipelines, projectPath, provider, list, listOf, search]);
  // A merge closes the issue on the tracker. The list and the open issue are
  // read again when a pipeline of this project gets there.
  const mergedHere = pipelines.filter((value) => value.projectPath === projectPath && value.state === "merged").length;
  const mergedSeen = useRef({ project: projectPath, count: mergedHere });
  useEffect(() => {
    const before = mergedSeen.current;
    mergedSeen.current = { project: projectPath, count: mergedHere };
    // Another project's count is not a merge that happened in this one.
    if (before.project !== projectPath || mergedHere <= before.count) return;
    const timers = AFTER_MERGE_MS.map((ms) => window.setTimeout(() => setTick((t) => t + 1), ms));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [mergedHere, projectPath]);

  // The side panel shows a project on this computer; a cloud project has none here.
  const localPath = project?.local?.path ?? null;
  useEffect(() => {
    onTargetProjectChange?.(selected && localPath ? localPath : null);
  }, [onTargetProjectChange, localPath, selected?.provider, selected?.id]);
  useEffect(() => () => onTargetProjectChange?.(null), [onTargetProjectChange]);

  // The reader's choice is kept even while Jira is switched off, so it comes back with the switch.
  useEffect(() => {
    setPrefs({ issueProvider: chosenProvider });
  }, [chosenProvider]);

  // Who is connected, and to what.
  useEffect(() => {
    let live = true;
    issuesApi.linearStatus().then((s) => live && setLinear(s)).catch((e) => live && setSideError(`Couldn’t check the Linear connection. ${errorMessage(e)}`));
    gh.available().then((ok) => live && setGhOk(ok)).catch(() => live && setGhOk(false));
    return () => {
      live = false;
    };
  }, [tick]);
  useEffect(() => {
    let live = true;
    if (!projectPath || !isGit) return setRepo(null);
    issuesApi.githubRepo(projectPath).then((r) => live && setRepo(r)).catch((e) => live && setSideError(`Couldn’t read this project’s GitHub repository. ${errorMessage(e)}`));
    return () => {
      live = false;
    };
  }, [projectPath, isGit, tick]);
  useEffect(() => {
    let live = true;
    // A cloud project's branches are its workspaces': nothing here to read.
    if (!localPath || !isGit) return setStatus(null);
    setStatus(null);
    api.workStatus(localPath).then((s) => live && setStatus(s)).catch(() => {});
    return () => {
      live = false;
    };
  }, [localPath, isGit]);
  // Read whichever tracker is shown: a tracker gets its tab once it is connected.
  useEffect(() => {
    if (!jiraOffered) return;
    let live = true;
    issuesApi.jiraStatus().then((s) => live && setJira(s ?? null)).catch((e) => live && provider === "jira" && setSideError(`Couldn’t check the Jira connection. ${errorMessage(e)}`));
    return () => {
      live = false;
    };
  }, [provider, jiraOffered, tick]);
  useEffect(() => {
    if (provider !== "linear" || !linear?.connected) return;
    let live = true;
    issuesApi.linearTeams().then((t) => live && setTeams(t)).catch((e) => live && setSideError(`Couldn’t read the Linear teams. ${errorMessage(e)}`));
    return () => {
      live = false;
    };
  }, [provider, linear?.connected, tick]);
  useEffect(() => {
    if (provider !== "jira" || !jira?.connected) return;
    let live = true;
    issuesApi
      .jiraProjects()
      .then((projects) => {
        if (!live || !Array.isArray(projects)) return;
        setJiraProjects(projects);
        if (projects.length > 0 && filterKey && !getPrefs().issueFilters[filterKey]?.teamId) {
          const cur = issueFilterFor(getPrefs().issueFilters[filterKey], "jira");
          setPrefs({ issueFilters: { ...getPrefs().issueFilters, [filterKey]: { ...cur, teamId: projects[0].key || projects[0].id } } });
        }
      })
      .catch(() => {
        // Fallback to manual Jira project key entry if project search fails or is unavailable.
      });
    return () => {
      live = false;
    };
  }, [provider, jira?.connected, filterKey, tick]);

  // The command palette's "New issue…".
  useEffect(() => {
    if (!store.newIssueRequested) return;
    takeNewIssueRequest();
    setComposing(true);
  }, [store.newIssueRequested]);

  // The list itself. Search is debounced because GitHub runs it server-side.
  useEffect(() => {
    // Nothing to read: not loading either, or the refresh would spin on with nothing coming.
    // What an earlier tracker's or project's read failed with is not about this one.
    if (!projectPath) {
      setError(null);
      setLoading(false);
      return;
    }
    if ((provider === "linear" && !linear?.connected) || (provider === "jira" && (!jira?.connected || !filter.teamId))) {
      setList([]);
      setError(null);
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    const t = window.setTimeout(async () => {
      setLoading(true);
      setError(null);
      const started = writes.readStarted();
      try {
        const r = await issuesApi.list(projectPath, provider, wireFilter(filter, search));
        if (live) {
          // A row changed here since the read started, or whose change the read doesn't hold yet, keeps the change;
          // it stays marked as changed until a read that has it.
          const shown = new Map(listNow.current.map((row) => [writeKey(row), row]));
          const kept = new Set<string>();
          const rows = r.map((row) => {
            const key = writeKey(row);
            const here = shown.get(key);
            if (!here || !(writes.outdated(key, started) || newerHere(row, here))) return row;
            kept.add(key);
            return keepEdits(row, here);
          });
          // An issue just created here may not be in a list read so soon after; it stays at the top until it is.
          const mine = created.current;
          const pinned = mine && mine.projectPath === projectPath && mine.issue.provider === provider && mine.filter === pinFilter ? mine.issue : null;
          if (!pinned || rows.some((row) => writeKey(row) === writeKey(pinned))) created.current = null;
          setList(created.current && pinned ? [shown.get(writeKey(pinned)) ?? pinned, ...rows] : rows);
          setListOf(`${projectPath}\n${provider}`);
          setChangedHere(kept);
        }
      } catch (e) {
        if (live) {
          setList([]);
          setListOf(`${projectPath}\n${provider}`);
          setError({ message: errorMessage(e), organizationId: null });
        }
      } finally {
        if (live) setLoading(false);
      }
    }, provider === "github" ? 250 : 0);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [projectPath, provider, filterAsked, search, pinFilter, linear?.connected, jira?.connected, tick]);

  // Body on demand: GitHub lists come without it. A refresh reads the open
  // issue again as well, since its state may have moved; what is on the page
  // stays there until the answer comes.
  const shown = useRef<string | null>(null);
  const selectedAtTick = useRef(tick);
  useEffect(() => {
    const key = selected && projectPath ? `${projectPath}:${selected.provider}:${selected.id}` : null;
    const again = key != null && shown.current === key;
    shown.current = key;
    if (!again) {
      setDetail(null);
      selectedAtTick.current = tick;
    }
    if (!selected || !projectPath) return;
    // A Linear row carries its body, so it is shown while the issue is read
    // whole: what editing it needs comes only with that.
    const rowFirst = !again && selected.body != null && selected.provider === "linear" && selectedAtTick.current === tick;
    if (rowFirst) setDetail(selected);
    let live = true;
    const started = writes.readStarted();
    setDetailError(null);
    if (!again && !rowFirst) setDetailLoading(true);
    issuesApi
      .details(projectPath, selected.provider, selected.id)
      // Not over a status change that began or ended since the read started.
      .then((d) => live && setDetail((now) => (now && writeKey(now) === writeKey(d) && writes.outdated(writeKey(d), started) ? now : newer(now, d))))
      .catch((e) => live && setDetailError(errorMessage(e)))
      .finally(() => live && setDetailLoading(false));
    return () => {
      live = false;
    };
  }, [selected, projectPath, tick, detailRetry]);

  // The open issue's thread as the pane last read it, for the agent's prompt; named by the issue it belongs to.
  const thread = useRef<{ key: string; thread: IssueThread } | null>(null);
  const threadKey = selected && projectPath ? `${projectPath}\n${selected.provider}\n${selected.id}` : null;
  const onThread = useCallback((key: string, value: IssueThread) => {
    thread.current = { key, thread: value };
  }, []);

  // Orchestrate (PRO-337): only where the session could lead a run, a local git project's.
  const orchestrateShown = useOrchestrateOffered({ local: !cloud && !!project?.local, git: isGit, cloud: !!cloud });

  const start = useCallback(async (anyway = false, orchestrateAsked = false) => {
    const issue = detail ?? selected;
    if (!issue || !projectPath || !harness) return;
    // Never in the cloud: a run is led from this computer.
    const orchestrate = orchestrateAsked && !cloud;
    setOrchestrating(orchestrate);
    // A warning, not a lock: the reader may start anyway.
    const busy = workToWarnAbout(work.byIssue.get(workKeyOf(issue)));
    if (!anyway && busy.length > 0) {
      setTakenBy(busy);
      return;
    }
    setTakenBy(null);
    setTakenElsewhere(null);
    setStarting(true);
    setError(null);
    setStartNote(null);
    const rowKey = writeKey(issue);
    const retained = startedRows.current.scope === startedRowScope ? startedRows.current.keys : null;
    const wasRetained = retained?.has(rowKey);
    try {
      // Asked also when the person starts anyway: a ticket that turns out free is theirs then.
      const elsewhere = cloud ? null : await ticketHeldElsewhere(issue);
      if (elsewhere && !anyway) {
        setTakenElsewhere(elsewhere);
        return;
      }
      // The discussion goes with the first prompt: the pane's thread when it was read, else read now, before the session exists.
      const key = `${projectPath}\n${issue.provider}\n${issue.id}`;
      const read = thread.current?.key === key ? thread.current.thread : null;
      let prompt = read ? issuePrompt(issue, read) : await issuePromptWithComments(projectPath, issue);
      // Once the issue has a pipeline its switches are that pipeline's, on its
      // panel, and the start's own are not shown: a session started on it again
      // takes what the pipeline holds, not the defaults behind the hidden ones.
      const launch = pipeline ? { autoMerge: pipeline.autoMerge, resolveConflicts: pipeline.resolveConflicts ?? false, ...(inTrial(pipeline) ? { trial: true } : {}) } : pipelineLaunch.value;
      if (cloud && issue.provider !== "jira") {
        // In one of the project's workspaces: the runtime starts the session and carries it on (its pipeline).
        const plan = planCloudStart(cloud.project);
        if (plan.kind === "create") {
          setStartNote("This cloud project has no workspace to start in. Start one from the project's +, then start the issue here.");
          return;
        }
        const body = (issue as Partial<IssueDetails>).description ?? issue.body ?? null;
        retained?.add(rowKey);
        const startedKey = await startInWorkspace(
          plan,
          {
            agent: harness.id,
            model: modelId,
            effort,
            mode,
            prompt,
            useWorktree: true,
            pipeline: launch,
            pipelineSettings: pipelineDefaults,
            title: `${issue.identifier} ${issue.title}`.slice(0, 80),
            issue: {
              ref: { provider: issue.provider, id: issue.id, identifier: issue.identifier, title: issue.title, url: issue.url },
              body,
              worktreeName: issueWorktreeName(issue.identifier, issue.title),
              pipeline: pipelineDefaults.enabled,
              settings: pipelineDefaults,
            },
          },
          { select: false, onIssue: (outcome) => setStartNote(cloudIssueNote(outcome)) },
        );
        work.recordCloudStart(startedKey, issue);
        const { orgId, id: workspaceId } = plan.node.item.workspace;
        const tab = getCloudAgents({ organizationId: orgId, workspaceId }).tabs.find((tab) => cloudSessionKey(orgId, workspaceId, tab.info.sessionId) === startedKey);
        if (tab) noteSessionStarted(startedKey, tab.tabId, harness.id, `${issue.identifier} ${issue.title}`);
        return;
      }
      retained?.add(rowKey);
      const s = await api.createSession({
        projectPath,
        title: `${issue.identifier} ${issue.title}`.slice(0, 80),
        useWorktree,
        onMain: !useWorktree,
        worktreeName: isGit ? issueWorktreeName(issue.identifier, issue.title) : null,
        issue: { provider: issue.provider, id: issue.id, identifier: issue.identifier, title: issue.title, url: issue.url },
        // Any run it leads waits for the person's Approve, whatever the project's setting.
        ...(orchestrate ? { orchestrate: true } : {}),
        tab: {
          harness: harness.id,
          model: modelId,
          effort,
          permissionMode: mode,
        },
        // Only with several accounts does the start name one.
        ...(accountId ? { account: accountId } : {}),
      });
      upsertSession(s);
      // The pipeline starts with the session, and tells the author how to hand
      // its work over. A session it cannot serve still starts, as it always did.
      if (pipelineOffered) {
        try {
          if (!pipeline) await keepChoice(s.id, pipelineLaunch.value);
          const detectedKind = classifyIssueKind(issue);
          const triageKind =
            (detectedKind === "bug" && pipelineDefaults.reproduceBugsFirst)
            || (detectedKind === "feature" && pipelineDefaults.approveFeaturePlans)
            || (detectedKind === "question" && pipelineDefaults.answerQuestionsWithoutBranch)
              ? detectedKind
              : undefined;
          const startOptions = {
            ...(launch.trial === undefined ? {} : { trial: launch.trial }),
            ...(triageKind === undefined ? {} : { issueKind: triageKind }),
          };
          const started = await startPipeline(s.id, s.tabs[0].id, launch.autoMerge && !pipelineDefaults.requirePerson, startOptions);
          if ((started.pipeline.resolveConflicts ?? false) !== launch.resolveConflicts) await setPipelineResolveConflicts(started.pipeline.id, launch.resolveConflicts);
          prompt = `${prompt}\n\n${started.authorBrief}`;
        } catch (e) {
          // The session starts without it, as before; the person is told so.
          showError("Autopilot did not start. The session starts without it.", e, { key: "issue-pipeline", tone: "warning" });
        }
      }
      if (orchestrate) {
        // The plan-a-run request ends the first prompt, after the issue and the pipeline's brief, and the session opens on its Run tab.
        prompt = orchestratePrompt(prompt);
        showRunView(s.id, true);
      }
      onCreated?.(s.id, s.tabs[0].id, prompt);
      noteSessionStarted(s.id, s.tabs[0].id, harness.id, `${issue.identifier} ${issue.title}`);
    } catch (e) {
      if (!wasRetained) retained?.delete(rowKey);
      setError({
        message: cloud ? cloudStartError(e, cloud.project.orgId) : errorMessage(e),
        organizationId: cloud?.project.orgId ?? null,
        start: true,
      });
    } finally {
      setStarting(false);
    }
  }, [detail, selected, projectPath, cloud, harness, modelId, effort, mode, useWorktree, isGit, onCreated, pipelineOffered, pipelineDefaults, pipeline, pipelineLaunch.value, work.byIssue, startedRowScope]);

  const emptyReason = useMemo(() => {
    if (!projectPath) return "Add a project to see its issues.";
    if (provider === "github") {
      if (ghOk === false) return ghInstallCommand() ? `Issues need the GitHub CLI. Install it with ${ghInstallCommand()}, then run gh auth login.` : "Issues need the GitHub CLI. Install gh, then run gh auth login.";
      if (repo === null) return "Add a GitHub remote named origin to see this project's issues.";
    } else if (provider === "jira") {
      if (jira && !jira.connected) return "Jira is not connected. Connect it in Settings → Connections.";
    } else if (linear && !linear.connected) {
      return "Linear is not connected. Add an API key in Settings → Connections.";
    }
    return null;
  }, [projectPath, provider, ghOk, repo, linear, jira]);
  // A Jira list names its project, as Linear's names a team.
  const jiraNeedsProject = provider === "jira" && !emptyReason && !filter.teamId;

  const open = (issue: Issue) => {
    pipelineLaunch.reset();
    setComposing(false);
    setSelected(issue);
    setStatusOpen(false);
    setAssigneeOpen(false);
    setLabelsOpen(false);
    setStartNote(null);
    setUseWorktree(prefs.useWorktree);

  };
  // The description alone: a Linear issue read whole carries its first comments pasted under its body, and the thread shows them.
  const detailText = detail ? ((detail as Partial<IssueDetails>).description ?? detail.body ?? "") : null;
  const isOpen = (issue: Issue) => selected?.id === issue.id && selected.provider === issue.provider;
  // A status change, as it shows while on its way and then as the tracker answers: the page and its row together.
  const statusChanged = (issue: Issue) => {
    const same = (each: Issue) => each.id === issue.id && each.provider === issue.provider;
    setDetail((d) => (d && same(d) ? { ...d, ...issue } : d));
    setList((rows) => rows.map((row) => (same(row) ? { ...row, state: issue.state, stateType: issue.stateType, workflowStateType: issue.workflowStateType, updatedAt: issue.updatedAt } : row)));
    writes.touch(writeKey(issue));
    setChangedHere((keys) => new Set(keys).add(writeKey(issue)));
  };
  // An issue as a write answered with it: the open one shows it (even before its details came), and its row shows who has it now.
  const selectedNow = useRef(selected);
  selectedNow.current = selected;
  const assigned = (changed: IssueDetails) => {
    const same = (issue: Issue) => issue.provider === changed.provider && issue.id === changed.id;
    setDetail((now) => (selectedNow.current && same(selectedNow.current) ? newer(now, changed) : now));
    setList((rows) => rows.map((row) => (same(row) ? { ...row, assignee: changed.assignee, assignees: changed.assignees, updatedAt: changed.updatedAt } : row)));
    writes.touch(writeKey(changed));
    setChangedHere((keys) => new Set(keys).add(writeKey(changed)));
  };
  const outOfFilter = (issue: Issue) => (changedHere.has(writeKey(issue)) ? filterMiss(issue, filter, provider, viewer?.id ?? null) : null);
  // What the tracker says of the open issue now, once that has been read; the row it was opened from until then.
  const current = detail && isOpen(detail) ? detail : selected;
  // A write answers with the issue as the provider has it now: the page and its row follow.
  const changed = useCallback((next: IssueDetails) => {
    const same = (issue: Issue | null) => !!issue && issue.provider === next.provider && issue.id === next.id;
    setDetail((now) => (same(now) ? newer(now, next) : now));
    setList((rows) => rows.map((row) => (same(row) ? { ...row, title: next.title, labels: next.labels, state: next.state, stateType: next.stateType, workflowStateType: next.workflowStateType, assignee: next.assignee, assignees: next.assignees, updatedAt: next.updatedAt } : row)));
    writes.touch(writeKey(next));
    setChangedHere((keys) => new Set(keys).add(writeKey(next)));
    const mine = created.current;
    if (mine && same(mine.issue)) created.current = { ...mine, issue: next };
  }, [writes.touch]);
  const readOnly = (current as Partial<IssueDetails> | null)?.capabilities?.readOnly === true;
  const edits = useIssueEdits(projectPath, readOnly ? null : editableIssue(current), changed);
  const projectNow = useRef(projectPath);
  projectNow.current = projectPath;
  const pinFilterNow = useRef(pinFilter);
  pinFilterNow.current = pinFilter;
  // Created: selected in the list and open beside it, ready for "Start session".
  const onIssueCreated = useCallback((projectPath: string, issue: IssueDetails) => {
    if (projectNow.current !== projectPath) return;
    created.current = { projectPath, filter: pinFilterNow.current, issue };
    setComposing(false);
    setProvider(issue.provider);
    setList((rows) => [issue, ...rows.filter((row) => writeKey(row) !== writeKey(issue))]);
    setSelected(issue);
    setDetail(issue);
    setStatusOpen(false);
  }, []);
  useEffect(() => setCopied(false), [selected?.provider, selected?.id]);
  const copyIdentifier = () => {
    if (!selected) return;
    void copyText(selected.identifier).then(() => setCopied(true), () => {});
  };
  // The editors are the open issue's own: a switch starts them afresh.
  const issueKey = selected ? `${projectPath}:${selected.provider}:${selected.id}` : "";
  // Open the newest work, even when an older pipeline remains. Reviewer sessions are never candidates.
  // Seed with the pipeline author: older sessions may have no issue metadata. A later append wins a timestamp tie.
  const pipelineAuthor = store.sessions.find((session) => session.id === pipeline?.author.sessionId) ?? null;
  const reviewers = new Set(pipelines.flatMap((value) => value.reviewer ? [value.reviewer.sessionId] : []));
  const linkedSession = selected ? store.sessions.reduce<SessionEntry | null>((latest, session) => {
    if (session.projectPath !== projectPath || session.issue?.url !== selected.url || reviewers.has(session.id)) return latest;
    return !latest || (Date.parse(session.created) || 0) >= (Date.parse(latest.created) || 0) ? session : latest;
  }, pipelineAuthor) : null;
  const cloudLinked = selected ? work.byIssue.get(workKeyOf(selected))?.filter((worker) => worker.you && worker.cloudSession).sort((a, b) => b.since - a.since)[0]?.cloudSession : null;
  const openLinked = linkedSession ? () => selectSession(linkedSession.id) : cloudLinked ? () => openCloudSession(cloudLinked.key, cloudLinked.tabId) : pipeline?.place ? () => openCloudSession(pipeline.author.sessionId, pipeline.author.tabId) : null;

  // Who has the issue shows once that is known: from the row, or from its details.
  const assigneeShown = !!current && !readOnly && !!(current.assignees || current.assignee || !detailLoading);
  // Up and Down through the rows shown, the listed ones and then those below them; the row moved to takes the focus.
  const move = (by: 1 | -1) => {
    const rows = [...shownList, ...unlisted.map((each) => each.issue)];
    if (!rows.length) return;
    const at = rows.findIndex(isOpen);
    const next = at < 0 ? (by > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, at + by));
    if (next !== at) open(rows[next]);
    const row = root.current?.querySelector<HTMLElement>(`[data-issue-row="${writeKey(rows[next])}"]`);
    row?.focus();
    row?.scrollIntoView?.({ block: "nearest" });
  };
  const onViewKeyDown = (e: ReactKeyboardEvent) => {
    // Not while typing or composing, not for a key something inside already took, and not from a menu
    // opened out of the view (its keys reach here through React, though it is elsewhere on the page).
    if (e.defaultPrevented || e.nativeEvent.isComposing || typingIn(e.target) || !(e.target instanceof Node) || !root.current?.contains(e.target)) return;
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      // The list's own keys: in the detail pane they scroll the issue, as anywhere else.
      if (arrowsTaken(e.target) || !(e.target === root.current || listColumn.current?.contains(e.target))) return;
      e.preventDefault();
      move(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    // The open issue's keys are not the new-issue form's, shown in its place.
    if (!current || !projectPath || composing) return;
    const native = e.nativeEvent;
    if (matchesShortcut(native, "issues.status")) {
      // Only an issue read whole has a picker to open, and not while a change to it is on its way.
      const capabilities = (current as Partial<IssueDetails>).capabilities;
      if (!capabilities || !(capabilities.workflowStates || capabilities.closeReasons) || writes.writing.has(writeKey(current))) return;
      e.preventDefault();
      setStatusOpen(true);
    } else if (matchesShortcut(native, "issues.assignee")) {
      // Only once the picker is on the page; it would otherwise open by itself when it came.
      if (!assigneeShown) return;
      e.preventDefault();
      setAssigneeOpen(true);
    } else if (matchesShortcut(native, "issues.labels")) {
      // The label picker needs the issue read whole.
      if (!edits.issue) return;
      e.preventDefault();
      setLabelsOpen(true);
    } else if (matchesShortcut(native, "issues.comment")) {
      // The composer's box under the comments, else the thread's last text box; without one, the thread is shown.
      const thread = detailPane.current?.querySelector<HTMLElement>('section[aria-label="Comments"]');
      if (!thread) return;
      e.preventDefault();
      const boxes = thread.querySelectorAll<HTMLTextAreaElement>("textarea");
      const box = thread.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]') ?? boxes[boxes.length - 1];
      if (box) box.focus();
      else thread.scrollIntoView?.({ block: "nearest" });
    }
  };

  // Said on the fold itself, so nothing that acts later is hidden unseen.
  const follows = !pipeline && (cloud ? pipelineDefaults.enabled : pipelineOffered) && automates(pipelineLaunch.value);
  const merges = pipelineLaunch.value.autoMerge && !pipelineLaunch.mergeUnavailable && !pipelineDefaults.requirePerson;
  const optionsText = [cloud || !isGit ? "Options" : useWorktree ? "New branch" : `On ${status?.branch ?? "main"}`, follows && (merges ? "merges when green" : "opens a pull request")].filter(Boolean).join(", ");
  const hasOptions = isGit || orchestrateShown || machines.length > 0;
  const detailShown = !!selected || (composing && !!projectPath);
  const connected: Record<Provider, boolean> = { github: ghOk !== false, linear: linear?.connected === true, jira: jiraOffered && jira?.connected === true };
  const offered: Provider[] = ["github", "linear", ...(jiraOffered ? ["jira" as const] : [])];
  const shownProviders = offered.filter((each) => each === provider || connected[each]);
  const unconnected = offered.filter((each) => !shownProviders.includes(each));
  const showProvider = (next: Provider) => {
    setProvider(next);
    setSelected(null);
    created.current = null;
  };
  const filterProps = { projectPath, provider, filter, onChange: setFilter, teams: provider === "linear" ? teams : provider === "jira" ? jiraProjects : [], viewer, work: workFilter, onWork: setWorkFilter };
  /** Back to the list, on the row the issue was opened from. */
  const backToList = () => {
    const key = selected && writeKey(selected);
    setComposing(false);
    setSelected(null);
    requestAnimationFrame(() => (key ? root.current?.querySelector<HTMLElement>(`[data-issue-row="${key}"]`) : root.current)?.focus());
  };

  if (automationPrefill) {
    return (
      <AutomationEditor
        open
        automation={null}
        prefill={automationPrefill}
        backLabel="Issues"
        onOpenChange={(open) => {
          if (!open) setAutomationPrefill(null);
        }}
        onSaved={(automation) => openAutomation(automation.id)}
      />
    );
  }

  if (!projectPath && !store.projects.length && !cloudGroups.length) {
    return (
      <div ref={root} className="flex h-full min-h-0 flex-col justify-center outline-none" tabIndex={-1} data-testid="issues-view">
        <Blank
          icon={CircleDot}
          title="Issues of your projects"
          action={<Button onClick={() => void openLocalProject().catch((cause) => setError({ message: errorMessage(cause), organizationId: null, start: true }))}>Add a project</Button>}
          secondary={<Button variant="ghost" onClick={() => openProjectStart("github")}>Get one from GitHub</Button>}
        >
          Read an issue, see who is on it, and hand it to an agent.
          {error && <p role="alert" className="mt-2 text-destructive">{error.message}</p>}
        </Blank>
      </div>
    );
  }

  return (
    <div ref={root} className="@container/issues h-full min-h-0 outline-none" tabIndex={-1} onKeyDown={onViewKeyDown} data-testid="issues-view">
      {/* Side by side where both can be read; in a narrow window one at a time, and the list keeps its place under the issue. */}
      <div className="grid h-full min-h-0 grid-rows-[minmax(0,1fr)] @min-[760px]/issues:grid-cols-[minmax(21.5rem,2fr)_minmax(0,3fr)]">
      <div ref={listColumn} className={cn("col-start-1 row-start-1 flex min-h-0 min-w-0 flex-col @min-[760px]/issues:border-e @min-[760px]/issues:border-hairline", detailShown && "@max-[760px]/issues:invisible")}>
        <div className="flex flex-col gap-3 px-4 pb-3 pt-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" className="-ms-2 min-w-0 shrink px-2 text-body text-foreground">
                {cloud ? <Cloud /> : <FolderGit2 />}
                <span className="truncate">{project?.name ?? "Choose project"}</span>
                <ChevronDown className="size-3.5 text-faint" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuLabel>Projects</DropdownMenuLabel>
              {store.projects.map((p) => (
                <DropdownMenuItem
                  key={p.path}
                  onSelect={() => {
                    setSelected(null);
                    setPrefs({ lastProject: p.path, issueCloudProject: null });
                    void selectProject(p.path);
                  }}
                >
                  <FolderGit2 />
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  {p.path === projectPath && <Check className="size-3.5" />}
                </DropdownMenuItem>
              ))}
              {cloudGroups.map((group) => (
                <DropdownMenuGroup key={group.orgId} aria-label={`Cloud · ${group.orgName}`}>
                  <DropdownMenuLabel>Cloud · {group.orgName}</DropdownMenuLabel>
                  {group.projects.map((p) => (
                    <DropdownMenuItem
                      key={p.key}
                      onSelect={() => {
                        setSelected(null);
                        setPrefs({ issueCloudProject: p.key });
                      }}
                    >
                      <Cloud />
                      <span className="min-w-0 flex-1 truncate">{p.fullName}</span>
                      {p.key === projectPath && <Check className="size-3.5" />}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              ))}
              {unconnected.length > 0 && <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Other trackers</DropdownMenuLabel>
                {unconnected.map((each) => (
                  <DropdownMenuItem key={each} onSelect={() => showProvider(each)}>
                    {each === "github" ? <Github /> : each === "linear" ? <LogoLinear /> : <LogoJira />} Connect {PROVIDER_NAME[each]}…
                  </DropdownMenuItem>
                ))}
              </>}
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="ms-auto flex shrink-0 items-center gap-1">
            <WithTooltip label="Refresh">
              <Button variant="ghost" size="icon" aria-label="Refresh" onClick={() => { startedRows.current.keys.clear(); setTick((t) => t + 1); }}>
                {loading ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
              </Button>
            </WithTooltip>
            <Button variant="secondary" onClick={() => setComposing(true)} disabled={!projectPath}><Plus />New issue</Button>
          </div>
        </div>
        {shownProviders.length > 1 && (
          <Segmented<Provider> aria-label="Provider" className="self-start" value={provider} onChange={showProvider} options={shownProviders.map((value) => ({ value, label: PROVIDER_NAME[value] }))} />
        )}
        {!emptyReason && (
          <Toolbar search={search} onSearch={setSearch} searchLabel="Search issues" placeholder="Search" filters={issueFilterChips(filterProps)} onClear={() => { setFilter({ ...filter, state: DEFAULT_ISSUE_FILTER.state, assignee: null, labels: [], teamId: provider === "jira" ? filter.teamId : null }); setWorkFilter("all"); }}>
            <IssueListFilters key={filterKey ?? ""} {...filterProps} />
          </Toolbar>
        )}
        </div>

        {workNote && !emptyReason && <div className="px-4 pb-1.5 text-support text-faint" data-testid="issues-work-note">{workNote}</div>}
        <div className="min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin">
          {sideError && (
            <div role="alert" data-tone="failed" className="tx-notice mx-4 mb-2 rounded-xl px-3 py-2 text-body text-destructive">
              {sideError}
              <Button size="xs" variant="outline" className="ml-2" onClick={() => { setSideError(null); setTick((n) => n + 1); }}>Retry</Button>
            </div>
          )}
          {error && (
            <div role="alert" data-tone="failed" className="tx-notice mx-4 mb-2 rounded-xl px-3 py-2 text-body text-destructive">
              {error.message}
              {error.organizationId && <AgentLoginsLink message={error.message} organizationId={error.organizationId} className="ml-2" />}
              {error.start
                ? <Button size="xs" variant="ghost" className="ml-2" onClick={() => setError(null)}>Dismiss</Button>
                : <Button size="xs" variant="outline" className="ml-2" disabled={loading} onClick={() => { startedRows.current.keys.clear(); setError(null); setTick((n) => n + 1); }}>Retry</Button>}
            </div>
          )}
          {emptyReason && provider === "jira" && jira && !jira.connected ? (
            <div className="flex flex-col items-center px-4 py-10">
              <ConnectJira onConnected={(status) => setJira(status)} />
              <span className="flex items-center gap-1 text-support text-faint">
                <Settings2 className="size-3" /> Or in Settings → Connections{settingsKeys ? ` (${bindingText(settingsKeys)})` : ""}
              </span>
            </div>
          ) : jiraNeedsProject ? (
            <div className="flex flex-col items-center gap-2 px-6 py-10 text-center" data-testid="jira-needs-project">
              <LogoJira className="size-6 text-faint" aria-hidden />
              <span className="max-w-[44ch] text-body text-muted-foreground">Enter the key of the Jira project to list, such as ENG.</span>
            </div>
          ) : emptyReason && provider === "linear" && linear && !linear.connected ? (
            <div className="flex flex-col items-center px-4 py-10">
              <ConnectLinear onConnected={() => setLinear({ connected: true })} />
              <span className="flex items-center gap-1 text-support text-faint">
                <Settings2 className="size-3" /> Or in Settings → Connections{settingsKeys ? ` (${bindingText(settingsKeys)})` : ""}
              </span>
            </div>
          ) : emptyReason ? (
            <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
              {provider === "github" ? <Github className="size-6 text-faint" aria-hidden /> : provider === "jira" ? <LogoJira className="size-6 text-faint" aria-hidden /> : <LogoLinear className="size-6 text-faint" aria-hidden />}
              <span className="max-w-[44ch] text-body text-muted-foreground">{emptyReason}</span>
              {provider === "github" && ghOk === false && (
                <div className="mt-1 flex flex-wrap justify-center gap-2">
                  <Button size="sm" onClick={() => void openExternalWebUrl(GH_INSTALL_URL).catch(() => {})}>
                    Install GitHub CLI <ExternalLink />
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setTick((n) => n + 1)}>
                    Check again
                  </Button>
                </div>
              )}
            </div>
          ) : shownList.length === 0 && !loading && error ? null : shownList.length === 0 && !loading ? (
            <div className="px-4 py-6 text-body text-muted-foreground">
              {list.length > 0 && workFilter === "free"
                ? "Someone is working on every issue listed."
                : list.length > 0 && workFilter === "mine"
                  ? "You are not working on any of these issues."
                  : filter.state === "open"
                    ? "No open issues match."
                    : "No issues match."}
            </div>
          ) : shownList.length === 0 ? (
            <div role="status" className="tx-late flex items-center gap-1.5 px-4 py-6 text-body text-faint">
              <ProcessingMark tone="current" decorative className="size-3.5" /> Loading issues…
            </div>
          ) : (
            <ul className="flex flex-col gap-0.5 px-2 pb-4">
              {shownList.map((i) => (
                <li key={`${i.provider}:${i.id}`}>
                  <ContextMenu>
                    <ContextMenuTrigger className="block">
                      <IssueListItem
                        issue={i}
                        selected={isOpen(i)}
                        linked={linkedIssueUrls.has(i.url)}
                        outOfFilter={outOfFilter(i)}
                        pipeline={projectPath ? pipelineForIssue(pipelines, projectPath, i.url) : null}
                        work={workOf(i)}
                        now={work.now}
                        onSelect={() => open(i)}
                      />
                    </ContextMenuTrigger>
                    <ContextMenuContent>
                      {cloud ? (
                        <ContextMenuItem disabled>Automations run in projects on this computer</ContextMenuItem>
                      ) : i.provider === "github" && i.labels.length > 0 ? i.labels.map((label) => (
                        <ContextMenuItem
                          key={label.name}
                          onSelect={() => setAutomationPrefill({
                            projectPath: projectPath ?? "",
                            repo: repo ?? "",
                            query: `label:${label.name}`,
                            label: label.name,
                          })}
                        >
                          Automate this label: {label.name}…
                        </ContextMenuItem>
                      )) : <ContextMenuItem disabled>Add a label before automating</ContextMenuItem>}
                    </ContextMenuContent>
                  </ContextMenu>
                </li>
              ))}
            </ul>
          )}
          {!emptyReason && unlisted.length > 0 && (
            <section aria-label="Autopilot on issues not listed above" data-testid="issues-unlisted">
              <h3 className="px-4 pb-1 pt-2 text-body font-medium text-muted-foreground">Autopilot on issues not listed above</h3>
              <ul className="px-2 pb-4">
                {unlisted.map(({ issue, pipeline: its }) => (
                  <li key={`${issue.provider}:${issue.id}`}>
                    <IssueListItem issue={issue} selected={isOpen(issue)} pipeline={its} onSelect={() => open(issue)} />
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>

      <div ref={detailPane} className={cn("col-start-1 row-start-1 flex min-h-0 min-w-0 flex-col outline-none @min-[760px]/issues:col-start-2", !detailShown && "@max-[760px]/issues:hidden")} tabIndex={-1} data-testid="issue-detail">
        {detailShown && <Button variant="ghost" size="sm" className="ms-2 mt-2 self-start @min-[760px]/issues:hidden" onClick={backToList}><ChevronLeft aria-hidden />Back to issues</Button>}
        {composing && projectPath ? (
          <NewIssueForm
            key={`${projectPath}\n${provider}`}
            projectPath={projectPath}
            provider={provider}
            onProviderChange={(value) => {
              setProvider(value);
              setSelected(null);
            }}
            repo={repo}
            teams={provider === "jira" ? jiraProjects : teams}
            defaultTeamId={filter.teamId}
            viewer={viewer}
            unavailable={emptyReason}
            providers={shownProviders}
            onCreated={onIssueCreated}
            onClose={() => setComposing(false)}
          />
        ) : !selected ? emptyReason ? null : (
          <Blank className="my-auto" title="Pick an issue">Read it, see who is on it, and start a session.</Blank>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin">
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-5 pb-4 pt-4">
              <div className="flex flex-col items-start gap-0.5">
                <div className="flex w-full items-center justify-between gap-2">
                  <WithTooltip label={copied ? "Copied" : "Copy identifier"}>
                    <button
                      type="button"
                      aria-label={`Copy ${selected.identifier}`}
                      onClick={copyIdentifier}
                      className="group -mx-1 flex shrink-0 items-center gap-1 rounded px-1 font-mono text-code text-faint hover:bg-veil-raised hover:text-foreground"
                    >
                      {selected.identifier}
                      {copied ? <Check className="size-3" /> : <Copy className="size-3 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" />}
                    </button>
                  </WithTooltip>
                  <DropdownMenu>
                    <WithTooltip label="Issue actions">
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon-xs" aria-label="Issue actions">
                          <EllipsisVertical aria-hidden />
                        </Button>
                      </DropdownMenuTrigger>
                    </WithTooltip>
                    <DropdownMenuContent align="end">
                      {(cloud || project) && (
                        <DropdownMenuItem onSelect={() => setPipelineSettingsOpen(true)}>
                          Pipeline settings
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem onSelect={copyIdentifier}>
                        Copy identifier
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => void openExternalWebUrl(selected.url)}>
                        Open in browser
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                <IssueTitle key={issueKey} edits={edits} title={current?.title ?? selected.title} />
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-support text-muted-foreground">
                {readOnly && current?.state && <span data-testid="issue-read-only-state">{current.state}</span>}
                {readOnly && current?.priorityName && <span>{current.priorityName}</span>}
                {readOnly && current?.assignee && <span>{current.assignee.name}</span>}
                {current && projectPath && !readOnly && (
                  <IssueStatusPicker
                    key={`status:${writeKey(current)}`}
                    projectPath={projectPath}
                    issue={current}
                    pipeline={pipeline}
                    open={statusOpen}
                    onOpenChange={setStatusOpen}
                    busy={writes.writing.has(writeKey(current))}
                    onWriting={(on) => {
                      // The menu is closed by the choice; it never comes back on its own once the answer is in.
                      if (on) setStatusOpen(false);
                      (on ? writes.begin : writes.end)(writeKey(current));
                    }}
                    onChange={statusChanged}
                  />
                )}
                {current?.team && <span>{current.team.name}</span>}
                {projectPath && current && assigneeShown && (
                  <AssigneePicker key={`${current.provider}:${current.id}`} projectPath={projectPath} issue={current} viewer={viewer} onChange={assigned} open={assigneeOpen} onOpenChange={setAssigneeOpen} />
                )}
                <button type="button" onClick={() => void openExternalWebUrl(selected.url)} className="flex items-center gap-1 hover:text-foreground">
                  Open in browser <ExternalLink className="size-3" />
                </button>
              </div>
              {(edits.issue || (current?.labels.length ?? 0) > 0) && (
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <IssuePriority key={issueKey} edits={edits} />
                  <IssueLabels key={issueKey} edits={edits} labels={current?.labels ?? []} open={labelsOpen} onOpenChange={setLabelsOpen} />
                </div>
              )}
              {edits.error && <div className="rounded-md bg-destructive/10 px-3 py-2 text-body text-destructive" role="alert">{edits.error}</div>}
              {current && <IssueWorkPanel workers={workOf(current) ?? []} now={work.now} note={workNote} />}
              <div className="tx-notice flex flex-col rounded-xl p-2" data-testid="issue-start-card">
                {/* Who works on it and what it may do unasked, and the one button. How it is set up is folded, and said in the fold's own name. */}
                <div className="flex flex-wrap items-center gap-x-1 gap-y-2" data-testid="issue-start-row">
                  <AgentMenu selection={agentSelection} disabled={starting} />
                  {cloud || !isGit ? <span className="px-2 text-support text-muted-foreground">{cloud ? "In a cloud VM" : "In the folder, no Git"}</span> : null}
                  {hasOptions && (
                    <Button variant="ghost" size="sm" aria-label={`Session options: ${optionsText}`} aria-expanded={optionsOpen} onClick={() => setOptionsOpen((on) => !on)}>
                      {optionsText}<ChevronDown className={cn("size-3.5! transition-transform duration-150", optionsOpen && "rotate-180")} />
                    </Button>
                  )}
                  <div className="ms-auto flex shrink-0 items-center gap-1">
                    {(() => {
                      const planPaused = pipeline?.state === "needsYou" && pipeline.reason?.kind === "planApproval";
                      return (
                        <>
                          <Button size="sm" variant={openLinked || planPaused ? "secondary" : "accent"} disabled={starting || detailLoading || (cloud ? !harness || cloud.mayStart !== true || !cloud.project.selected : !harness?.available)} onClick={() => void start(false)}>
                            {starting && !orchestrating ? <ProcessingMark size="icon" tone="current" decorative /> : null}
                            Start session
                          </Button>
                          {/* A session of the reader's is on it already: going on there comes before a second one. */}
                          {openLinked && <Button variant={planPaused ? "secondary" : "accent"} size="sm" onClick={openLinked}>Open session</Button>}
                        </>
                      );
                    })()}
                  </div>
                </div>
                {hasOptions && (
                  <FoldBody open={optionsOpen} testId="issue-start-options" className="flex flex-col gap-2 px-2">
                    <div />
                    {!cloud && isGit && (
                      <label className="flex min-w-0 items-center justify-between gap-4 rounded-lg py-1.5 text-body" title={useWorktree ? `A new branch from ${status?.defaultBranch ?? "the default branch"}, in its own worktree` : "Works directly on the project's checkout"}>
                        <span className="min-w-0">
                          <span className="block text-foreground">Work on a new branch</span>
                          <span className={cn("block truncate", useWorktree ? "text-muted-foreground" : "text-warning")}>
                            {useWorktree
                              ? <><span className="font-mono">{issueWorktreeName(selected.identifier, selected.title)}</span> from <span className="font-mono">{status?.defaultBranch ?? "default"}</span></>
                              : <>Changes the project's own folder, on <span className="font-mono">{status?.branch ?? "main"}</span></>}
                          </span>
                        </span>
                        <Switch aria-label="Start issue in a new worktree" checked={useWorktree} onCheckedChange={setUseWorktree} />
                      </label>
                    )}
                    {cloud && <p className="py-1.5 text-support text-muted-foreground">Works on <span className="font-mono">{issueWorktreeName(selected.identifier, selected.title)}</span>, a new branch in one of the project's cloud VMs.</p>}
                    {!pipeline && (cloud || pipelineOffered) && <PipelineLaunchControls plain launch={pipelineLaunch} disabled={starting} />}
                    {(orchestrateShown || (!cloud && machines.length > 0)) && (
                      <div className="flex flex-wrap items-center gap-2 py-1.5">
                        {orchestrateShown && (
                          <WithTooltip label={ORCHESTRATE_TITLE}>
                            <Button size="sm" variant="secondary" disabled={starting || detailLoading || !harness?.available} onClick={() => void start(false, true)}>
                              {starting && orchestrating ? <ProcessingMark size="icon" tone="current" decorative /> : null}
                              Plan a run
                            </Button>
                          </WithTooltip>
                        )}
                        {/* Or on a paired machine (PRO-348): the new-session form opens there with this issue in it. */}
                        {!cloud && machines.length > 0 && (
                          <span className="flex items-center gap-1 text-support text-muted-foreground">Start on another machine
                            <StartOnMachineMenu
                              wantedProject={project?.name ?? null}
                              disabled={starting || detailLoading}
                              label="Start this issue on a machine"
                              onPick={(machineId) => openMachineDraft(machineId, { issue: detail ?? selected, issueProjectPath: projectPath ?? null })}
                            />
                          </span>
                        )}
                      </div>
                    )}
                  </FoldBody>
                )}
                {(() => {
                  // At most one quiet line under the row: what stops a start, else what it will do.
                  const line =
                    cloud && cloud.mayStart === false
                      ? "Starting a session in this organization's cloud VMs needs an owner or admin."
                      : cloud && !cloud.project.selected
                        ? "This repository is no longer selected for cloud VMs in its organization, so no session starts in them."
                        : pipeline
                          ? null
                          : cloud
                            ? pipelineDefaults.enabled
                              ? "A pull request is opened and reviewed in the workspace when the work is done. It stops at Ready to merge, and you merge it here."
                              : null
                            : isGit && pipelineDefaults.enabled && !useWorktree
                              ? "No pull request is opened for a session on the project’s own checkout."
                              : selected.provider === "jira"
                                ? "Autopilot does not run on Jira issues."
                                : null;
                  return line ? (
                    <p className="px-2 pb-0.5 pt-1.5 text-support text-muted-foreground" data-testid={cloud && !pipeline && cloud.mayStart !== false && cloud.project.selected ? "issue-cloud-pipeline" : undefined}>
                      {line}
                    </p>
                  ) : null;
                })()}
                {startNote && (
                  <p role="status" className="flex items-start gap-1.5 px-2 pb-0.5 pt-1.5 text-support text-muted-foreground" data-testid="issue-start-note">
                    <span>{startNote}</span>
                    {cloud && cloudPlan?.kind === "create" && (
                      <button type="button" className="shrink-0 text-foreground underline-offset-2 hover:underline" onClick={() => startCloudSessionIn(cloud.project.key)}>
                        New session…
                      </button>
                    )}
                  </p>
                )}
              </div>
            </div>
            {/* Launch controls, findings and comments share a scroll region so
                a tall header cannot strand Start session below the viewport. */}
            <div className="border-t border-hairline">
              {pipeline && <IssuePipelinePanel key={pipeline.id} pipeline={pipeline} />}
              <div className="mx-auto w-full max-w-3xl px-5 py-4">
                {detailLoading && <div className="tx-late text-support text-faint">Loading…</div>}
                {detailError && !detailLoading && (
                  <div role="alert" className="mb-2 text-body text-destructive">
                    Couldn’t load this issue. {detailError}{" "}
                    <Button size="xs" variant="outline" onClick={() => setDetailRetry((n) => n + 1)}>Retry</Button>
                  </div>
                )}
                {detailText != null && (
                  <IssueDescription key={issueKey} edits={edits}>
                    {detailText.trim() ? <Markdown text={detailText} webLinksOnly remoteImages={false} /> : <div className="text-body text-faint">No description.</div>}
                  </IssueDescription>
                )}
              </div>
              {projectPath && !readOnly && (
                <div className="mx-auto w-full max-w-3xl px-5 pb-5 pt-3">
                  <IssueCommentThread
                    key={threadKey}
                    projectPath={projectPath}
                    provider={selected.provider}
                    issueId={selected.id}
                    refreshKey={tick}
                    onComments={(value) => threadKey && onThread(threadKey, value)}
                    footer={(controls) => (
                      <IssueCommentComposer
                        projectPath={projectPath}
                        issue={current ?? selected}
                        controls={controls}
                        viewer={viewer}
                        busy={writes.writing.has(writeKey(selected))}
                        hooks={{ begin: writes.begin, end: writes.end, onIssue: changed }}
                      />
                    )}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </div>
      </div>
      {pipelineSettingsOpen && (
        cloud
          ? <CloudIssuePipelineSettingsDialog project={cloud.project} open onOpenChange={setPipelineSettingsOpen} />
          : project
            ? <IssuePipelineSettingsDialog project={project} open onOpenChange={setPipelineSettingsOpen} />
            : null
      )}
      {(takenBy || takenElsewhere) && (
        <TakenIssueDialog
          workers={workToWarnAbout(selected ? workOf(selected) : undefined)}
          now={work.now}
          elsewhere={takenElsewhere}
          onStart={() => void start(true, orchestrating)}
          onOpen={(sessionId) => {
            setTakenBy(null);
            setTakenElsewhere(null);
            selectSession(sessionId);
          }}
          onOpenCloud={(key, tabId) => {
            setTakenBy(null);
            setTakenElsewhere(null);
            openCloudSession(key, tabId);
          }}
          onCancel={() => {
            setTakenBy(null);
            setTakenElsewhere(null);
          }}
        />
      )}
    </div>
  );
}
