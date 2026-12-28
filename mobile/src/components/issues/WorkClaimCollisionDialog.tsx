import { Modal, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { AlertTriangle } from "lucide-react-native";
import type { WorkClaimCollision } from "@mobile/data/use-issues-pipeline";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";
import { formatIdleDuration } from "./issue-format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface WorkClaimCollisionDialogProps {
  visible: boolean;
  issueIdentifier: string;
  collision: WorkClaimCollision | null;
  branchPreview?: string;
  busy?: boolean;
  onCancel(): void;
  onConfirm(): void;
}

/**
 * Confirmation dialog shown before starting a new session on an issue already
 * claimed by a teammate (PRO-636, board 36.02).
 */
export function WorkClaimCollisionDialog({
  visible,
  issueIdentifier,
  collision,
  branchPreview,
  busy = false,
  onCancel,
  onConfirm,
}: WorkClaimCollisionDialogProps) {
  const { palette } = useTheme();
  const primaryClaim = collision?.byOthers[0] ?? null;
  const teammateNames = collision
    ? [...new Set(collision.byOthers.map((claim) => claim.personName || "A teammate"))]
    : [];
  const headline = teammateNames.length === 1
    ? `Already claimed by ${teammateNames[0]}`
    : teammateNames.length > 1
      ? `Already claimed by ${teammateNames[0]} and ${teammateNames.length - 1} others`
      : "Issue already claimed";

  const warningSoft = paletteTint(palette.warning, "26") ?? palette.raised;
  const warningBorder = paletteTint(palette.warning, "58") ?? palette.border;

  return (
    <Modal
      visible={visible}
      transparent statusBarTranslucent
      animationType="fade"
      onRequestClose={busy ? undefined : onCancel}
    >
      <View style={styles.scrim}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss collision warning"
          disabled={busy}
          onPress={onCancel}
          style={StyleSheet.absoluteFill}
        />
        <View
          accessibilityRole="alert"
          testID="work-claim-collision-dialog"
          style={[
            styles.dialog,
            {
              backgroundColor: palette.card,
              borderColor: palette.border,
            },
          ]}
        >
          <View style={styles.headerRow}>
            <View
              style={[
                styles.iconBadge,
                { backgroundColor: warningSoft, borderColor: warningBorder },
              ]}
            >
              <AlertTriangle size={18} color={palette.warning} strokeWidth={2} />
            </View>
            <Text style={[styles.title, { color: palette.ink }]}>{headline}</Text>
          </View>

          <Text style={[styles.body, { color: palette.muted }]}>
            {collision?.warning ?? `${issueIdentifier} is already claimed by another active session.`}
          </Text>

          {primaryClaim ? (
            <View
              style={[
                styles.claimDetailBox,
                { backgroundColor: palette.raised, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.claimDetailTitle, { color: palette.ink }]} numberOfLines={1}>
                {primaryClaim.title || primaryClaim.branch || primaryClaim.issue.identifier}
              </Text>
              <Text style={[styles.claimDetailMeta, { color: palette.muted }]} numberOfLines={2}>
                {[
                  primaryClaim.branch ? primaryClaim.branch : null,
                  primaryClaim.deviceLabel ? primaryClaim.deviceLabel : null,
                  formatIdleDuration(primaryClaim.idleSeconds),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
          ) : null}

          {branchPreview ? (
            <View
              style={[
                styles.previewRow,
                { backgroundColor: palette.raised, borderColor: palette.border },
              ]}
            >
              <Text
                style={[styles.branchText, { color: palette.muted }]}
                numberOfLines={1}
              >
                {branchPreview}
              </Text>
              <Text style={[styles.worktreeTag, { color: palette.ink }]}>New worktree</Text>
            </View>
          ) : null}

          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Cancel starting session"
              testID="collision-cancel-button"
              disabled={busy}
              onPress={onCancel}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  backgroundColor: palette.raised,
                  opacity: busy ? 0.5 : pressed ? 0.75 : 1,
                },
              ]}
            >
              <Text style={[styles.actionLabel, { color: palette.ink }]}>Cancel</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Start session anyway"
              testID="collision-confirm-button"
              disabled={busy}
              onPress={onConfirm}
              style={({ pressed }) => [
                styles.actionButton,
                {
                  backgroundColor: palette.accent,
                  opacity: busy ? 0.5 : pressed ? 0.78 : 1,
                },
              ]}
            >
              <Text style={[styles.actionLabel, { color: palette.accentInk }]}>
                {busy ? "Starting…" : "Start anyway"}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  scrim: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.56)",
    justifyContent: "center",
    paddingHorizontal: 20,
  },
  dialog: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 20,
    gap: 12,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  iconBadge: {
    width: 34,
    height: 34,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  title: {
    flex: 1,
    fontSize: 17,
    fontWeight: "700",
    lineHeight: 22,
  },
  body: {
    fontSize: 14,
    lineHeight: 20,
  },
  claimDetailBox: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 3,
  },
  claimDetailTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  claimDetailMeta: {
    fontSize: 12,
    fontFamily: MONO,
  },
  previewRow: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  branchText: {
    flex: 1,
    fontSize: 12,
    fontFamily: MONO,
  },
  worktreeTag: {
    fontSize: 12,
    fontWeight: "600",
    flexShrink: 0,
  },
  actions: {
    flexDirection: "row",
    gap: 8,
    paddingTop: 4,
  },
  actionButton: {
    flex: 1,
    minHeight: 44,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  actionLabel: {
    fontSize: 15,
    fontWeight: "600",
    textAlign: "center",
  },
});
