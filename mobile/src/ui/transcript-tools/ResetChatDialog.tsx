import { useEffect, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AlertTriangle, Check, RotateCcw } from "lucide-react-native";
import type { ResetBoundary, ResetChatPreview, ResetChatResult } from "@mobile/data/host-api";
import type { TurnCheckpointsController } from "@mobile/data/use-transcript-tools";
import { Button } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

export interface ResetChatDialogProps {
  visible: boolean;
  /** Target turn sequence number to reset to (or null for full reset). */
  endSeq: number | null;
  controller: TurnCheckpointsController;
  onClose(): void;
  onResetComplete?(result: Extract<ResetChatResult, { done: true }>): void;
}

/**
 * Preview-first Reset Chat confirmation dialog (PRO-631 `31.03`):
 * Fetches `session.previewResetChat`, displays affected worktree files, overlap
 * warnings, running-turn notice, and optional "Also revert worktree files" toggle.
 */
export function ResetChatDialog({
  visible,
  endSeq,
  controller,
  onClose,
  onResetComplete,
}: ResetChatDialogProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [boundary, setBoundary] = useState<ResetBoundary>("afterTurn");
  const [resetFiles, setResetFiles] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [preview, setPreview] = useState<ResetChatPreview | null>(null);
  const [error, setError] = useState<string | null>(null);

  const previewResetFn = controller.previewReset;
  useEffect(() => {
    if (!visible) {
      setPreview(null);
      setError(null);
      setResetFiles(false);
      return;
    }
    if (endSeq === null) {
      setPreview(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoadingPreview(true);
    setError(null);
    void previewResetFn(endSeq, boundary).then((res) => {
      if (cancelled) return;
      setLoadingPreview(false);
      if (res.ok) {
        setPreview(res.preview);
        if (!res.preview.canRevertFiles) setResetFiles(false);
      } else {
        setPreview(null);
        setError(res.message);
      }
    });
    return () => { cancelled = true; };
  }, [visible, endSeq, boundary, previewResetFn]);

  if (!visible) return null;

  const canRevert = preview?.canRevertFiles === true;
  const hasOverlap = (preview?.overlap.length ?? 0) > 0;

  const handleReset = async () => {
    setError(null);
    const res = await controller.resetChat({
      ...(endSeq !== null ? { endSeq, boundary } : {}),
      resetFiles: canRevert && resetFiles,
      ...(canRevert && resetFiles && hasOverlap && preview?.overlapToken ? { confirm: preview.overlapToken } : {}),
    });
    if (res.done) {
      onResetComplete?.(res);
      onClose();
    } else {
      setError(res.message);
    }
  };

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close reset chat dialog" style={styles.backdrop} onPress={onClose} />
      <View
        testID="reset-chat-dialog"
        accessibilityViewIsModal
        onAccessibilityEscape={onClose}
        style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}
      >
        <View style={[styles.grabber, { backgroundColor: palette.border }]} />
        <View style={styles.headerRow}>
          <RotateCcw size={17} color={palette.danger} />
          <Text style={[styles.title, { color: palette.ink }]}>
            {endSeq !== null ? "Reset chat to this turn?" : "Reset chat?"}
          </Text>
        </View>

        {endSeq !== null ? (
          <View style={styles.boundaryRow}>
            {(["beforeTurn", "afterTurn"] as const).map((option) => {
              const selected = boundary === option;
              return (
                <Pressable
                  key={option}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  onPress={() => setBoundary(option)}
                  style={[
                    styles.boundaryChip,
                    {
                      backgroundColor: selected ? palette.selected : palette.raised,
                      borderColor: selected ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <Text style={[styles.boundaryText, { color: palette.ink, fontWeight: selected ? "600" : "400" }]}>
                    {option === "beforeTurn" ? "Before this turn" : "After this turn"}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {loadingPreview ? (
          <Text style={[styles.status, { color: palette.muted }]}>Calculating affected files…</Text>
        ) : preview ? (
          <>
            {preview.isRunning ? (
              <View style={[styles.warnBox, { backgroundColor: `${palette.warning}1c`, borderColor: `${palette.warning}44` }]}>
                <AlertTriangle size={14} color={palette.warning} />
                <Text style={[styles.warnText, { color: palette.warning }]}>
                  An active turn is currently running and will be stopped before resetting.
                </Text>
              </View>
            ) : null}

            {preview.files.length > 0 ? (
              <View style={styles.section}>
                <Text style={[styles.sectionLabel, { color: palette.muted }]}>
                  Worktree files touched ({preview.files.length})
                </Text>
                <ScrollView style={styles.fileList}>
                  <View style={[styles.fileGroup, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                    {preview.files.map((file, idx) => (
                      <View
                        key={`${file.path}:${idx}`}
                        style={[
                          styles.fileRow,
                          idx < preview.files.length - 1 && { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth },
                        ]}
                      >
                        <Text numberOfLines={1} style={[styles.filePath, { color: palette.ink }]}>{file.path}</Text>
                        <View style={styles.stats}>
                          {file.additions > 0 ? <Text style={[styles.addStat, { color: palette.success }]}>+{file.additions}</Text> : null}
                          {file.deletions > 0 ? <Text style={[styles.delStat, { color: palette.danger }]}>-{file.deletions}</Text> : null}
                        </View>
                      </View>
                    ))}
                  </View>
                </ScrollView>
              </View>
            ) : null}

            {canRevert ? (
              <Pressable
                accessibilityRole="checkbox"
                accessibilityLabel="Also revert worktree files"
                accessibilityState={{ checked: resetFiles }}
                onPress={() => setResetFiles((prev) => !prev)}
                style={[styles.toggleRow, { backgroundColor: palette.raised, borderColor: resetFiles ? palette.accent : palette.border }]}
              >
                <View style={[styles.checkbox, { borderColor: resetFiles ? palette.accent : palette.muted, backgroundColor: resetFiles ? palette.accent : "transparent" }]}>
                  {resetFiles ? <Check size={12} color={palette.accentInk} strokeWidth={3} /> : null}
                </View>
                <View style={styles.flex}>
                  <Text style={[styles.toggleTitle, { color: palette.ink }]}>Also revert worktree files</Text>
                  <Text style={[styles.toggleHint, { color: palette.muted }]}>
                    Restore touched files back to this checkpoint on your computer.
                  </Text>
                </View>
              </Pressable>
            ) : preview.unavailableReason ? (
              <Text style={[styles.hint, { color: palette.muted }]}>{preview.unavailableReason}</Text>
            ) : null}

            {resetFiles && hasOverlap ? (
              <View style={[styles.warnBox, { backgroundColor: `${palette.danger}18`, borderColor: `${palette.danger}44` }]}>
                <AlertTriangle size={14} color={palette.danger} />
                <Text style={[styles.warnText, { color: palette.danger }]}>
                  Overlap warning: {preview.overlap.join(", ")} also have later edits that will be overwritten.
                </Text>
              </View>
            ) : null}
          </>
        ) : null}

        {error ? <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{error}</Text> : null}

        <View style={styles.actions}>
          <Button label="Cancel" kind="secondary" disabled={controller.busy} onPress={onClose} style={styles.flex} />
          <Button
            label={controller.busy ? "Resetting…" : "Reset chat"}
            kind="danger"
            disabled={controller.busy || loadingPreview || !controller.canMutate}
            onPress={() => void handleReset()}
            style={styles.flex}
          />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.48)" },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 10, gap: 12, maxHeight: "84%" },
  grabber: { alignSelf: "center", width: 36, height: 5, borderRadius: 3 },
  headerRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { fontSize: 17, fontWeight: "600" },
  boundaryRow: { flexDirection: "row", gap: 8 },
  boundaryChip: { flex: 1, minHeight: 36, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center", paddingHorizontal: 10 },
  boundaryText: { fontSize: 13 },
  status: { fontSize: 13, paddingVertical: 8 },
  section: { gap: 6 },
  sectionLabel: { fontSize: 11, fontWeight: "700", textTransform: "uppercase", letterSpacing: 0.5 },
  fileList: { maxHeight: 160 },
  fileGroup: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  fileRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 11, paddingVertical: 8 },
  filePath: { flex: 1, fontSize: 13 },
  stats: { flexDirection: "row", gap: 6 },
  addStat: { fontSize: 11, fontWeight: "700" },
  delStat: { fontSize: 11, fontWeight: "700" },
  toggleRow: { flexDirection: "row", alignItems: "center", gap: 10, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, padding: 11 },
  checkbox: { width: 19, height: 19, borderRadius: 5, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  toggleTitle: { fontSize: 14, fontWeight: "600" },
  toggleHint: { fontSize: 12, lineHeight: 16 },
  warnBox: { flexDirection: "row", alignItems: "flex-start", gap: 8, borderRadius: 11, borderWidth: StyleSheet.hairlineWidth, padding: 10 },
  warnText: { flex: 1, fontSize: 12, lineHeight: 17 },
  hint: { fontSize: 12, lineHeight: 17 },
  error: { fontSize: 12, lineHeight: 17 },
  actions: { flexDirection: "row", gap: 10 },
  flex: { flex: 1 },
});
