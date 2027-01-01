import { typography } from "@mobile/ui/typography";
import { memo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type AccessibilityActionEvent } from "react-native";
import { Archive, Pin } from "lucide-react-native";
import { statusTooltip } from "@terminalx/portable/sessionStatus";
import { LIVE_STATUS_LABELS, shortTime, spokenTime, type ChatRow } from "@mobile/data/session-list";
import { BotAvatar } from "./bots";
import { MutedMark, useSessionOverride } from "./notifications/SessionNotifications";
import { markColor, RowStatusMark } from "./RowStatusMark";
import { rowActionProps, type RowAction } from "./row-actions";
import { useTheme } from "./theme";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface SessionListRowProps {
  row: ChatRow;
  hostId: string;
  first: boolean;
  last: boolean;
  onOpen(tabId: string): void;
  inPinned?: boolean;
  actions?: RowAction[];
  /** Optional rich lifecycle sheet handler (PRO-629); overrides default OS action sheet on long press. */
  onLongPressSheet?: () => void;
  /** Optional inline Restore button for archived rows (Driver + sessionLifecycle only). */
  onRestore?: () => void;
  /** Present in selection mode; activating the row toggles selection instead of opening it. */
  selected?: boolean;
  selectionDisabled?: boolean;
  onToggleSelection?: () => void;
  /** True when this session is currently open in the split detail pane on tablet/iPad/foldable. */
  active?: boolean;
}

/**
 * A session as 22.04 lists it: its status mark, its title (with optional manual
 * workflow status or Archived badge, PRO-629), its status in words (with how
 * many tabs it has), its branch in small type, and when it was last active.
 * A session with several tabs opens in place to list them, each with its own
 * mark, title and time.
 *
 * `first` and `last` round the card the row sits in, one card per section.
 *
 * A session a bot started, or a bot's chat, names the bot under its status: its
 * small face and its name, said as "Started by" or "Chat of".
 *
 * A session pinned on the Mac carries a small pin by its time, except in the
 * Pinned section (`inPinned`), whose heading says so (#1403). `actions` are
 * what a long press (or `onLongPressSheet` for PRO-629 Drivers) and VoiceOver
 * offer.
 */
export const SessionListRow = memo(function SessionListRow({
  row,
  hostId,
  first,
  last,
  onOpen,
  inPinned = false,
  actions = [],
  onLongPressSheet,
  onRestore,
  selected,
  selectionDisabled = false,
  onToggleSelection,
  active = false,
}: SessionListRowProps) {
  const { palette } = useTheme();
  const [open, setOpen] = useState(false);
  const many = row.tabs.length > 1;
  const selecting = selected !== undefined;
  const color = markColor(row.status.mark, palette, row.status.status, row.unread);
  const words = row.status.mark === "idle" && !row.unread ? palette.muted : color;
  const statusWords = row.liveStatus === "unread" && row.status.status.icon === "none" ? LIVE_STATUS_LABELS.unread : row.status.words;
  const tabs = many ? `${row.tabs.length} tabs` : "";
  // Muted on this phone (#990): a small mark, and said.
  const muted = useSessionOverride(hostId, row.session.id) === "mute" ? "notifications muted" : "";
  const pinMark = row.pinned && !inPinned;
  const label = [
    row.title,
    row.archived ? "archived" : "",
    pinMark ? "pinned" : "",
    statusWords,
    tabs,
    muted,
    row.bot?.label ?? "",
    row.branch ? `branch ${row.branch}` : "",
    spokenTime(row.time),
  ].filter(Boolean).join(", ");

  const gestureProps = onLongPressSheet
    ? {
        onLongPress: onLongPressSheet,
        ...(actions.length
          ? {
              accessibilityActions: actions.map(({ name, label: actionLabel }) => ({ name, label: actionLabel })),
              onAccessibilityAction: (event: AccessibilityActionEvent) => {
                actions.find((action) => action.name === event.nativeEvent.actionName)?.run();
              },
            }
          : {}),
      }
    : rowActionProps(row.title, actions);

  return (
    <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }, first && styles.top, last && styles.bottom]}>
      {first ? null : <View style={[styles.divider, { backgroundColor: palette.border }]} />}
      <View style={[styles.rowShell, row.archived && styles.archivedRow, active && !selecting && { backgroundColor: palette.selected }, first && styles.roundTop, last && !open && styles.roundBottom]}>
        {active && !selecting ? <View testID={`session-row-active-bar-${row.session.id}`} style={[styles.activeBar, { backgroundColor: palette.accent }]} /> : null}
        <Pressable
          testID={`session-row-${row.session.id}`}
          accessibilityRole={selecting ? "checkbox" : "button"}
          accessibilityLabel={selecting ? `Select ${row.title}` : label}
          accessibilityHint={selecting ? "Selects this session for bulk actions" : many ? `${open ? "Hides" : "Shows"} its tabs. ${statusTooltip(row.status.status)}` : statusTooltip(row.status.status)}
          accessibilityState={selecting ? { checked: selected, disabled: selectionDisabled } : many ? { expanded: open, selected: active || undefined } : active ? { selected: true } : undefined}
          {...(selecting ? {} : gestureProps)}
          disabled={selecting && selectionDisabled}
          onPress={() => selecting ? onToggleSelection?.() : (many ? setOpen(!open) : onOpen(row.tabId))}
          style={({ pressed }) => [
            styles.row,
            pressed && { backgroundColor: palette.raised },
          ]}
        >
          <View style={styles.mark}>
            {selecting ? <Text accessible={false} style={{ color: selected ? palette.accent : palette.muted, fontSize: 20 }}>{selected ? "☑" : "☐"}</Text> : row.archived ? (
              <Archive size={16} color={palette.faint} strokeWidth={1.8} />
            ) : (
              <RowStatusMark mark={row.status.mark} status={row.status.status} unread={row.unread} palette={palette} />
            )}
          </View>
          <View style={styles.body}>
            <View style={styles.titleLine}>
              <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>{row.title}</Text>
              {row.archived ? (
                <View testID={`archived-badge-${row.session.id}`} style={[styles.archivedBadge]}>
                  <Text style={[styles.archivedBadgeText, { color: palette.muted }]}>Archived</Text>
                </View>
              ) : null}
            </View>
            <Text numberOfLines={1} style={styles.status}>
              <Text style={[styles.words, { color: row.archived ? palette.muted : words }]}>{statusWords}</Text>
              {tabs ? <Text style={{ color: palette.muted }}>{` · ${tabs}`}</Text> : null}
            </Text>
            {row.bot ? (
              <View testID={`session-row-bot-${row.session.id}`} style={styles.bot}>
                <BotAvatar bot={row.bot} size={16} />
                <Text numberOfLines={1} style={[styles.botName, { color: palette.muted }]}>{row.bot.name}</Text>
              </View>
            ) : null}
            {row.branch ? <Text numberOfLines={1} style={[styles.branch, { color: palette.faint }]}>{row.branch}</Text> : null}
          </View>
          <View style={styles.trailing}>
            <Text style={[styles.time, { color: palette.faint }]}>{shortTime(row.time)}</Text>
            {!(row.archived && onRestore) ? (
              <View style={styles.marks}>
                {pinMark ? <Pin testID="pin-mark" size={13} color={palette.faint} strokeWidth={1.9} /> : null}
                <MutedMark hostId={hostId} sessionId={row.session.id} />
              </View>
            ) : null}
          </View>
        </Pressable>
        {!selecting && row.archived && onRestore ? (
          <View style={styles.restoreWrap}>
            <Pressable
              testID={`restore-session-${row.session.id}`}
              accessibilityRole="button"
              accessibilityLabel={`Restore ${row.title}`}
              hitSlop={6}
              onPress={onRestore}
              style={({ pressed }) => [
                styles.restoreBtn,
                { backgroundColor: palette.raised, borderColor: palette.border, transform: [{ scale: pressed ? 0.97 : 1 }] },
              ]}
            >
              <Text style={[styles.restoreText, { color: palette.ink }]}>Restore</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
      {!selecting && many && open ? row.tabs.map((tab, index) => (
        <View key={tab.id}>
          <View style={[styles.divider, { backgroundColor: palette.border }]} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={[tab.name, tab.status.words, spokenTime(tab.time)].filter(Boolean).join(", ")}
            accessibilityHint={statusTooltip(tab.status.status)}
            onPress={() => onOpen(tab.id)}
            style={({ pressed }) => [styles.tab, pressed && { backgroundColor: palette.raised }, last && index === row.tabs.length - 1 && styles.roundBottom]}
          >
            <View style={styles.tabMark}><RowStatusMark mark={tab.status.mark} status={tab.status.status} palette={palette} size={16} /></View>
            <Text numberOfLines={1} style={[styles.tabName, { color: palette.ink }]}>{tab.name}</Text>
            <Text style={[styles.time, { color: palette.faint }]}>{shortTime(tab.time)}</Text>
          </Pressable>
        </View>
      )) : null}
    </View>
  );
});

const RADIUS = 14;
// After 22.04: rows in a card per section, a 20pt mark at the edge, three lines, the time at the end.
const styles = StyleSheet.create({
  trailing: { alignItems: "flex-end", gap: 6 },
  marks: { flexDirection: "row", alignItems: "center", gap: 6 },
  card: { marginHorizontal: 16, borderLeftWidth: StyleSheet.hairlineWidth, borderRightWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  top: { borderTopWidth: StyleSheet.hairlineWidth, borderTopLeftRadius: RADIUS, borderTopRightRadius: RADIUS },
  bottom: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomLeftRadius: RADIUS, borderBottomRightRadius: RADIUS },
  // What is inside the card follows its corners without drawing a second edge.
  roundTop: { borderTopLeftRadius: RADIUS, borderTopRightRadius: RADIUS },
  roundBottom: { borderBottomLeftRadius: RADIUS, borderBottomRightRadius: RADIUS },
  divider: { height: StyleSheet.hairlineWidth },
  rowShell: { flexDirection: "row", alignItems: "center", position: "relative" },
  activeBar: { position: "absolute", left: 0, top: 8, bottom: 8, width: 3, borderTopRightRadius: 3, borderBottomRightRadius: 3, zIndex: 2 },
  row: { flex: 1, flexDirection: "row", alignItems: "flex-start", gap: 12, minHeight: 56, paddingHorizontal: 14, paddingVertical: 12 },
  archivedRow: { opacity: 0.78 },
  restoreWrap: { paddingRight: 12, justifyContent: "center" },
  mark: { marginTop: 1, width: 20, height: 20, alignItems: "center", justifyContent: "center" },
  body: { flex: 1, minWidth: 0 },
  titleLine: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  title: { flexShrink: 1, fontSize: 16, lineHeight: 21, fontWeight: "600", letterSpacing: -0.3 },
  archivedBadge: {  },
  archivedBadgeText: { ...typography.support, fontWeight: "600" },
  status: { marginTop: 2, ...typography.dense },
  words: { fontWeight: "500" },
  bot: { marginTop: 3, flexDirection: "row", alignItems: "center", gap: 5 },
  botName: { flexShrink: 1, ...typography.support },
  branch: { marginTop: 3, ...typography.code, fontFamily: MONO },
  time: { ...typography.support, fontVariant: ["tabular-nums"] },
  restoreBtn: {
    minHeight: 28,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
    alignItems: "center",
  },
  restoreText: { ...typography.support, fontWeight: "600" },
  // A tab, a step in, under its session's title.
  tab: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 44, paddingLeft: 46, paddingRight: 14, paddingVertical: 10 },
  tabMark: { width: 16, height: 16, alignItems: "center", justifyContent: "center" },
  tabName: { flex: 1, ...typography.body, letterSpacing: -0.2 },
});
