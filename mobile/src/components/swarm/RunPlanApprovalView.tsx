import { typography } from "@mobile/ui/typography";
import { useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type RefreshControlProps,
} from "react-native";
import {
  AlertTriangle,
  Check,
  CornerDownRight,
  Lock,
  MessageSquareDiff,
  X,
  XCircle,
} from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type {
  RpcMutationResult,
  RunsApprovePlanResult,
  RunsCancelResult,
  RunsRejectPlanResult,
  SanitizedRun,
} from "@mobile/data/host-api";
import {
  SWARM_ORCHESTRATION_FORBIDDEN_MESSAGE,
  type PieceDependencyNode,
} from "@mobile/data/use-swarm-runs";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Button } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { formatCap, formatEstimate, shortModelName, toneColors } from "./swarm-format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface RunPlanApprovalViewProps {
  run: SanitizedRun;
  pieceGraph: readonly PieceDependencyNode[];
  canDrive: boolean;
  mutating: boolean;
  onApprovePlan(): Promise<RpcMutationResult<RunsApprovePlanResult>>;
  onRejectPlan(reason?: string): Promise<RpcMutationResult<RunsRejectPlanResult>>;
  onCancelRun(): Promise<RpcMutationResult<RunsCancelResult>>;
  refreshControl?: React.ReactElement<RefreshControlProps>;
}

/**
 * Orchestrator run Plan approval gate (Superdesign 39.03a):
 * - Plan approval gate banner + Est. cost / Budget cap / Workers KPI strip
 * - Proposed Piece DAG with disjoint file ownership slices, model tiers, and done checks
 * - Sticky Driver actions: Approve plan & start run, Request changes (with feedback), Cancel run
 */
export function RunPlanApprovalView({
  run,
  pieceGraph,
  canDrive,
  mutating,
  onApprovePlan,
  onRejectPlan,
  onCancelRun,
  refreshControl,
}: RunPlanApprovalViewProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const [actionError, setActionError] = useState<string | null>(null);
  const [changesOpen, setChangesOpen] = useState(false);
  const [changesReason, setChangesReason] = useState("");
  const [cancelOpen, setCancelOpen] = useState(false);

  const warningTone = toneColors(palette, "warning");
  const infoTone = toneColors(palette, "info");
  const dangerTone = toneColors(palette, "danger");

  const handleApprove = async () => {
    if (!canDrive || mutating) return;
    setActionError(null);
    const res = await onApprovePlan();
    if (!res.ok) setActionError(res.message);
  };

  const handleSubmitChanges = async () => {
    if (!canDrive || mutating) return;
    setActionError(null);
    const reason = changesReason.trim() || undefined;
    const res = await onRejectPlan(reason);
    if (res.ok) {
      setChangesOpen(false);
      setChangesReason("");
    } else {
      setActionError(res.message);
    }
  };

  const handleConfirmCancel = async () => {
    if (!canDrive || mutating) return;
    setActionError(null);
    const res = await onCancelRun();
    if (res.ok) {
      setCancelOpen(false);
    } else {
      setActionError(res.message);
    }
  };

  const budgetCap = run.budget?.dollars ?? run.limits?.dollars;

  return (
    <View style={styles.container} testID="run-plan-approval-view">
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        refreshControl={refreshControl}
      >
        {/* Plan approval gate Banner */}
        <View
          testID="run-plan-gate-banner"
          style={[
            styles.gateBanner,
            { backgroundColor: warningTone.bg, borderColor: warningTone.border },
          ]}
        >
          <View style={styles.gateHeader}>
            <View style={[styles.gateDot, { backgroundColor: warningTone.fg }]} />
            <Text style={[styles.gateLabel, { color: warningTone.fg }]}>Needs your approval</Text>
          </View>
          <Text accessibilityRole="header" style={[styles.gateTitle, { color: palette.ink }]}>Start this plan?</Text>
          {run.goal ? (
            <Text style={[styles.goalQuote, { color: palette.ink }]}>{run.goal}</Text>
          ) : null}
          <Text style={[styles.gateSubtitle, { color: palette.muted }]}>
            {[
              `${pieceGraph.length} ${pieceGraph.length === 1 ? "piece" : "pieces"}`,
              `about ${formatEstimate(run.estimate)}`,
              `stops at ${formatCap(budgetCap)}`,
              run.limits?.workers ? `up to ${run.limits.workers} at a time` : null,
            ].filter(Boolean).join(" · ")}
          </Text>
        </View>

        {/* Proposed Piece DAG */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: palette.ink }]}>
              The plan · {pieceGraph.length} {pieceGraph.length === 1 ? "piece" : "pieces"}
            </Text>
          </View>

          {pieceGraph.map((node) => {
            const { piece, depth, dependsOn } = node;
            const stageNum = depth + 1;
            const tierLabel = [piece.tier, shortModelName(piece.model)].filter(Boolean).join(" · ");
            const isTopTier = piece.tier === "top" || piece.tier === "large";
            const firstCmdCheck = piece.doneChecks.find((c) => c.type === "command");
            const firstReviewCheck = piece.doneChecks.find((c) => c.type === "review" || c.type === "vote");
            const checkSummary = firstCmdCheck && firstCmdCheck.type === "command"
              ? `check: ${firstCmdCheck.run}`
              : firstReviewCheck
                ? `review: ${firstReviewCheck.text}`
                : null;

            return (
              <View
                key={piece.id}
                testID={`run-plan-piece-${piece.id}`}
                style={[styles.pieceCard, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <View style={styles.pieceTop}>
                  <View style={styles.pieceTitleCol}>
                    <View style={styles.pieceTitleRow}>
                      <View style={[styles.pieceIdBadge]}>
                        <Text style={[styles.pieceIdText, { color: palette.accent }]}>
                          {piece.id}
                        </Text>
                      </View>
                      <Text style={[styles.pieceTitle, { color: palette.ink }]} numberOfLines={2}>
                        {piece.title}
                      </Text>
                    </View>

                    {dependsOn.length > 0 ? (
                      <View style={styles.depsRow}>
                        <CornerDownRight size={12} color={palette.muted} strokeWidth={2} />
                        <Text style={[styles.pieceMeta, { color: palette.muted }]}>
                          Stage {stageNum} · Depends on{" "}
                          <Text style={[styles.depsMono, { color: palette.ink }]}>
                            {dependsOn.join(", ")}
                          </Text>
                        </Text>
                      </View>
                    ) : (
                      <Text style={[styles.pieceMeta, { color: palette.muted }]}>
                        Stage {stageNum} · No dependencies
                        {piece.kind ? ` · ${piece.kind}` : ""}
                      </Text>
                    )}
                  </View>

                  <View
                    style={[
                      styles.tierPill,
                    ]}
                  >
                    <Text
                      style={[
                        styles.tierText,
                        { color: isTopTier ? infoTone.fg : palette.ink },
                      ]}
                      numberOfLines={1}
                    >
                      {tierLabel}
                    </Text>
                  </View>
                </View>

                {piece.owns.length > 0 ? (
                  <View style={styles.ownsRow}>
                    {piece.owns.map((path) => (
                      <View
                        key={path}
                        style={[
                          styles.ownChip,
                        ]}
                      >
                        <Text style={[styles.ownText, { color: palette.ink }]} numberOfLines={1}>
                          {path}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}

                {checkSummary || piece.estimate ? (
                  <View style={[styles.pieceFooter, { borderTopColor: palette.border }]}>
                    <Text style={[styles.checkText, { color: palette.muted }]} numberOfLines={1}>
                      {checkSummary ?? "Verified by plan gates"}
                    </Text>
                    {piece.estimate ? (
                      <Text style={[styles.estText, { color: palette.muted }]}>
                        {formatEstimate(piece.estimate)}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      </ScrollView>

      {/* Sticky Plan Gate Actions Footer */}
      <View
        style={[
          styles.footer,
          {
            backgroundColor: palette.card,
            borderTopColor: palette.border,
            paddingBottom: Math.max(insets.bottom, 10) + 6,
          },
        ]}
      >
        {actionError ? (
          <Text accessibilityRole="alert" style={[styles.errorText, { color: palette.danger }]}>
            {actionError}
          </Text>
        ) : null}

        {!canDrive ? (
          <View style={styles.readOnlyRow} testID="run-plan-readonly-banner">
            <Lock size={14} color={palette.muted} strokeWidth={2} />
            <Text style={[styles.readOnlyText, { color: palette.muted }]}>
              {SWARM_ORCHESTRATION_FORBIDDEN_MESSAGE}
            </Text>
          </View>
        ) : (
          <>
            <Button
              testID="run-approve-plan-btn"
              label={mutating ? "Starting run…" : "Approve and start"}
              icon={(color) => <Check size={18} color={color} strokeWidth={2.4} />}
              disabled={mutating}
              onPress={() => { void handleApprove(); }}
            />
            <View style={styles.secondaryRow}>
              <Pressable hitSlop={1}
                testID="run-request-changes-btn"
                accessibilityRole="button"
                accessibilityLabel="Request changes to plan"
                disabled={mutating}
                onPress={() => {
                  setActionError(null);
                  setChangesOpen(true);
                }}
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  {
                    backgroundColor: palette.raised,
                    borderColor: palette.border,
                    opacity: mutating ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }],
                  },
                ]}
              >
                <MessageSquareDiff size={15} color={palette.ink} strokeWidth={2} />
                <Text style={[styles.secondaryBtnText, { color: palette.ink }]}>
                  Request changes
                </Text>
              </Pressable>

              <Pressable hitSlop={1}
                testID="run-cancel-plan-btn"
                accessibilityRole="button"
                accessibilityLabel="Cancel run"
                disabled={mutating}
                onPress={() => {
                  setActionError(null);
                  setCancelOpen(true);
                }}
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  {
                    backgroundColor: dangerTone.bg,
                    borderColor: dangerTone.border,
                    opacity: mutating ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }],
                  },
                ]}
              >
                <XCircle size={15} color={dangerTone.fg} strokeWidth={2} />
                <Text style={[styles.secondaryBtnText, { color: dangerTone.fg }]}>Cancel run</Text>
              </Pressable>
            </View>
          </>
        )}
      </View>

      {/* Request changes Feedback Sheet */}
      <Modal
        visible={changesOpen}
        transparent statusBarTranslucent
        animationType="slide"
        onRequestClose={() => setChangesOpen(false)}
      >
        <Pressable
          accessibilityLabel="Close request changes sheet"
          style={styles.backdrop}
          onPress={() => setChangesOpen(false)}
        />
        <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()}>
          <View
            testID="run-request-changes-sheet"
            style={[
              styles.sheet,
              { backgroundColor: palette.card, paddingBottom: Math.max(insets.bottom, 16) + 8 },
            ]}
          >
            <View style={[styles.grabber, { backgroundColor: palette.border }]} />
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: palette.ink }]}>Request plan changes</Text>
              <Pressable hitSlop={7}
                accessibilityRole="button"
                accessibilityLabel="Close"
                onPress={() => setChangesOpen(false)}
                style={[styles.closeCircle, { backgroundColor: palette.raised }]}
              >
                <X size={15} color={palette.muted} strokeWidth={2.2} />
              </Pressable>
            </View>
            <Text style={[styles.sheetSubtitle, { color: palette.muted }]}>
              Tell the main agent what to adjust in the pieces, file slices, or model tiers.
            </Text>
            <TextInput
              testID="run-request-changes-input"
              accessibilityLabel="Plan feedback"
              value={changesReason}
              onChangeText={setChangesReason}
              multiline
              placeholder="e.g. Split mobile hooks and cloud API into separate pieces…"
              placeholderTextColor={palette.faint}
              style={[
                styles.multilineInput,
                { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
              ]}
            />
            <Button
              testID="run-request-changes-submit"
              label={mutating ? "Sending…" : "Send feedback & revise"}
              disabled={mutating}
              onPress={() => { void handleSubmitChanges(); }}
            />
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Cancel run Confirmation Dialog */}
      <Modal
        visible={cancelOpen}
        transparent statusBarTranslucent
        animationType="fade"
        onRequestClose={() => setCancelOpen(false)}
      >
        <View style={styles.dialogBackdrop}>
          <View
            testID="run-cancel-dialog"
            style={[
              styles.dialogCard,
              { backgroundColor: palette.card, borderColor: dangerTone.border },
            ]}
          >
            <View style={styles.dialogHeader}>
              <View style={[styles.dialogIcon, { backgroundColor: dangerTone.bg }]}>
                <AlertTriangle size={20} color={dangerTone.fg} strokeWidth={2.2} />
              </View>
              <View style={styles.dialogTextWrap}>
                <Text style={[styles.dialogTitle, { color: palette.ink }]}>Cancel this run?</Text>
                <Text style={[styles.dialogBody, { color: palette.muted }]}>
                  No agents will be started for this plan. The main session stays open.
                </Text>
              </View>
            </View>
            <View style={styles.dialogActions}>
              <Button
                label="Keep plan"
                kind="secondary"
                style={styles.flexBtn}
                onPress={() => setCancelOpen(false)}
              />
              <Button
                testID="run-cancel-confirm-btn"
                label={mutating ? "Cancelling…" : "Cancel run"}
                kind="danger"
                style={styles.flexBtn}
                disabled={mutating}
                onPress={() => { void handleConfirmCancel(); }}
              />
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  scroll: { flex: 1 },
  content: { padding: 16, gap: 14, paddingBottom: 24 },
  gateBanner: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 15,
    gap: 10,
  },
  gateHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  gateDot: { width: 6, height: 6, borderRadius: 3 },
  gateLabel: { ...typography.body, fontWeight: "500" },
  gateTitle: { fontSize: 17, lineHeight: 23, fontWeight: "600" },
  gateSubtitle: {
    fontSize: 13,
    lineHeight: 19,
  },
  goalQuote: {
    fontSize: 13,
    lineHeight: 19,
    fontWeight: "500",
  },
  section: { gap: 10 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  sectionMeta: {
    fontSize: 12,
  },
  pieceCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  pieceTop: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
  },
  pieceTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  pieceTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  pieceIdBadge: { flexShrink: 0 },
  pieceIdText: {
    fontFamily: MONO,
    fontSize: 12,
    fontWeight: "600",
  },
  pieceTitle: {
    fontSize: 15,
    fontWeight: "600",
    flexShrink: 1,
  },
  depsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  pieceMeta: {
    fontSize: 12,
  },
  depsMono: {
    fontFamily: MONO,
    fontWeight: "600",
  },
  tierPill: { flexShrink: 0,
    maxWidth: 130 },
  tierText: {
    fontSize: 12,
    fontWeight: "600",
  },
  ownsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  ownChip: {  },
  ownText: {
    fontFamily: MONO,
    fontSize: 12,
  },
  pieceFooter: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  checkText: {
    fontFamily: MONO,
    fontSize: 12,
    flex: 1,
  },
  estText: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 8,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
  },
  readOnlyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 4,
  },
  readOnlyText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  secondaryRow: {
    flexDirection: "row",
    gap: 8,
  },
  secondaryBtn: {
    flex: 1,
    minHeight: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 10,
  },
  secondaryBtnText: {
    fontSize: 15,
    fontWeight: "600",
  },
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.48)",
  },
  sheet: {
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    paddingHorizontal: 18,
    paddingTop: 10,
    gap: 12,
  },
  grabber: {
    alignSelf: "center",
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  sheetTitle: {
    fontSize: 17,
    fontWeight: "600",
  },
  sheetSubtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
  closeCircle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
  },
  multilineInput: {
    minHeight: 88,
    maxHeight: 160,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    textAlignVertical: "top",
  },
  dialogBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.56)",
    justifyContent: "center",
    padding: 20,
  },
  dialogCard: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 18,
    gap: 14,
  },
  dialogHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
  },
  dialogIcon: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  dialogTextWrap: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  dialogTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  dialogBody: {
    fontSize: 13,
    lineHeight: 19,
  },
  dialogActions: {
    flexDirection: "row",
    gap: 10,
  },
  flexBtn: {
    flex: 1,
  },
});
