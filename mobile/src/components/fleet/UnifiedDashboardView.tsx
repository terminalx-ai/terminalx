import { memo, useCallback, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { Platform, Pressable, SectionList, StyleSheet, Text, View } from "react-native";
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudOff,
  GitPullRequest,
  Laptop,
  Monitor,
  Server,
  ServerOff,
  WifiOff,
} from "lucide-react-native";
import { shortTime, spokenTime } from "@mobile/data/session-list";
import type {
  UnifiedDashboardItem,
  UnifiedDashboardLane,
  UnifiedDashboardModel,
  UnifiedDashboardSection,
  UnifiedGroupBy,
  UnifiedHostBanner,
} from "@mobile/state/unified-dashboard";
import { EmptyState } from "@mobile/ui/primitives";
import { markColor, LiveStatusGroupIcon, RowStatusMark } from "@mobile/ui/RowStatusMark";
import type { LiveStatusGroup } from "@mobile/data/session-list";
import { Spinner } from "@mobile/ui/Spinner";
import { rowActionProps, type RowAction } from "@mobile/ui/row-actions";
import { useTheme, type Palette } from "@mobile/ui/theme";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface UnifiedDashboardViewProps {
  model: UnifiedDashboardModel;
  groupBy: UnifiedGroupBy;
  onOpenHostSession(item: UnifiedDashboardItem): void;
  onOpenCloudWorkspace(item: UnifiedDashboardItem): void;
  onRetryHost?(hostId: string): void;
  onTransferHostSession?(item: UnifiedDashboardItem): void;
  canTransfer?: boolean;
  query?: string;
  /** The front desk, over the lanes. */
  intro?: ReactNode;
  contentPaddingTop: number;
  contentPaddingBottom: number;
  scrollIndicatorTop: number;
  scrollIndicatorBottom: number;
  refreshControl?: ReactElement;
}

const LANE_HEADER_TITLE: Record<UnifiedDashboardLane, string> = {
  needs_you: "Needs you",
  working: "Running",
  in_review: "In review",
  done: "Done and idle",
};

const LANE_LIVE_STATUS: Record<UnifiedDashboardLane, LiveStatusGroup> = {
  needs_you: "needs_attention",
  working: "running",
  in_review: "unread",
  done: "idle",
};

function laneAccentColor(lane: UnifiedDashboardLane, palette: Palette): string {
  switch (lane) {
    case "needs_you":
      return palette.warning;
    case "working":
      return palette.info;
    case "in_review":
      return palette.success;
    case "done":
      return palette.faint;
  }
}

/**
 * PRO-637 Unified All Machines & Cloud Agent Dashboard (Superdesign 37.01).
 *
 * Renders sessions and workspaces of every machine by status or by machine (chosen in the Sessions menu),
 * with a quiet line for a machine that cannot be reached.
 * Strictly NEVER passively wakes stopped Cloud Workspaces.
 */
export function UnifiedDashboardView({
  model,
  groupBy,
  onOpenHostSession,
  onOpenCloudWorkspace,
  onRetryHost,
  onTransferHostSession,
  canTransfer = false,
  query = "",
  intro = null,
  contentPaddingTop,
  contentPaddingBottom,
  scrollIndicatorTop,
  scrollIndicatorBottom,
  refreshControl,
}: UnifiedDashboardViewProps) {
  const { palette } = useTheme();
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set());
  const toggleSection = useCallback((sectionKey: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(sectionKey)) next.delete(sectionKey);
      else next.add(sectionKey);
      return next;
    });
  }, []);
  const querying = query.trim().length > 0;
  const visibleSections = useMemo(
    () =>
      model.sections.map((section) => {
        const collapsed = !querying && collapsedKeys.has(section.key);
        return {
          ...section,
          totalCount: section.data.length,
          collapsed,
          data: collapsed ? [] : section.data,
        };
      }),
    [collapsedKeys, model.sections, querying],
  );

  const listHeader = (
    <>
    {intro}
    <View style={styles.listHeader}>
      {/* Which machines this list is missing, or still waiting for */}
      {model.hostBanners.length > 0 ? (
        <View testID="unified-host-banners" style={styles.banners}>
          {model.hostBanners.map((banner) => (
            <HostBannerRow key={banner.hostId} banner={banner} onRetry={onRetryHost} />
          ))}
        </View>
      ) : null}
    </View>
    </>
  );

  const empty = query.trim().length > 0 ? (
    <EmptyState
      title="No matches"
      detail="No session or cloud VM across your machines matches those words."
    />
  ) : (
    <EmptyState
      title="All quiet across your machines"
      detail="Active sessions from your paired machines and cloud VMs will appear here."
    />
  );

  return (
    <SectionList<UnifiedDashboardItem, UnifiedDashboardSection & { totalCount: number; collapsed: boolean }>
      testID="unified-dashboard-list"
      sections={visibleSections}
      keyExtractor={(item) => item.key}
      contentInsetAdjustmentBehavior="never"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      stickySectionHeadersEnabled={false}
      style={{ backgroundColor: palette.page }}
      contentContainerStyle={{
        paddingTop: contentPaddingTop,
        paddingBottom: contentPaddingBottom,
      }}
      scrollIndicatorInsets={{ top: scrollIndicatorTop, bottom: scrollIndicatorBottom }}
      refreshControl={refreshControl}
      ListHeaderComponent={listHeader}
      renderSectionHeader={({ section }) => (
        <UnifiedSectionHeader
          section={section}
          groupBy={groupBy}
          totalCount={section.totalCount}
          collapsed={section.collapsed}
          onToggle={() => toggleSection(section.key)}
        />
      )}
      renderSectionFooter={({ section }) => <View style={section.collapsed ? styles.sectionGapCollapsed : styles.sectionGap} />}
      renderItem={({ item, index, section }) => (
        <UnifiedDashboardRow
          item={item}
          first={index === 0}
          last={index === section.data.length - 1}
          canTransfer={
            canTransfer &&
            item.origin.kind === "host" &&
            item.origin.isForeground &&
            item.origin.connectionStage === "connected"
          }
          onPress={() =>
            item.origin.kind === "host"
              ? onOpenHostSession(item)
              : onOpenCloudWorkspace(item)
          }
          onTransfer={
            onTransferHostSession && item.origin.kind === "host"
              ? () => onTransferHostSession(item)
              : undefined
          }
        />
      )}
      ListEmptyComponent={intro && !querying ? undefined : empty}
    />
  );
}

function HostBannerRow({
  banner,
  onRetry,
}: {
  banner: UnifiedHostBanner;
  onRetry?: (hostId: string) => void;
}) {
  const { palette } = useTheme();
  const connecting = banner.stage === "connecting" || banner.stage === "reconnecting";

  if (connecting) {
    return (
      <View
        testID={`host-banner-${banner.hostId}`}
        accessibilityLiveRegion="polite"
        style={styles.connectingBanner}
      >
        <Spinner size={13} color={palette.info} />
        <Text numberOfLines={1} style={[styles.bannerText, { color: palette.muted }]}>
          <Text style={[styles.bannerStrong, { color: palette.ink }]}>{banner.hostName}</Text>
          {" is connecting…"}
        </Text>
      </View>
    );
  }

  const cachedNote =
    banner.sessionCount > 0
      ? ` · ${banner.sessionCount} cached`
      : banner.stage === "disconnected-on-mac"
        ? " · disconnected on computer"
        : "";

  return (
    <View
      testID={`host-banner-${banner.hostId}`}
      accessibilityLiveRegion="polite"
      style={styles.offlineBanner}
    >
      <View style={styles.bannerLeft}>
        <WifiOff size={14} color={palette.muted} strokeWidth={2} />
        <Text numberOfLines={2} style={[styles.bannerText, { color: palette.muted }]}>
          <Text style={styles.bannerStrong}>{banner.hostName}</Text>
          {` is offline${cachedNote}`}
        </Text>
      </View>
      {onRetry ? (
        <Pressable
          testID={`retry-host-${banner.hostId}`}
          accessibilityRole="button"
          accessibilityLabel={`Retry ${banner.hostName}`}
          hitSlop={6}
          onPress={() => onRetry(banner.hostId)}
          style={({ pressed }) => [
            styles.retryBtn,
            { backgroundColor: palette.raised, transform: [{ scale: pressed ? 0.97 : 1 }] },
          ]}
        >
          <Text style={[styles.retryBtnText, { color: palette.ink }]}>Retry</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function UnifiedSectionHeader({
  section,
  groupBy,
  totalCount,
  collapsed,
  onToggle,
}: {
  section: UnifiedDashboardSection;
  groupBy: UnifiedGroupBy;
  totalCount: number;
  collapsed: boolean;
  onToggle(): void;
}) {
  const { palette } = useTheme();
  const Chevron = collapsed ? ChevronRight : ChevronDown;

  if (groupBy === "status" && section.lane) {
    const tone = laneAccentColor(section.lane, palette);
    const titleColor = palette.ink;
    return (
      <Pressable
        testID={`lane-header-${section.lane}`}
        accessibilityRole="button"
        accessibilityState={{ expanded: !collapsed }}
        accessibilityLabel={`${LANE_HEADER_TITLE[section.lane]} ${totalCount}`}
        hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
        onPress={onToggle}
        style={({ pressed }) => [styles.sectionHeader, pressed && styles.sectionHeaderPressed]}
      >
        <View style={styles.sectionHeaderLeft}>
          <Chevron size={14} color={palette.muted} strokeWidth={2} />
          <LiveStatusGroupIcon
            status={LANE_LIVE_STATUS[section.lane]}
            palette={palette}
            size={14}
            color={tone}
            active={section.lane === "working"}
          />
          <Text numberOfLines={1} style={[styles.laneTitle, { color: titleColor }]}>
            {LANE_HEADER_TITLE[section.lane]}
          </Text>
        </View>
        <View style={[styles.countPill]}>
          <Text style={[styles.countPillText, { color: palette.muted }]}>
            {totalCount}
          </Text>
        </View>
      </Pressable>
    );
  }

  const isCloud = section.originKind === "cloud";
  const isOffline = !isCloud && section.connectionStage && section.connectionStage !== "connected";
  return (
    <Pressable
      testID={`machine-header-${section.key}`}
      accessibilityRole="button"
      accessibilityState={{ expanded: !collapsed }}
      accessibilityLabel={`${section.title} ${totalCount}`}
      hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
      onPress={onToggle}
      style={({ pressed }) => [styles.sectionHeader, pressed && styles.sectionHeaderPressed]}
    >
      <View style={styles.sectionHeaderLeft}>
        <Chevron size={14} color={palette.muted} strokeWidth={2} />
        {isCloud ? (
          <Cloud size={14} color={palette.success} strokeWidth={2} />
        ) : isOffline ? (
          <ServerOff size={14} color={palette.muted} strokeWidth={2} />
        ) : (
          <Server size={14} color={palette.accent} strokeWidth={2} />
        )}
        <Text numberOfLines={1} style={[styles.machineHeaderTitle, { color: palette.ink }]}>
          {section.title}
        </Text>
        {section.subtitle ? (
          <Text numberOfLines={1} style={[styles.machineHeaderSub, { color: palette.faint }]}>
            {`· ${section.subtitle}`}
          </Text>
        ) : null}
      </View>
      <View style={[styles.countPill]}>
        <Text style={[styles.countPillText, { color: palette.muted }]}>
          {totalCount}
        </Text>
      </View>
    </Pressable>
  );
}

const UnifiedDashboardRow = memo(function UnifiedDashboardRow({
  item,
  first,
  last,
  canTransfer,
  onPress,
  onTransfer,
}: {
  item: UnifiedDashboardItem;
  first: boolean;
  last: boolean;
  canTransfer: boolean;
  onPress(): void;
  onTransfer?: () => void;
}) {
  const { palette } = useTheme();
  // Moving a session is needed now and then: a long press offers it, as it offers a session's other actions.
  const actions: RowAction[] = canTransfer && onTransfer && item.hostRow ? [{ name: "transfer", label: "Transfer to another machine", run: onTransfer }] : [];
  const isCloud = item.origin.kind === "cloud";
  const isStoppedCloud = item.origin.kind === "cloud" && item.origin.isStopped;
  const isOfflineHost =
    item.origin.kind === "host" && item.origin.connectionStage !== "connected";

  const statusTone = isStoppedCloud || isOfflineHost
    ? palette.muted
    : item.mark === "idle" && !item.hostRow
      ? palette.muted
      : markColor(item.mark, palette, item.hostRow?.status.status);

  const tabCount = item.hostRow?.row.tabs.length ?? 0;
  const statusDetail = isStoppedCloud
    ? `${item.statusLabel} · Stays asleep until you start it`
    : isOfflineHost
      ? `${item.statusLabel} · Cached summary`
      : tabCount > 1
        ? `${item.statusLabel} · ${tabCount} tabs`
        : item.statusLabel;

  const originText =
    item.origin.kind === "host"
      ? isOfflineHost
        ? `${item.origin.hostName} · Offline`
        : item.origin.hostName
      : isStoppedCloud
        ? "Cloud · Stopped"
        : item.origin.cloudState.toLowerCase() === "running"
          ? "Cloud · Running"
          : `Cloud · ${item.origin.cloudState}`;

  const accessibilityLabel = [
    item.title,
    statusDetail,
    originText,
    item.branch || item.project,
    item.time ? spokenTime(item.time) : "",
  ]
    .filter(Boolean)
    .join(", ");



  const pillInk = palette.muted;

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: palette.card, borderColor: palette.border },
        first && styles.cardTop,
        last && styles.cardBottom,
      ]}
    >
      {first ? null : <View style={[styles.divider, { backgroundColor: palette.border }]} />}
      <View style={[styles.rowShell, isOfflineHost && styles.offlineRow]}>
        <Pressable
          testID={`unified-row-${item.key}`}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          accessibilityHint={
            isStoppedCloud
              ? "Opens cloud VM details without waking it"
              : isCloud
                ? "Opens cloud VM"
                : `Opens session on ${item.origin.kind === "host" ? item.origin.hostName : "machine"}`
          }
          {...rowActionProps(item.title, actions)}
          onPress={onPress}
          style={({ pressed }) => [styles.row, pressed && { backgroundColor: palette.raised }]}
        >
          <View style={styles.markWrap}>
            {isStoppedCloud || isOfflineHost ? (
              <View style={[styles.mutedDot, { backgroundColor: palette.faint }]} />
            ) : item.lane === "in_review" && !item.hostRow?.status.status ? (
              <GitPullRequest size={17} color={palette.success} strokeWidth={2} />
            ) : (
              <RowStatusMark
                mark={item.mark}
                status={item.hostRow?.status.status}
                unread={item.hostRow?.row.unread}
                palette={palette}
                size={18}
              />
            )}
          </View>

          <View style={styles.body}>
            <View style={styles.titleRow}>
              <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
                {item.title}
              </Text>
              {item.time > 0 ? (
                <Text style={[styles.time, { color: palette.faint }]}>{shortTime(item.time)}</Text>
              ) : null}
            </View>

            <Text numberOfLines={1} style={[styles.statusLine, { color: statusTone }]}>
              {statusDetail}
            </Text>

            <View style={styles.metaRow}>
              <View
                testID={`origin-pill-${item.key}`}
                style={[styles.originPill]}
              >
                <OriginIcon item={item} color={pillInk} />
                <Text numberOfLines={1} style={[styles.originPillText, { color: pillInk }]}>
                  {originText}
                </Text>
              </View>

              {isStoppedCloud ? (
                <Text testID={`no-auto-wake-${item.key}`} style={[styles.noAutoWake, { color: palette.faint }]}>
                  No auto-wake
                </Text>
              ) : (
                <Text numberOfLines={1} style={[styles.projectMono, { color: palette.faint }]}>
                  {item.branch || item.project}
                </Text>
              )}
            </View>
          </View>
        </Pressable>

      </View>
    </View>
  );
});

function OriginIcon({ item, color }: { item: UnifiedDashboardItem; color: string }) {
  if (item.origin.kind === "cloud") {
    return item.origin.isStopped ? (
      <CloudOff size={11} color={color} strokeWidth={2} />
    ) : (
      <Cloud size={11} color={color} strokeWidth={2} />
    );
  }
  if (item.origin.connectionStage !== "connected") {
    return <ServerOff size={11} color={color} strokeWidth={2} />;
  }
  if (item.origin.headless || item.origin.machineIcon === "server") {
    return <Server size={11} color={color} strokeWidth={2} />;
  }
  if (item.origin.machineIcon === "laptop") {
    return <Laptop size={11} color={color} strokeWidth={2} />;
  }
  return <Monitor size={11} color={color} strokeWidth={2} />;
}

const RADIUS = 14;

const styles = StyleSheet.create({
  listHeader: {
    paddingHorizontal: 16,
    paddingBottom: 6,
    gap: 10,
  },
  banners: {
    gap: 6,
  },
  offlineBanner: {
    paddingHorizontal: 4,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  connectingBanner: {
    paddingHorizontal: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  bannerLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  bannerText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
  },
  bannerStrong: {
    fontWeight: "600",
  },
  retryBtn: {
    minHeight: 28,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    justifyContent: "center",
    alignItems: "center",
  },
  retryBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    minHeight: 32,
    marginTop: 8,
    marginBottom: 6,
    marginHorizontal: 20,
  },
  sectionHeaderPressed: {
    opacity: 0.65,
  },
  sectionHeaderLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  laneDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  laneTitle: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: "600",
  },
  machineHeaderTitle: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: "600",
  },
  machineHeaderSub: {
    fontSize: 12,
    flexShrink: 1,
  },
  countPill: { flexShrink: 0 },
  countPillText: {
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  sectionGap: {
    height: 8,
  },
  sectionGapCollapsed: {
    height: 2,
  },
  card: {
    marginHorizontal: 16,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  cardTop: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: RADIUS,
    borderTopRightRadius: RADIUS,
  },
  cardBottom: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomLeftRadius: RADIUS,
    borderBottomRightRadius: RADIUS,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
  },
  rowShell: {
    flexDirection: "row",
    alignItems: "center",
  },
  offlineRow: {
    opacity: 0.72,
  },
  row: {
    flex: 1,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    minHeight: 62,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  markWrap: {
    marginTop: 2,
    width: 20,
    height: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  mutedDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  body: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  title: {
    flex: 1,
    fontSize: 15,
    lineHeight: 21,
    fontWeight: "600",
    letterSpacing: -0.25,
  },
  time: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  statusLine: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600",
  },
  metaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingTop: 2,
  },
  originPill: { flexDirection: "row",
    alignItems: "center",
    gap: 4,
    maxWidth: "100%" },
  originPillText: {
    fontSize: 12,
    fontWeight: "400",
    flexShrink: 1,
  },
  noAutoWake: {
    fontSize: 12,
    fontWeight: "500",
  },
  projectMono: {
    fontSize: 12,
    fontFamily: MONO,
    flexShrink: 1,
  },
});
