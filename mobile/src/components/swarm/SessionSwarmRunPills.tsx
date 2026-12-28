import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { ChevronRight, GitFork, Hexagon } from "lucide-react-native";
import type { HostApi, SanitizedRun, SanitizedSwarmOverview } from "@mobile/data/host-api";
import { useTheme } from "@mobile/ui/theme";
import { runStateMeta, selectPrimarySessionRun, shortRunLabel, toneColors } from "./swarm-format";

export interface SessionSwarmRunPillsProps {
  api: HostApi;
  sessionId: string;
  enabled: boolean;
  onOpenSwarm(swarmId: string): void;
  onOpenRun(runId: string): void;
}

/**
 * Compact header pills inside `mobile/app/session/[sessionId].tsx` (Superdesign 39.01):
 * renders only when `hasSwarmOrchestration` is enabled and the session has an active
 * Swarm and/or Orchestrator run. Stays live via coalesced `swarm.changed` and `runs.changed`.
 */
export function SessionSwarmRunPills({
  api,
  sessionId,
  enabled,
  onOpenSwarm,
  onOpenRun,
}: SessionSwarmRunPillsProps) {
  const { palette } = useTheme();
  const [swarm, setSwarm] = useState<SanitizedSwarmOverview | null>(null);
  const [runs, setRuns] = useState<SanitizedRun[]>([]);
  const genRef = useRef(0);

  const load = useCallback(async () => {
    const gen = ++genRef.current;
    if (!enabled) return;
    try {
      const supported = await api.hasSwarmOrchestration();
      if (!supported || gen !== genRef.current) {
        if (gen === genRef.current) {
          setSwarm(null);
          setRuns([]);
        }
        return;
      }
      const [swarmRes, runsRes] = await Promise.all([
        api.swarmOverview({ sessionId }).catch(() => ({ swarm: null })),
        api.runsList({ sessionId }).catch(() => ({ runs: [] })),
      ]);
      if (gen !== genRef.current) return;
      setSwarm(swarmRes.swarm ?? null);
      setRuns(runsRes.runs ?? []);
    } catch {
      // Quiet failure on header pill: session chat stays unaffected.
    }
  }, [api, sessionId, enabled]);

  useEffect(() => {
    if (!enabled) {
      setSwarm(null);
      setRuns([]);
      return;
    }
    void load();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, 0);
    };
    const offSwarm = typeof api.onSwarmChanged === "function" ? api.onSwarmChanged(schedule) : () => {};
    const offRuns = typeof api.onRunsChanged === "function" ? api.onRunsChanged(schedule) : () => {};
    const offFeatures = typeof api.onFeaturesChanged === "function" ? api.onFeaturesChanged(schedule) : () => {};
    return () => {
      offSwarm();
      offRuns();
      offFeatures();
      if (timer !== null) clearTimeout(timer);
    };
  }, [api, enabled, load]);

  const primaryRun = useMemo(() => selectPrimarySessionRun(runs), [runs]);

  if (!enabled || (!swarm && !primaryRun)) return null;

  const swarmWorkingCount = swarm ? swarm.memberCounts.working : 0;
  const swarmBlockedCount = swarm ? swarm.memberCounts.blocked : 0;
  const swarmLiveCount = swarm ? swarm.memberCounts.live || swarm.memberCounts.total : 0;
  const swarmActive = swarmWorkingCount > 0 || swarmBlockedCount > 0;
  // In a swarm, `waiting` means asleep/standing by on the board (matching desktop SwarmBoardView),
  // NOT an attention/warning state. Only `blocked` signals attention needed.
  const swarmNeedsAttention = swarmBlockedCount > 0;
  const swarmTone = toneColors(
    palette,
    swarmNeedsAttention ? "warning" : swarmActive ? "accent" : "muted",
  );
  const swarmDotColor = swarmNeedsAttention
    ? palette.warning
    : swarmActive
      ? palette.info
      : palette.muted;
  const swarmLabel = swarmNeedsAttention
    ? `Team · ${swarmLiveCount} live`
    : swarmWorkingCount > 0
      ? `Team · ${swarmLiveCount} live`
      : "Team · idle";

  const runMeta = primaryRun ? runStateMeta(primaryRun.state) : null;
  const runTone = runMeta ? toneColors(palette, runMeta.tone) : null;
  const runNeedsYouCount = primaryRun
    ? (primaryRun.pieces?.filter((p) => p.state === "blocked" || p.state === "stalled").length ?? 0)
    : 0;
  const runSummaryText = primaryRun && runMeta
    ? primaryRun.state === "awaitingApproval"
      ? `${shortRunLabel(primaryRun.id)} · Needs plan approval`
      : primaryRun.state === "needsYou" || runNeedsYouCount > 0
        ? `${shortRunLabel(primaryRun.id)} · ${runNeedsYouCount || 1} needs you`
        : `${shortRunLabel(primaryRun.id)} · ${runMeta.shortLabel}`
    : "";

  return (
    <View style={styles.container} testID="session-swarm-run-pills">
      {swarm ? (
        <Pressable hitSlop={5}
          testID="session-swarm-pill"
          accessibilityRole="button"
          accessibilityLabel={`Open the team ${swarm.title}, ${swarmLabel.replace("Team · ", "")}${swarmNeedsAttention ? ", attention needed" : ""}`}
          onPress={() => onOpenSwarm(swarm.swarmId)}
          style={({ pressed }) => [
            styles.pill,
            {
              backgroundColor: swarmTone.bg,
              borderColor: swarmTone.border,
              transform: [{ scale: pressed ? 0.97 : 1 }],
            },
          ]}
        >
          <View style={[styles.dot, { backgroundColor: swarmDotColor }]} />
          <Hexagon size={13} color={swarmTone.fg} strokeWidth={2.1} />
          <Text style={[styles.pillText, { color: swarmTone.fg }]} numberOfLines={1}>
            {swarmLabel}
          </Text>
          <ChevronRight size={13} color={swarmTone.fg} strokeWidth={2.2} />
        </Pressable>
      ) : null}

      {primaryRun && runTone ? (
        <Pressable hitSlop={5}
          testID="session-run-pill"
          accessibilityRole="button"
          accessibilityLabel={`Open run ${runSummaryText}`}
          onPress={() => onOpenRun(primaryRun.id)}
          style={({ pressed }) => [
            styles.pill,
            {
              backgroundColor: runTone.bg,
              borderColor: runTone.border,
              transform: [{ scale: pressed ? 0.97 : 1 }],
            },
          ]}
        >
          <GitFork size={13} color={runTone.fg} strokeWidth={2.1} />
          <Text style={[styles.pillText, { color: runTone.fg }]} numberOfLines={1}>
            {runSummaryText}
          </Text>
          <ChevronRight size={13} color={runTone.fg} strokeWidth={2.2} />
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  pill: {
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    maxWidth: "100%",
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  pillText: {
    fontSize: 13,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
    flexShrink: 1,
  },
});
