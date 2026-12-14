/**
 * PRO-635: Floating Review Comments Batch Bar (Superdesign 35.01).
 *
 * Displays `Review Comments (N)` + file count + "Send all to agent" CTA.
 */
import { Pressable, StyleSheet, Text, View } from "react-native";
import { MessageSquare, Sparkles } from "lucide-react-native";
import { useTheme } from "../../ui/theme";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

export interface ReviewBatchBarProps {
  pendingCount: number;
  fileCount: number;
  canDrive: boolean;
  submitting?: boolean;
  onSendAll: () => Promise<void> | void;
}

export function ReviewBatchBar({
  pendingCount,
  fileCount,
  canDrive,
  submitting = false,
  onSendAll,
}: ReviewBatchBarProps) {
  const { palette } = useTheme();
  if (pendingCount <= 0) return null;

  return (
    <View
      accessibilityLabel="Review comments batch bar"
      style={[
        styles.bar,
        {
          backgroundColor: palette.card,
          borderColor: tint(palette.accent, "66") ?? palette.border,
        },
      ]}
    >
      <View style={styles.meta}>
        <View style={[styles.iconWrap, { backgroundColor: tint(palette.accent, "24") }]}>
          <MessageSquare size={15} color={palette.accent} />
        </View>
        <View style={styles.copy}>
          <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
            Review Comments ({pendingCount})
          </Text>
          <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
            {fileCount} {fileCount === 1 ? "file" : "files"} · synced with desktop
          </Text>
        </View>
      </View>

      {canDrive ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Send all ${pendingCount} review comments to agent`}
          disabled={submitting}
          onPress={() => void onSendAll()}
          style={[styles.ctaBtn, { backgroundColor: palette.accent, opacity: submitting ? 0.6 : 1 }]}
        >
          <Sparkles size={14} color={palette.accentInk} />
          <Text style={[styles.ctaText, { color: palette.accentInk }]}>
            {submitting ? "Sending…" : "Send all to agent"}
          </Text>
        </Pressable>
      ) : (
        <View style={[styles.viewerPill, { backgroundColor: palette.raised }]}>
          <Text style={[styles.viewerText, { color: palette.muted }]}>View only</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    marginHorizontal: 12,
    marginVertical: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 16,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  meta: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  iconWrap: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  copy: { flex: 1, minWidth: 0 },
  title: { fontSize: 13, fontWeight: "700", fontVariant: ["tabular-nums"] },
  subtitle: { fontSize: 11, marginTop: 1 },
  ctaBtn: {
    minHeight: 40,
    paddingHorizontal: 13,
    borderRadius: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  ctaText: { fontSize: 12.5, fontWeight: "700" },
  viewerPill: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 9 },
  viewerText: { fontSize: 11.5, fontWeight: "600" },
});
