import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { GitCommitHorizontal, ListOrdered } from "lucide-react-native";
import { messageTime } from "@terminalx/portable/transcript";
import type { PromptMapEntry, TranscriptSearchHit } from "@mobile/data/use-transcript-tools";
import { Button, StatusDot } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

export interface PromptMapSheetProps {
  visible: boolean;
  entries: readonly PromptMapEntry[];
  searchHits?: readonly TranscriptSearchHit[];
  onClose(): void;
  onSelectTurn(entry: PromptMapEntry): void;
}

/**
 * Prompt Map navigation sheet listing every top-level user turn in the conversation
 * with status dot, checkpoint summary, and search hit count badges (PRO-631 `31.01`).
 */
export function PromptMapSheet({
  visible,
  entries,
  searchHits = [],
  onClose,
  onSelectTurn,
}: PromptMapSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  if (!visible) return null;

  const hitsByTurn = new Map<number, number>();
  for (const hit of searchHits) {
    hitsByTurn.set(hit.turnIndex, (hitsByTurn.get(hit.turnIndex) ?? 0) + 1);
  }

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close prompt map" style={styles.backdrop} onPress={onClose} />
      <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}>
        <View style={[styles.grabber, { backgroundColor: palette.border }]} />
        <View style={styles.headerRow}>
          <View style={styles.titleRow}>
            <ListOrdered size={17} color={palette.accent} />
            <Text style={[styles.title, { color: palette.ink }]}>Prompt Map</Text>
          </View>
          <Text style={[styles.countMeta, { color: palette.muted }]}>
            {entries.length} {entries.length === 1 ? "turn" : "turns"}
          </Text>
        </View>

        {entries.length === 0 ? (
          <Text style={[styles.empty, { color: palette.muted }]}>No turns in this conversation yet.</Text>
        ) : (
          <ScrollView style={styles.list}>
            <View style={[styles.group, { backgroundColor: palette.raised, borderColor: palette.border }]}>
              {entries.map((entry, idx) => {
                const time = messageTime(entry.timestamp);
                const hitCount = hitsByTurn.get(entry.number - 1) ?? 0;
                const statusColor =
                  entry.status === "running"
                    ? palette.info
                    : entry.status === "pending"
                      ? palette.warning
                      : entry.status === "error"
                        ? palette.danger
                        : palette.faint;

                return (
                  <Pressable
                    key={entry.eventId}
                    accessibilityRole="button"
                    accessibilityLabel={`Jump to turn ${entry.number}: ${entry.preview}`}
                    onPress={() => {
                      onSelectTurn(entry);
                      onClose();
                    }}
                    style={({ pressed }) => [
                      styles.row,
                      {
                        backgroundColor: pressed ? palette.selected : "transparent",
                        borderBottomColor: palette.border,
                        borderBottomWidth: idx < entries.length - 1 ? StyleSheet.hairlineWidth : 0,
                      },
                    ]}
                  >
                    <View style={styles.numCol}>
                      <Text style={[styles.turnNum, { color: palette.accent }]}>#{entry.number}</Text>
                      <StatusDot color={statusColor} />
                    </View>
                    <View style={styles.rowBody}>
                      <Text numberOfLines={2} style={[styles.preview, { color: palette.ink }]}>{entry.preview}</Text>
                      <View style={styles.metaRow}>
                        {time ? <Text style={[styles.metaText, { color: palette.faint }]}>{time.short}</Text> : null}
                        {entry.status === "running" ? <Text style={[styles.metaText, { color: palette.info }]}>Running</Text> : null}
                        {entry.status === "pending" ? <Text style={[styles.metaText, { color: palette.warning }]}>Waiting</Text> : null}
                        {entry.status === "error" ? <Text style={[styles.metaText, { color: palette.danger }]}>Error</Text> : null}
                        {entry.checkpoint ? (
                          <View style={[styles.badge, { backgroundColor: palette.card }]}>
                            <GitCommitHorizontal size={11} color={palette.muted} />
                            <Text style={[styles.badgeText, { color: palette.muted }]}>
                              cp #{entry.checkpoint.number} · {entry.checkpoint.fileCount} {entry.checkpoint.fileCount === 1 ? "file" : "files"}
                            </Text>
                          </View>
                        ) : null}
                        {hitCount > 0 ? (
                          <View style={[styles.badge, { backgroundColor: `${palette.accent}20` }]}>
                            <Text style={[styles.badgeText, { color: palette.accent }]}>
                              {hitCount} {hitCount === 1 ? "hit" : "hits"}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>
        )}

        <Button label="Done" kind="secondary" onPress={onClose} />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.48)" },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 10, gap: 12, maxHeight: "82%" },
  grabber: { alignSelf: "center", width: 36, height: 5, borderRadius: 3 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { fontSize: 17, fontWeight: "600" },
  countMeta: { fontSize: 13, fontWeight: "500" },
  empty: { fontSize: 14, textAlign: "center", paddingVertical: 18 },
  list: { maxHeight: 400 },
  group: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "flex-start", gap: 10, paddingHorizontal: 12, paddingVertical: 11 },
  numCol: { alignItems: "center", gap: 6, minWidth: 28, paddingTop: 2 },
  turnNum: { fontSize: 12, fontWeight: "700", fontVariant: ["tabular-nums"] },
  rowBody: { flex: 1, gap: 5 },
  preview: { fontSize: 14, lineHeight: 19, fontWeight: "500" },
  metaRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  metaText: { fontSize: 11, fontWeight: "500" },
  badge: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 2, borderRadius: 7 },
  badgeText: { fontSize: 11, fontWeight: "600" },
});
