import { Platform, Pressable, StyleSheet, Switch, Text, View } from "react-native";
import {
  CalendarClock,
  CheckCircle2,
  CircleDot,
  Clock,
  Cloud,
  GitPullRequest,
  Layers,
  Webhook,
  XCircle,
} from "lucide-react-native";
import { ticketCapReached, ticketCounts, ticketCountsText, ticketSpend, ticketSpendText } from "@terminalx/portable/ticketRuns";
import type { UnifiedAutomation } from "@mobile/data/use-automations";
import { useTheme } from "@mobile/ui/theme";
import {
  formatNextRun,
  formatRelativeTime,
  runStatusMeta,
  toneColors,
  triggerBadgeMeta,
  type TriggerBadgeIcon,
} from "./automation-format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface AutomationRowProps {
  automation: UnifiedAutomation;
  canToggle: boolean;
  mutating?: boolean;
  selected?: boolean;
  onPress: () => void;
  onToggle: (enabled: boolean) => void;
}

function renderTriggerIcon(icon: TriggerBadgeIcon, color: string) {
  switch (icon) {
    case "cron":
      return <Clock size={12} color={color} />;
    case "githubIssue":
      return <CircleDot size={12} color={color} />;
    case "githubPr":
      return <GitPullRequest size={12} color={color} />;
    case "linearIssue":
      return <Layers size={12} color={color} />;
    case "jiraIssue":
      return <CircleDot size={12} color={color} />;
    case "webhook":
      return <Webhook size={12} color={color} />;
    case "schedule":
    default:
      return <CalendarClock size={12} color={color} />;
  }
}

export function AutomationRow({
  automation,
  canToggle,
  mutating = false,
  selected = false,
  onPress,
  onToggle,
}: AutomationRowProps) {
  const { palette } = useTheme();
  const badge = triggerBadgeMeta(automation);
  const badgeColors = toneColors(palette, badge.tone);
  const status = runStatusMeta(automation.lastOutcome);
  const statusColors = toneColors(palette, status.tone);
  // A ticket automation has many runs at once: their counts say more than how the newest one went.
  const tickets = ticketCounts(automation.organization?.tickets);
  const spend = ticketSpend(automation.organization?.spend);
  const capped = spend !== null && ticketCapReached(spend);
  const isFailed = !tickets && status.bucket === "failed" && automation.enabled;
  const lastWhen = formatRelativeTime(automation.lastRunAt);
  const nextWhen = automation.enabled ? formatNextRun(automation.nextRunAt) : "Off";

  const statusLine = tickets
    ? automation.enabled ? ticketCountsText(tickets) : `Paused · ${ticketCountsText(tickets)}`
    : !automation.enabled
    ? lastWhen
      ? `${automation.pausedReason ?? "Paused"} · Last ${status.label.toLowerCase()} ${lastWhen}`
      : (automation.pausedReason ?? "Paused")
    : lastWhen
      ? `${status.label} · ${lastWhen}`
      : status.label;

  const pollMinutes =
    automation.local?.issueTrigger?.pollIntervalMinutes ??
    automation.local?.eventTrigger?.pollIntervalMinutes ??
    null;
  const rightMeta = !automation.enabled
    ? "Off"
    : tickets ? null : nextWhen ?? (pollMinutes ? `Polls every ${pollMinutes}m` : "Ready");

  const cardBorder = isFailed ? toneColors(palette, "danger").border : palette.border;

  return (
    <Pressable
      testID={`automation-row-${automation.id}`}
      accessibilityRole="button"
      accessibilityLabel={`${automation.name}, ${badge.label}, ${automation.enabled ? "Enabled" : "Paused"}`}
      onPress={onPress}
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: selected ? palette.selected : pressed ? palette.raised : palette.card,
          borderColor: selected ? palette.accent : cardBorder,
          opacity: automation.enabled ? 1 : 0.78,
        },
      ]}
    >
      <View style={styles.topRow}>
        <View style={styles.titleBlock}>
          <Text numberOfLines={2} style={[styles.name, { color: palette.ink }]}>
            {automation.name}
          </Text>
          <View style={styles.badges}>
            {automation.source === "organization" ? (
              <View
                style={[
                  styles.pill,
                  {
                    backgroundColor: toneColors(palette, "accent").bg,
                    borderColor: toneColors(palette, "accent").border,
                  },
                ]}
              >
                <Cloud size={11} color={palette.accent} />
                <Text style={[styles.pillText, { color: palette.accent }]}>Org</Text>
              </View>
            ) : null}

            <View
              testID={`automation-trigger-${automation.id}`}
              style={[
                styles.pill,
                {
                  backgroundColor: badgeColors.bg,
                  borderColor: badgeColors.border,
                },
              ]}
            >
              {renderTriggerIcon(badge.icon, badge.icon === "cron" ? palette.accent : badgeColors.fg)}
              <Text
                numberOfLines={1}
                style={[
                  styles.pillText,
                  badge.icon === "cron" ? styles.monoText : null,
                  { color: badge.icon === "cron" ? palette.ink : badgeColors.fg },
                ]}
              >
                {badge.label}
              </Text>
            </View>

            {badge.detail ? (
              <View style={[styles.metaChip, { backgroundColor: palette.raised }]}>
                <Text numberOfLines={1} style={[styles.metaChipText, { color: palette.muted }]}>
                  {badge.detail}
                </Text>
              </View>
            ) : null}

            {automation.projectName ? (
              <View style={[styles.metaChip, { backgroundColor: palette.raised }]}>
                <Text numberOfLines={1} style={[styles.metaChipText, { color: palette.muted }]}>
                  {automation.projectName}
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        <Switch
          testID={`automation-switch-${automation.id}`}
          accessibilityLabel={`Toggle ${automation.name}`}
          value={automation.enabled}
          disabled={!canToggle || mutating}
          onValueChange={onToggle}
          trackColor={{ false: palette.selected, true: palette.accent }}
        />
      </View>

      <View style={[styles.footer, { borderTopColor: palette.border }]}>
        <View style={styles.statusRow}>
          {tickets ? null : automation.enabled && status.bucket === "running" ? (
            <View style={[styles.runningDot, { backgroundColor: palette.info }]} />
          ) : automation.enabled && status.bucket === "ok" && automation.lastOutcome ? (
            <CheckCircle2 size={13} color={palette.success} />
          ) : automation.enabled && status.bucket === "failed" ? (
            <XCircle size={13} color={statusColors.fg} />
          ) : null}
          <Text
            testID={`automation-status-${automation.id}`}
            numberOfLines={1}
            style={[
              styles.statusText,
              {
                color: tickets
                  ? automation.enabled && tickets.needsYou ? palette.warning : palette.muted
                  : !automation.enabled
                  ? palette.faint
                  : status.bucket === "running" || status.bucket === "ok" || status.bucket === "failed"
                    ? statusColors.fg
                    : palette.muted,
                fontWeight: isFailed || status.bucket === "running" ? "600" : "500",
              },
            ]}
          >
            {statusLine}
          </Text>
        </View>

        <Text
          testID={`automation-next-${automation.id}`}
          numberOfLines={1}
          style={[styles.nextText, { color: automation.enabled ? palette.muted : palette.faint }]}
        >
          {rightMeta}
        </Text>
      </View>
      {spend ? (
        <Text testID={`automation-spend-${automation.id}`} style={[styles.nextText, { color: capped ? palette.warning : palette.muted }]}>
          {`${ticketSpendText(spend)}, computer time only${capped ? ". Daily cap reached" : ""}`}
        </Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  titleBlock: {
    flex: 1,
    minWidth: 0,
    gap: 6,
  },
  name: {
    fontSize: 15.5,
    fontWeight: "600",
    lineHeight: 20,
  },
  badges: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: "100%",
  },
  pillText: {
    fontSize: 11.5,
    fontWeight: "600",
    flexShrink: 1,
  },
  monoText: {
    fontFamily: MONO,
    fontSize: 11,
  },
  metaChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    maxWidth: 160,
  },
  metaChipText: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  statusRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  runningDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusText: {
    fontSize: 12.5,
    flexShrink: 1,
  },
  nextText: {
    fontSize: 12.5,
    fontVariant: ["tabular-nums"],
  },
});
