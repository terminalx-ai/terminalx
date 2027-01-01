import { typography } from "@mobile/ui/typography";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import {
  CalendarClock,
  CircleDot,
  Clock,
  GitPullRequest,
  Layers,
  Webhook,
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
import { switchColors } from "@mobile/ui/switch-colors";


export interface AutomationRowProps {
  automation: UnifiedAutomation;
  canToggle: boolean;
  mutating?: boolean;
  selected?: boolean;
  /** The first of its card: no line over it. */
  first?: boolean;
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
  first = false,
  onPress,
  onToggle,
}: AutomationRowProps) {
  const { palette } = useTheme();
  const badge = triggerBadgeMeta(automation);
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

  const when = [badge.label, badge.detail, automation.projectName].filter(Boolean).join(" · ");
  const tone = tickets
    ? automation.enabled && tickets.needsYou ? palette.warning : palette.faint
    : !automation.enabled ? palette.faint
      : status.bucket === "running" || status.bucket === "failed" ? statusColors.fg
        : status.bucket === "ok" && automation.lastOutcome ? palette.success : palette.faint;
  const ink = isFailed || (automation.enabled && status.bucket === "running") || (tickets && tone === palette.warning) ? tone : palette.muted;

  return (
    <View style={[styles.row, !first && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }, selected && { backgroundColor: palette.selected }]}>
      <Pressable
        testID={`automation-row-${automation.id}`}
        accessibilityRole="button"
        accessibilityLabel={`${automation.name}, ${badge.label}, ${automation.enabled ? "Enabled" : "Paused"}`}
        onPress={onPress}
        style={({ pressed }) => [styles.open, pressed && { backgroundColor: palette.raised }]}
      >
        <Text numberOfLines={2} style={[styles.name, { color: automation.enabled ? palette.ink : palette.muted }]}>
          {automation.name}
        </Text>
        <View testID={`automation-trigger-${automation.id}`} style={styles.line}>
          {renderTriggerIcon(badge.icon, palette.faint)}
          <Text numberOfLines={1} style={[styles.detail, { color: palette.muted }]}>{when}</Text>
          {automation.source === "organization" ? <Text style={[styles.detail, { color: palette.muted }]}>· Org</Text> : null}
        </View>
        <View style={styles.line}>
          <View style={[styles.dot, { backgroundColor: tone }]} />
          <Text testID={`automation-status-${automation.id}`} numberOfLines={1} style={[styles.detail, { color: ink }]}>
            {statusLine}
          </Text>
          {rightMeta && automation.enabled ? (
            <Text testID={`automation-next-${automation.id}`} numberOfLines={1} style={[styles.next, { color: palette.faint }]}>
              {`· ${rightMeta}`}
            </Text>
          ) : null}
        </View>
        {spend ? (
          <Text testID={`automation-spend-${automation.id}`} style={[styles.next, { color: capped ? palette.warning : palette.muted }]}>
            {`${ticketSpendText(spend)}, computer time only${capped ? ". Daily cap reached" : ""}`}
          </Text>
        ) : null}
      </Pressable>
      {/* Beside the row, not in it, so each is an element of its own to a screen reader. */}
      <Switch
        testID={`automation-switch-${automation.id}`}
        accessibilityLabel={`Toggle ${automation.name}`}
        value={automation.enabled}
        disabled={!canToggle || mutating}
        onValueChange={onToggle}
        {...switchColors(palette, automation.enabled)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", paddingRight: 14 },
  open: { flex: 1, minWidth: 0, minHeight: 64, gap: 3, paddingLeft: 14, paddingRight: 12, paddingVertical: 12 },
  name: { fontSize: 16, lineHeight: 21, fontWeight: "600" },
  line: { flexDirection: "row", alignItems: "center", gap: 6 },
  detail: { flexShrink: 1, ...typography.support },
  next: { ...typography.body, fontVariant: ["tabular-nums"] },
  dot: { width: 6, height: 6, borderRadius: 3 },
});
