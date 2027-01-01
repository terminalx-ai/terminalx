import { typography } from "@mobile/ui/typography";
import { useEffect, useMemo, useState } from "react";
import { Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { Stack } from "expo-router";
import {
  Activity,
  BarChart3,
  Cpu,
  DollarSign,
  Flame,
  Gauge,
  Layers,
  RefreshCw,
} from "lucide-react-native";
import { AgentLimitTile, LimitHeadline, WeekChart } from "@mobile/components/usage/AgentLimits";
import type { StatsProviderBreakdown } from "@mobile/data/host-api";
import { agentLimits, lastSevenDays, tightestLimit } from "@mobile/data/usage-limits";
import { formatTokenCount, formatUsd } from "@mobile/data/usage-words";
import {
  useStatsResources,
  type HeatmapIntensity,
  type UsageHeatmapCell,
} from "@mobile/data/use-stats-previews";
import {
  HostResourcesSheet,
  formatMemoryMb,
} from "@mobile/components/stats-previews/HostResourcesSheet";
import { useApp } from "@mobile/state/AppProvider";
import { hostDisplayName } from "@mobile/store/host-name";
import { Button, Card, EmptyState, Screen, SectionTitle } from "@mobile/ui/primitives";
import { ScreenHeader } from "@mobile/ui/SessionChrome";
import { GlassIconButton } from "@mobile/ui/glass";
import { useSplitPane } from "@mobile/ui/split-pane-context";
import { Spinner } from "@mobile/ui/Spinner";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme, type Palette } from "@mobile/ui/theme";

/** What the heatmap spans. The totals are of the last 30 days, whatever number of days is asked for. */
const HEATMAP_WEEKS = 15;

function heatmapCellColor(intensity: HeatmapIntensity, palette: Palette): string {
  switch (intensity) {
    case 0:
      return palette.raised;
    case 1:
      return paletteTint(palette.accent, "3d") ?? palette.raised;
    case 2:
      return paletteTint(palette.accent, "75") ?? palette.accent;
    case 3:
      return paletteTint(palette.accent, "b8") ?? palette.accent;
    case 4:
      return palette.accent;
  }
}

/**
 * PRO-643 Stats, Usage & Quota Windows screen (Superdesign 43.01).
 *
 * It opens with the limit that ends first, then what is left of every agent's limits and what the last seven days
 * used. The activity totals, the 15-week heatmap, the cost by provider and the machine's processes are one press away.
 */
/** One machine's usage: on a tablet the page stays open while another machine is chosen, and then starts over with that one's. */
export default function StatsScreen() {
  const app = useApp();
  return <MachineUsage key={app.activeHost?.id ?? ""} />;
}

function MachineUsage() {
  const app = useApp();
  const { palette } = useTheme();
  const split = useSplitPane();
  const [showsAll, setShowsAll] = useState(false);
  const [selectedCell, setSelectedCell] = useState<UsageHeatmapCell | null>(null);
  const [resourcesOpen, setResourcesOpen] = useState(false);

  const hostName = app.activeHost ? hostDisplayName(app.activeHost) : "This computer";
  const connected = (app.connectionStage ?? "connected") === "connected";
  const statsApi =
    connected && app.activeHost && app.api && typeof app.api.hasStatsResources === "function"
      ? app.api
      : null;

  const stats = useStatsResources({
    api: statsApi,
    days: HEATMAP_WEEKS * 7,
    heatmapWeeks: HEATMAP_WEEKS,
    autoLoad: Boolean(statsApi),
  });

  const totals = useMemo(() => {
    const providers = stats.usage?.providers ?? [];
    const sessions = providers.reduce((sum, p) => sum + p.sessions, 0);
    const activities = providers.reduce((sum, p) => sum + p.activityCount, 0);
    return { sessions, activities };
  }, [stats.usage]);

  const ramPercent = useMemo(() => {
    const host = stats.resources?.host;
    if (!host || !host.totalMemoryMb || host.availableMemoryMb === null) return null;
    const used = Math.max(0, host.totalMemoryMb - host.availableMemoryMb);
    return Math.min(100, Math.round((used / host.totalMemoryMb) * 100));
  }, [stats.resources]);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const limits = useMemo(() => agentLimits(stats.quotas, now), [now, stats.quotas]);
  const headline = tightestLimit(limits);
  const week = useMemo(() => (stats.usage ? lastSevenDays(stats.usage.daily, stats.usage.rangeEnd) : null), [stats.usage]);

  const sortedProviders = useMemo<StatsProviderBreakdown[]>(() => {
    const list = stats.usage?.providers ?? [];
    return [...list]
      .filter((p) => p.hasData || p.totalTokens > 0)
      .sort((a, b) => (b.estimatedCostUsd ?? 0) - (a.estimatedCostUsd ?? 0) || b.totalTokens - a.totalTokens);
  }, [stats.usage]);

  const totalProviderTokens = useMemo(
    () => sortedProviders.reduce((sum, p) => sum + p.totalTokens, 0),
    [sortedProviders],
  );

  const warningSoft = "transparent";

  const resourcePillText = useMemo(() => {
    const parts: string[] = [];
    if (ramPercent !== null) parts.push(`${ramPercent}% RAM`);
    else if (stats.resources?.totalMemoryMb != null) {
      parts.push(formatMemoryMb(stats.resources.totalMemoryMb));
    }
    if (stats.orphanedProcesses.length > 0) {
      parts.push(
        `${stats.orphanedProcesses.length} ${stats.orphanedProcesses.length === 1 ? "orphan" : "orphans"}`,
      );
    }
    return parts.length ? parts.join(" · ") : "Host resources";
  }, [ramPercent, stats.resources, stats.orphanedProcesses.length]);

  const resetCredits = stats.quotas?.codex?.resetCredits?.availableCount ?? 0;
  const activeDaySummary = selectedCell
    ? `${selectedCell.day} · ${formatTokenCount(selectedCell.totalTokens)} tokens`
    : stats.heatmap
      ? `${stats.heatmap.rangeStart} to ${stats.heatmap.rangeEnd}`
      : "15-week activity";

  return (
    <View style={{ flex: 1, backgroundColor: palette.page }}>
      {split.isEmbeddedInSplit ? (
        <ScreenHeader
          title="Usage"
          trailing={
            statsApi ? (
              <GlassIconButton
                testID="stats-refresh-btn"
                label="Refresh stats"
                size={40}
                icon={<RefreshCw size={18} color={palette.ink} />}
                onPress={() => {
                  void stats.refresh(true);
                }}
              />
            ) : undefined
          }
        />
      ) : (
        <Stack.Screen
          options={{
            title: "Usage",
            headerLargeTitle: false,
            headerRight: () =>
              statsApi ? (
                <Pressable
                  testID="stats-refresh-btn"
                  accessibilityRole="button"
                  accessibilityLabel="Refresh stats"
                  disabled={stats.loading}
                  onPress={() => {
                    void stats.refresh(true);
                  }}
                  hitSlop={10}
                  style={({ pressed }) => ({ opacity: pressed || stats.loading ? 0.5 : 1 })}
                >
                  <RefreshCw size={18} color={palette.ink} />
                </Pressable>
              ) : null,
          }}
        />
      )}
      <Screen
        testID="stats-screen"
        refreshControl={
          statsApi ? (
            <RefreshControl
              refreshing={stats.loading}
              onRefresh={() => {
                void stats.refresh(true);
              }}
              tintColor={palette.accent}
            />
          ) : undefined
        }
      >
        {!app.activeHost ? (
          <EmptyState
            title="No computer connected"
            detail="Connect to a paired computer in Machines to inspect usage statistics, rate-limit quotas, and machine resources."
            icon={(color) => <BarChart3 size={28} color={color} />}
          />
        ) : stats.supported === false ? (
          <EmptyState
            title="Usage unavailable on this machine"
            detail={
              stats.unavailableMessage ??
              "Update TerminalX on this computer to view usage statistics."
            }
            icon={(color) => <BarChart3 size={28} color={color} />}
          />
        ) : (
          <>
            {/* Error Banner */}
            {stats.error ? (
              <Card
                testID="stats-error-card"
                style={[
                  styles.errorCard,
                  { borderColor: paletteTint(palette.danger, "66") ?? palette.border },
                ]}
              >
                <Text style={[styles.errorTitle, { color: palette.ink }]}>
                  Could not load usage
                </Text>
                <Text style={[styles.subcopy, { color: palette.muted }]}>{stats.error}</Text>
                <Button
                  label="Try again"
                  kind="secondary"
                  size="small"
                  onPress={() => {
                    void stats.refresh(true);
                  }}
                />
              </Card>
            ) : null}

            {/* Loading skeleton */}
            {(stats.loading || !connected) && !stats.usage ? (
              <Card style={styles.loadingCard}>
                <Spinner size={18} color={palette.accent} />
                <Text style={[styles.subcopy, { color: palette.muted }]}>
                  {connected ? `Reading usage and limits from ${hostName}…` : `Waiting for ${hostName}…`}
                </Text>
              </Card>
            ) : null}

            {headline ? <LimitHeadline limit={headline} now={now} /> : null}
            {limits.map((entry) => (
              <AgentLimitTile
                key={entry.id}
                limits={entry}
                now={now}
                note={entry.agent === "codex" && resetCredits ? `${resetCredits} ${resetCredits === 1 ? "reset credit" : "reset credits"} left` : null}
              />
            ))}
            {stats.quotas && !limits.length ? <Text style={[styles.subcopy, styles.note, { color: palette.muted }]}>No agent on this machine has told its limits yet.</Text> : null}
            {week && week.tokens > 0 ? <WeekChart week={week} on={(app.hosts?.length ?? 0) > 1 ? hostName : undefined} /> : null}

            {stats.usage ? (
              <Button
                testID="stats-more"
                label={showsAll ? "Show less" : "Show all activity"}
                kind="plain"
                accessibilityState={{ expanded: showsAll }}
                onPress={() => setShowsAll((shown) => !shown)}
                style={styles.more}
              />
            ) : null}
            {showsAll ? <>
            {/* Activity Totals 2x2 Grid */}
            {stats.usage ? (
              <>
                <SectionTitle>Last 30 days</SectionTitle>
                <View testID="stats-totals-grid" style={styles.grid}>
                  <Card style={styles.metricCard}>
                    <View style={styles.metricTop}>
                      <Text style={[styles.metricLabel, { color: palette.muted }]}>
                        Active days
                      </Text>
                      <Activity size={14} color={palette.muted} />
                    </View>
                    <Text style={[styles.metricValue, styles.tabular, { color: palette.ink }]}>
                      {String(stats.usage.activeDays)}
                    </Text>
                    <Text style={[styles.metricSub, { color: palette.muted }]}>
                      {stats.heatmap
                        ? `${stats.heatmap.currentStreakDays}d current streak`
                        : "Active coding days"}
                    </Text>
                  </Card>

                  <Card style={styles.metricCard}>
                    <View style={styles.metricTop}>
                      <Text style={[styles.metricLabel, { color: palette.muted }]}>
                        Sessions
                      </Text>
                      <Layers size={14} color={palette.muted} />
                    </View>
                    <Text style={[styles.metricValue, styles.tabular, { color: palette.ink }]}>
                      {String(totals.sessions)}
                    </Text>
                    <Text style={[styles.metricSub, { color: palette.muted }]}>
                      {totals.activities > 0
                        ? `${totals.activities} agent turns`
                        : "Across providers"}
                    </Text>
                  </Card>

                  <Card style={styles.metricCard}>
                    <View style={styles.metricTop}>
                      <Text style={[styles.metricLabel, { color: palette.muted }]}>
                        Tokens
                      </Text>
                      <Gauge size={14} color={palette.muted} />
                    </View>
                    <Text style={[styles.metricValue, styles.tabular, { color: palette.ink }]}>
                      {formatTokenCount(stats.usage.totalTokens)}
                    </Text>
                    <Text style={[styles.metricSub, { color: palette.muted }]}>
                      {stats.usage.cacheShare !== null
                        ? `${Math.round(stats.usage.cacheShare * 100)}% cache hit`
                        : `${formatTokenCount(stats.usage.outputTokens)} output`}
                    </Text>
                  </Card>

                  <Card style={styles.metricCard}>
                    <View style={styles.metricTop}>
                      <Text style={[styles.metricLabel, { color: palette.muted }]}>
                        Est. cost
                      </Text>
                      <DollarSign size={14} color={palette.muted} />
                    </View>
                    <Text style={[styles.metricValue, styles.tabular, { color: palette.ink }]}>
                      {formatUsd(stats.usage.estimatedCostUsd)}
                    </Text>
                    <Text style={[styles.metricSub, { color: palette.muted }]}>
                      {stats.usage.hasPartialCost ? "Partial model pricing" : "Local + API usage"}
                    </Text>
                  </Card>
                </View>
              </>
            ) : null}

            {/* 15-week Contribution Heatmap */}
            {stats.heatmap ? (
              <Card testID="stats-heatmap-card" style={styles.heatmapCard}>
                <View style={styles.heatmapHeader}>
                  <View style={styles.flex}>
                    <Text style={[styles.cardTitle, { color: palette.ink }]}>
                      Activity heatmap
                    </Text>
                    <Text
                      testID="stats-heatmap-selection"
                      numberOfLines={1}
                      style={[styles.subcopy, styles.tabular, { color: palette.muted }]}
                    >
                      {activeDaySummary}
                    </Text>
                  </View>
                  <View style={[styles.streakPill]}>
                    <Flame size={12} color={palette.accent} />
                    <Text
                      style={[styles.streakText, styles.tabular, { color: palette.accent }]}
                    >
                      {`${stats.heatmap.currentStreakDays}d streak`}
                    </Text>
                  </View>
                </View>

                <View testID="stats-heatmap-grid" style={styles.heatmapGrid}>
                  {stats.heatmap.weeks.map((week, weekIdx) => (
                    <View
                      key={week[0]?.day ?? `w-${weekIdx}`}
                      testID={`heatmap-week-${weekIdx}`}
                      style={styles.heatmapCol}
                    >
                      {week.map((cell) => {
                        const isSelected = selectedCell?.day === cell.day;
                        return (
                          <Pressable
                            key={cell.day}
                            testID={`heatmap-cell-${cell.day}`}
                            accessibilityRole="button"
                            accessibilityLabel={`${cell.day}, ${formatTokenCount(cell.totalTokens)} tokens`}
                            disabled={!cell.inRange}
                            onPress={() => setSelectedCell(cell)}
                            style={[
                              styles.heatmapCell,
                              {
                                backgroundColor: cell.inRange
                                  ? heatmapCellColor(cell.intensity, palette)
                                  : "transparent",
                                borderColor: isSelected ? palette.ink : "transparent",
                                borderWidth: isSelected ? 1.5 : 0,
                              },
                            ]}
                          />
                        );
                      })}
                    </View>
                  ))}
                </View>

                <View style={styles.heatmapLegend}>
                  <Text style={[styles.legendLabel, { color: palette.muted }]}>15 weeks</Text>
                  <View style={styles.legendScale}>
                    <Text style={[styles.legendLabel, { color: palette.muted }]}>Less</Text>
                    {([0, 1, 2, 3, 4] as const).map((level) => (
                      <View
                        key={level}
                        style={[
                          styles.legendSwatch,
                          { backgroundColor: heatmapCellColor(level, palette) },
                        ]}
                      />
                    ))}
                    <Text style={[styles.legendLabel, { color: palette.muted }]}>More</Text>
                  </View>
                </View>
              </Card>
            ) : null}

            {/* Provider / Model Token & Dollar Breakdown */}
            {sortedProviders.length > 0 ? (
              <>
                <SectionTitle>Cost & tokens by provider</SectionTitle>
                <Card testID="stats-providers-card">
                  {sortedProviders.map((prov, index) => {
                    const share =
                      totalProviderTokens > 0
                        ? Math.round((prov.totalTokens / totalProviderTokens) * 100)
                        : 0;
                    return (
                      <View
                        key={prov.id}
                        testID={`stats-provider-${prov.id}`}
                        style={[
                          styles.providerRow,
                          index > 0 && {
                            borderTopWidth: StyleSheet.hairlineWidth,
                            borderTopColor: palette.border,
                          },
                        ]}
                      >
                        <View style={styles.providerTop}>
                          <View style={styles.flex}>
                            <Text style={[styles.cardTitle, { color: palette.ink }]}>
                              {prov.lastModel ?? prov.label}
                            </Text>
                            <Text style={[styles.subcopy, styles.tabular, { color: palette.muted }]}>
                              {`${prov.label} · ${formatTokenCount(prov.totalTokens)} tok · ${prov.sessions} ${prov.sessions === 1 ? "session" : "sessions"}`}
                            </Text>
                          </View>
                          <View style={styles.providerRight}>
                            <Text style={[styles.cardTitle, styles.tabular, { color: palette.ink }]}>
                              {formatUsd(prov.estimatedCostUsd)}
                            </Text>
                            <Text style={[styles.footText, styles.tabular, { color: palette.muted }]}>
                              {`${share}%`}
                            </Text>
                          </View>
                        </View>
                        <View style={[styles.progressTrack, { backgroundColor: palette.raised }]}>
                          <View
                            style={[
                              styles.progressFill,
                              {
                                width: `${Math.max(4, share)}%`,
                                backgroundColor: palette.accent,
                              },
                            ]}
                          />
                        </View>
                      </View>
                    );
                  })}
                </Card>
              </>
            ) : null}
            <View style={styles.controlsRow}>
              <Pressable hitSlop={4}
                testID="stats-open-resources"
                accessibilityRole="button"
                accessibilityLabel="Open machine resources"
                onPress={() => setResourcesOpen(true)}
                style={({ pressed }) => [
                  styles.resourcePill,
                  {
                    backgroundColor:
                      stats.orphanedProcesses.length > 0 ? warningSoft : palette.card,
                    borderColor:
                      stats.orphanedProcesses.length > 0
                        ? (paletteTint(palette.warning, "55") ?? palette.border)
                        : palette.border,
                    transform: [{ scale: pressed ? 0.97 : 1 }],
                  },
                ]}
              >
                <Cpu
                  size={14}
                  color={
                    stats.orphanedProcesses.length > 0 ? palette.warning : palette.accent
                  }
                />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.resourcePillText,
                    styles.tabular,
                    {
                      color:
                        stats.orphanedProcesses.length > 0 ? palette.warning : palette.ink,
                    },
                  ]}
                >
                  {resourcePillText}
                </Text>
              </Pressable>
            </View>
            </> : null}
          </>
        )}
      </Screen>

      <HostResourcesSheet
        visible={resourcesOpen}
        api={statsApi}
        hostName={hostName}
        onClose={() => setResourcesOpen(false)}
        resources={stats.resources}
        canDrive={stats.canDrive}
        loading={stats.loading}
        error={stats.error}
        killingProcessId={stats.killingProcessId}
        onRefresh={stats.refreshResources}
        onKillProcess={stats.killProcess}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  controlsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    flexWrap: "wrap",
  },
  resourcePill: {
    minHeight: 36,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    maxWidth: "100%",
  },
  resourcePillText: { ...typography.support, fontWeight: "600" },
  errorCard: { padding: 14, gap: 8 },
  errorTitle: { ...typography.body, fontWeight: "600" },
  loadingCard: {
    padding: 20,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
  },
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  metricCard: {
    width: "48%",
    flexGrow: 1,
    minWidth: 132,
    padding: 13,
    gap: 4,
  },
  metricTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  metricLabel: { flexShrink: 1, ...typography.support, fontWeight: "600" },
  metricValue: { fontSize: 20, fontWeight: "600", letterSpacing: -0.4 },
  metricSub: { ...typography.support },
  heatmapCard: { padding: 14, gap: 12 },
  heatmapHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  cardTitle: { ...typography.body, fontWeight: "600" },
  subcopy: { ...typography.support },
  streakPill: { flexDirection: "row",
    alignItems: "center",
    gap: 4 },
  streakText: { ...typography.support, fontWeight: "600" },
  heatmapGrid: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 4,
  },
  heatmapCol: {
    flex: 1,
    gap: 4,
  },
  heatmapCell: {
    aspectRatio: 1,
    borderRadius: 3,
    minHeight: 10,
  },
  heatmapLegend: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  legendScale: { flexDirection: "row", alignItems: "center", gap: 4 },
  legendSwatch: { width: 10, height: 10, borderRadius: 2 },
  legendLabel: { ...typography.support },
  progressTrack: { height: 7, borderRadius: 999, overflow: "hidden" },
  progressFill: { height: "100%", borderRadius: 999 },
  more: { alignSelf: "flex-start", marginTop: 6, paddingHorizontal: 4 },
  note: { paddingHorizontal: 4 },
  footText: { ...typography.support },
  providerRow: { padding: 14, gap: 8 },
  providerTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  providerRight: { alignItems: "flex-end", gap: 2 },
  tabular: { fontVariant: ["tabular-nums"] },
});
