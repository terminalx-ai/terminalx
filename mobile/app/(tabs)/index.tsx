import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { useCameraPermissions } from "expo-camera";
import { useFocusEffect, useRouter } from "expo-router";
import { Cpu, Keyboard, Layers, MoreHorizontal, Plus, QrCode, Search, SlidersHorizontal, X } from "lucide-react-native";
import type { PairingProgress } from "@mobile/pairing/pair";
import {
  chatRows,
  listSections,
  LIVE_STATUS_FILTERS,
  liveStatusCounts,
  type ChatRow,
  type LiveStatusFilter,
  type LiveStatusGroup,
} from "@mobile/data/session-list";
import { useApp } from "@mobile/state/AppProvider";
import { SERVER_INSTALL_COMMAND, SERVER_QR_COMMAND, SERVER_QR_HELP, SERVER_QR_NOT_FOUND, type Machine, type MachineTone, type PairedMachine } from "@mobile/state/machines";
import { requestSplitSession } from "@mobile/state/split-session-handoff";
import { useConnectionState, type ConnectionState } from "@mobile/state/connection-view";
import type { HostPoolSnapshot } from "@mobile/transport/host-pool";
import { ConnectionLine } from "@mobile/ui/ConnectionLine";
import { usePullRefresh } from "@mobile/ui/pull-refresh";
import { Button, Card, EmptyState, Screen, SectionTitle } from "@mobile/ui/primitives";
import { AdaptiveSplitLayout } from "@mobile/components/stats-previews/AdaptiveSplitLayout";
import { FOLDABLE_SPLIT_MIN_WIDTH, MIN_SPLIT_HEIGHT } from "@mobile/ui/layout-breakpoints";
import { liveStatusColor, LiveStatusGroupIcon } from "@mobile/ui/RowStatusMark";
import { ScreenHeader } from "@mobile/ui/SessionChrome";
import { SessionListRow } from "@mobile/ui/SessionListRow";
import { SplitDetailPlaceholder, useAppViewportLayout } from "@mobile/ui/split-pane-context";
import { useTabBarInset } from "@mobile/ui/tab-bar-inset";
import { Spinner } from "@mobile/ui/Spinner";
import { TerminalXMark } from "@mobile/ui/TerminalXMark";
import { HEADING_MAX_POINTS, HEADING_SENTENCE_MAX_POINTS, maxScaleFor, withTextSizePage } from "@mobile/ui/text-size";
import { GlassIconButton } from "@mobile/ui/glass";
import { useTheme, type Palette } from "@mobile/ui/theme";
import { PairingScanner } from "@mobile/ui/PairingScanner";
import { DeviceOptionsButton, MachineGlyph, useDeviceMenu } from "@mobile/ui/DeviceMenu";
import { takePairingRequest } from "@mobile/state/pairing-request";
import { SshFleetSection } from "@mobile/components/fleet/SshFleetSection";
import { TransferWorkspaceSheet } from "@mobile/components/fleet/TransferWorkspaceSheet";
import { HostResourcesSheet } from "@mobile/components/stats-previews/HostResourcesSheet";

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

/**
 * Machines (#987): one list of every machine this phone knows, paired ones
 * first, then the account's machines that are not paired here. Every row has
 * the same menu, online or offline. One + in the title adds a machine.
 */
function MachinesScreen() {
  const app = useApp();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const tabBarInset = useTabBarInset();
  const router = useRouter();
  const [pairing, setPairing] = useState<"general" | "server" | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [canDrive, setCanDrive] = useState(false);
  const [hasStatsResources, setHasStatsResources] = useState(false);
  const [resourcesSheetOpen, setResourcesSheetOpen] = useState(false);
  const [transferSheet, setTransferSheet] = useState<{ visible: boolean; targetId: string | null }>({
    visible: false,
    targetId: null,
  });
  const [selectedMachineId, setSelectedMachineId] = useState<string | null>(null);
  const [detailStatusFilter, setDetailStatusFilter] = useState<LiveStatusFilter>("all");
  const [detailQuery, setDetailQuery] = useState("");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const layout = useAppViewportLayout({ sidebarCollapsed });
  const toggleSidebar = useCallback(() => setSidebarCollapsed((prev) => !prev), []);
  const poolSnapshot = useSyncExternalStore<HostPoolSnapshot>(
    app.hostPool ? app.hostPool.subscribe : noopPoolSubscribe,
    app.hostPool ? app.hostPool.getSnapshot : () => EMPTY_POOL_SNAPSHOT,
    () => EMPTY_POOL_SNAPSHOT,
  );
  const { session, refreshMachines, clearError } = app;
  const pairingOpen = pairing !== null;
  const openPairing = () => { app.clearError(); setPairing("general"); };
  const openServerPairing = () => { app.clearError(); setPairing("server"); };
  const closePairing = () => { app.clearError(); setPairing(null); };

  const connect = async (machine: PairedMachine) => {
    // Sessions is a sibling tab. dismissTo emits a stack POP_TO action, which
    // the tab navigator cannot handle when Machines is already at the root.
    if (await app.connectHost(machine.host)) {
      app.setDashboardMode?.("host");
      router.navigate("/(tabs)/sessions");
    }
  };
  const menu = useDeviceMenu({ onPairAgain: openPairing, onScanServer: openServerPairing, onConnect: (machine) => void connect(machine) });
  const state = useConnectionState(app);
  const pull = usePullRefresh(app.refreshMachines);
  const { paired, available, hidden } = menu.machines;

  useEffect(() => {
    const hostApi = app.api;
    if (!hostApi) {
      setCanDrive(false);
      setHasStatsResources(false);
      return;
    }
    let cancelled = false;
    const probe = () => {
      if (typeof hostApi.canDrive === "function") {
        void hostApi.canDrive().then((ok) => { if (!cancelled) setCanDrive(ok); }).catch(() => { if (!cancelled) setCanDrive(false); });
      } else {
        setCanDrive(false);
      }
      if (typeof hostApi.hasStatsResources === "function") {
        void hostApi.hasStatsResources().then((ok) => { if (!cancelled) setHasStatsResources(ok); }).catch(() => { if (!cancelled) setHasStatsResources(false); });
      } else {
        setHasStatsResources(false);
      }
    };
    probe();
    const unsub = typeof hostApi.onFeaturesChanged === "function" ? hostApi.onFeaturesChanged(probe) : undefined;
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [app.api, app.activeHost?.id, app.connectionStage]);

  // Read the account again each time the list comes into view: whether a machine is online must not be stale.
  useFocusEffect(useCallback(() => { if (session) void refreshMachines(); }, [refreshMachines, session]));
  // Sessions' "Add a machine" and "Pair again" land here with pairing open (PRO-465).
  useFocusEffect(useCallback(() => { if (takePairingRequest()) { clearError(); setPairing("general"); } }, [clearError]));

  const shownAvailable = showHidden ? [...available, ...hidden] : available;
  const allVisibleMachines: Machine[] = [...paired, ...shownAvailable];
  const selectedMachine =
    allVisibleMachines.find((m) => m.id === selectedMachineId)
    ?? paired.find((m) => m.active)
    ?? allVisibleMachines[0]
    ?? null;
  const activeSelectedMachineId = selectedMachine?.id ?? null;
  useEffect(() => {
    setDetailStatusFilter("all");
    setDetailQuery("");
  }, [activeSelectedMachineId]);
  const selectedIsPaired = selectedMachine?.kind === "paired";
  const selectedIsActive = selectedIsPaired && selectedMachine.active;
  const selectedHostSessions = useMemo(() => {
    if (!selectedMachine || selectedMachine.kind !== "paired") return [];
    if (selectedMachine.active) return app.sessions ?? [];
    return poolSnapshot.hosts[selectedMachine.id]?.sessions ?? [];
  }, [app.sessions, poolSnapshot.hosts, selectedMachine]);

  const selectedChatRows = useMemo(
    () => chatRows([...selectedHostSessions], detailQuery),
    [detailQuery, selectedHostSessions],
  );
  const selectedLiveCounts = useMemo(
    () => liveStatusCounts(selectedChatRows, { includeArchived: false }),
    [selectedChatRows],
  );
  const selectedSections = useMemo(
    () =>
      listSections(selectedChatRows, "all", detailQuery.trim().length > 0, {
        liveStatus: detailStatusFilter,
        groupBy: "project",
      }),
    [detailQuery, detailStatusFilter, selectedChatRows],
  );

  const add = <GlassIconButton label="Add a machine" icon={<Plus size={22} color={palette.ink} />} onPress={openPairing} testID="add-machine" />;
  const sheet = <PairingSheet key={pairing ?? "closed"} visible={pairingOpen} server={pairing === "server"} progress={app.pairingProgress ?? null} error={app.error} onClearError={app.clearError} onClose={closePairing} onPair={async (code) => { await app.pairCode(code); setPairing(null); }} />;
  const retry = () => session ? app.refreshMachines() : app.retryPairing().catch(() => undefined);
  // A machine of the account asks before it lets this phone in: what to compare there, with no pairing sheet open.
  const approvalCard = app.pairingProgress && !pairingOpen ? <PairingApproval progress={app.pairingProgress} /> : null;
  const errorCard = app.error && !pairingOpen ? <Card style={[styles.errorPanel, { borderColor: `${palette.danger}66` }]}><Text style={[styles.errorTitle, { color: palette.ink }]}>Couldn’t finish that</Text><Text style={[styles.detail, { color: palette.muted }]}>{app.error}</Text><Button label="Retry" kind="secondary" onPress={() => void retry()} /></Card> : null;

  if (!app.ready) return <Screen title="Machines" maxWidth={520}><EmptyState title="Loading" detail="Reading this phone’s saved machines." /></Screen>;
  if (!session && !paired.length) {
    return <>
      <Screen title="Machines" titleActions={add} maxWidth={480} aboveTitle={<View style={styles.logo}><TerminalXMark testID="terminalx-mark" /></View>} contentContainerStyle={styles.signedOut}>
        <Text maxFontSizeMultiplier={HERO_TITLE_MAX_SCALE} style={[styles.heroTitle, { color: palette.ink }]}>Your work, away from your desk</Text>
        <Text maxFontSizeMultiplier={HERO_DETAIL_MAX_SCALE} style={[styles.heroDetail, { color: palette.muted }]}>Sign in to see the machines on your TerminalX account, or tap + to pair with a QR code.</Text>
        <Button label={app.signingIn ? "Signing in…" : "Sign in"} disabled={app.signingIn} accessibilityState={{ disabled: app.signingIn, busy: app.signingIn }} icon={app.signingIn ? (color) => <Spinner size={16} color={color} /> : undefined} onPress={() => void app.signIn()} />
        {approvalCard}{errorCard}
      </Screen>
      {menu.element}
      {sheet}
    </>;
  }

  const openSessionFromMachine = async (machine: PairedMachine, row: ChatRow, tabId = row.tabId) => {
    if (!machine.active) {
      if (machine.connectBlocked) {
        menu.open(machine);
        return;
      }
      const ok = await app.connectHost(machine.host);
      if (!ok) return;
    }
    app.setDashboardMode?.("host");
    requestSplitSession({
      sessionId: row.session.id,
      tabId,
      hostId: machine.id,
      title: row.title,
    });
    router.navigate("/(tabs)/sessions");
  };

  const masterList = (
    <Screen title="Machines" titleActions={add} refreshControl={session ? <RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={palette.accent} /> : undefined}>
      {approvalCard}{errorCard}
      {paired.length ? <Card>{paired.map((machine, index) => <MachineRow key={machine.id} machine={machine} connection={state} divided={index > 0} compact={layout.isSplit} selected={layout.isSplit && selectedMachine?.id === machine.id} onPress={() => {
        if (layout.isSplit) {
          setSelectedMachineId(machine.id);
          return;
        }
        if (machine.connectBlocked) menu.open(machine);
        else void connect(machine);
      }} onMenu={() => menu.open(machine)} />)}</Card> : null}

      {session && app.installationState === "reauthentication-required" ? <StateCard title="Sign in again to see your account’s machines" detail="For your security, pairing needs a recent sign-in." action="Sign in again" onPress={() => void app.signIn()} /> : null}
      {session && app.installationState === "approval-required" ? <StateCard title="Waiting for approval" detail="Approve this phone from your TerminalX account, then retry." action="Retry" onPress={() => void app.refreshMachines()} /> : null}
      {session && app.loadingMachines && !paired.length && !shownAvailable.length ? <EmptyState title="Loading" detail="Looking for machines on your account." /> : null}
      {shownAvailable.length ? <><SectionTitle>Available to pair</SectionTitle><Card>{shownAvailable.map((machine, index) => <MachineRow key={machine.id} machine={machine} divided={index > 0} compact={layout.isSplit} selected={layout.isSplit && selectedMachine?.id === machine.id} onPress={() => {
        if (layout.isSplit) {
          setSelectedMachineId(machine.id);
          return;
        }
        if (machine.terminalPairing) openServerPairing();
        else if (machine.pairBlocked) menu.open(machine);
        else void app.pairAvailable(machine.host);
      }} onMenu={() => menu.open(machine)} />)}</Card></> : null}
      {hidden.length ? <Pressable accessibilityRole="button" onPress={() => setShowHidden((value) => !value)} hitSlop={8} style={styles.link}><Text style={[styles.linkText, { color: palette.accent }]}>{showHidden ? "Hide the hidden machines" : `Show ${hidden.length} hidden ${hidden.length === 1 ? "machine" : "machines"}`}</Text></Pressable> : null}
      {!paired.length && !shownAvailable.length && !(session && app.loadingMachines) ? <EmptyState title="No machines yet" detail="Tap + to pair with the QR code in TerminalX on your computer. For a server, open its page there and choose Pair Phone (QR)." /> : null}
      {!session ? <Card style={styles.stateCard}><Text style={[styles.rowTitle, { color: palette.ink }]}>See every machine on your account</Text><Text style={[styles.detail, { color: palette.muted }]}>Sign in with the account you use in TerminalX on your computer.</Text><Button label={app.signingIn ? "Signing in…" : "Sign in"} disabled={app.signingIn} accessibilityState={{ disabled: app.signingIn, busy: app.signingIn }} icon={app.signingIn ? (color) => <Spinner size={16} color={color} /> : undefined} kind="secondary" onPress={() => void app.signIn()} /></Card> : null}

      {paired.length ? <Text style={[styles.note, { color: palette.muted }]}>The phone talks to one machine at a time. Tap another one to switch.</Text> : null}

      {/* PRO-643 Host Resources Monitor trigger (capability-gated on statsResources: 1) */}
      {app.activeHost && hasStatsResources ? (
        <Card style={styles.resourcesCard}>
          <View style={[styles.resourcesRow, layout.isSplit && styles.resourcesRowStacked]}>
            <View style={layout.isSplit ? styles.resourcesCopyStacked : styles.rowCopy}>
              <Text style={[styles.rowTitle, { color: palette.ink }]}>Host resources</Text>
              <Text style={[styles.rowDetail, { color: palette.muted }]}>
                {`Monitor CPU, RAM, and orphaned processes on ${menu.nameOf(app.activeHost)}.`}
              </Text>
            </View>
            <Button
              testID="machines-host-resources-trigger"
              label="Monitor"
              kind="secondary"
              size="small"
              icon={(color) => <Cpu size={14} color={color} />}
              onPress={() => setResourcesSheetOpen(true)}
            />
          </View>
        </Card>
      ) : null}

      {/* PRO-637 SSH Fleet & Workspace Transfer section (capability-gated on multiMachineTransfer: 1) */}
      {app.activeHost ? (
        <SshFleetSection
          api={app.api}
          hostName={menu.nameOf(app.activeHost)}
          canDrive={canDrive}
          onOpenTransfer={(targetId) => setTransferSheet({ visible: true, targetId: targetId ?? null })}
          onPairDiscoveredHost={() => openServerPairing()}
        />
      ) : null}
    </Screen>
  );

  const machineDetailPane = selectedMachine ? (
    <View testID="machine-split-detail" style={{ flex: 1, backgroundColor: palette.page }}>
      <ScreenHeader
        title={selectedMachine.name}
        subtitle={selectedIsActive && state !== "none" && state !== "held" && state !== "connected" ? <ConnectionLine state={state} /> : selectedMachine.state}
        trailing={
          <View style={styles.detailHeaderActions}>
            {selectedIsActive ? (
              <GlassIconButton
                testID="machine-detail-new-session"
                label="New session"
                size={40}
                icon={<Plus size={20} color={palette.ink} strokeWidth={1.9} />}
                onPress={() => router.push("/session/new")}
              />
            ) : null}
            {selectedIsActive && hasStatsResources ? (
              <GlassIconButton
                testID="machine-detail-resources"
                label="Host resources"
                size={40}
                icon={<Cpu size={18} color={palette.ink} strokeWidth={1.9} />}
                onPress={() => setResourcesSheetOpen(true)}
              />
            ) : null}
            {selectedIsActive ? (
              <GlassIconButton
                testID="machine-detail-settings"
                label="Machine settings"
                size={40}
                icon={<SlidersHorizontal size={18} color={palette.ink} strokeWidth={1.9} />}
                onPress={() => router.push("/machine-settings")}
              />
            ) : null}
            <GlassIconButton
              testID="machine-detail-options"
              label="Device options"
              size={40}
              icon={<MoreHorizontal size={18} color={palette.ink} strokeWidth={1.9} />}
              onPress={() => menu.open(selectedMachine)}
            />
          </View>
        }
      />

      {selectedIsPaired ? (
        selectedIsActive || selectedHostSessions.length > 0 ? (
          <View testID="machine-detail-sessions" style={styles.detailSessionsRoot}>
            {!selectedIsActive ? (
              <View style={[styles.switchBanner, { backgroundColor: palette.card, borderColor: palette.border }]}>
                <View style={styles.rowCopy}>
                  <Text style={[styles.rowTitle, { color: palette.ink }]}>Background machine preview</Text>
                  <Text style={[styles.detail, { color: palette.muted }]}>
                    Tap any session or switch now to make this your active machine.
                  </Text>
                </View>
                <Button
                  testID="machine-detail-primary-action"
                  label="Switch"
                  size="small"
                  onPress={() => {
                    if (selectedMachine.connectBlocked) menu.open(selectedMachine);
                    else void connect(selectedMachine);
                  }}
                />
              </View>
            ) : null}

            {/* Live status filter pills + search */}
            <View style={[styles.detailToolbar, { borderBottomColor: palette.border }]}>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.detailFilters}
              >
                {LIVE_STATUS_FILTERS.map((item) => {
                  const statusId: LiveStatusGroup | null = item.id === "all" ? null : item.id;
                  const on = detailStatusFilter === item.id;
                  const count = statusId !== null ? selectedLiveCounts[statusId] : selectedChatRows.length;
                  const tone = statusId !== null ? liveStatusColor(statusId, palette) : palette.ink;
                  return (
                    <Pressable
                      key={item.id}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: on }}
                      onPress={() => setDetailStatusFilter(item.id)}
                      style={[
                        styles.detailFilterChip,
                        { backgroundColor: on ? palette.selected : palette.raised },
                      ]}
                    >
                      {statusId ? (
                        <LiveStatusGroupIcon
                          status={statusId}
                          palette={palette}
                          size={13}
                          color={on ? tone : palette.muted}
                          active={statusId === "running" && count > 0}
                        />
                      ) : null}
                      <Text style={[styles.detailFilterText, { color: on ? palette.ink : palette.muted }]}>
                        {`${item.label} ${count}`}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
              <View style={[styles.detailSearch, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                <Search size={15} color={palette.muted} />
                <TextInput
                  value={detailQuery}
                  onChangeText={setDetailQuery}
                  placeholder={`Search sessions on ${selectedMachine.name}…`}
                  placeholderTextColor={palette.faint}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[styles.detailSearchInput, { color: palette.ink }]}
                />
                {detailQuery ? (
                  <Pressable onPress={() => setDetailQuery("")} hitSlop={8}>
                    <X size={14} color={palette.muted} />
                  </Pressable>
                ) : null}
              </View>
            </View>

            <ScrollView
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={[
                styles.detailSectionList,
                { paddingBottom: Math.max(insets.bottom, tabBarInset) + 28 },
              ]}
            >
              {selectedSections.length > 0 ? (
                selectedSections.map((section) => (
                  <View key={section.key} style={{ marginBottom: 10 }}>
                    {section.title ? (
                      <Text style={[styles.detailSectionHeading, { color: palette.muted }]}>
                        {`${section.title.toUpperCase()}  ${section.data.length}`}
                      </Text>
                    ) : null}
                    {section.data.map((item, index) => (
                      <SessionListRow
                        key={item.key}
                        row={item}
                        hostId={selectedMachine.id}
                        first={index === 0}
                        last={index === section.data.length - 1}
                        onOpen={(tabId) => { void openSessionFromMachine(selectedMachine, item, tabId); }}
                      />
                    ))}
                  </View>
                ))
              ) : (
                <View style={styles.detailEmptyWrap}>
                  <EmptyState
                    title={detailQuery || detailStatusFilter !== "all" ? "No matching sessions" : "No sessions yet"}
                    detail={
                      detailQuery || detailStatusFilter !== "all"
                        ? "Try clearing your search or status filter."
                        : `Start a new session on ${selectedMachine.name} to begin working.`
                    }
                  />
                  {selectedIsActive && !detailQuery && detailStatusFilter === "all" ? (
                    <Button
                      label="New session"
                      icon={(color) => <Plus size={16} color={color} />}
                      onPress={() => router.push("/session/new")}
                    />
                  ) : null}
                </View>
              )}
            </ScrollView>
          </View>
        ) : (
          <Screen maxWidth={560}>
            <Card style={styles.detailHeroCard}>
              <View style={styles.detailHeroTop}>
                <View style={[styles.detailIconBox, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                  <MachineGlyph icon={selectedMachine.icon} color={palette.ink} size={24} />
                </View>
                <View style={styles.rowCopy}>
                  <Text style={[styles.detailHeroTitle, { color: palette.ink }]}>{selectedMachine.name}</Text>
                  <Text style={[styles.rowDetail, { color: toneColor(selectedMachine.tone, palette) }]}>
                    {selectedMachine.state}
                  </Text>
                </View>
              </View>
              <Text style={[styles.detail, { color: palette.muted }]}>
                Connect to this machine to stream its live sessions and start new work.
              </Text>
              <View style={styles.detailActionsRow}>
                <Button
                  testID="machine-detail-primary-action"
                  label="Connect & load sessions"
                  icon={(color) => <Layers size={16} color={color} />}
                  onPress={() => {
                    if (selectedMachine.connectBlocked) menu.open(selectedMachine);
                    else void connect(selectedMachine);
                  }}
                />
                <Button label="Device options" kind="secondary" onPress={() => menu.open(selectedMachine)} />
              </View>
            </Card>
          </Screen>
        )
      ) : (
        <Screen maxWidth={560}>
          <Card style={styles.detailHeroCard}>
            <View style={styles.detailHeroTop}>
              <View style={[styles.detailIconBox, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                <MachineGlyph icon={selectedMachine.icon} color={palette.ink} size={24} />
              </View>
              <View style={styles.rowCopy}>
                <Text style={[styles.detailHeroTitle, { color: palette.ink }]}>{selectedMachine.name}</Text>
                <Text style={[styles.rowDetail, { color: toneColor(selectedMachine.tone, palette) }]}>
                  {selectedMachine.state}
                </Text>
              </View>
            </View>
            <Text style={[styles.detail, { color: palette.muted }]}>
              Pair this computer to view its sessions and run agents from here.
            </Text>
            <View style={styles.detailActionsRow}>
              <Button
                testID="machine-detail-primary-action"
                label={selectedMachine.terminalPairing ? "Scan server QR" : "Pair machine"}
                onPress={() => {
                  if (selectedMachine.terminalPairing) openServerPairing();
                  else if (selectedMachine.pairBlocked) menu.open(selectedMachine);
                  else void app.pairAvailable(selectedMachine.host);
                }}
              />
              <Button label="Device options" kind="secondary" onPress={() => menu.open(selectedMachine)} />
            </View>
          </Card>
        </Screen>
      )}
    </View>
  ) : null;

  return <>
    {layout.isSplit ? (
      <AdaptiveSplitLayout
        testID="machines-split-layout"
        options={{ splitMinWidth: FOLDABLE_SPLIT_MIN_WIDTH, minSplitHeight: MIN_SPLIT_HEIGHT }}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={toggleSidebar}
        master={masterList}
        hasSelection={Boolean(selectedMachine)}
        detail={machineDetailPane}
        emptyDetail={
          <SplitDetailPlaceholder
            title="Select a machine"
            detail="Choose a computer from the sidebar to inspect its connection, settings, and sessions, or tap + to pair a new one."
            actionLabel="Add a machine"
            onAction={openPairing}
          />
        }
      />
    ) : (
      masterList
    )}
    {menu.element}
    {sheet}
    <HostResourcesSheet
      visible={resourcesSheetOpen}
      api={app.activeHost && hasStatsResources ? app.api : null}
      hostName={app.activeHost ? menu.nameOf(app.activeHost) : "This computer"}
      onClose={() => setResourcesSheetOpen(false)}
    />
    <TransferWorkspaceSheet
      visible={transferSheet.visible}
      api={app.api}
      sourceHostName={app.activeHost ? menu.nameOf(app.activeHost) : "This computer"}
      sessions={app.sessions}
      initialTargetId={transferSheet.targetId}
      onClose={() => setTransferSheet({ visible: false, targetId: null })}
      onOpenTransferredHost={(targetId) => {
        const target = paired.find((m) => m.id === targetId);
        if (target) void connect(target);
      }}
    />
  </>;
}

/** One machine: tap to use it (or pair it); "…" or a long press for its menu. */
function MachineRow({ machine, connection, divided, compact = false, selected = false, onPress, onMenu }: { machine: Machine; connection?: ConnectionState; divided: boolean; compact?: boolean; selected?: boolean; onPress(): void; onMenu(): void }) {
  const { palette } = useTheme();
  const active = machine.kind === "paired" && machine.active;
  const pairable = machine.kind === "available" && machine.pairBlocked === null;
  // The row and its buttons are siblings, so each is its own accessibility element (a button inside a pressable row is hidden from VoiceOver).
  return <View style={[styles.hostRow, selected && { backgroundColor: palette.selected }, divided && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }]}>
    <Pressable testID={`machine-row-${machine.id}`} accessibilityRole="button" accessibilityLabel={`${machine.name}${active ? ", active" : ""}, ${machine.state}`} accessibilityActions={[{ name: "options", label: "Device options" }]} onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "options") onMenu(); }} onPress={onPress} onLongPress={onMenu} style={({ pressed }) => [styles.row, styles.hostRowMain, pressed && { backgroundColor: palette.raised }]}>
      <MachineGlyph icon={machine.icon} color={palette.ink} />
      <View style={styles.rowCopy}>
        <View style={styles.nameLine}>
          <Text numberOfLines={1} style={[styles.rowTitle, styles.shrink, { color: palette.ink }]}>{machine.name}</Text>
          {active && !compact ? <View style={[styles.badge, { backgroundColor: `${palette.success}26` }]}><Text style={[styles.badgeText, { color: palette.success }]}>Active</Text></View> : null}
        </View>
        {/* The machine this phone is using says its connection in the words every screen uses (#983); disconnected on the Mac keeps its own line and action. Connected reads in green (22.05). */}
        <View style={styles.nameLine}>
          {active && connection && connection !== "none" && connection !== "held" && connection !== "connected" ? <ConnectionLine state={connection} />
            : <Text numberOfLines={1} style={[styles.rowDetail, styles.shrink, { color: toneColor(machine.tone, palette) }]}>{machine.state}</Text>}
          {active && compact ? <View style={[styles.badge, { backgroundColor: `${palette.success}26` }]}><Text style={[styles.badgeText, { color: palette.success }]}>Active</Text></View> : null}
        </View>
      </View>
    </Pressable>
    {pairable ? <Pressable accessibilityRole="button" accessibilityLabel={`Pair ${machine.name}`} hitSlop={5} onPress={onPress} style={({ pressed }) => [styles.pairButton, { backgroundColor: palette.raised, opacity: pressed ? 0.7 : 1 }]}><Text style={[styles.pairLabel, { color: palette.accent }]}>Pair</Text></Pressable> : null}
    <DeviceOptionsButton name={machine.name} onPress={onMenu} />
  </View>;
}

function toneColor(tone: MachineTone, palette: Palette) {
  return tone === "connected" ? palette.success : tone === "attention" ? palette.warning : palette.muted;
}

function StateCard({ title, detail, action, onPress }: { title: string; detail: string; action: string; onPress(): void }) {
  const { palette } = useTheme();
  return <Card style={styles.stateCard}><Text style={[styles.rowTitle, { color: palette.ink }]}>{title}</Text><Text style={[styles.detail, { color: palette.muted }]}>{detail}</Text><Button label={action} kind="secondary" onPress={onPress} /></Card>;
}

function PairingSheet({ visible, server, progress, error, onClearError, onClose, onPair }: { visible: boolean; server: boolean; progress: PairingProgress | null; error: string | null; onClearError(): void; onClose(): void; onPair(code: string): Promise<void> }) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [mode, setMode] = useState<"scan" | "type">("scan");
  const [permission, requestPermission] = useCameraPermissions();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [scanned, setScanned] = useState(false);
  const [cameraGeneration, setCameraGeneration] = useState(0);
  // Native callbacks can arrive more than once before React renders busy=true.
  const submitting = useRef(false);
  const scanConsumed = useRef(false);
  const visibleRef = useRef(visible);
  useEffect(() => {
    visibleRef.current = visible;
    return () => { visibleRef.current = false; };
  }, [visible]);
  const selectMode = (next: "scan" | "type") => {
    if (submitting.current) return;
    onClearError();
    scanConsumed.current = false;
    setScanned(false);
    setCameraGeneration((value) => value + 1);
    setMode(next);
  };
  const close = () => { if (!submitting.current) onClose(); };
  const submit = async (value: string) => {
    if (submitting.current || !visibleRef.current || !value.trim()) return;
    submitting.current = true;
    setBusy(true);
    setCode(value);
    onClearError();
    try {
      await onPair(value);
      setCode("");
    } catch {
      // Keep the failed QR paused so it cannot repeatedly consume an offer.
      // Retry reuses the recovery journal; Scan again explicitly rearms detection.
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const scan = ({ data }: { data: string }) => {
    if (scanConsumed.current || submitting.current || !visibleRef.current || !data.trim()) return;
    scanConsumed.current = true;
    setScanned(true);
    void submit(data);
  };
  return <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={close}>
    <KeyboardAvoidingView style={[styles.flex, { backgroundColor: palette.page }]} behavior={keyboardAvoidingBehavior()}>
      <View style={[styles.modal, { backgroundColor: palette.page, paddingTop: (Platform.OS === "android" ? insets.top : 0) + 18 }]}>
        <View style={styles.modalHeader}>
          <Text style={[styles.modalTitle, { color: palette.ink }]}>Add a machine</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Close" disabled={busy} onPress={close} hitSlop={12}><X color={palette.ink} /></Pressable>
        </View>
        <ScrollView style={styles.flex} keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.modalBody, { paddingBottom: insets.bottom + 16 }]}>
          {server && !progress ? <><Text style={[styles.detail, { color: palette.muted }]}>{SERVER_QR_HELP}</Text><Text selectable style={[styles.detail, { color: palette.ink }]}>{SERVER_QR_COMMAND}</Text><Text style={[styles.detail, { color: palette.muted }]}>{SERVER_QR_NOT_FOUND}</Text><Text selectable style={[styles.detail, { color: palette.ink }]}>{SERVER_INSTALL_COMMAND}</Text></> : null}
          <View style={[styles.segment, { backgroundColor: palette.raised }]}>
            <Pressable accessibilityRole="button" disabled={busy} onPress={() => selectMode("scan")} style={[styles.segmentItem, mode === "scan" && { backgroundColor: palette.card }]}><QrCode size={16} color={mode === "scan" ? palette.ink : palette.muted} /><Text style={{ color: mode === "scan" ? palette.ink : palette.muted }}>Scan</Text></Pressable>
            <Pressable accessibilityRole="button" disabled={busy} onPress={() => selectMode("type")} style={[styles.segmentItem, mode === "type" && { backgroundColor: palette.card }]}><Keyboard size={16} color={mode === "type" ? palette.ink : palette.muted} /><Text style={{ color: mode === "type" ? palette.ink : palette.muted }}>Type code</Text></Pressable>
          </View>
          {busy && progress ? <PairingApproval progress={progress} /> : visible && mode === "scan" ? permission?.granted ? <>
            <PairingScanner key={cameraGeneration} enabled={!scanned && !busy} onScan={scan} />
            {busy ? <Text style={[styles.detail, { color: palette.muted }]}>QR decoded. Pairing securely…</Text> : null}
            <Button label={scanned ? "Scan again" : "Restart camera"} kind="secondary" disabled={busy} onPress={() => selectMode("scan")} />
          </> : <View style={styles.cameraPermission}><Text style={[styles.heroDetail, { color: palette.muted }]}>Allow camera access to scan the pairing QR code on your computer or server.</Text><Button label="Allow camera" onPress={() => void requestPermission()} /></View> : mode === "type" ? <View style={styles.codeForm}>
            <Text style={[styles.detail, { color: palette.muted }]}>Paste the full pairing link or its code. Pairing grants expire and can be used only once.</Text>
            <TextInput value={code} editable={!busy} onChangeText={(value) => { onClearError(); setCode(value); }} autoCapitalize="none" autoCorrect={false} multiline placeholder="terminalx://pair?code=…" placeholderTextColor={palette.faint} style={[styles.codeInput, { color: palette.ink, backgroundColor: palette.card, borderColor: palette.border }]} />
            <Button label={busy ? "Pairing securely…" : "Pair securely"} disabled={busy || !code.trim()} onPress={() => void submit(code)} />
          </View> : null}
          {error ? <Card style={[styles.errorPanel, { borderColor: `${palette.danger}66` }]}>
            <Text style={[styles.errorTitle, { color: palette.ink }]}>Pairing didn’t finish</Text><Text style={[styles.detail, { color: palette.muted }]}>{error}</Text>
            <View style={styles.actions}><Button label="Retry" kind="secondary" style={styles.flex} disabled={busy || !code.trim()} onPress={() => void submit(code)} /><Button label="Use QR code" kind="secondary" style={styles.flex} disabled={busy} onPress={() => selectMode("scan")} /></View>
          </Card> : null}
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  </Modal>;
}

/**
 * After a code is scanned (PRO-314): the host holds the pairing until the
 * person checks that it shows this same fingerprint and approves it there.
 */
function PairingApproval({ progress }: { progress: PairingProgress }) {
  const { palette } = useTheme();
  const groups = progress.fingerprint.split("\u00B7");
  // Two lines of two groups, as the Mac shows it: 64 bits do not fit one line at this size.
  const half = Math.ceil(groups.length / 2);
  const lines = [groups.slice(0, half).join("\u00B7"), groups.slice(half).join("\u00B7")].filter(Boolean);
  return <Card style={styles.approval}>
    <Text accessibilityRole="header" style={[styles.errorTitle, { color: palette.ink }]}>Approve on the machine</Text>
    <Text testID="pairing-fingerprint" accessibilityLabel={`Fingerprint ${[...groups.join("")].join(" ")}`} style={[styles.fingerprint, { color: palette.ink }]}>{lines.join("\n")}</Text>
    <Text accessibilityLiveRegion="polite" style={[styles.detail, { color: palette.muted }]}>{progress.waitingForApproval
      ? `Check that the machine shows ${groups.join(" ")}, then approve in TerminalX or allow it in the server terminal. This phone waits up to 2 minutes.`
      : "Connecting securely. The machine will show this same fingerprint."}</Text>
  </Card>;
}

const styles = StyleSheet.create({
  signedOut: { flexGrow: 1, justifyContent: "center", paddingHorizontal: 30, gap: 16 },
  // The logo stands above the title, in the middle of the screen (PRO-578).
  logo: { alignItems: "center", paddingBottom: 8 },
  heroTitle: { fontSize: 32, lineHeight: 37, fontWeight: "700", letterSpacing: -0.8 },
  heroDetail: { fontSize: 16, lineHeight: 23 },
  detail: { fontSize: 14, lineHeight: 19 },
  rowDetail: { fontSize: 13, lineHeight: 17 },
  row: { minHeight: 56, paddingHorizontal: 14, paddingVertical: 12, flexDirection: "row", alignItems: "center", gap: 12 },
  rowCopy: { flex: 1, gap: 3 },
  // The row that connects and the options button are siblings, so each is its own accessibility element (a button inside a pressable row is hidden from VoiceOver).
  hostRow: { flexDirection: "row", alignItems: "center", paddingRight: 8 },
  hostRowMain: { flex: 1, paddingRight: 6 },
  rowTitle: { fontSize: 16, fontWeight: "600" },
  shrink: { flexShrink: 1 },
  nameLine: { flexDirection: "row", alignItems: "center", gap: 8 },
  badge: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3 },
  badgeText: { fontSize: 12, fontWeight: "600" },
  pairButton: { minHeight: 34, borderRadius: 10, paddingHorizontal: 12, justifyContent: "center", marginRight: 2 },
  pairLabel: { fontSize: 14, fontWeight: "600" },
  note: { fontSize: 13, lineHeight: 19, paddingHorizontal: 4 },
  link: { alignSelf: "flex-start", minHeight: 44, justifyContent: "center", paddingHorizontal: 4, paddingVertical: 4 },
  linkText: { fontSize: 14, fontWeight: "600" },
  errorPanel: { padding: 16, gap: 8 },
  errorTitle: { fontSize: 17, fontWeight: "700" },
  actions: { flexDirection: "row", gap: 8, marginTop: 4 },
  flex: { flex: 1 },
  stateCard: { padding: 16, gap: 10 },
  modal: { flex: 1, paddingHorizontal: 16, gap: 16 },
  modalBody: { flexGrow: 1, gap: 16 },
  modalHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  modalTitle: { fontSize: 24, fontWeight: "700" },
  segment: { flexDirection: "row", padding: 3, borderRadius: 10 },
  segmentItem: { flex: 1, minHeight: 44, borderRadius: 8, flexDirection: "row", gap: 7, alignItems: "center", justifyContent: "center" },
  cameraPermission: { flex: 1, justifyContent: "center", gap: 16, paddingHorizontal: 28 },
  codeForm: { gap: 14 },
  approval: { padding: 20, gap: 12, alignItems: "center" },
  // The same characters, the same size as on the Mac, so they are compared at a glance.
  fingerprint: { fontSize: 30, lineHeight: 38, fontWeight: "700", letterSpacing: 2, fontVariant: ["tabular-nums"] },
  codeInput: { minHeight: 120, borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 14, textAlignVertical: "top", fontSize: 15 },
  detailHeroCard: { padding: 18, gap: 14 },
  detailHeroTop: { flexDirection: "row", alignItems: "center", gap: 14 },
  detailIconBox: { width: 48, height: 48, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  detailHeroTitle: { flexShrink: 1, fontSize: 20, fontWeight: "700", letterSpacing: -0.4 },
  detailActionsRow: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  detailHeaderActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  detailSessionsRoot: { flex: 1, minHeight: 0 },
  switchBanner: { marginHorizontal: 16, marginTop: 10, padding: 14, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, flexDirection: "row", alignItems: "center", gap: 12 },
  detailToolbar: { paddingHorizontal: 16, paddingVertical: 10, gap: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  detailFilters: { flexDirection: "row", alignItems: "center", gap: 6 },
  detailFilterChip: { minHeight: 32, borderRadius: 10, paddingHorizontal: 11, paddingVertical: 6, flexDirection: "row", alignItems: "center", gap: 5 },
  detailFilterText: { fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] },
  detailSearch: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 38, borderRadius: 11, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12 },
  detailSearchInput: { flex: 1, fontSize: 15, paddingVertical: 6 },
  detailSectionList: { paddingTop: 10, paddingBottom: 28 },
  detailSectionHeading: { fontSize: 12, fontWeight: "600", letterSpacing: 0.7, marginHorizontal: 20, marginTop: 6, marginBottom: 8 },
  detailEmptyWrap: { paddingHorizontal: 24, alignItems: "center", gap: 12 },
  resourcesCard: { padding: 14 },
  resourcesRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  resourcesRowStacked: { flexDirection: "column", alignItems: "stretch", gap: 10 },
  resourcesCopyStacked: { gap: 3 },
});

// Signed out, the heading and its sentence stop growing at a set size, so Sign in stays in sight on an SE (PRO-601).
const HERO_TITLE_MAX_SCALE = maxScaleFor(styles.heroTitle.fontSize, HEADING_MAX_POINTS);
const HERO_DETAIL_MAX_SCALE = maxScaleFor(styles.heroDetail.fontSize, HEADING_SENTENCE_MAX_POINTS);

// Laid out again when the text size changes while the app is open (PRO-601).
export default withTextSizePage(MachinesScreen);
