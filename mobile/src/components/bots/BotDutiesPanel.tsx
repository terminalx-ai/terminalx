import { useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { Moon, Pencil, Play, Plus, Trash2, Zap } from "lucide-react-native";
import { clock, dutyOutcome, dutyWhen, type BotDuty } from "@mobile/data/bots";
import type {
  BotQuietHours,
  BotsDutyDeleteResult,
  BotsDutyMutationResult,
  BotsDutyRunNowResult,
  RpcMutationResult,
} from "@mobile/data/host-api";
import { buildUpcomingDutiesTimeline, type UpcomingDutyEntry } from "@mobile/data/use-bots-manage";
import { Button, Card, EmptyState } from "@mobile/ui/primitives";
import { Spinner } from "@mobile/ui/Spinner";
import { useTheme } from "@mobile/ui/theme";
import { BotSegmentedControl, BotToggleSwitch, MONO_FONT } from "./BotToggleSwitch";

/** Returns true if an ISO timestamp's local wall-clock time falls within quiet hours. */
function isInQuietHours(iso: string, quietHours: BotQuietHours | null): boolean {
  if (!quietHours) return false;
  const dt = new Date(iso);
  if (!Number.isFinite(dt.getTime())) return false;
  const cur = dt.getHours() * 60 + dt.getMinutes();
  const [fh, fm] = quietHours.from.split(":").map(Number);
  const [th, tm] = quietHours.to.split(":").map(Number);
  if ([fh, fm, th, tm].some((n) => !Number.isFinite(n))) return false;
  const fromMin = fh * 60 + fm;
  const toMin = th * 60 + tm;
  if (fromMin < toMin) return cur >= fromMin && cur < toMin;
  // Wraps past midnight (e.g. 22:00 to 07:30)
  return cur >= fromMin || cur < toMin;
}

export interface BotDutiesPanelProps {
  botName: string;
  duties: readonly BotDuty[];
  upcoming?: readonly UpcomingDutyEntry[];
  quietHours: BotQuietHours | null;
  canDrive: boolean;
  connected: boolean;
  mutating: boolean;
  onNewDuty(): void;
  onEditDuty(duty: BotDuty): void;
  onToggleDuty(dutyId: string, enabled: boolean): Promise<RpcMutationResult<BotsDutyMutationResult>>;
  onRunNow(dutyId: string): Promise<RpcMutationResult<BotsDutyRunNowResult>>;
  onDeleteDuty(dutyId: string): Promise<RpcMutationResult<BotsDutyDeleteResult>>;
  onAfterChange?: () => void;
}

/**
 * Full Duties CRUD, inline Enable/Disable switches, Run Now with active running feedback,
 * Delete confirmation, and Upcoming Schedule timeline view (38.03).
 */
export function BotDutiesPanel({
  botName,
  duties,
  upcoming,
  quietHours,
  canDrive,
  connected,
  mutating,
  onNewDuty,
  onEditDuty,
  onToggleDuty,
  onRunNow,
  onDeleteDuty,
  onAfterChange,
}: BotDutiesPanelProps) {
  const { palette } = useTheme();
  const [view, setView] = useState<"list" | "schedule">("list");
  const [runningIds, setRunningIds] = useState<Record<string, { runNumber: number }>>({});
  const [feedback, setFeedback] = useState<{ tone: "info" | "danger"; text: string } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const timeline = upcoming ?? buildUpcomingDutiesTimeline(duties);
  const enabledCount = duties.filter((d) => d.enabled).length;
  const controlsDisabled = !canDrive || !connected || mutating;

  const handleToggle = async (duty: BotDuty, nextEnabled: boolean) => {
    setFeedback(null);
    const res = await onToggleDuty(duty.id, nextEnabled);
    if (!res.ok) {
      setFeedback({ tone: "danger", text: res.message });
      return;
    }
    onAfterChange?.();
  };

  const handleRunNow = async (duty: BotDuty) => {
    setFeedback(null);
    const res = await onRunNow(duty.id);
    if (!res.ok) {
      setFeedback({ tone: "danger", text: res.message });
      return;
    }
    setRunningIds((prev) => ({
      ...prev,
      [duty.id]: { runNumber: res.value.run.runNumber },
    }));
    setFeedback({
      tone: "info",
      text: `Started "${duty.name}" (run #${res.value.run.runNumber}).`,
    });
    onAfterChange?.();
  };

  const performDelete = async (duty: BotDuty) => {
    setConfirmDeleteId(null);
    setFeedback(null);
    const res = await onDeleteDuty(duty.id);
    if (!res.ok) {
      setFeedback({ tone: "danger", text: res.message });
      return;
    }
    onAfterChange?.();
  };

  const requestDelete = (duty: BotDuty) => {
    setConfirmDeleteId(duty.id);
    Alert.alert(
      `Delete "${duty.name}"?`,
      "This stops future scheduled runs for this duty. Past chat transcripts remain readable.",
      [
        { text: "Cancel", style: "cancel", onPress: () => setConfirmDeleteId(null) },
        { text: "Delete duty", style: "destructive", onPress: () => void performDelete(duty) },
      ],
    );
  };

  return (
    <View testID="bot-duties-panel" style={styles.root}>
      {/* Top Bar: Duties/Schedule segmented toggle + New Duty CTA */}
      <View style={styles.topBar}>
        <View style={styles.segmentWrap}>
          <BotSegmentedControl<"list" | "schedule">
            accessibilityLabel="Duties view"
            value={view}
            onChange={setView}
            options={[
              { key: "list", label: `Duties (${duties.length})`, testID: "duties-view-list" },
              { key: "schedule", label: "Schedule", testID: "duties-view-schedule" },
            ]}
          />
        </View>
        {canDrive ? (
          <Button
            testID="new-duty-button"
            label="New Duty"
            size="small"
            disabled={!connected}
            icon={(color) => <Plus size={15} color={color} strokeWidth={2.2} />}
            onPress={onNewDuty}
          />
        ) : null}
      </View>

      {feedback ? (
        <View
          testID="duties-feedback"
          accessibilityLiveRegion="polite"
          style={[
            styles.feedbackBanner,
            {
              backgroundColor:
                feedback.tone === "danger" ? `${palette.danger}20` : `${palette.info}20`,
              borderColor:
                feedback.tone === "danger" ? `${palette.danger}55` : `${palette.info}55`,
            },
          ]}
        >
          <Text
            style={[
              styles.feedbackText,
              { color: feedback.tone === "danger" ? palette.danger : palette.info },
            ]}
          >
            {feedback.text}
          </Text>
        </View>
      ) : null}

      {view === "list" ? (
        duties.length === 0 ? (
          <EmptyState
            title="No duties yet"
            detail={
              canDrive
                ? `Create a duty so ${botName} wakes on a schedule or GitHub/Linear events.`
                : `${botName} has no duties configured yet.`
            }
          />
        ) : (
          <View style={styles.section}>
            <Text accessibilityRole="header" style={[styles.sectionHeader, { color: palette.muted }]}>
              {`${botName}'S DUTIES · ${enabledCount} ENABLED`.toUpperCase()}
            </Text>
            <Card>
              {duties.map((duty, index) => {
                const activeRun = runningIds[duty.id];
                const isRunning =
                  Boolean(activeRun) ||
                  duty.lastOutcome === "running" ||
                  duty.lastOutcome === "pending";
                const nextTime = duty.enabled && duty.nextRunAt ? clock(duty.nextRunAt) : "";
                const showInlineDelete = confirmDeleteId === duty.id;
                return (
                  <View
                    key={duty.id}
                    testID={`duty-row-${duty.id}`}
                    style={[
                      styles.dutyRow,
                      index > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: palette.border,
                      },
                      isRunning && { backgroundColor: `${palette.info}16` },
                    ]}
                  >
                    <View style={styles.dutyTop}>
                      {isRunning ? (
                        <Spinner size={16} color={palette.info} />
                      ) : (
                        <View
                          style={[
                            styles.dot,
                            {
                              backgroundColor: !duty.enabled
                                ? palette.faint
                                : duty.events
                                  ? palette.info
                                  : palette.success,
                            },
                          ]}
                        />
                      )}
                      <View style={styles.dutyInfo}>
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.dutyName,
                            { color: duty.enabled ? palette.ink : palette.muted },
                          ]}
                        >
                          {duty.name}
                        </Text>
                        <Text numberOfLines={2} style={[styles.dutyMeta, { color: palette.muted }]}>
                          {[
                            dutyWhen(duty),
                            duty.enabled ? dutyOutcome(duty.lastOutcome) : "Off",
                          ].join(" · ")}
                        </Text>
                      </View>
                      <BotToggleSwitch
                        testID={`duty-toggle-${duty.id}`}
                        label={`Enable ${duty.name}`}
                        value={duty.enabled}
                        disabled={controlsDisabled}
                        onValueChange={(next) => void handleToggle(duty, next)}
                      />
                    </View>

                    <View style={styles.dutyFooter}>
                      <View style={styles.dutyBadges}>
                        {isRunning ? (
                          <View
                            testID={`duty-running-${duty.id}`}
                            style={[
                              styles.pill,
                              {
                                backgroundColor: palette.card,
                                borderColor: `${palette.info}66`,
                                borderWidth: StyleSheet.hairlineWidth,
                              },
                            ]}
                          >
                            <View style={[styles.smallDot, { backgroundColor: palette.info }]} />
                            <Text style={[styles.pillText, { color: palette.info }]}>
                              {activeRun ? `Running #${activeRun.runNumber}` : "Running"}
                            </Text>
                          </View>
                        ) : duty.events ? (
                          <View
                            style={[
                              styles.pill,
                              { backgroundColor: `${palette.info}20` },
                            ]}
                          >
                            <Zap size={11} color={palette.info} />
                            <Text style={[styles.pillText, { color: palette.info }]}>
                              Event trigger
                            </Text>
                          </View>
                        ) : nextTime ? (
                          <Text style={[styles.nextText, { color: palette.faint }]}>
                            {`Next: ${nextTime}`}
                          </Text>
                        ) : null}
                      </View>

                      {canDrive ? (
                        <View style={styles.dutyActions}>
                          <Pressable
                            testID={`duty-run-now-${duty.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`Run ${duty.name} now`}
                            disabled={controlsDisabled}
                            onPress={() => void handleRunNow(duty)}
                            style={({ pressed }) => [
                              styles.actionChip,
                              {
                                backgroundColor: palette.raised,
                                opacity: controlsDisabled ? 0.45 : pressed ? 0.72 : 1,
                              },
                            ]}
                          >
                            <Play size={12} color={palette.accent} />
                            <Text style={[styles.actionChipText, { color: palette.ink }]}>
                              Run now
                            </Text>
                          </Pressable>

                          <Pressable
                            testID={`duty-edit-${duty.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`Edit ${duty.name}`}
                            disabled={!connected}
                            onPress={() => onEditDuty(duty)}
                            style={({ pressed }) => [
                              styles.iconChip,
                              {
                                backgroundColor: palette.raised,
                                opacity: !connected ? 0.45 : pressed ? 0.72 : 1,
                              },
                            ]}
                          >
                            <Pencil size={13} color={palette.muted} />
                          </Pressable>

                          <Pressable
                            testID={`duty-delete-${duty.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`Delete ${duty.name}`}
                            disabled={controlsDisabled}
                            onPress={() => requestDelete(duty)}
                            style={({ pressed }) => [
                              styles.iconChip,
                              {
                                backgroundColor: `${palette.danger}1f`,
                                opacity: controlsDisabled ? 0.45 : pressed ? 0.72 : 1,
                              },
                            ]}
                          >
                            <Trash2 size={13} color={palette.danger} />
                          </Pressable>
                        </View>
                      ) : null}
                    </View>

                    {showInlineDelete ? (
                      <View
                        testID={`duty-delete-confirm-${duty.id}`}
                        style={[
                          styles.inlineConfirm,
                          {
                            backgroundColor: `${palette.danger}1a`,
                            borderColor: `${palette.danger}55`,
                          },
                        ]}
                      >
                        <Text style={[styles.confirmText, { color: palette.danger }]}>
                          {`Confirm deleting "${duty.name}"?`}
                        </Text>
                        <View style={styles.confirmRow}>
                          <Button
                            label="Cancel"
                            kind="secondary"
                            size="small"
                            onPress={() => setConfirmDeleteId(null)}
                            style={styles.grow}
                          />
                          <Button
                            testID={`duty-delete-confirm-btn-${duty.id}`}
                            label="Delete"
                            kind="danger"
                            size="small"
                            disabled={mutating}
                            onPress={() => void performDelete(duty)}
                            style={styles.grow}
                          />
                        </View>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </Card>
          </View>
        )
      ) : (
        <View testID="duties-schedule-timeline" style={styles.section}>
          <View style={styles.scheduleHeader}>
            <Text accessibilityRole="header" style={[styles.sectionHeader, { color: palette.muted }]}>
              UPCOMING SCHEDULE
            </Text>
            {quietHours ? (
              <View style={styles.quietBadge}>
                <Moon size={12} color={palette.muted} />
                <Text style={[styles.quietBadgeText, { color: palette.muted }]}>
                  {`Quiet ${quietHours.from}–${quietHours.to}`}
                </Text>
              </View>
            ) : null}
          </View>

          {timeline.length === 0 ? (
            <EmptyState
              title="Nothing scheduled"
              detail="Enable a scheduled duty to see its upcoming wake timeline here."
            />
          ) : (
            <Card style={styles.timelineCard}>
              {timeline.map((entry, idx) => {
                const held = isInQuietHours(entry.nextRunAt, quietHours);
                const when = clock(entry.nextRunAt) || "Soon";
                return (
                  <View
                    key={`${entry.dutyId}:${entry.nextRunAt}`}
                    testID={`timeline-entry-${entry.dutyId}`}
                    style={[
                      styles.timelineRow,
                      idx > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: palette.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.timelineClock,
                        {
                          color: entry.isOverdue
                            ? palette.warning
                            : held
                              ? palette.faint
                              : palette.ink,
                        },
                      ]}
                    >
                      {when}
                    </Text>
                    <View
                      style={[
                        styles.timelineDot,
                        {
                          backgroundColor: entry.isOverdue
                            ? palette.warning
                            : held
                              ? palette.warning
                              : palette.success,
                        },
                      ]}
                    />
                    <View style={styles.timelineBody}>
                      <View style={styles.timelineTitleRow}>
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.timelineTitle,
                            { color: held ? palette.muted : palette.ink },
                          ]}
                        >
                          {entry.name}
                        </Text>
                        {entry.isOverdue ? (
                          <View style={[styles.pill, { backgroundColor: `${palette.warning}24` }]}>
                            <Text style={[styles.pillText, { color: palette.warning }]}>Due</Text>
                          </View>
                        ) : held && quietHours ? (
                          <View style={[styles.pill, { backgroundColor: `${palette.warning}24` }]}>
                            <Text style={[styles.pillText, { color: palette.warning }]}>
                              {`Held → ${quietHours.to}`}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <Text numberOfLines={1} style={[styles.timelineSub, { color: palette.muted }]}>
                        {held && quietHours
                          ? `${entry.scheduleSummary} · Runs after quiet hours`
                          : entry.scheduleSummary}
                      </Text>
                    </View>
                  </View>
                );
              })}
            </Card>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 12 },
  topBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  segmentWrap: { flex: 1, maxWidth: 230 },
  feedbackBanner: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  feedbackText: { fontSize: 13, fontWeight: "500" },
  section: { gap: 8 },
  sectionHeader: { fontSize: 12, fontWeight: "600", letterSpacing: 0.7, marginLeft: 4 },
  dutyRow: { paddingHorizontal: 14, paddingVertical: 12, gap: 10 },
  dutyTop: { flexDirection: "row", alignItems: "center", gap: 10 },
  dot: { width: 9, height: 9, borderRadius: 5, flexShrink: 0 },
  smallDot: { width: 6, height: 6, borderRadius: 3 },
  dutyInfo: { flex: 1, gap: 2 },
  dutyName: { fontSize: 15, fontWeight: "600" },
  dutyMeta: { fontSize: 13 },
  dutyFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingLeft: 19,
  },
  dutyBadges: { flex: 1, flexDirection: "row", alignItems: "center", gap: 6 },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
  },
  pillText: { fontSize: 11, fontWeight: "600" },
  nextText: { fontSize: 12, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"] },
  dutyActions: { flexDirection: "row", alignItems: "center", gap: 6 },
  actionChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 9,
  },
  actionChipText: { fontSize: 12, fontWeight: "600" },
  iconChip: {
    width: 34,
    height: 34,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  inlineConfirm: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 10,
    gap: 8,
  },
  confirmText: { fontSize: 13, fontWeight: "600" },
  confirmRow: { flexDirection: "row", gap: 8 },
  grow: { flex: 1 },
  scheduleHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingRight: 4,
  },
  quietBadge: { flexDirection: "row", alignItems: "center", gap: 4 },
  quietBadgeText: { fontSize: 12, fontVariant: ["tabular-nums"] },
  timelineCard: { paddingHorizontal: 14 },
  timelineRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    paddingVertical: 12,
  },
  timelineClock: {
    width: 48,
    fontSize: 13,
    fontFamily: MONO_FONT,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  timelineDot: { width: 9, height: 9, borderRadius: 5, marginTop: 4 },
  timelineBody: { flex: 1, gap: 2 },
  timelineTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  timelineTitle: { flex: 1, fontSize: 14, fontWeight: "600" },
  timelineSub: { fontSize: 12 },
});
