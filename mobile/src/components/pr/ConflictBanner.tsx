/**
 * PRO-634: Top-of-modal banner shown when unfinished merges or Git conflicts exist.
 * Offers Driver-gated "Abort merge" and "Ask agent to resolve conflicts" actions.
 */
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { AlertTriangle, RotateCcw, Sparkles } from "lucide-react-native";
import type { GitConflictsResult } from "../../data/phase2-types";
import { useTheme } from "../../ui/theme";
import { MONO_FONT } from "../CodeView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

export interface ConflictBannerProps {
  conflicts: GitConflictsResult;
  canDrive: boolean;
  busy?: boolean;
  onAbortMerge?: () => Promise<void> | void;
  onResolveWithAgent?: () => Promise<void> | void;
}

export function ConflictBanner({
  conflicts,
  canDrive,
  busy = false,
  onAbortMerge,
  onResolveWithAgent,
}: ConflictBannerProps) {
  const { palette } = useTheme();
  const [confirmAbort, setConfirmAbort] = useState(false);

  const conflictedFiles = conflicts.merge?.conflicted ?? (conflicts.conflictFile ? [conflicts.conflictFile.path] : []);
  const operation = conflicts.operation ?? "merge";
  const count = conflictedFiles.length;

  return (
    <View
      accessibilityRole="alert"
      accessibilityLabel="Git conflict banner"
      style={[
        styles.banner,
        {
          backgroundColor: tint(palette.danger, "20"),
          borderColor: tint(palette.danger, "5c"),
        },
      ]}
    >
      <View style={styles.topRow}>
        <View style={[styles.iconWrap, { backgroundColor: tint(palette.danger, "28") }]}>
          <AlertTriangle size={16} color={palette.danger} />
        </View>
        <View style={styles.copy}>
          <Text style={[styles.title, { color: palette.danger }]}>
            Unfinished {operation} · {count} conflicted {count === 1 ? "file" : "files"}
          </Text>
          <Text style={[styles.subtitle, { color: palette.ink }]}>
            {conflictedFiles.length > 0
              ? conflictedFiles.slice(0, 3).join(", ") +
                (conflictedFiles.length > 3 ? ` +${conflictedFiles.length - 3} more` : "")
              : "Resolve or abort the in-progress Git operation before pushing."}
          </Text>
        </View>
      </View>

      {canDrive ? (
        confirmAbort ? (
          <View style={[styles.confirmBox, { backgroundColor: palette.card, borderColor: palette.border }]}>
            <Text style={[styles.confirmText, { color: palette.ink }]}>
              Abort this {operation} and restore pre-merge state?
            </Text>
            <View style={styles.actionsRow}>
              <Pressable hitSlop={3}
                accessibilityRole="button"
                accessibilityLabel="Cancel abort merge"
                disabled={busy}
                onPress={() => setConfirmAbort(false)}
                style={[styles.secondaryBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
              >
                <Text style={[styles.secondaryBtnText, { color: palette.ink }]}>Cancel</Text>
              </Pressable>
              <Pressable hitSlop={3}
                accessibilityRole="button"
                accessibilityLabel="Confirm abort merge"
                disabled={busy}
                onPress={() => {
                  setConfirmAbort(false);
                  void onAbortMerge?.();
                }}
                style={[styles.dangerBtn, { backgroundColor: palette.danger, opacity: busy ? 0.6 : 1 }]}
              >
                <RotateCcw size={14} color={palette.page} />
                <Text style={styles.dangerBtnText}>Confirm abort</Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <View style={styles.actionsRow}>
            {onAbortMerge ? (
              <Pressable hitSlop={3}
                accessibilityRole="button"
                accessibilityLabel="Abort merge"
                disabled={busy}
                onPress={() => setConfirmAbort(true)}
                style={[
                  styles.secondaryBtn,
                  {
                    backgroundColor: palette.card,
                    borderColor: tint(palette.danger, "66") ?? palette.border,
                    opacity: busy ? 0.6 : 1,
                  },
                ]}
              >
                <RotateCcw size={14} color={palette.danger} />
                <Text style={[styles.secondaryBtnText, { color: palette.danger }]}>Abort merge</Text>
              </Pressable>
            ) : null}
            {onResolveWithAgent ? (
              <Pressable hitSlop={3}
                accessibilityRole="button"
                accessibilityLabel="Ask agent to resolve conflicts"
                disabled={busy}
                onPress={() => void onResolveWithAgent()}
                style={[styles.primaryBtn, { backgroundColor: palette.accent, opacity: busy ? 0.6 : 1 }]}
              >
                <Sparkles size={14} color={palette.accentInk} />
                <Text style={[styles.primaryBtnText, { color: palette.accentInk }]}>
                  Ask agent to resolve conflicts
                </Text>
              </Pressable>
            ) : null}
          </View>
        )
      ) : (
        <Text style={[styles.viewerNote, { color: palette.muted }]}>
          View-only device · Resolve or abort conflicts from a Driver device or desktop.
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    marginHorizontal: 14,
    marginTop: 10,
    marginBottom: 4,
    padding: 12,
    borderRadius: 14,
    borderWidth: 1,
    gap: 10,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  iconWrap: {
    width: 30,
    height: 30,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  title: {
    fontSize: 13,
    fontWeight: "600",
  },
  subtitle: {
    fontSize: 12,
    fontFamily: MONO_FONT,
    lineHeight: 17,
  },
  actionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  secondaryBtn: {
    minHeight: 38,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  secondaryBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
  primaryBtn: {
    flex: 1,
    minHeight: 38,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  primaryBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
  dangerBtn: {
    flex: 1,
    minHeight: 38,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  dangerBtnText: {
    color: "#ffffff",
    fontSize: 13,
    fontWeight: "600",
  },
  confirmBox: {
    padding: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  confirmText: {
    fontSize: 13,
    lineHeight: 18,
  },
  viewerNote: {
    fontSize: 12,
    lineHeight: 16,
  },
});
