import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, AppState, Pressable, RefreshControl, ScrollView, SectionList, StyleSheet, Text, TextInput, View } from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import { Archive, ChevronDown, MoreHorizontal, Pin, Plus, Search, X } from "lucide-react-native";
import type { ManualStatus } from "@terminalx/portable/manualStatus";
import type { SessionDeletePreflight, SessionSummary } from "@mobile/data/host-api";
import {
  chatRows,
  filterCounts,
  isCloudRow,
  LIST_FILTERS,
  listSections,
  MANUAL_STATUS_FILTERS,
  manualStatusCounts,
  PINNED_SECTION,
  SESSION_LIST_FILTERS,
  sessionFilterCounts,
  withPinnedCloud,
  type ChatRow,
  type CloudPinRow,
  type ManualStatusFilter,
  type SessionListFilter,
} from "@mobile/data/session-list";
import { useSessionLifecycle } from "@mobile/data/use-session-lifecycle";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import { pinnedCloudRows } from "@mobile/cloud/pins";
import { useApp } from "@mobile/state/AppProvider";
import { useHostWords } from "@mobile/state/host-words";
import { useMacPins } from "@mobile/state/mac-pins";
import { connectionUsable, connectionWords, useConnectionState } from "@mobile/state/connection-view";
import { Button, EmptyState } from "@mobile/ui/primitives";
import { ConnectionLine } from "@mobile/ui/ConnectionLine";
import { usePullRefresh } from "@mobile/ui/pull-refresh";
import { MachineGlyph, useDeviceMenu } from "@mobile/ui/DeviceMenu";
import { MachineSwitcher } from "@mobile/ui/MachineSwitcher";
import { requestPairing } from "@mobile/state/pairing-request";
import type { PairedMachine } from "@mobile/state/machines";
import { GlassIconButton } from "@mobile/ui/glass";
import { SessionListRow } from "@mobile/ui/SessionListRow";
import { CloudWorkspaceRow } from "@mobile/ui/CloudWorkspaceRow";
import { EdgeFade } from "@mobile/ui/EdgeFade";
import { GuardedDeleteModal } from "@mobile/ui/lifecycle/GuardedDeleteModal";
import { ManualStatusIcon, ManualStatusSheet, manualStatusColor } from "@mobile/ui/lifecycle/ManualStatusSheet";
import { MERGED_CLEANUP_THRESHOLD, MergedCleanupBanner, mergedCleanupCandidates } from "@mobile/ui/lifecycle/MergedCleanupBanner";
import { RenameSessionSheet } from "@mobile/ui/lifecycle/RenameSessionSheet";
import { SessionLifecycleSheet } from "@mobile/ui/lifecycle/SessionLifecycleSheet";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import type { RowAction } from "@mobile/ui/row-actions";
import { newSessionInBar, useTabBarInset } from "@mobile/ui/tab-bar-inset";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLargeText, withTextSizePage } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";

/** The filter last chosen, for as long as the app runs. */
const chosen: { filter: SessionListFilter; manualStatus: ManualStatusFilter } = { filter: "all", manualStatus: "all" };
const rememberFilter = (filter: SessionListFilter) => { chosen.filter = filter; };
const rememberManualStatus = (manualStatus: ManualStatusFilter) => { chosen.manualStatus = manualStatus; };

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
  const [manualStatusFilter, setManualStatusFilterState] = useState<ManualStatusFilter>(() => chosen.manualStatus);
  const setManualStatusFilter = (next: ManualStatusFilter) => { rememberManualStatus(next); setManualStatusFilterState(next); };
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const insets = useSafeAreaInsets();
  const large = useLargeText();
  const bar = useTabBarInset();
  const [headerHeight, setHeaderHeight] = useState(insets.top + 104);
  const [switching, setSwitching] = useState(false);
  // Where the top bar ends, for the dropdown under the name.
  const [topBarBottom, setTopBarBottom] = useState(48);

  // PRO-629 lifecycle UI state
  const [archivedState, setArchivedState] = useState<{ hostId: string | null; sessions: SessionSummary[] }>({ hostId: null, sessions: [] });
  const [sheetRow, setSheetRow] = useState<ChatRow | null>(null);
  const [renameRow, setRenameRow] = useState<ChatRow | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [statusRow, setStatusRow] = useState<ChatRow | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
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
    onChanged: () => { void refreshAll(); },
  });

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
  const snapshot = useCatalogSnapshot(catalog);
  const anyCloudPinned = Object.keys(pins.cloud).length > 0;
  // The cloud list is read when the Sessions list shows pinned cloud projects, as the Cloud tab reads it when it opens.
  useFocusEffect(useCallback(() => { if (anyCloudPinned) void catalog?.refresh(); }, [anyCloudPinned, catalog]));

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
  const activeManualStatus: ManualStatusFilter = lifecycle.supported ? manualStatusFilter : "all";

  // Words typed in the search: results stay by project, pinned ones among them with their pin.
  const querying = query.trim().length > 0;
  const rows = useMemo(() => chatRows(allSessions, query), [allSessions, query]);
  const cloudRows = useMemo(() => pinnedCloudRows(snapshot, pins.cloud), [pins.cloud, snapshot]);
  const counts = useMemo(() => sessionFilterCounts(rows), [rows]);
  const baseCounts = useMemo(() => filterCounts(rows), [rows]);
  const statusCounts = useMemo(
    () => manualStatusCounts(rows, { includeArchived: activeFilter === "archived" }),
    [activeFilter, rows],
  );
  const sections = useMemo(
    () =>
      withPinnedCloud(
        listSections(rows, activeFilter, querying, { manualStatus: activeManualStatus }),
        cloudRows,
        activeFilter,
        querying,
      ),
    [activeFilter, activeManualStatus, cloudRows, querying, rows],
  );
  const mergedCandidates = useMemo(() => mergedCleanupCandidates(rows), [rows]);

  // Re-open banner if a fresh set of merged candidates appears after host switch.
  useEffect(() => {
    setBannerDismissed(false);
  }, [activeHostId]);

  if (!app.activeHost) {
    return (
      <View style={[styles.page, { backgroundColor: palette.page }]}>
        <EmptyState title="Choose a computer" detail="Connect to a paired computer before opening its sessions." />
        <Button label="Open Machines" onPress={() => router.navigate("/(tabs)")} />
      </View>
    );
  }

  const host = app.activeHost;
  const open = (row: ChatRow, tabId = row.tabId) => router.push({ pathname: "/session/[sessionId]", params: { sessionId: row.session.id, tabId, hostId: host.id, title: row.title } });
  const openCloud = (row: CloudPinRow) => router.push({ pathname: "/cloud/[workspaceId]", params: { workspaceId: row.item.workspace.id, orgId: row.orgId, title: row.title } });
  const closeSearch = () => { setQuery(""); setSearching(false); };
  const hostName = menu.nameOf(host);
  const current = menu.machines.paired.find((machine) => machine.id === host.id);

  // Another machine: connect to it, and this list shows its sessions (PRO-465).
  const choose = (machine: PairedMachine) => {
    setSwitching(false);
    if (machine.active) return;
    closeSearch();
    setSheetRow(null);
    setRenameRow(null);
    setStatusRow(null);
    setDeleteFlow(null);
    dismissUndoToast();
    void app.connectHost(machine.host);
  };

  // --- PRO-629 Lifecycle Handlers (Driver + sessionLifecycle only) ---
  const handleQuickStatus = async (row: ChatRow, nextStatus: ManualStatus) => {
    const result = await lifecycle.setStatus(row.session.id, nextStatus);
    if (!result.done) {
      Alert.alert("Couldn't update status", result.message);
      return;
    }
    setSheetRow(null);
  };

  const handleSaveStatus = async (nextStatus: ManualStatus | null) => {
    if (!statusRow) return;
    setStatusError(null);
    const result = await lifecycle.setStatus(statusRow.session.id, nextStatus);
    if (!result.done) {
      setStatusError(result.message);
      return;
    }
    setStatusRow(null);
  };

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
        { name: "set-status", label: "Set Status", run: () => { setStatusError(null); setStatusRow(row); } },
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

  const empty = connected && app.loadingSessions && !allSessions.length
    ? <EmptyState title="Loading sessions" detail={`Reading summaries from ${words.your}.`} />
    : query.trim() && !rows.length
      ? <EmptyState title="No matches" detail="No session's title, branch, project or tabs have those words." />
      : activeFilter === "archived"
        ? <EmptyState title="No archived sessions" detail="Sessions you archive appear here and can be restored anytime." />
        : activeManualStatus !== "all" && rows.length
          ? <EmptyState title="No sessions with this status" detail="Change the workflow status filter or set a session's status from its menu." />
          : activeFilter === "needs" && rows.length
            ? <EmptyState title="Nothing waits for you" detail="Sessions waiting for your answer or approval will appear here." />
            : activeFilter === "working" && rows.length
              ? <EmptyState title="Nothing is working" detail="Sessions whose agent is working will appear here." />
              : connected
                ? <EmptyState title="No sessions" detail={`Sessions running on ${words.this} will appear here.`} />
                : <EmptyState title="No saved sessions" detail={`${words.This}'s sessions appear here once the phone connects.`} />;

  const waiting = activeFilter === "needs" && counts.needs
    ? <Text style={[styles.footnote, { color: palette.muted }]}>{counts.needs === 1 ? "1 session is waiting for you." : `${counts.needs} sessions are waiting for you.`}</Text>
    : undefined;

  const filterItems = lifecycle.supported ? SESSION_LIST_FILTERS : LIST_FILTERS;
  const showMergedBanner =
    lifecycle.canMutate &&
    activeFilter !== "archived" &&
    !querying &&
    !bannerDismissed &&
    mergedCandidates.length >= MERGED_CLEANUP_THRESHOLD;

  // The Mac, search and the filters stay at the top as the list scrolls under them, fading away there.
  const header = (
    <View onLayout={({ nativeEvent }) => setHeaderHeight(nativeEvent.layout.height)} style={[styles.sticky, { paddingTop: insets.top }]}>
      <EdgeFade edge="top" height={headerHeight + 28} />
      {/* Solid behind the status area: the list fades under the header but is never drawn over the clock (#984). */}
      <View testID="top-bar-status" style={[styles.status, { height: insets.top, backgroundColor: palette.page }]} />
      <View style={styles.header}>
        {/* The Mac these sessions are on. */}
        <View style={[styles.topBar, large && styles.topBarWrap]} onLayout={({ nativeEvent }) => setTopBarBottom(nativeEvent.layout.y + nativeEvent.layout.height)}>
          {/* The Mac's name with a chevron, and beneath it the connection in the words every screen uses (#983).
              A tap opens "Switch machine"; a long press, like "…", opens its actions (PRO-465, 22.08). */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Switch machine, ${hostName}`}
            accessibilityHint="Lists your paired machines"
            accessibilityValue={{ text: connectionWords(state, words) ?? undefined }}
            accessibilityActions={[{ name: "options", label: "Machine options" }]}
            onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "options") menu.open(host); }}
            onPress={() => setSwitching(true)}
            onLongPress={() => menu.open(host)}
            style={styles.hostName}
          >
            <MachineGlyph icon={current?.icon ?? "laptop"} color={palette.ink} size={21} />
            <View style={styles.hostTitles}>
              <View style={styles.nameLine}>
                <Text numberOfLines={1} style={[styles.hostText, { color: palette.ink }]}>{hostName}</Text>
                <ChevronDown size={16} color={palette.muted} strokeWidth={2} />
              </View>
              <ConnectionLine state={state} />
            </View>
          </Pressable>
          <View style={styles.flex} />
          {/* Only once the phone has really failed to reach the Mac: it keeps trying by itself meanwhile. */}
          {state === "waiting" ? <Button label="Try again" kind="secondary" onPress={app.retryConnection} style={styles.retry} /> : null}
          {state === "held" ? <Button label="Reconnect" kind="secondary" onPress={() => app.connection.restart("reconnect was chosen", true)} style={styles.retry} /> : null}
          <GlassIconButton label={searching ? "Close search" : "Search sessions"} size={40} icon={searching ? <X size={20} color={palette.ink} strokeWidth={1.6} /> : <Search size={20} color={palette.ink} strokeWidth={1.6} />} onPress={() => (searching ? closeSearch() : setSearching(true))} />
          {/* Where the tab bar has no New session (Android): start one from here. */}
          {newSessionInBar() ? null : <GlassIconButton label="New session" size={40} icon={<Plus size={20} color={palette.ink} strokeWidth={1.8} />} onPress={() => router.push("/session/new")} />}
          <GlassIconButton label="Machine options" size={40} icon={<MoreHorizontal size={20} color={palette.ink} strokeWidth={1.8} />} onPress={() => menu.open(host)} />
        </View>
        {searching ? (
          <View style={[styles.search, { backgroundColor: palette.raised, borderColor: palette.border }]}>
            <Search size={16} color={palette.muted} />
            <TextInput
              autoFocus
              value={query}
              onChangeText={setQuery}
              placeholder="Search titles, branches, projects"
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
        {/* What the phone is opened for: everything, what waits on you, what is working, plus Archived (PRO-629). */}
        <View accessibilityRole="tablist" style={styles.filters}>
          {filterItems.map((item) => {
            const on = activeFilter === item.id;
            const count = lifecycle.supported ? counts[item.id] : baseCounts[item.id as keyof typeof baseCounts];
            return (
              <Pressable
                key={item.id}
                testID={`filter-${item.id}`}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                accessibilityLabel={`${item.label}, ${count}`}
                hitSlop={{ top: 5, bottom: 5 }}
                onPress={() => {
                  setFilter(item.id);
                  if (item.id === "archived") void refreshArchived();
                }}
                style={[styles.filter, { backgroundColor: on ? palette.ink : palette.raised }]}
              >
                <View style={styles.filterInner}>
                  {item.id === "archived" ? <Archive size={13} color={on ? palette.page : palette.muted} strokeWidth={2} /> : null}
                  <Text style={[styles.filterText, { color: on ? palette.page : palette.ink }]}>
                    {item.label}
                    <Text style={styles.filterCount}>{`  ${count}`}</Text>
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
        {/* Optional Manual Workflow Status filter chip bar (PRO-629). */}
        {lifecycle.supported ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.statusFilters}
            accessibilityRole="tablist"
            accessibilityLabel="Workflow status filter"
          >
            {MANUAL_STATUS_FILTERS.map((item) => {
              const on = activeManualStatus === item.id;
              const statusId: ManualStatus | null = item.id === "all" ? null : item.id;
              const count = statusId !== null ? statusCounts[statusId] : null;
              const tone = statusId !== null ? manualStatusColor(statusId, palette) : palette.ink;
              return (
                <Pressable
                  key={item.id}
                  testID={`manual-status-filter-${item.id}`}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: on }}
                  accessibilityLabel={count !== null ? `${item.label}, ${count}` : item.label}
                  onPress={() => setManualStatusFilter(item.id)}
                  style={[
                    styles.statusChip,
                    on
                      ? {
                          backgroundColor: statusId !== null ? (paletteTint(tone, "24") ?? palette.selected) : palette.selected,
                          borderColor: statusId !== null ? (paletteTint(tone, "57") ?? palette.border) : palette.border,
                        }
                      : { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  {statusId !== null ? <ManualStatusIcon status={statusId} size={12} color={tone} /> : null}
                  <Text style={[styles.statusChipText, { color: on && statusId !== null ? tone : palette.ink }]}>
                    {item.label}
                    {count !== null && count > 0 ? <Text style={styles.filterCount}>{` ${count}`}</Text> : null}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
      </View>
    </View>
  );

  const switcher = switching ? (
    <MachineSwitcher
      machines={menu.machines.paired}
      top={insets.top + topBarBottom + 4}
      onChoose={choose}
      onAdd={() => { setSwitching(false); openPairing(); }}
      onClose={() => setSwitching(false)}
    />
  ) : null;

  const listHeader = showMergedBanner ? (
    <MergedCleanupBanner
      count={mergedCandidates.length}
      busy={archivingMerged}
      onArchiveAll={() => { void handleArchiveAllMerged(); }}
      onDismiss={() => setBannerDismissed(true)}
    />
  ) : undefined;

  return (
    <View style={[styles.screen, { backgroundColor: palette.page }]}>
      {menu.element}
      {switcher}
      {header}
      <SectionList
        sections={sections}
        keyExtractor={(item) => item.key}
        contentInsetAdjustmentBehavior="never"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        stickySectionHeadersEnabled={false}
        style={{ backgroundColor: palette.page }}
        // The last row scrolls clear of the floating tab bar.
        contentContainerStyle={{ paddingTop: headerHeight + 4, paddingBottom: bar + 24 }}
        scrollIndicatorInsets={{ top: headerHeight, bottom: bar }}
        refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={palette.accent} progressViewOffset={headerHeight} />}
        ListHeaderComponent={listHeader}
        renderSectionHeader={({ section }) =>
          section.key === PINNED_SECTION
            // Pinned, with a pin as the Mac's sidebar draws it (02.04).
            ? (
              <View accessibilityRole="header" accessibilityLabel="Pinned" style={styles.sectionLine}>
                <Pin size={12} color={palette.muted} strokeWidth={2} />
                <Text numberOfLines={1} style={[styles.section, styles.sectionText, { color: palette.muted }]}>{section.title}</Text>
              </View>
            )
            : section.title
              ? <Text accessibilityRole="header" numberOfLines={1} style={[styles.section, { color: palette.muted }]}>{section.title}</Text>
              : null
        }
        renderSectionFooter={() => <View style={styles.sectionGap} />}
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
            : (
              <SessionListRow
                row={item}
                hostId={host.id}
                first={index === 0}
                last={index === section.data.length - 1}
                inPinned={section.key === PINNED_SECTION}
                actions={rowActionsFor(item)}
                showManualStatus={lifecycle.supported}
                onLongPressSheet={lifecycle.canMutate ? () => setSheetRow(item) : undefined}
                onRestore={lifecycle.canMutate && item.archived ? () => { void handleArchiveToggle(item, false); } : undefined}
                onOpen={(tabId) => open(item, tabId)}
              />
            )
        }
        ListFooterComponent={waiting}
        ListEmptyComponent={empty}
      />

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

      {/* PRO-629 Lifecycle Modals & Sheets */}
      <SessionLifecycleSheet
        row={sheetRow}
        canPin={pins.supported}
        busy={lifecycle.busy}
        hostLabel={hostName}
        onQuickStatus={(row, status) => { void handleQuickStatus(row, status); }}
        onOpenStatusPicker={(row) => {
          setSheetRow(null);
          setStatusError(null);
          setStatusRow(row);
        }}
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

      <ManualStatusSheet
        visible={statusRow !== null}
        sessionTitle={statusRow?.title ?? ""}
        currentStatus={statusRow?.manualStatus ?? null}
        busy={lifecycle.busy}
        error={statusError}
        hostLabel={hostName}
        onSelect={(status) => { void handleSaveStatus(status); }}
        onClose={() => { setStatusRow(null); setStatusError(null); }}
      />

      <GuardedDeleteModal
        visible={deleteFlow !== null}
        sessionTitle={deleteFlow?.row.title ?? ""}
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
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, paddingHorizontal: 24, justifyContent: "center", gap: 12 },
  flex: { flex: 1 },
  screen: { flex: 1 },
  sticky: { position: "absolute", top: 0, left: 0, right: 0, zIndex: 10, elevation: 10 },
  status: { position: "absolute", top: 0, left: 0, right: 0 },
  header: { gap: 10, paddingHorizontal: 16, paddingTop: 2, paddingBottom: 8 },
  topBar: { flexDirection: "row", alignItems: "center", gap: 10 },
  topBarWrap: { flexWrap: "wrap" },
  hostName: { flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 9, minHeight: 44 },
  hostTitles: { flexShrink: 1, gap: 1 },
  nameLine: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1 },
  hostText: { flexShrink: 1, fontSize: 17, fontWeight: "600", letterSpacing: -0.4 },
  search: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 40, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12 },
  searchInput: { flex: 1, fontSize: 16, paddingVertical: 8 },
  filters: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  filter: { minHeight: 34, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 6, justifyContent: "center" },
  filterInner: { flexDirection: "row", alignItems: "center", gap: 5 },
  filterText: { fontSize: 14, fontWeight: "600", fontVariant: ["tabular-nums"] },
  filterCount: { opacity: 0.6 },
  statusFilters: { flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 1 },
  statusChip: {
    minHeight: 30,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 5,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  statusChipText: { fontSize: 12.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  retry: { minHeight: 34, paddingHorizontal: 14 },
  // A section's name over its card, as 22.04: small capitals, quiet.
  section: { fontSize: 12, fontWeight: "600", letterSpacing: 0.8, textTransform: "uppercase", marginTop: 8, marginBottom: 8, marginHorizontal: 20 },
  sectionLine: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 8, marginBottom: 8, marginHorizontal: 20 },
  sectionText: { marginTop: 0, marginBottom: 0, marginHorizontal: 0, flexShrink: 1 },
  // A cloud row sits in the card its section's other rows do.
  cloudRow: { marginHorizontal: 16 },
  sectionGap: { height: 10 },
  footnote: { fontSize: 14, textAlign: "center", marginTop: 8 },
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
  toastText: { flex: 1, fontSize: 13.5, fontWeight: "500" },
  toastAction: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8 },
  toastActionText: { fontSize: 13, fontWeight: "600" },
});

// Laid out again when the text size changes while the app is open (PRO-601).
export default withTextSizePage(SessionsScreen);
