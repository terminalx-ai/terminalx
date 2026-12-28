import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { WorkspaceConnectionState } from "@terminalx/portable/workspace";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";
import {
  ArrowRight,
  CircleAlert,
  Cloud,
  GitBranch,
  Lock,
  MessageSquare,
  Monitor,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  UserPlus,
  Users,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { useTick } from "@/components/machines/connectionStatus";
import { resumeProgress, resumeReason } from "@/lib/cloudResuming";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { Button } from "@/components/ui/button";
import { OnyxSelect } from "@/components/ui/select";
import type { SettingsTab } from "@/components/settings/SettingsPage";
import { CloudDesktopPane } from "@/components/cloud/CloudDesktopPane";
import { CloudShareDialog } from "@/components/cloud/CloudShareDialog";
import { openNewCloudWorkspace } from "@/components/cloud/NewCloudWorkspaceDialog";
import { GrokBuildAgentsSection } from "@/components/cloud/GrokBuildAgentsSection";
import { WorkspaceLifecycleDialog, type LifecycleRequest } from "@/components/cloud/WorkspaceActions";
import { useAccount } from "@/lib/account";
import { useHeldOrder } from "@/lib/heldOrder";
import { organizationName } from "@/lib/organizationName";
import type { CloudWorkspaceListItem, OrganizationSummary } from "@/lib/api";
import { openCloudDesktop, useCloudDesktopAgent } from "@/lib/cloudBrowser";
import {
  blankIdentity,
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
import { cloudProviderIcon, cloudProviderLabel, learnCloudProviders, useCloudProviderDescriptors } from "@/lib/cloudProviders";
import { resolveCloudAttention } from "@/lib/cloudAttention";
import { deriveCloudActivity, type ActivityInput, type CloudActivity, type RowTone } from "@/lib/cloudRowState";
import { CloudWorkspaceAttention } from "./CloudWorkspaceAttention";
import { COMPUTE_QUOTA_EXCEEDED_CODE, ComputeQuotaBanner } from "./ComputeQuotaBanner";
import { openCloudSetup, type CloudSetupTarget } from "@/lib/cloudSetupFlow";
import { errorCode } from "@/lib/cloudTerminals";
import { workspaceLabel, workspaceOwner, workspaceWebUrl } from "@/lib/cloudWorkspaceLinks";
import { cn } from "@/lib/cn";
import { hasEscapeOverlay } from "@/lib/hotkeys";
import { setPrefs } from "@/lib/prefs";
import { showPanelTab } from "@/lib/panelTab";
import { selectCloudSession, selectCloudWorkspace, startCloudSessionIn } from "@/lib/sessions";
import { selectSessionTab } from "@/lib/terminal";
import { relativeTime } from "@/lib/time";
import { cloudProjectKey, cloudWorkspaceKey } from "@/types/target";

type VmFilter = "all" | "running" | "starting" | "shared" | "suspended";

const NOT_CONNECTED: WorkspaceConnectionState = { state: "idle" };

const STATUS_DOT: Record<RowTone, string> = {
  ready: "bg-add",
  idle: "bg-add",
  done: "bg-add",
  working: "bg-add",
  changing: "bg-info",
  "needs-you": "bg-warning",
  attention: "bg-destructive",
  stopped: "bg-faint",
  archived: "bg-faint",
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
 * Cloud VMs Fleet Hub & Live Interactive Desktop Drawer.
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
    let shared = 0;
    let sharedWithMe = 0;
    let activeSessions = 0;
    for (const item of scopedVms) {
      // Starting first: a resume that is not over yet can already read ready.
      if (machineStarting(item)) starting++;
      else if (machineRunning(item)) running++;
      else if (isSuspendedVm(item)) suspended++;
      if (isSharedWorkspace(item)) shared++;
      if (isSharedWithMe(item, catalog.viewerUserId)) sharedWithMe++;
      const wsSessions = sessionsByWorkspace.get(`${item.workspace.orgId}:${item.workspace.id}`) ?? [];
      activeSessions += wsSessions.length;
    }
    return { total: scopedVms.length, running, starting, suspended, shared, sharedWithMe, activeSessions };
  }, [scopedVms, catalog.viewerUserId, sessionsByWorkspace]);

  const showSearch = scopedVms.length > 3;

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

  const handleWake = useCallback(async (item: CloudWorkspaceListItem) => {
    setError(null);
    setWakeError((current) => (current?.workspaceId === item.workspace.id ? null : current));
    setOutOfCompute(null);
    setWakingId(item.workspace.id);
    try {
      await resumeCloudWorkspace(item);
    } catch (cause) {
      const message = lifecycleErrorMessage(errorCode(cause));
      if (errorCode(cause) === COMPUTE_QUOTA_EXCEEDED_CODE) setOutOfCompute({ orgId: item.workspace.orgId, name: workspaceLabel(item.workspace) });
      else setError(message);
      setWakeError({ workspaceId: item.workspace.id, message });
    } finally {
      setWakingId((current) => (current === item.workspace.id ? null : current));
    }
  }, []);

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
      if (event.key !== "Escape" || event.defaultPrevented || hasEscapeOverlay()) return;
      setDesktopTarget(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [desktopTarget]);

  const filterTabs: { id: VmFilter; label: string; count: number }[] = [
    { id: "all", label: "All", count: counts.total },
    { id: "running", label: "Running", count: counts.running },
    { id: "starting", label: "Starting", count: counts.starting },
    { id: "shared", label: "Shared with me", count: counts.sharedWithMe },
    { id: "suspended", label: "Suspended", count: counts.suspended },
  ];

  const shareOrgSlug = shareItem ? orgById.get(shareItem.workspace.orgId)?.slug : undefined;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-testid="cloud-vms-view">
      {/* Calm Header */}
      <header className="shrink-0 border-b border-hairline px-6 py-2.5" data-testid="cloud-vms-header">
        <div className="mx-auto flex min-h-8 w-full max-w-4xl flex-wrap items-center gap-x-3 gap-y-2">
          <div className="flex min-w-[min(100%,15rem)] flex-1 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <h1 className="shrink-0 text-sm font-semibold text-foreground">Cloud VMs</h1>
            <p className="min-w-0 text-xs text-faint">
              Interactive Linux desktops, agents, and multiplayer workspaces
            </p>
          </div>

          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            {signedIn && organizations.length > 0 && (
              <OnyxSelect
                aria-label="Organization scope"
                data-testid="cloud-vms-org-scope"
                variant="compact"
                value={effectiveOrgScope}
                onValueChange={(next) => setOrgScope(next)}
                className="h-7 max-w-44 bg-card px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                options={[
                  { value: "all", label: "All organizations" },
                  ...organizations.map((org) => ({ value: org.id, label: organizationName(org) })),
                ]}
              />
            )}

            <Button
              variant="outline"
              size="sm"
              disabled={!signedIn || refreshing}
              onClick={() => void handleRefresh()}
              data-testid="cloud-vms-refresh"
            >
              {refreshing ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
              Refresh
            </Button>

            <Button
              variant="outline"
              size="sm"
              onClick={() => openCloudSetup(setupTarget)}
              data-testid="cloud-vms-setup-compute"
            >
              <Settings2 />
              Set up compute
            </Button>

            <Button
              variant="accent"
              size="sm"
              onClick={handlePrimaryNewVm}
              data-testid="cloud-vms-new"
            >
              <Plus />
              New Cloud VM
            </Button>
          </div>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin">
        <div className="mx-auto flex w-full max-w-4xl min-w-0 flex-col gap-4 px-6 py-4">
          {outOfCompute && (
            <div className="relative [&>[role=alert]]:pr-10">
              <ComputeQuotaBanner organizationId={outOfCompute.orgId} message={`${outOfCompute.name} can't start: ${orgById.has(outOfCompute.orgId) ? organizationName(orgById.get(outOfCompute.orgId)!) : "its organization"} has used the TerminalX compute included in this billing period.`} />
              <Button variant="ghost" size="icon-xs" className="absolute right-2 top-2" aria-label="Dismiss" onClick={() => setOutOfCompute(null)}>
                <X />
              </Button>
            </div>
          )}
          {error && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2 text-xs text-destructive"
              data-testid="cloud-vms-error"
            >
              <CircleAlert className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1">{error}</span>
              <Button variant="ghost" size="icon-xs" aria-label="Dismiss error" onClick={() => setError(null)}>
                <X />
              </Button>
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
            <SignedOutEmptyState
              onSignIn={() => {
                if (onOpenSettings) onOpenSettings("account");
                else openCloudSetup({ kind: "create" });
              }}
              onSetup={() => openCloudSetup({ kind: "create" })}
            />
          ) : scopedVms.length === 0 ? (
            <ZeroVmsEmptyState
              orgName={selectedOrg ? organizationName(selectedOrg) : null}
              computeReady={computeReady}
              refreshing={refreshing}
              onPrimary={handlePrimaryNewVm}
              onRefresh={() => void handleRefresh()}
            />
          ) : (
            <>
              {/* Calm Status Strip */}
              <div
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-hairline bg-card/60 px-3.5 py-2 text-xs text-muted-foreground"
                data-testid="cloud-vms-status-strip"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-foreground tabular-nums">
                  <span aria-hidden className={cn("size-1.5 rounded-full", counts.running > 0 ? "bg-add" : "bg-faint")} />
                  {counts.running} running
                </span>
                {counts.starting > 0 && (
                  <>
                    <span aria-hidden className="text-hairline-strong">·</span>
                    <span className="inline-flex items-center gap-1.5 text-info tabular-nums">
                      <ProcessingMark tone="current" decorative className="size-3" />
                      {counts.starting} starting
                    </span>
                  </>
                )}
                <span aria-hidden className="text-hairline-strong">·</span>
                <span className="tabular-nums">{counts.suspended} suspended</span>
                <span aria-hidden className="text-hairline-strong">·</span>
                <span className="tabular-nums">{counts.shared} shared</span>
                <span aria-hidden className="text-hairline-strong">·</span>
                <span className="tabular-nums">
                  {counts.activeSessions === 1 ? "1 active session" : `${counts.activeSessions} active sessions`}
                </span>
              </div>

              {/* Filter Tabs + Search Input (when > 3 VMs) */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div
                  role="tablist"
                  aria-label="Filter Cloud VMs"
                  className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-hairline bg-card/50 p-0.5"
                  data-testid="cloud-vms-filters"
                  onKeyDown={(event) => {
                    const currentIndex = filterTabs.findIndex((t) => t.id === filter);
                    let nextIndex = -1;
                    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % filterTabs.length;
                    else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + filterTabs.length) % filterTabs.length;
                    else if (event.key === "Home") nextIndex = 0;
                    else if (event.key === "End") nextIndex = filterTabs.length - 1;
                    if (nextIndex < 0) return;
                    event.preventDefault();
                    const nextTab = filterTabs[nextIndex]!;
                    setFilter(nextTab.id);
                    const tabs = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                    tabs[nextIndex]?.focus();
                  }}
                >
                  {filterTabs.map((tab) => {
                    const active = filter === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        tabIndex={active ? 0 : -1}
                        data-testid={`cloud-vms-filter-${tab.id}`}
                        onClick={() => setFilter(tab.id)}
                        className={cn(
                          "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                          active
                            ? "bg-selected text-foreground shadow-hairline"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <span>{tab.label}</span>
                        <span className="font-mono text-2xs tabular-nums text-faint">{tab.count}</span>
                      </button>
                    );
                  })}
                </div>

                {showSearch && (
                  <label className="relative flex min-w-52 max-w-xs flex-1 items-center">
                    <Search aria-hidden className="pointer-events-none absolute left-2.5 size-3.5 text-faint" />
                    <input
                      type="search"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="Filter VMs, repos, branches…"
                      aria-label="Search Cloud VMs"
                      {...NO_AUTOCORRECT_INPUT_PROPS}
                      data-testid="cloud-vms-search"
                      className="h-8 w-full rounded-lg border border-hairline bg-card pl-8 pr-3 text-xs text-foreground placeholder:text-faint outline-none transition-colors focus:border-hairline-strong focus:ring-2 focus:ring-ring/30"
                    />
                  </label>
                )}
              </div>

              {/* Single-Column Cloud VM Fleet List */}
              {filteredVms.length === 0 ? (
                <div
                  className="flex flex-col items-center justify-center gap-2 rounded-xl border border-hairline bg-card/50 px-6 py-10 text-center"
                  data-testid="cloud-vms-filter-empty"
                >
                  <p className="text-sm font-medium text-foreground">No Cloud VMs match this view</p>
                  <p className="text-xs text-muted-foreground">Try switching filters or clearing your search query.</p>
                  <Button
                    variant="outline"
                    size="xs"
                    className="mt-1"
                    onClick={() => {
                      setFilter("all");
                      setQuery("");
                    }}
                  >
                    Show all VMs
                  </Button>
                </div>
              ) : (
                <div
                  role="list"
                  aria-label="Cloud VMs"
                  className="flex min-w-0 flex-col gap-2"
                  data-testid="cloud-vms-list"
                  {...vmList}
                >
                  {shownVms.map((item) => {
                    const key = vmKey(item);
                    const wsSessions = sessionsByWorkspace.get(key) ?? [];
                    const org = orgById.get(item.workspace.orgId);
                    const orgName = org ? organizationName(org) : null;
                    const repo = primaryRepositoryLabel(item, catalog.createMemory);
                    return (
                      <CloudVmCard
                        key={key}
                        item={item}
                        orgName={orgName}
                        repo={repo}
                        sessions={wsSessions}
                        waking={wakingId === item.workspace.id}
                        desktopOpen={
                          desktopTarget?.orgId === item.workspace.orgId &&
                          desktopTarget?.workspaceId === item.workspace.id
                        }
                        onOpenChat={() => openVmChat(item, wsSessions, catalog.createMemory)}
                        onOpenDesktop={() => handleOpenDesktop(item)}
                        onShare={() => setShareItem(item)}
                        onWake={() => void handleWake(item)}
                        onStop={() => setLifecycleRequest({ item, action: "stop" })}
                      />
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Inline Live Interactive Desktop Drawer */}
      {activeDesktopItem && (
        <CloudVmDesktopDrawer
          key={`${activeDesktopItem.workspace.orgId}:${activeDesktopItem.workspace.id}`}
          item={activeDesktopItem}
          sessions={sessionsByWorkspace.get(`${activeDesktopItem.workspace.orgId}:${activeDesktopItem.workspace.id}`) ?? []}
          waking={wakingId === activeDesktopItem.workspace.id}
          wakeError={wakeError?.workspaceId === activeDesktopItem.workspace.id ? wakeError.message : null}
          onRetryWake={() => void handleWake(activeDesktopItem)}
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

      {/* Direct Multiplayer Share Dialog */}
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

      {/* Workspace Stop / Lifecycle Dialog */}
      {lifecycleRequest && (
        <WorkspaceLifecycleDialog
          request={lifecycleRequest}
          onClose={() => setLifecycleRequest(null)}
        />
      )}
    </div>
  );
}

/** Single-column card for one Cloud VM with live status, metadata, and 1-click actions. */
function CloudVmCard({
  item,
  orgName,
  repo,
  sessions,
  waking,
  desktopOpen,
  onOpenChat,
  onOpenDesktop,
  onShare,
  onWake,
  onStop,
}: {
  item: CloudWorkspaceListItem;
  orgName: string | null;
  repo: string | null;
  sessions: readonly CloudDashboardSession[];
  waking: boolean;
  desktopOpen: boolean;
  onOpenChat: () => void;
  onOpenDesktop: () => void;
  onShare: () => void;
  onWake: () => void;
  onStop: () => void;
}) {
  const { workspace } = item;
  const wsKey = cloudWorkspaceKey(workspace.orgId, workspace.id);
  const connection = useCloudConnection(wsKey);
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

  const ProviderIcon = cloudProviderIcon(workspace.provider);
  const providerName = cloudProviderLabel(workspace.provider);
  const running = machineRunning(item);
  const suspended = isSuspendedVm(item);
  const changing = activity.tone === "changing" || waking;
  const authority = workspaceAuthority(workspace);
  const noAccess = workspace.you?.role === "none";
  const branch = workspace.launch?.workBranch ?? null;
  const owner = workspaceOwner(workspace);
  const shared = isSharedWorkspace(item);
  const lastAt = lastActivity(workspace);

  const desktopEnabled = !noAccess && !changing && (running || (suspended && authority.lifecycle));
  const desktopLabel = suspended ? "Wake & Desktop" : "Desktop";
  const desktopTitle = suspended && !authority.lifecycle ? "Only workspace managers can wake a suspended Cloud VM" : undefined;

  return (
    <article
      role="listitem"
      className={cn(
        "group flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2.5 rounded-xl border bg-card px-4 py-3 transition-colors",
        desktopOpen
          ? "border-accent/50 bg-card"
          : suspended
            ? "border-hairline bg-card/60 hover:border-hairline-strong"
            : activity.tone === "attention"
              ? "border-destructive/35 hover:border-destructive/50"
              : activity.tone === "needs-you"
                ? "border-warning/35 hover:border-warning/50"
                : "border-hairline hover:border-hairline-strong",
      )}
      data-testid="cloud-vm-card"
      data-workspace={workspace.id}
      data-state={workspace.state}
    >
      <div className="flex min-w-[min(100%,15rem)] flex-1 items-start gap-3">
        {/* Cloud VM Icon + Status Dot */}
        <button
          type="button"
          onClick={onOpenChat}
          aria-label={`Open ${workspaceLabel(workspace)}`}
          className="relative mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg border border-hairline bg-well text-muted-foreground transition-colors group-hover:border-hairline-strong group-hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <ProviderIcon className="size-4" />
          {waking || activity.tone === "changing" ? (
            <span
              aria-hidden
              data-testid="cloud-vm-status-dot"
              className="absolute -bottom-1 -right-1 flex size-3.5 items-center justify-center rounded-full bg-card"
            >
              <ProcessingMark state="processing" tone="info" decorative className="size-3" />
            </span>
          ) : (
            <span
              aria-hidden
              data-testid="cloud-vm-status-dot"
              className={cn("absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-card", STATUS_DOT[activity.tone])}
            />
          )}
        </button>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <button
              type="button"
              onClick={onOpenChat}
              className="min-w-0 truncate rounded-sm text-left text-sm font-medium text-foreground group-hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              title={workspaceLabel(workspace)}
            >
              {workspaceLabel(workspace)}
            </button>

            <VmStatusPill item={item} activity={activity} waking={waking} />
          </div>

          {/* Mono metadata line (zero "—" placeholder cells) */}
          <div
            className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono text-2xs text-faint"
            data-testid="cloud-vm-meta"
          >
            <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">
              <Cloud className="size-3 shrink-0" />
              <span className="truncate">{providerName.toLowerCase().includes("cloud") ? providerName : `Cloud · ${providerName}`}</span>
            </span>

            {(repo || branch) && (
              <>
                <span aria-hidden className="text-hairline-strong">·</span>
                <span className="inline-flex min-w-0 items-center gap-1 truncate" title={[repo, branch].filter(Boolean).join(" · ")}>
                  <GitBranch className="size-3 shrink-0" />
                  <span className="truncate">{[repo, branch].filter(Boolean).join(" · ")}</span>
                </span>
              </>
            )}

            <span aria-hidden className="text-hairline-strong">·</span>
            <span className="inline-flex items-center gap-1 truncate">
              {shared ? (
                <>
                  <Users className="size-3 shrink-0" />
                  <span className="truncate">
                    {orgName ? `Shared · ${orgName}` : "Shared"}
                    {owner ? ` · ${owner}` : ""}
                  </span>
                </>
              ) : (
                <>
                  <Lock className="size-3 shrink-0" />
                  <span>Private</span>
                </>
              )}
            </span>

            <span aria-hidden className="text-hairline-strong">·</span>
            <span className="whitespace-nowrap tabular-nums" data-testid="cloud-vm-sessions-count">
              {sessions.length === 1 ? "1 session" : `${sessions.length} sessions`}
            </span>

            {lastAt > 0 && (
              <>
                <span aria-hidden className="text-hairline-strong">·</span>
                <span className="whitespace-nowrap">{relativeTime(new Date(lastAt).toISOString())}</span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Right-side 1-click VM actions */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <Button
          variant="outline"
          size="xs"
          disabled={noAccess}
          onClick={onOpenChat}
          data-testid="cloud-vm-open-chat"
        >
          <MessageSquare />
          Open Chat
        </Button>

        <Button
          variant={desktopOpen ? "default" : "outline"}
          size="xs"
          disabled={!desktopEnabled}
          title={desktopTitle}
          onClick={onOpenDesktop}
          data-testid="cloud-vm-desktop"
        >
          <Monitor />
          {desktopLabel}
        </Button>

        {!noAccess && (
          <Button
            variant="ghost"
            size="xs"
            title={`Share ${workspace.name}`}
            aria-label={`Share ${workspace.name}`}
            onClick={onShare}
            data-testid="cloud-vm-share"
          >
            <UserPlus />
            Share
          </Button>
        )}

        {suspended && (
          <Button
            variant="ghost"
            size="xs"
            disabled={changing || !authority.lifecycle}
            onClick={onWake}
            data-testid="cloud-vm-wake"
          >
            {waking ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />}
            Wake
          </Button>
        )}

        {running && (
          <Button
            variant="ghost"
            size="xs"
            disabled={changing || !authority.lifecycle}
            onClick={onStop}
            data-testid="cloud-vm-stop"
          >
            <Pause />
            Stop
          </Button>
        )}
      </div>

      {/* Under the name, past the icon. */}
      {activity.tone === "attention" && !noAccess && (
        <div className="basis-full pl-10">
          <CloudWorkspaceAttention item={item} input={input} compact />
        </div>
      )}
    </article>
  );
}

function VmStatusPill({ item, activity, waking }: { item: CloudWorkspaceListItem; activity: CloudActivity; waking: boolean }) {
  const resuming = activity.label === "Resuming";
  const now = useTick(resuming);
  const progress = resuming ? resumeProgress(item, now) : null;
  if (waking || activity.tone === "changing") {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full border border-info/30 bg-info/15 px-2 py-0.5 text-2xs font-medium text-info"
        data-testid="cloud-vm-status-pill"
        title={progress ? resumeReason(progress) : undefined}
      >
        <ProcessingMark tone="current" decorative className="size-3 shrink-0" />
        <span>{waking && !progress ? "Waking" : activity.label}{progress && <span aria-hidden className="tabular-nums"> · {progress.elapsed}</span>}</span>
      </span>
    );
  }
  if (activity.tone === "working") {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full border border-info/30 bg-info/15 px-2 py-0.5 text-2xs font-medium text-info"
        data-testid="cloud-vm-status-pill"
      >
        <ProcessingMark tone="current" decorative className="size-3 shrink-0" />
        <span>{activity.label}</span>
      </span>
    );
  }
  if (activity.tone === "needs-you") {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning"
        data-testid="cloud-vm-status-pill"
      >
        <CircleAlert className="size-3 shrink-0" />
        <span>{activity.label}</span>
      </span>
    );
  }
  if (activity.tone === "attention") {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full border border-destructive/30 bg-destructive/15 px-2 py-0.5 text-2xs font-medium text-destructive"
        data-testid="cloud-vm-status-pill"
      >
        <CircleAlert className="size-3 shrink-0" />
        <span>{activity.label}</span>
      </span>
    );
  }
  if (activity.tone === "stopped" || activity.tone === "archived") {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full border border-hairline bg-veil px-2 py-0.5 text-2xs font-medium text-muted-foreground"
        data-testid="cloud-vm-status-pill"
      >
        <span>Suspended</span>
      </span>
    );
  }
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full border border-add/30 bg-add/10 px-2 py-0.5 text-2xs font-medium text-add"
      data-testid="cloud-vm-status-pill"
    >
      <span>{activity.label === "Ready" || activity.label === "Idle" ? "Running" : activity.label}</span>
    </span>
  );
}

/** Inline live interactive Desktop slide-over drawer inside CloudVmsView. */
function CloudVmDesktopDrawer({
  item,
  sessions,
  waking,
  wakeError,
  onRetryWake,
  onClose,
  onOpenSideBySide,
}: {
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

  const displayError = (asleep && wakeError) ? wakeError : connectError;
  const statusText = asleep
    ? wakeError
      ? "Wake failed"
      : "Waking…"
    : connState.state === "connected"
      ? "Connected"
      : connectError
        ? "Connection error"
        : "Connecting…";

  return (
    <>
      <div
        aria-hidden
        onClick={onClose}
        className="fixed inset-0 z-40 bg-background/60 backdrop-blur-[1px]"
        data-testid="cloud-vm-desktop-backdrop"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`Desktop for ${workspaceLabel(workspace)}`}
        className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[780px] flex-col border-l border-hairline bg-background shadow-elevated"
        data-testid="cloud-vm-desktop-drawer"
      >
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-hairline px-4">
          <div className="flex min-w-0 items-center gap-2">
            <Monitor className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate text-sm font-semibold text-foreground">{workspaceLabel(workspace)}</span>
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium",
                connState.state === "connected" && !asleep && !wakeError
                  ? "bg-add/10 text-add"
                  : displayError
                    ? "bg-destructive/15 text-destructive"
                    : "bg-info/15 text-info",
              )}
              data-testid="cloud-vm-desktop-status"
            >
              {statusText}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="outline"
              size="xs"
              onClick={onOpenSideBySide}
              data-testid="cloud-vm-open-side-by-side"
              title={sessions.length > 0 ? "Jump to latest session with Desktop side-by-side" : "Open workspace with Desktop side-by-side"}
            >
              Open Chat + Desktop side-by-side
              <ArrowRight />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Close desktop drawer"
              onClick={onClose}
              data-testid="cloud-vm-desktop-close"
            >
              <X />
            </Button>
          </div>
        </div>

        {displayError && (
          <div
            role="alert"
            className="flex items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
            data-testid="cloud-vm-desktop-error"
          >
            <CircleAlert className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">{displayError}</span>
            <Button variant="outline" size="xs" disabled={waking} onClick={asleep && wakeError ? onRetryWake : handleReconnect}>
              {waking ? <ProcessingMark size="icon" tone="current" decorative /> : null}
              Retry
            </Button>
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

function SignedOutEmptyState({ onSignIn, onSetup }: { onSignIn: () => void; onSetup: () => void }) {
  return (
    <div
      className="mx-auto my-8 flex w-full max-w-lg flex-col items-center rounded-xl border border-hairline bg-card px-6 py-8 text-center"
      data-testid="cloud-vms-signed-out"
    >
      <div className="mb-3 flex size-10 items-center justify-center rounded-xl border border-hairline bg-well text-muted-foreground">
        <Cloud className="size-5" />
      </div>
      <h2 className="text-base font-semibold text-foreground">Cloud VMs with live Linux desktops</h2>
      <p className="mt-1.5 max-w-md text-xs text-muted-foreground">
        Sign in to launch persistent Cloud VMs with an interactive Chrome desktop, coding agents, and multiplayer sessions your team can share.
      </p>
      <div className="mt-4 flex flex-wrap justify-center gap-2 text-2xs text-muted-foreground">
        <span className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well px-2.5 py-1">
          <Monitor className="size-3" /> Live interactive desktop
        </span>
        <span className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well px-2.5 py-1">
          <MessageSquare className="size-3" /> Same agent chat UX
        </span>
        <span className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well px-2.5 py-1">
          <Users className="size-3" /> Multiplayer sharing
        </span>
      </div>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
        <Button variant="accent" size="sm" onClick={onSignIn} data-testid="cloud-vms-sign-in">
          Sign in to Account
        </Button>
        <Button variant="outline" size="sm" onClick={onSetup} data-testid="cloud-vms-setup-from-empty">
          Set up Cloud VMs
        </Button>
      </div>
    </div>
  );
}

function ZeroVmsEmptyState({
  orgName,
  computeReady,
  refreshing,
  onPrimary,
  onRefresh,
}: {
  orgName: string | null;
  computeReady: boolean;
  refreshing: boolean;
  onPrimary: () => void;
  onRefresh: () => void;
}) {
  return (
    <div
      className="mx-auto my-8 flex w-full max-w-lg flex-col items-center rounded-xl border border-hairline bg-card px-6 py-8 text-center"
      data-testid="cloud-vms-empty"
    >
      <div className="mb-3 flex size-10 items-center justify-center rounded-xl border border-hairline bg-well text-muted-foreground">
        <Cloud className="size-5" />
      </div>
      <h2 className="text-base font-semibold text-foreground">
        {orgName ? `No Cloud VMs in ${orgName}` : "No Cloud VMs yet"}
      </h2>
      <p className="mt-1.5 max-w-md text-xs text-muted-foreground">
        {computeReady
          ? "Spin up a persistent Cloud VM with a live interactive Linux desktop, coding agents, and 1-click team sharing."
          : "Finish setting up cloud compute for your organization to launch interactive Cloud VMs and multiplayer workspaces."}
      </p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
        <Button variant="accent" size="sm" onClick={onPrimary} data-testid="cloud-vms-empty-primary">
          {computeReady ? (
            <>
              <Plus /> New Cloud VM
            </>
          ) : (
            <>
              <Settings2 /> Set up Cloud VMs
            </>
          )}
        </Button>
        <Button variant="outline" size="sm" disabled={refreshing} onClick={onRefresh} data-testid="cloud-vms-empty-refresh">
          {refreshing ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
          Refresh
        </Button>
      </div>
    </div>
  );
}
