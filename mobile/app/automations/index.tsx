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
  Cloud,
  CloudOff,
  Laptop,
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
import { Button, Card, EmptyState } from "@mobile/ui/primitives";
import { withTextSizePage } from "@mobile/ui/text-size";
import { AdaptiveSplitLayout } from "@mobile/components/stats-previews/AdaptiveSplitLayout";
import { FOLDABLE_SPLIT_MIN_WIDTH, MIN_SPLIT_HEIGHT } from "@mobile/ui/layout-breakpoints";
import { SplitDetailPlaceholder, useAppViewportLayout } from "@mobile/ui/split-pane-context";
import { useTheme } from "@mobile/ui/theme";
import { orgRoleCanManage, toneColors } from "@mobile/components/automations/automation-format";
import { AutomationRow } from "@mobile/components/automations/AutomationRow";
import { ResidentPersonaSheet } from "@mobile/components/automations/ResidentPersonaSheet";
import { ResidentPersonasSection } from "@mobile/components/automations/ResidentPersonasSection";

const LazyAutomationDetailView = lazy(() =>
  import("./[automationId]").then((m) => ({ default: m.AutomationDetailView })),
);

const SCOPE_OPTIONS: readonly { key: AutomationScopeFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "local", label: "Local" },
  { key: "organization", label: "Organization" },
];

const STATUS_OPTIONS: readonly { key: AutomationStatusFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "enabled", label: "Active" },
  { key: "paused", label: "Paused" },
];

const TRIGGER_OPTIONS: readonly { key: "all" | AutomationTriggerKind; label: string }[] = [
  { key: "all", label: "All triggers" },
  { key: "schedule", label: "Scheduled" },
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
  const enabledVisibleCount = state.automations.filter((item) => item.enabled).length;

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
    : `${hostName} · Connected · ${state.canDriveLocal ? "Driver" : "Viewer"}`;

  const compactScope = layout.isSplit || layout.width < 430;
  const infoColors = toneColors(palette, "info");
  const dangerColors = toneColors(palette, "danger");
  const accentColors = toneColors(palette, "accent");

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
              {state.localOffline ? (
                <Cloud size={13} color={palette.accent} />
              ) : (
                <View style={[styles.statusDot, { backgroundColor: palette.success }]} />
              )}
              <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
                {subtitle}
              </Text>
            </View>
          </View>

          {!layout.isSplit ? (
            <GlassIconButton
              testID="automations-search-button"
              label={searching ? "Close search" : "Search automations"}
              size={40}
              icon={
                searching ? (
                  <X size={18} color={palette.ink} strokeWidth={2} />
                ) : (
                  <Search size={18} color={palette.ink} strokeWidth={2} />
                )
              }
              onPress={() => (searching ? closeSearch() : setSearching(true))}
            />
          ) : null}

          {!layout.isSplit ? (
            <GlassIconButton
              testID="automations-refresh-button"
              label="Refresh automations"
              size={40}
              disabled={state.loading}
              icon={<RefreshCw size={17} color={palette.ink} strokeWidth={2} />}
              onPress={() => void handleRefresh()}
            />
          ) : null}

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

        {layout.isSplit ? (
          <View testID="automations-split-tools" style={styles.splitToolsRow}>
            <Pressable
              testID="automations-search-button"
              accessibilityRole="button"
              accessibilityLabel={searching ? "Close search" : "Search automations"}
              onPress={() => (searching ? closeSearch() : setSearching(true))}
              style={({ pressed }) => [
                styles.splitToolChip,
                {
                  backgroundColor: searching ? palette.selected : palette.raised,
                  borderColor: palette.border,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
            >
              {searching ? (
                <X size={14} color={palette.ink} strokeWidth={2} />
              ) : (
                <Search size={14} color={palette.muted} strokeWidth={2} />
              )}
              <Text style={[styles.splitToolLabel, { color: palette.ink }]}>
                {searching ? "Close" : "Search"}
              </Text>
            </Pressable>
            <Pressable
              testID="automations-refresh-button"
              accessibilityRole="button"
              accessibilityLabel="Refresh automations"
              disabled={state.loading}
              onPress={() => void handleRefresh()}
              style={({ pressed }) => [
                styles.splitToolChip,
                {
                  backgroundColor: palette.raised,
                  borderColor: palette.border,
                  opacity: state.loading ? 0.45 : pressed ? 0.72 : 1,
                },
              ]}
            >
              <RefreshCw size={14} color={palette.muted} strokeWidth={2} />
              <Text style={[styles.splitToolLabel, { color: palette.ink }]}>Refresh</Text>
            </Pressable>
          </View>
        ) : null}

        {/* Segmented Scope Filter: All / Local / Organization */}
        <View
          testID="scope-segmented-control"
          style={[styles.segmented, { backgroundColor: palette.raised }]}
        >
          {SCOPE_OPTIONS.map((option) => {
            const active = scope === option.key;
            const count =
              option.key === "all"
                ? totalCount
                : option.key === "local"
                  ? localCount
                  : orgCount;
            const showOfflinePill = option.key === "local" && state.localOffline;
            const displayLabel =
              compactScope && option.key === "organization" ? "Org" : option.label;
            return (
              <Pressable
                key={option.key}
                testID={`scope-filter-${option.key}`}
                accessibilityRole="button"
                accessibilityLabel={option.label}
                accessibilityState={{ selected: active }}
                onPress={() => setScope(option.key)}
                style={[
                  styles.segmentButton,
                  compactScope && styles.segmentButtonCompact,
                  active
                    ? {
                        backgroundColor: palette.card,
                        borderColor: palette.border,
                        borderWidth: StyleSheet.hairlineWidth,
                      }
                    : null,
                ]}
              >
                {!compactScope && option.key === "local" ? (
                  <Laptop size={13} color={active ? palette.accent : palette.muted} />
                ) : !compactScope && option.key === "organization" ? (
                  <Cloud size={13} color={active ? palette.accent : palette.muted} />
                ) : null}
                <Text
                  numberOfLines={1}
                  style={[
                    styles.segmentLabel,
                    { color: active ? palette.ink : palette.muted, fontWeight: active ? "600" : "500" },
                  ]}
                >
                  {displayLabel}
                </Text>
                {showOfflinePill ? (
                  compactScope ? (
                    <View
                      accessibilityLabel="Offline"
                      style={[styles.offlineDot, { backgroundColor: palette.warning }]}
                    />
                  ) : (
                    <View style={[styles.offlinePill, { backgroundColor: palette.card }]}>
                      <Text style={[styles.offlinePillText, { color: palette.muted }]}>Offline</Text>
                    </View>
                  )
                ) : (
                  <Text style={[styles.segmentCount, { color: palette.muted }]}>{count}</Text>
                )}
              </Pressable>
            );
          })}
        </View>

        {/* Multi-organization selector when more than one org is present */}
        {organizations.length > 1 && scope !== "local" ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.orgStrip}
          >
            {organizations.map((org) => {
              const selected = org.orgId === selectedOrgId;
              return (
                <Pressable
                  key={org.orgId}
                  testID={`org-chip-${org.orgId}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setSelectedOrgId(org.orgId)}
                  style={[
                    styles.orgChip,
                    selected
                      ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                      : { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  <Cloud size={12} color={selected ? palette.accent : palette.muted} />
                  <Text
                    style={[
                      styles.orgChipText,
                      { color: selected ? palette.accent : palette.muted },
                    ]}
                  >
                    {org.name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}

        {searching ? (
          <View
            style={[
              styles.searchRow,
              { backgroundColor: palette.raised, borderColor: palette.border },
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

        {/* Status & trigger filter pills */}
        {totalCount > 0 || hasActiveFilters ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterStrip}
          >
            {STATUS_OPTIONS.map((option) => {
              const selected = status === option.key;
              return (
                <Pressable
                  key={`status-${option.key}`}
                  testID={`status-filter-${option.key}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setStatus(option.key)}
                  style={[
                    styles.orgChip,
                    selected
                      ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                      : { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  <Text
                    style={[
                      styles.orgChipText,
                      { color: selected ? palette.accent : palette.muted },
                    ]}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
            <View style={[styles.filterDivider, { backgroundColor: palette.border }]} />
            {TRIGGER_OPTIONS.map((option) => {
              const selected = trigger === option.key;
              return (
                <Pressable
                  key={`trigger-${option.key}`}
                  testID={`trigger-filter-${option.key}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setTrigger(option.key)}
                  style={[
                    styles.orgChip,
                    selected
                      ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                      : { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  <Text
                    style={[
                      styles.orgChipText,
                      { color: selected ? palette.accent : palette.muted },
                    ]}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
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
              { backgroundColor: infoColors.bg, borderColor: infoColors.border },
            ]}
          >
            <CloudOff size={18} color={palette.info} style={styles.bannerIcon} />
            <View style={styles.flex}>
              <Text style={[styles.bannerTitle, { color: palette.info }]}>
                {hostName} is offline
              </Text>
              <Text style={[styles.bannerText, { color: palette.ink }]}>
                {state.orgSupported
                  ? "Organization schedules run in TerminalX Cloud and stay fully manageable while your local machine is offline."
                  : "Reconnect to your computer to manage local automations and resident personas."}
              </Text>
            </View>
          </View>
        ) : null}

        {/* Viewer Device Notice */}
        {!state.localOffline && state.localSupported && !state.canDriveLocal && scope !== "organization" ? (
          <Notice
            testID="automations-viewer-notice"
            tone="info"
            title="View-only device"
            text="This paired phone can inspect local automations and run history, but only a Driver device can toggle, edit, or run them."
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
              <View style={[styles.errorIconWrap, { backgroundColor: dangerColors.bg }]}>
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
            <View style={styles.sectionHeader}>
              <Text numberOfLines={1} style={[styles.sectionTitle, { color: palette.muted }]}>
                {scope === "organization"
                  ? layout.isSplit
                    ? `ORG SCHEDULES · ${state.automations.length}`
                    : `ORGANIZATION SCHEDULES · ${state.automations.length}`
                  : scope === "local"
                    ? layout.isSplit
                      ? `LOCAL · ${state.automations.length}`
                      : `LOCAL AUTOMATIONS · ${state.automations.length}`
                    : layout.isSplit
                      ? `JOBS · ${state.automations.length}`
                      : `SCHEDULED & EVENT JOBS · ${state.automations.length}`}
              </Text>
              {state.automations.length > 0 ? (
                <Text numberOfLines={1} style={[styles.sectionMeta, { color: palette.muted }]}>
                  {enabledVisibleCount} enabled
                </Text>
              ) : null}
            </View>

            {state.automations.length === 0 ? (
              <Card testID="automations-empty-state" style={styles.emptyCard}>
                <View style={[styles.emptyIcon, { backgroundColor: palette.raised }]}>
                  <CalendarClock size={24} color={palette.faint} />
                </View>
                <Text style={[styles.emptyTitle, { color: palette.ink }]}>
                  {hasActiveFilters
                    ? "No matching automations"
                    : scope === "local" && state.localOffline
                      ? `${hostName} is offline`
                      : "No automations yet"}
                </Text>
                <Text style={[styles.emptyDetail, { color: palette.muted }]}>
                  {hasActiveFilters
                    ? "Try clearing your search or status and trigger filters."
                    : scope === "local" && state.localOffline
                      ? "Switch to Organization to manage cloud schedules, or reconnect your computer."
                      : "Schedule recurring agent checks or wake a worker automatically when a GitHub PR, Linear issue, or Jira issue arrives."}
                </Text>
                {hasActiveFilters ? (
                  <Button
                    testID="clear-automation-filters-button"
                    label="Clear filters"
                    kind="secondary"
                    onPress={clearFilters}
                  />
                ) : canCreateInScope ? (
                  <Button
                    testID="empty-new-automation-button"
                    label="New Automation"
                    icon={(color) => <Plus size={16} color={color} />}
                    onPress={openCreate}
                  />
                ) : scope === "local" && state.localOffline && state.orgSupported ? (
                  <Button
                    testID="switch-to-org-button"
                    label="View Organization Schedules"
                    kind="secondary"
                    onPress={() => setScope("organization")}
                  />
                ) : null}
              </Card>
            ) : (
              <View style={styles.list}>
                {state.automations.map((automation) => (
                  <AutomationRow
                    key={automation.key}
                    automation={automation}
                    canToggle={
                      automation.source === "local" ? state.canDriveLocal : canManageOrg
                    }
                    mutating={state.mutating}
                    selected={layout.isSplit && activeAutomation?.automationId === automation.id}
                    onPress={() => openDetail(automation)}
                    onToggle={(next) => void handleToggleAutomation(automation, next)}
                  />
                ))}
              </View>
            )}
          </View>
        ) : null}

        {/* Explicit + New Automation CTA below list */}
        {state.automations.length > 0 && canCreateInScope ? (
          <Button
            testID="cta-new-automation-button"
            label="+ New Automation"
            kind="secondary"
            onPress={openCreate}
          />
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

  if (!layout.isSplit) return masterList;

  return (
    <View style={[styles.page, { backgroundColor: palette.page }]}>
      <Stack.Screen options={{ title: "Automations", headerShown: false }} />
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
            actionLabel={canCreateInScope ? "New Automation" : undefined}
            onAction={canCreateInScope ? openCreate : undefined}
          />
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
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
    fontSize: 18,
    fontWeight: "700",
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
    fontSize: 12.5,
    flexShrink: 1,
  },
  segmented: {
    flexDirection: "row",
    padding: 3,
    borderRadius: 12,
    gap: 4,
  },
  segmentButton: {
    flex: 1,
    minHeight: 36,
    paddingHorizontal: 8,
    borderRadius: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  segmentButtonCompact: {
    gap: 4,
    paddingHorizontal: 4,
  },
  splitToolsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  splitToolChip: {
    minHeight: 32,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  splitToolLabel: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  segmentLabel: {
    fontSize: 13,
    flexShrink: 1,
  },
  segmentCount: {
    fontSize: 11.5,
    fontVariant: ["tabular-nums"],
  },
  offlinePill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
  },
  offlineDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  offlinePillText: {
    fontSize: 10.5,
    fontWeight: "600",
  },
  orgStrip: {
    flexDirection: "row",
    gap: 6,
  },
  filterStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  filterDivider: {
    width: StyleSheet.hairlineWidth,
    height: 18,
    marginHorizontal: 2,
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    minHeight: 38,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 6,
  },
  orgChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  orgChipText: {
    fontSize: 12,
    fontWeight: "600",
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
    fontSize: 13.5,
    fontWeight: "600",
  },
  bannerText: {
    fontSize: 12.5,
    lineHeight: 18,
    marginTop: 2,
  },
  errorCard: {
    borderRadius: 16,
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
    fontSize: 14.5,
    fontWeight: "700",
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
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 4,
  },
  sectionTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    fontWeight: "600",
    letterSpacing: 0.7,
  },
  sectionMeta: {
    flexShrink: 0,
    fontSize: 12,
  },
  list: {
    gap: 10,
  },
  emptyCard: {
    paddingHorizontal: 24,
    paddingVertical: 32,
    alignItems: "center",
    gap: 10,
  },
  emptyIcon: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 2,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: "600",
    textAlign: "center",
  },
  emptyDetail: {
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: "center",
    marginBottom: 6,
  },
  flex: {
    flex: 1,
    minWidth: 0,
  },
});

export default withTextSizePage(AutomationsListScreen);
