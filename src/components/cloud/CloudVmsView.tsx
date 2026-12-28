import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { WorkspaceConnectionState } from "@terminalx/portable/workspace";
import { Cloud, EllipsisVertical, ListFilter, Lock, MessageSquare, Monitor, Pause, Play, Plus, RefreshCw, Settings2, UserPlus, X } from "@/icons";
import { useTick } from "@/components/machines/connectionStatus";
import { resumeProgress, resumeReason } from "@/lib/cloudResuming";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger, MenuItemText,
} from "@/components/ui/menu";
import { Blank, Notice, Page, PageHeader, Row, Rows, StateWord, Toolbar, type Tone } from "@/components/ui/page";
import { OnyxSelect } from "@/components/ui/select";
import { SkeletonRows } from "@/components/ui/SurfaceState";
import type { SettingsTab } from "@/components/settings/SettingsPage";
import { CloudDesktopPane } from "@/components/cloud/CloudDesktopPane";
import { CloudShareDialog } from "@/components/cloud/CloudShareDialog";
import { openNewCloudWorkspace } from "@/components/cloud/NewCloudWorkspaceDialog";
import { GrokBuildAgentsSection } from "@/components/cloud/GrokBuildAgentsSection";
import { WorkspaceActionItems, WorkspaceLifecycleDialog, type LifecycleRequest } from "@/components/cloud/WorkspaceActions";
import { useAccount } from "@/lib/account";
import { useHeldOrder } from "@/lib/heldOrder";
import { organizationName } from "@/lib/organizationName";
import type { CloudWorkspaceListItem, OrganizationSummary } from "@/lib/api";
import { openCloudDesktop, useCloudDesktopAgent } from "@/lib/cloudBrowser";
import {
  blankIdentity,
  catalogErrorText,
  defaultOrgId,
  lastActivity,
  liveCloudOrgIds,
  refreshCloudCatalog,
  refreshCloudFeed,
  repositoryOf,
  resumeCloudWorkspace,
  useCloudCatalog,
  usesCatalogFeed,
  type CreateMemoryEntry,
} from "@/lib/cloudCatalog";
import { workspaceAuthority } from "@/lib/cloudCollab";
import {
  reconnectCloudWorkspace,
  retainCloudConnection,
  subscribeCloudConnections,
  useCloudConnection,
  type CloudLease,
} from "@/lib/cloudConnections";
import { useCloudDashboard, type CloudDashboardSession } from "@/lib/cloudDashboard";
import { archiving, deletion, isArchived, lifecycleErrorMessage, machineRunning, machineStarting, resuming as workspaceResuming } from "@/lib/cloudLifecycle";
import { cloudProviderLabel, learnCloudProviders, useCloudProviderDescriptors } from "@/lib/cloudProviders";
import { resolveCloudAttention } from "@/lib/cloudAttention";
import { deriveCloudActivity, type ActivityInput, type CloudActivity, type RowTone } from "@/lib/cloudRowState";
import { CloudWorkspaceAttention } from "./CloudWorkspaceAttention";
import { COMPUTE_QUOTA_EXCEEDED_CODE, ComputeQuotaBanner } from "./ComputeQuotaBanner";
import { openCloudSetup, type CloudSetupTarget } from "@/lib/cloudSetupFlow";
import { errorCode } from "@/lib/cloudTerminals";
import { workspaceLabel, workspaceOwner, workspaceWebUrl } from "@/lib/cloudWorkspaceLinks";
import { hasEscapeOverlay } from "@/lib/hotkeys";
import { setPrefs } from "@/lib/prefs";
import { showPanelTab } from "@/lib/panelTab";
import { selectCloudSession, selectCloudWorkspace, startCloudSessionIn } from "@/lib/sessions";
import { selectSessionTab } from "@/lib/terminal";
import { relativeTime } from "@/lib/time";
import { cloudProjectKey, cloudWorkspaceKey } from "@/types/target";

type VmFilter = "all" | "running" | "starting" | "shared" | "suspended";

const NOT_CONNECTED: WorkspaceConnectionState = { state: "idle" };

/** With more VMs than this a list is searched rather than read: the search and the filter appear. */
const READABLE = 8;

/** Next to the row there is room for one control when the page is narrow; its menu holds these as well. */
const WIDE_ONLY = "@max-[600px]/page:hidden";

const STATE_TONE: Record<RowTone, Tone> = {
  ready: "done",
  idle: "done",
  done: "done",
  working: "working",
  changing: "working",
  "needs-you": "attention",
  attention: "failed",
  stopped: "neutral",
  archived: "neutral",
};

const FILTER_LABEL: Record<VmFilter, string> = {
  all: "All",
  running: "Running",
  starting: "Starting",
  shared: "Shared with me",
  suspended: "Stopped",
};

function isSharedWorkspace(item: CloudWorkspaceListItem): boolean {
  return item.workspace.accessMode === "organization" || (item.workspace.sharedWith ?? 0) > 0;
}

function isSharedWithMe(item: CloudWorkspaceListItem, viewerUserId: string | undefined): boolean {
  const { workspace } = item;
  if (workspace.you?.role === "none") return false;
  if (viewerUserId && workspace.createdBy) {
    return workspace.createdBy !== viewerUserId;
  }
  if (workspace.you?.role === "driver" || workspace.you?.role === "viewer") return true;
  return workspace.accessMode === "organization" && (workspace.sharedWith ?? 0) > 0;
}

function isSuspendedVm(item: CloudWorkspaceListItem): boolean {
  return item.workspace.state === "suspended" && !workspaceResuming(item) && deletion(item) !== "running" && !archiving(item);
}

function primaryRepositoryLabel(
  item: CloudWorkspaceListItem,
  createMemory: Record<string, CreateMemoryEntry>,
): string | null {
  const listed = item.workspace.repositories;
  if (Array.isArray(listed) && listed.length > 0) {
    const primary = listed.find((repo) => repo.primary) ?? listed[0];
    const label = primary?.fullName?.trim() || primary?.identity?.trim();
    if (label) return label;
  }
  const repo = repositoryOf(item, createMemory);
  if (!repo) return null;
  return repo.fullName || repo.identity.split("/").slice(1).join("/") || repo.identity;
}

function latestActiveSession(sessions: readonly CloudDashboardSession[]): CloudDashboardSession | null {
  if (!sessions.length) return null;
  const sorted = [...sessions].sort((a, b) => {
    const bt = Date.parse(b.lastMessageAt || b.modified || b.created) || 0;
    const at = Date.parse(a.lastMessageAt || a.modified || a.created) || 0;
    return bt - at || a.key.localeCompare(b.key);
  });
  return sorted[0] ?? null;
}

/** One VM among every organization's. */
const vmKey = (item: CloudWorkspaceListItem) => `${item.workspace.orgId}:${item.workspace.id}`;

/** The chat that waits for this person's answer, else the one used last. */
function chatToOpen(sessions: readonly CloudDashboardSession[]): CloudDashboardSession | null {
  return latestActiveSession(sessions.filter((session) => session.tabs.some((tab) => tab.status === "waiting"))) ?? latestActiveSession(sessions);
}

function openVmChat(
  item: CloudWorkspaceListItem,
  sessions: readonly CloudDashboardSession[],
  createMemory: Record<string, CreateMemoryEntry>,
): void {
  const chat = chatToOpen(sessions);
  if (chat) {
    const waiting = chat.tabs.find((tab) => tab.status === "waiting");
    if (waiting) selectSessionTab(chat.key, { kind: "agent", id: waiting.tabId });
    selectCloudSession(chat.key);
    return;
  }
  // A new session never goes to one that needs attention: the form would create another workspace instead.
  if (resolveCloudAttention(item)) {
    selectCloudWorkspace(cloudWorkspaceKey(item.workspace.orgId, item.workspace.id));
    return;
  }
  const repo = repositoryOf(item, createMemory);
  startCloudSessionIn(cloudProjectKey(item.workspace.orgId, repo?.identity ?? blankIdentity(item.workspace.name)));
}

function openVmChatWithDesktop(
  item: CloudWorkspaceListItem,
  sessions: readonly CloudDashboardSession[],
  createMemory: Record<string, CreateMemoryEntry>,
): void {
  openVmChat(item, sessions, createMemory);
  setPrefs({ panelOpen: true });
  showPanelTab("computer");
  openCloudDesktop({ sideBySide: true });
}

/**
 * Where cloud work can run, and whether it is up. A row opens the chat of its VM; the desktop, the schedules and the
 * rest of what a VM can do are in the row's menu.
 */
export function CloudVmsView({ onOpenSettings }: { onOpenSettings?: (tab?: SettingsTab) => void } = {}) {
  const { status: accountStatus } = useAccount();
  const catalog = useCloudCatalog();
  const dashboardSessions = useCloudDashboard();
  // Subscribe to cloud provider descriptors so provider names update when loaded.
  useCloudProviderDescriptors();

  const signedIn = accountStatus.state === "signed-in";
  const organizations = useMemo<OrganizationSummary[]>(
    () => (signedIn ? (accountStatus.organizations ?? []) : []),
    [signedIn, accountStatus],
  );
  const orgById = useMemo(
    () => new Map(organizations.map((org) => [org.id, org])),
    [organizations],
  );
  const activeOrgId = defaultOrgId(accountStatus);

  const [orgScope, setOrgScope] = useState<string>("all");
  const effectiveOrgScope = orgScope === "all" || orgById.has(orgScope) ? orgScope : "all";
  const selectedOrg = effectiveOrgScope === "all" ? null : (orgById.get(effectiveOrgScope) ?? null);

  const [filter, setFilter] = useState<VmFilter>("all");
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wakingId, setWakingId] = useState<string | null>(null);
  const [wakeError, setWakeError] = useState<{ workspaceId: string; message: string } | null>(null);
  const [desktopTarget, setDesktopTarget] = useState<{ orgId: string; workspaceId: string } | null>(null);
  const [shareItem, setShareItem] = useState<CloudWorkspaceListItem | null>(null);
  const [lifecycleRequest, setLifecycleRequest] = useState<LifecycleRequest | null>(null);

  const liveOrgIds = useMemo(() => liveCloudOrgIds(accountStatus), [accountStatus]);
  const cloudEnabledOrgs = useMemo(
    () => organizations.filter((org) => org.cloud?.enabled === true),
    [organizations],
  );
  const computeReady = signedIn && (selectedOrg ? selectedOrg.cloud?.enabled === true : cloudEnabledOrgs.length > 0);

  const setupTarget = useMemo<CloudSetupTarget>(() => {
    if (!signedIn) return { kind: "create" };
    if (selectedOrg && selectedOrg.cloud?.enabled !== true) {
      return { kind: "resume", organizationId: selectedOrg.id };
    }
    const activeOrg = activeOrgId ? orgById.get(activeOrgId) : null;
    if (activeOrg && activeOrg.cloud?.enabled !== true) {
      return { kind: "resume", organizationId: activeOrg.id };
    }
    const unreadyOrg = organizations.find((org) => org.cloud?.enabled !== true);
    if (unreadyOrg && cloudEnabledOrgs.length === 0) {
      return { kind: "resume", organizationId: unreadyOrg.id };
    }
    return { kind: "create" };
  }, [signedIn, selectedOrg, activeOrgId, orgById, organizations, cloudEnabledOrgs.length]);

  // All non-archived VMs across the selected org scope.
  const scopedVms = useMemo(() => {
    const items: CloudWorkspaceListItem[] = [];
    const orgEntries =
      effectiveOrgScope !== "all"
        ? (catalog.orgs[effectiveOrgScope] ? [catalog.orgs[effectiveOrgScope]] : [])
        : Object.values(catalog.orgs);
    for (const orgCatalog of orgEntries) {
      if (!orgCatalog) continue;
      for (const item of orgCatalog.workspaces) {
        if (isArchived(item.workspace) || item.workspace.state === "destroyed" || item.workspace.deletedAt) continue;
        items.push(item);
      }
    }
    return items.sort((a, b) => {
      const runningDiff = Number(machineRunning(b)) - Number(machineRunning(a));
      if (runningDiff !== 0) return runningDiff;
      const startingDiff = Number(machineStarting(b)) - Number(machineStarting(a));
      if (startingDiff !== 0) return startingDiff;
      return lastActivity(b.workspace) - lastActivity(a.workspace) || a.workspace.name.localeCompare(b.workspace.name);
    });
  }, [catalog.orgs, effectiveOrgScope]);

  // Group dashboard sessions by `${orgId}:${workspaceId}` for fast card lookup and live counts.
  const sessionsByWorkspace = useMemo(() => {
    const map = new Map<string, CloudDashboardSession[]>();
    for (const session of dashboardSessions) {
      const key = `${session.orgId}:${session.workspaceId}`;
      const list = map.get(key);
      if (list) list.push(session);
      else map.set(key, [session]);
    }
    return map;
  }, [dashboardSessions]);

  const counts = useMemo(() => {
    let running = 0;
    let starting = 0;
    let suspended = 0;
    let sharedWithMe = 0;
    for (const item of scopedVms) {
      // Starting first: a resume that is not over yet can already read ready.
      if (machineStarting(item)) starting++;
      else if (machineRunning(item)) running++;
      else if (isSuspendedVm(item)) suspended++;
      if (isSharedWithMe(item, catalog.viewerUserId)) sharedWithMe++;
    }
    return { all: scopedVms.length, running, starting, shared: sharedWithMe, suspended } satisfies Record<VmFilter, number>;
  }, [scopedVms, catalog.viewerUserId]);

  const narrowed = filter !== "all" || query.trim() !== "";
  // Still there while it narrows, so that what someone chose can be taken off again.
  const showToolbar = scopedVms.length > READABLE || narrowed;

  const filteredVms = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    return scopedVms.filter((item) => {
      if (filter === "running" && (!machineRunning(item) || machineStarting(item))) return false;
      if (filter === "starting" && !machineStarting(item)) return false;
      if (filter === "shared" && !isSharedWithMe(item, catalog.viewerUserId)) return false;
      if (filter === "suspended" && !isSuspendedVm(item)) return false;
      if (!trimmed) return true;
      const repo = primaryRepositoryLabel(item, catalog.createMemory) ?? "";
      const branch = item.workspace.launch?.workBranch ?? "";
      const owner = workspaceOwner(item.workspace) ?? "";
      const org = orgById.get(item.workspace.orgId);
      const orgName = org ? organizationName(org) : "";
      const provider = cloudProviderLabel(item.workspace.provider);
      return [item.workspace.name, workspaceLabel(item.workspace), repo, branch, owner, orgName, provider]
        .some((value) => value.toLowerCase().includes(trimmed));
    });
  }, [scopedVms, filter, query, catalog.viewerUserId, catalog.createMemory, orgById]);
  // A VM that starts or stops sorts elsewhere: never while someone is about to press a card's button.
  const { ordered: shownVms, list: vmList } = useHeldOrder(filteredVms, vmKey);

  // Ensure provider descriptors are learned for all visible VMs so labels resolve cleanly.
  useEffect(() => {
    if (scopedVms.length > 0) learnCloudProviders(scopedVms.map((item) => item.workspace.provider));
  }, [scopedVms]);

  const activeDesktopItem = useMemo(() => {
    if (!desktopTarget) return null;
    const orgCatalog = catalog.orgs[desktopTarget.orgId];
    const found = orgCatalog?.workspaces.find((item) => item.workspace.id === desktopTarget.workspaceId) ?? null;
    if (!found || isArchived(found.workspace) || found.workspace.state === "destroyed" || found.workspace.deletedAt) return null;
    return found;
  }, [desktopTarget, catalog.orgs]);

  useEffect(() => {
    if (desktopTarget && !activeDesktopItem) setDesktopTarget(null);
  }, [desktopTarget, activeDesktopItem]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      if (usesCatalogFeed()) {
        await refreshCloudFeed();
      } else {
        const targets = effectiveOrgScope !== "all"
          ? [effectiveOrgScope]
          : liveOrgIds.length > 0
            ? liveOrgIds
            : [activeOrgId];
        await Promise.all(targets.map((orgId) => refreshCloudCatalog(orgId ?? null)));
      }
    } catch (cause) {
      setError(lifecycleErrorMessage(errorCode(cause)));
    } finally {
      setRefreshing(false);
    }
  }, [effectiveOrgScope, liveOrgIds, activeOrgId]);

  const handlePrimaryNewVm = useCallback(() => {
    if (signedIn && computeReady) {
      if (selectedOrg) openNewCloudWorkspace(true, { organizationId: selectedOrg.id });
      else openNewCloudWorkspace(true);
      return;
    }
    openCloudSetup(setupTarget);
  }, [signedIn, computeReady, selectedOrg, setupTarget]);

  /** The start refused because its organization is out of included compute. */
  const [outOfCompute, setOutOfCompute] = useState<{ orgId: string; name: string } | null>(null);

  /** What the page says when a VM's action was refused: its organization is out of compute, or what went wrong. */
  const refuse = useCallback((item: CloudWorkspaceListItem, cause: unknown): string => {
    const code = errorCode(cause);
    const message = lifecycleErrorMessage(code);
    if (code === COMPUTE_QUOTA_EXCEEDED_CODE) setOutOfCompute({ orgId: item.workspace.orgId, name: workspaceLabel(item.workspace) });
    else setError(message);
    return message;
  }, []);

  const handleWake = useCallback(async (item: CloudWorkspaceListItem) => {
    setError(null);
    setWakeError((current) => (current?.workspaceId === item.workspace.id ? null : current));
    setOutOfCompute(null);
    setWakingId(item.workspace.id);
    try {
      await resumeCloudWorkspace(item);
    } catch (cause) {
      const message = refuse(item, cause);
      setWakeError({ workspaceId: item.workspace.id, message });
    } finally {
      setWakingId((current) => (current === item.workspace.id ? null : current));
    }
  }, [refuse]);

  const runAction = useCallback((item: CloudWorkspaceListItem, work: () => Promise<void>) => {
    setError(null);
    setOutOfCompute(null);
    void work().catch((cause: unknown) => refuse(item, cause));
  }, [refuse]);

  const handleOpenDesktop = useCallback((item: CloudWorkspaceListItem) => {
    setError(null);
    setWakeError((current) => (current?.workspaceId === item.workspace.id ? null : current));
    if (isSuspendedVm(item)) {
      if (!workspaceAuthority(item.workspace).lifecycle) return;
      void handleWake(item);
    }
    setDesktopTarget({ orgId: item.workspace.orgId, workspaceId: item.workspace.id });
  }, [handleWake]);

  // Close the inline desktop drawer on Escape unless another overlay owns Escape.
  useEffect(() => {
    if (!desktopTarget) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || hasEscapeOverlay(document.querySelector('[data-testid="cloud-vm-desktop-drawer"]'))) return;
      setDesktopTarget(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [desktopTarget]);

  const filterChoices = (Object.keys(FILTER_LABEL) as VmFilter[]).filter((id) => id === "all" || id === filter || counts[id] > 0);

  const scopedOrgs = effectiveOrgScope === "all" ? Object.values(catalog.orgs) : [catalog.orgs[effectiveOrgScope]];
  const unreachable = signedIn ? scopedOrgs.filter((org) => org?.error && orgById.has(org.orgId)) : [];
  const loading = signedIn && scopedVms.length === 0
    && (!catalog.loaded || scopedOrgs.some((org) => org && org.fetchedAt === null && !org.error));
  const populated = signedIn && scopedVms.length > 0;

  const shareOrgSlug = shareItem ? orgById.get(shareItem.workspace.orgId)?.slug : undefined;

  const summary = [
    counts.running > 0 && `${counts.running} running`,
    counts.starting > 0 && `${counts.starting} starting`,
    counts.suspended > 0 && `${counts.suspended} stopped`,
  ].filter(Boolean).join(", ");

  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-testid="cloud-vms-view">
      <Page>
        <PageHeader
          title="Cloud VMs"
          lead={populated
            ? <span data-testid="cloud-vms-summary">Computers in the cloud your agents work on. {summary && `${summary}.`}</span>
            : "Computers in the cloud your agents work on, with a desktop you can watch and share."}
          actions={signedIn && <>
            {organizations.length > 1 && (
              <OnyxSelect
                aria-label="Organization scope"
                data-testid="cloud-vms-org-scope"
                variant="compact"
                value={effectiveOrgScope}
                onValueChange={(next) => setOrgScope(next)}
                className="h-8 max-w-52 px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                options={[
                  { value: "all", label: "All organizations" },
                  ...organizations.map((org) => ({ value: org.id, label: organizationName(org) })),
                ]}
              />
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="More for cloud VMs" busy={refreshing} data-testid="cloud-vms-more"><EllipsisVertical /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={refreshing} onSelect={() => void handleRefresh()} data-testid="cloud-vms-refresh"><RefreshCw /> Refresh</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => openCloudSetup(setupTarget)} data-testid="cloud-vms-setup-compute"><Settings2 /> Set up compute…</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {populated && (
              <Button variant="accent" onClick={handlePrimaryNewVm} data-testid="cloud-vms-new">
                {computeReady ? <><Plus /> New cloud VM</> : "Set up compute"}
              </Button>
            )}
          </>}
        />

        {(outOfCompute || error || unreachable.length > 0) && (
          <div className="flex flex-col gap-2">
            {outOfCompute && (
              <ComputeQuotaBanner
                organizationId={outOfCompute.orgId}
                message={`${outOfCompute.name} can't start: ${orgById.has(outOfCompute.orgId) ? organizationName(orgById.get(outOfCompute.orgId)!) : "its organization"} has used the TerminalX compute included in this billing period.`}
                onDismiss={() => setOutOfCompute(null)}
              />
            )}
            {error && <div data-testid="cloud-vms-error"><Notice tone="failed" onDismiss={() => setError(null)}>{error}</Notice></div>}
            {!error && unreachable.map((org) => org && (
              <Notice key={org.orgId} tone="attention" title={`${organizationName(orgById.get(org.orgId)!)} could not be updated`}
                action={<Button variant="secondary" size="sm" busy={refreshing} onClick={() => void handleRefresh()}>Try again</Button>}>
                {catalogErrorText(org.error!)}{org.workspaces.length > 0 && " Its VMs are shown as they were."}
              </Notice>
            ))}
          </div>
        )}

        {signedIn && accountStatus.grokBuildCloudAgents === true && (
          <GrokBuildAgentsSection
            organizationId={effectiveOrgScope !== "all" ? effectiveOrgScope : (defaultOrgId(accountStatus) ?? organizations[0]?.id ?? null)}
            enabled
            onOpenComputeSettings={onOpenSettings ? () => onOpenSettings("organizations") : undefined}
          />
        )}

        {!signedIn ? (
          <Blank
            icon={Cloud}
            title="A computer for your agents that stays on"
            data-testid="cloud-vms-signed-out"
            action={<Button variant="accent" data-testid="cloud-vms-sign-in" onClick={() => {
              if (onOpenSettings) onOpenSettings("account");
              else openCloudSetup({ kind: "create" });
            }}>Sign in</Button>}
            secondary={<Button variant="ghost" data-testid="cloud-vms-setup-from-empty" onClick={() => openCloudSetup({ kind: "create" })}>Set up cloud VMs</Button>}
          >
            Agents keep working on a cloud VM while this computer is closed. You can watch its desktop, and work in the same session with your team.
          </Blank>
        ) : loading ? (
          <div role="status" aria-label="Loading your cloud VMs" data-testid="cloud-vms-loading"><SkeletonRows rows={3} /></div>
        ) : !populated ? (
          <Blank
            icon={Cloud}
            title={selectedOrg ? `No cloud VMs in ${organizationName(selectedOrg)}` : "No cloud VMs yet"}
            data-testid="cloud-vms-empty"
            action={<Button variant="accent" onClick={handlePrimaryNewVm} data-testid="cloud-vms-empty-primary">
              {computeReady ? <><Plus /> New cloud VM</> : "Set up cloud VMs"}
            </Button>}
          >
            {computeReady
              ? "Start one with a repository and a first task. The agent keeps working while this computer is closed."
              : "First choose where the machines run and which repositories they may use. It takes a few minutes, once."}
          </Blank>
        ) : (
          <div className="flex flex-col gap-4">
            {showToolbar && (
              <Toolbar
                search={query}
                onSearch={setQuery}
                placeholder="Name, repository, branch or person"
                searchLabel="Search cloud VMs"
                filters={filter === "all" ? [] : [{ id: filter, label: FILTER_LABEL[filter], onRemove: () => setFilter("all") }]}
              >
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="secondary" data-testid="cloud-vms-filters"><ListFilter /> Filter</Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuRadioGroup value={filter} onValueChange={(next) => setFilter(next as VmFilter)}>
                      {filterChoices.map((id) => (
                        <DropdownMenuRadioItem key={id} value={id} data-testid={`cloud-vms-filter-${id}`}>
                          {FILTER_LABEL[id]}<span className="text-faint tabular-nums">{counts[id]}</span>
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              </Toolbar>
            )}

            {filteredVms.length === 0 ? (
              <Blank title="No cloud VM matches" data-testid="cloud-vms-filter-empty" action={<Button variant="secondary" onClick={() => { setFilter("all"); setQuery(""); }}>Show all</Button>} />
            ) : (
              <div data-testid="cloud-vms-list" {...vmList}>
                <Rows label="Cloud VMs">
                  {shownVms.map((item) => {
                    const key = vmKey(item);
                    const wsSessions = sessionsByWorkspace.get(key) ?? [];
                    const org = orgById.get(item.workspace.orgId);
                    return (
                      <CloudVmRow
                        key={key}
                        item={item}
                        mine={!!catalog.viewerUserId && item.workspace.createdBy === catalog.viewerUserId}
                        orgName={org && organizations.length > 1 && !selectedOrg ? organizationName(org) : null}
                        repo={primaryRepositoryLabel(item, catalog.createMemory)}
                        sessions={wsSessions}
                        waking={wakingId === item.workspace.id}
                        desktopOpen={desktopTarget?.orgId === item.workspace.orgId && desktopTarget?.workspaceId === item.workspace.id}
                        onOpenChat={() => openVmChat(item, wsSessions, catalog.createMemory)}
                        onOpenDesktop={() => handleOpenDesktop(item)}
                        onShare={() => setShareItem(item)}
                        onWake={() => void handleWake(item)}
                        onLifecycle={setLifecycleRequest}
                        run={(work) => runAction(item, work)}
                      />
                    );
                  })}
                </Rows>
              </div>
            )}
          </div>
        )}
      </Page>

      {activeDesktopItem && (
        <CloudVmDesktopDrawer
          key={`${activeDesktopItem.workspace.orgId}:${activeDesktopItem.workspace.id}`}
          item={activeDesktopItem}
          sessions={sessionsByWorkspace.get(`${activeDesktopItem.workspace.orgId}:${activeDesktopItem.workspace.id}`) ?? []}
          waking={wakingId === activeDesktopItem.workspace.id}
          wakeError={wakeError?.workspaceId === activeDesktopItem.workspace.id ? wakeError.message : null}
          onRetryWake={() => void handleWake(activeDesktopItem)}
          onShare={() => setShareItem(activeDesktopItem)}
          onLifecycle={setLifecycleRequest}
          run={(work) => runAction(activeDesktopItem, work)}
          onClose={() => {
            setWakeError((current) => (current?.workspaceId === activeDesktopItem.workspace.id ? null : current));
            setDesktopTarget(null);
          }}
          onOpenSideBySide={() => {
            const targetSessions =
              sessionsByWorkspace.get(`${activeDesktopItem.workspace.orgId}:${activeDesktopItem.workspace.id}`) ?? [];
            setDesktopTarget(null);
            openVmChatWithDesktop(activeDesktopItem, targetSessions, catalog.createMemory);
          }}
        />
      )}

      {shareItem && (
        <CloudShareDialog
          key={`${shareItem.workspace.orgId}:${shareItem.workspace.id}`}
          orgId={shareItem.workspace.orgId}
          workspaceId={shareItem.workspace.id}
          name={shareItem.workspace.name}
          webUrl={workspaceWebUrl(shareItem.workspace, shareOrgSlug)}
          accessMode={shareItem.workspace.accessMode}
          createdBy={shareItem.workspace.createdBy ?? null}
          canManage={workspaceAuthority(shareItem.workspace).manageShares}
          onClose={() => setShareItem(null)}
        />
      )}

      {lifecycleRequest && (
        <WorkspaceLifecycleDialog
          request={lifecycleRequest}
          onClose={() => setLifecycleRequest(null)}
        />
      )}
    </div>
  );
}

interface VmActionProps {
  onShare: () => void;
  onLifecycle: (request: LifecycleRequest) => void;
  run: (work: () => Promise<void>) => void;
}

function CloudVmRow({ item, mine, orgName, repo, sessions, waking, desktopOpen, onOpenChat, onOpenDesktop, onShare, onWake, onLifecycle, run }: VmActionProps & {
  item: CloudWorkspaceListItem;
  mine: boolean;
  /** Said only where VMs of several organizations are listed together. */
  orgName: string | null;
  repo: string | null;
  sessions: readonly CloudDashboardSession[];
  waking: boolean;
  desktopOpen: boolean;
  onOpenChat: () => void;
  onOpenDesktop: () => void;
  onWake: () => void;
}) {
  const { workspace } = item;
  const connection = useCloudConnection(cloudWorkspaceKey(workspace.orgId, workspace.id));
  const input: ActivityInput = {
    connection: connection.refs > 0 || connection.state !== "idle" ? connection.state : null,
    tabs: sessions.flatMap((session) =>
      session.tabs.map((tab) => ({
        status: tab.status === "waiting" ? "waiting" : tab.status === "in_progress" ? "in_progress" : tab.status === "completed" ? "completed" : "idle",
        unread: tab.status === "completed",
      })),
    ),
  };
  const activity = deriveCloudActivity(item, input);

  const running = machineRunning(item);
  const suspended = isSuspendedVm(item);
  const changing = activity.tone === "changing" || waking;
  const authority = workspaceAuthority(workspace);
  const noAccess = workspace.you?.role === "none";
  const owner = mine ? "You" : workspaceOwner(workspace);
  const shared = isSharedWorkspace(item);
  const lastAt = lastActivity(workspace);
  const facts = noAccess
    ? [owner ? `Private to ${owner}. Ask them to share it.` : "Private. Ask its owner to share it."]
    : [owner, shared ? (orgName ? `shared in ${orgName}` : "shared") : orgName, repo, workspace.launch?.workBranch].filter(Boolean);
  const note = facts.join(" · ");

  const wakeRefused = suspended && !authority.lifecycle;
  const desktopEnabled = !changing && (running || (suspended && authority.lifecycle));

  return (
    <Row
      data-testid="cloud-vm-card"
      data-workspace={workspace.id}
      data-state={workspace.state}
      lead={noAccess ? <Lock aria-hidden /> : <Cloud aria-hidden />}
      title={<span data-testid="cloud-vm-open-chat">{workspace.name}{workspace.number ? <span className="ms-2 text-xs font-normal text-faint tabular-nums">#{workspace.number}</span> : null}</span>}
      openLabel={`Open ${workspaceLabel(workspace)}`}
      onOpen={noAccess ? undefined : onOpenChat}
      note={<span data-testid="cloud-vm-meta" title={note}>{note.charAt(0).toUpperCase() + note.slice(1)}</span>}
      state={<div className="relative flex w-32 items-center">
        {!noAccess && (
          <div className="tx-row-actions tx-vm-actions absolute inset-y-0 end-full z-10 [--row-actions-end:100%] me-2 flex items-center gap-1 ps-2">
        <Button variant="ghost" size="sm" className={WIDE_ONLY} aria-label={`Share ${workspace.name}`} onClick={onShare} data-testid="cloud-vm-share"><UserPlus /> Share</Button>
        {suspended && authority.lifecycle && (
          <Button variant="ghost" size="sm" className={`min-w-20 ${WIDE_ONLY}`} busy={waking} disabled={changing && !waking} aria-label={`Wake ${workspace.name}`} onClick={onWake} data-testid="cloud-vm-wake"><Play /> Wake</Button>
        )}
        {running && authority.lifecycle && (
          <Button variant="ghost" size="sm" className={`min-w-20 ${WIDE_ONLY}`} disabled={changing} aria-label={`Stop ${workspace.name}`} onClick={() => onLifecycle({ item, action: "stop" })} data-testid="cloud-vm-stop"><Pause /> Stop</Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={`More for ${workspace.name}`} data-testid="cloud-vm-more"><EllipsisVertical /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-w-72">
            <DropdownMenuLabel>
              {cloudProviderLabel(workspace.provider)}{sessions.length > 0 && ` · ${sessions.length === 1 ? "1 session" : `${sessions.length} sessions`}`}
            </DropdownMenuLabel>
            <DropdownMenuItem disabled={!desktopEnabled} onSelect={onOpenDesktop} data-testid="cloud-vm-desktop">
              <Monitor />
              {wakeRefused
                ? <MenuItemText label="Open desktop" hint="Only its managers can wake a stopped VM." />
                : suspended ? "Wake and open desktop" : "Open desktop"}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <WorkspaceActionItems item={item} onLifecycle={onLifecycle} run={run} />
          </DropdownMenuContent>
        </DropdownMenu>
          </div>
        )}
        <VmState item={item} activity={activity} waking={waking} />
      </div>}
      meta={lastAt > 0 && <span className="inline-block min-w-12 text-end" title="Last used">{relativeTime(new Date(lastAt).toISOString())}</span>}
      muted={noAccess}
      selected={desktopOpen}
    >
      {activity.tone === "attention" && !noAccess && (
        <div className="ps-5"><CloudWorkspaceAttention item={item} input={input} compact /></div>
      )}
    </Row>
  );
}

function VmState({ item, activity, waking }: { item: CloudWorkspaceListItem; activity: CloudActivity; waking: boolean }) {
  const resuming = activity.label === "Waking";
  const now = useTick(resuming);
  const progress = resuming ? resumeProgress(item, now) : null;
  const changing = waking || activity.tone === "changing";
  const up = activity.tone === "ready" || activity.tone === "idle";
  return (
    <span data-testid="cloud-vm-status-pill" title={progress ? resumeReason(progress) : undefined}>
      <StateWord tone={changing ? "working" : STATE_TONE[activity.tone]} live={changing || activity.tone === "working"}>
        {changing ? (waking ? "Waking" : activity.label) : up ? "Running" : activity.label}
        {progress && <span aria-hidden className="tabular-nums"> · {progress.elapsed}</span>}
      </StateWord>
    </span>
  );
}

/** A VM's desktop, beside the list: watch it here, or go on to its chat with the desktop next to it. */
function CloudVmDesktopDrawer({
  item,
  sessions,
  waking,
  wakeError,
  onRetryWake,
  onClose,
  onOpenSideBySide,
  onShare,
  onLifecycle,
  run,
}: VmActionProps & {
  item: CloudWorkspaceListItem;
  sessions: readonly CloudDashboardSession[];
  waking: boolean;
  wakeError: string | null;
  onRetryWake: () => void;
  onClose: () => void;
  onOpenSideBySide: () => void;
}) {
  const { workspace } = item;
  const orgId = workspace.orgId;
  const workspaceId = workspace.id;
  const wsKey = cloudWorkspaceKey(orgId, workspaceId);

  const [held, setHeld] = useState<CloudLease | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    let lease: CloudLease | null = null;
    setConnectError(null);
    retainCloudConnection({ orgId, workspaceId }, "connect")
      .then((next) => {
        if (!live) {
          next.release();
          return;
        }
        lease = next;
        setHeld(next);
      })
      .catch((cause) => {
        if (live) setConnectError(lifecycleErrorMessage(errorCode(cause)));
      });
    return () => {
      live = false;
      setHeld(null);
      lease?.release();
    };
  }, [orgId, workspaceId, attempt]);

  const currentConnection = useSyncExternalStore(
    subscribeCloudConnections,
    () => held?.current() ?? null,
    () => null,
  );
  const connState = useSyncExternalStore<WorkspaceConnectionState>(
    subscribeCloudConnections,
    () => held?.state() ?? NOT_CONNECTED,
    () => NOT_CONNECTED,
  );

  const keptConnection = useRef(currentConnection);
  if (!held) keptConnection.current = null;
  else if (currentConnection) keptConnection.current = currentConnection;
  const activeConnection = currentConnection ?? (held && !held.ended() ? keptConnection.current : null);
  const client = activeConnection?.client ?? null;

  const desktopAgent = useCloudDesktopAgent(client, wsKey);
  const role = workspace.you?.role;
  const canControl = role ? role === "manager" || role === "driver" : workspace.authority !== "participate";
  const asleep = isSuspendedVm(item);

  const handleReconnect = useCallback(() => {
    setConnectError(null);
    if (held) {
      reconnectCloudWorkspace({ orgId, workspaceId });
    } else {
      setAttempt((value) => value + 1);
    }
  }, [held, orgId, workspaceId]);

  const up = connState.state === "connected" && !asleep && !wakeError;
  const rising = !up && (waking || workspaceResuming(item));
  const stopped = asleep && !rising && !wakeError;
  // An earlier connection's error says nothing of a machine that is stopped or on its way up.
  const displayError = asleep && wakeError ? wakeError : rising || stopped ? null : connectError;
  const statusText = up ? "Connected"
    : rising ? "Waking"
    : stopped ? "Stopped"
    : asleep ? "Could not wake"
    : connectError ? "Could not connect"
    : "Connecting";
  const sheet = useRef<HTMLElement | null>(null);
  // The keyboard goes to the sheet that opened, and back to the row it came from.
  useEffect(() => {
    const from = document.activeElement;
    sheet.current?.focus();
    return () => { if (from instanceof HTMLElement && from.isConnected) from.focus(); };
  }, []);

  return (
    <>
      <div
        aria-hidden
        onClick={onClose}
        className="fixed inset-0 z-40 animate-overlay-in bg-(--scrim)"
        data-testid="cloud-vm-desktop-backdrop"
      />
      <aside
        ref={sheet}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`Desktop for ${workspaceLabel(workspace)}`}
        className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[860px] animate-sheet-in flex-col border-l border-card-edge bg-popover shadow-elevated outline-none"
        data-testid="cloud-vm-desktop-drawer"
      >
        <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 py-3 ps-5 pe-3">
          <div className="min-w-0 flex-1 basis-40">
            <h2 className="truncate text-base font-semibold tracking-tight text-foreground">{workspace.name}{workspace.number ? <span className="ms-2 text-xs font-normal text-faint tabular-nums">#{workspace.number}</span> : null}</h2>
            <span data-testid="cloud-vm-desktop-status">
              <StateWord tone={up ? "done" : displayError ? "failed" : stopped ? "neutral" : "working"} live={!up && !displayError && !stopped}>{statusText}</StateWord>
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button variant="ghost" size="sm" onClick={onShare} data-testid="cloud-vm-desktop-share"><UserPlus /> Share</Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label={`More for ${workspace.name}`} data-testid="cloud-vm-desktop-more"><EllipsisVertical /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-w-72">
                <WorkspaceActionItems item={item} onLifecycle={onLifecycle} run={run} />
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              variant="accent"
              size="sm"
              className="ms-1"
              onClick={onOpenSideBySide}
              data-testid="cloud-vm-open-side-by-side"
              title={sessions.length > 0 ? "Open the latest session with this desktop beside it" : "Start a session with this desktop beside it"}
            >
              <MessageSquare /> Open chat beside it
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="Close desktop" onClick={onClose} data-testid="cloud-vm-desktop-close"><X /></Button>
          </div>
        </header>

        {displayError && (
          <div className="px-5 pb-3" data-testid="cloud-vm-desktop-error">
            <Notice tone="failed" action={
              <Button variant="secondary" size="sm" busy={waking} onClick={asleep && wakeError ? onRetryWake : handleReconnect}>Try again</Button>
            }>{displayError}</Notice>
          </div>
        )}

        <div className="flex min-h-0 flex-1 flex-col bg-well">
          <ErrorBoundary label="the cloud desktop">
            <CloudDesktopPane
              client={client}
              asleep={asleep}
              control={canControl}
              visible
              agent={desktopAgent?.driving ?? null}
              onReconnect={handleReconnect}
            />
          </ErrorBoundary>
        </div>
      </aside>
    </>
  );
}
