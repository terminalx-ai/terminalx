import { memo, useCallback, useMemo, useState, type ReactElement } from "react";
import { Platform, Pressable, SectionList, StyleSheet, Text, View } from "react-native";
import {
  ArrowRightLeft,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudOff,
  Columns3,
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
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme, type Palette } from "@mobile/ui/theme";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface UnifiedDashboardViewProps {
  model: UnifiedDashboardModel;
  groupBy: UnifiedGroupBy;
  onChangeGroupBy(next: UnifiedGroupBy): void;
  onOpenHostSession(item: UnifiedDashboardItem): void;
  onOpenCloudWorkspace(item: UnifiedDashboardItem): void;
  onRetryHost?(hostId: string): void;
  onTransferHostSession?(item: UnifiedDashboardItem): void;
  canTransfer?: boolean;
  query?: string;
  contentPaddingTop: number;
  contentPaddingBottom: number;
  scrollIndicatorTop: number;
  scrollIndicatorBottom: number;
  refreshControl?: ReactElement;
}

const LANE_HEADER_TITLE: Record<UnifiedDashboardLane, string> = {
  needs_you: "Needs attention",
  working: "Running",
  in_review: "In review / Ready to merge",
  done: "Done / Idle",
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
 * Renders the By Status (4 priority lanes) vs By Machine / Project segmented
 * toggle, offline/connecting host banners, and unified session + cloud workspace
 * rows with origin pills. Strictly NEVER passively wakes stopped Cloud Workspaces.
 */
export function UnifiedDashboardView({
  model,
  groupBy,
  onChangeGroupBy,
  onOpenHostSession,
  onOpenCloudWorkspace,
  onRetryHost,
  onTransferHostSession,
  canTransfer = false,
  query = "",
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
    <View style={styles.listHeader}>
      {/* Segmented Grouping Toggle: By Status vs By Machine / Project */}
      <View
        testID="unified-group-toggle"
        accessibilityRole="tablist"
        accessibilityLabel="Dashboard grouping"
        style={[styles.segmented, { backgroundColor: palette.raised }]}
      >
        <Pressable
          testID="group-by-status"
          accessibilityRole="tab"
          accessibilityState={{ selected: groupBy === "status" }}
          accessibilityLabel="By Status"
          onPress={() => onChangeGroupBy("status")}
          style={[
            styles.segmentButton,
            groupBy === "status" && [
              styles.segmentActive,
              { backgroundColor: palette.card },
            ],
          ]}
        >
          <Columns3
            size={14}
            color={groupBy === "status" ? palette.accent : palette.muted}
            strokeWidth={2}
          />
          <Text
            numberOfLines={1}
            style={[
              styles.segmentText,
              { color: groupBy === "status" ? palette.ink : palette.muted },
            ]}
          >
            By Status
          </Text>
        </Pressable>

        <Pressable
          testID="group-by-machine"
          accessibilityRole="tab"
          accessibilityState={{ selected: groupBy === "machine" }}
          accessibilityLabel="By Machine / Project"
          onPress={() => onChangeGroupBy("machine")}
          style={[
            styles.segmentButton,
            groupBy === "machine" && [
              styles.segmentActive,
              { backgroundColor: palette.card },
            ],
          ]}
        >
          <Server
            size={14}
            color={groupBy === "machine" ? palette.accent : palette.muted}
            strokeWidth={2}
          />
          <Text
            numberOfLines={1}
            style={[
              styles.segmentText,
              { color: groupBy === "machine" ? palette.ink : palette.muted },
            ]}
          >
            By Machine / Project
          </Text>
        </Pressable>
      </View>

      {/* Offline & Connecting Host Status Banners */}
      {model.hostBanners.length > 0 ? (
        <View testID="unified-host-banners" style={styles.banners}>
          {model.hostBanners.map((banner) => (
            <HostBannerRow key={banner.hostId} banner={banner} onRetry={onRetryHost} />
          ))}
        </View>
      ) : null}
    </View>
  );

  const empty = query.trim().length > 0 ? (
    <EmptyState
      title="No matches"
      detail="No session or cloud workspace across your machines matches those words."
    />
  ) : (
    <EmptyState
      title="All quiet across your machines"
      detail="Active sessions from your paired machines and Cloud Workspaces will appear here."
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
      ListEmptyComponent={empty}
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
        style={[
          styles.connectingBanner,
          { backgroundColor: palette.raised, borderColor: palette.border },
        ]}
      >
        <Spinner size={13} color={palette.info} />
        <Text numberOfLines={1} style={[styles.bannerText, { color: palette.muted }]}>
          <Text style={[styles.bannerStrong, { color: palette.ink }]}>{banner.hostName}</Text>
          {" connecting summary stream…"}
        </Text>
      </View>
    );
  }

  const warningSoft = paletteTint(palette.warning, "24") ?? palette.raised;
  const warningBorder = paletteTint(palette.warning, "57") ?? palette.border;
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
      style={[
        styles.offlineBanner,
        { backgroundColor: warningSoft, borderColor: warningBorder },
      ]}
    >
      <View style={styles.bannerLeft}>
        <WifiOff size={14} color={palette.warning} strokeWidth={2} />
        <Text numberOfLines={2} style={[styles.bannerText, { color: palette.ink }]}>
          <Text style={styles.bannerStrong}>{banner.hostName}</Text>
          {` offline${cachedNote}`}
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
            { backgroundColor: palette.card, opacity: pressed ? 0.72 : 1 },
          ]}
        >
          <Text style={[styles.retryBtnText, { color: palette.warning }]}>Retry</Text>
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
    const pillBg =
      section.lane === "done"
        ? palette.raised
        : (paletteTint(tone, "24") ?? palette.raised);
    const titleColor = section.lane === "done" ? palette.muted : tone;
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
        <View style={[styles.countPill, { backgroundColor: pillBg }]}>
          <Text style={[styles.countPillText, { color: titleColor }]}>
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
      <View style={[styles.countPill, { backgroundColor: palette.raised }]}>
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
  const isCloud = item.origin.kind === "cloud";
  const isStoppedCloud = item.origin.kind === "cloud" && item.origin.isStopped;
  const isOfflineHost =
    item.origin.kind === "host" && item.origin.connectionStage !== "connected";

  const statusTone = isStoppedCloud || isOfflineHost
    ? palette.muted
    : item.lane === "in_review"
      ? palette.success
      : item.mark === "idle"
        ? palette.muted
        : markColor(item.mark, palette);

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

  const infoSoft = paletteTint(palette.info, "24") ?? palette.raised;
  const infoBorder = paletteTint(palette.info, "57") ?? palette.border;
  const successSoft = paletteTint(palette.success, "24") ?? palette.raised;
  const successBorder = paletteTint(palette.success, "57") ?? palette.border;

  const isServerHost =
    item.origin.kind === "host" &&
    !isOfflineHost &&
    (item.origin.headless || item.origin.machineIcon === "server");

  const pillBg = isCloud
    ? isStoppedCloud
      ? palette.raised
      : item.lane === "working"
        ? infoSoft
        : successSoft
    : isServerHost
      ? infoSoft
      : palette.raised;

  const pillBorder = isCloud
    ? isStoppedCloud
      ? palette.border
      : item.lane === "working"
        ? infoBorder
        : successBorder
    : isServerHost
      ? infoBorder
      : palette.border;

  const pillInk = isCloud
    ? isStoppedCloud
      ? palette.muted
      : item.lane === "working"
        ? palette.info
        : palette.success
    : isOfflineHost
      ? palette.muted
      : isServerHost
        ? palette.info
        : palette.ink;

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
              ? "Opens Cloud Workspace details without waking it"
              : isCloud
                ? "Opens Cloud Workspace"
                : `Opens session on ${item.origin.kind === "host" ? item.origin.hostName : "machine"}`
          }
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
                style={[styles.originPill, { backgroundColor: pillBg, borderColor: pillBorder }]}
              >
                <OriginIcon item={item} color={isServerHost || isCloud || isOfflineHost ? pillInk : palette.muted} />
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

        {canTransfer && onTransfer && item.hostRow ? (
          <Pressable
            testID={`transfer-session-${item.hostRow.sessionId}`}
            accessibilityRole="button"
            accessibilityLabel={`Transfer ${item.title}`}
            hitSlop={6}
            onPress={onTransfer}
            style={({ pressed }) => [
              styles.transferBtn,
              { backgroundColor: palette.raised, borderColor: palette.border, opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <ArrowRightLeft size={14} color={palette.accent} strokeWidth={2} />
          </Pressable>
        ) : null}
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

const RADIUS = 16;

const styles = StyleSheet.create({
  listHeader: {
    paddingHorizontal: 16,
    paddingBottom: 6,
    gap: 10,
  },
  segmented: {
    flexDirection: "row",
    padding: 3,
    borderRadius: 11,
    gap: 4,
  },
  segmentButton: {
    flex: 1,
    minHeight: 36,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  segmentActive: {
    borderWidth: StyleSheet.hairlineWidth,
  },
  segmentText: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  banners: {
    gap: 6,
  },
  offlineBanner: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  connectingBanner: {
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 7,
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
    borderRadius: 7,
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
    fontSize: 12,
    fontWeight: "700",
    letterSpacing: 0.7,
    textTransform: "uppercase",
  },
  machineHeaderTitle: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  machineHeaderSub: {
    fontSize: 12,
    flexShrink: 1,
  },
  countPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  countPillText: {
    fontSize: 11.5,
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
    fontSize: 15.5,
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
  originPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2.5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: "100%",
  },
  originPillText: {
    fontSize: 11,
    fontWeight: "600",
    flexShrink: 1,
  },
  noAutoWake: {
    fontSize: 11,
    fontWeight: "500",
  },
  projectMono: {
    fontSize: 11.5,
    fontFamily: MONO,
    flexShrink: 1,
  },
  transferBtn: {
    width: 34,
    height: 34,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    marginRight: 12,
  },
});
