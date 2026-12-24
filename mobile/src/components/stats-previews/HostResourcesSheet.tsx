import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  AlertTriangle,
  Cpu,
  HardDrive,
  RefreshCw,
  ShieldAlert,
  Square,
  Terminal,
  X,
} from "lucide-react-native";
import type {
  DeviceScope,
  HostApi,
  HostProcessKind,
  HostTrackedProcess,
  RpcMutationResult,
  StatusKillProcessResult,
  StatusResourcesResult,
} from "@mobile/data/host-api";
import {
  KILL_PROCESS_FORBIDDEN_MESSAGE,
  STATS_RESOURCES_UNAVAILABLE_MESSAGE,
} from "@mobile/data/use-stats-previews";
import { Button, Card, EmptyState } from "@mobile/ui/primitives";
import { Spinner } from "@mobile/ui/Spinner";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";

export type HostResourcesApi = Pick<
  HostApi,
  "hasStatsResources" | "deviceScope" | "statusResources" | "statusKillProcess"
>;

export interface HostResourcesSheetProps {
  visible: boolean;
  api: HostResourcesApi | null;
  hostName: string;
  onClose(): void;
  /** Optional externally managed snapshot (e.g. from StatsScreen) to avoid duplicate RPCs. */
  resources?: StatusResourcesResult | null;
  canDrive?: boolean;
  loading?: boolean;
  error?: string | null;
  killingProcessId?: string | null;
  onRefresh?(): Promise<unknown> | void;
  onKillProcess?(
    processId: string,
    confirmed?: boolean,
  ): Promise<RpcMutationResult<StatusKillProcessResult>>;
}

type ProcessFilter = "all" | "agents" | "orphaned" | "shells";

/** Strips any accidental absolute path segments or raw PID strings from display labels. */
export function sanitizeProcessDisplayLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "Process";
  const withoutPid = trimmed.replace(/\bpid\s*[:=#]?\s*\d+\b/gi, "").trim();
  const base = withoutPid.includes("/") || withoutPid.includes("\\")
    ? withoutPid.split(/[/\\]/).filter(Boolean).pop() ?? "Process"
    : withoutPid;
  return base || "Process";
}

export function formatMemoryMb(mb: number | null | undefined): string {
  if (typeof mb !== "number" || !Number.isFinite(mb) || mb < 0) return "—";
  if (mb >= 1024) return `${(mb / 1024).toFixed(mb >= 10240 ? 1 : 2)} GB`;
  return `${Math.round(mb)} MB`;
}

export function formatCpuPercent(cpu: number | null | undefined): string {
  if (typeof cpu !== "number" || !Number.isFinite(cpu) || cpu < 0) return "—";
  return `${cpu >= 100 ? Math.round(cpu) : cpu.toFixed(1)}%`;
}

function kindLabel(kind: HostProcessKind): string {
  switch (kind) {
    case "agent":
      return "Agent";
    case "shell":
      return "Shell";
    case "action":
      return "Action";
    case "setup":
      return "Setup";
    case "stray":
      return "Orphaned";
  }
}

/**
 * PRO-643 Host Resources Monitor Sheet (Superdesign 43.01).
 *
 * Shows live and orphaned agent/terminal processes with CPU & RAM usage and a
 * Driver-gated Stop / Kill confirmation flow. Never displays raw OS PIDs or
 * raw host filesystem paths.
 */
export function HostResourcesSheet({
  visible,
  api,
  hostName,
  onClose,
  resources: externalResources,
  canDrive: externalCanDrive,
  loading: externalLoading,
  error: externalError,
  killingProcessId: externalKillingId,
  onRefresh: externalOnRefresh,
  onKillProcess: externalOnKillProcess,
}: HostResourcesSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const managedExternally = externalResources !== undefined || externalOnRefresh !== undefined;

  const [internalSupported, setInternalSupported] = useState<boolean | null>(null);
  const [internalScope, setInternalScope] = useState<DeviceScope | null>(null);
  const [internalLoading, setInternalLoading] = useState(false);
  const [internalError, setInternalError] = useState<string | null>(null);
  const [internalResources, setInternalResources] = useState<StatusResourcesResult | null>(null);
  const [internalKillingId, setInternalKillingId] = useState<string | null>(null);

  const [filter, setFilter] = useState<ProcessFilter>("all");
  const [confirming, setConfirming] = useState<{
    processId: string;
    message: string;
    requiresServerConfirm: boolean;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadGen = useRef(0);

  const loadInternal = useCallback(async () => {
    const gen = ++loadGen.current;
    if (!api) {
      setInternalSupported(false);
      setInternalResources(null);
      return;
    }
    setInternalLoading(true);
    setInternalError(null);
    try {
      const [has, scope] = await Promise.all([api.hasStatsResources(), api.deviceScope()]);
      if (gen !== loadGen.current) return;
      setInternalSupported(has);
      setInternalScope(scope);
      if (!has) {
        setInternalResources(null);
        return;
      }
      const next = await api.statusResources();
      if (gen !== loadGen.current) return;
      setInternalResources(next);
    } catch (cause) {
      if (gen === loadGen.current) {
        setInternalError(
          cause instanceof Error ? cause.message : "Could not load host resources.",
        );
      }
    } finally {
      if (gen === loadGen.current) setInternalLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (!visible) {
      setConfirming(null);
      setActionError(null);
      return;
    }
    if (!managedExternally) {
      void loadInternal();
    }
  }, [visible, managedExternally, loadInternal]);

  const resources = managedExternally ? (externalResources ?? null) : internalResources;
  const canDrive =
    externalCanDrive !== undefined ? externalCanDrive : internalScope === "driver";
  const loading = managedExternally ? Boolean(externalLoading) : internalLoading;
  const error = actionError ?? (managedExternally ? (externalError ?? null) : internalError);
  const killingProcessId = managedExternally
    ? (externalKillingId ?? null)
    : internalKillingId;
  const unsupported = !managedExternally && internalSupported === false;

  const handleRefresh = useCallback(async () => {
    setActionError(null);
    if (externalOnRefresh) {
      await externalOnRefresh();
    } else {
      await loadInternal();
    }
  }, [externalOnRefresh, loadInternal]);

  const executeKill = useCallback(
    async (process: HostTrackedProcess, confirmed: boolean) => {
      if (!canDrive) {
        setActionError(KILL_PROCESS_FORBIDDEN_MESSAGE);
        return;
      }
      setActionError(null);
      let result: RpcMutationResult<StatusKillProcessResult>;
      if (externalOnKillProcess) {
        result = await externalOnKillProcess(process.processId, confirmed);
      } else if (api) {
        setInternalKillingId(process.processId);
        try {
          result = await api.statusKillProcess({
            processId: process.processId,
            confirmed,
          });
          if (result.ok && result.value.killed) {
            setInternalResources((prev) =>
              prev
                ? {
                    ...prev,
                    processes: prev.processes.filter(
                      (item) => item.processId !== process.processId,
                    ),
                  }
                : prev,
            );
          }
        } catch (cause) {
          result = {
            ok: false,
            message: cause instanceof Error ? cause.message : "Could not stop process.",
          };
        } finally {
          setInternalKillingId(null);
        }
      } else {
        return;
      }

      if (!result.ok) {
        setActionError(result.message);
        return;
      }
      if (!result.value.killed && result.value.confirmation) {
        setConfirming({
          processId: process.processId,
          message: result.value.confirmation,
          requiresServerConfirm: true,
        });
        return;
      }
      setConfirming(null);
    },
    [api, canDrive, externalOnKillProcess],
  );

  const processes = resources?.processes ?? [];
  const counts = useMemo(() => {
    let agents = 0;
    let orphaned = 0;
    let shells = 0;
    for (const p of processes) {
      if (p.orphaned || p.kind === "stray") orphaned += 1;
      if (p.kind === "agent") agents += 1;
      if (p.kind === "shell" || p.kind === "action" || p.kind === "setup") shells += 1;
    }
    return { all: processes.length, agents, orphaned, shells };
  }, [processes]);

  const visibleProcesses = useMemo(() => {
    switch (filter) {
      case "agents":
        return processes.filter((p) => p.kind === "agent");
      case "orphaned":
        return processes.filter((p) => p.orphaned || p.kind === "stray");
      case "shells":
        return processes.filter(
          (p) => p.kind === "shell" || p.kind === "action" || p.kind === "setup",
        );
      default:
        return processes;
    }
  }, [processes, filter]);

  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;
  const dangerSoft = paletteTint(palette.danger, "24") ?? palette.raised;
  const warningSoft = paletteTint(palette.warning, "24") ?? palette.raised;
  const infoSoft = paletteTint(palette.info, "24") ?? palette.raised;

  const hostSummary = useMemo(() => {
    if (!resources) return hostName;
    const parts: string[] = [];
    if (resources.host.cores > 0) parts.push(`${resources.host.cores} cores`);
    if (
      resources.host.totalMemoryMb !== null &&
      resources.host.availableMemoryMb !== null
    ) {
      const used = Math.max(0, resources.host.totalMemoryMb - resources.host.availableMemoryMb);
      parts.push(
        `${formatMemoryMb(used)} / ${formatMemoryMb(resources.host.totalMemoryMb)} RAM`,
      );
    } else if (resources.totalMemoryMb !== null) {
      parts.push(`${formatMemoryMb(resources.totalMemoryMb)} tracked RAM`);
    }
    if (resources.totalCpuPercent !== null) {
      parts.push(`${formatCpuPercent(resources.totalCpuPercent)} CPU`);
    }
    return parts.length ? parts.join(" · ") : hostName;
  }, [resources, hostName]);

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View
        testID="host-resources-sheet"
        style={[
          styles.sheet,
          {
            backgroundColor: palette.page,
            paddingTop: (Platform.OS === "android" ? insets.top : 0) + 18,
          },
        ]}
      >
        {/* Header */}
        <View style={styles.header}>
          <View style={styles.headerCopy}>
            <View style={styles.titleRow}>
              <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
                Host resources
              </Text>
              <View
                testID="host-resources-scope-badge"
                style={[
                  styles.pill,
                  { backgroundColor: canDrive ? accentSoft : palette.raised },
                ]}
              >
                <Text
                  style={[
                    styles.pillText,
                    { color: canDrive ? palette.accent : palette.muted },
                  ]}
                >
                  {canDrive ? "Driver" : "View only"}
                </Text>
              </View>
            </View>
            <Text
              numberOfLines={2}
              style={[styles.subtitle, styles.tabular, { color: palette.muted }]}
            >
              {`${hostName} · ${hostSummary}`}
            </Text>
          </View>
          <View style={styles.headerActions}>
            <Pressable
              testID="host-resources-refresh"
              accessibilityRole="button"
              accessibilityLabel="Refresh host resources"
              disabled={loading}
              onPress={() => {
                void handleRefresh();
              }}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: palette.raised, opacity: pressed || loading ? 0.6 : 1 },
              ]}
            >
              {loading ? (
                <Spinner size={15} color={palette.muted} />
              ) : (
                <RefreshCw size={16} color={palette.ink} />
              )}
            </Pressable>
            <Pressable
              testID="host-resources-close"
              accessibilityRole="button"
              accessibilityLabel="Close host resources"
              onPress={onClose}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: palette.raised, opacity: pressed ? 0.7 : 1 },
              ]}
            >
              <X size={18} color={palette.ink} />
            </Pressable>
          </View>
        </View>

        <ScrollView
          style={styles.flex}
          contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + 24 }]}
        >
          {unsupported ? (
            <EmptyState
              title="Host resources unavailable"
              detail={STATS_RESOURCES_UNAVAILABLE_MESSAGE}
              icon={(color) => <Cpu size={28} color={color} />}
            />
          ) : (
            <>
              {/* Filter chips */}
              <View style={styles.filterRow}>
                {(
                  [
                    { id: "all", label: `All (${counts.all})` },
                    { id: "agents", label: `${counts.agents} live agents` },
                    { id: "orphaned", label: `${counts.orphaned} orphaned` },
                    { id: "shells", label: `${counts.shells} shells` },
                  ] as const
                ).map((chip) => {
                  const selected = filter === chip.id;
                  const isOrphanHighlight = chip.id === "orphaned" && counts.orphaned > 0;
                  return (
                    <Pressable
                      key={chip.id}
                      testID={`host-resources-filter-${chip.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => setFilter(chip.id)}
                      style={({ pressed }) => [
                        styles.filterChip,
                        {
                          backgroundColor: selected
                            ? palette.selected
                            : isOrphanHighlight
                              ? warningSoft
                              : palette.raised,
                          borderColor: selected ? palette.accent : palette.border,
                          opacity: pressed ? 0.75 : 1,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.filterChipText,
                          {
                            color: selected
                              ? palette.ink
                              : isOrphanHighlight
                                ? palette.warning
                                : palette.muted,
                          },
                        ]}
                      >
                        {chip.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {!canDrive ? (
                <View
                  testID="host-resources-readonly-notice"
                  style={[
                    styles.noticeBanner,
                    { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  <ShieldAlert size={15} color={palette.muted} />
                  <Text style={[styles.noticeText, { color: palette.muted }]}>
                    View-only pairing. Switch to Driver scope on this computer to stop or kill
                    processes.
                  </Text>
                </View>
              ) : null}

              {error ? (
                <Card
                  testID="host-resources-error"
                  style={[
                    styles.errorCard,
                    { borderColor: paletteTint(palette.danger, "66") ?? palette.border },
                  ]}
                >
                  <Text style={[styles.errorText, { color: palette.danger }]}>{error}</Text>
                  <Button
                    label="Retry"
                    kind="secondary"
                    size="small"
                    onPress={() => {
                      void handleRefresh();
                    }}
                  />
                </Card>
              ) : null}

              {loading && !resources ? (
                <Card style={styles.loadingCard}>
                  <Spinner size={18} color={palette.accent} />
                  <Text style={[styles.subtitle, { color: palette.muted }]}>
                    Sampling processes on {hostName}…
                  </Text>
                </Card>
              ) : visibleProcesses.length === 0 ? (
                <EmptyState
                  title="No matching processes"
                  detail={
                    filter === "orphaned"
                      ? "No orphaned processes are running on this host."
                      : "Tracked agent and terminal processes will appear here while running."
                  }
                  icon={(color) => <Terminal size={26} color={color} />}
                />
              ) : (
                <Card testID="host-resources-process-list">
                  {visibleProcesses.map((proc, index) => {
                    const safeLabel = sanitizeProcessDisplayLabel(proc.label);
                    const isOrphan = proc.orphaned || proc.kind === "stray";
                    const isConfirming = confirming?.processId === proc.processId;
                    const isKilling = killingProcessId === proc.processId;
                    const canStop = canDrive && proc.killRule !== "none";
                    const actionWord = isOrphan || proc.killRule === "confirm" ? "Kill" : "Stop";
                    const subtitleParts = [
                      proc.sessionTitle || proc.projectName || (isOrphan ? "Detached session" : null),
                      proc.harness,
                      proc.childCount && proc.childCount > 0
                        ? `${proc.childCount} ${proc.childCount === 1 ? "child" : "children"}`
                        : null,
                    ].filter(Boolean);

                    return (
                      <View
                        key={proc.processId}
                        testID={`host-process-row-${proc.processId}`}
                        style={[
                          styles.processRowWrap,
                          index > 0 && {
                            borderTopWidth: StyleSheet.hairlineWidth,
                            borderTopColor: palette.border,
                          },
                        ]}
                      >
                        <View style={styles.processRow}>
                          <View style={styles.processCopy}>
                            <View style={styles.processTitleRow}>
                              <Text
                                numberOfLines={1}
                                style={[styles.processTitle, { color: palette.ink }]}
                              >
                                {safeLabel}
                              </Text>
                              <View
                                style={[
                                  styles.pill,
                                  {
                                    backgroundColor: isOrphan
                                      ? dangerSoft
                                      : proc.kind === "agent"
                                        ? infoSoft
                                        : palette.raised,
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.pillText,
                                    {
                                      color: isOrphan
                                        ? palette.danger
                                        : proc.kind === "agent"
                                          ? palette.info
                                          : palette.muted,
                                    },
                                  ]}
                                >
                                  {isOrphan ? "Orphaned" : kindLabel(proc.kind)}
                                </Text>
                              </View>
                            </View>

                            {subtitleParts.length > 0 ? (
                              <Text
                                numberOfLines={1}
                                style={[styles.processMeta, { color: palette.muted }]}
                              >
                                {subtitleParts.join(" · ")}
                              </Text>
                            ) : null}

                            <Text
                              style={[
                                styles.processMetrics,
                                styles.tabular,
                                { color: palette.muted },
                              ]}
                            >
                              {`${formatCpuPercent(proc.cpuPercent)} CPU · ${formatMemoryMb(proc.memoryMb)}`}
                            </Text>
                          </View>

                          {canStop ? (
                            <Pressable
                              testID={`host-process-action-${proc.processId}`}
                              accessibilityRole="button"
                              accessibilityLabel={`${actionWord} ${safeLabel}`}
                              disabled={isKilling}
                              onPress={() =>
                                setConfirming({
                                  processId: proc.processId,
                                  message: isOrphan
                                    ? `Force stop orphaned process ${safeLabel}?`
                                    : `Stop ${safeLabel}? Unsaved terminal state may be lost.`,
                                  requiresServerConfirm: proc.killRule === "confirm",
                                })
                              }
                              style={({ pressed }) => [
                                styles.stopBtn,
                                {
                                  backgroundColor: isOrphan ? dangerSoft : palette.raised,
                                  borderColor: isOrphan
                                    ? (paletteTint(palette.danger, "55") ?? palette.border)
                                    : palette.border,
                                  opacity: pressed || isKilling ? 0.65 : 1,
                                },
                              ]}
                            >
                              {isKilling ? (
                                <Spinner
                                  size={13}
                                  color={isOrphan ? palette.danger : palette.ink}
                                />
                              ) : (
                                <>
                                  {isOrphan ? (
                                    <AlertTriangle size={13} color={palette.danger} />
                                  ) : (
                                    <Square size={12} color={palette.ink} />
                                  )}
                                  <Text
                                    style={[
                                      styles.stopBtnText,
                                      { color: isOrphan ? palette.danger : palette.ink },
                                    ]}
                                  >
                                    {actionWord}
                                  </Text>
                                </>
                              )}
                            </Pressable>
                          ) : null}
                        </View>

                        {isConfirming ? (
                          <View
                            testID={`host-process-confirm-${proc.processId}`}
                            style={[
                              styles.confirmBox,
                              {
                                backgroundColor: palette.raised,
                                borderColor: paletteTint(palette.danger, "55") ?? palette.border,
                              },
                            ]}
                          >
                            <Text style={[styles.confirmText, { color: palette.ink }]}>
                              {confirming.message}
                            </Text>
                            <View style={styles.confirmActions}>
                              <Button
                                testID={`host-process-confirm-yes-${proc.processId}`}
                                label={isKilling ? "Stopping…" : `${actionWord} process`}
                                kind="danger"
                                size="small"
                                disabled={isKilling}
                                style={styles.flex}
                                onPress={() => {
                                  void executeKill(proc, true);
                                }}
                              />
                              <Button
                                testID={`host-process-confirm-cancel-${proc.processId}`}
                                label="Cancel"
                                kind="secondary"
                                size="small"
                                disabled={isKilling}
                                style={styles.flex}
                                onPress={() => setConfirming(null)}
                              />
                            </View>
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </Card>
              )}

              {/* Host App Breakdown */}
              {resources?.app ? (
                <Card testID="host-resources-app-card" style={styles.appCard}>
                  <View style={styles.appHeader}>
                    <HardDrive size={14} color={palette.muted} />
                    <Text style={[styles.appHeaderText, { color: palette.muted }]}>
                      TERMINALX HOST FOOTPRINT
                    </Text>
                  </View>
                  <View style={styles.appGrid}>
                    <View style={styles.appStat}>
                      <Text style={[styles.appStatLabel, { color: palette.muted }]}>
                        Host process
                      </Text>
                      <Text style={[styles.appStatValue, styles.tabular, { color: palette.ink }]}>
                        {`${formatCpuPercent(resources.app.mainCpuPercent)} · ${formatMemoryMb(resources.app.mainMemoryMb)}`}
                      </Text>
                    </View>
                    <View style={styles.appStat}>
                      <Text style={[styles.appStatLabel, { color: palette.muted }]}>
                        {`UI webviews (${resources.app.webviewProcessCount})`}
                      </Text>
                      <Text style={[styles.appStatValue, styles.tabular, { color: palette.ink }]}>
                        {`${formatCpuPercent(resources.app.webviewCpuPercent)} · ${formatMemoryMb(resources.app.webviewMemoryMb)}`}
                      </Text>
                    </View>
                  </View>
                </Card>
              ) : null}
            </>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  sheet: { flex: 1, paddingHorizontal: 16, gap: 12 },
  header: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
  },
  headerCopy: { flex: 1, minWidth: 0, gap: 4 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  title: { fontSize: 22, fontWeight: "700", letterSpacing: -0.3 },
  subtitle: { fontSize: 13, lineHeight: 18 },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  iconBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  body: { gap: 12, paddingTop: 4 },
  filterRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  filterChip: {
    minHeight: 34,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  filterChipText: { fontSize: 12, fontWeight: "600" },
  noticeBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  noticeText: { flex: 1, fontSize: 12, lineHeight: 17 },
  errorCard: { padding: 14, gap: 10 },
  errorText: { fontSize: 13, lineHeight: 18 },
  loadingCard: {
    padding: 20,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
  },
  processRowWrap: { paddingHorizontal: 14, paddingVertical: 12, gap: 10 },
  processRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  processCopy: { flex: 1, minWidth: 0, gap: 3 },
  processTitleRow: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  processTitle: { fontSize: 15, fontWeight: "600", flexShrink: 1 },
  processMeta: { fontSize: 12, lineHeight: 17 },
  processMetrics: { fontSize: 12, fontWeight: "600" },
  pill: { borderRadius: 7, paddingHorizontal: 8, paddingVertical: 2 },
  pillText: { fontSize: 11, fontWeight: "600" },
  stopBtn: {
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  stopBtnText: { fontSize: 12, fontWeight: "600" },
  confirmBox: {
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  confirmText: { fontSize: 13, lineHeight: 18 },
  confirmActions: { flexDirection: "row", gap: 8 },
  appCard: { padding: 14, gap: 10 },
  appHeader: { flexDirection: "row", alignItems: "center", gap: 6 },
  appHeaderText: { fontSize: 11, fontWeight: "600", letterSpacing: 0.6 },
  appGrid: { flexDirection: "row", gap: 12 },
  appStat: { flex: 1, gap: 3 },
  appStatLabel: { fontSize: 12 },
  appStatValue: { fontSize: 13, fontWeight: "600" },
  tabular: { fontVariant: ["tabular-nums"] },
});
