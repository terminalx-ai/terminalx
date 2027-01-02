import { typography } from "@mobile/ui/typography";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, useColorScheme, useWindowDimensions, View } from "react-native";
import { useRouter, type Href } from "expo-router";
import { BarChart3, Bell, CalendarClock, Check, ChevronRight, Puzzle, SlidersHorizontal, Users } from "lucide-react-native";
import { useCancelledDeletionNotice } from "@mobile/account/cancelled-notice";
import { accountDeletionText, deletionDate } from "@mobile/account/deletion";
import { usePendingDeletion } from "@mobile/account/pending-deletion";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import { settingsSummary } from "@mobile/notifications/model";
import { useNotificationSettings } from "@mobile/notifications/store";
import type { MacSettings } from "@mobile/data/host-api";
import { useGlanceSetting } from "@mobile/data/glance-setting";
import { usePrefetchSetting } from "@mobile/data/prefetch-setting";
import { appVersion } from "@mobile/state/app-version";
import { useApp } from "@mobile/state/AppProvider";
import { useHostFeatures } from "@mobile/state/host-features";
import { useMachines } from "@mobile/state/useMachines";
import { hostDisplayName } from "@mobile/store/host-name";
import { AdaptiveSplitLayout } from "@mobile/components/stats-previews/AdaptiveSplitLayout";
import { FOLDABLE_SPLIT_MIN_WIDTH, MIN_SPLIT_HEIGHT } from "@mobile/ui/layout-breakpoints";
import { Notice } from "@mobile/ui/Notice";
import { Button, Card, Screen, SectionTitle } from "@mobile/ui/primitives";
import { ScreenHeader } from "@mobile/ui/SessionChrome";
import { Spinner } from "@mobile/ui/Spinner";
import { SplitDetailPlaceholder, useAppViewportLayout } from "@mobile/ui/split-pane-context";
import { useLargeText, withTextSizePage } from "@mobile/ui/text-size";
import { THEMES, themePalette, useTheme } from "@mobile/ui/theme";
import { switchColors } from "@mobile/ui/switch-colors";

const LazyAccountScreen = lazy(() => import("../account"));
const LazyConnectionLogScreen = lazy(() => import("../connection-log"));
const LazyCustomizationsScreen = lazy(() => import("../customizations"));
const LazyConnectedMachineSettingsScreen = lazy(() => import("../machine-settings"));
const LazyNotificationsScreen = lazy(() => import("../notifications"));
const LazyPrivacyScreen = lazy(() => import("../privacy"));
const LazyStatsScreen = lazy(() => import("../stats"));
const LazySupportReportScreen = lazy(() => import("../support-report"));
const LazyTopOfSessionsScreen = lazy(() => import("../top-of-sessions"));

type SettingsDetailPane =
  | "account"
  | "organizations"
  | "notifications"
  | "machine-settings"
  | "customizations"
  | "stats"
  | "privacy"
  | "connection-log"
  | "support-report"
  | "top-of-sessions";

/**
 * Settings (#987), in plain words. Machines are managed on the Machines tab
 * only; what is here is the account, alerts, the look, the options of the
 * machine in use, and where to read how data is kept.
 */
function SettingsScreen() {
  const app = useApp();
  const router = useRouter();
  const scheme = useColorScheme();
  const { width: viewportWidth, fontScale } = useWindowDimensions();
  const large = useLargeText();
  const { name, palette, setName } = useTheme();
  const machine = useMachines().paired.find((item) => item.active);
  const notificationSettings = useNotificationSettings();
  const [prefetch, setPrefetch] = usePrefetchSetting();
  const [glance] = useGlanceSetting();
  const glanceSummary = glance.machines && glance.usage ? "Machines and usage" : glance.machines ? "Machines" : glance.usage ? "Usage" : "Only what needs you";
  // The machine's own settings: undefined while asking, null from a machine that does not offer them.
  const [mac, setMac] = useState<MacSettings | null | undefined>(undefined);
  const [macError, setMacError] = useState<string | null>(null);
  const connected = app.connectionStage === "connected";
  const [settingsRevision, setSettingsRevision] = useState(0);
  useEffect(() => app.api.onSettingsChanged(() => setSettingsRevision((value) => value + 1)), [app.api]);

  // Asked again when the machine starts or stops offering them (#730).
  const hostFeatures = useHostFeatures(app.api, app.activeHost?.id);
  const macOffered = hostFeatures?.macSettings === 1;
  const cloudCatalog = useCloudCatalog();
  useCatalogSnapshot(cloudCatalog);
  const [hasLocalAutomations, setHasLocalAutomations] = useState(false);
  useEffect(() => {
    if (hostFeatures?.automations === 1) {
      setHasLocalAutomations(true);
      return;
    }
    if (!connected || typeof app.api?.hasAutomations !== "function") {
      setHasLocalAutomations(false);
      return;
    }
    let current = true;
    void app.api
      .hasAutomations()
      .then((supported) => {
        if (current) setHasLocalAutomations(supported);
      })
      .catch(() => {
        if (current) setHasLocalAutomations(false);
      });
    return () => {
      current = false;
    };
  }, [app.api, connected, hostFeatures?.automations]);
  const hasOrgAutomations = Boolean(
    cloudCatalog?.api &&
      typeof cloudCatalog.api.managesOrgSchedules === "function" &&
      cloudCatalog.api.managesOrgSchedules(),
  );
  const showAutomations = hasLocalAutomations || hasOrgAutomations;
  const request = useMemo(() => ({ api: app.api, connected, host: app.activeHost?.id, macOffered, settingsRevision }), [app.api, connected, app.activeHost?.id, macOffered, settingsRevision]);
  const [previousRequest, setPreviousRequest] = useState(request);
  if (previousRequest !== request) {
    setPreviousRequest(request);
    setMac(undefined);
    setMacError(null);
  }
  useEffect(() => {
    if (!request.connected) return;
    let current = true;
    request.api.macSettings().then((value) => { if (current) setMac(value); }).catch((cause: unknown) => { if (current) { setMac(null); setMacError(cause instanceof Error ? cause.message : String(cause)); } });
    return () => { current = false; };
  }, [request]);

  const toggleNativeCodex = async (on: boolean) => {
    const before = mac;
    setMac(mac ? { ...mac, nativeCodex: on } : mac);
    setMacError(null);
    try {
      setMac(await app.api.setNativeCodex(on));
    } catch (cause) {
      setMac(before);
      setMacError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const user = app.session?.user;
  // PRO-584: after confirming, the day the account goes until then (or until a sign-in cancels it);
  // after a sign-in that cancelled it, the server's one notice saying so.
  const pendingDeletion = usePendingDeletion(!!user);
  const cancelledNotice = useCancelledDeletionNotice(cloudCatalog?.api ?? null, user?.userId ?? null);
  const who = user ? user.displayName ?? user.email : null;
  const machineName = machine?.name ?? (app.activeHost ? hostDisplayName(app.activeHost) : null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const layout = useAppViewportLayout({ sidebarCollapsed });
  const wrapThemeGrid = !large && (layout.isSplit || viewportWidth < 400 || fontScale >= 1.15);
  const toggleSidebar = useCallback(() => setSidebarCollapsed((prev) => !prev), []);
  const defaultPane: SettingsDetailPane = app.activeHost && machineName
    ? "machine-settings"
    : user
      ? "account"
      : "notifications";
  const [selectedPane, setSelectedPane] = useState<SettingsDetailPane>(defaultPane);

  const activePane: SettingsDetailPane =
    (selectedPane === "account" || selectedPane === "organizations") && !user
      ? "notifications"
      : (selectedPane === "machine-settings" || selectedPane === "customizations" || selectedPane === "stats") && !(app.activeHost && machineName)
        ? "notifications"
        : selectedPane;

  const openDetail = (pane: SettingsDetailPane, route: Href) => {
    if (layout.isSplit) {
      setSelectedPane(pane);
      return;
    }
    router.push(route);
  };

  const masterList = <Screen title="Settings">
    {cancelledNotice ? <Notice testID="settings-deletion-cancelled" tone="success" title={accountDeletionText.cancelled} text={cancelledNotice} /> : null}
    {pendingDeletion !== null ? <Notice testID="settings-deletion-pending" tone="info" title={accountDeletionText.doneHead(deletionDate(pendingDeletion))} text={accountDeletionText.doneKeep(deletionDate(pendingDeletion))} /> : null}
    {user ? <Card>
      <Pressable accessibilityRole="button" accessibilityLabel={`Account, ${who}`} onPress={() => openDetail("account", "/account")} style={({ pressed }) => [styles.accountRow, layout.isSplit && activePane === "account" && { backgroundColor: palette.selected }, pressed && { backgroundColor: palette.raised }]}>
        <View style={[styles.avatar, { backgroundColor: palette.selected }]}><Text maxFontSizeMultiplier={1.4} style={[styles.avatarText, { color: palette.ink }]}>{[...(who ?? "?")][0]!.toUpperCase()}</Text></View>
        <View style={styles.flex}><Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>{user.displayName ?? "TerminalX account"}</Text><Text numberOfLines={1} style={[styles.detail, { color: palette.muted }]}>{user.email}</Text></View>
        <ChevronRight size={18} color={palette.faint} />
      </Pressable>
    </Card> : <Card style={styles.block}><Text style={[styles.title, { color: palette.ink }]}>Not signed in</Text><Text style={[styles.detail, { color: palette.muted }]}>Sign in to see the machines on your TerminalX account.</Text><Button label={app.signingIn ? "Signing in…" : "Sign in"} disabled={app.signingIn} accessibilityState={{ disabled: app.signingIn, busy: app.signingIn }} icon={app.signingIn ? (color) => <Spinner size={16} color={color} /> : undefined} onPress={() => void app.signIn()} />{app.error ? <Text accessibilityRole="alert" style={[styles.detail, { color: palette.danger }]}>{app.error}</Text> : null}</Card>}

    <Card>
      {user ? <Pressable accessibilityRole="button" accessibilityLabel="Organizations" onPress={() => openDetail("organizations", "/account")} style={({ pressed }) => [styles.settingRow, layout.isSplit && activePane === "organizations" && { backgroundColor: palette.selected }, pressed && { backgroundColor: palette.raised }]}><Users size={20} color={palette.ink} /><View style={styles.flex}><Text style={[styles.rowName, { color: palette.ink }]}>Organizations</Text><Text style={[styles.detail, { color: palette.muted }]}>Membership, settings and deletion</Text></View><ChevronRight size={18} color={palette.faint} /></Pressable> : null}
      {/* Its own page (#990, design 22.07): the row says what is switched on. */}
      <Pressable accessibilityRole="button" accessibilityLabel={`Notifications, ${notificationSettings ? settingsSummary(notificationSettings) : ""}`} onPress={() => openDetail("notifications", "/notifications")} style={({ pressed }) => [styles.settingRow, user ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null, layout.isSplit && activePane === "notifications" && { backgroundColor: palette.selected }, pressed && { backgroundColor: palette.raised }]}><Bell size={20} color={palette.ink} /><View style={styles.flex}><Text style={[styles.rowName, { color: palette.ink }]}>Notifications</Text>{notificationSettings ? <Text style={[styles.detail, { color: palette.muted }]}>{settingsSummary(notificationSettings)}</Text> : null}</View><ChevronRight size={18} color={palette.faint} /></Pressable>
      {showAutomations ? <Pressable
          testID="settings-automations-row"
          accessibilityRole="button"
          accessibilityLabel="Automations, what runs by itself"
          onPress={() => router.push("/automations")}
          style={({ pressed }) => [styles.settingRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }, pressed && { backgroundColor: palette.raised }]}
        >
          <CalendarClock size={20} color={palette.ink} />
          <View style={styles.flex}>
            <Text style={[styles.rowName, { color: palette.ink }]}>Automations</Text>
            <Text style={[styles.detail, { color: palette.muted }]}>What runs by itself</Text>
          </View>
          <ChevronRight size={18} color={palette.faint} />
        </Pressable> : null}
    </Card>

    {app.activeHost && machineName ? <><SectionTitle>{machineName}</SectionTitle>
    <Card>{mac ? <View style={styles.settingRow}><View style={styles.flex}><Text style={[styles.rowTitle, { color: palette.ink }]}>Native Codex</Text><Text style={[styles.detail, { color: palette.muted }]}>Experimental. A more reliable chat for new Codex sessions.</Text></View><Switch accessibilityLabel="Native Codex" value={mac.nativeCodex} onValueChange={(value) => void toggleNativeCodex(value)} {...switchColors(palette, mac.nativeCodex)} /></View>
      : <View style={styles.block}><Text style={[styles.detail, { color: palette.muted }]}>{!connected ? "Connect to this machine to change its settings." : mac === undefined ? "Reading this machine’s settings…" : macError ?? "Update TerminalX on this machine to change its settings from your phone."}</Text></View>}
      {mac && macError ? <Text accessibilityRole="alert" style={[styles.detail, styles.macError, { color: palette.danger }]}>{macError}</Text> : null}
      <Pressable
        testID="settings-machine-settings-row"
        accessibilityRole="button"
        accessibilityLabel="Machine settings, defaults, accounts, paired devices, and updates"
        onPress={() => openDetail("machine-settings", "/machine-settings" as Href)}
        style={({ pressed }) => [styles.settingRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }, layout.isSplit && activePane === "machine-settings" && { backgroundColor: palette.selected }, pressed && { backgroundColor: palette.raised }]}
      >
        <SlidersHorizontal size={20} color={palette.ink} />
        <View style={styles.flex}>
          <Text style={[styles.rowName, { color: palette.ink }]}>Machine settings</Text>
          <Text style={[styles.detail, { color: palette.muted }]}>Defaults, accounts, paired devices, and updates</Text>
        </View>
        <ChevronRight size={18} color={palette.faint} />
      </Pressable>
      <Pressable
        testID="settings-customizations-row"
        accessibilityRole="button"
        accessibilityLabel="Customizations, Skills, plugins, and MCP servers"
        onPress={() => openDetail("customizations", "/customizations" as Href)}
        style={({ pressed }) => [styles.settingRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }, layout.isSplit && activePane === "customizations" && { backgroundColor: palette.selected }, pressed && { backgroundColor: palette.raised }]}
      >
        <Puzzle size={20} color={palette.ink} />
        <View style={styles.flex}>
          <Text style={[styles.rowName, { color: palette.ink }]}>Customizations</Text>
          <Text style={[styles.detail, { color: palette.muted }]}>Skills, plugins, and MCP servers</Text>
        </View>
        <ChevronRight size={18} color={palette.faint} />
      </Pressable>
      <Pressable
        testID="settings-stats-row"
        accessibilityRole="button"
        accessibilityLabel="Usage, token usage, rate limits, and machine resources"
        onPress={() => openDetail("stats", "/stats" as Href)}
        style={({ pressed }) => [styles.settingRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }, layout.isSplit && activePane === "stats" && { backgroundColor: palette.selected }, pressed && { backgroundColor: palette.raised }]}
      >
        <BarChart3 size={20} color={palette.ink} />
        <View style={styles.flex}>
          <Text style={[styles.rowName, { color: palette.ink }]}>Usage</Text>
          <Text style={[styles.detail, { color: palette.muted }]}>Token usage, rate limits, and machine resources</Text>
        </View>
        <ChevronRight size={18} color={palette.faint} />
      </Pressable>
    </Card></> : null}

    <SectionTitle>Appearance</SectionTitle>
    <View testID="theme-grid" style={[styles.themeGrid, wrapThemeGrid && styles.themeGridSplit, large && styles.themeGridStacked]}>{THEMES.map((theme) => {
      const colours = themePalette(theme, scheme);
      const selected = theme === name;
      return <Pressable key={theme} accessibilityRole="button" accessibilityLabel={`${theme} theme`} accessibilityState={{ selected }} onPress={() => setName(theme)} style={[styles.theme, wrapThemeGrid && styles.themeSplit, large && styles.themeStacked, { backgroundColor: palette.raised, borderColor: selected ? palette.accent : palette.border }]}>
        <View testID={`theme-preview-${theme}`} style={[styles.swatch, { backgroundColor: colours.page, borderColor: palette.border }]}><View style={[styles.swatchAccent, { backgroundColor: colours.accent }]} /></View>
        <View style={styles.themeName}><Text numberOfLines={1} style={[styles.themeLabel, { color: palette.ink }]}>{theme}</Text>{selected ? <Check size={15} color={palette.accent} /> : null}</View>
      </Pressable>;
    })}</View>

    <SectionTitle>On this phone</SectionTitle>
    {/* #1283: this phone's own choice, since it spends this phone's data and battery. */}
    <Card>
      <Pressable testID="settings-top-of-sessions-row" accessibilityRole="button" accessibilityLabel={`Top of Sessions, ${glanceSummary}`} onPress={() => openDetail("top-of-sessions", "/top-of-sessions" as Href)} style={({ pressed }) => [styles.settingRow, layout.isSplit && activePane === "top-of-sessions" && { backgroundColor: palette.selected }, pressed && { backgroundColor: palette.raised }]}><View style={styles.flex}><Text style={[styles.rowTitle, { color: palette.ink }]}>Top of Sessions</Text><Text style={[styles.detail, { color: palette.muted }]}>{glanceSummary}</Text></View><ChevronRight size={18} color={palette.faint} /></Pressable>
      <View style={[styles.settingRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }]}><View style={styles.flex}><Text style={[styles.rowTitle, { color: palette.ink }]}>Send recent sessions ahead of time</Text><Text style={[styles.detail, { color: palette.muted }]}>When the phone connects, your machine sends the latest of your most recent sessions, so they open at once. Uses more data while the app is open.</Text></View><Switch accessibilityLabel="Send recent sessions ahead of time" value={prefetch} onValueChange={setPrefetch} {...switchColors(palette, prefetch)} /></View></Card>

    <SectionTitle>Privacy and help</SectionTitle>
    <Card>
      <LinkRow label="How your data stays on your computer" selected={layout.isSplit && activePane === "privacy"} onPress={() => openDetail("privacy", "/privacy")} />
      <LinkRow label="Connection log" divided selected={layout.isSplit && activePane === "connection-log"} onPress={() => openDetail("connection-log", "/connection-log")} />
      <LinkRow label="Send a support report" divided selected={layout.isSplit && activePane === "support-report"} onPress={() => openDetail("support-report", "/support-report")} />
      <View style={[styles.linkRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }]}><Text style={[styles.linkLabel, styles.flex, { color: palette.ink }]}>Version</Text><Text selectable style={[styles.value, { color: palette.muted }]}>{appVersion()}</Text></View>
    </Card>
  </Screen>;

  if (!layout.isSplit) return masterList;

  const detailContent = (() => {
    const fallback = <SplitDetailPlaceholder title="Loading…" detail="Opening settings pane." />;
    switch (activePane) {
      case "account":
      case "organizations":
        return <View style={{ flex: 1, backgroundColor: palette.page }}><ScreenHeader title={activePane === "organizations" ? "Organizations" : "Account"} /><Suspense fallback={fallback}><LazyAccountScreen /></Suspense></View>;
      case "notifications":
        return <Suspense fallback={fallback}><LazyNotificationsScreen /></Suspense>;
      case "machine-settings":
        return <Suspense fallback={fallback}><LazyConnectedMachineSettingsScreen /></Suspense>;
      case "customizations":
        return <Suspense fallback={fallback}><LazyCustomizationsScreen /></Suspense>;
      case "stats":
        return <Suspense fallback={fallback}><LazyStatsScreen /></Suspense>;
      case "top-of-sessions":
        return <Suspense fallback={fallback}><LazyTopOfSessionsScreen /></Suspense>;
      case "privacy":
        return <View style={{ flex: 1, backgroundColor: palette.page }}><ScreenHeader title="Privacy" /><Suspense fallback={fallback}><LazyPrivacyScreen /></Suspense></View>;
      case "connection-log":
        return <View style={{ flex: 1, backgroundColor: palette.page }}><ScreenHeader title="Connection log" /><Suspense fallback={fallback}><LazyConnectionLogScreen /></Suspense></View>;
      case "support-report":
        return <View style={{ flex: 1, backgroundColor: palette.page }}><ScreenHeader title="Send a support report" /><Suspense fallback={fallback}><LazySupportReportScreen /></Suspense></View>;
      default:
        return (
          <SplitDetailPlaceholder
            title="Settings"
            detail="Select a category from the sidebar to view and adjust its options."
          />
        );
    }
  })();

  return (
    <AdaptiveSplitLayout
      testID="settings-split-layout"
      options={{ splitMinWidth: FOLDABLE_SPLIT_MIN_WIDTH, minSplitHeight: MIN_SPLIT_HEIGHT }}
      sidebarCollapsed={sidebarCollapsed}
      onToggleSidebar={toggleSidebar}
      master={masterList}
      detail={detailContent}
    />
  );
}

function LinkRow({ label, divided, selected = false, onPress }: { label: string; divided?: boolean; selected?: boolean; onPress(): void }) {
  const { palette } = useTheme();
  return <Pressable accessibilityRole="link" onPress={onPress} style={({ pressed }) => [styles.linkRow, divided && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }, selected && { backgroundColor: palette.selected }, pressed && { backgroundColor: palette.raised }]}>
    <Text style={[styles.linkLabel, styles.flex, { color: palette.ink }]}>{label}</Text><ChevronRight size={18} color={palette.faint} />
  </Pressable>;
}

const styles = StyleSheet.create({
  block: { padding: 16, gap: 10 },
  accountRow: { minHeight: 64, paddingHorizontal: 14, paddingVertical: 12, flexDirection: "row", alignItems: "center", gap: 12 },
  avatar: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
  avatarText: { fontSize: 17, fontWeight: "600" },
  title: { fontSize: 17, fontWeight: "600" },
  rowTitle: { fontSize: 16, fontWeight: "600" },
  // A row that opens a page (22.07's Notifications): its mark, then its name in plain 16 pt.
  rowName: { fontSize: 16 },
  linkLabel: { fontSize: 16 },
  themeLabel: { ...typography.body, flexShrink: 1 },
  value: { ...typography.body },
  detail: { ...typography.support },
  flex: { flex: 1 },
  themeGrid: { flexDirection: "row", gap: 8 },
  themeGridSplit: { flexWrap: "wrap" },
  themeGridStacked: { flexDirection: "column" },
  theme: { flex: 1, borderWidth: 1, borderRadius: 12, padding: 8, gap: 6 },
  themeSplit: { flexGrow: 1, flexBasis: "46%", minWidth: 100 },
  themeStacked: { flex: 0 },
  swatch: { height: 34, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, justifyContent: "flex-end", padding: 6 },
  swatchAccent: { width: 22, height: 6, borderRadius: 3 },
  themeName: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 4, paddingHorizontal: 2 },
  settingRow: { minHeight: 56, paddingHorizontal: 14, paddingVertical: 12, flexDirection: "row", alignItems: "center", gap: 12 },
  linkRow: { minHeight: 48, paddingHorizontal: 14, paddingVertical: 12, flexDirection: "row", alignItems: "center", gap: 10 },
  macError: { paddingHorizontal: 15, paddingBottom: 12 },
});

// Laid out again when the text size changes while the app is open (PRO-601).
export default withTextSizePage(SettingsScreen);
