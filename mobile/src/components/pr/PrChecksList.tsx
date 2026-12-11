/**
 * PRO-634: Live passing / failing / pending CI checks list.
 * Tapping any check opens CheckLogModal; failed checks highlight with a quick
 * "Ask agent to fix errors" action for Drivers.
 */
import { useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { CheckCircle2, ChevronRight, Clock, MinusCircle, Sparkles, XCircle } from "lucide-react-native";
import type { PrCheck, PrChecksSummary } from "../../data/phase2-types";
import { summarizePrChecks } from "../../data/use-pr-sync";
import { useTheme } from "../../ui/theme";
import { MONO_FONT } from "../CodeView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

export type CheckBucket = "failed" | "pending" | "passed" | "skipped";

export function classifyCheckState(state: string): CheckBucket {
  const upper = state.toUpperCase();
  if (
    upper === "FAILURE" ||
    upper === "ERROR" ||
    upper === "FAILED" ||
    upper === "TIMED_OUT" ||
    upper === "ACTION_REQUIRED" ||
    upper === "STARTUP_FAILURE"
  ) {
    return "failed";
  }
  if (upper === "SUCCESS" || upper === "PASS" || upper === "PASSED" || upper === "COMPLETED") {
    return "passed";
  }
  if (upper === "SKIPPED" || upper === "NEUTRAL" || upper === "CANCELLED" || upper === "STALE") {
    return "skipped";
  }
  return "pending";
}

const BUCKET_RANK: Record<CheckBucket, number> = {
  failed: 0,
  pending: 1,
  passed: 2,
  skipped: 3,
};

export interface PrChecksListProps {
  checks: readonly PrCheck[];
  summary?: PrChecksSummary | null;
  requiredChecks?: readonly string[] | null;
  canDrive: boolean;
  onSelectCheck: (check: PrCheck) => void;
  onAskAgentToFixAll?: () => void;
}

export function PrChecksList({
  checks,
  summary: explicitSummary,
  requiredChecks,
  canDrive,
  onSelectCheck,
  onAskAgentToFixAll,
}: PrChecksListProps) {
  const { palette } = useTheme();
  const summary = useMemo(
    () => explicitSummary ?? summarizePrChecks(checks),
    [explicitSummary, checks],
  );
  const requiredSet = useMemo(() => new Set(requiredChecks ?? []), [requiredChecks]);

  const sortedChecks = useMemo(
    () =>
      [...checks].sort((a, b) => {
        const rankDiff = BUCKET_RANK[classifyCheckState(a.state)] - BUCKET_RANK[classifyCheckState(b.state)];
        if (rankDiff !== 0) return rankDiff;
        return a.name.localeCompare(b.name);
      }),
    [checks],
  );

  if (checks.length === 0) {
    return (
      <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}>
        <Text style={[styles.eyebrow, { color: palette.muted }]}>CI CHECKS</Text>
        <Text style={[styles.emptyText, { color: palette.muted }]}>No CI checks reported yet.</Text>
      </View>
    );
  }

  return (
    <View
      accessibilityLabel="CI checks list"
      style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}
    >
      <View style={[styles.headerRow, { borderBottomColor: palette.border }]}>
        <Text style={[styles.eyebrow, { color: palette.muted }]}>CI CHECKS</Text>
        <View style={styles.summaryPills}>
          {summary.failed > 0 ? (
            <View style={[styles.pill, { backgroundColor: tint(palette.danger, "24") }]}>
              <Text style={[styles.pillText, { color: palette.danger }]}>{summary.failed} failed</Text>
            </View>
          ) : null}
          {summary.pending > 0 ? (
            <View style={[styles.pill, { backgroundColor: tint(palette.warning, "24") }]}>
              <Text style={[styles.pillText, { color: palette.warning }]}>{summary.pending} pending</Text>
            </View>
          ) : null}
          {summary.passed > 0 ? (
            <View style={[styles.pill, { backgroundColor: tint(palette.success, "24") }]}>
              <Text style={[styles.pillText, { color: palette.success }]}>{summary.passed} passed</Text>
            </View>
          ) : null}
        </View>
      </View>

      {sortedChecks.map((check, idx) => {
        const bucket = classifyCheckState(check.state);
        const isRequired = requiredSet.has(check.name);
        const color =
          bucket === "failed"
            ? palette.danger
            : bucket === "passed"
              ? palette.success
              : bucket === "pending"
                ? palette.warning
                : palette.muted;

        return (
          <Pressable
            key={`${check.name}:${check.url ?? idx}`}
            accessibilityRole="button"
            accessibilityLabel={`Inspect check log for ${check.name} (${check.state})`}
            onPress={() => onSelectCheck(check)}
            style={[
              styles.row,
              bucket === "failed" ? { backgroundColor: tint(palette.danger, "12") } : undefined,
              idx < sortedChecks.length - 1
                ? { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth }
                : undefined,
            ]}
          >
            {bucket === "failed" ? (
              <XCircle size={16} color={color} />
            ) : bucket === "passed" ? (
              <CheckCircle2 size={16} color={color} />
            ) : bucket === "pending" ? (
              <Clock size={16} color={color} />
            ) : (
              <MinusCircle size={16} color={color} />
            )}
            <View style={styles.rowMeta}>
              <View style={styles.nameLine}>
                <Text numberOfLines={1} style={[styles.checkName, { color: palette.ink }]}>
                  {check.name}
                </Text>
                {isRequired ? (
                  <View style={[styles.reqPill, { backgroundColor: palette.raised }]}>
                    <Text style={[styles.reqText, { color: palette.muted }]}>Required</Text>
                  </View>
                ) : null}
              </View>
              {check.summary ? (
                <Text numberOfLines={1} style={[styles.checkSummary, { color: palette.muted }]}>
                  {check.summary}
                </Text>
              ) : null}
            </View>
            <Text style={[styles.stateLabel, { color }]}>{check.state}</Text>
            <ChevronRight size={15} color={palette.faint} />
          </Pressable>
        );
      })}

      {summary.failed > 0 && canDrive && onAskAgentToFixAll ? (
        <View style={[styles.footerRow, { borderTopColor: palette.border }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Ask agent to fix failing checks"
            onPress={onAskAgentToFixAll}
            style={[styles.fixBtn, { backgroundColor: palette.accent }]}
          >
            <Sparkles size={14} color={palette.accentInk} />
            <Text style={[styles.fixBtnText, { color: palette.accentInk }]}>
              Ask agent to fix errors
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  eyebrow: {
    fontSize: 11.5,
    fontWeight: "700",
    letterSpacing: 0.6,
  },
  summaryPills: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
  },
  pill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  pillText: {
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  rowMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  nameLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  checkName: {
    fontSize: 13,
    fontWeight: "600",
    fontFamily: MONO_FONT,
    flexShrink: 1,
  },
  reqPill: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 5,
  },
  reqText: {
    fontSize: 10,
    fontWeight: "600",
  },
  checkSummary: {
    fontSize: 11.5,
  },
  stateLabel: {
    fontSize: 11,
    fontWeight: "600",
    textTransform: "uppercase",
  },
  footerRow: {
    padding: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  fixBtn: {
    minHeight: 40,
    borderRadius: 11,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
  },
  fixBtnText: {
    fontSize: 13.5,
    fontWeight: "600",
  },
  emptyText: {
    fontSize: 12.5,
    paddingHorizontal: 14,
    paddingBottom: 14,
  },
});
