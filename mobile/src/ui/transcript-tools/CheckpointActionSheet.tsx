import { useEffect, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Check, GitBranch, GitCommitHorizontal, RotateCcw, Undo2 } from "lucide-react-native";
import type { TurnCheckpointSummary } from "@mobile/data/host-api";
import {
  TRANSCRIPT_TOOLS_FORBIDDEN_MESSAGE,
  type TurnCheckpointsController,
} from "@mobile/data/use-transcript-tools";
import { Button } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

/** Compact per-turn checkpoint badge displayed inside the transcript (`31.03`). */
export function CheckpointBadge({
  checkpoint,
  onPress,
}: {
  checkpoint: TurnCheckpointSummary;
  onPress(checkpoint: TurnCheckpointSummary): void;
}) {
  const { palette } = useTheme();
  const totals = checkpoint.files.reduce(
    (acc, file) => ({ additions: acc.additions + file.additions, deletions: acc.deletions + file.deletions }),
    { additions: 0, deletions: 0 },
  );
  const stateLabel = checkpoint.undone ? "Undone" : checkpoint.reviewed ? "Kept" : null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Checkpoint ${checkpoint.number}, ${checkpoint.fileCount} files${stateLabel ? `, ${stateLabel}` : ""}`}
      testID={`checkpoint-badge-${checkpoint.seq}`}
      onPress={() => onPress(checkpoint)}
      style={({ pressed }) => [
        styles.badge,
        {
          backgroundColor: pressed ? palette.selected : palette.card,
          borderColor: checkpoint.undone ? `${palette.warning}66` : palette.border,
        },
      ]}
    >
      <GitCommitHorizontal size={13} color={checkpoint.undone ? palette.warning : palette.accent} />
      <Text style={[styles.badgeTitle, { color: palette.ink }]}>
        Checkpoint #{checkpoint.number} · {checkpoint.fileCount} {checkpoint.fileCount === 1 ? "file" : "files"}
      </Text>
      {totals.additions > 0 ? <Text style={[styles.addStat, { color: palette.success }]}>+{totals.additions}</Text> : null}
      {totals.deletions > 0 ? <Text style={[styles.delStat, { color: palette.danger }]}>-{totals.deletions}</Text> : null}
      {stateLabel ? (
        <View style={[styles.statePill, { backgroundColor: checkpoint.undone ? `${palette.warning}22` : `${palette.success}20` }]}>
          <Text style={[styles.statePillText, { color: checkpoint.undone ? palette.warning : palette.success }]}>{stateLabel}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

export interface CheckpointActionSheetProps {
  checkpoint: TurnCheckpointSummary | null;
  controller: TurnCheckpointsController;
  onClose(): void;
  onOpenReset(seq: number): void;
  onOpenFork(seq: number): void;
}

/**
 * Per-turn checkpoint detail & action sheet: inspect changed files and run
 * Undo, Keep, Restore, Reset Chat, or Fork (PRO-631 `31.03`).
 */
export function CheckpointActionSheet({
  checkpoint,
  controller,
  onClose,
  onOpenReset,
  onOpenFork,
}: CheckpointActionSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [overlapConfirm, setOverlapConfirm] = useState<{
    action: "undo" | "restore";
    token: string;
    overlap: string[];
  } | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setOverlapConfirm(null);
    setLocalError(null);
  }, [checkpoint?.seq]);

  if (!checkpoint) return null;

  const busy = controller.busy;
  const canMutate = controller.canMutate;
  const unavailable = checkpoint.unavailableReason;

  const handleUndo = async (confirmedToken?: string) => {
    setLocalError(null);
    const res = await controller.undoTurn(checkpoint.seq, confirmedToken ?? null);
    if (!res.ok) {
      setLocalError(res.message);
      return;
    }
    if (!res.undone && res.overlap.length > 0 && res.token) {
      setOverlapConfirm({ action: "undo", token: res.token, overlap: res.overlap });
      return;
    }
    setOverlapConfirm(null);
    if (res.undone) onClose();
  };

  const handleRestore = async (confirmedToken?: string) => {
    setLocalError(null);
    const res = await controller.restoreUndo(checkpoint.seq, confirmedToken ?? null);
    if (!res.ok) {
      setLocalError(res.message);
      return;
    }
    if (!res.restored && res.overlap.length > 0 && res.token) {
      setOverlapConfirm({ action: "restore", token: res.token, overlap: res.overlap });
      return;
    }
    setOverlapConfirm(null);
    if (res.restored) onClose();
  };

  const handleKeep = async () => {
    setLocalError(null);
    const res = await controller.keepTurn(checkpoint.seq);
    if (!res.done) {
      setLocalError(res.message);
      return;
    }
    onClose();
  };

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close checkpoint actions" style={styles.backdrop} onPress={onClose} />
      <View
        testID="checkpoint-action-sheet"
        accessibilityViewIsModal
        onAccessibilityEscape={onClose}
        style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}
      >
        <View style={[styles.grabber, { backgroundColor: palette.border }]} />
        <View style={styles.headerRow}>
          <View style={styles.titleRow}>
            <GitCommitHorizontal size={17} color={palette.accent} />
            <Text style={[styles.title, { color: palette.ink }]}>Checkpoint #{checkpoint.number}</Text>
          </View>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {checkpoint.fileCount} {checkpoint.fileCount === 1 ? "file" : "files"}
          </Text>
        </View>

        {unavailable ? (
          <View style={[styles.warnBox, { backgroundColor: `${palette.warning}1a`, borderColor: `${palette.warning}44` }]}>
            <Text style={[styles.warnText, { color: palette.warning }]}>{unavailable}</Text>
          </View>
        ) : null}

        <ScrollView style={styles.fileList}>
          <View style={[styles.fileGroup, { backgroundColor: palette.raised, borderColor: palette.border }]}>
            {checkpoint.files.map((file, idx) => (
              <View
                key={`${file.path}:${idx}`}
                style={[
                  styles.fileRow,
                  idx < checkpoint.files.length - 1 && { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth },
                ]}
              >
                <Text numberOfLines={1} style={[styles.filePath, { color: palette.ink }]}>{file.path}</Text>
                <View style={styles.fileStats}>
                  {file.additions > 0 ? <Text style={[styles.addStat, { color: palette.success }]}>+{file.additions}</Text> : null}
                  {file.deletions > 0 ? <Text style={[styles.delStat, { color: palette.danger }]}>-{file.deletions}</Text> : null}
                </View>
              </View>
            ))}
          </View>
        </ScrollView>

        {overlapConfirm ? (
          <View style={[styles.warnBox, { backgroundColor: `${palette.warning}1a`, borderColor: `${palette.warning}44` }]}>
            <Text style={[styles.warnTitle, { color: palette.ink }]}>Overlapping edits detected</Text>
            <Text style={[styles.warnText, { color: palette.muted }]}>
              Later changes also touched: {overlapConfirm.overlap.join(", ")}. Confirm to continue anyway.
            </Text>
            <View style={styles.actionRow}>
              <Button label="Cancel" kind="secondary" size="small" disabled={busy} onPress={() => setOverlapConfirm(null)} style={styles.flex} />
              <Button
                label={overlapConfirm.action === "undo" ? "Confirm Undo" : "Confirm Restore"}
                kind="danger"
                size="small"
                disabled={busy}
                onPress={() => void (overlapConfirm.action === "undo" ? handleUndo(overlapConfirm.token) : handleRestore(overlapConfirm.token))}
                style={styles.flex}
              />
            </View>
          </View>
        ) : null}

        {(localError ?? controller.error) ? (
          <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>
            {localError ?? controller.error}
          </Text>
        ) : null}

        {canMutate ? (
          <View style={styles.actionsWrap}>
            <View style={styles.actionRow}>
              {!checkpoint.undone ? (
                <Button
                  label="Undo"
                  kind="danger"
                  size="small"
                  disabled={busy || !!unavailable}
                  icon={(color) => <Undo2 size={14} color={color} />}
                  onPress={() => void handleUndo()}
                  style={styles.flex}
                />
              ) : checkpoint.canRestoreUndo ? (
                <Button
                  label="Restore"
                  size="small"
                  disabled={busy}
                  icon={(color) => <RotateCcw size={14} color={color} />}
                  onPress={() => void handleRestore()}
                  style={styles.flex}
                />
              ) : null}
              {!checkpoint.undone && !checkpoint.reviewed ? (
                <Button
                  label="Keep"
                  kind="secondary"
                  size="small"
                  disabled={busy}
                  icon={(color) => <Check size={14} color={color} />}
                  onPress={() => void handleKeep()}
                  style={styles.flex}
                />
              ) : null}
            </View>

            <View style={styles.actionRow}>
              <Button
                label="Fork from here"
                kind="secondary"
                size="small"
                disabled={busy}
                icon={(color) => <GitBranch size={14} color={color} />}
                onPress={() => {
                  const seq = checkpoint.seq;
                  onClose();
                  onOpenFork(seq);
                }}
                style={styles.flex}
              />
              <Button
                label="Reset chat…"
                kind="secondary"
                size="small"
                disabled={busy}
                icon={(color) => <RotateCcw size={14} color={color} />}
                onPress={() => {
                  const seq = checkpoint.seq;
                  onClose();
                  onOpenReset(seq);
                }}
                style={styles.flex}
              />
            </View>
          </View>
        ) : (
          <Text style={[styles.readOnlyText, { color: palette.muted }]}>{TRANSCRIPT_TOOLS_FORBIDDEN_MESSAGE}</Text>
        )}

        <Button label="Done" kind="secondary" onPress={onClose} />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  badge: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 6, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 9, paddingVertical: 5, marginTop: 6 },
  badgeTitle: { fontSize: 12, fontWeight: "600" },
  addStat: { fontSize: 11, fontWeight: "700", fontVariant: ["tabular-nums"] },
  delStat: { fontSize: 11, fontWeight: "700", fontVariant: ["tabular-nums"] },
  statePill: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1 },
  statePillText: { fontSize: 10, fontWeight: "700" },
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.48)" },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 10, gap: 12, maxHeight: "82%" },
  grabber: { alignSelf: "center", width: 36, height: 5, borderRadius: 3 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { fontSize: 17, fontWeight: "600" },
  meta: { fontSize: 13 },
  fileList: { maxHeight: 210 },
  fileGroup: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  fileRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 12, paddingVertical: 9 },
  filePath: { flex: 1, fontSize: 13 },
  fileStats: { flexDirection: "row", alignItems: "center", gap: 6 },
  warnBox: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, padding: 11, gap: 6 },
  warnTitle: { fontSize: 13, fontWeight: "600" },
  warnText: { fontSize: 12, lineHeight: 17 },
  actionsWrap: { gap: 8 },
  actionRow: { flexDirection: "row", gap: 8 },
  flex: { flex: 1 },
  readOnlyText: { fontSize: 12, lineHeight: 17 },
  error: { fontSize: 12, lineHeight: 17 },
});
