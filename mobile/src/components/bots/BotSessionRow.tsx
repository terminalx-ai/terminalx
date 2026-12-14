import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  Circle,
  CircleAlert,
  CircleDot,
  CircleX,
  Clock,
  GitPullRequest,
  Hash,
  Home,
  Layers,
  MessageSquare,
  Send,
} from "lucide-react-native";
import { ago, type Bot } from "@mobile/data/bots";
import { BotAvatar, botStatusColor, type BotStatusKind } from "@mobile/ui/bots";
import { StatusPinwheel } from "@mobile/ui/StatusPinwheel";
import { useTheme } from "@mobile/ui/theme";
import type { BotSessionOrigin, BotSessionRowItem, BotSessionState } from "./bot-sessions";

function OriginIcon({ origin, color }: { origin: BotSessionOrigin; color: string }) {
  const props = { size: 12, color, strokeWidth: 2 };
  switch (origin) {
    case "home":
      return <Home {...props} />;
    case "slack":
      return <Hash {...props} />;
    case "telegram":
      return <Send {...props} />;
    case "github":
      return <GitPullRequest {...props} />;
    case "linear":
      return <Layers {...props} />;
    case "duty":
      return <Clock {...props} />;
    case "chat":
      return <MessageSquare {...props} />;
  }
}

function sessionStatusColor(
  status: BotSessionState,
  palette: ReturnType<typeof useTheme>["palette"],
): string {
  switch (status) {
    case "needsYou":
      return botStatusColor("needsYou", palette);
    case "running":
      return botStatusColor("working", palette);
    case "failed":
      return botStatusColor("failed", palette);
    case "unread":
      return palette.info;
    case "idle":
      return botStatusColor("quiet", palette);
  }
}

function sessionStatusLabel(status: BotSessionState): string | null {
  switch (status) {
    case "needsYou":
      return "Needs you";
    case "running":
      return "Running";
    case "failed":
      return "Failed";
    case "unread":
      return "Unread";
    case "idle":
      return null;
  }
}

export function sessionStateToBotStatusKind(status: BotSessionState): BotStatusKind {
  switch (status) {
    case "needsYou":
      return "needsYou";
    case "running":
      return "working";
    case "failed":
      return "failed";
    case "unread":
      return "working";
    case "idle":
      return "quiet";
  }
}

export interface BotSessionRowProps {
  session: BotSessionRowItem;
  now: number;
  indented?: boolean;
  first?: boolean;
  /** Shown as a compact bot name tag in `By status` mode. */
  botTag?: Pick<Bot, "id" | "name" | "roleTemplateId">;
  onPress(): void;
}

/**
 * Compact session row for both `By bot` indented trees and `By status` live status groups
 * (SuperDesign 45.06).
 */
export function BotSessionRow({
  session,
  now,
  indented = false,
  first = false,
  botTag,
  onPress,
}: BotSessionRowProps) {
  const { palette } = useTheme();
  const statusColor = sessionStatusColor(session.status, palette);
  const badgeText = sessionStatusLabel(session.status);
  const when = ago(session.modified, now);
  const a11yStatus = badgeText ?? "Idle";

  return (
    <Pressable
      testID={`bot-session-row-${session.key}`}
      accessibilityRole="button"
      accessibilityLabel={`${botTag ? `${botTag.name}, ` : ""}${session.title}, ${session.originLabel}, ${a11yStatus}`}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        indented && styles.indented,
        !first && {
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: palette.border,
        },
        pressed && { backgroundColor: palette.selected },
      ]}
    >
      {indented ? (
        <View style={[styles.branchGuide, { backgroundColor: palette.border }]} />
      ) : null}

      <View
        testID={`session-status-dot-${session.status}`}
        style={styles.statusIconWrap}
      >
        {session.status === "running" ? (
          <StatusPinwheel state="working" size={14} color={statusColor} />
        ) : session.status === "needsYou" ? (
          <CircleAlert size={14} color={statusColor} strokeWidth={2} />
        ) : session.status === "failed" ? (
          <CircleX size={14} color={statusColor} strokeWidth={2} />
        ) : session.status === "unread" ? (
          <CircleDot size={14} color={statusColor} strokeWidth={2} />
        ) : (
          <Circle size={14} color={statusColor} strokeWidth={2} />
        )}
      </View>

      <View style={styles.body}>
        <View style={styles.topLine}>
          <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
            {session.title}
          </Text>
          {badgeText && session.status !== "unread" ? (
            <View
              style={[
                styles.statusBadge,
                { backgroundColor: `${statusColor}20` },
              ]}
            >
              <Text style={[styles.statusBadgeText, { color: statusColor }]}>
                {badgeText}
              </Text>
            </View>
          ) : null}
          {session.unread && session.status === "unread" ? (
            <View
              testID={`session-unread-dot-${session.key}`}
              style={[styles.unreadTag, { backgroundColor: `${palette.info}20` }]}
            >
              <Text style={[styles.statusBadgeText, { color: palette.info }]}>Unread</Text>
            </View>
          ) : null}
        </View>

        <View style={styles.metaLine}>
          <View style={[styles.originChip, { backgroundColor: palette.raised }]}>
            <OriginIcon origin={session.origin} color={palette.muted} />
            <Text style={[styles.originText, { color: palette.muted }]}>
              {session.originLabel}
            </Text>
          </View>
          {botTag ? (
            <View
              testID={`session-bot-tag-${botTag.id}`}
              style={[styles.botTag, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <BotAvatar bot={botTag} size={16} />
              <Text numberOfLines={1} style={[styles.botTagText, { color: palette.ink }]}>
                {botTag.name}
              </Text>
            </View>
          ) : null}
          {session.questionPreview ? (
            <Text numberOfLines={1} style={[styles.preview, { color: palette.warning }]}>
              {session.questionPreview}
            </Text>
          ) : null}
        </View>
      </View>

      {when ? (
        <Text style={[styles.time, { color: palette.faint }]}>{when}</Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    minHeight: 48,
  },
  indented: {
    paddingLeft: 32,
  },
  branchGuide: {
    position: "absolute",
    left: 20,
    top: 0,
    bottom: 0,
    width: StyleSheet.hairlineWidth,
  },
  statusIconWrap: {
    width: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 2,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    flexShrink: 0,
  },
  idleDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginHorizontal: 1,
  },
  body: {
    flex: 1,
    gap: 4,
  },
  topLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  title: {
    flexShrink: 1,
    fontSize: 14,
    fontWeight: "500",
  },
  statusBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    flexShrink: 0,
  },
  unreadTag: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    flexShrink: 0,
  },
  statusBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  metaLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "nowrap",
  },
  originChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    flexShrink: 0,
  },
  originText: {
    fontSize: 11,
    fontWeight: "500",
  },
  botTag: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingLeft: 3,
    paddingRight: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
  },
  botTagText: {
    fontSize: 11,
    fontWeight: "600",
  },
  preview: {
    flex: 1,
    fontSize: 12,
  },
  time: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
});
