import { inTrial } from "@terminalx/portable/pipelineSummary";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  ArrowUpRight,
  Bot,
  CheckCircle2,
  GitMerge,
  GitPullRequest,
  Pause,
  Play,
  ShieldCheck,
  Sparkles,
  Square,
  X,
} from "lucide-react-native";
import type {
  IssuePipelineSettings,
  PipelineConfigureParams,
  PipelineSessionRef,
  PipelineStartParams,
  SanitizedPipeline,
} from "@mobile/data/host-api";
import {
  ISSUES_PIPELINE_FORBIDDEN_MESSAGE,
  pipelineProgressSummary,
} from "@mobile/data/use-issues-pipeline";
import { LinkedText } from "@mobile/ui/LinkedText";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";
import {
  formatRelativeTime,
  isSafeExternalUrl,
  openSafeExternalUrlWithConfirmation,
  PIPELINE_DRAWER_STAGES,
  pipelineBadgeLabel,
  pipelineStateTone,
} from "./issue-format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface IssuePipelineDrawerProps {
  visible: boolean;
  pipeline: SanitizedPipeline | null;
  settings?: IssuePipelineSettings | null;
  /** Session context when opened from a session screen (enables Start when no pipeline exists). */
  sessionId?: string;
  tabId?: string;
  /** Fallback issue identifier when no pipeline exists yet (e.g. `summary.issueRef`). */
  issueRef?: string | null;
  canMutate: boolean;
  loading?: boolean;
  busy?: boolean;
  error?: string | null;
  onClose(): void;
  onStart?(params: PipelineStartParams): Promise<unknown> | void;
  onPause?(pipelineId?: string): Promise<unknown> | void;
  onResume?(pipelineId?: string): Promise<unknown> | void;
  onCancel?(pipelineId?: string): Promise<unknown> | void;
  onConfigure?(params: PipelineConfigureParams): Promise<unknown> | void;
  onJumpToSession?(ref: PipelineSessionRef): void;
  onOpenIssue?(issue: NonNullable<SanitizedPipeline["issue"]>): void;
}

/**
 * Bottom-sheet Issue Pipeline drawer displaying 6-stage progress, reviewer session
 * jump card, per-run auto-merge confirmation toggle, and Driver Start/Pause/Resume/Cancel
 * controls (PRO-636, board 36.03).
 */
export function IssuePipelineDrawer({
  visible,
  pipeline,
  settings,
  sessionId,
  tabId,
  issueRef,
  canMutate,
  loading = false,
  busy = false,
  error,
  onClose,
  onStart,
  onPause,
  onResume,
  onCancel,
  onConfigure,
  onJumpToSession,
  onOpenIssue,
}: IssuePipelineDrawerProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [startConfirmBeforeMerge, setStartConfirmBeforeMerge] = useState(
    !(settings?.autoMerge ?? false),
  );

  useEffect(() => {
    if (!visible) setConfirmCancel(false);
  }, [visible]);

  useEffect(() => {
    if (!pipeline && settings) {
      setStartConfirmBeforeMerge(!(settings.autoMerge ?? false));
    }
  }, [pipeline, settings]);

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

  const toneSoft = paletteTint(toneColor, "24") ?? palette.raised;
  const toneBorder = paletteTint(toneColor, "55") ?? palette.border;
  const infoSoft = paletteTint(palette.info, "24") ?? palette.raised;
  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;
  const dangerSoft = paletteTint(palette.danger, "24") ?? palette.raised;
  const dangerBorder = paletteTint(palette.danger, "58") ?? palette.border;

  const badgeText = pipeline ? pipelineBadgeLabel(pipeline.state, pipeline.stopped) : "Not started";
  // In Trial nothing merges by itself, and only the person at the computer leaves it: the switch is held on.
  const trial = pipeline ? inTrial(pipeline) : settings?.trial === true;
  const confirmBeforeAutoMerge = trial || (pipeline ? !pipeline.autoMerge : startConfirmBeforeMerge);
  const checksPassed = pipeline?.checks?.checks.filter((c) => /pass|success/i.test(c.state)).length ?? 0;
  const checksTotal = pipeline?.checks?.checks.length ?? 0;
  const displayIssueId = pipeline?.issue?.identifier ?? issueRef ?? null;

  const handleToggleConfirmMerge = (nextConfirm: boolean) => {
    if (!canMutate || busy || trial) return;
    if (pipeline) {
      void onConfigure?.({
        pipelineId: pipeline.id,
        autoMerge: !nextConfirm,
      });
    } else {
      setStartConfirmBeforeMerge(nextConfirm);
    }
  };

  const handleStart = () => {
    if (!canMutate || busy || !sessionId || !tabId) return;
    void onStart?.({
      sessionId,
      tabId,
      autoMerge: !confirmBeforeAutoMerge,
    });
  };

  const handleConfirmCancel = () => {
    if (!canMutate || busy || !pipeline) return;
    setConfirmCancel(false);
    void onCancel?.(pipeline.id);
  };

  const recentEvents = pipeline?.events?.slice(-3).reverse() ?? [];

  return (
    <Modal visible={visible} transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdropWrap}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close pipeline drawer"
          onPress={onClose}
          style={styles.backdrop}
        />
        <View
          testID="issue-pipeline-drawer"
          style={[
            styles.sheet,
            {
              backgroundColor: palette.card,
              borderColor: palette.border,
              paddingBottom: Math.max(insets.bottom, 16) + 12,
            },
          ]}
        >
          <View style={[styles.grabber, { backgroundColor: palette.selected }]} />

          {/* Header */}
          <View style={styles.headerRow}>
            <View style={styles.headerLeft}>
              <View style={styles.titleLine}>
                <Text accessibilityRole="header" style={[styles.sheetTitle, { color: palette.ink }]}>
                  Autopilot
                </Text>
                <View
                  style={[
                    styles.statusBadge,
                    { backgroundColor: toneSoft, borderColor: toneBorder },
                  ]}
                >
                  <View style={[styles.statusDot, { backgroundColor: toneColor }]} />
                  <Text style={[styles.statusBadgeText, { color: toneColor }]}>{badgeText}</Text>
                </View>
              </View>

              <View style={styles.subtitleRow}>
                {displayIssueId ? (
                  pipeline?.issue && onOpenIssue ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Open issue ${pipeline.issue.identifier}`}
                      onPress={() => {
                        onClose();
                        onOpenIssue(pipeline.issue!);
                      }}
                    >
                      <Text style={[styles.monoAccent, { color: palette.accent }]}>
                        {displayIssueId}
                      </Text>
                    </Pressable>
                  ) : (
                    <Text style={[styles.monoMuted, { color: palette.muted }]}>
                      {displayIssueId}
                    </Text>
                  )
                ) : null}

                {pipeline?.pr ? (
                  <>
                    {displayIssueId ? <Text style={{ color: palette.faint }}>·</Text> : null}
                    <Pressable
                      accessibilityRole="link"
                      accessibilityLabel={`Open PR #${pipeline.pr.number}`}
                      onPress={() => openSafeExternalUrlWithConfirmation(pipeline.pr!.url)}
                    >
                      <Text style={[styles.monoAccent, { color: palette.success }]}>
                        PR #{pipeline.pr.number}
                      </Text>
                    </Pressable>
                  </>
                ) : null}

                {pipeline ? (
                  <>
                    <Text style={{ color: palette.faint }}>·</Text>
                    <Text style={[styles.subtitleMeta, { color: palette.muted }]}>
                      Round {pipeline.round}/{pipeline.maxRounds}
                    </Text>
                  </>
                ) : null}
              </View>
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close pipeline drawer"
              testID="close-pipeline-drawer"
              onPress={onClose}
              style={({ pressed }) => [
                styles.closeButton,
                { backgroundColor: palette.raised, opacity: pressed ? 0.7 : 1 },
              ]}
            >
              <X size={16} color={palette.muted} strokeWidth={2.2} />
            </Pressable>
          </View>

          <ScrollView
            showsVerticalScrollIndicator={false}
            contentContainerStyle={styles.scrollContent}
          >
            {loading && !pipeline ? (
              <View style={styles.loadingRow}>
                <ActivityIndicator color={palette.accent} />
                <Text style={[styles.loadingText, { color: palette.muted }]}>
                  Loading pipeline status…
                </Text>
              </View>
            ) : null}

            {error ? (
              <View
                accessibilityRole="alert"
                style={[
                  styles.errorBox,
                  { backgroundColor: dangerSoft, borderColor: dangerBorder },
                ]}
              >
                <Text style={[styles.errorText, { color: palette.danger }]}>{error}</Text>
              </View>
            ) : null}

            {/* 6-Stage Pipeline Stepper Rail */}
            <View
              testID="pipeline-stepper"
              style={[
                styles.stepperCard,
                { backgroundColor: palette.raised, borderColor: palette.border },
              ]}
            >
              {PIPELINE_DRAWER_STAGES.map((stage, index) => {
                const isLast = index === PIPELINE_DRAWER_STAGES.length - 1;
                const isMerged = pipeline?.state === "merged";
                const stageIndex = progress?.stageIndex ?? -1;
                const isDone = isMerged || (pipeline !== null && index < stageIndex);
                const isActive = !isMerged && pipeline !== null && index === stageIndex;

                const rightLabel = (() => {
                  if (stage.id === "pullRequest" && pipeline?.pr) {
                    return `PR #${pipeline.pr.number}`;
                  }
                  if (stage.id === "resolve" && checksTotal > 0) {
                    return `${checksPassed}/${checksTotal} checks`;
                  }
                  if (stage.id === "merge") {
                    if (isMerged) return "Merged";
                    if (pipeline?.state === "readyToMerge") return "Ready";
                    return trial ? "Trial" : confirmBeforeAutoMerge ? "Confirm on phone" : "Auto-merge";
                  }
                  if (isDone) return "Done";
                  if (isActive) {
                    if (pipeline?.stopped || pipeline?.state === "stopped") return "Paused";
                    if (pipeline?.state === "needsYou") return "Needs you";
                    if (pipeline?.state === "waiting") return "Waiting";
                    return "Active";
                  }
                  return pipeline ? "Queued" : "Pending";
                })();

                const detailNote = isActive
                  ? pipeline?.summary || pipeline?.note || pipeline?.reason || null
                  : null;

                return (
                  <View key={stage.id} style={styles.stageRow}>
                    <View style={styles.railCol}>
                      {isDone ? (
                        <CheckCircle2 size={18} color={palette.success} strokeWidth={2.2} />
                      ) : isActive ? (
                        <View
                          style={[
                            styles.activeNode,
                            {
                              backgroundColor: toneSoft,
                              borderColor: toneColor,
                            },
                          ]}
                        >
                          <View style={[styles.activeDot, { backgroundColor: toneColor }]} />
                        </View>
                      ) : (
                        <View
                          style={[
                            styles.pendingNode,
                            {
                              backgroundColor: palette.card,
                              borderColor: palette.border,
                            },
                          ]}
                        >
                          {stage.id === "merge" ? (
                            <GitMerge size={10} color={palette.faint} strokeWidth={2} />
                          ) : (
                            <View style={[styles.pendingDot, { backgroundColor: palette.faint }]} />
                          )}
                        </View>
                      )}
                      {!isLast ? (
                        <View
                          style={[
                            styles.connector,
                            {
                              backgroundColor: isDone
                                ? palette.success
                                : isActive
                                  ? toneColor
                                  : palette.border,
                            },
                          ]}
                        />
                      ) : null}
                    </View>

                    <View style={[styles.stageBody, !isLast && styles.stageBodySpaced]}>
                      <View style={styles.stageTopLine}>
                        <Text
                          style={[
                            styles.stageLabel,
                            {
                              color: isActive
                                ? toneColor
                                : isDone
                                  ? palette.ink
                                  : palette.muted,
                              fontWeight: isActive ? "700" : isDone ? "600" : "500",
                            },
                          ]}
                        >
                          {stage.label}
                        </Text>
                        <Text
                          style={[
                            styles.stageMeta,
                            {
                              color:
                                stage.id === "pullRequest" && pipeline?.pr
                                  ? palette.success
                                  : isActive
                                    ? toneColor
                                    : palette.faint,
                            },
                          ]}
                        >
                          {rightLabel}
                        </Text>
                      </View>
                      {detailNote ? (
                        <LinkedText style={[styles.stageNote, { color: palette.muted }]}>
                          {detailNote}
                        </LinkedText>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </View>

            {/* Jump-to-Reviewer Session Card */}
            {pipeline?.reviewer?.sessionId ? (
              <View
                testID="reviewer-session-card"
                style={[
                  styles.infoCard,
                  { backgroundColor: palette.card, borderColor: palette.border },
                ]}
              >
                <View style={[styles.botAvatar, { backgroundColor: infoSoft }]}>
                  <Bot size={18} color={palette.info} strokeWidth={2} />
                </View>
                <View style={styles.infoCardBody}>
                  <Text style={[styles.infoCardTitle, { color: palette.ink }]} numberOfLines={1}>
                    Reviewer Session
                  </Text>
                  <Text style={[styles.infoCardSub, { color: palette.muted }]} numberOfLines={1}>
                    {`Round ${pipeline.round} · ${pipeline.reviewer.sessionId}`}
                  </Text>
                </View>
                {onJumpToSession ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Jump to reviewer session"
                    testID="jump-reviewer-button"
                    onPress={() => {
                      onClose();
                      onJumpToSession(pipeline.reviewer!);
                    }}
                    style={({ pressed }) => [
                      styles.jumpButton,
                      { backgroundColor: accentSoft, opacity: pressed ? 0.72 : 1 },
                    ]}
                  >
                    <Text style={[styles.jumpText, { color: palette.accent }]}>Jump</Text>
                    <ArrowUpRight size={14} color={palette.accent} strokeWidth={2.2} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            {/* Author Session Jump Card when viewing from another session or issue detail */}
            {pipeline?.author?.sessionId && pipeline.author.sessionId !== sessionId && onJumpToSession ? (
              <View
                style={[
                  styles.infoCard,
                  { backgroundColor: palette.card, borderColor: palette.border },
                ]}
              >
                <View style={[styles.botAvatar, { backgroundColor: accentSoft }]}>
                  <GitPullRequest size={17} color={palette.accent} strokeWidth={2} />
                </View>
                <View style={styles.infoCardBody}>
                  <Text style={[styles.infoCardTitle, { color: palette.ink }]} numberOfLines={1}>
                    Author Session
                  </Text>
                  <Text style={[styles.infoCardSub, { color: palette.muted }]} numberOfLines={1}>
                    {pipeline.branch}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Jump to author session"
                  onPress={() => {
                    onClose();
                    onJumpToSession(pipeline.author);
                  }}
                  style={({ pressed }) => [
                    styles.jumpButton,
                    { backgroundColor: accentSoft, opacity: pressed ? 0.72 : 1 },
                  ]}
                >
                  <Text style={[styles.jumpText, { color: palette.accent }]}>Open</Text>
                  <ArrowUpRight size={14} color={palette.accent} strokeWidth={2.2} />
                </Pressable>
              </View>
            ) : null}

            {/* Per-Run Auto-Merge Confirmation Toggle */}
            <View
              style={[
                styles.toggleCard,
                { backgroundColor: palette.card, borderColor: palette.border },
              ]}
            >
              <View style={styles.toggleTextCol}>
                <View style={styles.toggleTitleRow}>
                  <ShieldCheck size={15} color={palette.accent} strokeWidth={2.1} />
                  <Text style={[styles.toggleTitle, { color: palette.ink }]}>
                    Confirm before auto-merge
                  </Text>
                </View>
                <Text style={[styles.toggleDesc, { color: palette.muted }]}>
                  {trial
                    ? `This ${pipeline ? "run" : "project"} is in Trial. Leave Trial on your computer first.`
                    : "Pause at Ready to Merge and prompt for approval on this run."}
                </Text>
              </View>
              <Switch
                accessibilityLabel="Confirm before auto-merge"
                testID="confirm-auto-merge-switch"
                value={confirmBeforeAutoMerge}
                disabled={!canMutate || busy || trial || progress?.isTerminal}
                onValueChange={handleToggleConfirmMerge}
                trackColor={{ false: palette.raised, true: palette.success }}
              />
            </View>

            {/* Recent Events */}
            {recentEvents.length > 0 ? (
              <View style={styles.eventsSection}>
                <Text style={[styles.eventsHeading, { color: palette.muted }]}>
                  RECENT ACTIVITY
                </Text>
                <View
                  style={[
                    styles.eventsCard,
                    { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  {recentEvents.map((ev, idx) => (
                    <View
                      key={`${ev.at}-${idx}`}
                      style={[
                        styles.eventRow,
                        idx > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.border,
                        },
                      ]}
                    >
                      <View style={styles.eventMeta}>
                        <Text style={[styles.eventKind, { color: palette.ink }]}>{ev.kind}</Text>
                        <Text style={[styles.eventTime, { color: palette.faint }]}>
                          {formatRelativeTime(ev.at)}
                        </Text>
                      </View>
                      <LinkedText style={[styles.eventMsg, { color: palette.muted }]}>
                        {ev.message}
                      </LinkedText>
                      {ev.url && isSafeExternalUrl(ev.url) ? (
                        <Pressable
                          accessibilityRole="link"
                          onPress={() => openSafeExternalUrlWithConfirmation(ev.url)}
                        >
                          <Text style={[styles.eventLink, { color: palette.accent }]} numberOfLines={1}>
                            {ev.url}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ))}
                </View>
              </View>
            ) : null}

            {/* Inline Cancel Confirmation */}
            {confirmCancel && pipeline ? (
              <View
                testID="pipeline-cancel-confirm"
                style={[
                  styles.cancelConfirmBox,
                  { backgroundColor: dangerSoft, borderColor: dangerBorder },
                ]}
              >
                <Text style={[styles.cancelConfirmTitle, { color: palette.danger }]}>
                  Cancel this pipeline run?
                </Text>
                <Text style={[styles.cancelConfirmDesc, { color: palette.ink }]}>
                  Autopilot stops advancing this issue. Your branch and open PR stay intact.
                </Text>
                <View style={styles.controlRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Keep pipeline running"
                    onPress={() => setConfirmCancel(false)}
                    style={({ pressed }) => [
                      styles.controlButton,
                      { backgroundColor: palette.card, opacity: pressed ? 0.72 : 1 },
                    ]}
                  >
                    <Text style={[styles.controlLabel, { color: palette.ink }]}>Keep running</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Confirm cancel pipeline"
                    testID="confirm-cancel-pipeline-button"
                    disabled={busy}
                    onPress={handleConfirmCancel}
                    style={({ pressed }) => [
                      styles.controlButton,
                      { backgroundColor: palette.danger, opacity: busy ? 0.5 : pressed ? 0.78 : 1 },
                    ]}
                  >
                    <Text style={[styles.controlLabel, { color: "#ffffff" }]}>
                      {busy ? "Cancelling…" : "Cancel run"}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            {/* Driver Controls or Viewer Notice */}
            {!canMutate ? (
              <View
                testID="pipeline-viewer-notice"
                style={[
                  styles.viewerNotice,
                  { backgroundColor: palette.raised, borderColor: palette.border },
                ]}
              >
                <Text style={[styles.viewerNoticeText, { color: palette.muted }]}>
                  {ISSUES_PIPELINE_FORBIDDEN_MESSAGE}
                </Text>
              </View>
            ) : !pipeline ? (
              sessionId && tabId && onStart ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Start Autopilot"
                  testID="start-pipeline-button"
                  disabled={busy}
                  onPress={handleStart}
                  style={({ pressed }) => [
                    styles.primaryButton,
                    {
                      backgroundColor: palette.accent,
                      opacity: busy ? 0.5 : pressed ? 0.78 : 1,
                    },
                  ]}
                >
                  <Sparkles size={17} color={palette.accentInk} strokeWidth={2} />
                  <Text style={[styles.primaryButtonText, { color: palette.accentInk }]}>
                    {busy ? "Starting pipeline…" : "Start pipeline"}
                  </Text>
                </Pressable>
              ) : null
            ) : !progress?.isTerminal ? (
              <View style={styles.controlRow}>
                {progress?.canPause && onPause ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Pause pipeline"
                    testID="pause-pipeline-button"
                    disabled={busy}
                    onPress={() => void onPause(pipeline.id)}
                    style={({ pressed }) => [
                      styles.controlButton,
                      { backgroundColor: palette.raised, opacity: busy ? 0.5 : pressed ? 0.72 : 1 },
                    ]}
                  >
                    <Pause size={16} color={palette.ink} strokeWidth={2.1} />
                    <Text style={[styles.controlLabel, { color: palette.ink }]}>Pause</Text>
                  </Pressable>
                ) : null}

                {progress?.canResume && onResume ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Resume pipeline"
                    testID="resume-pipeline-button"
                    disabled={busy}
                    onPress={() => void onResume(pipeline.id)}
                    style={({ pressed }) => [
                      styles.controlButton,
                      {
                        backgroundColor: palette.accent,
                        opacity: busy ? 0.5 : pressed ? 0.78 : 1,
                      },
                    ]}
                  >
                    <Play size={16} color={palette.accentInk} strokeWidth={2.1} />
                    <Text style={[styles.controlLabel, { color: palette.accentInk }]}>Resume</Text>
                  </Pressable>
                ) : null}

                {progress?.canCancel && onCancel ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Cancel pipeline"
                    testID="cancel-pipeline-button"
                    disabled={busy}
                    onPress={() => setConfirmCancel(true)}
                    style={({ pressed }) => [
                      styles.controlButton,
                      {
                        backgroundColor: dangerSoft,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: dangerBorder,
                        opacity: busy ? 0.5 : pressed ? 0.72 : 1,
                      },
                    ]}
                  >
                    <Square size={15} color={palette.danger} strokeWidth={2.1} />
                    <Text style={[styles.controlLabel, { color: palette.danger }]}>Cancel</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdropWrap: {
    flex: 1,
    justifyContent: "flex-end",
    backgroundColor: "rgba(0,0,0,0.48)",
  },
  backdrop: {
    flex: 1,
  },
  sheet: {
    maxHeight: "86%",
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 10,
  },
  grabber: {
    width: 38,
    height: 5,
    borderRadius: 3,
    alignSelf: "center",
    marginBottom: 12,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
    paddingBottom: 12,
  },
  headerLeft: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  titleLine: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  sheetTitle: {
    fontSize: 18,
    fontWeight: "700",
    letterSpacing: -0.3,
  },
  statusBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  subtitleRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  monoAccent: {
    fontFamily: MONO,
    fontSize: 12.5,
    fontWeight: "600",
  },
  monoMuted: {
    fontFamily: MONO,
    fontSize: 12.5,
    fontWeight: "600",
  },
  subtitleMeta: {
    fontSize: 12.5,
    fontVariant: ["tabular-nums"],
  },
  closeButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  scrollContent: {
    gap: 12,
    paddingBottom: 8,
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 10,
  },
  loadingText: {
    fontSize: 13.5,
  },
  errorBox: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
  },
  stepperCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
  },
  stageRow: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: 12,
  },
  railCol: {
    width: 20,
    alignItems: "center",
  },
  activeNode: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  activeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  pendingNode: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  pendingDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
  connector: {
    width: 2,
    flex: 1,
    minHeight: 18,
    marginVertical: 2,
    borderRadius: 1,
  },
  stageBody: {
    flex: 1,
    minWidth: 0,
  },
  stageBodySpaced: {
    paddingBottom: 12,
  },
  stageTopLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  stageLabel: {
    flex: 1,
    fontSize: 14,
    lineHeight: 19,
  },
  stageMeta: {
    fontSize: 11.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  stageNote: {
    fontSize: 12.5,
    lineHeight: 18,
    marginTop: 3,
  },
  infoCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  botAvatar: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  infoCardBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  infoCardTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  infoCardSub: {
    fontSize: 12,
    fontFamily: MONO,
  },
  jumpButton: {
    minHeight: 34,
    paddingHorizontal: 11,
    borderRadius: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  jumpText: {
    fontSize: 13,
    fontWeight: "600",
  },
  toggleCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  toggleTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  toggleTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  toggleTitle: {
    fontSize: 14,
    fontWeight: "600",
    flexShrink: 1,
  },
  toggleDesc: {
    fontSize: 12,
    lineHeight: 17,
  },
  eventsSection: {
    gap: 6,
  },
  eventsHeading: {
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.7,
    marginLeft: 2,
  },
  eventsCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  eventRow: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 3,
  },
  eventMeta: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  eventKind: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  eventTime: {
    fontSize: 11.5,
    fontVariant: ["tabular-nums"],
  },
  eventMsg: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  eventLink: {
    fontSize: 12,
    textDecorationLine: "underline",
  },
  cancelConfirmBox: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 8,
  },
  cancelConfirmTitle: {
    fontSize: 14.5,
    fontWeight: "700",
  },
  cancelConfirmDesc: {
    fontSize: 13,
    lineHeight: 18,
  },
  viewerNotice: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
  },
  viewerNoticeText: {
    fontSize: 13,
    lineHeight: 18,
  },
  primaryButton: {
    minHeight: 46,
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  primaryButtonText: {
    fontSize: 15.5,
    fontWeight: "600",
  },
  controlRow: {
    flexDirection: "row",
    gap: 10,
  },
  controlButton: {
    flex: 1,
    minHeight: 44,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
  },
  controlLabel: {
    fontSize: 15,
    fontWeight: "600",
  },
});
