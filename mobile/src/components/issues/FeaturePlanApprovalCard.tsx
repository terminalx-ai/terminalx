import { typography } from "@mobile/ui/typography";
import { useState } from "react";
import { Platform, StyleSheet, Text, TextInput, View } from "react-native";
import {
  PLAN_NEEDS_YOU_LABEL,
  type FeaturePlanApproval,
} from "@mobile/data/plan-approval";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { StateWord } from "@mobile/ui/page";
import { Button, Card } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export type PlanActionResult = { ok: true } | { ok: false; message: string };

export interface FeaturePlanApprovalCardProps {
  plan: FeaturePlanApproval | null;
  canDrive: boolean;
  busy?: boolean;
  onApprovePlan?(): Promise<PlanActionResult> | PlanActionResult;
  onAskForChanges?(feedback: string): Promise<PlanActionResult> | PlanActionResult;
}

/**
 * Clean `NeedsYou` hairline card rendered when an issue or pipeline is in
 * `Plan needs you` (Desktop Screen 02b parity):
 * - Amber hairline frame on pure white/black surface (no box-in-box).
 * - `StateWord` heading `"Plan needs you"`.
 * - Numbered plan steps (`1`, `2`, `3`, …).
 * - `Ask for changes` (filled) followed by `Approve plan` (solid).
 */
export function FeaturePlanApprovalCard({
  plan,
  canDrive,
  busy = false,
  onApprovePlan,
  onAskForChanges,
}: FeaturePlanApprovalCardProps) {
  const { palette } = useTheme();
  const [askingChanges, setAskingChanges] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState<"approve" | "changes" | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!plan) return null;

  const warningBorder = paletteTint(palette.warning, "66") ?? palette.border;
  const anyBusy = busy || submitting !== null;

  const handleApprove = async () => {
    if (!canDrive || !onApprovePlan || anyBusy) return;
    setError(null);
    setSubmitting("approve");
    try {
      const res = await onApprovePlan();
      if (!res.ok) setError(res.message);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not approve the plan. Try again.");
    } finally {
      setSubmitting(null);
    }
  };

  const handleSubmitChanges = async () => {
    const clean = feedback.trim();
    if (!canDrive || !onAskForChanges || !clean || anyBusy) return;
    setError(null);
    setSubmitting("changes");
    try {
      const res = await onAskForChanges(clean);
      if (!res.ok) {
        setError(res.message);
        return;
      }
      setFeedback("");
      setAskingChanges(false);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not send your changes. Try again.");
    } finally {
      setSubmitting(null);
    }
  };

  const hasActions = Boolean(onApprovePlan || onAskForChanges);

  return (
    <Card
      testID="feature-plan-approval-card"
      style={[styles.card, { borderColor: warningBorder }]}
    >
      <View style={styles.header}>
        <StateWord tone="attention" testID="plan-needs-you-state">
          {PLAN_NEEDS_YOU_LABEL}
        </StateWord>
        {plan.issueIdentifier ? (
          <Text style={[styles.issueId, { color: palette.muted }]}>{plan.issueIdentifier}</Text>
        ) : null}
      </View>

      {plan.title ? (
        <Text style={[styles.title, { color: palette.ink }]}>{plan.title}</Text>
      ) : null}

      {plan.note ? (
        <Text style={[styles.note, { color: palette.muted }]}>{plan.note}</Text>
      ) : null}

      {plan.steps.length > 0 ? (
        <View testID="plan-steps-list" style={styles.steps}>
          {plan.steps.map((step) => (
            <View key={step.number} testID={`plan-step-${step.number}`} style={styles.stepRow}>
              <Text style={[styles.stepNumber, { color: palette.muted }]}>{step.number}</Text>
              <View style={styles.stepBody}>
                <Text style={[styles.stepTitle, { color: palette.ink }]}>{step.title}</Text>
                {step.detail ? (
                  <Text style={[styles.stepDetail, { color: palette.muted }]}>{step.detail}</Text>
                ) : null}
              </View>
            </View>
          ))}
        </View>
      ) : null}

      {error ? (
        <Text
          testID="plan-approval-error"
          accessibilityLiveRegion="polite"
          style={[styles.error, { color: palette.danger }]}
        >
          {error}
        </Text>
      ) : null}

      {!canDrive ? (
        <Text testID="plan-approval-readonly" style={[styles.readOnly, { color: palette.muted }]}>
          This paired device is view-only. Approve or revise this plan from a full-access device.
        </Text>
      ) : !hasActions ? (
        <Text testID="plan-approval-unavailable" style={[styles.readOnly, { color: palette.muted }]}>
          Open this session on your computer to approve or revise the plan.
        </Text>
      ) : askingChanges ? (
        <View testID="plan-changes-composer" style={styles.changesWrap}>
          <TextInput
            testID="plan-changes-input"
            accessibilityLabel="Ask for changes to the plan"
            value={feedback}
            onChangeText={(text) => {
              setFeedback(text);
              setError(null);
            }}
            placeholder="What should change in the plan…"
            placeholderTextColor={palette.faint}
            multiline
            editable={!anyBusy}
            style={[
              styles.input,
              {
                backgroundColor: palette.raised,
                borderColor: palette.border,
                color: palette.ink,
              },
            ]}
          />
          <View style={styles.actions}>
            <Button
              testID="plan-changes-cancel-btn"
              label="Cancel"
              kind="plain"
              size="small"
              disabled={anyBusy}
              onPress={() => {
                setAskingChanges(false);
                setFeedback("");
                setError(null);
              }}
            />
            <Button
              testID="plan-changes-send-btn"
              label="Send changes"
              kind="secondary"
              size="small"
              busy={submitting === "changes"}
              disabled={!feedback.trim() || (anyBusy && submitting !== "changes")}
              onPress={() => void handleSubmitChanges()}
            />
          </View>
        </View>
      ) : (
        <View style={styles.actions}>
          {onAskForChanges ? (
            <Button
              testID="plan-ask-for-changes-btn"
              label="Ask for changes"
              kind="secondary"
              size="small"
              disabled={anyBusy}
              onPress={() => {
                setError(null);
                setAskingChanges(true);
              }}
              style={styles.actionBtn}
            />
          ) : null}
          {onApprovePlan ? (
            <Button
              testID="plan-approve-btn"
              label="Approve plan"
              kind="primary"
              size="small"
              busy={submitting === "approve"}
              disabled={anyBusy && submitting !== "approve"}
              onPress={() => void handleApprove()}
              style={styles.actionBtn}
            />
          ) : null}
        </View>
      )}
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { padding: 14, gap: 10 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  issueId: { fontFamily: MONO, ...typography.code, fontWeight: "500" },
  title: { ...typography.body, fontWeight: "600" },
  note: { ...typography.support },
  steps: { gap: 8, paddingTop: 2 },
  stepRow: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  stepNumber: {
    width: 18,
    fontSize: 13,
    lineHeight: 20,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  stepBody: { flex: 1, minWidth: 0, gap: 2 },
  stepTitle: { ...typography.body, fontWeight: "500" },
  stepDetail: { ...typography.support },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: 8,
    marginTop: 2,
  },
  actionBtn: { flexShrink: 1 },
  changesWrap: { gap: 8, marginTop: 2 },
  input: {
    minHeight: 72,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    lineHeight: 20,
    textAlignVertical: "top",
  },
  readOnly: { ...typography.support },
  error: { ...typography.body },
});
