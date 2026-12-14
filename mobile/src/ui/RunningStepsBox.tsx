import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { CheckCircle2, ChevronDown, ChevronRight, Circle, CircleX, ListChecks } from "lucide-react-native";
import { Spinner } from "./Spinner";
import { useTheme } from "./theme";
import {
  summarizeTurnSteps,
  type RunningStepItem,
  type RunningStepStatus,
} from "./turn-steps";

export {
  extractStepsFromToolCall,
  extractTurnFocus,
  extractTurnSteps,
  isFocusToolName,
  isStepListToolName,
  latestTurnSteps,
  summarizeTurnSteps,
  type RunningStepItem,
  type RunningStepStatus,
  type TurnFocusState,
  type TurnStepsState,
  type TurnStepsSummary,
} from "./turn-steps";

function StepStatusIcon({ status, active }: { status: RunningStepStatus; active: boolean }) {
  const { palette } = useTheme();
  if (status === "done") return <CheckCircle2 size={15} color={palette.success} />;
  if (status === "failed") return <CircleX size={15} color={palette.danger} />;
  if (status === "in_progress") {
    return active ? <Spinner size={14} color={palette.accent} /> : <Circle size={15} color={palette.accent} />;
  }
  return <Circle size={15} color={palette.faint} />;
}

function StepRow({ step, active }: { step: RunningStepItem; active: boolean }) {
  const { palette } = useTheme();
  const label = step.status === "in_progress" && step.activeTitle ? step.activeTitle : step.title;
  const muted = step.status === "done" || step.status === "skipped";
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
        {label}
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

/**
 * Collapsible tasks checklist panel pinned directly above the mobile chat
 * composer showing how many tasks are done, which one is currently working,
 * and which ones are pending.
 */
export function ComposerStepsPanel({
  turnKey,
  steps,
  active,
}: {
  turnKey: string;
  steps: readonly RunningStepItem[];
  active: boolean;
}) {
  const { palette } = useTheme();
  const summary = summarizeTurnSteps(steps);
  const currentStep = steps.find((step) => step.status === "in_progress") ?? null;
  const hasIncomplete = Boolean(summary && (summary.inProgress > 0 || summary.pending > 0));
  const [open, setOpen] = useState(() => active && hasIncomplete);
  const lastTurnKeyRef = useRef(turnKey);
  const wasAllDoneRef = useRef(Boolean(summary?.allDone));

  useEffect(() => {
    const turnChanged = lastTurnKeyRef.current !== turnKey;
    const justFinishedAll = !wasAllDoneRef.current && Boolean(summary?.allDone);
    if (turnChanged) {
      setOpen(active && hasIncomplete);
      lastTurnKeyRef.current = turnKey;
    } else if (justFinishedAll) {
      setOpen(false);
    }
    wasAllDoneRef.current = Boolean(summary?.allDone);
  }, [turnKey, active, hasIncomplete, summary?.allDone]);

  if (!summary) return null;

  const headline = currentStep
    ? (currentStep.activeTitle ?? currentStep.title)
    : summary.allDone
      ? `All ${summary.total} ${summary.total === 1 ? "task" : "tasks"} done`
      : summary.failed > 0
        ? `${summary.failed} ${summary.failed === 1 ? "task" : "tasks"} failed`
        : `${summary.pending} pending`;

  const countsParts = [`${summary.done} done`];
  if (summary.inProgress > 0) countsParts.push(`${summary.inProgress} working`);
  if (summary.pending > 0) countsParts.push(`${summary.pending} pending`);
  if (summary.failed > 0) countsParts.push(`${summary.failed} failed`);
  const countsText = countsParts.join(" · ");

  return (
    <View
      testID="composer-steps-panel"
      style={[styles.composerPanel, { borderColor: palette.border, backgroundColor: palette.card }]}
    >
      <Pressable
        testID="composer-steps-toggle"
        accessibilityRole="button"
        accessibilityLabel={`Tasks: ${summary.done} of ${summary.total} done. ${headline}`}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={styles.composerHeader}
      >
        <View style={styles.composerLeadIcon}>
          {currentStep && active ? (
            <Spinner size={14} color={palette.accent} />
          ) : summary.allDone ? (
            <CheckCircle2 size={15} color={palette.success} />
          ) : summary.failed > 0 ? (
            <CircleX size={15} color={palette.danger} />
          ) : (
            <ListChecks size={15} color={palette.muted} />
          )}
        </View>
        <View style={styles.composerHeaderText}>
          <Text numberOfLines={1} style={[styles.composerHeadline, { color: palette.ink }]}>
            {headline}
          </Text>
          <Text testID="composer-steps-counts" numberOfLines={1} style={[styles.composerCounts, { color: palette.muted }]}>
            {`${summary.done}/${summary.total} · ${countsText}`}
          </Text>
        </View>
        {open ? <ChevronDown size={15} color={palette.muted} /> : <ChevronRight size={15} color={palette.muted} />}
      </Pressable>
      {open ? (
        <ScrollView
          testID="composer-steps-list"
          nestedScrollEnabled
          style={[styles.composerList, { borderTopColor: palette.border }]}
          contentContainerStyle={styles.composerListContent}
        >
          {steps.map((step, index) => (
            <StepRow key={`${index}:${step.title}`} step={step} active={active} />
          ))}
        </ScrollView>
      ) : null}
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
  composerPanel: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    borderCurve: "continuous",
    overflow: "hidden",
    marginBottom: 4,
  },
  composerHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  composerLeadIcon: {
    width: 16,
    alignItems: "center",
  },
  composerHeaderText: {
    flex: 1,
    gap: 1,
  },
  composerHeadline: {
    fontSize: 13,
    lineHeight: 17,
    fontWeight: "600",
  },
  composerCounts: {
    fontSize: 11,
    lineHeight: 15,
    fontVariant: ["tabular-nums"],
  },
  composerList: {
    maxHeight: 176,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  composerListContent: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    gap: 7,
  },
});
