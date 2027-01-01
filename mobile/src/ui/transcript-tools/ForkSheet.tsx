import { typography } from "@mobile/ui/typography";
import { useState } from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FolderGit2, GitBranch, Layers } from "lucide-react-native";
import type { ForkInto, ForkSessionResult } from "@mobile/data/host-api";
import type { TurnCheckpointsController } from "@mobile/data/use-transcript-tools";
import { Button } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

export interface ForkSheetProps {
  visible: boolean;
  /** Optional turn sequence number to fork at; null/undefined forks the full conversation. */
  atSeq?: number | null;
  controller: TurnCheckpointsController;
  onClose(): void;
  onForked?(result: Extract<ForkSessionResult, { done: true }>): void;
}

/**
 * Fork conversation sheet (`session.fork` into a new tab or a new session) (PRO-631 `31.03`).
 */
export function ForkSheet({
  visible,
  atSeq = null,
  controller,
  onClose,
  onForked,
}: ForkSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [into, setInto] = useState<ForkInto>("tab");
  const [error, setError] = useState<string | null>(null);

  if (!visible) return null;

  const handleFork = async () => {
    setError(null);
    const res = await controller.fork(into, atSeq);
    if (res.done) {
      onForked?.(res);
      onClose();
    } else {
      setError(res.message);
    }
  };

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close fork sheet" style={styles.backdrop} onPress={onClose} />
      <View
        testID="fork-sheet"
        accessibilityViewIsModal
        onAccessibilityEscape={onClose}
        style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}
      >
        <View style={[styles.grabber, { backgroundColor: palette.border }]} />
        <View style={styles.headerRow}>
          <GitBranch size={17} color={palette.accent} />
          <Text style={[styles.title, { color: palette.ink }]}>
            {atSeq !== null ? "Fork from this checkpoint" : "Fork conversation"}
          </Text>
        </View>

        <Text style={[styles.subtitle, { color: palette.muted }]}>
          Create an independent branch of this conversation without altering the current thread.
        </Text>

        <View style={styles.options}>
          <Pressable
            accessibilityRole="radio"
            accessibilityLabel="New tab in this branch"
            accessibilityState={{ selected: into === "tab" }}
            onPress={() => setInto("tab")}
            style={[
              styles.optionCard,
              {
                backgroundColor: into === "tab" ? palette.selected : palette.raised,
                borderColor: into === "tab" ? palette.accent : palette.border,
              },
            ]}
          >
            <Layers size={18} color={into === "tab" ? palette.accent : palette.muted} />
            <View style={styles.flex}>
              <Text style={[styles.optionTitle, { color: palette.ink }]}>New tab in this branch</Text>
              <Text style={[styles.optionHint, { color: palette.muted }]}>
                Shares the current worktree and opens beside this tab.
              </Text>
            </View>
          </Pressable>

          <Pressable
            accessibilityRole="radio"
            accessibilityLabel="New session"
            accessibilityState={{ selected: into === "session" }}
            onPress={() => setInto("session")}
            style={[
              styles.optionCard,
              {
                backgroundColor: into === "session" ? palette.selected : palette.raised,
                borderColor: into === "session" ? palette.accent : palette.border,
              },
            ]}
          >
            <FolderGit2 size={18} color={into === "session" ? palette.accent : palette.muted} />
            <View style={styles.flex}>
              <Text style={[styles.optionTitle, { color: palette.ink }]}>New session</Text>
              <Text style={[styles.optionHint, { color: palette.muted }]}>
                Starts a separate session with this conversation history.
              </Text>
            </View>
          </Pressable>
        </View>

        {error ? <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{error}</Text> : null}

        <View style={styles.actions}>
          <Button label="Cancel" kind="secondary" disabled={controller.busy} onPress={onClose} style={styles.flex} />
          <Button
            label={controller.busy ? "Forking…" : into === "tab" ? "Fork into tab" : "Fork into session"}
            disabled={controller.busy || !controller.canMutate}
            onPress={() => void handleFork()}
            style={styles.flex}
          />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.48)" },
  sheet: { borderTopLeftRadius: 18, borderTopRightRadius: 18, paddingHorizontal: 20, paddingTop: 10, gap: 12 },
  grabber: { alignSelf: "center", width: 36, height: 5, borderRadius: 3 },
  headerRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { fontSize: 17, fontWeight: "600" },
  subtitle: { ...typography.support },
  options: { gap: 8 },
  optionCard: { flexDirection: "row", alignItems: "center", gap: 12, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, padding: 12 },
  optionTitle: { ...typography.body, fontWeight: "600" },
  optionHint: { ...typography.support },
  error: { ...typography.support },
  actions: { flexDirection: "row", gap: 10 },
  flex: { flex: 1 },
});
