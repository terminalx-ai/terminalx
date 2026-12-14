import { useCallback, useState } from "react";
import { RefreshControl, StyleSheet, Text, View } from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ChevronLeft, FileText, RefreshCw } from "lucide-react-native";
import {
  SWARM_ORCHESTRATION_UNAVAILABLE_MESSAGE,
  useOrchestratorRunDetail,
} from "@mobile/data/use-swarm-runs";
import { useApp } from "@mobile/state/AppProvider";
import { GlassIconButton } from "@mobile/ui/glass";
import { Button, EmptyState } from "@mobile/ui/primitives";
import { BAR_TITLE_MAX_SCALE } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";
import { RunPlanApprovalView } from "@mobile/components/swarm/RunPlanApprovalView";
import { RunPieceSteeringView } from "@mobile/components/swarm/RunPieceSteeringView";
import {
  formatCap,
  formatUsd,
  runStateMeta,
  shortRunLabel,
  toneColors,
} from "@mobile/components/swarm/swarm-format";

export default function OrchestratorRunScreen() {
  const params = useLocalSearchParams<{
    runId: string;
    sessionId?: string;
    hostId?: string;
  }>();
  const router = useRouter();
  const app = useApp();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [refreshing, setRefreshing] = useState(false);

  const hostId = params.hostId ?? app.activeHost?.id;

  const detail = useOrchestratorRunDetail({
    api: app.api ?? null,
    runId: params.runId,
    sessionId: params.sessionId,
    enabled: Boolean(app.api && (params.runId || params.sessionId)),
  });

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await detail.refresh();
    } finally {
      setRefreshing(false);
    }
  }, [detail]);

  const handleOpenWorkerSession = useCallback(
    (workerSessionId: string, workerTabId?: string) => {
      router.push({
        pathname: "/session/[sessionId]",
        params: {
          sessionId: workerSessionId,
          ...(workerTabId ? { tabId: workerTabId } : {}),
          ...(hostId ? { hostId } : {}),
        },
      });
    },
    [router, hostId],
  );

  const run = detail.run;
  const stateMeta = run ? runStateMeta(run.state) : null;
  const stateTone = stateMeta ? toneColors(palette, stateMeta.tone) : null;

  const headerTitle = run
    ? `${shortRunLabel(run.id)} · ${detail.awaitingApproval ? "Plan Gate" : "Piece Steering"}`
    : shortRunLabel(params.runId || "Run");

  const summary = detail.pieceSummary;
  const budgetCap = run?.budget?.dollars ?? run?.limits?.dollars;
  const costSummary =
    run?.costUsd !== undefined && run?.costUsd !== null
      ? budgetCap && budgetCap !== "none"
        ? `${formatUsd(run.costUsd)} / ${formatCap(budgetCap)}`
        : formatUsd(run.costUsd)
      : null;

  const subtitleRight = detail.awaitingApproval
    ? run?.projectId || `${summary.total} pieces`
    : [
        `${summary.done}/${summary.total} done`,
        costSummary,
      ]
        .filter(Boolean)
        .join(" · ");

  const primaryStateLabel =
    !detail.awaitingApproval && summary.needsAttention > 0
      ? `${summary.needsAttention} needs you`
      : stateMeta?.label ?? "Orchestrator Run";

  const refreshControl = (
    <RefreshControl
      refreshing={refreshing}
      onRefresh={() => { void handleRefresh(); }}
      tintColor={palette.accent}
    />
  );

  return (
    <View style={[styles.page, { backgroundColor: palette.page }]} testID="orchestrator-run-screen">
      <Stack.Screen options={{ title: headerTitle, headerShown: false }} />

      {/* Run Sticky Header */}
      <View
        style={[
          styles.header,
          {
            paddingTop: insets.top + 6,
            backgroundColor: palette.page,
            borderBottomColor: palette.border,
          },
        ]}
      >
        <GlassIconButton
          label="Back to session"
          size={40}
          icon={<ChevronLeft size={22} color={palette.ink} strokeWidth={2.2} />}
          onPress={() => router.back()}
        />

        <View style={styles.headerTitles}>
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            maxFontSizeMultiplier={BAR_TITLE_MAX_SCALE}
            style={[styles.headerTitle, { color: palette.ink }]}
          >
            {headerTitle}
          </Text>
          <View style={styles.headerSubRow}>
            <View
              style={[
                styles.stateDot,
                {
                  backgroundColor:
                    summary.needsAttention > 0
                      ? palette.warning
                      : stateTone?.fg ?? palette.muted,
                },
              ]}
            />
            <Text
              style={[
                styles.stateText,
                {
                  color:
                    summary.needsAttention > 0
                      ? palette.warning
                      : stateTone?.fg ?? palette.muted,
                },
              ]}
              numberOfLines={1}
            >
              {primaryStateLabel}
            </Text>
            {subtitleRight ? (
              <>
                <Text style={[styles.subText, { color: palette.muted }]}>·</Text>
                <Text style={[styles.subText, { color: palette.muted }]} numberOfLines={1}>
                  {subtitleRight}
                </Text>
              </>
            ) : null}
          </View>
        </View>

        {run?.lead?.sessionId ? (
          <GlassIconButton
            testID="run-open-lead-session"
            label="View lead session"
            size={40}
            icon={<FileText size={17} color={palette.ink} strokeWidth={2} />}
            onPress={() => handleOpenWorkerSession(run.lead.sessionId, run.lead.tabId)}
          />
        ) : (
          <GlassIconButton
            testID="run-refresh-btn"
            label="Refresh run"
            size={40}
            icon={<RefreshCw size={17} color={palette.ink} strokeWidth={2} />}
            onPress={() => { void handleRefresh(); }}
          />
        )}
      </View>

      {/* Body */}
      {detail.loading && !run ? (
        <View style={styles.center}>
          <EmptyState
            busy
            title="Loading orchestrator run"
            detail="Syncing proposed plan, piece DAG, and worker status."
          />
        </View>
      ) : !detail.supported ? (
        <View style={styles.center} testID="run-unsupported-state">
          <EmptyState
            title="Orchestrator runs unavailable"
            detail={SWARM_ORCHESTRATION_UNAVAILABLE_MESSAGE}
          />
        </View>
      ) : detail.error && !run ? (
        <View style={styles.center}>
          <EmptyState title="Could not load run" detail={detail.error} />
          <Button label="Retry" onPress={() => { void detail.refresh(); }} />
        </View>
      ) : !run ? (
        <View style={styles.center}>
          <EmptyState
            title="Run not found"
            detail="This orchestrator run is no longer available on this computer."
          />
        </View>
      ) : detail.awaitingApproval ? (
        <RunPlanApprovalView
          run={run}
          pieceGraph={detail.pieceGraph}
          canDrive={detail.canDrive}
          mutating={detail.mutating}
          onApprovePlan={detail.approvePlan}
          onRejectPlan={detail.rejectPlan}
          onCancelRun={detail.cancelRun}
          refreshControl={refreshControl}
        />
      ) : (
        <RunPieceSteeringView
          run={run}
          pieceGraph={detail.pieceGraph}
          canDrive={detail.canDrive}
          mutating={detail.mutating}
          onOpenWorkerSession={handleOpenWorkerSession}
          onRetryPiece={detail.retryPiece}
          onSendBackPiece={detail.sendBackPiece}
          onTakeOverPiece={detail.takeOverPiece}
          onWidenScope={detail.widenScope}
          onMergeRun={() => detail.mergeRun()}
          refreshControl={refreshControl}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitles: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: "600",
    letterSpacing: -0.3,
  },
  headerSubRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  stateDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  stateText: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  subText: {
    fontSize: 12.5,
    fontVariant: ["tabular-nums"],
    flexShrink: 1,
  },
  center: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 20,
    gap: 12,
  },
});
