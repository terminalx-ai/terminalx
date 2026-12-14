import { useMemo } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View, type RefreshControlProps } from "react-native";
import { Check, ChevronRight, Clock, FileCode2, PauseCircle, Sparkles } from "lucide-react-native";
import type {
  SanitizedSwarmMember,
  SanitizedSwarmOverview,
  SwarmBoardMessage,
} from "@mobile/data/host-api";
import { EmptyState } from "@mobile/ui/primitives";
import { useLargeText } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";
import {
  deriveArtifactTimeline,
  deriveWorkGroups,
  formatElapsed,
  formatRelativeTime,
  overallSwarmPercent,
  toneColors,
} from "./swarm-format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface SwarmOverviewTabProps {
  swarm: SanitizedSwarmOverview;
  members: readonly SanitizedSwarmMember[];
  messages: readonly SwarmBoardMessage[];
  onOpenBoard(filterQuery?: string): void;
  onSelectOwner?(owner: string): void;
  refreshControl?: React.ReactElement<RefreshControlProps>;
}

/**
 * Swarm Overview tab (Superdesign 39.01):
 * - Goal card with elapsed time, worktree count, and 4 status KPI tiles
 * - Live Work-Group progress cards
 * - Artifact & Screenshot Timeline derived from live board activity
 */
export function SwarmOverviewTab({
  swarm,
  members,
  messages,
  onOpenBoard,
  onSelectOwner,
  refreshControl,
}: SwarmOverviewTabProps) {
  const { palette } = useTheme();
  const largeText = useLargeText();

  const groups = useMemo(() => deriveWorkGroups(swarm, members), [swarm, members]);
  const artifacts = useMemo(() => deriveArtifactTimeline(messages), [messages]);
  const overallPct = useMemo(() => overallSwarmPercent(swarm, groups), [swarm, groups]);

  const goalText =
    swarm.overview?.overview?.goal?.line?.trim()
    || swarm.goal?.trim()
    || swarm.overview?.overview?.goal?.title?.trim()
    || "Coordinating multi-agent swarm work.";

  const isolatedWorktrees = useMemo(
    () => members.filter((m) => m.hasIsolatedWorktree && m.state !== "killed").length,
    [members],
  );

  const elapsed = formatElapsed(swarm.createdAt);
  const metaLine = [elapsed, isolatedWorktrees > 0 ? `${isolatedWorktrees} worktree${isolatedWorktrees === 1 ? "" : "s"}` : null]
    .filter(Boolean)
    .join(" · ");

  const counts = swarm.memberCounts;
  const blockedTotal = counts.blocked;
  const standingByTotal = counts.waiting;
  const showBlockedTile = blockedTotal > 0;
  const doneCount = groups.length > 0
    ? groups.filter((g) => g.tone === "success").length
    : counts.done;

  const infoTone = toneColors(palette, "info");
  const warningTone = toneColors(palette, "warning");
  const neutralTone = toneColors(palette, "muted");
  const successTone = toneColors(palette, "success");

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={styles.content}
      refreshControl={refreshControl}
      testID="swarm-overview-tab"
    >
      {/* Goal Card */}
      <View
        style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}
        testID="swarm-goal-card"
      >
        <View style={styles.rowBetween}>
          <Text style={[styles.eyebrow, { color: palette.accent }]}>GOAL</Text>
          {metaLine ? (
            <View style={styles.metaRow}>
              <Clock size={12} color={palette.muted} strokeWidth={2} />
              <Text style={[styles.metaText, { color: palette.muted }]} numberOfLines={1}>
                {metaLine}
              </Text>
            </View>
          ) : null}
        </View>
        <Text style={[styles.goalText, { color: palette.ink }]}>{goalText}</Text>

        {/* Status Summary KPI Strip */}
        <View style={[styles.kpiGrid, largeText && styles.kpiGridLarge]}>
          <View
            style={[
              styles.kpiTile,
              largeText && styles.kpiTileHalf,
              { backgroundColor: infoTone.bg, borderColor: infoTone.border },
            ]}
          >
            <Text style={[styles.kpiNumber, { color: infoTone.fg }]}>{counts.working}</Text>
            <Text style={[styles.kpiLabel, { color: infoTone.fg }]} numberOfLines={1}>
              Working
            </Text>
          </View>
          <View
            style={[
              styles.kpiTile,
              largeText && styles.kpiTileHalf,
              showBlockedTile
                ? { backgroundColor: warningTone.bg, borderColor: warningTone.border }
                : { backgroundColor: neutralTone.bg, borderColor: neutralTone.border },
            ]}
          >
            <Text style={[styles.kpiNumber, { color: showBlockedTile ? warningTone.fg : neutralTone.fg }]}>
              {showBlockedTile ? blockedTotal : standingByTotal}
            </Text>
            <Text style={[styles.kpiLabel, { color: showBlockedTile ? warningTone.fg : neutralTone.fg }]} numberOfLines={1}>
              {showBlockedTile ? "Blocked" : "Standing by"}
            </Text>
          </View>
          <View
            style={[
              styles.kpiTile,
              largeText && styles.kpiTileHalf,
              { backgroundColor: successTone.bg, borderColor: successTone.border },
            ]}
          >
            <Text style={[styles.kpiNumber, { color: successTone.fg }]}>{doneCount}</Text>
            <Text style={[styles.kpiLabel, { color: successTone.fg }]} numberOfLines={1}>
              Done
            </Text>
          </View>
          <View
            style={[
              styles.kpiTile,
              largeText && styles.kpiTileHalf,
              { backgroundColor: palette.raised, borderColor: palette.border },
            ]}
          >
            <Text style={[styles.kpiNumber, { color: palette.ink }]}>{overallPct}%</Text>
            <Text style={[styles.kpiLabel, { color: palette.muted }]} numberOfLines={1}>
              Overall
            </Text>
          </View>
        </View>
      </View>

      {/* Live Work-Group Progress Cards */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: palette.muted }]}>
            WORK GROUPS · {groups.length}
          </Text>
          <Text style={[styles.sectionMeta, { color: palette.muted }]}>
            Live · Seq #{swarm.latestSeq}
          </Text>
        </View>

        {groups.length === 0 ? (
          <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}>
            <EmptyState
              title="No work groups published yet"
              detail="Work-group progress cards appear as the coordinator assigns slices."
            />
          </View>
        ) : (
          groups.map((group) => {
            const tone = toneColors(palette, group.tone);
            const highlightBorder = group.tone === "warning" ? tone.border : palette.border;
            const ownerText = group.owners.length > 0
              ? group.owners.map((o) => (o.startsWith("@") ? o : `@${o}`)).join(", ")
              : null;
            return (
              <Pressable
                key={group.id}
                testID={`swarm-work-group-${group.id}`}
                accessibilityRole="button"
                accessibilityLabel={`${group.title}, ${group.stateLabel}, ${group.percent} percent`}
                onPress={() => {
                  if (group.owners[0] && onSelectOwner) {
                    onSelectOwner(group.owners[0].replace(/^@+/, ""));
                  } else {
                    onOpenBoard(group.title);
                  }
                }}
                style={({ pressed }) => [
                  styles.groupCard,
                  {
                    backgroundColor: palette.card,
                    borderColor: highlightBorder,
                    opacity: pressed ? 0.85 : 1,
                  },
                ]}
              >
                <View style={styles.groupTop}>
                  <View style={styles.groupTitles}>
                    <Text style={[styles.groupTitle, { color: palette.ink }]}>{group.title}</Text>
                    <View style={styles.groupSubRow}>
                      {ownerText ? (
                        <Text style={[styles.ownerMono, { color: palette.accent }]} numberOfLines={1}>
                          {ownerText}
                        </Text>
                      ) : null}
                      {ownerText && group.subtitle ? (
                        <Text style={[styles.groupSubtitle, { color: palette.muted }]}>·</Text>
                      ) : null}
                      {group.subtitle ? (
                        <Text style={[styles.groupSubtitle, { color: palette.muted }]} numberOfLines={1}>
                          {group.subtitle}
                        </Text>
                      ) : null}
                    </View>
                  </View>

                  <View style={[styles.stateBadge, { backgroundColor: tone.bg, borderColor: tone.border }]}>
                    {group.tone === "success" ? (
                      <Check size={12} color={tone.fg} strokeWidth={2.4} />
                    ) : group.tone === "warning" ? (
                      <PauseCircle size={12} color={tone.fg} strokeWidth={2.2} />
                    ) : (
                      <View style={[styles.stateDot, { backgroundColor: tone.fg }]} />
                    )}
                    <Text style={[styles.stateBadgeText, { color: tone.fg }]}>{group.stateLabel}</Text>
                  </View>
                </View>

                <View style={[styles.progressTrack, { backgroundColor: palette.raised }]}>
                  <View
                    style={[
                      styles.progressFill,
                      { width: `${group.percent}%`, backgroundColor: tone.fg },
                    ]}
                  />
                </View>

                {group.note ? (
                  <View style={styles.rowBetween}>
                    <Text style={[styles.noteText, { color: palette.muted }]} numberOfLines={1}>
                      {group.note}
                    </Text>
                    <Text style={[styles.pctText, { color: palette.muted }]}>{group.percent}%</Text>
                  </View>
                ) : (
                  <View style={styles.rowEnd}>
                    <Text style={[styles.pctText, { color: palette.muted }]}>{group.percent}%</Text>
                  </View>
                )}
              </Pressable>
            );
          })
        )}
      </View>

      {/* Artifact & Screenshot Timeline */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: palette.muted }]}>
            ARTIFACT & SCREENSHOT TIMELINE
          </Text>
          {artifacts.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`View all ${artifacts.length} artifacts on board`}
              onPress={() => onOpenBoard()}
              hitSlop={8}
            >
              <Text style={[styles.viewAll, { color: palette.accent }]}>
                View all ({artifacts.length})
              </Text>
            </Pressable>
          ) : null}
        </View>

        <View style={[styles.timelineCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
          {artifacts.length === 0 ? (
            <View style={styles.emptyTimeline}>
              <Sparkles size={18} color={palette.faint} strokeWidth={1.8} />
              <Text style={[styles.emptyTimelineText, { color: palette.muted }]}>
                Screenshots, commits, and milestone checkpoints posted on the board will appear here.
              </Text>
            </View>
          ) : (
            artifacts.slice(0, 6).map((item, idx) => (
              <Pressable
                key={item.seq}
                testID={`swarm-artifact-${item.seq}`}
                accessibilityRole="button"
                accessibilityLabel={`${item.title} from ${item.sender}`}
                onPress={() => onOpenBoard(item.sender)}
                style={({ pressed }) => [
                  styles.timelineRow,
                  idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                  { opacity: pressed ? 0.78 : 1 },
                ]}
              >
                {item.kind === "screenshot" ? (
                  <View
                    style={[
                      styles.screenshotThumb,
                      { backgroundColor: palette.terminal, borderColor: palette.border },
                    ]}
                  >
                    <View style={[styles.thumbBarAccent, { backgroundColor: palette.accent }]} />
                    <View style={[styles.thumbBarMuted, { backgroundColor: palette.muted }]} />
                    <View style={[styles.thumbInner, { backgroundColor: palette.card }]}>
                      <View style={[styles.thumbLine, { backgroundColor: palette.info }]} />
                      <View style={[styles.thumbLineShort, { backgroundColor: palette.success }]} />
                    </View>
                  </View>
                ) : (
                  <View
                    style={[
                      styles.codeThumb,
                      { backgroundColor: palette.raised, borderColor: palette.border },
                    ]}
                  >
                    <FileCode2 size={20} color={palette.info} strokeWidth={1.8} />
                  </View>
                )}

                <View style={styles.timelineBody}>
                  <Text style={[styles.timelineTitle, { color: palette.ink }]} numberOfLines={1}>
                    {item.title}
                  </Text>
                  <View style={styles.groupSubRow}>
                    <Text style={[styles.ownerMono, { color: palette.accent }]} numberOfLines={1}>
                      @{item.sender}
                    </Text>
                    <Text style={[styles.groupSubtitle, { color: palette.muted }]}>·</Text>
                    <Text style={[styles.groupSubtitle, { color: palette.muted }]}>
                      {formatRelativeTime(item.createdAt) || `#${item.seq}`}
                    </Text>
                  </View>
                  <View style={styles.badgeRow}>
                    <View style={[styles.artifactTag, { backgroundColor: palette.raised }]}>
                      <Text style={[styles.artifactTagText, { color: palette.muted }]} numberOfLines={1}>
                        {item.badge}
                      </Text>
                    </View>
                  </View>
                </View>

                <ChevronRight size={17} color={palette.faint} strokeWidth={2} />
              </Pressable>
            ))
          )}
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  content: { padding: 16, gap: 16, paddingBottom: 32 },
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 10,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rowEnd: {
    flexDirection: "row",
    justifyContent: "flex-end",
  },
  eyebrow: {
    fontSize: 11.5,
    fontWeight: "700",
    letterSpacing: 0.7,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 1,
  },
  metaText: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  goalText: {
    fontSize: 14.5,
    lineHeight: 21,
  },
  kpiGrid: {
    flexDirection: "row",
    gap: 6,
    paddingTop: 4,
  },
  kpiGridLarge: {
    flexWrap: "wrap",
  },
  kpiTile: {
    flex: 1,
    minWidth: 68,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 8,
    paddingHorizontal: 6,
    alignItems: "center",
    gap: 3,
  },
  kpiTileHalf: {
    flexBasis: "47%",
  },
  kpiNumber: {
    fontSize: 16,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  kpiLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  section: { gap: 8 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "600",
    letterSpacing: 0.7,
  },
  sectionMeta: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  viewAll: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  groupCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  groupTop: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  groupTitles: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  groupTitle: {
    fontSize: 15,
    fontWeight: "600",
    lineHeight: 20,
  },
  groupSubRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 5,
  },
  ownerMono: {
    fontFamily: MONO,
    fontSize: 12,
    fontWeight: "600",
  },
  groupSubtitle: {
    fontSize: 12.5,
    flexShrink: 1,
  },
  stateBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
  },
  stateDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  stateBadgeText: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  progressTrack: {
    height: 6,
    borderRadius: 999,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: 999,
  },
  noteText: {
    fontFamily: MONO,
    fontSize: 11.5,
    flex: 1,
  },
  pctText: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  timelineCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  emptyTimeline: {
    padding: 20,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  emptyTimelineText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  timelineRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 14,
  },
  screenshotThumb: {
    width: 50,
    height: 62,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 6,
    gap: 4,
  },
  thumbBarAccent: {
    height: 5,
    borderRadius: 2,
    width: "100%",
  },
  thumbBarMuted: {
    height: 4,
    borderRadius: 2,
    width: "78%",
    opacity: 0.6,
  },
  thumbInner: {
    flex: 1,
    borderRadius: 4,
    padding: 4,
    gap: 4,
    justifyContent: "center",
  },
  thumbLine: {
    height: 4,
    borderRadius: 2,
    width: "100%",
  },
  thumbLineShort: {
    height: 4,
    borderRadius: 2,
    width: "65%",
  },
  codeThumb: {
    width: 50,
    height: 50,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  timelineBody: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  timelineTitle: {
    fontSize: 14.5,
    fontWeight: "600",
  },
  badgeRow: {
    flexDirection: "row",
    marginTop: 2,
  },
  artifactTag: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
  },
  artifactTagText: {
    fontSize: 11,
    fontWeight: "500",
  },
});
