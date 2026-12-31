import { typography } from "@mobile/ui/typography";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import {
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  AlertCircle,
  CalendarClock,
  ChevronLeft,
  CloudOff,
  Ellipsis,
  Lock,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react-native";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import type { ResidentPersonaView } from "@mobile/data/host-api";
import {
  AUTOMATIONS_UNAVAILABLE_MESSAGE,
  useAutomations,
  type AutomationScopeFilter,
  type AutomationStatusFilter,
  type AutomationTriggerKind,
  type UnifiedAutomation,
} from "@mobile/data/use-automations";
import { useApp } from "@mobile/state/AppProvider";
import { hostDisplayName } from "@mobile/store/host-name";
import { GlassIconButton } from "@mobile/ui/glass";
import { keyboardDismissMode } from "@mobile/ui/keyboard";
import { Notice } from "@mobile/ui/Notice";
import { MenuSheet, type MenuGroup } from "@mobile/ui/page";
import { Button, Card, EmptyState, SectionTitle } from "@mobile/ui/primitives";
import { withTextSizePage } from "@mobile/ui/text-size";
import { AdaptiveSplitLayout } from "@mobile/components/stats-previews/AdaptiveSplitLayout";
import { FOLDABLE_SPLIT_MIN_WIDTH, MIN_SPLIT_HEIGHT } from "@mobile/ui/layout-breakpoints";
import { SplitDetailPlaceholder, useAppViewportLayout } from "@mobile/ui/split-pane-context";
import { useTheme } from "@mobile/ui/theme";
import { orgRoleCanManage, runStatusMeta, toneColors } from "@mobile/components/automations/automation-format";
import { AutomationRow } from "@mobile/components/automations/AutomationRow";
import { ResidentPersonaSheet } from "@mobile/components/automations/ResidentPersonaSheet";
import { ResidentPersonasSection } from "@mobile/components/automations/ResidentPersonasSection";

const LazyAutomationDetailView = lazy(() =>
  import("./[automationId]").then((m) => ({ default: m.AutomationDetailView })),
);

const STATUS_OPTIONS: readonly { key: AutomationStatusFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "enabled", label: "On" },
  { key: "paused", label: "Paused" },
];

const TRIGGER_OPTIONS: readonly { key: "all" | AutomationTriggerKind; label: string }[] = [
  { key: "all", label: "Anything" },
  { key: "schedule", label: "A schedule" },
  { key: "cron", label: "Cron" },
  { key: "github", label: "GitHub" },
  { key: "linear", label: "Linear" },
  { key: "jira", label: "Jira" },
  { key: "webhook", label: "Webhook" },
];

function initialScope(raw?: string): AutomationScopeFilter {
  if (raw === "local" || raw === "organization" || raw === "all") return raw;
  return "all";
}

function AutomationsListScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ scope?: string; orgId?: string }>();
  const app = useApp();
  const cloudCatalog = useCloudCatalog();
  const cloudSnapshot = useCatalogSnapshot(cloudCatalog);
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const [scope, setScope] = useState<AutomationScopeFilter>(() => initialScope(params.scope));
  const [status, setStatus] = useState<AutomationStatusFilter>("all");
  const [trigger, setTrigger] = useState<"all" | AutomationTriggerKind>("all");
  const [menuOpen, setMenuOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedOrgId, setSelectedOrgId] = useState<string | null>(params.orgId ?? null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editingResident, setEditingResident] = useState<ResidentPersonaView | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const organizations = useMemo(
    () => cloudSnapshot.organizations.map((entry) => entry.organization),
    [cloudSnapshot.organizations],
  );

  useEffect(() => {
    if (selectedOrgId && organizations.some((org) => org.orgId === selectedOrgId)) return;
    if (params.orgId) {
      setSelectedOrgId(params.orgId);
      return;
    }
    const preferred =
      organizations.find((org) => orgRoleCanManage(org.role)) ?? organizations[0] ?? null;
    setSelectedOrgId(preferred?.orgId ?? null);
  }, [organizations, params.orgId, selectedOrgId]);

  const activeOrg = useMemo(
    () => organizations.find((org) => org.orgId === selectedOrgId) ?? null,
    [organizations, selectedOrgId],
  );

  const linked = app.connectionStage === "connected" && Boolean(app.activeHost);
  const hostName = app.activeHost ? hostDisplayName(app.activeHost) : "Local Mac";

  const hasActiveFilters = status !== "all" || trigger !== "all" || search.trim().length > 0;
  const clearFilters = () => {
    setStatus("all");
    setTrigger("all");
    setSearch("");
  };
  const closeSearch = () => {
    setSearching(false);
    setSearch("");
  };

  const filter = useMemo(
    () => ({ scope, status, trigger, search }),
    [scope, status, trigger, search],
  );

  const state = useAutomations({
    hostApi: linked ? app.api : null,
    cloudApi: cloudCatalog?.api ?? null,
    orgId: selectedOrgId,
    filter,
  });

  useFocusEffect(
    useCallback(() => {
      void state.refresh();
    }, [state.refresh]),
  );

  const canManageOrg = activeOrg ? orgRoleCanManage(activeOrg.role) : state.orgSupported;
  const localCount = state.localAutomations.length;
  const orgCount = state.orgSchedules.length;
  const totalCount = localCount + orgCount;

  const canCreateInScope =
    scope === "local"
      ? state.localSupported && state.canDriveLocal && !state.localOffline
      : scope === "organization"
        ? state.orgSupported && canManageOrg
        : (state.localSupported && state.canDriveLocal && !state.localOffline) ||
          (state.orgSupported && canManageOrg);

  const handleRefresh = async () => {
    setRefreshing(true);
    setActionError(null);
    try {
      await state.refresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleToggleAutomation = async (item: UnifiedAutomation, enabled: boolean) => {
    setActionError(null);
    const res = await state.toggleAutomation(item, enabled);
    if (!res.ok) setActionError(res.message);
  };

  const handleToggleResident = async (resident: ResidentPersonaView, enabled: boolean) => {
    setActionError(null);
    const res = await state.setResidentEnabled(resident.id, enabled);
    if (!res.ok) setActionError(res.message);
  };

  const [selectedAutomation, setSelectedAutomation] = useState<{
    automationId: string;
    source: string;
    orgId?: string;
  } | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const layout = useAppViewportLayout({ sidebarCollapsed });
  const toggleSidebar = useCallback(() => setSidebarCollapsed((prev) => !prev), []);

  const openDetail = (item: UnifiedAutomation) => {
    const target = {
      automationId: item.id,
      source: item.source,
      ...(item.orgId ? { orgId: item.orgId } : selectedOrgId ? { orgId: selectedOrgId } : {}),
    };
    if (layout.isSplit) {
      setSelectedAutomation(target);
      return;
    }
    router.push({
      pathname: "/automations/[automationId]",
      params: target,
    });
  };

  const openCreate = () => {
    const defaultCreateScope =
      scope === "organization" || (state.localOffline && state.orgSupported)
        ? "organization"
        : "local";
    router.push({
      pathname: "/automations/edit",
      params: {
        scope: defaultCreateScope,
        ...(selectedOrgId ? { orgId: selectedOrgId } : {}),
      },
    });
  };

  const subtitle = state.localOffline
    ? activeOrg
      ? `${activeOrg.name} · ${hostName} offline`
      : `${hostName} offline`
    : state.canDriveLocal ? hostName : `${hostName} · view only`;

  const inScope = scope === "local" ? state.localAutomations.length : scope === "organization" ? state.orgSchedules.length : totalCount;
  const narrowing = [
    ...(scope !== "all" ? [{ id: "scope", label: scope === "local" ? `On ${hostName}` : activeOrg?.name ?? "Organization", clear: () => setScope("all") }] : []),
    ...(status !== "all" ? [{ id: "status", label: status === "enabled" ? "On" : "Paused", clear: () => setStatus("all") }] : []),
    ...(trigger !== "all" ? [{ id: "trigger", label: TRIGGER_OPTIONS.find((option) => option.key === trigger)?.label ?? trigger, clear: () => setTrigger("all") }] : []),
  ];
  const menuGroups: MenuGroup[] = [
    {
      id: "scope",
      title: "Where they run",
      items: state.orgSupported || organizations.length > 0 || scope !== "all" ? [
        { id: "scope-all", testID: "scope-filter-all", label: "Everywhere", value: totalCount ? String(totalCount) : undefined, selected: scope === "all", onPress: () => setScope("all") },
        { id: "scope-local", testID: "scope-filter-local", label: `On ${hostName}`, detail: state.localOffline ? "Offline" : undefined, value: localCount ? String(localCount) : undefined, selected: scope === "local", onPress: () => setScope("local") },
        { id: "scope-organization", testID: "scope-filter-organization", label: "In the organization", value: orgCount ? String(orgCount) : undefined, selected: scope === "organization", onPress: () => setScope("organization") },
      ] : [],
    },
    {
      id: "organization",
      title: "Organization",
      items: organizations.length > 1 && scope !== "local" ? organizations.map((org) => ({ id: `org-${org.orgId}`, testID: `org-chip-${org.orgId}`, label: org.name, selected: org.orgId === selectedOrgId, onPress: () => setSelectedOrgId(org.orgId) })) : [],
    },
    {
      id: "status",
      title: "Show",
      items: inScope > 0 || status !== "all" ? STATUS_OPTIONS.map((option) => ({ id: `status-${option.key}`, testID: `status-filter-${option.key}`, label: option.label, selected: status === option.key, onPress: () => setStatus(option.key) })) : [],
    },
    {
      id: "trigger",
      title: "Started by",
      items: inScope > 0 || trigger !== "all" ? TRIGGER_OPTIONS.map((option) => ({ id: `trigger-${option.key}`, testID: `trigger-filter-${option.key}`, label: option.label, selected: trigger === option.key, onPress: () => setTrigger(option.key) })) : [],
    },
    {
      id: "page",
      title: "Page",
      items: [
        { id: "search", testID: "automations-search-button", label: searching ? "Close search" : "Search", icon: (color) => <Search size={18} color={color} />, onPress: () => (searching ? closeSearch() : setSearching(true)) },
        { id: "refresh", testID: "automations-refresh-button", label: "Refresh", disabled: state.loading, icon: (color) => <RefreshCw size={18} color={color} />, onPress: () => void handleRefresh() },
      ],
    },
  ];
  // What did not work last time is what someone comes to see: it stands first.
  const failed = state.automations.filter((item) => item.enabled && runStatusMeta(item.lastOutcome).bucket === "failed");
  const others = state.automations.filter((item) => !failed.includes(item));
  const row = (automation: UnifiedAutomation, index: number) => (
    <AutomationRow
      key={automation.key}
      automation={automation}
      first={index === 0}
      canToggle={automation.source === "local" ? state.canDriveLocal : canManageOrg}
      mutating={state.mutating}
      selected={layout.isSplit && activeAutomation?.automationId === automation.id}
      onPress={() => openDetail(automation)}
      onToggle={(next) => void handleToggleAutomation(automation, next)}
    />
  );
  const dangerColors = toneColors(palette, "danger");

  const showOfflineBanner = state.localOffline && (state.orgSupported || scope !== "local");
  const showLocalError = Boolean(state.localError) && scope !== "organization";
  const showOrgError = Boolean(state.orgError) && scope !== "local";
  const showUnsupportedLocal =
    !state.loading &&
    !state.localOffline &&
    !state.localSupported &&
    (scope === "local" || (!state.orgSupported && state.automations.length === 0));

  const activeAutomation = selectedAutomation && state.automations.some((a) => a.id === selectedAutomation.automationId)
    ? selectedAutomation
    : state.automations[0]
      ? {
          automationId: state.automations[0].id,
          source: state.automations[0].source,
          ...(state.automations[0].orgId
            ? { orgId: state.automations[0].orgId }
            : selectedOrgId
              ? { orgId: selectedOrgId }
              : {}),
        }
      : null;

  const masterList = (
    <View style={[styles.page, { backgroundColor: palette.page }]}>
      {layout.isSplit ? null : <Stack.Screen options={{ title: "Automations", headerShown: false }} />}

      {/* Sticky Header */}
      <View
        style={[
          styles.header,
          {
            paddingTop: insets.top + 6,
            backgroundColor: palette.page,
            borderBottomColor: palette.border,
          },
        ]}
      >
        <View style={styles.headerTopRow}>
          <GlassIconButton
            label="Back"
            size={40}
            icon={<ChevronLeft size={22} color={palette.ink} strokeWidth={2.2} />}
            onPress={() => router.back()}
          />

          <View style={styles.titleBlock}>
            <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
              Automations
            </Text>
            <View style={styles.subtitleRow}>
              <View style={[styles.statusDot, { backgroundColor: state.localOffline ? palette.faint : palette.success }]} />
              <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
                {subtitle}
              </Text>
            </View>
          </View>

          <GlassIconButton
            testID="automations-menu"
            label="View and more"
            size={40}
            icon={<Ellipsis size={20} color={palette.ink} strokeWidth={1.8} />}
            onPress={() => setMenuOpen(true)}
          />

          <GlassIconButton
            testID="new-automation-button"
            label="New automation"
            size={layout.isSplit ? 36 : 40}
            prominent
            disabled={!canCreateInScope}
            icon={<Plus size={layout.isSplit ? 18 : 20} color={palette.accentInk} strokeWidth={2.3} />}
            onPress={openCreate}
          />
        </View>

        {searching ? (
          <View
            style={[
              styles.searchRow,
              { backgroundColor: palette.raised, borderColor: "transparent" },
            ]}
          >
            <Search size={15} color={palette.muted} />
            <TextInput
              testID="automations-search-input"
              autoFocus
              value={search}
              onChangeText={setSearch}
              placeholder="Search automations, triggers, projects"
              placeholderTextColor={palette.faint}
              accessibilityLabel="Search automations"
              autoCorrect={false}
              autoCapitalize="none"
              returnKeyType="search"
              clearButtonMode="while-editing"
              style={[styles.searchInput, { color: palette.ink }]}
            />
            {search.length > 0 ? (
              <Pressable
                testID="automations-search-clear"
                accessibilityRole="button"
                accessibilityLabel="Clear search"
                onPress={() => setSearch("")}
                hitSlop={8}
              >
                <X size={15} color={palette.muted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* What narrows the list, taken off here; it is chosen in the menu. */}
        {narrowing.length ? (
          <View style={styles.chips}>
            {narrowing.map((chip) => (
              <Pressable
                key={chip.id}
                testID={`narrowed-${chip.id}`}
                accessibilityRole="button"
                accessibilityLabel={`Remove filter: ${chip.label}`}
                hitSlop={6}
                onPress={chip.clear}
                style={({ pressed }) => [styles.chip, { backgroundColor: palette.raised, transform: [{ scale: pressed ? 0.97 : 1 }] }]}
              >
                <Text style={[styles.chipText, { color: palette.ink }]}>{chip.label}</Text>
                <X size={14} color={palette.muted} strokeWidth={2.2} />
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>

      <ScrollView
        style={styles.scroll}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={keyboardDismissMode()}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 28 }]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleRefresh()}
            tintColor={palette.accent}
          />
        }
      >
        {/* Informative Offline Local Mac Banner */}
        {showOfflineBanner ? (
          <View
            testID="offline-local-banner"
            accessibilityRole="alert"
            style={[
              styles.bannerCard,
              { borderColor: palette.border },
            ]}
          >
            <CloudOff size={18} color={palette.muted} style={styles.bannerIcon} />
            <View style={styles.flex}>
              <Text style={[styles.bannerTitle, { color: palette.ink }]}>
                {hostName} is offline
              </Text>
              <Text style={[styles.bannerText, { color: palette.muted }]}>
                {state.orgSupported
                  ? "What the organization runs is in the cloud and is still here."
                  : "Reconnect to see and change what runs on it."}
              </Text>
            </View>
          </View>
        ) : null}

        {/* Viewer Device Notice */}
        {!state.localOffline && state.localSupported && !state.canDriveLocal && scope !== "organization" ? (
          <Notice
            testID="automations-viewer-notice"
            tone="info"
            title="View only"
            text="This phone may look, not change. Pair it again with full use to turn these on or off."
            icon={(color) => <Lock size={16} color={color} />}
          />
        ) : null}

        {/* Mutation Feedback Error */}
        {actionError ? (
          <Notice testID="automations-action-error" tone="danger" text={actionError} />
        ) : null}

        {/* Local / Org Load Errors */}
        {showLocalError || showOrgError ? (
          <View
            testID="automations-error-card"
            accessibilityRole="alert"
            style={[
              styles.errorCard,
              { backgroundColor: palette.card, borderColor: dangerColors.border },
            ]}
          >
            <View style={styles.errorHeader}>
              <View style={styles.errorIconWrap}>
                <AlertCircle size={18} color={palette.danger} />
              </View>
              <View style={styles.flex}>
                <Text style={[styles.errorTitle, { color: palette.ink }]}>
                  {showOrgError && !showLocalError
                    ? "Could not load organization schedules"
                    : "Could not reach automations"}
                </Text>
                <Text style={[styles.errorMessage, { color: palette.muted }]}>
                  {[showLocalError ? state.localError : null, showOrgError ? state.orgError : null]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </View>
            </View>
            <Button
              testID="automations-retry-button"
              label="Retry"
              kind="secondary"
              size="small"
              onPress={() => void handleRefresh()}
            />
          </View>
        ) : null}

        {/* Loading First Time */}
        {state.loading && state.automations.length === 0 ? (
          <EmptyState
            busy
            title="Loading automations…"
            detail="Reading local schedules, organization cloud jobs, and resident personas."
          />
        ) : null}

        {/* Unsupported Older Mac */}
        {showUnsupportedLocal ? (
          <Notice
            testID="automations-unsupported-notice"
            tone="warning"
            title="Update required on this computer"
            text={AUTOMATIONS_UNAVAILABLE_MESSAGE}
          />
        ) : null}

        {/* Automations List Section */}
        {!state.loading || state.automations.length > 0 ? (
          <View style={styles.section}>
            {state.automations.length === 0 ? (
              <View testID="automations-empty-state">
                <EmptyState
                  title={hasActiveFilters
                    ? "No matching automations"
                    : scope === "local" && state.localOffline
                      ? `${hostName} is offline`
                      : "No automations yet"}
                  detail={hasActiveFilters
                    ? "Nothing here matches what you chose to show."
                    : scope === "local" && state.localOffline
                      ? "Reconnect your computer to see what runs on it."
                      : "Work that starts by itself: every weekday at nine, or when a pull request or an issue arrives."}
                  icon={(color) => <CalendarClock size={26} color={color} strokeWidth={1.6} />}
                  action={hasActiveFilters ? (
                    <Button testID="clear-automation-filters-button" label="Show all" kind="secondary" onPress={clearFilters} />
                  ) : canCreateInScope ? (
                    <Button testID="empty-new-automation-button" label="New automation" onPress={openCreate} />
                  ) : scope === "local" && state.localOffline && state.orgSupported ? (
                    <Button testID="switch-to-org-button" label="Show the organization's" kind="secondary" onPress={() => setScope("organization")} />
                  ) : null}
                />
              </View>
            ) : (
              <>
                {failed.length ? <>
                  <SectionTitle>Failed last time</SectionTitle>
                  <Card>{failed.map(row)}</Card>
                </> : null}
                {others.length ? <>
                  {failed.length ? <SectionTitle>All others</SectionTitle> : null}
                  <Card>{others.map(row)}</Card>
                </> : null}
              </>
            )}
          </View>
        ) : null}

        {/* Resident Personas Section (Local Host) */}
        {scope !== "organization" && state.localSupported && !state.localOffline ? (
          <ResidentPersonasSection
            residents={state.residents}
            canDrive={state.canDriveLocal}
            mutating={state.mutating}
            onToggleResident={(resident, enabled) => void handleToggleResident(resident, enabled)}
            onEditResident={(resident) => setEditingResident(resident)}
          />
        ) : null}
      </ScrollView>

      {/* Driver Resident Persona Edit Sheet */}
      <ResidentPersonaSheet
        resident={editingResident}
        canDrive={state.canDriveLocal}
        mutating={state.mutating}
        onClose={() => setEditingResident(null)}
        onSave={state.updateResident}
      />
    </View>
  );

  const menu = <MenuSheet testID="automations-menu-sheet" visible={menuOpen} title="Automations" groups={menuGroups} onClose={() => setMenuOpen(false)} />;
  if (!layout.isSplit) return <>{masterList}{menu}</>;

  return (
    <View style={[styles.page, { backgroundColor: palette.page }]}>
      <Stack.Screen options={{ title: "Automations", headerShown: false }} />
      {menu}
      <AdaptiveSplitLayout
        testID="automations-split-layout"
        options={{ splitMinWidth: FOLDABLE_SPLIT_MIN_WIDTH, minSplitHeight: MIN_SPLIT_HEIGHT }}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={toggleSidebar}
        master={masterList}
        hasSelection={Boolean(activeAutomation)}
        detail={
          activeAutomation ? (
            <Suspense fallback={<SplitDetailPlaceholder title="Loading automation…" detail="Fetching schedule and run history." />}>
              <LazyAutomationDetailView
                key={`${activeAutomation.source}:${activeAutomation.automationId}`}
                automationId={activeAutomation.automationId}
                source={activeAutomation.source}
                orgId={activeAutomation.orgId}
                embedded
                onDeleted={() => setSelectedAutomation(null)}
              />
            </Suspense>
          ) : null
        }
        emptyDetail={
          <SplitDetailPlaceholder
            title="Select an automation"
            detail="Choose a scheduled or event-driven automation from the sidebar to view runs, triggers, and settings."
            actionLabel={canCreateInScope ? "New automation" : undefined}
            onAction={canCreateInScope ? openCreate : undefined}
          />
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { minHeight: 32, flexDirection: "row", alignItems: "center", gap: 6, borderRadius: 10, paddingLeft: 12, paddingRight: 9 },
  chipText: { ...typography.body, fontWeight: "500" },
  page: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  titleBlock: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 17,
    fontWeight: "600",
    letterSpacing: -0.3,
  },
  subtitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 2,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  subtitle: {
    fontSize: 13,
    flexShrink: 1,
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    minHeight: 38,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    paddingVertical: 6,
  },
  scroll: {
    flex: 1,
  },
  content: {
    padding: 16,
    gap: 14,
  },
  bannerCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  bannerIcon: {
    marginTop: 1,
  },
  bannerTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  bannerText: {
    fontSize: 13,
    lineHeight: 18,
    marginTop: 2,
  },
  errorCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 12,
  },
  errorHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  errorIconWrap: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  errorTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  errorMessage: {
    fontSize: 13,
    lineHeight: 18,
    marginTop: 2,
    fontFamily: Platform.OS === "ios" ? "System" : undefined,
  },
  section: {
    gap: 8,
  },
  flex: {
    flex: 1,
    minWidth: 0,
  },
});

export default withTextSizePage(AutomationsListScreen);
