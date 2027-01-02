import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { compactParts, progressText, type Progress } from "@terminalx/portable/progress";
import { StepRow } from "./RunningStepsBox";
import { useTheme } from "./theme";

/** Which chats' steps the reader left unfolded, for as long as the app runs. */
const unfolded = new Map<string, boolean>();

/**
 * The standing line over the message box, as on the desktop: what is done,
 * what is open and what comes next. One line; a tap unfolds the steps. With
 * nothing to say it is not there. `stateBelow`: the status line right under it
 * says Working or Done, so this one does not say it again.
 */
export function ProgressLine({ progress, chatKey, stateBelow = false, action }: { progress: Progress | null; chatKey: string; stateBelow?: boolean; /** One action at the end of the line, for what is still open. */ action?: ReactNode }) {
  const { palette } = useTheme();
  const [open, setOpen] = useState(() => unfolded.get(chatKey) ?? false);
  if (!progress) return null;
  const { steps } = progress;
  const tone = progress.tone === "working" ? palette.info : progress.tone === "attention" ? palette.warning
    : progress.tone === "done" ? palette.success : progress.tone === "failed" ? palette.danger : palette.muted;
  // A team's or a run's state is not the main agent's, which the status line gives.
  const word = !stateBelow || progress.scope || progress.next?.label === "Needs you";
  const [first, ...rest] = compactParts(progress);
  const line = (
    <Text numberOfLines={1} style={[styles.text, { color: palette.muted }]}>
      {word ? <Text style={[styles.strong, { color: tone }]}>{`${progress.word} · `}</Text> : null}
      <Text style={[styles.strong, { color: palette.ink }]}>{first}</Text>
      {rest.length ? ` · ${rest.join(" · ")}` : ""}
    </Text>
  );
  const Chevron = open ? ChevronDown : ChevronRight;
  const more = [...progress.facts, progress.unchangedSince && `Steps unchanged since ${progress.unchangedSince}`].filter(Boolean).join(" · ");
  if (!steps.length) return <View testID="progress-line" accessible accessibilityLabel={progressText(progress)} style={styles.line}>{line}</View>;
  return (
    <View testID="progress-line">
      <View style={styles.row}>
      <Pressable
        testID="progress-toggle"
        accessibilityRole="button"
        accessibilityLabel={progressText(progress)}
        accessibilityState={{ expanded: open }}
        hitSlop={6}
        onPress={() => { unfolded.set(chatKey, !open); setOpen(!open); }}
        style={[styles.line, styles.fill]}
      >
        {line}
        <Chevron size={15} color={palette.muted} />
      </Pressable>
      {action}
      </View>
      {open ? (
        <ScrollView testID="progress-steps" nestedScrollEnabled style={styles.steps} contentContainerStyle={styles.stepsContent}>
          {steps.map((step, index) => <StepRow key={`${index}:${step.title}`} step={step} active={progress.phase === "working"} />)}
          {more ? <Text style={[styles.more, { color: palette.muted }]}>{more}</Text> : null}
        </ScrollView>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 6 },
  fill: { flex: 1 },
  line: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 32, paddingHorizontal: 6 },
  text: { flex: 1, fontSize: 13, lineHeight: 18, fontVariant: ["tabular-nums"] },
  strong: { fontWeight: "600" },
  steps: { maxHeight: 200 },
  stepsContent: { paddingHorizontal: 6, paddingTop: 4, paddingBottom: 8, gap: 7 },
  more: { fontSize: 12, lineHeight: 17 },
});
