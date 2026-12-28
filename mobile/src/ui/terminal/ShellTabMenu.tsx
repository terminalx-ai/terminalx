import { useEffect, useState } from "react";
import { KeyboardAvoidingView, Modal, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Terminal, Trash2, X } from "lucide-react-native";
import type { ShellTerminalTab } from "@mobile/data/host-api";
import { SHELL_TERMINALS_FORBIDDEN_MESSAGE, shellTabStatusLabel } from "@mobile/terminal/shell-terminals";
import { formatTerminalSize } from "@mobile/terminal/viewport-resize";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Button, StatusDot } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

export interface ShellTabMenuProps {
  tab: ShellTerminalTab | null;
  canManage: boolean;
  busy?: boolean;
  error?: string | null;
  onClose(): void;
  onRename(tabId: string, title: string): Promise<boolean> | void;
  onKill(tabId: string): Promise<boolean> | void;
}

/**
 * Rename / Kill action sheet for standalone shell terminal tabs (PRO-633 `33.01`).
 * Viewer devices see status details strictly read-only.
 */
export function ShellTabMenu({
  tab,
  canManage,
  busy = false,
  error = null,
  onClose,
  onRename,
  onKill,
}: ShellTabMenuProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [title, setTitle] = useState("");
  const [confirmKill, setConfirmKill] = useState(false);

  useEffect(() => {
    if (tab) {
      setTitle(tab.title);
      setConfirmKill(false);
    }
  }, [tab]);

  if (!tab) return null;

  const trimmed = title.trim();
  const statusLabel = shellTabStatusLabel(tab);
  const nonZeroExit = !tab.running && typeof tab.exitCode === "number" && tab.exitCode !== 0;

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close shell terminal menu" style={styles.backdrop} onPress={onClose} />
      <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()}>
        <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}>
          <View style={[styles.grabber, { backgroundColor: palette.border }]} />
          <View style={styles.headerRow}>
            <View style={styles.titleGroup}>
              <Terminal size={17} color={palette.accent} />
              <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>{tab.title}</Text>
            </View>
            <View style={[styles.statusBadge, { backgroundColor: tab.running ? `${palette.success}20` : nonZeroExit ? `${palette.danger}22` : palette.raised }]}>
              {tab.running ? <StatusDot color={palette.success} /> : null}
              <Text style={[styles.statusText, { color: tab.running ? palette.success : nonZeroExit ? palette.danger : palette.muted }]}>
                {statusLabel}
              </Text>
            </View>
          </View>

          <Text style={[styles.meta, { color: palette.muted }]}>
            {tab.shell} · {formatTerminalSize({ cols: tab.cols, rows: tab.rows })}
          </Text>

          {canManage ? (
            <>
              <View style={styles.section}>
                <Text style={[styles.sectionLabel, { color: palette.muted }]}>Rename terminal</Text>
                <View style={styles.renameRow}>
                  <View style={[styles.inputBox, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                    <TextInput
                      accessibilityLabel="Shell terminal title"
                      value={title}
                      onChangeText={setTitle}
                      placeholder="Terminal name"
                      placeholderTextColor={palette.faint}
                      returnKeyType="done"
                      onSubmitEditing={() => { if (trimmed && !busy) void onRename(tab.tabId, trimmed); }}
                      style={[styles.input, { color: palette.ink }]}
                    />
                    {title.length > 0 ? (
                      <Pressable accessibilityRole="button" accessibilityLabel="Clear terminal name" hitSlop={8} onPress={() => setTitle("")}>
                        <X size={15} color={palette.faint} />
                      </Pressable>
                    ) : null}
                  </View>
                  <Button
                    label={busy ? "Saving…" : "Save"}
                    size="small"
                    disabled={busy || !trimmed || trimmed === tab.title}
                    onPress={() => void onRename(tab.tabId, trimmed)}
                  />
                </View>
              </View>

              {error ? <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{error}</Text> : null}

              {confirmKill ? (
                <View style={[styles.confirmBox, { backgroundColor: `${palette.danger}16`, borderColor: `${palette.danger}44` }]}>
                  <Text style={[styles.confirmText, { color: palette.ink }]}>
                    {tab.running ? `Kill "${tab.title}"? Its running shell process will be terminated.` : `Remove exited terminal "${tab.title}"?`}
                  </Text>
                  <View style={styles.confirmActions}>
                    <Button label="Cancel" kind="secondary" size="small" disabled={busy} onPress={() => setConfirmKill(false)} style={styles.flex} />
                    <Button label={busy ? "Closing…" : tab.running ? "Kill terminal" : "Remove"} kind="danger" size="small" disabled={busy} onPress={() => void onKill(tab.tabId)} style={styles.flex} />
                  </View>
                </View>
              ) : (
                <Button
                  label={tab.running ? "Kill terminal" : "Close exited terminal"}
                  kind="danger"
                  disabled={busy}
                  icon={(color) => <Trash2 size={16} color={color} />}
                  onPress={() => setConfirmKill(true)}
                />
              )}
            </>
          ) : (
            <View style={[styles.readOnlyBox, { backgroundColor: palette.raised, borderColor: palette.border }]}>
              <Text style={[styles.readOnlyText, { color: palette.muted }]}>{SHELL_TERMINALS_FORBIDDEN_MESSAGE}</Text>
            </View>
          )}

          <Button label="Done" kind="secondary" onPress={onClose} />
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.48)" },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 10, gap: 12 },
  grabber: { alignSelf: "center", width: 36, height: 5, borderRadius: 3 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  titleGroup: { flexDirection: "row", alignItems: "center", gap: 8, flex: 1 },
  title: { fontSize: 17, fontWeight: "600", flexShrink: 1 },
  statusBadge: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 999 },
  statusText: { fontSize: 12, fontWeight: "600" },
  meta: { fontSize: 13 },
  section: { gap: 6 },
  sectionLabel: { fontSize: 12, fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.5 },
  renameRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  inputBox: { flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minHeight: 42, borderRadius: 11, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 11 },
  input: { flex: 1, fontSize: 15, paddingVertical: 8 },
  confirmBox: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, padding: 12, gap: 10 },
  confirmText: { fontSize: 13, lineHeight: 19 },
  confirmActions: { flexDirection: "row", gap: 8 },
  readOnlyBox: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, padding: 12 },
  readOnlyText: { fontSize: 13, lineHeight: 19 },
  error: { fontSize: 13, lineHeight: 18 },
  flex: { flex: 1 },
});
