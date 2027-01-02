import { typography } from "@mobile/ui/typography";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Alert, AppState, Pressable, RefreshControl, ScrollView, SectionList, StyleSheet, Text, TextInput, View } from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import { ArrowRightLeft, CalendarClock, ChevronDown, ChevronRight, CircleDot, Layers, ListChecks, MoreHorizontal, Moon, Pin, Plus, RotateCw, Search, X } from "lucide-react-native";
import type { SessionDeletePreflight, SessionSummary } from "@mobile/data/host-api";
import {
  chatRows,
  isCloudRow,
  isQuick,
  ASIDE_SECTION,
  listSections,
  sessionsAside,
  LIVE_STATUS_FILTERS,
  liveStatusCounts,
  liveStatusFromSectionKey,
  LIVE_STATUS_LABELS,
  PINNED_SECTION,
  sessionFilterCounts,
  withPinnedCloud,
  type ChatRow,
  type CloudPinRow,
  type LiveStatusFilter,
  type SessionListFilter,
} from "@mobile/data/session-list";
import { useGoesOnRunOut } from "@mobile/data/use-goes-on";
import { useWaitingAsks } from "@mobile/data/use-waiting-asks";
import { useSessionLifecycle } from "@mobile/data/use-session-lifecycle";
import { useSessionLifecycleSelection } from "@mobile/data/use-session-lifecycle-selection";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import { pinnedCloudRows } from "@mobile/cloud/pins";
import { Glance } from "@mobile/components/desk/Glance";
import { useGlanceFacts } from "@mobile/state/glance";
import { useApp, type DashboardMode } from "@mobile/state/AppProvider";
import {
  buildUnifiedDashboard,
  dashboardUnderDesk,
  hostInputsFromPool,
  isCloudWorkspaceStopped,
  readCloudCatalogSnapshotSafely,
  type HostSessionsInput,
  type UnifiedDashboardItem,
  type UnifiedGroupBy,
} from "@mobile/state/unified-dashboard";
import type { HostPoolSnapshot } from "@mobile/transport/host-pool";
import type { DeskThing, ReadyThing } from "@mobile/data/desk";
import { usePhoneDesk, type DeskForeground } from "@mobile/state/desk";
import { SETTLED_FOR_MS } from "@mobile/components/desk/desk-rows";
import { FrontDesk, READY_SHOWN, upTo } from "@mobile/components/desk/FrontDesk";
import { TransferWorkspaceSheet } from "@mobile/components/fleet/TransferWorkspaceSheet";
import { UnifiedDashboardView } from "@mobile/components/fleet/UnifiedDashboardView";
import { useHostWords } from "@mobile/state/host-words";
import { useMacPins } from "@mobile/state/mac-pins";
import { connectionUsable, connectionWords, useConnectionState } from "@mobile/state/connection-view";
import { Button, Card, CenteredReadingColumn, EmptyState } from "@mobile/ui/primitives";
import { AdaptiveSplitLayout } from "@mobile/components/stats-previews/AdaptiveSplitLayout";
import { FOLDABLE_SPLIT_MIN_WIDTH, MIN_SPLIT_HEIGHT } from "@mobile/ui/layout-breakpoints";
import { SplitDetailPlaceholder, useAppViewportLayout } from "@mobile/ui/split-pane-context";
import { ConnectionLine } from "@mobile/ui/ConnectionLine";
import { PairingApprovalCard, PairingConnectingCard } from "@mobile/ui/PairingApprovalCard";
import { usePullRefresh } from "@mobile/ui/pull-refresh";
import { MachineGlyph, useDeviceMenu } from "@mobile/ui/DeviceMenu";
import { MachineSwitcher, type MachineSwitcherPoolSummary, type PooledMachineInfo } from "@mobile/ui/MachineSwitcher";
import { requestPairing } from "@mobile/state/pairing-request";
import { takeSplitSession } from "@mobile/state/split-session-handoff";
import type { PairedMachine } from "@mobile/state/machines";
import { GlassIconButton } from "@mobile/ui/glass";
import { SessionListRow } from "@mobile/ui/SessionListRow";
import { MenuSheet, type MenuGroup, type MenuItem } from "@mobile/ui/page";
import { WaitingRow } from "@mobile/ui/WaitingRow";
import { SessionBulkActions } from "@mobile/ui/SessionBulkActions";
import { CloudWorkspaceRow } from "@mobile/ui/CloudWorkspaceRow";
import { useHeldPlace } from "@mobile/ui/held-place";
import { EdgeFade } from "@mobile/ui/EdgeFade";
import { GuardedDeleteModal } from "@mobile/ui/lifecycle/GuardedDeleteModal";
import { liveStatusColor, LiveStatusGroupIcon } from "@mobile/ui/RowStatusMark";
import { MERGED_CLEANUP_THRESHOLD, MergedCleanupBanner, mergedCleanupCandidates } from "@mobile/ui/lifecycle/MergedCleanupBanner";
import { RenameSessionSheet } from "@mobile/ui/lifecycle/RenameSessionSheet";
import { SessionLifecycleSheet } from "@mobile/ui/lifecycle/SessionLifecycleSheet";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import type { RowAction } from "@mobile/ui/row-actions";
import { useTabBarInset } from "@mobile/ui/tab-bar-inset";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BAR_TITLE_MAX_SCALE, useLargeText, withTextSizePage } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";

const LazySessionDetailView = lazy(() =>
  import("../session/[sessionId]").then((m) => ({ default: m.SessionDetailView })),
);

type SessionsGroupBy = "project" | "status";

/** The filter & grouping last chosen, for as long as the app runs. */
const chosen: { filter: SessionListFilter; liveStatus: LiveStatusFilter; groupBy: SessionsGroupBy; collapsed: Set<string> } = {
  filter: "all",
  liveStatus: "all",
  groupBy: "project",
  collapsed: new Set<string>([ASIDE_SECTION]),
};
const rememberFilter = (filter: SessionListFilter) => { chosen.filter = filter; };
const rememberLiveStatus = (liveStatus: LiveStatusFilter) => { chosen.liveStatus = liveStatus; };
const rememberGroupBy = (groupBy: SessionsGroupBy) => { chosen.groupBy = groupBy; };

const EMPTY_POOL_SNAPSHOT: HostPoolSnapshot = {
  foregroundHostId: null,
  appState: "active",
  idle: true,
  maxSecondaryHosts: 4,
  hosts: {},
  orderedHostIds: [],
  secondaryCount: 0,
  revision: 0,
};
const noopPoolSubscribe = () => () => undefined;
const getEmptyPoolSnapshot = () => EMPTY_POOL_SNAPSHOT;

interface UndoToastState {
  message: string;
  undoLabel: string;
  sessionIds: string[];
  revertArchivedTo: boolean;
}

interface DeleteFlowState {
  row: ChatRow;
  loadingPreflight: boolean;
  preflight: SessionDeletePreflight | null;
  preflightError: string | null;
  deleting: boolean;
  deleteError: string | null;
}

function SessionsScreen() {
  const app = useApp();
  const words = useHostWords();
  const { palette } = useTheme();
  const router = useRouter();
  const [filter, setFilterState] = useState<SessionListFilter>(() => chosen.filter);
  const setFilter = (next: SessionListFilter) => { rememberFilter(next); setFilterState(next); };
  const [liveStatusFilter, setLiveStatusFilterState] = useState<LiveStatusFilter>(() => chosen.liveStatus);
  const setLiveStatusFilter = (next: LiveStatusFilter) => { rememberLiveStatus(next); setLiveStatusFilterState(next); };
  const [groupBy, setGroupByState] = useState<SessionsGroupBy>(() => chosen.groupBy);
  const setGroupBy = (next: SessionsGroupBy) => { rememberGroupBy(next); setGroupByState(next); };
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() => new Set(chosen.collapsed));
  const toggleSection = useCallback((sectionKey: string) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(sectionKey)) next.delete(sectionKey);
      else next.add(sectionKey);
      chosen.collapsed = next;
      return next;
    });
  }, []);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const insets = useSafeAreaInsets();
  const large = useLargeText();
  const bar = useTabBarInset();
  const [headerHeight, setHeaderHeight] = useState(insets.top + 104);
  const [switching, setSwitching] = useState(false);
  // Where the top bar ends, for the dropdown under the name.
  const [topBarBottom, setTopBarBottom] = useState(48);

  // PRO-637 Unified Dashboard & Transfer state
  const [localDashboardMode, setLocalDashboardMode] = useState<DashboardMode>("host");
  const dashboardMode: DashboardMode = app.dashboardMode ?? localDashboardMode;
  const setDashboardMode = useCallback(
    (next: DashboardMode) => {
      if (typeof app.setDashboardMode === "function") app.setDashboardMode(next);
      else setLocalDashboardMode(next);
    },
    [app.setDashboardMode],
  );
  const [unifiedGroupBy, setUnifiedGroupBy] = useState<UnifiedGroupBy>("status");
  const [hasIssuesPipeline, setHasIssuesPipeline] = useState(false);
  const [hasLocalAutomations, setHasLocalAutomations] = useState(false);
  const [canTransfer, setCanTransfer] = useState(false);
  const [transferState, setTransferState] = useState<{ visible: boolean; sessionId: string | null }>({
    visible: false,
    sessionId: null,
  });
  const [selectedSession, setSelectedSession] = useState<{
    sessionId: string;
    tabId?: string;
    hostId?: string;
    title?: string;
  } | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const layout = useAppViewportLayout({ sidebarCollapsed });
  const toggleSidebar = useCallback(() => setSidebarCollapsed((prev) => !prev), []);

  const poolSnapshot = useSyncExternalStore(
    app.hostPool ? app.hostPool.subscribe : noopPoolSubscribe,
    app.hostPool ? app.hostPool.getSnapshot : getEmptyPoolSnapshot,
    getEmptyPoolSnapshot,
  );

  // PRO-629 lifecycle UI state
  const [archivedState, setArchivedState] = useState<{ hostId: string | null; sessions: SessionSummary[] }>({ hostId: null, sessions: [] });
  const [sheetRow, setSheetRow] = useState<ChatRow | null>(null);
  const [renameRow, setRenameRow] = useState<ChatRow | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleteFlow, setDeleteFlow] = useState<DeleteFlowState | null>(null);
  const [undoToast, setUndoToast] = useState<UndoToastState | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [archivingMerged, setArchivingMerged] = useState(false);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const state = useConnectionState(app);
  const connected = connectionUsable(state);
  const activeHostId = app.activeHost?.id ?? null;

  // Guard partial test mocks where `app.api` omits Phase 1 lifecycle methods.
  const lifecycleApi = app.api && typeof app.api.hasSessionLifecycle === "function" ? app.api : null;

  const refreshArchived = useCallback(async () => {
    if (!lifecycleApi || !activeHostId || !connected || typeof lifecycleApi.summaries !== "function") return;
    try {
      const supported = await lifecycleApi.hasSessionLifecycle().catch(() => false);
      if (!supported) return;
      const list = await lifecycleApi.summaries({ includeArchived: true });
      if (!list) return;
      setArchivedState({ hostId: activeHostId, sessions: list.filter((item) => item.archived === true) });
    } catch {
      // Transport or host refusal is surfaced by connection state; leave last archived list intact.
    }
  }, [activeHostId, connected, lifecycleApi]);

  const refreshAll = useCallback(async () => {
    await Promise.all([
      app.refreshSessions(),
      refreshArchived(),
    ]);
  }, [app.refreshSessions, refreshArchived]);

  const lifecycle = useSessionLifecycle(lifecycleApi, {
    onChanged: () => { void refreshAll().catch(() => undefined); },
  });

  // Probe PRO-636 Issues Pipeline & PRO-637 Multi-Machine Transfer capabilities safely.
  useEffect(() => {
    const hostApi = app.api;
    if (!hostApi) {
      setHasIssuesPipeline(false);
      setHasLocalAutomations(false);
      setCanTransfer(false);
      return;
    }
    let cancelled = false;
    const probe = async () => {
      const [issuesOk, automationsOk, transferOk, driveOk] = await Promise.all([
        typeof hostApi.hasIssuesPipeline === "function"
          ? hostApi.hasIssuesPipeline().catch(() => false)
          : Promise.resolve(false),
        typeof hostApi.hasAutomations === "function"
          ? hostApi.hasAutomations().catch(() => false)
          : Promise.resolve(false),
        typeof hostApi.hasMultiMachineTransfer === "function"
          ? hostApi.hasMultiMachineTransfer().catch(() => false)
          : Promise.resolve(false),
        typeof hostApi.canDrive === "function"
          ? hostApi.canDrive().catch(() => false)
          : Promise.resolve(false),
      ]);
      if (cancelled) return;
      setHasIssuesPipeline(issuesOk);
      setHasLocalAutomations(automationsOk);
      setCanTransfer(transferOk && driveOk);
    };
    void probe();
    const unsub =
      typeof hostApi.onFeaturesChanged === "function"
        ? hostApi.onFeaturesChanged(() => { void probe(); })
        : undefined;
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [app.api, activeHostId, connected]);

  // Load archived sessions once lifecycle capability is confirmed and whenever active sessions refresh.
  useEffect(() => {
    if (!lifecycle.supported || !connected || !activeHostId) return;
    void refreshArchived();
  }, [activeHostId, app.sessions, connected, lifecycle.supported, refreshArchived]);

  // Clear undo toast timer on unmount.
  useEffect(() => () => {
    if (undoTimer.current) clearTimeout(undoTimer.current);
  }, []);

  const showUndoToast = useCallback((toast: UndoToastState) => {
    if (undoTimer.current) clearTimeout(undoTimer.current);
    setUndoToast(toast);
    undoTimer.current = setTimeout(() => {
      undoTimer.current = null;
      setUndoToast(null);
    }, 6_000);
  }, []);

  const dismissUndoToast = useCallback(() => {
    if (undoTimer.current) {
      clearTimeout(undoTimer.current);
      undoTimer.current = null;
    }
    setUndoToast(null);
  }, []);

  // Row status facts are cached on the Mac; a silent refresh keeps them current while this list is in view.
  // A change on the Mac (a question, an approval) is pushed at once as `sessions.changed`; this only catches PR and workspace facts.
  useFocusEffect(useCallback(() => {
    const timer = setInterval(() => {
      if (AppState.currentState === "active" && app.connectionStage === "connected") void refreshAll();
    }, 10_000);
    return () => clearInterval(timer);
  }, [app.connectionStage, refreshAll]));

  const pull = usePullRefresh(refreshAll);
  // Pairing lives on the Machines tab: Pair again and Add a machine go there with it open (PRO-465).
  const openPairing = () => { requestPairing(); router.navigate("/(tabs)"); };
  // Removing or disconnecting the computer from here goes back to the device list.
  const menu = useDeviceMenu({
    onRemoved: () => router.navigate("/(tabs)"),
    onPairAgain: openPairing,
    onDisconnect: () => { app.disconnectHost(); router.navigate("/(tabs)"); },
  });
  // What the Mac pinned (#1403): its sessions, and the cloud projects whose workspaces this phone's account can see.
  const pins = useMacPins();
  const catalog = useCloudCatalog();
  const reactiveSnapshot = useCatalogSnapshot(catalog);
  // Strictly read-only snapshot read (PRO-637): NEVER wakes stopped Cloud Workspaces.
  const snapshot = useMemo(
    () => (catalog ? (readCloudCatalogSnapshotSafely(catalog) ?? reactiveSnapshot) : reactiveSnapshot),
    [catalog, reactiveSnapshot],
  );
  // --- PRO-637 Unified All Machines & Cloud Dashboard Model ---
  const cloudStats = useMemo(() => {
    let total = 0;
    let stopped = 0;
    for (const org of snapshot.organizations) {
      for (const entry of org.workspaces) {
        const ws = entry.workspace;
        if (ws.deletedAt || ws.archivedAt || ws.you?.role === "none") continue;
        total += 1;
        if (isCloudWorkspaceStopped(ws.state)) stopped += 1;
      }
    }
    return { total, stopped };
  }, [snapshot]);
  const isUnified = dashboardMode === "all" || (Boolean(app.session) && !app.activeHost && cloudStats.total > 0);
  const anyCloudPinned = Object.keys(pins.cloud).length > 0;
  // Keep focus-refresh flags in a ref so catalog hydration flipping `isUnified`
  // from false -> true does not immediately double-fire `useFocusEffect`.
  const focusFlagsRef = useRef({ anyCloudPinned, isUnified });
  focusFlagsRef.current = { anyCloudPinned, isUnified };
  // The cloud list is read when the Sessions list shows pinned cloud projects, Unified mode, or a signed-in account with no active computer yet; list reads never start compute.
  useFocusEffect(useCallback(() => {
    const { anyCloudPinned: pinned, isUnified: unified } = focusFlagsRef.current;
    if (pinned || unified || (Boolean(app.session) && !app.activeHost)) void catalog?.refresh();
    if (app.session && !app.activeHost && typeof app.refreshMachines === "function") void app.refreshMachines({ force: false });
  }, [app.activeHost, app.refreshMachines, app.session, catalog]));

  const refreshUnified = useCallback(async () => {
    await Promise.all([
      app.refreshSessions(),
      app.hostPool?.refreshAllSecondaries?.() ?? Promise.resolve(),
      catalog?.refresh?.() ?? Promise.resolve(),
      app.session && typeof app.refreshMachines === "function" ? app.refreshMachines({ force: true }) : Promise.resolve(),
    ]);
  }, [app.hostPool, app.refreshMachines, app.refreshSessions, app.session, catalog]);
  const unifiedPull = usePullRefresh(refreshUnified);

  // Combine active sessions from AppProvider with archived sessions for the current host.
  const allSessions = useMemo(() => {
    const archivedForHost = lifecycle.supported && archivedState.hostId === activeHostId ? archivedState.sessions : [];
    if (!archivedForHost.length) return app.sessions;
    const seen = new Set(app.sessions.map((item) => item.id));
    const extras = archivedForHost.filter((item) => !seen.has(item.id));
    return extras.length ? [...app.sessions, ...extras] : app.sessions;
  }, [activeHostId, app.sessions, archivedState.hostId, archivedState.sessions, lifecycle.supported]);

  // Degrade gracefully when host does not advertise `sessionLifecycle: 1`.
  const activeFilter: SessionListFilter = lifecycle.supported ? filter : filter === "archived" ? "all" : filter;
  const activeLiveStatus: LiveStatusFilter = activeFilter === "archived" ? "all" : liveStatusFilter;

  const [menuOpen, setMenuOpen] = useState(false);
  // Words typed in the search: results stay by project, pinned ones among them with their pin.
  const querying = query.trim().length > 0;
  const ranOut = useGoesOnRunOut(allSessions);
  // Wake only at the soonest upcoming set-aside deadline instead of polling every 30s forever.
  const [asideClock, setAsideClock] = useState(() => Date.now());
  const nextAsideAt = useMemo(() => {
    let next = Infinity;
    const scan = (list: readonly SessionSummary[]) => {
      for (const session of list) {
        const until = session.setAside?.until ? Date.parse(session.setAside.until) : NaN;
        if (!Number.isNaN(until) && until > asideClock && until < next) next = until;
      }
    };
    scan(allSessions);
    for (const host of Object.values(poolSnapshot.hosts)) scan(host.sessions);
    return next;
  }, [allSessions, poolSnapshot.hosts, asideClock]);
  useEffect(() => {
    if (!Number.isFinite(nextAsideAt)) return;
    const tick = () => setAsideClock(Date.now());
    const timer = setTimeout(tick, Math.min(Math.max(0, nextAsideAt - Date.now()), 10 * 60_000));
    const sub = AppState.addEventListener("change", (state) => { if (state === "active") tick(); });
    return () => {
      clearTimeout(timer);
      sub.remove();
    };
  }, [nextAsideAt]);
  const now = asideClock;
  const asideNow = useMemo(() => [...sessionsAside(allSessions, now)].sort().join(" "), [allSessions, now]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `asideNow` and `ranOut` say that the rows would be read differently by now
  const rows = useMemo(() => chatRows(allSessions, query), [allSessions, asideNow, query, ranOut]);
  const cloudRows = useMemo(() => pinnedCloudRows(snapshot, pins.cloud), [pins.cloud, snapshot]);
  const counts = useMemo(() => sessionFilterCounts(rows), [rows]);
  const liveCounts = useMemo(
    () => liveStatusCounts(rows, { includeArchived: activeFilter === "archived" }),
    [activeFilter, rows],
  );
  const sections = useMemo(() => {
    const base = listSections(rows, activeFilter, querying, {
      liveStatus: activeLiveStatus,
      groupBy: groupBy === "status" ? "status" : "project",
    });
    if (groupBy === "status" || activeLiveStatus !== "all") return base;
    return withPinnedCloud(base, cloudRows, activeFilter, querying);
  }, [activeFilter, activeLiveStatus, cloudRows, groupBy, querying, rows]);
  const visibleSections = useMemo(
    () =>
      sections.map((section) => {
        const collapsed = !querying && Boolean(section.title) && collapsedSections.has(section.key);
        return {
          ...section,
          totalCount: section.data.length,
          collapsed,
          data: collapsed ? [] : section.data,
        };
      }),
    [collapsedSections, querying, sections],
  );
  const mergedCandidates = useMemo(() => mergedCleanupCandidates(rows), [rows]);
  const selectableRows = useMemo(() => sections.flatMap((section) => section.data.filter((row): row is ChatRow => !isCloudRow(row))), [sections]);
  const bulkEnabled = connected && !isUnified && lifecycle.canMutate && !lifecycle.checking;
  const selection = useSessionLifecycleSelection({
    api: lifecycleApi, hostId: activeHostId,
    viewKey: JSON.stringify([dashboardMode, activeFilter, activeLiveStatus, groupBy, query]),
    enabled: bulkEnabled, rows: selectableRows, lifecycle, refresh: refreshAll,
  });

  // The front desk is the top of the whole list. A search, a filter or another grouping asks for something narrower.
  const deskOn = !selection.selecting && !querying && (isUnified ? unifiedGroupBy === "status" : !!app.activeHost && activeFilter === "all" && activeLiveStatus === "all" && groupBy === "project");
  const askingRows = useMemo(() => (deskOn || isUnified ? [] : rows), [deskOn, isUnified, rows]);
  const asks = useWaitingAsks({ api: app.api, hostId: activeHostId, connected, rows: askingRows, onAnswered: () => { void app.refreshSessions?.()?.catch?.(() => undefined); } });
  const pairedKey = JSON.stringify(menu.machines.paired.map(({ id, name, tone }) => ({ id, name, offline: tone === "offline" })));
  const paired = useMemo(() => JSON.parse(pairedKey) as { id: string; name: string; offline: boolean }[], [pairedKey]);
  const foregroundName = app.activeHost ? menu.nameOf(app.activeHost) : "";
  // An older provider does not say whether the list was read on this connection: then a list that is not loading was.
  const listed = app.sessionsRead ?? !app.loadingSessions;
  const foreground = useMemo<DeskForeground | null>(() => (activeHostId ? { id: activeHostId, name: foregroundName, api: app.api, state, epoch: app.connectionEpoch, listed, sessions: app.sessions } : null), [activeHostId, app.api, app.connectionEpoch, app.sessions, foregroundName, listed, state]);
  const apiOf = useCallback((id: string) => app.hostPool?.getApi?.(id) ?? null, [app.hostPool]);
  const [inSight, setInSight] = useState(true);
  useFocusEffect(useCallback(() => { setInSight(true); return () => setInSight(false); }, []));
  const glanceFacts = useGlanceFacts();
  const desk = usePhoneDesk({ on: deskOn, inSight, unified: isUnified, foreground, pool: poolSnapshot, apiOf, paired, cloud: !app.session ? null : catalog ? snapshot : "asking", cloudApi: catalog?.api ?? null });
  const [readyShown, setReadyShown] = useState(READY_SHOWN);
  // A button over the list would cover part of a command, or the answer to it, on a row where somebody decides.
  const decides = deskOn ? desk.things.length > 0 : !isUnified && rows.some((row) => row.needsYou && !row.archived);
  const { placed: newInHeader, touches } = useHeldPlace(decides, SETTLED_FOR_MS + 100);
  // What the desk lists is not listed a second time under it.
  const onDesk = useMemo(() => new Set([
    ...desk.things.flatMap((thing) => (thing.source === "chat" ? [`host:${thing.hostId}:${thing.row.session.id}`] : thing.source === "cloud" ? [`cloud:${thing.orgId}:${thing.workspaceId}`] : [])),
    ...upTo(desk.ready, readyShown).flatMap((thing) => (thing.source === "chat" ? [`host:${thing.hostId}:${thing.row.session.id}`] : [])),
  ]), [desk.ready, desk.things, readyShown]);
  const shownSections = useMemo(() => {
    if (!deskOn || isUnified) return visibleSections;
    // Finished work the desk has no room for yet is an ordinary row of its project.
    const rest = rows.filter((row) => !onDesk.has(`host:${activeHostId}:${row.session.id}`)).map((row) => (row.needsYou ? { ...row, needsYou: false } : row));
    return withPinnedCloud(listSections(rest, "all"), cloudRows, "all").map((section) => {
      const collapsed = Boolean(section.title) && collapsedSections.has(section.key);
      return { ...section, totalCount: section.data.length, collapsed, data: collapsed ? [] : section.data };
    });
  }, [activeHostId, cloudRows, collapsedSections, deskOn, isUnified, onDesk, rows, visibleSections]);
  // The list of VMs is followed while the desk speaks of them. Reading it wakes none.
  useFocusEffect(useCallback(() => {
    if (!deskOn || !catalog) return;
    void catalog.refresh?.();
    return catalog.watch?.();
  }, [catalog, deskOn]));

  // Re-open banner if a fresh set of merged candidates appears after host switch.
  useEffect(() => {
    setBannerDismissed(false);
  }, [activeHostId]);

  const pooledByHostId = useMemo<Readonly<Record<string, PooledMachineInfo>>>(() => {
    const map: Record<string, PooledMachineInfo> = {};
    for (const id of poolSnapshot.orderedHostIds) {
      const entry = poolSnapshot.hosts[id];
      if (!entry) continue;
      map[id] = {
        role: entry.role,
        stage: entry.stage,
        sessionCount: entry.sessions.length,
        transport: entry.transport,
      };
    }
    return map;
  }, [poolSnapshot]);

  const unifiedHostSources = useMemo<HostSessionsInput[]>(() => {
    const byId = new Map<string, HostSessionsInput>();
    for (const input of hostInputsFromPool(poolSnapshot, menu.nameOf)) {
      byId.set(input.hostId, input);
    }
    // Always reflect live foreground sessions & stage (also covers tests without a live pool).
    if (app.activeHost) {
      const fgId = app.activeHost.id;
      const fgName = menu.nameOf(app.activeHost);
      const existing = byId.get(fgId);
      byId.set(fgId, {
        hostId: fgId,
        hostName: fgName,
        machineIcon: existing?.machineIcon,
        isForeground: true,
        stage: app.connectionStage,
        platform: app.activeHost.platform ?? null,
        headless: app.activeHost.headless === true,
        sessions: app.sessions,
        error: existing?.error ?? null,
      });
    }
    // Surface paired hosts not currently in the pool (e.g. offline/excluded hosts) as banners.
    for (const paired of menu.machines.paired) {
      if (byId.has(paired.id)) continue;
      byId.set(paired.id, {
        hostId: paired.id,
        hostName: paired.name,
        machineIcon: paired.icon,
        isForeground: paired.active,
        stage: paired.tone === "offline" ? "unreachable" : paired.host.disconnectedOnMacAt ? "disconnected-on-mac" : "idle",
        platform: paired.host.platform ?? null,
        headless: paired.host.headless === true,
        sessions: [],
        error: null,
      });
    }
    return [...byId.values()];
  }, [app.activeHost, app.connectionStage, app.sessions, menu.machines.paired, menu.nameOf, poolSnapshot]);

  const unifiedRanOut = useGoesOnRunOut(useMemo(() => unifiedHostSources.flatMap((source) => source.sessions), [unifiedHostSources]));
  const unifiedAside = useMemo(() => isUnified ? unifiedHostSources.map((source) =>
    [...sessionsAside([...source.sessions], now)].sort().join(" ")).join("|") : "", [isUnified, unifiedHostSources, now]);
  const fullModel = useMemo(
    () =>
      isUnified
        ? buildUnifiedDashboard(unifiedHostSources, snapshot, {
            groupBy: unifiedGroupBy,
            query,
          })
        : null,
    // A mark can expire while all paired computers are quiet.
    [isUnified, query, snapshot, unifiedGroupBy, unifiedHostSources, unifiedAside, unifiedRanOut],
  );
  const unifiedModel = useMemo(() => (fullModel && deskOn ? dashboardUnderDesk(fullModel, onDesk) : fullModel), [deskOn, fullModel, onDesk]);

  const poolSummary = useMemo<MachineSwitcherPoolSummary>(() => {
    const onlineCount = unifiedHostSources.filter((src) => src.stage === "connected").length;
    return {
      onlineCount,
      totalPooled: Math.max(menu.machines.paired.length, poolSnapshot.orderedHostIds.length),
      maxSecondaryHosts: poolSnapshot.maxSecondaryHosts,
      secondaryCount: poolSnapshot.secondaryCount,
      cloudCount: cloudStats.total,
      stoppedCloudCount: cloudStats.stopped,
      idleThrottled: poolSnapshot.idle || poolSnapshot.appState === "background",
    };
  }, [cloudStats.stopped, cloudStats.total, menu.machines.paired.length, poolSnapshot, unifiedHostSources]);

  const openUnifiedHostSession = useCallback(
    async (item: UnifiedDashboardItem) => {
      if (!item.hostRow) return;
      const { hostId, sessionId, tabId } = item.hostRow;
      if (hostId !== app.activeHost?.id) {
        const targetHost = app.hosts.find((candidate) => candidate.id === hostId);
        if (!targetHost) return;
        const ok = await app.connectHost(targetHost);
        if (!ok) return;
      }
      if (layout.isSplit) {
        setSelectedSession({ sessionId, tabId, hostId, title: item.title });
        return;
      }
      router.push({
        pathname: "/session/[sessionId]",
        params: { sessionId, tabId, hostId, title: item.title },
      });
    },
    [app.activeHost?.id, app.connectHost, app.hosts, layout.isSplit, router],
  );

  const openUnifiedCloudWorkspace = useCallback(
    (item: UnifiedDashboardItem) => {
      if (!item.cloudItem) return;
      // CRITICAL INVARIANT: Opening a stopped Cloud workspace navigates to its
      // screen where the user explicitly controls waking — NEVER auto-wakes.
      router.push({
        pathname: "/cloud/[workspaceId]",
        params: {
          workspaceId: item.cloudItem.workspaceId,
          orgId: item.cloudItem.orgId,
          title: item.title,
        },
      });
    },
    [router],
  );

  const pendingHandoffRef = useRef<{ sessionId: string; hostId?: string } | null>(null);

  // Apply one-shot session handoff (e.g. when tapping a session from the Machines split pane).
  useFocusEffect(
    useCallback(() => {
      const target = takeSplitSession();
      if (target) {
        pendingHandoffRef.current = { sessionId: target.sessionId, hostId: target.hostId };
        setSelectedSession(target);
      }
    }, []),
  );

  // In split mode (tablets, iPad, foldables / iPhone Duo), auto-select the first visible
  // session when none is selected or when the selected session disappears after host switch.
  const firstVisibleRow = useMemo<ChatRow | null>(() => {
    const waiting = desk.things.find((thing) => thing.source === "chat" && thing.hostId === activeHostId);
    if (waiting?.source === "chat") return waiting.row;
    for (const section of shownSections) {
      for (const entry of section.data) {
        if (!isCloudRow(entry)) return entry;
      }
    }
    const finished = desk.ready.find((thing) => thing.source === "chat" && thing.hostId === activeHostId);
    return finished?.source === "chat" ? finished.row : null;
  }, [activeHostId, desk.ready, desk.things, shownSections]);

  useEffect(() => {
    if (!layout.isSplit || isUnified || !app.activeHost) return;
    const hostId = app.activeHost.id;
    const existsInHost = selectedSession
      ? app.sessions.some((s) => s.id === selectedSession.sessionId)
      : false;
    const stillValid =
      selectedSession
      && (!selectedSession.hostId || selectedSession.hostId === hostId)
      && existsInHost;
    if (stillValid) {
      if (pendingHandoffRef.current?.sessionId === selectedSession.sessionId) {
        pendingHandoffRef.current = null;
      }
      return;
    }
    // Preserve a freshly handed-off session while the target host's session list is still hydrating.
    const pending = pendingHandoffRef.current;
    if (
      pending
      && selectedSession
      && pending.sessionId === selectedSession.sessionId
      && (!pending.hostId || pending.hostId === hostId)
      && app.sessions.length === 0
    ) {
      return;
    }
    if (pending && (!selectedSession || pending.sessionId !== selectedSession.sessionId || (pending.hostId && pending.hostId !== hostId))) {
      pendingHandoffRef.current = null;
    }
    if (firstVisibleRow) {
      setSelectedSession({
        sessionId: firstVisibleRow.session.id,
        tabId: firstVisibleRow.tabId,
        hostId,
        title: firstVisibleRow.title,
      });
    } else if (selectedSession) {
      setSelectedSession(null);
    }
  }, [app.activeHost, app.sessions, firstVisibleRow, isUnified, layout.isSplit, selectedSession]);

  const availableDesktops = app.session
    ? (menu.machines.available ?? []).filter((machine) => !machine.terminalPairing)
    : [];
  const visibleAvailableDesktops = availableDesktops.slice(0, 5);
  const pairingBusy = Boolean(app.pairingProgress || app.pairingHostName);
  const showAvailableDesktopsCard = !app.activeHost && !querying && visibleAvailableDesktops.length > 0;
  const firstConnectableDesktop = availableDesktops.find((machine) => !machine.pairBlocked) ?? null;
  const accountPairingSection = app.pairingProgress ? (
    <PairingApprovalCard progress={app.pairingProgress} fallbackHostName={app.pairingHostName} />
  ) : app.pairingHostName ? (
    <PairingConnectingCard hostName={app.pairingHostName} />
  ) : showAvailableDesktopsCard ? (
    <Card style={{ padding: 14, gap: 10 }}>
      <Text accessibilityRole="header" style={{ fontSize: 15, fontWeight: "600", color: palette.ink }}>
        {availableDesktops.length === 1 ? "Local computer on your account" : "Local computers on your account"}
      </Text>
      {visibleAvailableDesktops.map((machine, index) => (
        <View
          key={machine.id}
          style={[
            { flexDirection: large ? "column" : "row", alignItems: large ? "stretch" : "center", justifyContent: "space-between", gap: 10 },
            index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border, paddingTop: 10 } : null,
          ]}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text numberOfLines={1} style={{ fontSize: 15, fontWeight: "600", color: palette.ink }}>{machine.name}</Text>
            <Text numberOfLines={2} style={{ ...typography.support, color: palette.muted }}>{machine.state}</Text>
          </View>
          {!machine.pairBlocked ? (
            <Button
              testID={`sessions-connect-${machine.id}`}
              label="Connect"
              accessibilityLabel={`Connect to ${machine.name}`}
              disabled={pairingBusy}
              size="small"
              onPress={() => { void app.pairAvailable?.(machine.host); }}
            />
          ) : null}
        </View>
      ))}
      {availableDesktops.length > visibleAvailableDesktops.length ? (
        <Button
          label={`View all ${availableDesktops.length} in Machines`}
          kind="secondary"
          size="small"
          onPress={() => router.navigate("/(tabs)")}
        />
      ) : null}
    </Card>
  ) : null;
  const accountPairingError = app.error && !app.activeHost && !pairingBusy ? (
    <Card
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={{ padding: 14, gap: 8, borderColor: `${palette.danger}66` }}
    >
      <Text accessibilityRole="header" style={{ fontSize: 15, fontWeight: "600", color: palette.ink }}>Couldn’t connect local computer</Text>
      <Text style={{ ...typography.support, color: palette.muted }}>{app.error}</Text>
      <Button
        label={firstConnectableDesktop ? "Try again" : "Refresh"}
        kind="secondary"
        size="small"
        disabled={app.loadingMachines}
        onPress={() => {
          if (firstConnectableDesktop) void app.pairAvailable?.(firstConnectableDesktop.host);
          else void app.refreshMachines?.({ force: true });
        }}
      />
    </Card>
  ) : null;

  if (!isUnified && !app.activeHost) {
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: palette.page }}
        contentContainerStyle={[styles.page, { flexGrow: 1, paddingTop: insets.top + 16, paddingBottom: bar + 24 }]}
      >
        <CenteredReadingColumn maxWidth={440} style={{ gap: 12 }}>
          {accountPairingSection ? (
            accountPairingSection
          ) : app.session && app.loadingMachines ? (
            <EmptyState title="Finding your machines" detail="Looking for computers signed in to your TerminalX account." />
          ) : (
            <EmptyState title="Choose a computer" detail="Connect to a paired computer before opening its sessions." />
          )}
          {accountPairingError}
          <Button label="Open Machines" kind={accountPairingSection ? "secondary" : "primary"} onPress={() => router.navigate("/(tabs)")} />
        </CenteredReadingColumn>
      </ScrollView>
    );
  }

  const host = app.activeHost;
  const open = (row: ChatRow, tabId = row.tabId) => {
    if (!host) return;
    if (layout.isSplit) {
      setSelectedSession({ sessionId: row.session.id, tabId, hostId: host.id, title: row.title });
      return;
    }
    router.push({ pathname: "/session/[sessionId]", params: { sessionId: row.session.id, tabId, hostId: host.id, title: row.title } });
  };
  const openCloud = (row: CloudPinRow) => router.push({ pathname: "/cloud/[workspaceId]", params: { workspaceId: row.item.workspace.id, orgId: row.orgId, title: row.title } });
  const closeSearch = () => { setQuery(""); setSearching(false); };
  const hostName = host ? menu.nameOf(host) : "All machines and cloud";
  const current = host ? menu.machines.paired.find((machine) => machine.id === host.id) : undefined;

  // Another machine: connect to it, and this list shows its sessions (PRO-465).
  const choose = (machine: PairedMachine) => {
    setSwitching(false);
    const wasUnified = isUnified;
    setDashboardMode("host");
    if (machine.active && !wasUnified) return;
    closeSearch();
    setSheetRow(null);
    setRenameRow(null);
    setDeleteFlow(null);
    dismissUndoToast();
    if (!machine.active) void app.connectHost(machine.host);
  };

  const chooseAll = () => {
    setSwitching(false);
    if (isUnified) return;
    closeSearch();
    setSheetRow(null);
    setRenameRow(null);
    setDeleteFlow(null);
    dismissUndoToast();
    setDashboardMode("all");
  };

  const openIssues = () => {
    router.push("/issues" as never);
  };

  const openTransferForSession = (sessionId: string | null) => {
    setTransferState({ visible: true, sessionId });
  };

  // --- PRO-629 Lifecycle Handlers (Driver + sessionLifecycle only) ---
  const handleSaveRename = async (nextTitle: string) => {
    if (!renameRow) return;
    setRenameError(null);
    const result = await lifecycle.rename(renameRow.session.id, nextTitle);
    if (!result.done) {
      setRenameError(result.message);
      return;
    }
    setRenameRow(null);
  };

  const handleTogglePin = (row: ChatRow) => {
    setSheetRow(null);
    const pinAction = pins.sessionActions(row)[0];
    pinAction?.run();
  };

  const handleArchiveToggle = async (row: ChatRow, targetArchived: boolean) => {
    setSheetRow(null);
    const result = await lifecycle.setArchived(row.session.id, targetArchived);
    if (!result.done) {
      Alert.alert(targetArchived ? "Couldn't archive session" : "Couldn't restore session", result.message);
      return;
    }
    showUndoToast({
      message: targetArchived ? `Archived “${row.title}”` : `Restored “${row.title}”`,
      undoLabel: "Undo",
      sessionIds: [row.session.id],
      revertArchivedTo: !targetArchived,
    });
  };

  const handleArchiveAllMerged = async () => {
    if (!lifecycle.canMutate || archivingMerged || mergedCandidates.length < MERGED_CLEANUP_THRESHOLD) return;
    setArchivingMerged(true);
    const archivedIds: string[] = [];
    let firstError: string | null = null;
    try {
      for (const candidate of mergedCandidates) {
        const result = await lifecycle.setArchived(candidate.session.id, true);
        if (result.done) archivedIds.push(candidate.session.id);
        else if (!firstError) firstError = result.message;
      }
    } finally {
      setArchivingMerged(false);
    }
    if (archivedIds.length) {
      showUndoToast({
        message: `Archived ${archivedIds.length} merged ${archivedIds.length === 1 ? "session" : "sessions"}`,
        undoLabel: "Undo",
        sessionIds: archivedIds,
        revertArchivedTo: false,
      });
    }
    if (firstError) {
      Alert.alert("Some sessions could not be archived", firstError);
    }
  };

  const handleUndoToast = async () => {
    if (!undoToast || undoBusy) return;
    setUndoBusy(true);
    const { sessionIds, revertArchivedTo } = undoToast;
    try {
      for (const id of sessionIds) {
        await lifecycle.setArchived(id, revertArchivedTo);
      }
      dismissUndoToast();
    } finally {
      setUndoBusy(false);
    }
  };

  const runDeletePreflight = async (row: ChatRow) => {
    setDeleteFlow({
      row,
      loadingPreflight: true,
      preflight: null,
      preflightError: null,
      deleting: false,
      deleteError: null,
    });
    const result = await lifecycle.deletePreflight(row.session.id);
    setDeleteFlow((currentFlow) => {
      if (!currentFlow || currentFlow.row.session.id !== row.session.id) return currentFlow;
      if (!result.ok) {
        return { ...currentFlow, loadingPreflight: false, preflightError: result.message };
      }
      return { ...currentFlow, loadingPreflight: false, preflight: result.preflight, preflightError: null };
    });
  };

  const handleStartDelete = (row: ChatRow) => {
    setSheetRow(null);
    void runDeletePreflight(row);
  };

  const handleConfirmDelete = async ({ confirmDirty }: { confirmDirty: boolean }) => {
    if (!deleteFlow || deleteFlow.deleting) return;
    const targetRow = deleteFlow.row;
    setDeleteFlow((currentFlow) => (currentFlow ? { ...currentFlow, deleting: true, deleteError: null } : currentFlow));
    const result = await lifecycle.deleteSession(targetRow.session.id, { confirmDirty });
    if (!result.done) {
      setDeleteFlow((currentFlow) => (currentFlow ? { ...currentFlow, deleting: false, deleteError: result.message } : currentFlow));
      return;
    }
    setDeleteFlow(null);
  };

  const rowActionsFor = (row: ChatRow): RowAction[] => {
    if (lifecycle.canMutate) {
      const list: RowAction[] = [
        { name: "rename", label: "Rename", run: () => { setRenameError(null); setRenameRow(row); } },
        ...pins.sessionActions(row),
        {
          name: row.archived ? "restore" : "archive",
          label: row.archived ? "Restore" : "Archive",
          run: () => { void handleArchiveToggle(row, !row.archived); },
        },
        { name: "delete", label: "Delete", destructive: true, run: () => { handleStartDelete(row); } },
      ];
      return list;
    }
    // Viewer on a lifecycle-capable host sees read-only badges with zero write controls.
    if (lifecycle.supported && !lifecycle.canDrive) return [];
    // Older hosts without `sessionLifecycle` degrade cleanly to pin-only actions.
    return pins.sessionActions(row);
  };

  // With nothing to list, the first step is in the page rather than floating over it.
  const offersNew = connected && !isUnified && !layout.isSplit && !app.loadingSessions && !allSessions.length;
  const empty = connected && app.loadingSessions && !allSessions.length
    ? <EmptyState title="Loading sessions" detail={`Reading summaries from ${words.your}.`} />
    : query.trim() && !rows.length
      ? <EmptyState title="No matches" detail="No session's title, branch, project, bot or tabs have those words." />
      : activeFilter === "archived"
        ? <EmptyState title="No archived sessions" detail="Sessions you archive appear here and can be restored anytime." />
        : activeLiveStatus === "needs_attention" && rows.length
          ? <EmptyState title="Nothing needs attention" detail="Sessions waiting for your answer, approval, or setup recovery appear here." />
          : activeLiveStatus === "running" && rows.length
            ? <EmptyState title="Nothing is running" detail="Sessions whose agent is currently working appear here." />
            : activeLiveStatus === "unread" && rows.length
              ? <EmptyState title="Nothing unread" detail="Finished turns you haven't opened yet appear here." />
              : activeLiveStatus === "idle" && rows.length
                ? <EmptyState title="No idle sessions" detail="Idle sessions without active turns or unread replies appear here." />
                : connected
                  ? <EmptyState title="No sessions yet" detail={`Start one here, or on ${words.your}. Each runs an agent on a project, and says here when it needs you.`} action={offersNew ? <Button testID="new-session" label="New session" onPress={() => router.push("/session/new")} /> : null} />
                  : <EmptyState title="No saved sessions" detail={`${words.This}'s sessions appear here once the phone connects.`} />;


  const showMergedBanner =
    lifecycle.canMutate &&
    activeFilter !== "archived" &&
    !querying &&
    !bannerDismissed &&
    mergedCandidates.length >= MERGED_CLEANUP_THRESHOLD;

  const hasOrgAutomations = Boolean(
    catalog?.api &&
      typeof catalog.api.managesOrgSchedules === "function" &&
      catalog.api.managesOrgSchedules(),
  );
  const showAutomationsShortcut = hasLocalAutomations || hasOrgAutomations;
  const canTransferNow = canTransfer && !!host && app.sessions.length > 0;

  // What narrows the list, said in the header and taken off there; choosing it is in the menu.
  const narrowed = isUnified ? null
    : activeFilter === "archived" ? "Archived"
      : activeLiveStatus !== "all" ? LIVE_STATUS_LABELS[activeLiveStatus] : null;
  const showAll = () => { setFilter("all"); setLiveStatusFilter("all"); };

  const menuGroups: MenuGroup[] = [
    {
      id: "show",
      title: isUnified ? undefined : "Show",
      items: isUnified ? [] : [
        ...LIVE_STATUS_FILTERS.map((item): MenuItem | null => {
          const count = item.id === "all" ? counts.all : liveCounts[item.id];
          const selected = activeFilter !== "archived" && activeLiveStatus === item.id;
          // Nothing to show is not offered, unless it is what the list shows now.
          if (item.id !== "all" && !count && !selected) return null;
          return {
            id: `show-${item.id}`,
            testID: item.id === "all" ? "filter-all" : `live-status-filter-${item.id}`,
            label: item.id === "all" ? "All sessions" : item.label,
            value: count ? String(count) : undefined,
            selected,
            onPress: () => { setFilter("all"); setLiveStatusFilter(item.id); },
          };
        }),
        lifecycle.supported && (counts.archived > 0 || activeFilter === "archived") && {
          id: "show-archived",
          testID: "filter-archived",
          label: "Archived",
          value: counts.archived ? String(counts.archived) : undefined,
          selected: activeFilter === "archived",
          onPress: () => { setFilter("archived"); void refreshArchived(); },
        },
      ],
    },
    {
      id: "group",
      title: "Group by",
      items: isUnified ? [
        { id: "group-status", testID: "group-by-status", label: "Status", selected: unifiedGroupBy === "status", onPress: () => setUnifiedGroupBy("status") },
        { id: "group-machine", testID: "group-by-machine", label: "Machine and project", selected: unifiedGroupBy === "machine", onPress: () => setUnifiedGroupBy("machine") },
      ] : [
        { id: "group-project", testID: "sessions-group-by-project", label: "Project", selected: groupBy === "project", onPress: () => setGroupBy("project") },
        { id: "group-status", testID: "sessions-group-by-status", label: "Status", selected: groupBy === "status", onPress: () => setGroupBy("status") },
      ],
    },
    {
      id: "go",
      title: "Open",
      items: [
        hasIssuesPipeline && { id: "issues", testID: "sessions-issues-button", label: "Issues", icon: (color) => <CircleDot size={19} color={color} strokeWidth={1.8} />, onPress: openIssues },
        showAutomationsShortcut && { id: "automations", testID: "sessions-automations-button", label: "Automations", icon: (color) => <CalendarClock size={19} color={color} strokeWidth={1.8} />, onPress: () => router.push("/automations") },
        canTransferNow && { id: "transfer", testID: "sessions-transfer-button", label: "Transfer workspace", icon: (color) => <ArrowRightLeft size={19} color={color} strokeWidth={1.8} />, onPress: () => openTransferForSession(app.sessions[0]?.id ?? null) },
      ],
    },
    {
      id: "manage",
      title: "Manage",
      items: [
        bulkEnabled && !selection.selecting && { id: "select", testID: "select-sessions", label: "Select sessions", disabled: !selectableRows.length, icon: (color) => <ListChecks size={19} color={color} strokeWidth={1.8} />, onPress: selection.begin },
        isUnified && menu.machines.paired.length > 0 && { id: "choose", testID: "bulk-choose-machine", label: "Choose a computer to select sessions", icon: (color) => <ListChecks size={19} color={color} strokeWidth={1.8} />, onPress: () => setSwitching(true) },
        !isUnified && !!host && { id: "machine", label: "Machine options", detail: hostName, icon: (color) => <MachineGlyph icon={current?.icon ?? "laptop"} color={color} size={19} />, onPress: () => { if (host) menu.open(host); } },
      ],
    },
  ];
  const hasMenu = menuGroups.some((group) => group.items.some(Boolean));

  const offlineBannerCount = unifiedModel?.hostBanners.filter(
    (b) => b.stage !== "connecting" && b.stage !== "reconnecting",
  ).length ?? 0;

  const reconnect = () => app.connection.restart("reconnect was chosen", true);
  const canStartLocalSession = Boolean(app.activeHost || menu.machines.paired.length > 0);
  const newButton = canStartLocalSession
    ? <GlassIconButton testID="new-session" label="New session" size={40} prominent icon={<Plus size={19} color={palette.accentInk} strokeWidth={2.1} />} onPress={() => router.push("/session/new")} />
    : null;

  // The Mac (or All machines & Cloud), search and the filters stay at the top as the list scrolls under them, fading away there.
  const header = (
    <View onLayout={({ nativeEvent }) => setHeaderHeight(nativeEvent.layout.height)} style={[styles.sticky, { paddingTop: insets.top }]}>
      <EdgeFade edge="top" height={headerHeight + 18} />
      {/* Solid behind the status area: the list fades under the header but is never drawn over the clock (#984). */}
      <View testID="top-bar-status" style={[styles.status, { height: insets.top, backgroundColor: palette.page }]} />
      <View style={styles.header}>
        {/* The Mac these sessions are on, or Unified "All machines & Cloud" trigger. */}
        <View style={[styles.topBar, large && styles.topBarWrap]} onLayout={({ nativeEvent }) => setTopBarBottom(nativeEvent.layout.y + nativeEvent.layout.height)}>
          {isUnified ? (
            <Pressable
              testID="unified-switcher-trigger"
              accessibilityRole="button"
              accessibilityLabel="Switch machine, all machines and cloud"
              accessibilityHint="Lists your paired machines and unified view"
              onPress={() => setSwitching(true)}
              style={styles.hostName}
            >
              {newInHeader ? null : <View style={[styles.unifiedIconBox, { backgroundColor: paletteTint(palette.accent, "24") ?? palette.raised }]}>
                <Layers size={18} color={palette.accent} strokeWidth={1.9} />
              </View>}
              <View style={styles.hostTitles}>
                <View style={styles.nameLine}>
                  <Text numberOfLines={large ? 2 : 1} maxFontSizeMultiplier={BAR_TITLE_MAX_SCALE} style={[styles.hostText, { color: palette.ink }]}>All machines and cloud</Text>
                  <ChevronDown size={16} color={palette.muted} strokeWidth={2} />
                </View>
                <View style={styles.unifiedSubtitle}>
                  <View style={[styles.unifiedDot, { backgroundColor: poolSummary.onlineCount > 0 ? palette.success : palette.muted }]} />
                  <Text numberOfLines={1} maxFontSizeMultiplier={BAR_TITLE_MAX_SCALE} style={[styles.unifiedSubtitleText, { color: palette.muted }]}>
                    {menu.machines.paired.length > 0 ? (
                      <>
                        <Text style={{ color: palette.muted }}>
                          {`${poolSummary.onlineCount} online`}
                        </Text>
                        {cloudStats.total > 0 ? ` · ${cloudStats.total} cloud` : ""}
                      </>
                    ) : cloudStats.total > 0 ? (
                      `${cloudStats.total} cloud`
                    ) : (
                      "0 online"
                    )}
                    {offlineBannerCount > 0 ? (
                      <Text style={{ color: palette.warning }}>{` · ${offlineBannerCount} offline`}</Text>
                    ) : null}
                  </Text>
                </View>
              </View>
            </Pressable>
          ) : (
            /* The Mac's name with a chevron, and beneath it the connection in the words every screen uses (#983).
               A tap opens "Switch machine"; a long press, like "…", opens its actions (PRO-465, 22.08). */
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Switch machine, ${hostName}`}
              accessibilityHint="Lists your paired machines"
              accessibilityValue={{ text: connectionWords(state, words) ?? undefined }}
              accessibilityActions={[{ name: "options", label: "Machine options" }]}
              onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "options" && host) menu.open(host); }}
              onPress={() => setSwitching(true)}
              onLongPress={() => { if (host) menu.open(host); }}
              style={styles.hostName}
            >
              {/* The name matters more than the drawing of it, where four buttons leave little room. */}
              {newInHeader && (state === "waiting" || state === "held") ? null : <MachineGlyph icon={current?.icon ?? "laptop"} color={palette.ink} size={21} />}
              <View style={styles.hostTitles}>
                <View style={styles.nameLine}>
                  <Text numberOfLines={large ? 2 : 1} maxFontSizeMultiplier={BAR_TITLE_MAX_SCALE} style={[styles.hostText, { color: palette.ink }]}>{hostName}</Text>
                  <ChevronDown size={16} color={palette.muted} strokeWidth={2} />
                </View>
                <ConnectionLine state={state} maxFontSizeMultiplier={BAR_TITLE_MAX_SCALE} />
              </View>
            </Pressable>
          )}
          <View testID="sessions-top-bar-actions" style={styles.topBarActions}>
            {/* Only once the phone has really failed to reach the Mac: it keeps trying by itself meanwhile. With New session
                beside it there is no room for its words on a narrow phone: it is then a mark, and still said. */}
            {!isUnified && state === "waiting" ? newInHeader
              ? <GlassIconButton label="Try again" size={40} icon={<RotateCw size={18} color={palette.ink} strokeWidth={1.9} />} onPress={app.retryConnection} />
              : <Button label="Try again" kind="secondary" size="small" onPress={app.retryConnection} /> : null}
            {!isUnified && state === "held" ? newInHeader
              ? <GlassIconButton label="Reconnect" size={40} icon={<RotateCw size={18} color={palette.ink} strokeWidth={1.9} />} onPress={reconnect} />
              : <Button label="Reconnect" kind="secondary" size="small" onPress={reconnect} /> : null}
            {/* Before search, so that search and the menu stay where they are when it comes and goes. */}
            {newInHeader && !layout.isSplit && !selection.selecting && !offersNew ? newButton : null}
            <GlassIconButton label={searching ? "Close search" : "Search sessions"} size={40} icon={searching ? <X size={19} color={palette.ink} strokeWidth={1.8} /> : <Search size={19} color={palette.ink} strokeWidth={1.8} />} onPress={() => (searching ? closeSearch() : setSearching(true))} />
            {hasMenu ? <GlassIconButton testID="sessions-menu" label="View and more" size={40} icon={<MoreHorizontal size={20} color={palette.ink} strokeWidth={1.8} />} onPress={() => setMenuOpen(true)} /> : null}
            {layout.isSplit ? newButton : null}
          </View>
        </View>
        {bulkEnabled ? <SessionBulkActions selection={selection} count={selectableRows.length} hostName={hostName} /> : null}
        {searching ? (
          <View style={[styles.search, { backgroundColor: palette.raised }]}>
            <Search size={16} color={palette.muted} />
            <TextInput
              autoFocus
              value={query}
              onChangeText={setQuery}
              placeholder={isUnified ? "Search across all machines and cloud" : "Search titles, branches, projects"}
              placeholderTextColor={palette.faint}
              accessibilityLabel="Search sessions"
              autoCorrect={false}
              autoCapitalize="none"
              returnKeyType="search"
              clearButtonMode="while-editing"
              style={[styles.searchInput, { color: palette.ink }]}
            />
          </View>
        ) : null}
        {narrowed ? (
          <Pressable
            testID="sessions-narrowed"
            accessibilityRole="button"
            accessibilityLabel={`Showing ${narrowed}. Show all sessions`}
            hitSlop={6}
            onPress={showAll}
            style={({ pressed }) => [styles.chip, { backgroundColor: palette.raised, transform: [{ scale: pressed ? 0.97 : 1 }] }]}
          >
            <Text style={[styles.chipText, { color: palette.ink }]}>{narrowed}</Text>
            <X size={14} color={palette.muted} strokeWidth={2.2} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );

  const switcher = switching ? (
    <MachineSwitcher
      machines={menu.machines.paired}
      top={insets.top + topBarBottom + 4}
      allSelected={isUnified}
      onChooseAll={chooseAll}
      poolSummary={poolSummary}
      pooledByHostId={pooledByHostId}
      onChoose={choose}
      onAdd={() => { setSwitching(false); openPairing(); }}
      onClose={() => setSwitching(false)}
    />
  ) : null;

  // Opening goes to the computer it is on first: a page talks to the one in use.
  const reach = async (hostId: string | null): Promise<boolean> => {
    if (!hostId || hostId === app.activeHost?.id) return true;
    const target = app.hosts.find((candidate) => candidate.id === hostId);
    return !!target && app.connectHost(target);
  };
  const openChat = async (hostId: string, sessionId: string, tabId: string, title: string) => {
    if (!(await reach(hostId))) return;
    if (layout.isSplit) setSelectedSession({ sessionId, tabId, hostId, title });
    else router.push({ pathname: "/session/[sessionId]", params: { sessionId, tabId, hostId, title } });
  };
  const openTicket = ({ automationId, orgId }: { automationId: string; orgId: string }) => router.push({ pathname: "/automations/[automationId]", params: { automationId, orgId, source: "organization" } });
  const openThing = async (thing: DeskThing) => {
    if (thing.source === "chat") return openChat(thing.hostId, thing.row.session.id, thing.row.tabId, thing.title);
    if (thing.source === "cloud") return router.push({ pathname: "/cloud/[workspaceId]", params: { workspaceId: thing.workspaceId, orgId: thing.orgId, title: thing.title } });
    if (thing.source === "ticket") return openTicket(thing);
    if (thing.source === "bot" && thing.entry.kind !== "item") return openChat(thing.hostId, thing.entry.sessionId, thing.entry.tabId, thing.title);
    if (!(await reach(thing.hostId))) return;
    if (thing.source === "run") router.push({ pathname: "/run/[runId]", params: { runId: thing.run.id, sessionId: thing.run.lead.sessionId, hostId: thing.hostId } });
    else if (thing.entry.kind === "item") router.push({ pathname: "/bot/[botId]", params: { botId: thing.bot.id, item: String(thing.entry.item.number) } });
  };
  const readAgain = (hostId: string) => {
    if (hostId === activeHostId) void app.refreshSessions?.()?.catch?.(() => undefined);
    else void app.hostPool?.refreshAllSecondaries?.()?.catch?.(() => undefined);
    desk.again();
  };
  const lookAgain = () => {
    if (state !== "connected" && state !== "held") app.retryConnection();
    void (isUnified ? refreshUnified() : refreshAll()).catch(() => undefined);
    if (!isUnified) void catalog?.refresh?.();
    desk.again();
  };
  const deskRowOf = (thing: DeskThing | ReadyThing): ChatRow | null => (thing.hostId === activeHostId && "row" in thing ? thing.row : null);
  const glance = glanceFacts.machines || glanceFacts.limit
    ? <Glance {...glanceFacts} onMachines={() => router.navigate("/(tabs)")} onUsage={() => router.push("/stats")} />
    : null;
  // With nothing on this computer yet the page is about the first session, and says nothing else.
  const deskShown = deskOn && (isUnified || app.sessions.length > 0 || desk.things.length > 0);
  const frontDesk = deskShown ? (
    <FrontDesk
      // Another computer's queue is another queue: its rows do not say that they are no longer waiting.
      key={isUnified ? "all" : activeHostId}
      desk={desk}
      glance={glance}
      hereId={isUnified ? null : activeHostId}
      activeSessionId={layout.isSplit ? selectedSession?.sessionId : null}
      readyShown={readyShown}
      onReadyShown={setReadyShown}
      actionsFor={(thing) => { const row = deskRowOf(thing); return row ? rowActionsFor(row) : []; }}
      onLongPress={(row, hostId) => (hostId === activeHostId && lifecycle.canMutate ? () => setSheetRow(row) : undefined)}
      onOpen={(thing) => { void openThing(thing); }}
      onOpenReady={(thing: ReadyThing) => { if (thing.source === "ticket") openTicket(thing); else void openChat(thing.hostId, thing.row.session.id, thing.row.tabId, thing.row.title); }}
      onWorking={isUnified ? undefined : () => setLiveStatusFilter("running")}
      onLookAgain={lookAgain}
      onLookAtAll={isUnified ? undefined : chooseAll}
      onAnswered={readAgain}
    />
  ) : null;

  const mergedBanner = showMergedBanner && !selection.selecting ? (
    <MergedCleanupBanner
      count={mergedCandidates.length}
      busy={archivingMerged}
      onArchiveAll={() => { void handleArchiveAllMerged(); }}
      onDismiss={() => setBannerDismissed(true)}
    />
  ) : null;
  const pairingApprovalBanner = accountPairingSection || accountPairingError ? (
    <View style={{ paddingHorizontal: 16, paddingBottom: 12, gap: 10 }}>
      {accountPairingSection}
      {accountPairingError}
    </View>
  ) : null;
  const unifiedIntro = pairingApprovalBanner || frontDesk ? <>{pairingApprovalBanner}{frontDesk}</> : null;
  const listHeader = pairingApprovalBanner || frontDesk || mergedBanner ? <>{pairingApprovalBanner}{frontDesk}{mergedBanner}</> : undefined;

  const masterPane = (
    <View {...touches} style={[styles.screen, { backgroundColor: palette.page }]}>
      {header}
      {isUnified && unifiedModel ? (
        <UnifiedDashboardView
          model={unifiedModel}
          groupBy={unifiedGroupBy}
          onOpenHostSession={(item) => { void openUnifiedHostSession(item); }}
          onOpenCloudWorkspace={openUnifiedCloudWorkspace}
          onRetryHost={(hostId) => { void app.reconnectHost(hostId); }}
          onTransferHostSession={
            canTransfer
              ? (item) => {
                  if (item.hostRow) openTransferForSession(item.hostRow.sessionId);
                }
              : undefined
          }
          canTransfer={canTransfer}
          query={query}
          intro={unifiedIntro}
          contentPaddingTop={headerHeight + 4}
          contentPaddingBottom={bar + 84}
          scrollIndicatorTop={headerHeight}
          scrollIndicatorBottom={bar}
          refreshControl={
            <RefreshControl
              refreshing={unifiedPull.refreshing}
              onRefresh={unifiedPull.onRefresh}
              tintColor={palette.accent}
              progressViewOffset={headerHeight}
            />
          }
        />
      ) : (
        <SectionList
          sections={shownSections}
          keyExtractor={(item) => item.key}
          contentInsetAdjustmentBehavior="never"
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          stickySectionHeadersEnabled={false}
          style={{ backgroundColor: palette.page }}
          // The last row scrolls clear of the floating tab bar and of the button over it.
          contentContainerStyle={{ paddingTop: headerHeight + 4, paddingBottom: bar + 84 }}
          scrollIndicatorInsets={{ top: headerHeight, bottom: bar }}
          refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={palette.accent} progressViewOffset={headerHeight} />}
          ListHeaderComponent={listHeader}
          renderSectionHeader={({ section }) => {
            const Chevron = section.collapsed ? ChevronRight : ChevronDown;
            const liveGroup = liveStatusFromSectionKey(section.key);
            if (liveGroup) {
              const tone = liveStatusColor(liveGroup, palette);
              return (
                <Pressable
                  testID={`status-group-header-${liveGroup}`}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: !section.collapsed }}
                  accessibilityLabel={`${section.title} ${section.totalCount}`}
                  hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                  onPress={() => toggleSection(section.key)}
                  style={({ pressed }) => [styles.sectionLine, pressed && styles.sectionPressed]}
                >
                  <Chevron size={14} color={palette.muted} strokeWidth={2} />
                  <LiveStatusGroupIcon
                    status={liveGroup}
                    palette={palette}
                    size={14}
                    color={tone}
                    active={liveGroup === "running"}
                  />
                  <Text numberOfLines={1} style={[styles.section, styles.sectionText, { color: palette.ink }]}>
                    {section.title}
                  </Text>
                  <Text style={[styles.sectionCount, { color: palette.faint }]}>{section.totalCount}</Text>
                </Pressable>
              );
            }
            if (section.key === PINNED_SECTION || section.key === ASIDE_SECTION) {
              // Pinned, with a pin as the Mac's sidebar draws it (02.04); Set aside with its moon.
              const pinned = section.key === PINNED_SECTION;
              const Icon = pinned ? Pin : Moon;
              return (
                <Pressable
                  testID={pinned ? "section-header-pinned" : "section-header-set-aside"}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: !section.collapsed }}
                  accessibilityLabel={`${section.title} ${section.totalCount}`}
                  hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                  onPress={() => toggleSection(section.key)}
                  style={({ pressed }) => [styles.sectionLine, pressed && styles.sectionPressed]}
                >
                  <Chevron size={14} color={palette.muted} strokeWidth={2} />
                  <Icon size={12} color={palette.muted} strokeWidth={2} />
                  <Text numberOfLines={1} style={[styles.section, styles.sectionText, { color: palette.ink }]}>{section.title}</Text>
                  <Text style={[styles.sectionCount, { color: palette.faint }]}>{section.totalCount}</Text>
                </Pressable>
              );
            }
            return section.title
              ? (
                <Pressable
                  testID={`project-group-header-${section.key}`}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: !section.collapsed }}
                  accessibilityLabel={`${section.title} ${section.totalCount}`}
                  hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                  onPress={() => toggleSection(section.key)}
                  style={({ pressed }) => [styles.sectionLine, pressed && styles.sectionPressed]}
                >
                  <Chevron size={14} color={palette.muted} strokeWidth={2} />
                  <Text numberOfLines={1} style={[styles.section, styles.sectionText, { color: palette.ink }]}>{section.title}</Text>
                  <Text style={[styles.sectionCount, { color: palette.faint }]}>{section.totalCount}</Text>
                </Pressable>
              )
              : null;
          }}
          renderSectionFooter={({ section }) => <View style={section.collapsed ? styles.sectionGapCollapsed : styles.sectionGap} />}
          renderItem={({ item, index, section }) =>
            isCloudRow(item)
              ? (
                <CloudWorkspaceRow
                  item={item.item}
                  title={item.title}
                  cloud
                  first={index === 0}
                  last={index === section.data.length - 1}
                  onPress={() => openCloud(item)}
                  actions={pins.cloudActions(item.orgId, item.identity, item.title)}
                  style={styles.cloudRow}
                />
              )
              : !selection.selecting && (section.key === "needs" || liveStatusFromSectionKey(section.key) === "needs_attention") && item.needsYou
              ? (
                <WaitingRow
                  row={item}
                  active={layout.isSplit && selectedSession?.sessionId === item.session.id}
                  waiting={asks.askOf(item)}
                  busy={asks.answering === item.key}
                  disabled={!connected || asks.answering !== null}
                  error={asks.errors[item.key]}
                  first={index === 0}
                  last={index === section.data.length - 1}
                  actions={rowActionsFor(item)}
                  onLongPressSheet={lifecycle.canMutate ? () => setSheetRow(item) : undefined}
                  onOpen={() => open(item)}
                  onRespond={(optionId) => asks.respond(item, optionId)}
                  onAnswer={(answers) => asks.answer(item, answers)}
                />
              )
              : (
                <SessionListRow
                  row={item}
                  hostId={host?.id ?? ""}
                  first={index === 0}
                  last={index === section.data.length - 1}
                  inPinned={section.key === PINNED_SECTION}
                  active={layout.isSplit && selectedSession?.sessionId === item.session.id}
                  selected={selection.selecting ? selection.isSelected(item.session.id) : undefined}
                  selectionDisabled={selection.busy}
                  onToggleSelection={() => selection.toggle(item.session.id)}
                  actions={rowActionsFor(item)}
                  onLongPressSheet={lifecycle.canMutate ? () => setSheetRow(item) : undefined}
                  onRestore={lifecycle.canMutate && item.archived ? () => { void handleArchiveToggle(item, false); } : undefined}
                  onOpen={(tabId) => open(item, tabId)}
                />
              )
          }
          ListEmptyComponent={frontDesk ? undefined : empty}
        />
      )}

      {canStartLocalSession && !newInHeader && !layout.isSplit && !selection.selecting && !offersNew ? (
        <View pointerEvents="box-none" style={[styles.newWrap, { bottom: bar + (undoToast ? 76 : 14) }]}>
          <GlassIconButton testID="new-session" label="New session" size={56} prominent icon={<Plus size={26} color={palette.accentInk} strokeWidth={2} />} onPress={() => router.push("/session/new")} />
        </View>
      ) : null}

      {/* Undo Toast for Archive / Restore */}
      {undoToast ? (
        <View
          testID="archive-undo-toast"
          accessibilityLiveRegion="polite"
          style={[
            styles.toast,
            { bottom: bar + 12, backgroundColor: palette.card, borderColor: palette.border },
          ]}
        >
          <Text numberOfLines={1} style={[styles.toastText, { color: palette.ink }]}>
            {undoToast.message}
          </Text>
          <Pressable
            testID="archive-undo-button"
            accessibilityRole="button"
            accessibilityLabel={undoToast.undoLabel}
            disabled={undoBusy}
            onPress={() => { void handleUndoToast(); }}
            style={[styles.toastAction, { backgroundColor: paletteTint(palette.accent, "24") ?? palette.raised }]}
          >
            <Text style={[styles.toastActionText, { color: palette.accent }]}>
              {undoBusy ? "Undoing…" : undoToast.undoLabel}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss notification"
            hitSlop={8}
            onPress={dismissUndoToast}
          >
            <X size={15} color={palette.muted} />
          </Pressable>
        </View>
      ) : null}
    </View>
  );

  const detailPane = selectedSession ? (
    <Suspense fallback={<SplitDetailPlaceholder title="Loading session…" detail="Opening conversation." />}>
      <LazySessionDetailView
        key={`${selectedSession.hostId ?? ""}:${selectedSession.sessionId}`}
        sessionId={selectedSession.sessionId}
        tabId={selectedSession.tabId}
        hostId={selectedSession.hostId}
        title={selectedSession.title}
        embedded
        onSelectTab={(nextTabId) => {
          setSelectedSession((prev) => (prev ? { ...prev, tabId: nextTabId } : prev));
        }}
      />
    </Suspense>
  ) : null;

  return (
    <View style={[styles.screen, { backgroundColor: palette.page }]}>
      {menu.element}
      {switcher}
      <MenuSheet testID="sessions-menu-sheet" visible={menuOpen} title="Sessions" groups={menuGroups} onClose={() => setMenuOpen(false)} />
      {layout.isSplit ? (
        <AdaptiveSplitLayout
          testID="sessions-split-layout"
          options={{ splitMinWidth: FOLDABLE_SPLIT_MIN_WIDTH, minSplitHeight: MIN_SPLIT_HEIGHT }}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={toggleSidebar}
          master={masterPane}
          hasSelection={Boolean(selectedSession)}
          detail={detailPane}
          emptyDetail={
            <SplitDetailPlaceholder
              title="Select a session"
              detail="Choose a session from the sidebar to read its conversation and reply, or start a new one."
              icon={(color) => <Layers size={22} color={color} strokeWidth={1.7} />}
              actionLabel="New session"
              onAction={() => router.push("/session/new")}
            />
          }
        />
      ) : (
        masterPane
      )}

      {/* PRO-629 Lifecycle Modals & Sheets */}
      <SessionLifecycleSheet
        row={sheetRow}
        canPin={pins.supported}
        busy={lifecycle.busy}
        hostLabel={hostName}
        onRename={(row) => {
          setSheetRow(null);
          setRenameError(null);
          setRenameRow(row);
        }}
        onTogglePin={handleTogglePin}
        onToggleArchive={(row) => { void handleArchiveToggle(row, !row.archived); }}
        onDelete={handleStartDelete}
        onClose={() => setSheetRow(null)}
      />

      <RenameSessionSheet
        visible={renameRow !== null}
        currentTitle={renameRow?.title ?? ""}
        busy={lifecycle.busy}
        error={renameError}
        onSave={(nextTitle) => { void handleSaveRename(nextTitle); }}
        onClose={() => { setRenameRow(null); setRenameError(null); }}
      />

      <GuardedDeleteModal
        visible={deleteFlow !== null}
        sessionTitle={deleteFlow?.row.title ?? ""}
        quickChat={!!deleteFlow && isQuick(deleteFlow.row.session)}
        branch={deleteFlow?.row.branch ?? null}
        project={deleteFlow?.row.session.project ?? ""}
        hostName={hostName}
        loadingPreflight={deleteFlow?.loadingPreflight ?? false}
        preflight={deleteFlow?.preflight ?? null}
        preflightError={deleteFlow?.preflightError ?? null}
        deleting={deleteFlow?.deleting ?? false}
        deleteError={deleteFlow?.deleteError ?? null}
        onConfirm={(opts) => { void handleConfirmDelete(opts); }}
        onRetryPreflight={() => { if (deleteFlow) void runDeletePreflight(deleteFlow.row); }}
        onClose={() => setDeleteFlow(null)}
      />

      {/* PRO-637 Transfer workspace Sheet */}
      <TransferWorkspaceSheet
        visible={transferState.visible}
        api={app.api}
        sourceHostName={host ? menu.nameOf(host) : "This computer"}
        sessions={app.sessions}
        initialSessionId={transferState.sessionId}
        onClose={() => setTransferState({ visible: false, sessionId: null })}
        onOpenTransferredHost={(targetId) => {
          const target = menu.machines.paired.find((m) => m.id === targetId);
          if (target) {
            setDashboardMode("host");
            void app.connectHost(target.host);
          }
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  page: { paddingHorizontal: 24, justifyContent: "center", gap: 12 },
  flex: { flex: 1 },
  screen: { flex: 1 },
  sticky: { position: "absolute", top: 0, left: 0, right: 0, zIndex: 10, elevation: 10 },
  status: { position: "absolute", top: 0, left: 0, right: 0 },
  header: { gap: 10, paddingHorizontal: 16, paddingTop: 2, paddingBottom: 8 },
  topBar: { flexDirection: "row", alignItems: "center", gap: 10 },
  topBarWrap: { flexWrap: "wrap" },
  topBarActions: { flexDirection: "row", alignItems: "center", gap: 10, marginLeft: "auto", flexShrink: 0 },
  hostName: { flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 9, minHeight: 44 },
  hostTitles: { flexShrink: 1, minWidth: 0, gap: 1 },
  nameLine: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1, minWidth: 0 },
  hostText: { flexShrink: 1, fontSize: 17, fontWeight: "600", letterSpacing: -0.4 },
  unifiedIconBox: { width: 34, height: 34, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  unifiedSubtitle: { flexDirection: "row", alignItems: "center", gap: 5 },
  unifiedDot: { width: 7, height: 7, borderRadius: 3.5 },
  unifiedSubtitleText: { flexShrink: 1, ...typography.support, fontVariant: ["tabular-nums"] },
  chip: { alignSelf: "flex-start", minHeight: 32, flexDirection: "row", alignItems: "center", gap: 6, borderRadius: 10, paddingLeft: 12, paddingRight: 9 },
  chipText: { ...typography.body, fontWeight: "500" },
  newWrap: { position: "absolute", right: 16, zIndex: 15 },
  search: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44, borderRadius: 12, paddingHorizontal: 12 },
  searchInput: { flex: 1, fontSize: 16, paddingVertical: 8 },
  // A section's name over its card, in sentence case.
  section: { ...typography.heading, fontWeight: "600", marginTop: 8, marginBottom: 8, marginHorizontal: 20 },
  sectionLine: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32, marginTop: 6, marginBottom: 6, marginHorizontal: 20 },
  sectionPressed: { opacity: 0.65 },
  sectionText: { marginTop: 0, marginBottom: 0, marginHorizontal: 0, flexShrink: 1 },
  sectionCount: { ...typography.support, fontWeight: "400", fontVariant: ["tabular-nums"] },
  // A cloud row sits in the card its section's other rows do.
  cloudRow: { marginHorizontal: 16 },
  sectionGap: { height: 10 },
  sectionGapCollapsed: { height: 2 },
  toast: {
    position: "absolute",
    left: 16,
    right: 16,
    zIndex: 20,
    elevation: 20,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  toastText: { flex: 1, ...typography.body, fontWeight: "500" },
  toastAction: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8 },
  toastActionText: { ...typography.body, fontWeight: "600" },
});

// Laid out again when the text size changes while the app is open (PRO-601).
export default withTextSizePage(SessionsScreen);
