import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { ChevronDown, CircleDot, Layers, Ticket } from "lucide-react-native";
import type { SanitizedPipeline } from "@mobile/data/host-api";
import { pipelineProgressSummary } from "@mobile/data/use-issues-pipeline";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";
import { pipelineStateTone } from "./issue-format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface LinkedIssueChipProps {
  /** Linked issue reference string from `SessionSummary.issueRef`, if present. */
  issueRef?: string | null;
  /** Active or completed Issue Pipeline for this session, if any. */
  pipeline?: SanitizedPipeline | null;
  onPress(): void;
}

function resolveIdentifier(issueRef?: string | null, pipeline?: SanitizedPipeline | null): string {
  if (pipeline?.issue?.identifier) return pipeline.issue.identifier;
  const raw = (issueRef ?? "").trim();
  if (!raw) return "Pipeline";
  // Extract short identifier if issueRef is a URL like https://linear.app/.../PRO-636 or .../issues/42
  const linearMatch = raw.match(/([A-Z][A-Z0-9]+-\d+)/);
  if (linearMatch) return linearMatch[1]!;
  const ghMatch = raw.match(/\/issues\/(\d+)/);
  if (ghMatch) return `#${ghMatch[1]}`;
  return raw.slice(0, 20);
}

function ProviderGlyph({ provider, color }: { provider?: string; color: string }) {
  const lower = (provider ?? "").toLowerCase();
  if (lower === "github") return <CircleDot size={11} color={color} strokeWidth={2.2} />;
  if (lower === "linear") return <Layers size={11} color={color} strokeWidth={2.2} />;
  return <Ticket size={11} color={color} strokeWidth={2.2} />;
}

/**
 * Compact header chip rendered inside a Session screen when the session has a
 * linked issue or active Issue Pipeline (PRO-636, board 36.03).
 */
export function LinkedIssueChip({ issueRef, pipeline, onPress }: LinkedIssueChipProps) {
  const { palette } = useTheme();
  const identifier = resolveIdentifier(issueRef, pipeline);
  const title = pipeline?.issue?.title?.trim() || (pipeline ? `Branch ${pipeline.branch}` : "Linked issue");
  const progress = pipeline ? pipelineProgressSummary(pipeline) : null;
  const tone = pipeline ? pipelineStateTone(pipeline.state, pipeline.stopped) : "muted";

  const toneColor =
    tone === "success"
      ? palette.success
      : tone === "warning"
        ? palette.warning
        : tone === "info"
          ? palette.info
          : palette.muted;

  const badgeBg = paletteTint(toneColor, "26") ?? palette.raised;
  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;

  const stageSummary = progress
    ? pipeline?.state === "merged"
      ? "Merged"
      : pipeline?.stopped || pipeline?.state === "stopped"
        ? `Paused · ${progress.stageIndex + 1}/${progress.stageCount}`
        : `${progress.stageLabel} · ${progress.stageIndex + 1}/${progress.stageCount}`
    : "Issue Pipeline";

  return (
    <View style={styles.container}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Linked issue ${identifier}, ${stageSummary}. Open Issue Pipeline`}
        testID="linked-issue-chip"
        onPress={onPress}
        style={({ pressed }) => [
          styles.chip,
          {
            backgroundColor: palette.card,
            borderColor: palette.border,
            opacity: pressed ? 0.78 : 1,
          },
        ]}
      >
        <View style={styles.left}>
          <View style={[styles.idPill, { backgroundColor: accentSoft }]}>
            <ProviderGlyph provider={pipeline?.issue?.provider} color={palette.accent} />
            <Text style={[styles.idText, { color: palette.accent }]} numberOfLines={1}>
              {identifier}
            </Text>
          </View>
          <Text style={[styles.title, { color: palette.ink }]} numberOfLines={1}>
            {title}
          </Text>
        </View>

        <View style={[styles.statusPill, { backgroundColor: badgeBg }]}>
          <View style={[styles.dot, { backgroundColor: toneColor }]} />
          <Text style={[styles.statusText, { color: toneColor }]} numberOfLines={1}>
            {stageSummary}
          </Text>
          <ChevronDown size={12} color={toneColor} strokeWidth={2.2} />
        </View>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  chip: {
    minHeight: 40,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 7,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  left: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  idPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 6,
    flexShrink: 0,
  },
  idText: {
    fontFamily: MONO,
    fontSize: 11.5,
    fontWeight: "600",
  },
  title: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    fontWeight: "500",
  },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    flexShrink: 0,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusText: {
    fontSize: 11.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
});
