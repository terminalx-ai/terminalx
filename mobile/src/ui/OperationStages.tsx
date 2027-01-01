import { typography } from "@mobile/ui/typography";
import { StyleSheet, Text, View } from "react-native";
import { Check, X } from "lucide-react-native";
import { Card } from "./primitives";
import { Spinner } from "./Spinner";
import { useTheme } from "./theme";

type StageState = "done" | "current" | "failed" | "todo";
const SAID: Record<StageState, string> = { done: "done", current: "in progress", failed: "failed", todo: "not started" };

/**
 * An operation's stages in order (25.05): a tick on each one passed, the
 * spinner on the one under way, a cross where it stopped, and nothing yet on
 * the rest. The latest event sits under the stage it belongs to.
 */
export function OperationStages({ stages, current, status, detail, durations, testID }: {
  /** Each stage's name, in the order the operation goes through them. */
  stages: readonly string[];
  /** The stage the operation is at, by its place in `stages`. */
  current: number;
  /** `finished`: it ran through, and every stage is ticked. `failed`: it stopped at `current`. */
  status: "running" | "failed" | "finished";
  /** The latest event, or why it stopped: under the current stage. */
  detail?: string;
  /** Optional formatted per-stage durations (`hh:mm:ss`), aligned to `stages`. */
  durations?: readonly (string | null)[];
  testID?: string;
}) {
  const { palette } = useTheme();
  return <Card testID={testID} style={styles.card}>
    {stages.map((name, index) => {
      const state: StageState = status === "finished" || index < current ? "done" : index > current ? "todo" : status === "failed" ? "failed" : "current";
      const under = index === current && status !== "finished" ? detail : undefined;
      const duration = durations?.[index] ?? null;
      return <View key={index} testID={`operation-stage-${index}`} accessible accessibilityLabel={`${name}, ${SAID[state]}${under ? `: ${under}` : ""}`} style={[styles.row, under ? styles.tall : null]}>
        <View style={[styles.mark, state === "done" ? { backgroundColor: "transparent" } : state === "failed" ? { backgroundColor: `${palette.danger}29` } : state === "todo" ? { borderWidth: StyleSheet.hairlineWidth, borderColor: palette.border } : null]}>
          {state === "done" ? <Check size={13} color={palette.success} /> : state === "failed" ? <X size={13} color={palette.danger} /> : state === "current" ? <Spinner size={18} color={palette.info} /> : null}
        </View>
        <View style={styles.body}>
          <Text style={[styles.name, { color: state === "todo" ? palette.muted : palette.ink }, state === "current" || state === "failed" ? styles.strong : null]}>{name}</Text>
          {under ? <Text style={[styles.detail, { color: palette.muted }]}>{under}</Text> : null}
        </View>
        {duration ? <Text testID={`operation-stage-duration-${index}`} style={[styles.duration, { color: state === "current" ? palette.ink : palette.muted }]}>{duration}</Text> : null}
      </View>;
    })}
  </Card>;
}

const styles = StyleSheet.create({
  card: { paddingVertical: 6 },
  row: { minHeight: 46, flexDirection: "row", alignItems: "flex-start", gap: 12, paddingHorizontal: 14, paddingVertical: 8 },
  tall: { minHeight: 56 },
  mark: { width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", marginTop: 1 },
  body: { flex: 1, minWidth: 0 },
  name: { ...typography.body },
  strong: { fontWeight: "600" },
  detail: { ...typography.support, marginTop: 2 },
  duration: { ...typography.support, fontVariant: ["tabular-nums"] },
});
