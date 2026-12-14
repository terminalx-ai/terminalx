import { GitMerge, X } from "lucide-react-native";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { ChatRow } from "@mobile/data/session-list";
import { Button } from "../primitives";
import { useTheme } from "../theme";
import { paletteTint } from "./tint";

/** Minimum number of merged non-archived worktree sessions before offering batch archive. */
export const MERGED_CLEANUP_THRESHOLD = 2;

/**
 * Non-archived worktree sessions whose linked PR is merged and ready to tidy up.
 */
export function mergedCleanupCandidates(rows: readonly ChatRow[]): ChatRow[] {
  return rows.filter(
    (row) => !row.archived && row.session.kind !== "quick" && row.status.status.id === "merged",
  );
}

export interface MergedCleanupBannerProps {
  count: number;
  busy?: boolean;
  onArchiveAll(): void;
  onDismiss(): void;
}

/**
 * Compact banner shown at the top of the Sessions list for Drivers when
 * merged non-archived worktree sessions pile up.
 */
export function MergedCleanupBanner({ count, busy = false, onArchiveAll, onDismiss }: MergedCleanupBannerProps) {
  const { palette } = useTheme();
  if (count < MERGED_CLEANUP_THRESHOLD) return null;

  const bg = paletteTint(palette.success, "18") ?? palette.raised;
  const border = paletteTint(palette.success, "4d") ?? palette.border;

  return (
    <View
      testID="merged-cleanup-banner"
      style={[styles.banner, { backgroundColor: bg, borderColor: border }]}
    >
      <View style={styles.topRow}>
        <View style={[styles.iconWrap, { backgroundColor: paletteTint(palette.success, "26") ?? palette.card }]}>
          <GitMerge size={15} color={palette.success} />
        </View>
        <View style={styles.copy}>
          <Text style={[styles.title, { color: palette.ink }]}>
            {count} merged sessions ready to archive
          </Text>
          <Text style={[styles.detail, { color: palette.muted }]}>
            Keep your list tidy. Archived sessions can be restored anytime.
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss merged cleanup banner"
          hitSlop={8}
          disabled={busy}
          onPress={onDismiss}
          style={styles.dismiss}
        >
          <X size={15} color={palette.muted} />
        </Pressable>
      </View>
      <View style={styles.actions}>
        <Button
          label={busy ? "Archiving…" : `Archive ${count} merged`}
          kind="secondary"
          size="small"
          disabled={busy}
          onPress={onArchiveAll}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    marginHorizontal: 16,
    marginTop: 6,
    marginBottom: 6,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 11,
    gap: 10,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  iconWrap: {
    width: 28,
    height: 28,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1,
    flexShrink: 0,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  title: {
    fontSize: 13.5,
    fontWeight: "600",
    lineHeight: 18,
  },
  detail: {
    fontSize: 12,
    lineHeight: 16,
  },
  dismiss: {
    padding: 4,
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
  },
});
