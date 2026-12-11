import { Archive, ArchiveRestore, Check, ChevronRight, Pencil, Pin, PinOff, Tag, Trash2, X } from "lucide-react-native";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MANUAL_STATUSES, MANUAL_STATUS_LABELS, type ManualStatus } from "@terminalx/portable/manualStatus";
import type { ChatRow } from "@mobile/data/session-list";
import { useTheme } from "../theme";
import { manualStatusColor, ManualStatusIcon } from "./ManualStatusSheet";
import { paletteTint } from "./tint";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface SessionLifecycleSheetProps {
  row: ChatRow | null;
  canPin: boolean;
  busy?: boolean;
  hostLabel?: string;
  onQuickStatus(row: ChatRow, status: ManualStatus): void;
  onOpenStatusPicker(row: ChatRow): void;
  onRename(row: ChatRow): void;
  onTogglePin(row: ChatRow): void;
  onToggleArchive(row: ChatRow): void;
  onDelete(row: ChatRow): void;
  onClose(): void;
}

/**
 * Rich session row long-press action sheet matching approved Superdesign 29.01.
 * Strictly shown for Driver devices on hosts advertising `sessionLifecycle: 1`.
 */
export function SessionLifecycleSheet({
  row,
  canPin,
  busy = false,
  hostLabel = "Mac",
  onQuickStatus,
  onOpenStatusPicker,
  onRename,
  onTogglePin,
  onToggleArchive,
  onDelete,
  onClose,
}: SessionLifecycleSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  if (!row) return null;

  const accentSoft = paletteTint(palette.accent, "24") ?? palette.selected;
  const accentBorder = paletteTint(palette.accent, "57") ?? palette.border;
  const dangerSoft = paletteTint(palette.danger, "24") ?? palette.raised;
  const dangerBorder = paletteTint(palette.danger, "5c") ?? palette.border;

  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.overlay}>
        <Pressable
          testID="session-lifecycle-sheet-backdrop"
          accessibilityRole="button"
          accessibilityLabel="Close session actions"
          onPress={onClose}
          style={styles.backdrop}
        />
        <View
          testID="session-lifecycle-sheet"
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
          style={[
            styles.sheet,
            { backgroundColor: palette.card, borderColor: palette.border, paddingBottom: insets.bottom + 14 },
          ]}
        >
          <View style={[styles.handle, { backgroundColor: palette.faint }]} />

          {/* Context Header */}
          <View style={styles.header}>
            <View style={styles.headerCopy}>
              <View style={styles.titleRow}>
                <Text numberOfLines={1} accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
                  {row.title}
                </Text>
                {row.pinned ? (
                  <View style={[styles.pill, { backgroundColor: accentSoft, borderColor: accentBorder }]}>
                    <Text style={[styles.pillText, { color: palette.accent }]}>Pinned</Text>
                  </View>
                ) : null}
                {row.archived ? (
                  <View style={[styles.pill, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                    <Text style={[styles.pillText, { color: palette.muted }]}>Archived</Text>
                  </View>
                ) : null}
              </View>
              <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
                {[row.session.project, row.branch].filter(Boolean).join(" · ")}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close sheet"
              onPress={onClose}
              style={[styles.closeBtn, { backgroundColor: palette.raised }]}
            >
              <X size={16} color={palette.muted} />
            </Pressable>
          </View>

          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
            {/* Inline Manual Workflow Status Picker (29.01) */}
            <View style={[styles.statusCard, { backgroundColor: palette.raised, borderColor: palette.border }]}>
              <View style={styles.statusHeader}>
                <Text style={[styles.statusHeading, { color: palette.muted }]}>WORKFLOW STATUS</Text>
                <Text style={[styles.statusSync, { color: palette.faint }]}>Synced with {hostLabel}</Text>
              </View>
              <View style={styles.statusChips}>
                {MANUAL_STATUSES.map((status) => {
                  const selected = row.manualStatus === status;
                  const tone = manualStatusColor(status, palette);
                  const label = MANUAL_STATUS_LABELS[status];
                  return (
                    <Pressable
                      key={status}
                      testID={`quick-status-${status}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Set status ${label}`}
                      accessibilityState={{ selected, disabled: busy }}
                      disabled={busy}
                      onPress={() => onQuickStatus(row, status)}
                      style={[
                        styles.statusChip,
                        selected
                          ? {
                              backgroundColor: paletteTint(tone, "24") ?? palette.selected,
                              borderColor: paletteTint(tone, "57") ?? palette.border,
                            }
                          : { backgroundColor: palette.card, borderColor: palette.border },
                      ]}
                    >
                      <ManualStatusIcon status={status} size={14} color={tone} />
                      <Text
                        style={[
                          styles.statusChipText,
                          { color: selected ? tone : status === "backlog" || status === "canceled" ? palette.muted : palette.ink },
                        ]}
                      >
                        {label}
                      </Text>
                      {selected ? <Check size={13} color={tone} /> : null}
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Primary Lifecycle Actions */}
            <View style={[styles.actionCard, { backgroundColor: palette.raised, borderColor: palette.border }]}>
              <Pressable
                testID="action-rename"
                accessibilityRole="button"
                accessibilityLabel="Rename"
                disabled={busy}
                onPress={() => onRename(row)}
                style={({ pressed }) => [styles.actionRow, pressed && { backgroundColor: palette.selected }]}
              >
                <Pencil size={18} color={palette.ink} />
                <Text style={[styles.actionLabel, { color: palette.ink }]}>Rename</Text>
                <ChevronRight size={16} color={palette.faint} />
              </Pressable>

              <Pressable
                testID="action-set-status"
                accessibilityRole="button"
                accessibilityLabel="Set Status"
                disabled={busy}
                onPress={() => onOpenStatusPicker(row)}
                style={({ pressed }) => [
                  styles.actionRow,
                  { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                  pressed && { backgroundColor: palette.selected },
                ]}
              >
                <Tag size={18} color={palette.ink} />
                <Text style={[styles.actionLabel, { color: palette.ink }]}>Set Status</Text>
                <Text style={[styles.actionDetail, { color: palette.muted }]}>
                  {row.manualStatus ? MANUAL_STATUS_LABELS[row.manualStatus] : "None"}
                </Text>
                <ChevronRight size={16} color={palette.faint} />
              </Pressable>

              {canPin ? (
                <Pressable
                  testID="action-pin"
                  accessibilityRole="button"
                  accessibilityLabel={row.pinned ? "Unpin" : "Pin"}
                  disabled={busy}
                  onPress={() => onTogglePin(row)}
                  style={({ pressed }) => [
                    styles.actionRow,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                    pressed && { backgroundColor: palette.selected },
                  ]}
                >
                  {row.pinned ? <PinOff size={18} color={palette.ink} /> : <Pin size={18} color={palette.ink} />}
                  <Text style={[styles.actionLabel, { color: palette.ink }]}>
                    {row.pinned ? "Unpin" : "Pin"}
                  </Text>
                  {row.pinned ? <Text style={[styles.actionDetail, { color: palette.muted }]}>Pinned</Text> : null}
                </Pressable>
              ) : null}

              <Pressable
                testID="action-archive"
                accessibilityRole="button"
                accessibilityLabel={row.archived ? "Restore" : "Archive"}
                disabled={busy}
                onPress={() => onToggleArchive(row)}
                style={({ pressed }) => [
                  styles.actionRow,
                  { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                  pressed && { backgroundColor: palette.selected },
                ]}
              >
                {row.archived ? <ArchiveRestore size={18} color={palette.ink} /> : <Archive size={18} color={palette.ink} />}
                <View style={styles.actionCopy}>
                  <Text style={[styles.actionLabel, { color: palette.ink }]}>
                    {row.archived ? "Restore" : "Archive"}
                  </Text>
                  <Text style={[styles.actionHint, { color: palette.muted }]}>
                    {row.archived ? "Returns session to the active list" : "Moves to Archived filter · Restorable anytime"}
                  </Text>
                </View>
              </Pressable>
            </View>

            {/* Destructive Delete Action */}
            <Pressable
              testID="action-delete"
              accessibilityRole="button"
              accessibilityLabel="Delete"
              disabled={busy}
              onPress={() => onDelete(row)}
              style={({ pressed }) => [
                styles.deleteRow,
                { backgroundColor: dangerSoft, borderColor: dangerBorder, opacity: pressed || busy ? 0.72 : 1 },
              ]}
            >
              <Trash2 size={17} color={palette.danger} />
              <Text style={[styles.deleteLabel, { color: palette.danger }]}>Delete session…</Text>
            </Pressable>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: "flex-end",
  },
  backdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "#00000099",
  },
  sheet: {
    maxHeight: "86%",
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 12,
  },
  handle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    alignSelf: "center",
    opacity: 0.55,
  },
  header: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 4,
  },
  headerCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  title: {
    flexShrink: 1,
    fontSize: 17,
    fontWeight: "600",
    lineHeight: 22,
  },
  pill: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pillText: {
    fontSize: 11,
    fontWeight: "600",
  },
  subtitle: {
    fontSize: 12.5,
    fontFamily: MONO,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  scroll: {
    flexGrow: 0,
  },
  scrollContent: {
    gap: 12,
    paddingBottom: 4,
  },
  statusCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 10,
  },
  statusHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  statusHeading: {
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.6,
  },
  statusSync: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  statusChips: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  statusChip: {
    minHeight: 36,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  statusChipText: {
    fontSize: 13,
    fontWeight: "600",
  },
  actionCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  actionRow: {
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  actionCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  actionLabel: {
    flex: 1,
    fontSize: 15,
    fontWeight: "500",
  },
  actionDetail: {
    fontSize: 12.5,
  },
  actionHint: {
    fontSize: 12,
    lineHeight: 16,
  },
  deleteRow: {
    minHeight: 48,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  deleteLabel: {
    fontSize: 15,
    fontWeight: "600",
  },
});
