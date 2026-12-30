import { StyleSheet, Text, View } from "react-native";
import { CheckCircle2, Circle, CircleAlert, CircleX } from "lucide-react-native";
import type { ProgressStep } from "@terminalx/portable/progress";
import { Spinner } from "./Spinner";
import { useTheme } from "./theme";
import {
  summarizeTurnSteps,
  type RunningStepItem,
} from "./turn-steps";

export {
  extractStepsFromToolCall,
  extractTurnFocus,
  extractTurnSteps,
  isFocusToolName,
  isStepListToolName,
  summarizeTurnSteps,
  type RunningStepItem,
  type RunningStepStatus,
  type TurnFocusState,
  type TurnStepsState,
  type TurnStepsSummary,
} from "./turn-steps";

function StepStatusIcon({ status, active }: { status: ProgressStep["status"]; active: boolean }) {
  const { palette } = useTheme();
  if (status === "done") return <CheckCircle2 size={15} color={palette.success} />;
  if (status === "failed") return <CircleX size={15} color={palette.danger} />;
  if (status === "needs_you") return <CircleAlert size={15} color={palette.warning} />;
  if (status === "blocked") return <CircleAlert size={15} color={palette.muted} />;
  if (status === "in_progress") {
    return active ? <Spinner size={14} color={palette.accent} /> : <Circle size={15} color={palette.accent} />;
  }
  return <Circle size={15} color={palette.faint} />;
}

/** One step: an agent's own, a team's task or a run's piece. */
export function StepRow({ step, active }: { step: ProgressStep; active: boolean }) {
  const { palette } = useTheme();
  const label = step.status === "in_progress" && step.activeTitle ? step.activeTitle : step.title;
  const muted = step.status === "done" || step.status === "skipped" || step.status === "stopped";
  const failed = step.status === "failed";
  const inProgress = step.status === "in_progress";
  return (
    <View testID={`running-step-${step.status}`} style={styles.stepRow}>
      <View style={styles.stepIcon}>
        <StepStatusIcon status={step.status} active={active} />
      </View>
      <Text
        style={[
          styles.stepTitle,
          { color: failed ? palette.danger : muted ? palette.muted : palette.ink },
          inProgress && styles.stepTitleActive,
          step.status === "skipped" && styles.stepTitleSkipped,
        ]}
      >
        {label}{step.by ? <Text style={{ color: palette.muted }}>{`  ${step.by}`}</Text> : null}
      </Text>
    </View>
  );
}

/**
 * Calm bordered checklist card drawn inline inside a turn (or inside a
 * completed turn's expanded activity fold), mirroring desktop `RunningStepsBox`.
 */
export function RunningStepsBox({
  steps,
  active = true,
  label = "Steps",
}: {
  steps: readonly RunningStepItem[];
  active?: boolean;
  label?: string;
}) {
  const { palette } = useTheme();
  if (!steps.length) return null;
  const summary = summarizeTurnSteps(steps);
  return (
    <View
      testID="running-steps-box"
      accessibilityLabel="Running steps"
      style={[styles.box, { borderColor: palette.border, backgroundColor: palette.card }]}
    >
      {summary ? (
        <View testID="running-steps-header" style={[styles.boxHeader, { borderBottomColor: palette.border }]}>
          <Text style={[styles.boxTitle, { color: palette.ink }]}>{label}</Text>
          <Text testID="running-steps-progress" style={[styles.boxProgress, { color: palette.muted }]}>
            {`${summary.done}/${summary.total} done`}
          </Text>
        </View>
      ) : null}
      <View style={styles.stepList}>
        {steps.map((step, index) => (
          <StepRow key={`${index}:${step.title}`} step={step} active={active} />
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    borderCurve: "continuous",
    paddingHorizontal: 13,
    paddingVertical: 10,
    gap: 8,
  },
  boxHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingBottom: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  boxTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  boxProgress: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  stepList: {
    gap: 7,
  },
  stepRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 9,
  },
  stepIcon: {
    marginTop: 2,
    width: 16,
    alignItems: "center",
  },
  stepTitle: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  stepTitleActive: {
    fontWeight: "600",
  },
  stepTitleSkipped: {
    textDecorationLine: "line-through",
  },
});
