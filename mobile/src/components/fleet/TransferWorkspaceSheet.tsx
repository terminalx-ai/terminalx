import { useEffect, useMemo, useState } from "react";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  AlertTriangle,
  ArrowRight,
  ArrowRightLeft,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Circle,
  Laptop,
  Server,
  ServerOff,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react-native";
import type {
  HostApi,
  SessionSummary,
  TransferJobState,
  TransferJobStatus,
  TransferTarget,
} from "@mobile/data/host-api";
import {
  formatTransferBytes,
  isTransferActive,
  TRANSFER_FLEET_FORBIDDEN_MESSAGE,
  TRANSFER_FLEET_UNAVAILABLE_MESSAGE,
  useWorkspaceTransfer,
} from "@mobile/data/use-transfer-fleet";
import { Button } from "@mobile/ui/primitives";
import { Spinner } from "@mobile/ui/Spinner";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface TransferWorkspaceSheetProps {
  visible: boolean;
  api: HostApi | null | undefined;
  sourceHostName: string;
  sessions: readonly SessionSummary[];
  initialSessionId?: string | null;
  initialTargetId?: string | null;
  onClose(): void;
  /** Optional handler to jump to the destination machine after transfer completes. */
  onOpenTransferredHost?(targetId: string, targetName: string): void;
}

const STAGE_ORDER: readonly TransferJobState[] = [
  "queued",
  "packing",
  "transferring",
  "applying",
  "completed",
];

function stageRank(state: TransferJobState): number {
  const idx = STAGE_ORDER.indexOf(state);
  return idx === -1 ? -1 : idx;
}

/**
 * PRO-637 Transfer Workspace Sheet (Superdesign 37.03 Parts A, B, C).
 *
 * Strictly Driver-gated (`canMutate = supported && canDrive`).
 * - Part A: Choose source session + destination paired/SSH machine, toggle
 *   uncommitted changes / conversation history / new worktree, with direct
 *   host-to-host transfer notice ("Never streams bundles through your phone").
 * - Part B: Live transfer progress across `queued -> packing -> transferring -> applying`
 *   with live byte progress and Cancel button.
 * - Part C: Completion handoff / failure summary.
 */
export function TransferWorkspaceSheet({
  visible,
  api,
  sourceHostName,
  sessions,
  initialSessionId = null,
  initialTargetId = null,
  onClose,
  onOpenTransferredHost,
}: TransferWorkspaceSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    initialSessionId ?? sessions[0]?.id ?? null,
  );
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(initialTargetId);
  const [includeUncommitted, setIncludeUncommitted] = useState(true);
  const [includeConversation, setIncludeConversation] = useState(true);
  const [createWorktree, setCreateWorktree] = useState(true);
  const [dismissedTransferId, setDismissedTransferId] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    setSelectedSessionId(initialSessionId ?? sessions[0]?.id ?? null);
    setSelectedTargetId(initialTargetId ?? null);
    setDismissedTransferId(null);
  }, [initialSessionId, initialTargetId, sessions, visible]);

  const transferApi = api && typeof api.hasMultiMachineTransfer === "function" ? api : null;
  const transfer = useWorkspaceTransfer(transferApi, selectedSessionId, { enabled: visible });

  // Auto-select first available destination when targets finish loading.
  useEffect(() => {
    if (!visible) return;
    const stillValid =
      selectedTargetId &&
      transfer.availableTargets.some((target) => target.id === selectedTargetId);
    if (!stillValid && transfer.availableTargets.length > 0) {
      setSelectedTargetId(transfer.availableTargets[0]!.id);
    }
  }, [selectedTargetId, transfer.availableTargets, visible]);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? sessions[0] ?? null,
    [selectedSessionId, sessions],
  );

  const selectedTarget = useMemo<TransferTarget | null>(
    () => transfer.targets.find((t) => t.id === selectedTargetId && t.available) ?? null,
    [selectedTargetId, transfer.targets],
  );

  const displayedTransfer: TransferJobStatus | null =
    transfer.activeTransfer && transfer.activeTransfer.transferId !== dismissedTransferId
      ? transfer.activeTransfer
      : null;

  const isLiveTransfer = displayedTransfer !== null && isTransferActive(displayedTransfer.state);
  const isCompletedTransfer = displayedTransfer?.state === "completed";
  const isFailedOrCancelled =
    displayedTransfer?.state === "failed" || displayedTransfer?.state === "cancelled";

  const accentSoft = paletteTint(palette.accent, "24") ?? palette.selected;
  const infoSoft = paletteTint(palette.info, "24") ?? palette.raised;
  const infoBorder = paletteTint(palette.info, "57") ?? palette.border;
  const successSoft = paletteTint(palette.success, "24") ?? palette.raised;
  const successBorder = paletteTint(palette.success, "57") ?? palette.border;
  const dangerSoft = paletteTint(palette.danger, "24") ?? palette.raised;
  const dangerBorder = paletteTint(palette.danger, "5c") ?? palette.border;

  const handleStart = async () => {
    if (!selectedTarget || !selectedSessionId || !transfer.canMutate || transfer.busy) return;
    setDismissedTransferId(null);
    await transfer.startTransfer({
      targetId: selectedTarget.id,
      includeUncommitted,
      includeConversation,
      createWorktree,
      ...(selectedSession?.branch ? { branch: selectedSession.branch } : {}),
    });
  };

  const handleCancel = async () => {
    if (!displayedTransfer || transfer.busy) return;
    await transfer.cancelTransfer(displayedTransfer.transferId);
  };

  if (!visible) return null;

  return (
    <Modal visible={visible} transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <View style={styles.overlay}>
        <Pressable
          testID="transfer-sheet-backdrop"
          accessibilityRole="button"
          accessibilityLabel="Close transfer workspace"
          onPress={onClose}
          style={styles.backdrop}
        />

        <View
          testID="transfer-workspace-sheet"
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
          style={[
            styles.sheet,
            {
              backgroundColor: palette.card,
              borderColor: palette.border,
              paddingBottom: Math.max(20, insets.bottom + 14),
            },
          ]}
        >
          <View style={[styles.handle, { backgroundColor: palette.selected }]} />

          <View style={styles.header}>
            <Text accessibilityRole="header" style={[styles.headerTitle, { color: palette.ink }]}>
              {isLiveTransfer
                ? "Transferring workspace…"
                : isCompletedTransfer
                  ? "Transfer complete"
                  : "Transfer Workspace"}
            </Text>
            <Pressable
              testID="transfer-sheet-close"
              accessibilityRole="button"
              accessibilityLabel="Close transfer picker"
              onPress={onClose}
              style={[styles.closeBtn, { backgroundColor: palette.raised }]}
            >
              <X size={16} color={palette.muted} />
            </Pressable>
          </View>

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
          >
            {/* Capability / Scope Gating */}
            {transfer.checking ? (
              <View style={[styles.noticeCard, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                <Spinner size={16} color={palette.accent} />
                <Text style={[styles.noticeBody, { color: palette.muted }]}>
                  Checking transfer support on {sourceHostName}…
                </Text>
              </View>
            ) : !transfer.supported ? (
              <View
                testID="transfer-unsupported-notice"
                style={[styles.noticeCard, { backgroundColor: palette.raised, borderColor: palette.border }]}
              >
                <AlertTriangle size={18} color={palette.warning} />
                <Text style={[styles.noticeBody, { color: palette.muted }]}>
                  {TRANSFER_FLEET_UNAVAILABLE_MESSAGE}
                </Text>
              </View>
            ) : !transfer.canDrive ? (
              <View
                testID="transfer-viewer-notice"
                style={[styles.noticeCard, { backgroundColor: palette.raised, borderColor: palette.border }]}
              >
                <AlertTriangle size={18} color={palette.warning} />
                <Text style={[styles.noticeBody, { color: palette.muted }]}>
                  {TRANSFER_FLEET_FORBIDDEN_MESSAGE}
                </Text>
              </View>
            ) : isLiveTransfer && displayedTransfer ? (
              /* PART B: LIVE TRANSFER PROGRESS */
              <View testID="transfer-progress-view" style={styles.stack}>
                <View style={styles.progressHeaderRow}>
                  <View style={styles.flex}>
                    <Text style={[styles.progressMeta, { color: palette.muted }]}>
                      {displayedTransfer.message ||
                        (displayedTransfer.totalBytes > 0
                          ? `Direct peer stream · ${formatTransferBytes(displayedTransfer.bytesTransferred)} / ${formatTransferBytes(displayedTransfer.totalBytes)}`
                          : "Direct host-to-host stream")}
                    </Text>
                  </View>
                  <View
                    testID="transfer-percent-badge"
                    style={[styles.percentPill, { backgroundColor: infoSoft }]}
                  >
                    <Text style={[styles.percentText, { color: palette.info }]}>
                      {`${Math.round(displayedTransfer.percent)}%`}
                    </Text>
                  </View>
                </View>

                {/* Source -> Target Route Pill */}
                <View style={[styles.routeBar, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                  <View style={styles.routeEnd}>
                    <Laptop size={14} color={palette.muted} />
                    <Text numberOfLines={1} style={[styles.routeName, { color: palette.ink }]}>
                      {sourceHostName}
                    </Text>
                  </View>
                  <ArrowRight size={15} color={palette.accent} />
                  <View style={styles.routeEnd}>
                    <Server size={14} color={palette.info} />
                    <Text numberOfLines={1} style={[styles.routeName, { color: palette.ink }]}>
                      {displayedTransfer.targetName}
                    </Text>
                  </View>
                </View>

                {/* Progress Bar */}
                <View style={[styles.progressTrack, { backgroundColor: palette.raised }]}>
                  <View
                    style={[
                      styles.progressFill,
                      {
                        backgroundColor: palette.accent,
                        width: `${Math.max(5, Math.min(100, Math.round(displayedTransfer.percent)))}%`,
                      },
                    ]}
                  />
                </View>

                {/* Stage Checklist: queued -> packing -> transferring -> applying */}
                <View
                  testID="transfer-stages-card"
                  style={[styles.stagesCard, { backgroundColor: palette.raised, borderColor: palette.border }]}
                >
                  {(
                    [
                      {
                        stage: "queued" as const,
                        label: "Queued on source host",
                        detail: "Ready",
                      },
                      {
                        stage: "packing" as const,
                        label: "Packing git bundle & working tree",
                        detail:
                          displayedTransfer.totalBytes > 0
                            ? formatTransferBytes(displayedTransfer.totalBytes)
                            : displayedTransfer.includeConversation
                              ? "With chats"
                              : "Bundle",
                      },
                      {
                        stage: "transferring" as const,
                        label: `Transferring direct to ${displayedTransfer.targetName}`,
                        detail:
                          displayedTransfer.bytesTransferred > 0
                            ? formatTransferBytes(displayedTransfer.bytesTransferred)
                            : "Direct",
                      },
                      {
                        stage: "applying" as const,
                        label: "Applying worktree & restoring session",
                        detail: "Importing",
                      },
                    ] as const
                  ).map((step) => {
                    const currentRank = stageRank(displayedTransfer.state);
                    const stepRank = stageRank(step.stage);
                    const isDone = currentRank > stepRank;
                    const isCurrent = currentRank === stepRank;
                    return (
                      <View
                        key={step.stage}
                        testID={`transfer-stage-${step.stage}`}
                        style={styles.stageRow}
                      >
                        <View style={styles.stageLeft}>
                          {isDone ? (
                            <CheckCircle2 size={16} color={palette.success} />
                          ) : isCurrent ? (
                            <Spinner size={15} color={palette.info} />
                          ) : (
                            <Circle size={15} color={palette.faint} />
                          )}
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.stageLabel,
                              {
                                color: isCurrent
                                  ? palette.info
                                  : isDone
                                    ? palette.ink
                                    : palette.faint,
                                fontWeight: isCurrent ? "600" : "500",
                              },
                            ]}
                          >
                            {step.label}
                          </Text>
                        </View>
                        <Text
                          style={[
                            styles.stageMeta,
                            {
                              color: isCurrent
                                ? palette.info
                                : isDone
                                  ? palette.success
                                  : palette.faint,
                            },
                          ]}
                        >
                          {isDone ? "Done" : isCurrent ? step.detail : "Pending"}
                        </Text>
                      </View>
                    );
                  })}
                </View>

                {transfer.error ? (
                  <Text accessibilityRole="alert" style={[styles.errorText, { color: palette.danger }]}>
                    {transfer.error}
                  </Text>
                ) : null}

                <Pressable
                  testID="transfer-cancel-button"
                  accessibilityRole="button"
                  accessibilityLabel="Cancel transfer"
                  disabled={transfer.busy}
                  onPress={() => { void handleCancel(); }}
                  style={({ pressed }) => [
                    styles.cancelBtn,
                    {
                      backgroundColor: dangerSoft,
                      borderColor: dangerBorder,
                      opacity: pressed || transfer.busy ? 0.65 : 1,
                    },
                  ]}
                >
                  <XCircle size={16} color={palette.danger} />
                  <Text style={[styles.cancelBtnText, { color: palette.danger }]}>
                    {transfer.busy ? "Cancelling…" : "Cancel transfer"}
                  </Text>
                </Pressable>
              </View>
            ) : isCompletedTransfer && displayedTransfer ? (
              /* PART C: COMPLETION HANDOFF CARD */
              <View
                testID="transfer-complete-card"
                style={[styles.completeCard, { backgroundColor: palette.raised, borderColor: successBorder }]}
              >
                <View style={styles.completeHeader}>
                  <View style={[styles.completeIcon, { backgroundColor: successSoft }]}>
                    <CheckCircle2 size={20} color={palette.success} />
                  </View>
                  <View style={styles.flex}>
                    <Text style={[styles.completeTitle, { color: palette.ink }]}>
                      Transfer complete
                    </Text>
                    <Text style={[styles.completeBody, { color: palette.muted }]}>
                      {`${displayedTransfer.branch || displayedTransfer.projectName} is live on ${displayedTransfer.targetName}. Original copy on ${sourceHostName} was kept untouched.`}
                    </Text>
                  </View>
                </View>

                <View style={styles.completeActions}>
                  {onOpenTransferredHost ? (
                    <Button
                      testID="transfer-open-target-button"
                      label={`Open on ${displayedTransfer.targetName}`}
                      icon={(color) => <ArrowUpRight size={16} color={color} />}
                      style={styles.flex}
                      onPress={() => {
                        onOpenTransferredHost(displayedTransfer.targetId, displayedTransfer.targetName);
                        onClose();
                      }}
                    />
                  ) : null}
                  <Button
                    testID="transfer-done-button"
                    label="Done"
                    kind="secondary"
                    onPress={onClose}
                  />
                </View>
              </View>
            ) : isFailedOrCancelled && displayedTransfer ? (
              /* Terminal Cancelled / Failed Card */
              <View
                testID="transfer-terminal-card"
                style={[styles.completeCard, { backgroundColor: palette.raised, borderColor: dangerBorder }]}
              >
                <View style={styles.completeHeader}>
                  <View style={[styles.completeIcon, { backgroundColor: dangerSoft }]}>
                    <XCircle size={20} color={palette.danger} />
                  </View>
                  <View style={styles.flex}>
                    <Text style={[styles.completeTitle, { color: palette.ink }]}>
                      {displayedTransfer.state === "cancelled" ? "Transfer cancelled" : "Transfer failed"}
                    </Text>
                    <Text style={[styles.completeBody, { color: palette.muted }]}>
                      {displayedTransfer.error ??
                        displayedTransfer.message ??
                        "The workspace on your source machine was left unchanged."}
                    </Text>
                  </View>
                </View>

                <View style={styles.completeActions}>
                  <Button
                    testID="transfer-try-again-button"
                    label="Try again"
                    kind="secondary"
                    style={styles.flex}
                    onPress={() => {
                      setDismissedTransferId(displayedTransfer.transferId);
                      transfer.clearError();
                    }}
                  />
                  <Button label="Done" kind="secondary" onPress={onClose} />
                </View>
              </View>
            ) : (
              /* PART A: TRANSFER WORKSPACE PICKER */
              <View testID="transfer-picker-view" style={styles.stack}>
                {/* Source Session Summary & Selector */}
                {selectedSession ? (
                  <View style={[styles.sourceCard, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                    <View style={[styles.sourceIcon, { backgroundColor: palette.card }]}>
                      <Laptop size={18} color={palette.ink} />
                    </View>
                    <View style={styles.flex}>
                      <Text numberOfLines={1} style={[styles.sourceTitle, { color: palette.ink }]}>
                        {selectedSession.title}
                      </Text>
                      <Text numberOfLines={1} style={[styles.sourceMono, { color: palette.muted }]}>
                        {[sourceHostName, selectedSession.branch || selectedSession.project]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                      <Text style={[styles.sourceMeta, { color: palette.faint }]}>
                        {`${selectedSession.tabs.length} ${selectedSession.tabs.length === 1 ? "agent chat" : "agent chats"}`}
                      </Text>
                    </View>
                  </View>
                ) : (
                  <View style={[styles.noticeCard, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                    <Text style={[styles.noticeBody, { color: palette.muted }]}>
                      No active sessions on {sourceHostName} to transfer yet.
                    </Text>
                  </View>
                )}

                {sessions.length > 1 ? (
                  <View style={styles.group}>
                    <Text style={[styles.groupLabel, { color: palette.muted }]}>SOURCE SESSION</Text>
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerStyle={styles.sessionChips}
                    >
                      {sessions.map((session) => {
                        const on = session.id === selectedSessionId;
                        return (
                          <Pressable
                            key={session.id}
                            testID={`transfer-source-${session.id}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected: on }}
                            onPress={() => setSelectedSessionId(session.id)}
                            style={[
                              styles.sessionChip,
                              {
                                backgroundColor: on ? accentSoft : palette.raised,
                                borderColor: on
                                  ? (paletteTint(palette.accent, "57") ?? palette.border)
                                  : palette.border,
                              },
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.sessionChipText,
                                { color: on ? palette.accent : palette.ink },
                              ]}
                            >
                              {session.title}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </ScrollView>
                  </View>
                ) : null}

                {/* Direct Host-to-Host Notice */}
                <View
                  testID="transfer-direct-notice"
                  style={[styles.directNotice, { backgroundColor: infoSoft, borderColor: infoBorder }]}
                >
                  <ShieldCheck size={17} color={palette.info} style={styles.noticeIcon} />
                  <View style={styles.flex}>
                    <Text style={[styles.directNoticeTitle, { color: palette.info }]}>
                      Direct host-to-host transfer
                    </Text>
                    <Text style={[styles.directNoticeBody, { color: palette.ink }]}>
                      {`Git bundle and conversation history stream directly from ${sourceHostName} to the destination — never streams bundles through your phone.`}
                    </Text>
                  </View>
                </View>

                {/* Target Destination Picker */}
                <View style={styles.group}>
                  <Text style={[styles.groupLabel, { color: palette.muted }]}>CHOOSE DESTINATION</Text>
                  {transfer.loading && transfer.targets.length === 0 ? (
                    <View style={[styles.noticeCard, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                      <Spinner size={15} color={palette.accent} />
                      <Text style={[styles.noticeBody, { color: palette.muted }]}>
                        Loading transfer destinations…
                      </Text>
                    </View>
                  ) : transfer.targets.length === 0 ? (
                    <View style={[styles.noticeCard, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                      <Text style={[styles.noticeBody, { color: palette.muted }]}>
                        No paired or SSH fleet targets available yet.
                      </Text>
                    </View>
                  ) : (
                    <View style={[styles.targetList, { backgroundColor: palette.card, borderColor: palette.border }]}>
                      {transfer.targets.map((target, index) => {
                        const selected = target.available && target.id === selectedTarget?.id;
                        const detail = target.available
                          ? `${target.kind === "ssh_machine" ? "SSH machine" : "Paired machine"} · ${target.os} · ${target.route === "direct" ? "Direct peer" : target.route === "relay" ? "Relay ready" : "Auto route"}`
                          : "Offline · Cannot receive transfer";

                        return (
                          <Pressable
                            key={target.id}
                            testID={`transfer-target-${target.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={`${target.name}, ${detail}`}
                            accessibilityState={{ selected, disabled: !target.available }}
                            disabled={!target.available}
                            onPress={() => setSelectedTargetId(target.id)}
                            style={({ pressed }) => [
                              styles.targetRow,
                              index > 0 && {
                                borderTopWidth: StyleSheet.hairlineWidth,
                                borderTopColor: palette.border,
                              },
                              selected && { backgroundColor: accentSoft },
                              !target.available && styles.disabledRow,
                              pressed && target.available && { backgroundColor: palette.raised },
                            ]}
                          >
                            {!target.available ? (
                              <ServerOff size={18} color={palette.muted} />
                            ) : target.os === "linux" || target.kind === "ssh_machine" ? (
                              <Server size={18} color={selected ? palette.accent : palette.ink} />
                            ) : (
                              <Laptop size={18} color={selected ? palette.accent : palette.ink} />
                            )}
                            <View style={styles.flex}>
                              <Text numberOfLines={1} style={[styles.targetName, { color: palette.ink }]}>
                                {target.name}
                              </Text>
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.targetDetail,
                                  { color: selected ? palette.success : palette.muted },
                                ]}
                              >
                                {detail}
                              </Text>
                            </View>
                            {target.available ? (
                              <View
                                style={[
                                  styles.radio,
                                  selected
                                    ? { backgroundColor: palette.accent, borderColor: palette.accent }
                                    : { borderColor: palette.border },
                                ]}
                              >
                                {selected ? <Check size={12} color={palette.accentInk} strokeWidth={2.5} /> : null}
                              </View>
                            ) : null}
                          </Pressable>
                        );
                      })}
                    </View>
                  )}
                </View>

                {/* Transfer Options */}
                <View style={[styles.optionsCard, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                  <View style={styles.optionRow}>
                    <Text style={[styles.optionLabel, { color: palette.ink }]}>
                      Include uncommitted git changes
                    </Text>
                    <Switch
                      testID="transfer-opt-uncommitted"
                      accessibilityLabel="Include uncommitted git changes"
                      value={includeUncommitted}
                      onValueChange={setIncludeUncommitted}
                      trackColor={{ false: palette.selected, true: palette.success }}
                    />
                  </View>

                  <View
                    style={[
                      styles.optionRow,
                      styles.optionDivided,
                      { borderTopColor: palette.border },
                    ]}
                  >
                    <Text style={[styles.optionLabel, { color: palette.ink }]}>
                      Handoff conversation history &amp; tabs
                    </Text>
                    <Switch
                      testID="transfer-opt-conversation"
                      accessibilityLabel="Handoff conversation history and tabs"
                      value={includeConversation}
                      onValueChange={setIncludeConversation}
                      trackColor={{ false: palette.selected, true: palette.success }}
                    />
                  </View>

                  <View
                    style={[
                      styles.optionRow,
                      styles.optionDivided,
                      { borderTopColor: palette.border },
                    ]}
                  >
                    <Text style={[styles.optionLabel, { color: palette.ink }]}>
                      Create new worktree on destination
                    </Text>
                    <Switch
                      testID="transfer-opt-worktree"
                      accessibilityLabel="Create new worktree on destination"
                      value={createWorktree}
                      onValueChange={setCreateWorktree}
                      trackColor={{ false: palette.selected, true: palette.success }}
                    />
                  </View>
                </View>

                {transfer.error ? (
                  <Text accessibilityRole="alert" style={[styles.errorText, { color: palette.danger }]}>
                    {transfer.error}
                  </Text>
                ) : null}

                {/* Primary Transfer Action */}
                <Button
                  testID="transfer-start-button"
                  label={
                    transfer.busy
                      ? "Starting transfer…"
                      : selectedTarget
                        ? `Transfer to ${selectedTarget.name}`
                        : "Choose a destination"
                  }
                  disabled={!selectedTarget || !selectedSessionId || !transfer.canMutate || transfer.busy}
                  icon={(color) => <ArrowRightLeft size={16} color={color} />}
                  onPress={() => { void handleStart(); }}
                />
              </View>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: "flex-end",
  },
  backdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "rgba(0,0,0,0.56)",
  },
  sheet: {
    maxHeight: "90%",
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 12,
  },
  handle: {
    width: 38,
    height: 5,
    borderRadius: 3,
    alignSelf: "center",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: "700",
    letterSpacing: -0.3,
    flex: 1,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  scroll: {
    flexGrow: 0,
  },
  scrollContent: {
    gap: 14,
    paddingBottom: 6,
  },
  stack: {
    gap: 12,
  },
  flex: {
    flex: 1,
    minWidth: 0,
  },
  sourceCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  sourceIcon: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  sourceTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  sourceMono: {
    fontSize: 12,
    fontFamily: MONO,
    marginTop: 1,
  },
  sourceMeta: {
    fontSize: 11.5,
    marginTop: 2,
  },
  group: {
    gap: 6,
  },
  groupLabel: {
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.7,
    paddingHorizontal: 2,
  },
  sessionChips: {
    flexDirection: "row",
    gap: 8,
  },
  sessionChip: {
    maxWidth: 200,
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  sessionChipText: {
    fontSize: 13,
    fontWeight: "600",
  },
  directNotice: {
    borderRadius: 13,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  noticeIcon: {
    marginTop: 2,
  },
  directNoticeTitle: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  directNoticeBody: {
    fontSize: 12,
    lineHeight: 17,
    marginTop: 2,
  },
  targetList: {
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  targetRow: {
    minHeight: 56,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 11,
  },
  disabledRow: {
    opacity: 0.45,
  },
  targetName: {
    fontSize: 14.5,
    fontWeight: "600",
  },
  targetDetail: {
    fontSize: 12,
    marginTop: 1,
  },
  radio: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  optionsCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 4,
  },
  optionRow: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingVertical: 6,
  },
  optionDivided: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  optionLabel: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: "500",
  },
  noticeCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  noticeBody: {
    flex: 1,
    fontSize: 13,
    lineHeight: 19,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
  },
  progressHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  progressMeta: {
    fontSize: 12.5,
    fontVariant: ["tabular-nums"],
  },
  percentPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 9,
  },
  percentText: {
    fontSize: 13,
    fontWeight: "700",
    fontFamily: MONO,
    fontVariant: ["tabular-nums"],
  },
  routeBar: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  routeEnd: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  routeName: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  progressTrack: {
    height: 7,
    borderRadius: 999,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: 999,
  },
  stagesCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 10,
  },
  stageRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  stageLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  stageLabel: {
    flexShrink: 1,
    fontSize: 13,
  },
  stageMeta: {
    fontSize: 11.5,
    fontFamily: MONO,
    fontVariant: ["tabular-nums"],
  },
  cancelBtn: {
    minHeight: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
  },
  cancelBtnText: {
    fontSize: 14.5,
    fontWeight: "600",
  },
  completeCard: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 14,
  },
  completeHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
  },
  completeIcon: {
    width: 36,
    height: 36,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  completeTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  completeBody: {
    fontSize: 13,
    lineHeight: 19,
    marginTop: 4,
  },
  completeActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
});
