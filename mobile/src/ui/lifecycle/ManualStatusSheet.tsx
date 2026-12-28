import { Check, CheckCircle2, CircleDashed, CircleDot, Eye, X, XCircle } from "lucide-react-native";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MANUAL_STATUSES, MANUAL_STATUS_LABELS, type ManualStatus } from "@terminalx/portable/manualStatus";
import { Card } from "../primitives";
import { useTheme, type Palette } from "../theme";
import { paletteTint } from "./tint";

export function manualStatusColor(status: ManualStatus, palette: Palette): string {
  switch (status) {
    case "in_progress":
      return palette.info;
    case "in_review":
      return palette.accent;
    case "done":
      return palette.success;
    case "canceled":
      return palette.faint;
    case "backlog":
    default:
      return palette.muted;
  }
}

export function ManualStatusIcon({ status, size = 14, color }: { status: ManualStatus; size?: number; color: string }) {
  switch (status) {
    case "in_progress":
      return <CircleDot size={size} color={color} strokeWidth={2} />;
    case "in_review":
      return <Eye size={size} color={color} strokeWidth={2} />;
    case "done":
      return <CheckCircle2 size={size} color={color} strokeWidth={2} />;
    case "canceled":
      return <XCircle size={size} color={color} strokeWidth={2} />;
    case "backlog":
    default:
      return <CircleDashed size={size} color={color} strokeWidth={2} />;
  }
}

/**
 * Compact read-only workflow status pill matching approved Superdesign 29.01.
 * Rendered on SessionListRow for both Driver and Viewer devices.
 */
export function ManualStatusBadge({ status, testID }: { status: ManualStatus; testID?: string }) {
  const { palette } = useTheme();
  const color = manualStatusColor(status, palette);
  const label = MANUAL_STATUS_LABELS[status];
  const bg = status === "backlog" || status === "canceled" ? palette.raised : paletteTint(color, "22") ?? palette.raised;
  return (
    <View testID={testID} style={[styles.badge, { backgroundColor: bg, borderColor: paletteTint(color, "44") ?? palette.border }]}>
      <Text numberOfLines={1} style={[styles.badgeText, { color }]}>{label}</Text>
    </View>
  );
}

export interface ManualStatusSheetProps {
  visible: boolean;
  sessionTitle: string;
  currentStatus: ManualStatus | null;
  busy?: boolean;
  error?: string | null;
  hostLabel?: string;
  onSelect(status: ManualStatus | null): void;
  onClose(): void;
}

/**
 * Dedicated Manual Workflow Status picker sheet (`backlog`..`canceled` or clear).
 * Matches TerminalX Dark & Light Den/Slate/Moss/Ember themes and Dynamic Type.
 */
export function ManualStatusSheet({
  visible,
  sessionTitle,
  currentStatus,
  busy = false,
  error = null,
  hostLabel = "this computer",
  onSelect,
  onClose,
}: ManualStatusSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  if (!visible) return null;

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <View style={styles.overlay}>
        <Pressable
          testID="manual-status-backdrop"
          accessibilityRole="button"
          accessibilityLabel="Close workflow status picker"
          onPress={onClose}
          style={styles.backdrop}
        />
        <View
          testID="manual-status-sheet"
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
          style={[
            styles.sheet,
            { backgroundColor: palette.card, borderColor: palette.border, paddingBottom: insets.bottom + 16 },
          ]}
        >
          <View style={[styles.handle, { backgroundColor: palette.faint }]} />
          <View style={styles.header}>
            <View style={styles.headerCopy}>
              <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
                Workflow Status
              </Text>
              <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
                {sessionTitle} · Synced with {hostLabel}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close"
              onPress={onClose}
              style={[styles.closeBtn, { backgroundColor: palette.raised }]}
            >
              <X size={16} color={palette.muted} />
            </Pressable>
          </View>

          <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
            <Card>
              {MANUAL_STATUSES.map((status, index) => {
                const selected = currentStatus === status;
                const tone = manualStatusColor(status, palette);
                const label = MANUAL_STATUS_LABELS[status];
                return (
                  <Pressable
                    key={status}
                    testID={`status-option-${status}`}
                    accessibilityRole="button"
                    accessibilityLabel={label}
                    accessibilityState={{ selected, disabled: busy }}
                    disabled={busy}
                    onPress={() => onSelect(status)}
                    style={({ pressed }) => [
                      styles.row,
                      index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null,
                      selected || pressed ? { backgroundColor: palette.selected } : null,
                      busy ? styles.disabled : null,
                    ]}
                  >
                    <ManualStatusIcon status={status} size={17} color={tone} />
                    <Text style={[styles.rowLabel, { color: palette.ink }]}>{label}</Text>
                    {selected ? <Check size={17} color={palette.accent} /> : null}
                  </Pressable>
                );
              })}
              {currentStatus !== null ? (
                <Pressable
                  testID="status-option-clear"
                  accessibilityRole="button"
                  accessibilityLabel="Clear workflow status"
                  accessibilityState={{ disabled: busy }}
                  disabled={busy}
                  onPress={() => onSelect(null)}
                  style={({ pressed }) => [
                    styles.row,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                    pressed ? { backgroundColor: palette.selected } : null,
                    busy ? styles.disabled : null,
                  ]}
                >
                  <X size={16} color={palette.muted} />
                  <Text style={[styles.rowLabel, { color: palette.muted }]}>Clear status</Text>
                </Pressable>
              ) : null}
            </Card>
            {error ? (
              <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>
                {error}
              </Text>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: "600",
    lineHeight: 15,
  },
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
    backgroundColor: "#00000080",
  },
  sheet: {
    maxHeight: "80%",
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
  title: {
    fontSize: 17,
    fontWeight: "600",
    lineHeight: 22,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  list: {
    flexGrow: 0,
  },
  listContent: {
    gap: 10,
  },
  row: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  rowLabel: {
    flex: 1,
    fontSize: 15,
    fontWeight: "500",
    lineHeight: 20,
  },
  disabled: {
    opacity: 0.5,
  },
  error: {
    fontSize: 13,
    lineHeight: 18,
    paddingHorizontal: 4,
  },
});
