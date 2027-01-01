import { workspaceLabel, workspaceOwner } from "@/lib/cloudWorkspaceLinks";
import { PresenceFaces } from "@/components/dashboard/TeamOverview";
import { useMentionMarked } from "@/lib/mentionMarks";
import { MemberProfile, memberName } from "@/components/people/MemberProfile";
import { featureFlags, useFeatureFlag } from "@/lib/featureFlags";
import { readOrganizationRoster, useOrganizationRoster } from "@/lib/organizationRoster";
import { CloudWorkspaceAttention } from "@/components/cloud/CloudWorkspaceAttention";
import { resolveCloudAttention } from "@/lib/cloudAttention";
import { StatusGroups } from "../StatusGroups";
import { lazy, Suspense, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { AppWindow, Archive, ArchiveRestore, AtSign, BookOpen, Check, ChevronDown, Cloud, Columns2, Copy, EllipsisVertical, Folder, FolderGit2, FolderInput, FolderPlus, GitFork, GitPullRequest, Lock, Monitor, Pencil, Pin, PinOff, Plus, RefreshCw, Rows2, Square, Trash2, X } from "@/icons";
import { copyText } from "@/lib/clipboard";
import { confirmInApp } from "@/lib/confirm";
import { lastFinishedTurn } from "@/lib/lastFinishedTurn";
import { reportSessionDeletion, WORKTREE_GOES_TOO } from "@/lib/worktreeConfirm";
import { Button } from "@/components/ui/button";
import { StateWord } from "@/components/ui/page";
import { WithTooltip } from "@/components/ui/tooltip";
import { UnreadDot } from "@/components/ui/UnreadDot";
import { SessionHoverCard, cloudSessionCardFacts } from "../SessionHoverCard";
import {
  AsyncContextMenu,
  AsyncDropdownMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { SIDEBAR_MENU_PLACEMENT } from "../sidebarMenu";
import { rowStatusText, StatusMarkIcon } from "@/components/ui/SessionStatus";
import { pinwheelForStatus, StatusPinwheel, WorkingIndicator } from "@/components/ui/StatusPinwheel";
import { sessionStatus as detailedStatus, type StatusDescription } from "@terminalx/portable/sessionStatus";
import { RowActions, actionRow, yieldsToRowActions } from "@/components/layout/RowActions";
import { archiveLine, deletionLine } from "@/components/cloud/CloudWorkspaceLifecycle";
import { archivingText, describeWorkspace } from "@/lib/cloudWorkspaceDescribe";
import { ShareBadge } from "@/components/cloud/CloudCollab";
import { WorkspaceActionItems, type LifecycleRequest } from "@/components/cloud/WorkspaceActions";
import { CloudDiagnosticsDialog, CloudDiagnosticsMenuItem, offersCloudDiagnostics } from "@/components/cloud/CloudDiagnosticsDialog";
const CloudIssuePipelineSettingsDialog = lazy(() => import("@/components/issues/IssuePipelineSettingsDialog").then((m) => ({ default: m.CloudIssuePipelineSettingsDialog })));
import { errorMessage, type CloudWorkspaceListItem } from "@/lib/api";
import { useAccount } from "@/lib/account";
import { refreshCloudWorkspaces } from "@/lib/cloudCatalog";
import { NEW_SESSION_ADMIN_REASON } from "@/lib/cloudCollab";
import { connectedCloudClient, useCloudConnection } from "@/lib/cloudConnections";
import { markCloudAgentRead, markCloudAgentUnread, stopCloudAgent } from "@/lib/cloudAgents";
import { cloudSessionMark, useCloudDashboard, type CloudDashboardTab } from "@/lib/cloudDashboard";
import { offerCustomArchiveUndo } from "@/lib/archiveNotices";
import { archiving, checkpointText, deletion, lifecycleErrorMessage, machineRunning, operationFailureText } from "@/lib/cloudLifecycle";
import { openCloudDesktop } from "@/lib/cloudBrowser";
import { showPanelTab } from "@/lib/panelTab";
import { deriveCloudActivity, type CloudActivity, type RowTone } from "@/lib/cloudRowState";
import {
  cloudAgentRan,
  cloudSessionStatus,
  deleteCloudSession,
  NEEDS_SECOND_CONFIRMATION,
  updateCloudSession,
  useCloudAgentRan,
  useCloudWorkspaceSessions,
  type CloudSessionRow,
} from "@/lib/cloudSessions";
import { createCloudSection, isBuiltInSection, keepFocusForNameField, moveProjectToSection, sectionOfProject, useCloudSidebarSections } from "@/lib/cloudSidebarSections";
import { errorCode } from "@/lib/cloudTerminals";
import { mayStartCloudSessions } from "@/lib/multiOrg";
import { getPrefs, setPrefs, usePrefs } from "@/lib/prefs";
import { setCloudProjectPinned } from "@/lib/cloudPins";
import { reportError } from "@/lib/errorToasts";
import { useReducedMotion } from "@/lib/reducedMotion";
import { useSidebarFilter } from "@/lib/sidebarFilter";
import { getSessionStore, selectCloudSession, selectCloudWorkspace, openWelcome, startCloudSessionIn, useSessionStore } from "@/lib/sessions";
import { cn } from "@/lib/cn";
import { cloudSessionKey, parseCloudWorkspaceKey, type CloudProject, type CloudWorkspaceNode } from "@/types/target";
import type { TabStatus } from "@/types/session";
import { useTerminals } from "@/lib/terminal";
import { remoteLayoutKey } from "@/lib/sessionTabs";
import { openWorkspaceSplitPane } from "@/lib/workspaceSplitTree";
import { useVisibleSessionTab } from "@/lib/visibleTab";
import { ProviderIconStack, RowTime, uniqueProviderStack } from "../SidebarRows";
import { useFold } from "../useFold";
import { useSidebarVisibility } from "../ProjectRail";

/**
 * A cloud project's rows in the chat-first sidebar, drawn as the local
 * projects are: the project, then one row per session. Workspace rows remain
 * only for empty or unloaded workspaces. Every row keeps its
 * menu: the project's (new session, pin, its section, the workspace
 * lifecycle), a workspace's (its lifecycle) and a session's (rename, pin,
 * archive, delete). Looking costs nothing: rows read the catalog and this
 * desktop's caches; nothing connects or wakes a workspace until an action
 * that says so is chosen.
 */

type OnLifecycle = (request: LifecycleRequest) => void;

const DOT: Record<RowTone, string> = {
  ready: "bg-add",
  idle: "bg-add",
  done: "bg-add",
  working: "bg-info",
  "needs-you": "bg-warning",
  stopped: "bg-faint",
  changing: "bg-info",
  attention: "bg-destructive",
  archived: "bg-faint/60",
};

/** Tones where something is under way: they turn like every other busy status. */
const BUSY_TONES: ReadonlySet<RowTone> = new Set(["working", "changing"]);

/**
 * A row's state mark: the working pinwheel while something is under way, a still dot otherwise. Both sit in the same
 * box, so a row changing state never moves what sits beside the mark.
 */
export function RowToneMark({ tone }: { tone: RowTone }) {
  return (
    <span aria-hidden className="flex size-3 shrink-0 items-center justify-center">
      {BUSY_TONES.has(tone) ? (
        <StatusPinwheel decorative state="working" className="size-3" />
      ) : (
        <span className={cn("size-1.5 rounded-full", DOT[tone])} />
      )}
    </span>
  );
}

/** Workspace states a row names: the ones a reader would not assume (a ready workspace says nothing). */
const NAMED_TONES: ReadonlySet<RowTone> = new Set(["stopped", "changing", "attention", "needs-you"]);

/** The hover card of a workspace: where its sessions run. */
export function workspaceCard(item: CloudWorkspaceListItem, activity: CloudActivity): string {
  const { workspace } = item;
  const lines = [`Cloud VM ${workspace.name}`, `Runs on ${workspace.provider}`, `State: ${activity.label}${activity.lastKnown ? " (last known)" : ""}`, describeWorkspace(item)];
  const branch = workspace.launch?.workBranch;
  if (branch) lines.push(`Branch: ${branch}`);
  // How far a delete is, or why it stopped.
  const deleting = deletionLine(item);
  if (deleting) lines.push(deleting);
  const repositories = (workspace.repositories ?? []).map((repository) => repository.fullName ?? repository.identity).filter(Boolean);
  if (repositories.length) lines.push(`Repositories: ${repositories.join(", ")}`);
  lines.push(`Access: ${workspace.accessMode === "organization" ? "organization" : "private"}`);
  return [...new Set(lines)].join("\n");
}

/** The other repositories a workspace checks out, and the sentence naming them; null when there are none or this person may not know. */
export function extraRepositories(item: CloudWorkspaceListItem): { label: string; card: string } | null {
  // Someone the workspace is not shared with learns nothing of what is in it.
  if (item.workspace.you?.role === "none") return null;
  const repositories = item.workspace.repositories ?? [];
  const extra = repositories.filter((repository, index) => (repositories.some((each) => each.primary) ? !repository.primary : index > 0));
  if (!extra.length) return null;
  const names = extra.map((repository) => repository.fullName ?? repository.identity ?? "a repository no longer selected");
  return { label: `+${extra.length} ${extra.length === 1 ? "repo" : "repos"}`, card: `${item.workspace.name} also checks out ${names.join(", ")}` };
}

/** A small label at a row's end. */
function Chip({ children, className, ...rest }: { children: ReactNode; className?: string } & Record<`data-${string}`, string>) {
  return (
    <span className={cn("max-w-24 shrink-0 truncate rounded-sm bg-veil-raised px-1 text-support text-faint", yieldsToRowActions, className)} {...rest}>
      {children}
    </span>
  );
}

/** What the row says, in the colours every state word has. */
const PILL_TONE = { working: "working", waiting: "attention", error: "failed" } as const;

function cloudRowStatusPill(status: StatusDescription): { tone: "working" | "waiting" | "error"; label: string } | null {
  switch (status.icon) {
    case "working":
      return { tone: "working", label: "Working" };
    case "approval":
      return { tone: "waiting", label: "Approval" };
    case "attention":
      return { tone: "waiting", label: "Waiting" };
    case "failing":
      return { tone: "error", label: status.id === "turn_failed" ? status.label : "Error" };
    default:
      return null;
  }
}

/** The state a workspace shows: its lifecycle, then its connection, then the most urgent of its sessions. */
function useWorkspaceActivity(node: CloudWorkspaceNode, sessions: readonly CloudSessionRow[], fromCache: boolean): CloudActivity {
  const connection = useCloudConnection(node.key);
  return deriveCloudActivity(node.item, {
    connection: connection.refs > 0 || connection.state !== "idle" ? connection.state : null,
    tabs: sessions.flatMap((row) => row.tabs),
    fromCache,
  });
}

/** Runs a row's action, keeping what went wrong to say under the row. */
function useRowError(): [string | null, (work: () => Promise<void>) => Promise<void>] {
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<void>) => {
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(lifecycleErrorMessage(errorCode(e)));
    }
  };
  return [error, run];
}

function updateOrgList(key: "cloudProjects" | "cloudBlankProjects", orgId: string, change: (list: string[]) => string[]) {
  const current = getPrefs()[key];
  setPrefs({ [key]: { ...current, [orgId]: change(current[orgId] ?? []) } });
}

/** `+`: the new-session form for the project, with the prompt focused so Return starts it. */
function startNewCloudSession(projectKey: string) {
  startCloudSessionIn(projectKey);
  setTimeout(() => document.querySelector<HTMLTextAreaElement>("textarea[data-new-session-prompt]")?.focus(), 0);
}

/** Jump straight from a running Cloud VM row to its latest session (or workspace) with its interactive Desktop open. */
function openWorkspaceDesktop(
  node: CloudWorkspaceNode,
  sessions: readonly { key: string; archived?: boolean; modified?: string }[],
) {
  const latest = [...sessions]
    .filter((session) => !session.archived)
    .sort((a, b) => (Date.parse(b.modified ?? "") || 0) - (Date.parse(a.modified ?? "") || 0))[0];
  if (latest) {
    selectCloudSession(latest.key);
  } else {
    selectCloudWorkspace(node.key);
  }
  setPrefs({ panelOpen: true });
  showPanelTab("computer");
  openCloudDesktop({ sideBySide: true });
}

function OpenDesktopItem({ node, onOpen }: { node: CloudWorkspaceNode; onOpen: () => void }) {
  if (!machineRunning(node.item) || node.item.workspace.you?.role === "none") return null;
  return (
    <DropdownMenuItem onSelect={onOpen} data-testid="cloud-open-desktop-menu-item">
      <Monitor /> Open desktop
    </DropdownMenuItem>
  );
}

// ---- projects --------------------------------------------------------------

/** A cloud project, then its sessions under it, as a local project's are (02.04). */
export function CloudProjectGroup({ project, onLifecycle }: { project: CloudProject; onLifecycle: OnLifecycle }) {
  const store = useSessionStore();
  const { cloudProjects } = usePrefs();
  const reduced = useReducedMotion();
  const { status } = useAccount();
  const filter = useSidebarFilter();
  const menu = useRowMenu();
  const [error, run] = useRowError();
  const [diagnostics, setDiagnostics] = useState(false);
  const [pipelineOpen, setPipelineOpen] = useState(false);
  const foldKey = `cloud-project:${project.key}`;
  const [expanded, toggle] = useFold(foldKey, true);
  // A filter shows what it found: the project is open while it is on.
  const open = expanded || filter.active;
  const drafting = store.cloudSessionPreset?.projectKey === project.key;
  const grouped = project.workspaces.length > 1;
  const only = project.workspaces.length === 1 ? project.workspaces[0] : null;
  const selectedWorkspace = store.selectedSessionId ? parseCloudWorkspaceKey(store.selectedSessionId) : null;
  const holdsSelection = !!selectedWorkspace && project.workspaces.some((node) => node.item.workspace.id === selectedWorkspace.workspaceId && node.item.workspace.orgId === selectedWorkspace.orgId);
  // A selection inside opens the project, as local navigation does.
  useEffect(() => {
    if (holdsSelection && !expanded) setPrefs({ sidebarSections: { ...getPrefs().sidebarSections, [foldKey]: "expanded" } });
  }, [holdsSelection, store.navigationVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  // Starting a session creates a workspace, resumes one, or adds a session to
  // a running one: the server keeps all three for owners and admins. Null
  // while this account's role is not known yet: nothing is offered until it is.
  const mayStart = mayStartCloudSessions(status, project.orgId);
  const startBlocked = !project.selected || mayStart !== true;
  const added = (cloudProjects[project.orgId] ?? []).includes(project.identity);
  const pendingBlank = project.blank && !project.workspaces.length;
  const removable = !project.workspaces.length && (added || pendingBlank);
  // One workspace has no row of its own: its state, extra repositories and access show on the project's row.
  const onlyAgentRan = useCloudAgentRan(only?.item ?? null);
  const onlyConnection = useCloudConnection(only?.key ?? "");
  const onlyState = only ? deriveCloudActivity(only.item, { agentRan: onlyAgentRan, connection: onlyConnection.state }) : null;
  const extra = only ? extraRepositories(only.item) : null;
  const dashboard = useCloudDashboard();
  const onlyRunning = !!only && machineRunning(only.item) && only.item.workspace.you?.role !== "none";
  const onlyShared = !!only && (only.item.workspace.accessMode === "organization" || (only.item.workspace.sharedWith ?? 0) > 0);
  const openDesktopFor = (node: CloudWorkspaceNode) =>
    openWorkspaceDesktop(
      node,
      dashboard.filter((session) => session.orgId === node.item.workspace.orgId && session.workspaceId === node.item.workspace.id),
    );

  return (
    <div role="group" aria-label={project.fullName} className="mb-2" data-testid="cloud-project-group" data-project={project.key}>
      <div
        data-row-selected={drafting ? "true" : undefined}
        className={cn(actionRow, "relative flex h-8 min-w-0 items-center gap-2 rounded-lg pl-2.5 pr-1 transition-colors duration-150", drafting ? "bg-selected" : "hover:bg-surface-hover")}
        title={[
          project.blank ? `${project.fullName} · no repository` : project.identity,
          !project.selected && "Not accessible: an admin has not selected this repository for cloud VMs",
          onlyShared && only?.item.workspace.number && `VM #${only.item.workspace.number}${workspaceOwner(only.item.workspace) ? `, ${workspaceOwner(only.item.workspace)}’s` : ""}`,
          extra?.card,
        ].filter(Boolean).join("\n")}
        {...menu.surface}
      >
        <button
          type="button"
          data-row-trigger
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur();
            toggle();
          }}
          aria-expanded={open}
          aria-label={open ? `Collapse ${project.fullName}` : `Expand ${project.fullName}`}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-left outline-none"
        >
          {/* The project's picture stays (PRO-373); its fold is the chevron at the row's end. A project with no repository says so in its tooltip. */}
          <span aria-hidden className="flex shrink-0">{project.blank ? <Folder className="size-4 text-faint" /> : <FolderGit2 className="size-4 text-faint" />}</span>
          <span className="min-w-0 flex-1 truncate text-body font-normal text-muted-foreground transition-colors group-hover/row:text-foreground">{project.fullName}</span>
          {/* The name keeps its room: only the number is beside it, and whose machine it is stands in the row's tooltip. */}
          {project.selected && onlyShared && only?.item.workspace.number && !(onlyState && NAMED_TONES.has(onlyState.tone)) && (
            <span data-testid="cloud-workspace-identity" className={cn("shrink-0 text-support text-faint tabular-nums", yieldsToRowActions)}>#{only.item.workspace.number}</span>
          )}
          {project.pinned && <Pin className="size-3 shrink-0 text-faint" />}
          {extra && <Chip data-testid="cloud-extra-repositories">{extra.label}</Chip>}
          {!project.selected && <span role="img" aria-label="Not accessible" className={cn("flex shrink-0 text-faint", yieldsToRowActions)}><Lock aria-hidden className="size-3.5" /></span>}
          {onlyState && NAMED_TONES.has(onlyState.tone) && (
            <span className={cn("flex shrink-0 items-center gap-1 text-support text-faint", onlyState.tone === "attention" && "text-destructive", yieldsToRowActions)} data-testid="cloud-workspace-row-state">
              <RowToneMark tone={onlyState.tone} />
              {onlyState.label}
            </span>
          )}
        </button>
        {onlyShared && only && <ShareBadge you={only.item.workspace.you} sharedWith={only.item.workspace.sharedWith} className={yieldsToRowActions} />}
        {onlyShared && only && <PresenceFaces orgId={project.orgId} workspaceId={only.item.workspace.id} othersOnly compact quiet className={yieldsToRowActions} />}
        <RowActions open={menu.open} trailingInset="chevron">
          {onlyRunning && only && (
            <WithTooltip label={`Open desktop for ${only.item.workspace.name}`}>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`Open desktop for ${only.item.workspace.name}`}
                data-testid="cloud-open-desktop"
                onClick={() => openDesktopFor(only)}
              >
                <Monitor />
              </Button>
            </WithTooltip>
          )}
          {/* A member is not shown a + that could only be refused; the menu's "New session" says why. */}
          {mayStart === true && (
            <WithTooltip label={`New session in ${project.fullName}`}>
              <Button variant="ghost" size="icon-xs" aria-label={`New session in ${project.fullName}`} onClick={() => startNewCloudSession(project.key)} disabled={startBlocked}>
                <Plus />
              </Button>
            </WithTooltip>
          )}
          <DropdownMenu {...menu.root}>
            <DropdownMenuTrigger asChild {...menu.trigger}>
              <Button variant="ghost" size="icon-xs" aria-label={`Project menu for ${project.fullName}`}>
                <EllipsisVertical />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-[17rem]" onCloseAutoFocus={keepFocusForNameField}>
              <DropdownMenuItem onSelect={() => startNewCloudSession(project.key)} disabled={startBlocked} title={mayStart === false ? NEW_SESSION_ADMIN_REASON : undefined}>
                <Plus /> New session
                {mayStart === false && <span className="ml-auto pl-3 text-support text-faint">admins only</span>}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => void setCloudProjectPinned(project.orgId, project.identity, !project.pinned).catch(reportError(`Couldn't ${project.pinned ? "unpin" : "pin"} “${project.fullName}”`))}
              >
                {project.pinned ? <PinOff /> : <Pin />} {project.pinned ? "Unpin project" : "Pin project"}
              </DropdownMenuItem>
              <MoveToSectionItems project={project} />
              <DropdownMenuItem onSelect={() => void refreshCloudWorkspaces(project.orgId)}>
                <RefreshCw /> Refresh
              </DropdownMenuItem>
              {/* Issues are a GitHub repository's: a blank project has none. */}
              {!project.blank && project.identity.startsWith("github.com/") && (
                <DropdownMenuItem onSelect={() => setPipelineOpen(true)}>
                  <GitPullRequest /> Autopilot…
                </DropdownMenuItem>
              )}
              {/* The organization's report, for its owners and admins; one workspace is marked when the project has just one. */}
              {offersCloudDiagnostics(status, project.orgId) && <CloudDiagnosticsMenuItem onSelect={() => setDiagnostics(true)} />}
              {only && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="truncate">VM · {only.item.workspace.name}</DropdownMenuLabel>
                  <OpenDesktopItem node={only} onOpen={() => openDesktopFor(only)} />
                  <OpenWorkspaceItem node={only} />
                  <WorkspaceActionItems item={only.item} onLifecycle={onLifecycle} run={run} />
                </>
              )}
              {grouped && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>VMs</DropdownMenuLabel>
                  {project.workspaces.map((node) => (
                    <DropdownMenuSub key={node.key}>
                      <DropdownMenuSubTrigger>
                        <Cloud /> <span className="truncate">{node.item.workspace.name}</span>
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent className="w-[17rem]">
                        <OpenDesktopItem node={node} onOpen={() => openDesktopFor(node)} />
                        <OpenWorkspaceItem node={node} />
                        <WorkspaceActionItems item={node.item} onLifecycle={onLifecycle} run={run} />
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  ))}
                </>
              )}
              {removable && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onSelect={() =>
                      pendingBlank
                        ? updateOrgList("cloudBlankProjects", project.orgId, (list) => list.filter((name) => name.trim().toLowerCase() !== project.fullName.toLowerCase()))
                        : updateOrgList("cloudProjects", project.orgId, (list) => list.filter((id) => id !== project.identity))
                    }
                  >
                    <X /> Remove from sidebar
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </RowActions>
        <span aria-hidden className="pointer-events-none flex size-5 shrink-0 items-center justify-center text-faint">
          <ChevronDown className={cn("size-3 transition-transform duration-200", !open && "-rotate-90")} />
        </span>
      </div>
      {only && <CloudWorkspaceAttention item={only.item} input={{ agentRan: onlyAgentRan, connection: onlyConnection.state }} compact />}
      {error && <p className="ml-8 text-body text-destructive">{error}</p>}
      {diagnostics && <CloudDiagnosticsDialog request={{ orgId: project.orgId, workspaceId: only?.item.workspace.id ?? null }} onClose={() => setDiagnostics(false)} />}
      {pipelineOpen && (
        <Suspense fallback={null}>
          <CloudIssuePipelineSettingsDialog project={project} open onOpenChange={setPipelineOpen} />
        </Suspense>
      )}
      <div
        className={cn("grid", !reduced && "transition-[grid-template-rows,opacity] duration-200 ease-out", open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0")}
        aria-hidden={!open}
        inert={!open}
        data-testid="cloud-project-sessions"
      >
        <div className="min-h-0 overflow-hidden">
          <ul className="flex flex-col [--indent:10px]">
            {project.workspaces.length === 0 && <li className="py-1 pl-[26px] pr-2 text-body text-faint">{project.blank ? "No sessions yet. + starts one." : "No VM yet."}</li>}
            {project.workspaces.map((node) => (
              <WorkspaceRows key={node.key} node={node} named={grouped} open={open} onLifecycle={onLifecycle} flat />
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

/** "Move to section" in a project's menu: the reader's sections, a new one, or none. */
function MoveToSectionItems({ project }: { project: CloudProject }) {
  const sections = useCloudSidebarSections(project.orgId).filter((section) => !isBuiltInSection(section.id));
  const current = sectionOfProject(sections, project.identity, project.workspaces.map((node) => node.item.workspace.id));
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <FolderInput /> Move to section
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-[14rem]">
        {sections.map((section) => (
          <DropdownMenuItem
            key={section.id}
            role="menuitemradio"
            aria-checked={current?.id === section.id}
            disabled={current?.id === section.id}
            onSelect={() => moveProjectToSection(project.orgId, project.identity, section.id, project.workspaces.map((node) => node.item.workspace.id))}
          >
            {current?.id === section.id ? <Check /> : <span aria-hidden className="size-4 shrink-0" />}
            <span className="truncate">{section.name}</span>
          </DropdownMenuItem>
        ))}
        {sections.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem onSelect={() => createCloudSection(project.orgId, project.identity, project.workspaces.map((node) => node.item.workspace.id))}>
          <FolderPlus /> New section…
        </DropdownMenuItem>
        {current && (
          <DropdownMenuItem onSelect={() => moveProjectToSection(project.orgId, project.identity, null, project.workspaces.map((node) => node.item.workspace.id))}>
            <X /> <span className="min-w-0 truncate">Remove from {current.name}</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

// ---- workspaces ------------------------------------------------------------

/**
 * Whether a workspace's own view (its terminals, files, Git and ports) can be
 * opened: it is running or stopped, and not mid-change or failed. A failed
 * first prompt counts only while `launchFailureStands` (no agent has run
 * there since), the rule "+" reuses a workspace by (`planCloudStart`).
 * Opening it may connect to a running machine; it never wakes a stopped one.
 * `tone`: the row's own state, when it already judged the workspace's tabs.
 */
export function workspaceOpenable(item: CloudWorkspaceListItem, tone?: RowTone): boolean {
  const { state } = item.workspace;
  const judged = tone ?? deriveCloudActivity(item, { agentRan: cloudAgentRan(item) }).tone;
  const recovered = state === "attention-required" && !resolveCloudAttention(item);
  return (state === "ready" || state === "suspended" || recovered) && judged !== "changing" && judged !== "attention";
}

/** "Open workspace" in a menu: the workspace's view, the one way to its terminals, files, Git and ports. */
function OpenWorkspaceItem({ node }: { node: CloudWorkspaceNode }) {
  if (!workspaceOpenable(node.item)) return null;
  return (
    <DropdownMenuItem onSelect={() => selectCloudWorkspace(node.key)} title="Its terminals, files, Git and ports; a stopped VM is not started" data-testid="cloud-open-workspace">
      <AppWindow /> Open VM
    </DropdownMenuItem>
  );
}

/**
 * A workspace's sessions. Under a project (`flat`) loaded sessions are direct project children and
 * empty workspaces retain their actions; in a personal section the workspace keeps its named row,
 * because a section holds and moves workspaces.
 */
export function WorkspaceRows({ node, projectKey, named, open, onLifecycle, extraActions, flat = false }: { node: CloudWorkspaceNode; projectKey?: string; named: boolean; open: boolean; onLifecycle: OnLifecycle; extraActions?: ReactNode; flat?: boolean }) {
  const store = useSessionStore();
  const { status: accountStatus } = useAccount();
  const filter = useSidebarFilter();
  const menu = useRowMenu();
  const [error, run] = useRowError();
  const { sidebarSort, sidebarLayout } = usePrefs();
  const mayStart = projectKey ? mayStartCloudSessions(accountStatus, node.item.workspace.orgId) === true : false;
  const { sessions: every, capabilities, manage: manages, known } = useCloudWorkspaceSessions(node, { load: open, showArchived: store.showArchived, selectedKey: store.selectedSessionId });
  const sessions = useMemo(() => {
    const sorted = sidebarSort === "created" ? [...every].sort((a, b) => Number(b.pinned) - Number(a.pinned) || (Date.parse(b.created) || 0) - (Date.parse(a.created) || 0) || a.key.localeCompare(b.key)) : every;
    if (!filter.active) return sorted;
    const found = sorted.filter((row) => filter.shows(row.key));
    // The list says this workspace waits for a person, and no session known here says which: all of them show
    // (or, for one never opened on this desktop, the line that opens it).
    return !found.length && filter.showsWorkspace(node.key) ? sorted : found;
  }, [every, filter, node.key, sidebarSort]);
  const activity = useWorkspaceActivity(node, every, !known || every.every((row) => row.source !== "live"));
  // Each session's mark as the Dashboard shows it: the live tabs while connected, else the server's list.
  const dashboard = useCloudDashboard();
  // The tab rows under a session read their statuses from the same projection (#1172).
  const projected = useMemo(() => new Map(dashboard.filter((session) => session.orgId === node.item.workspace.orgId && session.workspaceId === node.item.workspace.id).map((session) => [session.key, session])), [dashboard, node.item.workspace.orgId, node.item.workspace.id]);
  const marks = useMemo(() => new Map([...projected].map(([key, session]) => [key, cloudSessionMark(session)])), [projected]);
  // Group cloud sessions using the same dashboard projection that drives each row's status mark.
  const statusSessions = useMemo(
    () =>
      sessions.map((row) => {
        const proj = projected.get(row.key);
        if (!proj) return { ...row, row };
        const byId = new Map(row.tabs.map((tab) => [tab.tabId, tab]));
        return {
          ...row,
          rowStatus: proj.rowStatus,
          tabs: proj.tabs.map((tab) => ({
            ...byId.get(tab.tabId),
            tabId: tab.tabId,
            harness: tab.harness,
            title: tab.title,
            status: tab.status,
            unread: byId.get(tab.tabId)?.unread ?? tab.status === "completed",
            pendingApprovals: tab.status === "waiting" ? Math.max(byId.get(tab.tabId)?.pendingApprovals ?? 0, 1) : 0,
            live: tab.from === "live",
          })),
          row,
        };
      }),
    [sessions, projected],
  );
  const connection = useCloudConnection(node.key);
  // What this desktop may do here: the attach result's authority once it has
  // connected, else what the list says opening would grant. A participant is
  // refused session changes, so it is not offered them; an older server that
  // says neither keeps the menu. On a shared workspace the manager role
  // (PRO-30) holds too: session/2 refuses anyone else.
  const authority = connection.authority ?? node.item.workspace.authority ?? null;
  const manage = manages && !!capabilities?.includes("session/2") && (authority === null || authority === "manage");
  const { workspace } = node.item;
  const openable = workspaceOpenable(node.item, activity.tone);
  // Filtered: a workspace with no such session has no rows, unless the server's list alone says it waits for a person.
  if (filter.active && !sessions.length && !filter.showsWorkspace(node.key)) return null;
  const sessionRow = (row: CloudSessionRow) => <CloudSessionItem key={row.key} row={row} node={node} activity={activity} status={marks.get(row.key) ?? cloudSessionStatus(row)} projectedTabs={projected.get(row.key)?.tabs ?? null} manage={manage} selected={store.selectedSessionId === row.key} />;
  const rows = (
    <>
      {sidebarLayout === "status" ? <StatusGroups sessions={statusSessions} scope={node.key}>{(entry) => sessionRow(entry.row)}</StatusGroups> : sessions.map(sessionRow)}
      {sessions.length === 0 && (
        <li className="truncate py-1 pl-[calc(1rem+var(--indent,0px))] pr-2 text-support text-faint" data-testid="cloud-workspace-empty" data-workspace={workspace.id} title={workspaceCard(node.item, activity)}>
          {known ? (
            "No sessions yet."
          ) : !openable ? (
            activity.label
          ) : (
            <button type="button" className="max-w-full truncate rounded-sm text-left underline-offset-2 outline-none hover:text-muted-foreground hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50" onClick={() => selectCloudWorkspace(node.key)}>
              Open to load sessions
            </button>
          )}
        </li>
      )}
    </>
  );
  const attentionInput = { tabs: every.flatMap((row) => row.tabs), fromCache: !known || every.every((row) => row.source !== "live"), connection: connection.state };
  if (flat && sessions.length) return <>
    {rows}
    {named && (resolveCloudAttention(node.item, attentionInput) || deletionLine(node.item)) && <li data-testid="cloud-workspace-notice" data-workspace={workspace.id}>
      <CloudWorkspaceAttention item={node.item} input={attentionInput} compact />
      {deletionLine(node.item) && <p className="ml-6 text-support text-faint">{deletionLine(node.item)}</p>}
    </li>}
  </>;
  if (!named) return rows;
  const selected = store.selectedCloudWorkspace === node.key;
  const extra = extraRepositories(node.item);
  const running = machineRunning(node.item) && workspace.you?.role !== "none";
  const openDesktop = () =>
    openWorkspaceDesktop(
      node,
      every.length
        ? every
        : dashboard.filter((session) => session.orgId === workspace.orgId && session.workspaceId === workspace.id),
    );
  return (
    <li data-testid="cloud-workspace-group" data-workspace={workspace.id}>
      <div
        data-row-selected={selected ? "true" : undefined}
        className={cn(actionRow, "relative flex h-8 min-w-0 items-center gap-2 rounded-lg pl-2.5 pr-1 text-muted-foreground transition-colors duration-150", selected ? "bg-selected text-foreground" : "hover:bg-surface-hover")}
        title={[workspaceCard(node.item, activity), extra?.card].filter(Boolean).join("\n")}
        {...menu.surface}
      >
        <button
          type="button"
          data-row-trigger
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur();
            const latest = [...every]
              .filter((row) => !row.archived)
              .sort((a, b) => (Date.parse(b.modified ?? "") || 0) - (Date.parse(a.modified ?? "") || 0))[0];
            if (latest) selectCloudSession(latest.key);
            else selectCloudWorkspace(node.key);
          }}
          aria-current={selected ? "true" : undefined}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-left outline-none"
        >
          <FolderGit2 className="size-4 shrink-0 text-faint" />
          <span className={cn("min-w-0 flex-1 truncate text-body font-normal transition-colors", selected ? "text-foreground" : "text-muted-foreground group-hover/row:text-foreground")}>{workspace.name}</span>
          {extra && <Chip data-testid="cloud-extra-repositories">{extra.label}</Chip>}
          {NAMED_TONES.has(activity.tone) && (
            <span className={cn("flex shrink-0 items-center gap-1 text-support text-faint", activity.tone === "attention" && "text-destructive", yieldsToRowActions)} data-testid="cloud-workspace-row-state">
              <RowToneMark tone={activity.tone} />
              {activity.label}
            </span>
          )}
        </button>
        <PresenceFaces orgId={workspace.orgId} workspaceId={workspace.id} othersOnly compact quiet className={yieldsToRowActions} />
        <ShareBadge you={workspace.you} sharedWith={workspace.sharedWith} className={yieldsToRowActions} />
        <RowActions open={menu.open}>
          {mayStart && projectKey && (
            <WithTooltip label={`New session in ${workspace.name}`}>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`New session in ${workspace.name}`}
                data-testid="cloud-workspace-new-session"
                onClick={() => startNewCloudSession(projectKey)}
              >
                <Plus />
              </Button>
            </WithTooltip>
          )}
          {running && (
            <WithTooltip label={`Open desktop for ${workspace.name}`}>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`Open desktop for ${workspace.name}`}
                data-testid="cloud-open-desktop"
                onClick={openDesktop}
              >
                <Monitor />
              </Button>
            </WithTooltip>
          )}
          <DropdownMenu {...menu.root}>
            <DropdownMenuTrigger asChild {...menu.trigger}>
              <Button variant="ghost" size="icon-xs" aria-label={`Actions for ${workspace.name}`}>
                <EllipsisVertical />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-[17rem]">
              {mayStart && projectKey && (
                <DropdownMenuItem onSelect={() => startNewCloudSession(projectKey)}>
                  <Plus /> New session
                </DropdownMenuItem>
              )}
              {extraActions}
              <OpenDesktopItem node={node} onOpen={openDesktop} />
              <WorkspaceActionItems item={node.item} onLifecycle={onLifecycle} run={run} />
            </DropdownMenuContent>
          </DropdownMenu>
        </RowActions>
      </div>
      <CloudWorkspaceAttention item={node.item} input={attentionInput} compact />
      {error && <p className="ml-6 text-body text-destructive">{error}</p>}
      {deletionLine(node.item) && (
        <p className={cn("ml-6 text-body", deletion(node.item) === "failed" ? "whitespace-normal break-words text-destructive" : "text-faint")} data-testid="cloud-workspace-row-deletion">
          {deletionLine(node.item)}
        </p>
      )}
      <ul className="flex flex-col [--indent:10px]">{rows}</ul>
    </li>
  );
}

/** Resolve only the catalog creator against this organization's authorized roster.
 * Never consult session caches or the cross-organization people-name cache. */
function CloudSessionOwner({ node }: { node: CloudWorkspaceNode }) {
  const { workspace } = node.item;
  const profiles = useFeatureFlag(featureFlags.teamRoster, workspace.orgId);
  const enabled = profiles && workspace.you?.role !== "none" && !!workspace.createdBy;
  const { roster, error } = useOrganizationRoster(workspace.orgId, enabled);
  useEffect(() => {
    if (enabled) void readOrganizationRoster(workspace.orgId).catch(() => {});
  }, [enabled, workspace.orgId]);
  const owner = enabled && !error ? roster?.members.find((member) => member.userId === workspace.createdBy) : null;
  if (!owner) return null;
  return <MemberProfile member={owner} title={`VM owner: ${memberName(owner)}`} aria-label={`VM owner: ${memberName(owner)}`} className={cn("size-5", yieldsToRowActions)} />;
}

// ---- sessions --------------------------------------------------------------

/**
 * A cloud session as the sidebar draws a conversation: its name, its state at
 * the end, and its branch or when it was last active; its menu (for whoever
 * manages the workspace, on a runtime with session/2) renames, pins, archives
 * and deletes it, as a local conversation's does.
 */
function CloudSessionItem({ row, node, activity, status, projectedTabs: _projectedTabs, manage, selected }: { row: CloudSessionRow; node: CloudWorkspaceNode; activity: CloudActivity; status: TabStatus; projectedTabs: readonly CloudDashboardTab[] | null; manage: boolean; selected: boolean }) {
  const statusDescriptionId = useId();
  const visibility = useSidebarVisibility();
  const prefs = usePrefs();
  // Keep every cloud session as a single compact row with overlapping provider brand icons (matching local rows).
  const shown = useVisibleSessionTab(row.key);
  const asked = useTerminals().selected[row.key];
  const frontTabId =
    (shown?.kind === "agent" && row.tabs.some((tab) => tab.tabId === shown.id) ? shown.id : null) ??
    (asked?.kind === "agent" && row.tabs.some((tab) => tab.tabId === asked.id) ? asked.id : null) ??
    (row.activeTab && row.tabs.some((tab) => tab.tabId === row.activeTab) ? row.activeTab : null) ??
    row.tabs[0]?.tabId ??
    null;
  const providerStack = useMemo(() => uniqueProviderStack(row.tabs, frontTabId), [row.tabs, frontTabId]);
  const rowStatus = detailedStatus(row.rowStatus ?? { tabs: [{ status }] });
  const pinwheelState = !row.archived ? pinwheelForStatus(rowStatus) : null;
  const statusPill = visibility.showStatusPills && !row.archived ? cloudRowStatusPill(rowStatus) : null;
  const calmPinwheel = !visibility.showStatusPills && !visibility.showStatusMarks ? pinwheelState : null;
  const unread = status === "completed";
  const mentioned = useMentionMarked(row.key);
  const { harnesses } = useSessionStore();
  // The local rows' hover card, with the lines a cloud row has (read when it opens); the workspace's own card follows as notes.
  const cardFacts = () => cloudSessionCardFacts(row, { workspace: node.item.workspace.name, harnesses, frontTabId, status: rowStatusText({ ...rowStatus, pr: null }), unread });
  const cardNotes = workspaceCard(node.item, activity).split("\n").slice(1).filter(Boolean);
  const menu = useRowMenu();
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(row.title);
  const [error, setError] = useState<string | null>(null);
  const conn = useCloudConnection(node.key);
  const client = conn.state === "connected" ? connectedCloudClient(node.key) : null;
  const scope = useMemo(() => ({ organizationId: row.orgId, workspaceId: row.workspaceId }), [row.orgId, row.workspaceId]);
  const unreadTabIds = useMemo(() => {
    const matched = row.tabs.filter((tab) => tab.unread || tab.status === "completed").map((tab) => tab.tabId);
    if (matched.length) return matched;
    return unread && frontTabId ? [frontTabId] : [];
  }, [row.tabs, unread, frontTabId]);
  const hasUnread = unread || unreadTabIds.length > 0;
  const canToggleUnread = !!client?.hasCapability("session/6") && (unreadTabIds.length > 0 || !!frontTabId);
  const toggleUnread = () => {
    if (!client) return;
    if (hasUnread) {
      if (!unreadTabIds.length) return;
      void act(() => Promise.all(unreadTabIds.map((tabId) => markCloudAgentRead(scope, tabId, client))));
    } else if (frontTabId) {
      void act(() => markCloudAgentUnread(scope, frontTabId, client));
    }
  };
  const runningTabIds = useMemo(() => {
    const active = row.tabs.filter((tab) => tab.status === "in_progress" || tab.status === "waiting").map((tab) => tab.tabId);
    if (active.length) return active;
    return (status === "in_progress" || status === "waiting") && frontTabId ? [frontTabId] : [];
  }, [row.tabs, status, frontTabId]);
  const canFork = Boolean(manage && client && client.hasCapability("checkpoints/1") && frontTabId);
  const act = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(errorCode(e) === "cloud_workspace_stopped" ? "The VM is stopped. Wake it to change its sessions." : errorMessage(e));
    }
  };
  const forkSession = () => {
    if (!client || !frontTabId) return;
    void act(async () => {
      const endSeq = await lastFinishedTurn(client, row.sessionId, frontTabId);
      if (!endSeq) throw new Error("Nothing to fork in this chat yet.");
      const created = await client.forkAgentTab({ sessionId: row.sessionId, tabId: frontTabId, endSeq, into: "session" });
      selectCloudSession(cloudSessionKey(row.orgId, row.workspaceId, created.sessionId));
    });
  };
  const stopSession = () => {
    if (!runningTabIds.length) return;
    void act(() => Promise.all(runningTabIds.map((tabId) => stopCloudAgent(scope, tabId, client))));
  };
  const splitSession = (direction: "horizontal" | "vertical") => {
    selectCloudSession(row.key);
    openWorkspaceSplitPane(remoteLayoutKey(row.key), {
      direction,
      newKind: "chat",
      initialTitle: row.title,
      newTitle: "Chat",
    });
  };
  const commitRename = () => {
    setRenaming(false);
    const next = title.trim();
    if (next && next !== row.title) void act(() => updateCloudSession(row, { title: next }));
  };
  const toggleArchive = () => {
    const nextArchived = !row.archived;
    void act(async () => {
      await updateCloudSession(row, { archived: nextArchived });
      if (nextArchived) {
        offerCustomArchiveUndo({
          sessionId: row.key,
          title: row.title,
          project: node.item.workspace.name,
          restore: () => updateCloudSession(row, { archived: false }),
        });
      }
    });
  };
  const remove = async () => {
    const yes = await confirmInApp({
      title: `Delete “${row.title}”?`,
      body: `This permanently deletes the chat history on this cloud VM.${row.worktreeName ? WORKTREE_GOES_TOO : ""} This cannot be undone.`,
      action: "Delete",
      destructive: true,
    });
    if (!yes) return;
    await act(async () => {
      let outcome;
      try {
        outcome = await deleteCloudSession(row);
      } catch (refused) {
        // The runtime found the worktree not clean and merged: say what
        // would be lost and ask the second time before trying again.
        const reason = errorMessage(refused);
        if (!reason.includes(NEEDS_SECOND_CONFIRMATION)) throw refused;
        const sure = await confirmInApp({
          title: `Delete “${row.title}” and its worktree anyway?`,
          body: `${reason}\n\nNothing was deleted.`,
          action: "Delete anyway",
          destructive: true,
        });
        if (!sure) return;
        outcome = await deleteCloudSession(row, { confirmedUnsafe: true });
      }
      reportSessionDeletion(row.title, outcome);
      // Read at the time of the action, not of the render.
      if (getSessionStore().selectedSessionId === row.key) openWelcome();
    });
  };
  const highlightRow = selected;
  const rowContent = (
    <div
      data-row-selected={highlightRow ? "true" : undefined}
      className={cn(
        actionRow,
        "relative flex min-h-8 items-center gap-2 rounded-lg pl-[calc(1rem+var(--indent,0px))] py-1 pr-2 transition-colors duration-150",
        highlightRow ? "bg-selected text-foreground" : activity.tone === "stopped" ? "text-muted-foreground hover:bg-surface-hover" : "text-foreground/85 hover:bg-surface-hover",
      )}
      data-testid="cloud-session-row"
      data-session={row.key}
      {...(manage ? menu.surface : {})}
    >
      {renaming ? (
        <input
          autoFocus
          value={title}
          aria-label="Session name"
          onChange={(event) => setTitle(event.target.value)}
          onBlur={commitRename}
          onKeyDown={(event) => {
            if (event.key === "Enter") commitRename();
            if (event.key === "Escape") {
              setTitle(row.title);
              setRenaming(false);
            }
            event.stopPropagation();
          }}
          className="h-6 min-w-0 flex-1 rounded-sm bg-well px-1.5 text-body outline-none focus:ring-2 focus:ring-inset focus:ring-ring/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
        />
      ) : (
        <>
        {prefs.sidebarProviderIcons && providerStack.length > 0 && (
          <ProviderIconStack
            providers={providerStack}
            selected={highlightRow}
            onSelectRow={() => selectCloudSession(row.key)}
          />
        )}
        <SessionHoverCard title={row.title} facts={cardFacts} notes={cardNotes}>
        <button
          type="button"
          data-row-trigger
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur();
            selectCloudSession(row.key);
          }}
          onDoubleClick={() => {
            if (!manage) return;
            setTitle(row.title);
            setRenaming(true);
          }}
          aria-describedby={statusDescriptionId}
          aria-current={selected ? "true" : undefined}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none"
        >
          {/* Leading status icons stay behind visibility.showStatusMarks to match local ConversationRow; multi-provider sessions show overlapping brand icons inline. */}
          {visibility.showStatusMarks ? <StatusMarkIcon status={rowStatus} decorative /> : null}
          <span id={statusDescriptionId} hidden data-session-status={!visibility.showStatusMarks ? rowStatus.id : undefined}>{rowStatusText(rowStatus)}</span>
          {row.pinned && <Pin className="size-3 shrink-0 text-faint" />}
          <span data-row-title className={cn("min-w-0 flex-1 truncate text-body", row.archived && "text-faint", !row.archived && activity.tone === "stopped" && !selected && "text-muted-foreground", (unread || mentioned) && "text-foreground")}>{row.title}</span>
          {unread && <UnreadDot className={yieldsToRowActions} />}
          {mentioned && (
            // 13.16: a teammate mentioned you here and it is not read yet.
            <span role="img" aria-label="Mentioned you" title="Mentioned you" data-testid="mention-mark" className="flex size-4 shrink-0 items-center justify-center rounded-lg bg-mention/15 text-mention">
              <AtSign aria-hidden className="size-2.5" />
            </span>
          )}
          {statusPill && (
            <span
              aria-hidden
              data-testid={statusPill.tone === "working" ? "status-working" : "row-status-pill"}
              data-status-tone={statusPill.tone}
              className={cn("shrink-0", yieldsToRowActions)}
            >
              <StateWord tone={PILL_TONE[statusPill.tone]}>{statusPill.label}</StateWord>
            </span>
          )}
          {calmPinwheel && (
            <span
              aria-hidden
              title={calmPinwheel === "needs-you" ? "Needs you" : calmPinwheel === "failed" ? (rowStatus.id === "turn_failed" ? "Failed" : "Error") : "Working"}
              data-testid="row-status-dot"
              data-status-tone={calmPinwheel === "needs-you" ? "waiting" : calmPinwheel === "failed" ? "error" : "working"}
              className={cn("inline-flex shrink-0", yieldsToRowActions)}
            >
              {calmPinwheel === "working"
                ? <WorkingIndicator decorative data-testid="status-working" />
                : <StatusPinwheel state={calmPinwheel} decorative />}
            </span>
          )}
          {rowStatus.pr ? (
            <span data-row-meta="pr" className={cn("shrink-0 font-mono text-code tabular-nums text-muted-foreground", yieldsToRowActions)}>PR #{rowStatus.pr}</span>
          ) : (
            <span data-row-meta="time" className={cn("shrink-0 font-mono text-code empty:hidden", yieldsToRowActions)}><RowTime at={row.modified} className="text-body" yields={false} /></span>
          )}
        </button>
        </SessionHoverCard>
        </>
      )}
      <PresenceFaces orgId={node.item.workspace.orgId} workspaceId={node.item.workspace.id} othersOnly compact quiet className={yieldsToRowActions} />
      <CloudSessionOwner node={node} />
      {manage && !renaming && (
        <RowActions open={menu.open}>
          <WithTooltip label={row.archived ? `Unarchive ${row.title}` : `Archive ${row.title}`}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={row.archived ? `Unarchive ${row.title}` : `Archive ${row.title}`}
              onClick={(event) => {
                event.stopPropagation();
                toggleArchive();
              }}
            >
              {row.archived ? <ArchiveRestore /> : <Archive />}
            </Button>
          </WithTooltip>
          <AsyncDropdownMenu {...menu.root}>
            <DropdownMenuTrigger asChild {...menu.trigger}>
              <Button variant="ghost" size="icon-xs" aria-label={`Session menu for ${row.title}`}>
                <EllipsisVertical />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-56">
              <DropdownMenuItem
                onSelect={() => {
                  setTitle(row.title);
                  setRenaming(true);
                }}
              >
                <Pencil /> Rename
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void act(() => updateCloudSession(row, { pinned: !row.pinned }))}>
                <Pin /> {row.pinned ? "Unpin" : "Pin"}
              </DropdownMenuItem>
              {canFork && (
                <DropdownMenuItem onSelect={forkSession}>
                  <GitFork /> Fork
                </DropdownMenuItem>
              )}
              {runningTabIds.length > 0 && (
                <DropdownMenuItem onSelect={stopSession}>
                  <Square /> Stop
                </DropdownMenuItem>
              )}
              {canToggleUnread && (
                <DropdownMenuItem onSelect={toggleUnread}>
                  <Check /> {hasUnread ? "Mark as read" : "Mark as unread"}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => splitSession("horizontal")}>
                <Columns2 /> Open in a split on the right
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => splitSession("vertical")}>
                <Rows2 /> Open in a split below
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => void copyText(row.title)}>
                <Copy /> Copy name
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void copyText(row.sessionId)}>
                <Copy /> Copy session ID
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={toggleArchive}>
                {row.archived ? <ArchiveRestore /> : <Archive />} {row.archived ? "Unarchive" : "Archive"}
              </DropdownMenuItem>
              <DropdownMenuItem destructive onSelect={() => void remove()}>
                <Trash2 /> Delete session…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </AsyncDropdownMenu>
        </RowActions>
      )}
    </div>
  );
  return (
    <li>
      {manage && !renaming ? (
        <AsyncContextMenu>
          <ContextMenuTrigger asChild>{rowContent}</ContextMenuTrigger>
          <ContextMenuContent className="w-56">
            <ContextMenuItem
              onSelect={() => {
                setTitle(row.title);
                setRenaming(true);
              }}
            >
              <Pencil /> Rename
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void act(() => updateCloudSession(row, { pinned: !row.pinned }))}>
              <Pin /> {row.pinned ? "Unpin" : "Pin"}
            </ContextMenuItem>
            {canFork && (
              <ContextMenuItem onSelect={forkSession}>
                <GitFork /> Fork
              </ContextMenuItem>
            )}
            {runningTabIds.length > 0 && (
              <ContextMenuItem onSelect={stopSession}>
                <Square /> Stop
              </ContextMenuItem>
            )}
            {canToggleUnread && (
              <ContextMenuItem onSelect={toggleUnread}>
                <Check /> {hasUnread ? "Mark as read" : "Mark as unread"}
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => splitSession("horizontal")}>
              <Columns2 /> Open in a split on the right
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => splitSession("vertical")}>
              <Rows2 /> Open in a split below
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => void copyText(row.title)}>
              <Copy /> Copy name
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void copyText(row.sessionId)}>
              <Copy /> Copy session ID
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={toggleArchive}>
              {row.archived ? <ArchiveRestore /> : <Archive />} {row.archived ? "Unarchive" : "Archive"}
            </ContextMenuItem>
            <ContextMenuItem destructive onSelect={() => void remove()}>
              <Trash2 /> Delete session…
            </ContextMenuItem>
          </ContextMenuContent>
        </AsyncContextMenu>
      ) : (
        rowContent
      )}
      {error && <p className="ml-2 text-body text-destructive">{error}</p>}
    </li>
  );
}

// ---- archived workspaces --------------------------------------------------

/**
 * An archived workspace's second line: the archive in progress, why it did
 * not finish (it stays here to retry), or its deletion deadline; and what
 * the final save of its conversations did, when the archive reported it.
 */
export function archivedRowText(item: CloudWorkspaceListItem, now = Date.now()): { line: string; failed: boolean; saved: string | null } {
  const busy = archiving(item);
  const failed = item.workspace.state !== "archived" && !busy && !deletion(item);
  const saved = !busy && item.latestOperation?.action === "archive" ? checkpointText(item.latestOperation.checkpoint) : null;
  const deleting = deletionLine(item);
  const line = deleting
    ? deleting
    : busy
      ? archivingText(item)
      : failed
        ? `The archive did not finish: ${item.latestOperation ? operationFailureText(item.latestOperation) : lifecycleErrorMessage("cloud_workspace_unknown_error")}`
        : archiveLine(item, now);
  // A reason is read whole: it wraps instead of being cut at the sidebar's width.
  return { line, failed: failed || deletion(item) === "failed", saved };
}

/** An organization's archived workspaces, folded away at its end, each with what happens to it and its menu (Unarchive, Delete). */
export function ArchivedWorkspaces({ orgId, nodes, onLifecycle }: { orgId: string; nodes: CloudWorkspaceNode[]; onLifecycle: OnLifecycle }) {
  const [open, toggle] = useFold(`cloud-archived:${orgId}`, false);
  const label = `Archived VMs (${nodes.length})`;
  return (
    <div role="group" aria-label={label} className="mb-1" data-testid="cloud-node-archived">
      <button
        type="button"
        onClick={(event) => {
          if (event.detail > 0) event.currentTarget.blur();
          toggle();
        }}
        aria-expanded={open}
        title="Stopped, and deleted after their deadline"
        className="flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-muted-foreground outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
      >
        <Archive className="size-4 shrink-0 text-faint" />
        <span className="min-w-0 flex-1 truncate text-body">{label}</span>
        <ChevronDown className={cn("size-3 shrink-0 text-faint transition-transform", !open && "-rotate-90")} />
      </button>
      {open && (
        <div className="ml-[15px] border-l border-hairline pl-1.5">
          <p className="px-2 pb-1 pt-0.5 text-support leading-snug text-faint" data-testid="cloud-archived-note">
            Stopped and kept until their deadline, then deleted automatically. Storage keeps billing at the provider until then.
          </p>
          <ul className="flex flex-col gap-px">
            {nodes.map((node) => (
              <ArchivedWorkspaceRow key={node.key} node={node} onLifecycle={onLifecycle} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function ArchivedWorkspaceRow({ node, onLifecycle }: { node: CloudWorkspaceNode; onLifecycle: OnLifecycle }) {
  const store = useSessionStore();
  const { item, key } = node;
  const { workspace } = item;
  const [error, run] = useRowError();
  const menu = useRowMenu();
  const state = deriveCloudActivity(item);
  const selected = store.selectedCloudWorkspace === key;
  const text = archivedRowText(item);
  // Reading is for anyone the workspace is shared with; it connects without waking, and an archived machine is never started by it.
  const readable = workspace.state === "archived" && !deletion(item) && workspace.you?.role !== "none";
  return (
    <li data-testid="cloud-workspace-node" data-workspace={workspace.id}>
      <div
        data-row-selected={selected ? "true" : undefined}
        className={cn(actionRow, "relative flex min-w-0 items-start gap-1 rounded-lg pl-2 pr-1 transition-colors duration-150", selected ? "bg-selected text-foreground" : "hover:bg-surface-hover")}
        title={[describeWorkspace(item), text.line, text.saved].filter(Boolean).join("\n")}
        {...menu.surface}
      >
        <button
          type="button"
          data-row-trigger
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur();
            selectCloudWorkspace(key);
          }}
          aria-current={selected ? "true" : undefined}
          className="flex min-w-0 flex-1 flex-col items-stretch rounded-sm py-1.5 text-left outline-none"
        >
          <span className="flex min-w-0 items-center gap-2">
            <RowToneMark tone={state.tone} />
            <span className="min-w-0 flex-1 truncate text-body">{workspaceLabel(workspace)}</span>
            {workspaceOwner(workspace) && <span className={cn("max-w-20 shrink truncate text-support text-faint", yieldsToRowActions)}>{workspaceOwner(workspace)}</span>}
            <span className={cn("shrink-0 text-support text-faint", yieldsToRowActions)} data-testid="cloud-workspace-row-state">
              {state.label}
            </span>
          </span>
          <span className={cn("pl-3.5 text-support text-faint", text.failed ? "whitespace-normal break-words text-destructive" : "truncate")} data-testid="cloud-archive-deadline">
            {text.line}
          </span>
          {text.saved && (
            <span className="truncate pl-3.5 text-support text-faint" data-testid="cloud-archive-saved">
              {text.saved}
            </span>
          )}
        </button>
        <RowActions persistent open={menu.open} className="top-1 bottom-auto h-6">
          <DropdownMenu {...menu.root}>
            <DropdownMenuTrigger asChild {...menu.trigger}>
              <Button variant="ghost" size="icon-xs" aria-label={`Actions for ${workspace.name}`}>
                <EllipsisVertical />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-[17rem]">
              {readable && (
                <DropdownMenuItem onSelect={() => selectCloudWorkspace(key)} title="Read saved agent conversations; nothing is started" data-testid="cloud-read-conversations">
                  <BookOpen /> Read conversations
                </DropdownMenuItem>
              )}
              <WorkspaceActionItems item={item} onLifecycle={onLifecycle} run={run} archived />
            </DropdownMenuContent>
          </DropdownMenu>
        </RowActions>
      </div>
      {error && <p className="ml-6 text-body text-destructive">{error}</p>}
    </li>
  );
}
