import { useSyncExternalStore } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { CircleAlert, ExternalLink, GitMerge, X } from "lucide-react-native";
import { pipelineAttention, type PipelineAttentionInput } from "@terminalx/portable/pipelineSummary";
import { openSafeExternalUrlWithConfirmation } from "./issue-format";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

const dismissedMobileAttentionKeys = new Set<string>();
const mobileDismissListeners = new Set<() => void>();

function subscribeMobileDismissed(listener: () => void) {
  mobileDismissListeners.add(listener);
  return () => {
    mobileDismissListeners.delete(listener);
  };
}

function notifyMobileDismissed() {
  for (const listener of mobileDismissListeners) listener();
}

export function mobilePipelineAttentionDismissKey(
  scopeKey: string,
  pipeline: PipelineAttentionInput,
): string {
  const reasonKind = typeof pipeline.reason === "string"
    ? pipeline.reason
    : pipeline.reason?.kind ?? "";
  return `${scopeKey}:${pipeline.state}:${pipeline.stage ?? ""}:${reasonKind}:${pipeline.note ?? ""}`;
}

export function dismissMobilePipelineAttention(key: string) {
  if (dismissedMobileAttentionKeys.has(key)) return;
  dismissedMobileAttentionKeys.add(key);
  notifyMobileDismissed();
}

export function resetDismissedMobilePipelineAttention() {
  if (dismissedMobileAttentionKeys.size === 0) return;
  dismissedMobileAttentionKeys.clear();
  notifyMobileDismissed();
}

export interface PipelineAttentionBannerProps {
  pipeline?: PipelineAttentionInput | null;
  /** Stable identifier (pipeline or session id) scoping banner dismissal. */
  scopeKey?: string;
  /** True when the pipeline's author tab is actively running a turn. */
  authorWorking?: boolean;
  /** Opens the full Autopilot drawer when supported by the paired host. */
  onOpenDetails?(): void;
}

/**
 * Prefer the live `summary.pipeline` pushed over `sessions.changed` over the
 * one-shot `useIssuePipeline` snapshot; fall back to the fetched snapshot only
 * when the host summary has not provided a `pipeline` field (e.g. older Macs
 * or before the session list loads).
 */
export function selectMobileAttentionPipeline(
  summaryPipeline: PipelineAttentionInput | null | undefined,
  fetchedPipeline: PipelineAttentionInput | null | undefined,
): PipelineAttentionInput | null {
  if (summaryPipeline !== undefined) return summaryPipeline;
  return fetchedPipeline ?? null;
}

/**
 * Displays why a session's Auto PR pipeline needs attention directly inside
 * the mobile chat view, matching desktop's `PipelineAttentionBanner`.
 */
export function PipelineAttentionBanner({ pipeline, scopeKey = "pipeline", authorWorking = false, onOpenDetails }: PipelineAttentionBannerProps) {
  const { palette } = useTheme();
  const attention = pipelineAttention(pipeline, { authorWorking });
  const dismissKey = pipeline ? mobilePipelineAttentionDismissKey(scopeKey, pipeline) : null;
  const dismissed = useSyncExternalStore(
    subscribeMobileDismissed,
    () => (dismissKey ? dismissedMobileAttentionKeys.has(dismissKey) : false),
    () => false,
  );
  if (!attention || dismissed) return null;

  const toneColor =
    attention.tone === "add"
      ? palette.success
      : attention.tone === "failed"
        ? palette.danger
        : palette.warning;
  const bg = paletteTint(toneColor, "1A") ?? palette.card;
  const border = paletteTint(toneColor, "52") ?? palette.border;
  const Icon = attention.tone === "add" ? GitMerge : CircleAlert;

  return (
    <View style={styles.wrap} testID="pipeline-attention-banner">
      <View
        accessibilityRole="summary"
        style={[styles.card, { backgroundColor: bg, borderColor: border }]}
      >
        <View style={styles.row}>
          <View style={styles.iconWrap}>
            <Icon size={15} color={toneColor} strokeWidth={2.2} />
          </View>
          <View style={styles.body}>
            <View style={styles.header}>
              <Text style={[styles.label, { color: palette.ink }]}>{attention.label}</Text>
              {attention.pr ? (
                <Pressable
                  accessibilityRole="link"
                  accessibilityLabel={`Open PR #${attention.pr.number}`}
                  testID="pipeline-attention-pr"
                  hitSlop={8}
                  onPress={() => openSafeExternalUrlWithConfirmation(attention.pr!.url)}
                  style={({ pressed }) => [styles.prLink, { opacity: pressed ? 0.65 : 1 }]}
                >
                  <Text style={[styles.prText, { color: palette.muted }]}>PR #{attention.pr.number}</Text>
                  <ExternalLink size={11} color={palette.muted} strokeWidth={2.1} />
                </Pressable>
              ) : null}
            </View>
            <Text style={[styles.detail, { color: palette.ink }]}>{attention.detail}</Text>
          </View>
          {onOpenDetails ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Show Autopilot details"
              testID="pipeline-attention-details"
              hitSlop={8}
              onPress={onOpenDetails}
              style={({ pressed }) => [
                styles.detailsButton,
                { borderColor: border, backgroundColor: palette.card, opacity: pressed ? 0.72 : 1 },
              ]}
            >
              <Text style={[styles.detailsText, { color: palette.ink }]}>Details</Text>
            </Pressable>
          ) : null}
          {dismissKey ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Hide notification"
              testID="pipeline-attention-dismiss"
              hitSlop={8}
              onPress={() => dismissMobilePipelineAttention(dismissKey)}
              style={({ pressed }) => [
                styles.dismissButton,
                { opacity: pressed ? 0.6 : 1 },
              ]}
            >
              <X size={14} color={palette.muted} strokeWidth={2.2} />
            </Pressable>
          ) : null}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  card: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
  },
  iconWrap: {
    marginTop: 2,
    flexShrink: 0,
  },
  body: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  label: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  prLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  prText: {
    fontFamily: MONO,
    fontSize: 11.5,
    fontWeight: "500",
  },
  detail: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  detailsButton: {
    alignSelf: "flex-start",
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 9,
    paddingVertical: 5,
    flexShrink: 0,
  },
  detailsText: {
    fontSize: 12,
    fontWeight: "600",
  },
  dismissButton: {
    alignSelf: "flex-start",
    padding: 4,
    marginTop: -2,
    marginRight: -4,
    flexShrink: 0,
  },
});
