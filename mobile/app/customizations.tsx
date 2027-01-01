import { typography } from "@mobile/ui/typography";
import { useCallback, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  AlertTriangle,
  BookOpenCheck,
  ChevronLeft,
  Gauge,
  KeyRound,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  PlugZap,
  Puzzle,
  RefreshCw,
} from "lucide-react-native";
import {
  DRIVER_REQUIRED_MESSAGE,
  useCustomizations,
} from "@mobile/data/use-artifacts-customizations";
import { useApp } from "@mobile/state/AppProvider";
import { hostDisplayName } from "@mobile/store/host-name";
import { GlassIconButton } from "@mobile/ui/glass";
import { useSplitPane } from "@mobile/ui/split-pane-context";
import { useTabBarInset } from "@mobile/ui/tab-bar-inset";
import { Notice } from "@mobile/ui/Notice";
import { Card, EmptyState } from "@mobile/ui/primitives";
import { withTextSizePage } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";
import {
  formatCompactTokens,
  formatRelativeTimeAgo,
  formatTokens,
  hostAdminTone,
  mcpHealthMeta,
  sanitizeDisplayText,
} from "@mobile/components/host-admin/format";
import { switchColors } from "@mobile/ui/switch-colors";

type CustomizationFilter = "all" | "mcp" | "skills" | "plugins";

function CustomizationsScreen() {
  const router = useRouter();
  const split = useSplitPane();
  const params = useLocalSearchParams<{ sessionId?: string; projectId?: string }>();
  const app = useApp();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const tabBarInset = useTabBarInset();

  const connected = app.connectionStage === "connected" && Boolean(app.activeHost);
  const hostName = app.activeHost ? hostDisplayName(app.activeHost) : "Connected machine";

  const [filter, setFilter] = useState<CustomizationFilter>("all");
  const [refreshing, setRefreshing] = useState(false);

  const state = useCustomizations({
    api: connected ? app.api : null,
    sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
    projectId: typeof params.projectId === "string" ? params.projectId : undefined,
    autoLoad: connected,
  });

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await state.refresh(true);
    } finally {
      setRefreshing(false);
    }
  }, [state.refresh]);

  const counts = useMemo(() => {
    const mcp = state.mcpServers.length;
    const skills = state.skills.length;
    const plugins = state.plugins.length;
    return { all: mcp + skills + plugins, mcp, skills, plugins };
  }, [state.mcpServers.length, state.plugins.length, state.skills.length]);

  const mcpSummary = useMemo(() => {
    let healthy = 0;
    let degraded = 0;
    let offline = 0;
    for (const srv of state.mcpServers) {
      const meta = mcpHealthMeta(srv.health, srv.enabled);
      if (meta.label === "Healthy") healthy += 1;
      else if (meta.label === "Degraded") degraded += 1;
      else offline += 1;
    }
    const parts: string[] = [];
    if (healthy > 0) parts.push(`${healthy} healthy`);
    if (degraded > 0) parts.push(`${degraded} degraded`);
    if (offline > 0) parts.push(`${offline} offline`);
    const tone: "success" | "warning" | "danger" =
      degraded > 0
        ? "warning"
        : offline > 0
          ? healthy > 0
            ? "warning"
            : "danger"
          : "success";
    return { text: parts.join(" · "), tone };
  }, [state.mcpServers]);

  const enabledSkillsCount = useMemo(
    () => state.skills.filter((s) => s.enabled).length,
    [state.skills],
  );

  const lastProbedAgo = useMemo(() => {
    if (state.lastProbe?.checkedAt) {
      return formatRelativeTimeAgo(state.lastProbe.checkedAt);
    }
    const latest = state.mcpServers
      .map((s) => s.lastCheckedAt)
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1);
    return formatRelativeTimeAgo(latest);
  }, [state.lastProbe?.checkedAt, state.mcpServers]);

  const budget = state.tokenBudget;
  const budgetShares = useMemo(() => {
    if (!budget || budget.budgetLimitTokens <= 0) {
      return { skillsPct: 0, pluginsPct: 0, mcpPct: 0, remaining: 0 };
    }
    const limit = budget.budgetLimitTokens;
    const skillsPct = Math.min(100, (budget.skillsTokens / limit) * 100);
    const pluginsPct = Math.min(100 - skillsPct, (budget.pluginsTokens / limit) * 100);
    const mcpPct = Math.min(100 - skillsPct - pluginsPct, (budget.mcpTokens / limit) * 100);
    const remaining = Math.max(0, limit - budget.totalTokens);
    return { skillsPct, pluginsPct, mcpPct, remaining };
  }, [budget]);

  const accentColors = hostAdminTone(palette, "accent");
  const infoColors = hostAdminTone(palette, "info");

  const filterChips: { key: CustomizationFilter; label: string; count: number }[] = [
    { key: "all", label: "All", count: counts.all },
    { key: "mcp", label: "MCP servers", count: counts.mcp },
    { key: "skills", label: "Skills", count: counts.skills },
    { key: "plugins", label: "Plugins", count: counts.plugins },
  ];

  const showMcp = filter === "all" || filter === "mcp";
  const showSkills = filter === "all" || filter === "skills";
  const showPlugins = filter === "all" || filter === "plugins";
  const isCompactFoldable = split.isEmbeddedInSplit && split.formFactor === "foldable";

  return (
    <View style={[styles.page, { backgroundColor: palette.page }]}>
      {split.isEmbeddedInSplit ? null : <Stack.Screen options={{ title: "Customizations", headerShown: false }} />}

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
        <View style={styles.headerTop}>
          {split.isEmbeddedInSplit ? (
            split.onToggleSidebar ? (
              <GlassIconButton
                testID="split-sidebar-toggle"
                label={split.sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
                size={isCompactFoldable ? 36 : 40}
                icon={split.sidebarCollapsed
                  ? <PanelLeftOpen size={isCompactFoldable ? 17 : 19} color={palette.ink} strokeWidth={1.9} />
                  : <PanelLeftClose size={isCompactFoldable ? 17 : 19} color={palette.ink} strokeWidth={1.9} />}
                onPress={split.onToggleSidebar}
              />
            ) : null
          ) : (
            <GlassIconButton
              label="Back"
              size={40}
              icon={<ChevronLeft size={22} color={palette.ink} strokeWidth={2.2} />}
              onPress={() => router.back()}
            />
          )}

          <View style={styles.flex}>
            <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
              Customizations
            </Text>
            <View style={styles.subtitleRow}>
              <View
                style={[
                  styles.dot,
                  { backgroundColor: connected ? palette.success : palette.warning },
                ]}
              />
              <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
                {hostName}
                {!connected ? " · Disconnected" : state.canDrive ? "" : " · View only"}
                {lastProbedAgo ? ` · Checked ${lastProbedAgo}` : ""}
              </Text>
            </View>
          </View>

          <Pressable hitSlop={4}
            testID="customizations-reprobe-all"
            accessibilityRole="button"
            accessibilityLabel="Check all MCP servers again"
            disabled={!connected || !state.canDrive || state.probing || state.supported === false}
            onPress={() => void state.probeMcp({ forceRefresh: true })}
            style={({ pressed }) => [
              styles.reprobePill,
              isCompactFoldable && styles.reprobePillCompact,
              {
                backgroundColor: palette.raised,
                borderColor: palette.border,
                opacity:
                  !connected || !state.canDrive || state.probing || state.supported === false
                    ? 0.45
                    : pressed
                      ? 0.75
                      : 1,
              },
            ]}
          >
            {state.probing ? (
              <ActivityIndicator size="small" color={palette.accent} />
            ) : (
              <RefreshCw size={14} color={palette.accent} />
            )}
            {!isCompactFoldable ? (
              <Text style={[styles.reprobeText, { color: palette.ink }]}>Check again</Text>
            ) : null}
          </Pressable>
        </View>

        {/* Filter Chips */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipsRow}
        >
          {filterChips.map((chip) => {
            const active = filter === chip.key;
            return (
              <Pressable hitSlop={6}
                key={chip.key}
                testID={`customizations-filter-${chip.key}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setFilter(chip.key)}
                style={[
                  styles.chip,
                  active
                    ? { backgroundColor: palette.selected, borderColor: palette.border }
                    : { backgroundColor: palette.card, borderColor: palette.border },
                ]}
              >
                <Text
                  style={[
                    styles.chipText,
                    { color: active ? palette.ink : palette.muted },
                  ]}
                >
                  {chip.label} · {chip.count}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, tabBarInset, 16) + 24 },
        ]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleRefresh()}
            tintColor={palette.accent}
          />
        }
      >
        {!connected ? (
          <Notice
            tone="warning"
            title="Machine disconnected"
            text="Connect to your computer to view and manage skills, plugins, and MCP servers."
          />
        ) : null}

        {connected && state.unavailableMessage ? (
          <Notice tone="info" text={state.unavailableMessage} />
        ) : null}

        {connected && state.supported && !state.canDrive ? (
          <Notice tone="warning" text={DRIVER_REQUIRED_MESSAGE} />
        ) : null}

        {state.error ? <Notice tone="danger" text={state.error} /> : null}

        {connected && state.loading && counts.all === 0 ? (
          <EmptyState
            busy
            title="Loading customizations…"
            detail="Reading skills, plugins, and MCP server health from your host."
          />
        ) : null}

        {/* Context token budget Meter */}
        {budget && state.supported !== false ? (
          <Card style={styles.budgetCard} testID="customizations-token-budget">
            <View style={styles.budgetHeader}>
              <View style={styles.budgetTitleRow}>
                <Gauge size={16} color={palette.accent} />
                <Text style={[styles.budgetTitle, { color: palette.ink }]}>
                  Room used in every chat
                </Text>
              </View>
              <Text style={[styles.budgetNumbers, { color: palette.ink }]}>
                {budget.totalTokens.toLocaleString("en-US")}{" "}
                <Text style={{ color: palette.muted, fontWeight: "400" }}>
                  of {budget.budgetLimitTokens.toLocaleString("en-US")} ({state.budgetPercent}%)
                </Text>
              </Text>
            </View>

            <View
              accessibilityRole="progressbar"
              accessibilityLabel="Context token budget usage"
              accessibilityValue={{ min: 0, max: 100, now: state.budgetPercent }}
              style={[styles.meterTrack, { backgroundColor: palette.raised }]}
            >
              {budgetShares.skillsPct > 0 ? (
                <View
                  style={[
                    styles.meterSegment,
                    { width: `${budgetShares.skillsPct}%`, backgroundColor: palette.accent },
                  ]}
                />
              ) : null}
              {budgetShares.pluginsPct > 0 ? (
                <View
                  style={[
                    styles.meterSegment,
                    { width: `${budgetShares.pluginsPct}%`, backgroundColor: palette.muted },
                  ]}
                />
              ) : null}
              {budgetShares.mcpPct > 0 ? (
                <View
                  style={[
                    styles.meterSegment,
                    { width: `${budgetShares.mcpPct}%`, backgroundColor: palette.faint },
                  ]}
                />
              ) : null}
            </View>

            <View style={styles.legendRow}>
              <View style={styles.legendItem}>
                <View style={[styles.legendDot, { backgroundColor: palette.accent }]} />
                <Text style={[styles.legendText, { color: palette.muted }]}>
                  Skills {formatCompactTokens(budget.skillsTokens)}
                </Text>
              </View>
              <View style={styles.legendItem}>
                <View style={[styles.legendDot, { backgroundColor: palette.muted }]} />
                <Text style={[styles.legendText, { color: palette.muted }]}>
                  Plugins {formatCompactTokens(budget.pluginsTokens)}
                </Text>
              </View>
              <View style={styles.legendItem}>
                <View style={[styles.legendDot, { backgroundColor: palette.faint }]} />
                <Text style={[styles.legendText, { color: palette.muted }]}>
                  MCP {formatCompactTokens(budget.mcpTokens)}
                </Text>
              </View>
              <View style={styles.legendSpacer} />
              <Text style={[styles.legendFree, { color: palette.muted }]}>
                {formatCompactTokens(budgetShares.remaining)} free
              </Text>
            </View>
          </Card>
        ) : null}

        {/* MCP servers Section */}
        {showMcp && state.supported !== false ? (
          <View style={styles.section} testID="customizations-mcp-section">
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: palette.ink }]}>
                {state.mcpServers.length > 0 ? `MCP servers · ${state.mcpServers.length}` : "MCP servers"}
              </Text>
              {mcpSummary.text ? (
                <Text
                  style={[
                    styles.sectionMeta,
                    {
                      color:
                        mcpSummary.tone === "danger"
                          ? palette.danger
                          : mcpSummary.tone === "warning"
                            ? palette.warning
                            : palette.success,
                    },
                  ]}
                >
                  {mcpSummary.text}
                </Text>
              ) : null}
            </View>

            {state.mcpServers.length === 0 && !state.loading ? (
              <Card style={styles.emptyCard}>
                <Text style={[styles.rowSub, { color: palette.muted }]}>
                  No MCP servers configured on {hostName}.
                </Text>
              </Card>
            ) : (
              <Card>
                {state.mcpServers.map((server, index) => {
                  const health = mcpHealthMeta(server.health, server.enabled);
                  const colors = hostAdminTone(palette, health.tone);
                  const mutating = state.mutatingId === `mcp:${server.id}`;
                  const safeTarget = sanitizeDisplayText(server.targetDisplay);
                  const safeError = sanitizeDisplayText(server.error);
                  const showProbeAction =
                    server.enabled &&
                    (server.health === "degraded" ||
                      server.health === "unknown" ||
                      server.health === "needs_auth" ||
                      Boolean(safeError));

                  const detailParts = [
                    server.transport ? server.transport.toUpperCase() : null,
                    server.toolCount !== null ? `${server.toolCount} tools` : null,
                    server.enabled ? formatTokens(server.estimatedTokens) : "0 tok",
                    safeTarget || null,
                  ].filter(Boolean);

                  return (
                    <View
                      key={server.id}
                      testID={`mcp-server-row-${server.id}`}
                      style={[
                        styles.itemContainer,
                        index > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.border,
                        },
                      ]}
                    >
                      <View style={styles.itemRow}>
                        <View
                          style={[
                            styles.itemIconBox,
                            { backgroundColor: colors.bg, borderColor: colors.border },
                          ]}
                        >
                          {server.health === "needs_auth" ? (
                            <KeyRound size={17} color={palette.muted} />
                          ) : (
                            <PlugZap size={17} color={palette.muted} />
                          )}
                        </View>

                        <View style={styles.flex}>
                          <View style={styles.titleBadgeRow}>
                            <Text numberOfLines={1} style={[styles.itemName, { color: palette.ink }]}>
                              {server.name}
                            </Text>
                            <View style={[styles.badge]}>
                              {health.label === "Degraded" ? (
                                <AlertTriangle size={11} color={colors.fg} />
                              ) : (
                                <View style={[styles.badgeDot, { backgroundColor: colors.fg }]} />
                              )}
                              <Text style={[styles.badgeText, { color: colors.fg }]}>
                                {health.label}
                              </Text>
                            </View>
                            {server.hasSecret ? (
                              <View style={[styles.badge]}>
                                <Lock size={10} color={palette.muted} />
                                <Text style={[styles.badgeText, { color: palette.muted }]}>
                                  Secret on machine
                                </Text>
                              </View>
                            ) : null}
                          </View>

                          <Text numberOfLines={2} style={[styles.rowSub, { color: palette.muted }]}>
                            {detailParts.join(" · ")}
                          </Text>
                        </View>

                        <Switch
                          testID={`mcp-toggle-${server.id}`}
                          accessibilityLabel={`Enable ${server.name}`}
                          value={server.enabled}
                          disabled={!state.canDrive || mutating}
                          onValueChange={(next) => void state.setEnabled("mcp", server.id, next)}
                          {...switchColors(palette, server.enabled)}
                        />
                      </View>

                      {showProbeAction ? (
                        <View style={styles.probeFooter}>
                          <Text
                            numberOfLines={2}
                            style={[
                              styles.probeErrorText,
                              { color: health.tone === "danger" ? palette.danger : palette.warning },
                            ]}
                          >
                            {safeError ||
                              (server.health === "needs_auth"
                                ? "Reconnect authentication on machine to restore access."
                                : "Server health check needs attention.")}
                          </Text>
                          <Pressable hitSlop={6}
                            testID={`mcp-reprobe-${server.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`Check ${server.name}`}
                            disabled={!state.canDrive || state.probing}
                            onPress={() =>
                              void state.probeMcp({ id: server.id, forceRefresh: true })
                            }
                            style={({ pressed }) => [
                              styles.inlineProbeBtn,
                              {
                                backgroundColor: palette.raised,
                                borderColor: palette.border,
                                opacity: !state.canDrive || state.probing ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }],
                              },
                            ]}
                          >
                            <RefreshCw size={12} color={palette.ink} />
                            <Text style={[styles.inlineProbeText, { color: palette.ink }]}>
                              Check again
                            </Text>
                          </Pressable>
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </Card>
            )}
          </View>
        ) : null}

        {/* Skills Section */}
        {showSkills && state.supported !== false ? (
          <View style={styles.section} testID="customizations-skills-section">
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: palette.ink }]}>
                {state.skills.length > 0 ? `Skills · ${state.skills.length}` : "Skills"}
              </Text>
              <Text style={[styles.sectionMeta, { color: palette.faint }]}>
                {enabledSkillsCount} enabled
                {budget ? ` · ${formatCompactTokens(budget.skillsTokens)} tok` : ""}
              </Text>
            </View>

            {state.skills.length === 0 && !state.loading ? (
              <Card style={styles.emptyCard}>
                <Text style={[styles.rowSub, { color: palette.muted }]}>
                  No skills installed on {hostName}.
                </Text>
              </Card>
            ) : (
              <Card>
                {state.skills.map((skill, index) => {
                  const mutating = state.mutatingId === `skill:${skill.id}`;
                  const safeDesc = sanitizeDisplayText(skill.description);
                  return (
                    <View
                      key={skill.id}
                      testID={`skill-row-${skill.id}`}
                      style={[
                        styles.itemRow,
                        styles.rowPad,
                        index > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.border,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.itemIconBox,
                          skill.enabled
                            ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                            : { backgroundColor: palette.raised, borderColor: palette.border },
                        ]}
                      >
                        <BookOpenCheck
                          size={17}
                          color={skill.enabled ? accentColors.fg : palette.faint}
                        />
                      </View>

                      <View style={styles.flex}>
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.itemName,
                            { color: skill.enabled ? palette.ink : palette.muted },
                          ]}
                        >
                          {skill.name}
                        </Text>
                        <Text numberOfLines={2} style={[styles.rowSub, { color: palette.muted }]}>
                          {[
                            ...(skill.enabled
                              ? [sanitizeDisplayText(skill.sourceLabel), formatTokens(skill.estimatedTokens)]
                              : ["Paused", "0 tok loaded"]),
                            safeDesc,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </Text>
                      </View>

                      <Switch
                        testID={`skill-toggle-${skill.id}`}
                        accessibilityLabel={`Enable ${skill.name}`}
                        value={skill.enabled}
                        disabled={!state.canDrive || mutating}
                        onValueChange={(next) => void state.setEnabled("skill", skill.id, next)}
                        {...switchColors(palette, skill.enabled)}
                      />
                    </View>
                  );
                })}
              </Card>
            )}
          </View>
        ) : null}

        {/* Plugins Section */}
        {showPlugins && state.supported !== false ? (
          <View style={styles.section} testID="customizations-plugins-section">
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: palette.ink }]}>
                {state.plugins.length > 0 ? `Plugins · ${state.plugins.length}` : "Plugins"}
              </Text>
              {budget ? (
                <Text style={[styles.sectionMeta, { color: palette.faint }]}>
                  {formatCompactTokens(budget.pluginsTokens)} tok
                </Text>
              ) : null}
            </View>

            {state.plugins.length === 0 && !state.loading ? (
              <Card style={styles.emptyCard}>
                <Text style={[styles.rowSub, { color: palette.muted }]}>
                  No plugins installed on {hostName}.
                </Text>
              </Card>
            ) : (
              <Card>
                {state.plugins.map((plugin, index) => {
                  const mutating = state.mutatingId === `plugin:${plugin.id}`;
                  const sourceName = plugin.source === "marketplace" ? "Marketplace" : "Claude";
                  const safeDesc = sanitizeDisplayText(plugin.description);
                  return (
                    <View
                      key={plugin.id}
                      testID={`plugin-row-${plugin.id}`}
                      style={[
                        styles.itemRow,
                        styles.rowPad,
                        index > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.border,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.itemIconBox,
                          plugin.enabled
                            ? { backgroundColor: infoColors.bg, borderColor: infoColors.border }
                            : { backgroundColor: palette.raised, borderColor: palette.border },
                        ]}
                      >
                        <Puzzle
                          size={17}
                          color={plugin.enabled ? infoColors.fg : palette.faint}
                        />
                      </View>

                      <View style={styles.flex}>
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.itemName,
                            { color: plugin.enabled ? palette.ink : palette.muted },
                          ]}
                        >
                          {plugin.name}
                        </Text>
                        <Text numberOfLines={2} style={[styles.rowSub, { color: palette.muted }]}>
                          {sourceName} ·{" "}
                          {plugin.enabled ? formatTokens(plugin.estimatedTokens) : "Paused · 0 tok"}
                          {safeDesc ? ` · ${safeDesc}` : ""}
                        </Text>
                      </View>

                      <Switch
                        testID={`plugin-toggle-${plugin.id}`}
                        accessibilityLabel={`Enable ${plugin.name}`}
                        value={plugin.enabled}
                        disabled={!state.canDrive || mutating}
                        onValueChange={(next) => void state.setEnabled("plugin", plugin.id, next)}
                        {...switchColors(palette, plugin.enabled)}
                      />
                    </View>
                  );
                })}
              </Card>
            )}
          </View>
        ) : null}

        {/* Security Note */}
        <View style={styles.securityNoteRow}>
          <Lock size={12} color={palette.muted} />
          <Text style={[styles.securityNoteText, { color: palette.muted }]}>
            {state.canDrive ? "" : "This phone can only look. "}
            MCP credentials and local host file paths stay on {hostName}.
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  flex: { flex: 1, minWidth: 0 },
  header: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTop: { flexDirection: "row", alignItems: "center", gap: 10 },
  title: { fontSize: 17, fontWeight: "600", letterSpacing: -0.3 },
  subtitleRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  subtitle: { ...typography.support, flex: 1 },
  reprobePill: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  reprobePillCompact: {
    minWidth: 36,
    paddingHorizontal: 10,
    justifyContent: "center",
  },
  reprobeText: { ...typography.body, fontWeight: "600" },
  chipsRow: { gap: 6, paddingBottom: 2 },
  chip: {
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  chipText: { ...typography.body, fontWeight: "600", fontVariant: ["tabular-nums"] },
  content: { padding: 16, gap: 16 },
  budgetCard: { padding: 14, gap: 10 },
  budgetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  budgetTitleRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  budgetTitle: { ...typography.body, fontWeight: "600" },
  budgetNumbers: { ...typography.body, fontWeight: "600", fontVariant: ["tabular-nums"] },
  meterTrack: {
    width: "100%",
    height: 10,
    borderRadius: 999,
    overflow: "hidden",
    flexDirection: "row",
    gap: 2,
  },
  meterSegment: { height: "100%" },
  legendRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 12, rowGap: 6 },
  legendItem: { flexDirection: "row", alignItems: "center", gap: 5 },
  legendDot: { width: 8, height: 8, borderRadius: 4 },
  legendText: { ...typography.support, fontVariant: ["tabular-nums"] },
  legendSpacer: { flexGrow: 1, minWidth: 0 },
  legendFree: { ...typography.support, fontVariant: ["tabular-nums"] },
  section: { gap: 8 },
  sectionHeader: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 4,
    paddingHorizontal: 4,
  },
  sectionTitle: { ...typography.body, fontWeight: "600" },
  sectionMeta: { ...typography.support, fontWeight: "500", fontVariant: ["tabular-nums"] },
  emptyCard: { padding: 14 },
  itemContainer: { padding: 14, gap: 10 },
  itemRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  rowPad: { padding: 14 },
  itemIconBox: {
    width: 38,
    height: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  titleBadgeRow: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  itemName: { ...typography.body, fontWeight: "600", flexShrink: 1 },
  rowSub: { ...typography.body, marginTop: 2, fontVariant: ["tabular-nums"] },
  badge: { flexDirection: "row",
    alignItems: "center",
    gap: 4 },
  badgeDot: { width: 6, height: 6, borderRadius: 3 },
  badgeText: { ...typography.support, fontWeight: "600" },
  probeFooter: {
    paddingLeft: 50,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  probeErrorText: { ...typography.support, flex: 1 },
  inlineProbeBtn: {
    minHeight: 32,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  inlineProbeText: { ...typography.support, fontWeight: "600" },
  securityNoteRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 4,
    paddingTop: 2,
  },
  securityNoteText: { ...typography.support, flex: 1 },
});

export default withTextSizePage(CustomizationsScreen);
