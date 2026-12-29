/**
 * PRO-635: Reviewed-Files Progress Header (Superdesign 35.02).
 *
 * Shows `{reviewedCount} / {totalCount} reviewed` progress bar + "Hide reviewed files" toggle.
 */
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { ReviewedProgress } from "../../data/use-diff-review";
import { useTheme } from "../../ui/theme";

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
      style={styles.card}
    >
      <View style={styles.topRow}>
        <View style={styles.countGroup}>
          <Text style={[styles.countLabel, { color: palette.ink }]}>
            {allDone ? "All reviewed" : `${progress.reviewedCount} of ${progress.totalCount} reviewed`}
          </Text>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={hideReviewed ? "Show reviewed files" : "Hide reviewed files"}
          accessibilityState={{ selected: hideReviewed }}
          onPress={onToggleHideReviewed}
          hitSlop={8}
          style={styles.togglePill}
        >
          <Text style={[styles.toggleText, { color: palette.link }]}>
            {hideReviewed ? "Show reviewed files" : "Hide reviewed files"}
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
  card: { marginHorizontal: 16, marginTop: 12, gap: 8 },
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
    fontSize: 15,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  togglePill: { minHeight: 28, justifyContent: "center" },
  toggleText: {
    fontSize: 12,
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
