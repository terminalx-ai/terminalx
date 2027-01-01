import { typography } from "@mobile/ui/typography";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  Hammer,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Terminal,
  X,
} from "lucide-react-native";
import type {
  ActionRunState,
  ActionsListResult,
  DeviceScope,
  HostApi,
  SetupStatusResult,
} from "@mobile/data/host-api";
import {
  buildFixSetupScriptPrompt,
  DRIVER_REQUIRED_MESSAGE,
  HOST_ADMIN_UNAVAILABLE_MESSAGE,
} from "@mobile/data/use-artifacts-customizations";
import { Notice } from "@mobile/ui/Notice";
import { useTheme } from "@mobile/ui/theme";
import { formatRelativeTimeAgo, hostAdminTone, setupStatusMeta } from "./format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export type RunActionsSetupHostApi = Pick<
  HostApi,
  "hasHostAdmin" | "deviceScope" | "actionsList" | "actionsStates" | "actionsRun" | "setupStatus" | "setupRerun"
>;

export interface RunActionsSetupSheetProps {
  visible: boolean;
  hostApi: RunActionsSetupHostApi | null;
  sessionId: string;
  deviceScope?: DeviceScope | null;
  sessionTitle?: string;
  onSendToAgent?: (prompt: string) => void | Promise<void>;
  onClose: () => void;
}

/**
 * Self-contained bottom sheet modal for Session Run Actions & Setup script status (41.03b).
 * - Displays project Run Actions with live running indicators and Driver Run / Restart triggers.
 * - Displays worktree Setup script status, exit code, log tail, Driver Rerun button,
 *   and "Ask agent to fix" recovery CTA when failed.
 */
export function RunActionsSetupSheet({
  visible,
  hostApi,
  sessionId,
  deviceScope,
  sessionTitle,
  onSendToAgent,
  onClose,
}: RunActionsSetupSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const [supported, setSupported] = useState<boolean | null>(null);
  const [resolvedScope, setResolvedScope] = useState<DeviceScope | null>(deviceScope ?? null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionsResult, setActionsResult] = useState<ActionsListResult | null>(null);
  const [runs, setRuns] = useState<ActionRunState[]>([]);
  const [setup, setSetup] = useState<SetupStatusResult | null>(null);

  const genRef = useRef(0);

  useEffect(() => {
    if (deviceScope !== undefined) {
      setResolvedScope(deviceScope);
    }
  }, [deviceScope]);

  const canDrive = (deviceScope ?? resolvedScope) === "driver";

  const load = useCallback(async () => {
    const gen = ++genRef.current;
    if (!hostApi) {
      setSupported(false);
      setActionsResult(null);
      setRuns([]);
      setSetup(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [has, scopeFromHost] = await Promise.all([
        hostApi.hasHostAdmin(),
        deviceScope === undefined && typeof hostApi.deviceScope === "function"
          ? hostApi.deviceScope().catch(() => null)
          : Promise.resolve(deviceScope ?? null),
      ]);
      if (gen !== genRef.current) return;
      setSupported(has);
      if (deviceScope === undefined) {
        setResolvedScope(scopeFromHost);
      }
      if (!has) {
        setLoading(false);
        return;
      }

      const [listRes, statesRes, setupRes] = await Promise.all([
        hostApi.actionsList({ sessionId }),
        hostApi.actionsStates({ sessionId }),
        hostApi.setupStatus({ sessionId }),
      ]);
      if (gen !== genRef.current) return;
      setActionsResult(listRes);
      setRuns(statesRes.runs);
      setSetup(setupRes);
    } catch (cause) {
      if (gen === genRef.current) {
        setError(cause instanceof Error ? cause.message : "Could not load run actions and setup status.");
      }
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [deviceScope, hostApi, sessionId]);

  useEffect(() => {
    if (visible) {
      void load();
    }
  }, [load, visible]);

  const visibleActions = useMemo(
    () => (actionsResult?.actions ?? []).filter((action) => !action.hidden),
    [actionsResult],
  );

  const latestRunByAction = useMemo(() => {
    const map = new Map<string, ActionRunState>();
    for (const run of runs) {
      const prev = map.get(run.actionId);
      if (!prev) {
        map.set(run.actionId, run);
      } else if (run.state === "running" && prev.state !== "running") {
        map.set(run.actionId, run);
      } else if (Date.parse(run.started) > Date.parse(prev.started)) {
        map.set(run.actionId, run);
      }
    }
    return map;
  }, [runs]);

  const runningCount = useMemo(
    () => visibleActions.filter((action) => latestRunByAction.get(action.id)?.state === "running").length,
    [latestRunByAction, visibleActions],
  );

  const handleRunAction = async (actionId: string, restart: boolean) => {
    if (!hostApi || !canDrive) {
      setError(DRIVER_REQUIRED_MESSAGE);
      return;
    }
    setBusyKey(`action:${actionId}`);
    setError(null);
    try {
      const res = await hostApi.actionsRun({
        sessionId,
        actionId,
        ...(restart ? { restart: true } : {}),
      });
      if (!res.ok) {
        setError(res.message);
        return;
      }
      setRuns((prev) => {
        const rest = prev.filter((item) => item.runId !== res.value.run.runId);
        return [res.value.run, ...rest];
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start run action.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleRerunSetup = async () => {
    if (!hostApi || !canDrive) {
      setError(DRIVER_REQUIRED_MESSAGE);
      return;
    }
    setBusyKey("setup");
    setError(null);
    try {
      const res = await hostApi.setupRerun({ sessionId });
      if (!res.ok) {
        setError(res.message);
        return;
      }
      setSetup(res.value);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not rerun setup script.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleAskAgentToFix = async () => {
    if (!setup || !onSendToAgent || !canDrive) return;
    const prompt = buildFixSetupScriptPrompt(setup);
    setBusyKey("fix");
    setError(null);
    try {
      await onSendToAgent(prompt);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send fix request to agent.");
    } finally {
      setBusyKey(null);
    }
  };

  if (!visible) return null;

  const successColors = hostAdminTone(palette, "success");
  const dangerColors = hostAdminTone(palette, "danger");
  const setupMeta = setup ? setupStatusMeta(setup.status) : null;
  const setupColors = setupMeta ? hostAdminTone(palette, setupMeta.tone) : null;
  const subtitleParts = [
    actionsResult?.projectName || sessionTitle || null,
    canDrive ? null : "View only",
  ].filter(Boolean);

  return (
    <Modal
      visible={visible}
      transparent statusBarTranslucent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.scrim} testID="run-actions-setup-sheet">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss run actions sheet"
          style={styles.backdrop}
          onPress={onClose}
        />

        <View
          style={[
            styles.sheet,
            {
              backgroundColor: palette.card,
              borderTopColor: palette.border,
              paddingBottom: Math.max(insets.bottom, 16),
            },
          ]}
        >
          <View style={[styles.grabber, { backgroundColor: palette.border }]} />

          {/* Sheet Header */}
          <View style={styles.header}>
            <View style={styles.flex}>
              <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
                Run actions &amp; setup
              </Text>
              <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
                {subtitleParts.join(" · ")}
              </Text>
            </View>

            <Pressable hitSlop={5}
              testID="run-actions-refresh-button"
              accessibilityRole="button"
              accessibilityLabel="Refresh run actions"
              disabled={loading}
              onPress={() => void load()}
              style={[styles.iconButton, { backgroundColor: palette.raised }]}
            >
              <RefreshCw size={16} color={palette.muted} />
            </Pressable>

            <Pressable hitSlop={5}
              testID="run-actions-close-button"
              accessibilityRole="button"
              accessibilityLabel="Close run actions sheet"
              onPress={onClose}
              style={[styles.iconButton, { backgroundColor: palette.raised }]}
            >
              <X size={17} color={palette.muted} />
            </Pressable>
          </View>

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
          >
            {supported === false ? (
              <Notice tone="info" text={HOST_ADMIN_UNAVAILABLE_MESSAGE} />
            ) : null}

            {supported !== false && !canDrive ? (
              <Notice tone="warning" text={DRIVER_REQUIRED_MESSAGE} />
            ) : null}

            {error ? <Notice tone="danger" text={error} /> : null}

            {loading && !actionsResult && !setup ? (
              <View style={styles.loadingWrap}>
                <ActivityIndicator color={palette.accent} />
                <Text style={[styles.metaText, { color: palette.muted }]}>
                  Loading project actions and setup status…
                </Text>
              </View>
            ) : null}

            {/* Project Run Actions */}
            {supported !== false ? (
              <View style={styles.section}>
                <View style={styles.sectionHeader}>
                  <Text style={[styles.sectionTitle, { color: palette.ink }]}>
                    Run actions · {visibleActions.length}
                  </Text>
                  {runningCount > 0 ? (
                    <Text style={[styles.sectionCount, { color: palette.success }]}>
                      {runningCount} running
                    </Text>
                  ) : null}
                </View>

                <View
                  style={[
                    styles.groupCard,
                    { backgroundColor: palette.page, borderColor: palette.border },
                  ]}
                >
                  {visibleActions.length === 0 ? (
                    <View style={styles.emptyRow}>
                      <Text style={[styles.metaText, { color: palette.muted }]}>
                        No run actions configured for this project.
                      </Text>
                    </View>
                  ) : (
                    visibleActions.map((action, index) => {
                      const run = latestRunByAction.get(action.id);
                      const isRunning = run?.state === "running";
                      const isBusy = busyKey === `action:${action.id}`;
                      const startedAgo = run ? formatRelativeTimeAgo(run.started) : null;
                      return (
                        <View
                          key={action.id}
                          testID={`run-action-row-${action.id}`}
                          style={[
                            styles.actionRow,
                            index > 0 && {
                              borderTopWidth: StyleSheet.hairlineWidth,
                              borderTopColor: palette.border,
                            },
                          ]}
                        >
                          <View
                            style={[
                              styles.actionIconBox,
                              {
                                backgroundColor: isRunning ? successColors.bg : palette.raised,
                                borderColor: isRunning ? successColors.border : palette.border,
                              },
                            ]}
                          >
                            {isRunning ? (
                              <Radio size={17} color={successColors.fg} />
                            ) : (
                              <Hammer size={17} color={palette.muted} />
                            )}
                          </View>

                          <View style={styles.flex}>
                            <Text numberOfLines={1} style={[styles.actionName, { color: palette.ink }]}>
                              {action.name}
                            </Text>
                            {isRunning ? (
                              <View style={styles.runningRow}>
                                <View style={[styles.dot, { backgroundColor: palette.success }]} />
                                <Text numberOfLines={1} style={[styles.metaText, { color: palette.success }]}>
                                  Running{startedAgo ? ` · started ${startedAgo}` : ""}
                                </Text>
                              </View>
                            ) : (
                              <Text
                                numberOfLines={1}
                                style={[styles.commandPreview, { color: palette.muted }]}
                              >
                                {action.commandPreview}
                                {run?.state === "exited" && run.exitCode !== null
                                  ? ` · Exit ${run.exitCode}`
                                  : ""}
                              </Text>
                            )}
                          </View>

                          <Pressable hitSlop={5}
                            testID={`run-action-trigger-${action.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`${isRunning ? "Restart" : "Run"} ${action.name}`}
                            disabled={!canDrive || isBusy}
                            onPress={() => void handleRunAction(action.id, isRunning)}
                            style={({ pressed }) => [
                              styles.actionButton,
                              isRunning
                                ? {
                                    backgroundColor: dangerColors.bg,
                                    borderColor: dangerColors.border,
                                  }
                                : {
                                    backgroundColor: palette.card,
                                    borderColor: palette.border,
                                  },
                              { opacity: !canDrive || isBusy ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }] },
                            ]}
                          >
                            {isBusy ? (
                              <ActivityIndicator size="small" color={isRunning ? dangerColors.fg : palette.ink} />
                            ) : isRunning ? (
                              <RotateCcw size={13} color={dangerColors.fg} />
                            ) : (
                              <Play size={12} color={palette.ink} />
                            )}
                            <Text
                              style={[
                                styles.actionButtonText,
                                { color: isRunning ? dangerColors.fg : palette.ink },
                              ]}
                            >
                              {isRunning ? "Restart" : "Run"}
                            </Text>
                          </Pressable>
                        </View>
                      );
                    })
                  )}
                </View>
              </View>
            ) : null}

            {/* Setup script Section */}
            {supported !== false && setup && (setup.hasScript || setup.status !== "none") ? (
              <View style={styles.section} testID="setup-script-section">
                <View style={styles.sectionHeader}>
                  <Text
                    style={[
                      styles.sectionTitle,
                      { color: setup.status === "failed" ? palette.danger : palette.muted },
                    ]}
                  >
                    {setupMeta?.heading ?? "Setup script"}
                  </Text>
                  {setup.status === "failed" && setup.exitCode !== null ? (
                    <Text style={[styles.sectionCount, { color: palette.danger }]}>
                      Exit {setup.exitCode}
                    </Text>
                  ) : null}
                </View>

                <View
                  style={[
                    styles.setupCard,
                    {
                      backgroundColor: palette.page,
                      borderColor: setupColors?.border ?? palette.border,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.setupHeader,
                      { backgroundColor: setupColors?.bg ?? palette.raised },
                    ]}
                  >
                    <View style={styles.setupTitleRow}>
                      <Terminal size={15} color={setupColors?.fg ?? palette.muted} />
                      <Text numberOfLines={1} style={[styles.setupScriptName, { color: palette.ink }]}>
                        {setup.scriptPreview || "Worktree setup script"}
                      </Text>
                    </View>
                    <View
                      style={[
                        styles.setupBadge,
                        {
                          backgroundColor:
                            setup.status === "failed"
                              ? palette.danger
                              : setupColors?.fg ?? palette.muted,
                        },
                      ]}
                    >
                      <Text style={styles.setupBadgeText}>
                        {setup.status === "failed" && setup.exitCode !== null
                          ? `Exit ${setup.exitCode}`
                          : setupMeta?.badge ?? setup.status}
                      </Text>
                    </View>
                  </View>

                  {setup.logTail || setup.error ? (
                    <View
                      testID="setup-script-output"
                      style={[styles.terminalBox, { backgroundColor: palette.terminal }]}
                    >
                      {setup.logTail ? (
                        <Text selectable style={styles.terminalText}>
                          {setup.logTail}
                        </Text>
                      ) : null}
                      {setup.error ? (
                        <Text selectable style={[styles.terminalText, { color: "#f48b82" }]}>
                          {setup.error}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}

                  <View style={[styles.setupActions, { backgroundColor: palette.card }]}>
                    <Pressable
                      testID="setup-rerun-button"
                      accessibilityRole="button"
                      accessibilityLabel="Rerun setup"
                      disabled={!canDrive || !setup.canRerun || busyKey === "setup"}
                      onPress={() => void handleRerunSetup()}
                      style={({ pressed }) => [
                        styles.setupBtn,
                        {
                          backgroundColor: palette.raised,
                          borderColor: palette.border,
                          opacity:
                            !canDrive || !setup.canRerun || busyKey === "setup"
                              ? 0.45
                              : pressed
                                ? 0.75
                                : 1,
                        },
                      ]}
                    >
                      <RotateCcw size={15} color={palette.ink} />
                      <Text style={[styles.setupBtnText, { color: palette.ink }]}>
                        {busyKey === "setup" ? "Rerunning…" : "Rerun setup"}
                      </Text>
                    </Pressable>

                    {setup.status === "failed" ? (
                      <Pressable
                        testID="setup-ask-agent-fix-button"
                        accessibilityRole="button"
                        accessibilityLabel="Ask agent to fix"
                        disabled={!canDrive || !onSendToAgent || busyKey === "fix"}
                        onPress={() => void handleAskAgentToFix()}
                        style={({ pressed }) => [
                          styles.setupBtn,
                          styles.setupPrimaryBtn,
                          {
                            backgroundColor: palette.accent,
                            borderColor: palette.accent,
                            opacity:
                              !canDrive || !onSendToAgent || busyKey === "fix"
                                ? 0.45
                                : pressed
                                  ? 0.78
                                  : 1,
                          },
                        ]}
                      >
                        <Sparkles size={15} color={palette.accentInk} />
                        <Text style={[styles.setupBtnText, { color: palette.accentInk }]}>
                          Ask agent to fix
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              </View>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  scrim: {
    flex: 1,
    justifyContent: "flex-end",
    backgroundColor: "rgba(0,0,0,0.56)",
  },
  backdrop: { flex: 1 },
  sheet: {
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
    maxHeight: "84%",
    paddingTop: 10,
  },
  grabber: {
    width: 36,
    height: 5,
    borderRadius: 3,
    alignSelf: "center",
    marginBottom: 10,
  },
  header: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  title: { fontSize: 17, fontWeight: "600", letterSpacing: -0.3 },
  subtitle: { ...typography.support, marginTop: 2 },
  iconButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  scroll: { maxHeight: 540 },
  scrollContent: { paddingHorizontal: 16, paddingBottom: 12, gap: 16 },
  loadingWrap: { paddingVertical: 28, alignItems: "center", gap: 8 },
  section: { gap: 8 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 2,
  },
  sectionTitle: { ...typography.body, fontWeight: "600" },
  sectionCount: { ...typography.support, fontWeight: "600", fontVariant: ["tabular-nums"] },
  groupCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  emptyRow: { padding: 14 },
  actionRow: {
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 11,
  },
  actionIconBox: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  actionName: { ...typography.body, fontWeight: "600" },
  runningRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  commandPreview: { fontFamily: MONO, ...typography.code, marginTop: 2 },
  metaText: { ...typography.support },
  actionButton: {
    minHeight: 34,
    paddingHorizontal: 11,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  actionButtonText: { ...typography.body, fontWeight: "600" },
  setupCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  setupHeader: {
    paddingHorizontal: 13,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  setupTitleRow: { flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 },
  setupScriptName: { fontFamily: MONO, ...typography.code, fontWeight: "600", flex: 1 },
  setupBadge: {  },
  setupBadgeText: { ...typography.support, fontWeight: "600", color: "#ffffff", fontVariant: ["tabular-nums"] },
  terminalBox: { padding: 12, gap: 4 },
  terminalText: { fontFamily: MONO, ...typography.code, color: "#e6e6eb" },
  setupActions: {
    padding: 12,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  setupBtn: {
    flex: 1,
    minWidth: 130,
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  setupPrimaryBtn: { minWidth: 150 },
  setupBtnText: { ...typography.body, fontWeight: "600" },
});
