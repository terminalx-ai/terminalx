import { useMemo, useState } from "react";
import { Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import { Stack } from "expo-router";
import {
  Activity,
  BarChart3,
  Clock,
  Cpu,
  DollarSign,
  Flame,
  Gauge,
  Layers,
  RefreshCw,
} from "lucide-react-native";
import type {
  AccountQuotaSummary,
  QuotaWindowInfo,
  StatsProviderBreakdown,
} from "@mobile/data/host-api";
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

type TimeframeKey = "7d" | "30d" | "all";

const TIMEFRAME_DAYS: Record<TimeframeKey, number> = {
  "7d": 7,
  "30d": 30,
  all: 105,
};

const HEATMAP_WEEKS = 15;

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

export function formatUsd(amount: number | null | undefined): string {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return "—";
  if (amount === 0) return "$0.00";
  if (amount < 0.01) return "<$0.01";
  return `$${amount.toFixed(2)}`;
}

export function formatResetCountdown(resetsAtMs: number | null, nowMs = Date.now()): string {
  if (typeof resetsAtMs !== "number" || !Number.isFinite(resetsAtMs)) return "Reset window unknown";
  const diffMs = resetsAtMs - nowMs;
  if (diffMs <= 0) return "Resets soon";
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `Resets in ${days}d ${hours}h`;
  if (hours > 0) return `Resets in ${hours}h ${minutes}m`;
  return `Resets in ${minutes}m`;
}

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

function quotaColor(usedPercent: number, palette: Palette): string {
  if (usedPercent >= 98) return palette.danger;
  if (usedPercent >= 80) return palette.warning;
  return palette.success;
}

/**
 * PRO-643 Stats, Usage & Quota Windows screen (Superdesign 43.01).
 *
 * Displays activity totals, a 15-week contribution heatmap, provider/model
 * token & dollar cost breakdown, per-account Claude/Codex rate-limit quota
 * reset windows, and a direct trigger for the Host Resources monitor sheet.
 */
export default function StatsScreen() {
  const app = useApp();
  const { palette } = useTheme();
  const split = useSplitPane();
  const [timeframe, setTimeframe] = useState<TimeframeKey>("30d");
  const [selectedCell, setSelectedCell] = useState<UsageHeatmapCell | null>(null);
  const [resourcesOpen, setResourcesOpen] = useState(false);

  const hostName = app.activeHost ? hostDisplayName(app.activeHost) : "This computer";
  const statsApi =
    app.activeHost && app.api && typeof app.api.hasStatsResources === "function"
      ? app.api
      : null;

  const stats = useStatsResources({
    api: statsApi,
    days: TIMEFRAME_DAYS[timeframe],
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

  const accountGroups = useMemo<AccountQuotaSummary[]>(() => {
    if (!stats.quotas) return [];
    if (stats.quotas.accounts.length > 0) return stats.quotas.accounts;
    if (stats.quotas.windows.length === 0) return [];
    const byAgent = new Map<string, QuotaWindowInfo[]>();
    for (const w of stats.quotas.windows) {
      const list = byAgent.get(w.agent) ?? [];
      list.push(w);
      byAgent.set(w.agent, list);
    }
    return [...byAgent.entries()].map(([agent, windows]) => ({
      agent,
      accountId: agent,
      label: agent === "claude" ? "Claude" : agent === "codex" ? "Codex" : agent,
      windows,
      error: null,
      unavailable: false,
    }));
  }, [stats.quotas]);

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

  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;
  const warningSoft = paletteTint(palette.warning, "24") ?? palette.raised;
  const dangerSoft = paletteTint(palette.danger, "24") ?? palette.raised;
  const successSoft = paletteTint(palette.success, "24") ?? palette.raised;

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

  const activeDaySummary = selectedCell
    ? `${selectedCell.day} · ${formatTokenCount(selectedCell.totalTokens)} tokens`
    : stats.heatmap
      ? `${stats.heatmap.rangeStart} to ${stats.heatmap.rangeEnd}`
      : "15-week activity";

  return (
    <View style={{ flex: 1, backgroundColor: palette.page }}>
      {split.isEmbeddedInSplit ? (
        <ScreenHeader
          title="Stats & usage"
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
            title: "Stats & usage",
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
            detail="Connect to a paired computer in Machines to inspect usage statistics, rate-limit quotas, and host resources."
            icon={(color) => <BarChart3 size={28} color={color} />}
          />
        ) : stats.supported === false ? (
          <EmptyState
            title="Stats unavailable on this host"
            detail={
              stats.unavailableMessage ??
              "Update TerminalX on this computer to view usage statistics."
            }
            icon={(color) => <BarChart3 size={28} color={color} />}
          />
        ) : (
          <>
            {/* Top controls: Timeframe + Host resources pill */}
            <View style={styles.controlsRow}>
              <View style={[styles.timeframeBar, { backgroundColor: palette.raised }]}>
                {(
                  [
                    { id: "7d", label: "7d" },
                    { id: "30d", label: "30d" },
                    { id: "all", label: "All" },
                  ] as const
                ).map((item) => {
                  const selected = timeframe === item.id;
                  return (
                    <Pressable
                      key={item.id}
                      testID={`stats-range-${item.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => {
                        setSelectedCell(null);
                        setTimeframe(item.id);
                      }}
                      style={[
                        styles.timeframeItem,
                        selected && { backgroundColor: palette.card },
                      ]}
                    >
                      <Text
                        style={[
                          styles.timeframeText,
                          { color: selected ? palette.ink : palette.muted },
                        ]}
                      >
                        {item.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Pressable
                testID="stats-open-resources"
                accessibilityRole="button"
                accessibilityLabel="Open host resources"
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
                    opacity: pressed ? 0.72 : 1,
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
                  Could not load stats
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
            {stats.loading && !stats.usage ? (
              <Card style={styles.loadingCard}>
                <Spinner size={18} color={palette.accent} />
                <Text style={[styles.subcopy, { color: palette.muted }]}>
                  {`Reading usage and quotas from ${hostName}…`}
                </Text>
              </Card>
            ) : null}

            {/* Activity Totals 2x2 Grid */}
            {stats.usage ? (
              <>
                <SectionTitle>
                  {timeframe === "7d"
                    ? "Activity · Last 7 days"
                    : timeframe === "30d"
                      ? "Activity · Last 30 days"
                      : "Activity · 15 weeks"}
                </SectionTitle>
                <View testID="stats-totals-grid" style={styles.grid}>
                  <Card style={styles.metricCard}>
                    <View style={styles.metricTop}>
                      <Text style={[styles.metricLabel, { color: palette.muted }]}>
                        Active days
                      </Text>
                      <Activity size={14} color={palette.accent} />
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
                      <Layers size={14} color={palette.info} />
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
                      <Gauge size={14} color={palette.success} />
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
                      <DollarSign size={14} color={palette.warning} />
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
                  <View style={[styles.streakPill, { backgroundColor: accentSoft }]}>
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

            {/* Per-Account Rate-Limit Quota Reset Windows */}
            {accountGroups.length > 0 ? (
              <>
                <SectionTitle>Usage limits by account</SectionTitle>
                <View testID="stats-quotas-section" style={styles.stackGap}>
                  {accountGroups.map((account) => {
                    const peak = account.windows.reduce(
                      (max, w) => Math.max(max, w.usedPercent),
                      0,
                    );
                    const statusBadge = account.unavailable
                      ? { label: "Unavailable", bg: palette.raised, fg: palette.muted }
                      : peak >= 98
                        ? { label: "Limited", bg: dangerSoft, fg: palette.danger }
                        : peak >= 80
                          ? { label: "Near limit", bg: warningSoft, fg: palette.warning }
                          : { label: "Live", bg: successSoft, fg: palette.success };

                    return (
                      <Card
                        key={`${account.agent}:${account.accountId}`}
                        testID={`quota-account-${account.accountId}`}
                        style={styles.quotaCard}
                      >
                        <View style={styles.quotaHeader}>
                          <View style={styles.flex}>
                            <Text style={[styles.cardTitle, { color: palette.ink }]}>
                              {account.label}
                            </Text>
                            <Text style={[styles.subcopy, { color: palette.muted }]}>
                              {account.agent === "claude"
                                ? "Claude"
                                : account.agent === "codex"
                                  ? "Codex"
                                  : account.agent}
                            </Text>
                          </View>
                          <View style={[styles.pill, { backgroundColor: statusBadge.bg }]}>
                            <Text style={[styles.pillText, { color: statusBadge.fg }]}>
                              {statusBadge.label}
                            </Text>
                          </View>
                        </View>

                        {account.error ? (
                          <Text style={[styles.subcopy, { color: palette.danger }]}>
                            {account.error}
                          </Text>
                        ) : null}

                        {account.windows.map((win) => {
                          const clamped = Math.max(0, Math.min(100, Math.round(win.usedPercent)));
                          const barColor = quotaColor(clamped, palette);
                          return (
                            <View
                              key={`${account.accountId}:${win.key}`}
                              testID={`quota-window-${win.key}`}
                              style={styles.quotaWindow}
                            >
                              <View style={styles.quotaWindowTop}>
                                <Text style={[styles.windowLabel, { color: palette.ink }]}>
                                  {win.label}
                                </Text>
                                <Text
                                  style={[
                                    styles.windowPct,
                                    styles.tabular,
                                    { color: barColor },
                                  ]}
                                >
                                  {`${clamped}%`}
                                </Text>
                              </View>
                              <View
                                style={[
                                  styles.progressTrack,
                                  { backgroundColor: palette.raised },
                                ]}
                              >
                                <View
                                  style={[
                                    styles.progressFill,
                                    { width: `${clamped}%`, backgroundColor: barColor },
                                  ]}
                                />
                              </View>
                              <View style={styles.quotaWindowFoot}>
                                <View style={styles.resetRow}>
                                  <Clock size={11} color={palette.faint} />
                                  <Text style={[styles.footText, { color: palette.muted }]}>
                                    {formatResetCountdown(win.resetsAt)}
                                  </Text>
                                </View>
                                <Text style={[styles.footText, styles.tabular, { color: palette.muted }]}>
                                  {`${Math.max(0, 100 - clamped)}% remaining`}
                                </Text>
                              </View>
                            </View>
                          );
                        })}

                        {account.agent === "codex" && stats.quotas?.codex?.resetCredits ? (
                          <Text style={[styles.footText, { color: palette.muted }]}>
                            {`Reset credits: ${stats.quotas.codex.resetCredits.availableCount} left`}
                          </Text>
                        ) : null}
                      </Card>
                    );
                  })}
                </View>
              </>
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
  timeframeBar: {
    flexDirection: "row",
    padding: 3,
    borderRadius: 10,
  },
  timeframeItem: {
    minWidth: 44,
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  timeframeText: { fontSize: 13, fontWeight: "600" },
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
  resourcePillText: { fontSize: 12, fontWeight: "600" },
  errorCard: { padding: 14, gap: 8 },
  errorTitle: { fontSize: 15, fontWeight: "700" },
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
  metricLabel: { flexShrink: 1, fontSize: 12, fontWeight: "600" },
  metricValue: { fontSize: 22, fontWeight: "700", letterSpacing: -0.4 },
  metricSub: { fontSize: 12 },
  heatmapCard: { padding: 14, gap: 12 },
  heatmapHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  cardTitle: { fontSize: 15, fontWeight: "600" },
  subcopy: { fontSize: 12, lineHeight: 17 },
  streakPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  streakText: { fontSize: 12, fontWeight: "600" },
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
  legendLabel: { fontSize: 11 },
  stackGap: { gap: 10 },
  quotaCard: { padding: 14, gap: 12 },
  quotaHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  pill: { borderRadius: 7, paddingHorizontal: 8, paddingVertical: 3 },
  pillText: { fontSize: 11, fontWeight: "600" },
  quotaWindow: { gap: 5 },
  quotaWindowTop: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  windowLabel: { fontSize: 13, fontWeight: "600", flex: 1 },
  windowPct: { fontSize: 13, fontWeight: "700" },
  progressTrack: { height: 7, borderRadius: 999, overflow: "hidden" },
  progressFill: { height: "100%", borderRadius: 999 },
  quotaWindowFoot: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 4,
  },
  resetRow: { flexDirection: "row", alignItems: "center", gap: 4 },
  footText: { fontSize: 11 },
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
