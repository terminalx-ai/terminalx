/**
 * PRO-635: Reviewed-Files Progress Header (Superdesign 35.02).
 *
 * Shows `{reviewedCount} / {totalCount} reviewed` progress bar + "Hide reviewed files" toggle.
 */
import { Pressable, StyleSheet, Text, View } from "react-native";
import { CheckCircle2, Eye, EyeOff } from "lucide-react-native";
import type { ReviewedProgress } from "../../data/use-diff-review";
import { useTheme } from "../../ui/theme";
import { MONO_FONT } from "../CodeView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

export interface ReviewedFilesHeaderProps {
  progress: ReviewedProgress;
  hideReviewed: boolean;
  onToggleHideReviewed: () => void;
}

export function ReviewedFilesHeader({
  progress,
  hideReviewed,
  onToggleHideReviewed,
}: ReviewedFilesHeaderProps) {
  const { palette } = useTheme();
  if (progress.totalCount <= 0) return null;

  const allDone = progress.reviewedCount === progress.totalCount && progress.totalCount > 0;

  return (
    <View
      accessibilityLabel="Reviewed files progress"
      style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}
    >
      <View style={styles.topRow}>
        <View style={styles.countGroup}>
          <CheckCircle2 size={15} color={allDone ? palette.success : palette.accent} />
          <Text style={[styles.countLabel, { color: palette.ink }]}>
            {progress.reviewedCount} / {progress.totalCount} reviewed
          </Text>
          <Text style={[styles.percentText, { color: palette.muted }]}>({progress.percent}%)</Text>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Hide reviewed files"
          accessibilityState={{ selected: hideReviewed }}
          onPress={onToggleHideReviewed}
          style={[
            styles.togglePill,
            {
              backgroundColor: hideReviewed ? tint(palette.accent, "22") : palette.raised,
              borderColor: hideReviewed ? palette.accent : palette.border,
            },
          ]}
        >
          {hideReviewed ? (
            <EyeOff size={12} color={palette.accent} />
          ) : (
            <Eye size={12} color={palette.muted} />
          )}
          <Text style={[styles.toggleText, { color: hideReviewed ? palette.accent : palette.ink }]}>
            Hide reviewed files
          </Text>
        </Pressable>
      </View>

      <View style={[styles.track, { backgroundColor: palette.raised }]}>
        <View
          style={[
            styles.fill,
            {
              width: `${Math.min(100, Math.max(0, progress.percent))}%`,
              backgroundColor: allDone ? palette.success : palette.accent,
            },
          ]}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginHorizontal: 14,
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 13,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  countGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  countLabel: {
    fontSize: 12.5,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  percentText: {
    fontSize: 11.5,
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
  },
  togglePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  toggleText: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  track: {
    height: 5,
    borderRadius: 999,
    overflow: "hidden",
  },
  fill: {
    height: "100%",
    borderRadius: 999,
  },
});
