import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Clock, Ellipsis, Play, X } from "lucide-react-native";
import { formatBotCheckInLine, type BotCheckIn } from "@mobile/data/bot-checkins";
import { MenuSheet, type MenuGroup } from "@mobile/ui/page";
import { useTheme } from "@mobile/ui/theme";

export type BotCheckInActionResult = { ok: true } | { ok: false; message: string };

export interface BotCheckInLineProps {
  checkIn: BotCheckIn | null | undefined;
  now?: number;
  canDrive: boolean;
  connected: boolean;
  onCheckNow?(): Promise<BotCheckInActionResult> | BotCheckInActionResult | void;
  onCancel?(): Promise<BotCheckInActionResult> | BotCheckInActionResult | void;
}

/**
 * Single quiet check-in status line for bot chat / detail:
 * `"Checks again in 3 min · up to 2 more times"` with `Check now` / `Cancel` tucked under `…`.
 * Rendered once per screen; never repeats and never uses the word "wake".
 */
export function BotCheckInLine({
  checkIn,
  now = Date.now(),
  canDrive,
  connected,
  onCheckNow,
  onCancel,
}: BotCheckInLineProps) {
  const { palette } = useTheme();
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!checkIn) return null;

  const line = formatBotCheckInLine(checkIn, now);
  const hasActions = canDrive && Boolean(onCheckNow || onCancel);

  const runAction = async (fn: (() => Promise<BotCheckInActionResult> | BotCheckInActionResult | void) | undefined) => {
    if (!fn || !canDrive || !connected || busy) return;
    setError(null);
    setBusy(true);
    try {
      const res = await fn();
      if (res && !res.ok) setError(res.message);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not update check-in. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const menuGroups: MenuGroup[] = [
    {
      id: "checkin-actions",
      items: [
        onCheckNow
          ? {
              id: "check-now",
              testID: "bot-checkin-now",
              label: "Check now",
              disabled: !connected || busy,
              icon: (color) => <Play size={16} color={color} strokeWidth={1.9} />,
              onPress: () => void runAction(onCheckNow),
            }
          : false,
        onCancel
          ? {
              id: "cancel-checkin",
              testID: "bot-checkin-cancel",
              label: "Cancel",
              destructive: true,
              disabled: !connected || busy,
              icon: (color) => <X size={16} color={color} strokeWidth={1.9} />,
              onPress: () => void runAction(onCancel),
            }
          : false,
      ],
    },
  ];

  return (
    <View testID="bot-checkin-line" style={styles.wrap}>
      <View style={styles.row}>
        <Clock size={13} color={palette.faint} strokeWidth={1.9} />
        <Text
          testID="bot-checkin-text"
          numberOfLines={1}
          style={[styles.text, { color: palette.muted }]}
        >
          {line}
        </Text>
        {hasActions ? (
          <Pressable
            testID="bot-checkin-menu"
            accessibilityRole="button"
            accessibilityLabel="Check-in actions"
            disabled={!connected || busy}
            hitSlop={8}
            onPress={() => setMenuOpen(true)}
            style={({ pressed }) => [
              styles.moreBtn,
              { opacity: !connected || busy ? 0.45 : 1 },
              pressed && { backgroundColor: palette.selected },
            ]}
          >
            <Ellipsis size={16} color={palette.muted} strokeWidth={1.9} />
          </Pressable>
        ) : null}
      </View>

      {error ? (
        <Text
          testID="bot-checkin-error"
          accessibilityLiveRegion="polite"
          style={[styles.error, { color: palette.danger }]}
        >
          {error}
        </Text>
      ) : null}

      <MenuSheet
        testID="bot-checkin-menu-sheet"
        visible={menuOpen}
        title="Check-in"
        note={line}
        groups={menuGroups}
        onClose={() => setMenuOpen(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 4 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 28,
    paddingHorizontal: 4,
  },
  text: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    lineHeight: 16,
    fontVariant: ["tabular-nums"],
  },
  moreBtn: {
    width: 28,
    height: 28,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  error: {
    fontSize: 12,
    lineHeight: 16,
    paddingHorizontal: 4,
  },
});
