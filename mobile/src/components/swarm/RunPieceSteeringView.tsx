import { useMemo, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type RefreshControlProps,
} from "react-native";
import {
  AlertCircle,
  ChevronRight,
  GitMerge,
  Hand,
  Lock,
  Maximize2,
  RotateCw,
  Terminal,
  Undo2,
  X,
} from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type {
  RpcMutationResult,
  RunPiece,
  RunsMergeResult,
  RunsRetryPieceResult,
  RunsSendBackPieceResult,
  RunsTakeOverPieceResult,
  RunsWidenScopeResult,
  SanitizedRun,
} from "@mobile/data/host-api";
import {
  SWARM_ORCHESTRATION_FORBIDDEN_MESSAGE,
  type PieceDependencyNode,
} from "@mobile/data/use-swarm-runs";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Button, EmptyState } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import {
  formatUsd,
  pieceDisplayMeta,
  shortModelName,
  toneColors,
  type PieceDisplayKey,
} from "./swarm-format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface RunPieceSteeringViewProps {
  run: SanitizedRun;
  pieceGraph: readonly PieceDependencyNode[];
  canDrive: boolean;
  mutating: boolean;
  onOpenWorkerSession(sessionId: string, tabId?: string): void;
  onRetryPiece(pieceId: string, note?: string): Promise<RpcMutationResult<RunsRetryPieceResult>>;
  onSendBackPiece(pieceId: string, note?: string): Promise<RpcMutationResult<RunsSendBackPieceResult>>;
  onTakeOverPiece(pieceId: string): Promise<RpcMutationResult<RunsTakeOverPieceResult>>;
  onWidenScope(pieceId: string, own: string[]): Promise<RpcMutationResult<RunsWidenScopeResult>>;
  onMergeRun(): Promise<RpcMutationResult<RunsMergeResult>>;
  refreshControl?: React.ReactElement<RefreshControlProps>;
}

/**
 * Orchestrator Run Live Piece Steering (Superdesign 39.03b):
 * - Multi-segment progress bar + status legend
 * - Interactive DAG piece list with status badges (queued, active, blocked, needs_you, review, done, failed)
 * - Tap to open worker transcript + Driver Widen Scope, Take Over, Send Back, Retry, and Merge Pieces controls
 */
export function RunPieceSteeringView({
  run,
  pieceGraph,
  canDrive,
  mutating,
  onOpenWorkerSession,
  onRetryPiece,
  onSendBackPiece,
  onTakeOverPiece,
  onWidenScope,
  onMergeRun,
  refreshControl,
}: RunPieceSteeringViewProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sendBackTarget, setSendBackTarget] = useState<RunPiece | null>(null);
  const [sendBackNote, setSendBackNote] = useState("");
  const [widenTarget, setWidenTarget] = useState<RunPiece | null>(null);
  const [widenInput, setWidenInput] = useState("");

  const classified = useMemo(() => {
    const entries = pieceGraph.map((node) => ({
      node,
      meta: pieceDisplayMeta(node.piece, node.blockedBy),
    }));
    const counts: Record<PieceDisplayKey, number> = {
      done: 0,
      review: 0,
      active: 0,
      needs_you: 0,
      failed: 0,
      blocked: 0,
      queued: 0,
    };
    for (const entry of entries) {
      counts[entry.meta.key] += 1;
    }
    return { entries, counts };
  }, [pieceGraph]);

  const total = classified.entries.length;
  const donePieces = useMemo(
    () => classified.entries.filter((e) => e.node.piece.state === "done" && e.node.piece.merge?.state !== "merged"),
    [classified.entries],
  );

  const needsYouEntries = useMemo(
    () => classified.entries.filter((e) => e.meta.key === "needs_you"),
    [classified.entries],
  );
  const otherEntries = useMemo(
    () => classified.entries.filter((e) => e.meta.key !== "needs_you"),
    [classified.entries],
  );

  const openWidenSheet = (piece: RunPiece) => {
    setActionError(null);
    setWidenTarget(piece);
    const outsidePaths = (piece.outside ?? []).map((o) => o.path).filter(Boolean);
    setWidenInput(outsidePaths.join("\n"));
  };

  const openSendBackSheet = (piece: RunPiece) => {
    setActionError(null);
    setSendBackTarget(piece);
    setSendBackNote("");
  };

  const handleRetry = async (piece: RunPiece) => {
    if (!canDrive || mutating) return;
    setActionError(null);
    const res = await onRetryPiece(piece.id);
    if (!res.ok) setActionError(res.message);
  };

  const handleTakeOver = async (piece: RunPiece) => {
    if (!canDrive || mutating) return;
    setActionError(null);
    const res = await onTakeOverPiece(piece.id);
    if (!res.ok) setActionError(res.message);
  };

  const handleConfirmSendBack = async () => {
    if (!sendBackTarget || !canDrive || mutating) return;
    setActionError(null);
    const res = await onSendBackPiece(sendBackTarget.id, sendBackNote.trim() || undefined);
    if (res.ok) {
      setSendBackTarget(null);
      setSendBackNote("");
    } else {
      setActionError(res.message);
    }
  };

  const handleConfirmWiden = async () => {
    if (!widenTarget || !canDrive || mutating) return;
    const own = widenInput
      .split(/[\n,]+/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (own.length === 0) return;
    setActionError(null);
    const res = await onWidenScope(widenTarget.id, own);
    if (res.ok) {
      setWidenTarget(null);
      setWidenInput("");
    } else {
      setActionError(res.message);
    }
  };

  const handleMerge = async () => {
    if (!canDrive || mutating) return;
    setActionError(null);
    const res = await onMergeRun();
    if (!res.ok) setActionError(res.message);
  };

  const warningTone = toneColors(palette, "warning");

  const pieceSubtitle = (piece: RunPiece, blockedBy: readonly string[]): string => {
    if (piece.outside && piece.outside.length > 0) {
      return `Scope gate paused: requested ${piece.outside.map((o) => o.path).join(", ")}`;
    }
    if (piece.note) return piece.note;
    if (piece.state === "failed" && piece.tries?.length) {
      const lastTry = piece.tries[piece.tries.length - 1]!;
      if (lastTry.detail) return lastTry.detail;
    }
    if (piece.state === "verifying") {
      const lastTry = piece.tries?.[piece.tries.length - 1];
      const gates = lastTry?.verification?.gates ?? [];
      if (gates.length > 0) {
        return `Gates: ${gates.map((g) => `${g.gate} ${g.passed ? "✓" : "✗"}`).join(" · ")}`;
      }
      return "Running verification gates";
    }
    if (blockedBy.length > 0) {
      return `Waiting on ${blockedBy.join(", ")}`;
    }
    if (piece.queuedFor) {
      return `Held by ${piece.queuedFor === "runLimit" ? "max workers" : piece.queuedFor}`;
    }
    if (piece.state === "done") {
      const lastTry = piece.tries?.[piece.tries.length - 1];
      const changed = lastTry?.verification?.facts?.changedLines;
      return changed !== undefined ? `Verified · ${changed} lines changed · Ready to merge` : "Verified · Ready to merge";
    }
    const parts = [
      shortModelName(piece.model),
      piece.attempts > 0 ? `Try ${piece.attempts}` : null,
      piece.costUsd !== undefined && piece.costUsd !== null ? formatUsd(piece.costUsd) : null,
    ].filter(Boolean);
    return parts.join(" · ");
  };

  const renderSteeringGrid = (piece: RunPiece, emphasizeWiden: boolean) => {
    if (!canDrive) return null;
    return (
      <View style={styles.steeringGrid}>
        <Pressable
          testID={`run-piece-widen-${piece.id}`}
          accessibilityRole="button"
          accessibilityLabel={`Widen scope for ${piece.id}`}
          disabled={mutating}
          onPress={() => openWidenSheet(piece)}
          style={({ pressed }) => [
            styles.steeringBtn,
            emphasizeWiden
              ? { backgroundColor: palette.accent, borderColor: palette.accent }
              : { backgroundColor: palette.raised, borderColor: palette.border },
            { opacity: mutating ? 0.45 : pressed ? 0.78 : 1 },
          ]}
        >
          <Maximize2 size={14} color={emphasizeWiden ? palette.accentInk : palette.ink} strokeWidth={2.2} />
          <Text
            style={[
              styles.steeringBtnText,
              { color: emphasizeWiden ? palette.accentInk : palette.ink },
            ]}
          >
            Widen Scope
          </Text>
        </Pressable>

        <Pressable
          testID={`run-piece-takeover-${piece.id}`}
          accessibilityRole="button"
          accessibilityLabel={`Take over ${piece.id}`}
          disabled={mutating}
          onPress={() => { void handleTakeOver(piece); }}
          style={({ pressed }) => [
            styles.steeringBtn,
            {
              backgroundColor: palette.raised,
              borderColor: palette.border,
              opacity: mutating ? 0.45 : pressed ? 0.78 : 1,
            },
          ]}
        >
          <Hand size={14} color={palette.ink} strokeWidth={2} />
          <Text style={[styles.steeringBtnText, { color: palette.ink }]}>Take Over</Text>
        </Pressable>

        <Pressable
          testID={`run-piece-sendback-${piece.id}`}
          accessibilityRole="button"
          accessibilityLabel={`Send back ${piece.id}`}
          disabled={mutating}
          onPress={() => openSendBackSheet(piece)}
          style={({ pressed }) => [
            styles.steeringBtn,
            {
              backgroundColor: palette.raised,
              borderColor: palette.border,
              opacity: mutating ? 0.45 : pressed ? 0.78 : 1,
            },
          ]}
        >
          <Undo2 size={14} color={palette.ink} strokeWidth={2} />
          <Text style={[styles.steeringBtnText, { color: palette.ink }]}>Send Back</Text>
        </Pressable>

        <Pressable
          testID={`run-piece-retry-${piece.id}`}
          accessibilityRole="button"
          accessibilityLabel={`Retry ${piece.id}`}
          disabled={mutating}
          onPress={() => { void handleRetry(piece); }}
          style={({ pressed }) => [
            styles.steeringBtn,
            {
              backgroundColor: palette.raised,
              borderColor: palette.border,
              opacity: mutating ? 0.45 : pressed ? 0.78 : 1,
            },
          ]}
        >
          <RotateCw size={14} color={palette.ink} strokeWidth={2} />
          <Text style={[styles.steeringBtnText, { color: palette.ink }]}>Retry</Text>
        </Pressable>
      </View>
    );
  };

  const segments: readonly { key: PieceDisplayKey; label: string; color: string; count: number }[] = [
    { key: "done", label: "done", color: palette.success, count: classified.counts.done },
    { key: "review", label: "review", color: palette.accent, count: classified.counts.review },
    { key: "active", label: "active", color: palette.info, count: classified.counts.active },
    { key: "needs_you", label: "needs you", color: palette.warning, count: classified.counts.needs_you },
    { key: "failed", label: "failed", color: palette.danger, count: classified.counts.failed },
  ];

  return (
    <View style={styles.container} testID="run-piece-steering-view">
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        refreshControl={refreshControl}
      >
        {actionError ? (
          <View
            style={[
              styles.errorBanner,
              { backgroundColor: toneColors(palette, "danger").bg, borderColor: toneColors(palette, "danger").border },
            ]}
          >
            <AlertCircle size={15} color={palette.danger} strokeWidth={2.2} />
            <Text accessibilityRole="alert" style={[styles.errorBannerText, { color: palette.danger }]}>
              {actionError}
            </Text>
          </View>
        ) : null}

        {run.pause ? (
          <View
            testID="run-pause-banner"
            style={[
              styles.pauseBanner,
              { backgroundColor: warningTone.bg, borderColor: warningTone.border },
            ]}
          >
            <AlertCircle size={16} color={warningTone.fg} strokeWidth={2.2} />
            <Text style={[styles.pauseText, { color: palette.ink }]}>{run.pause.message}</Text>
          </View>
        ) : null}

        {/* Multi-Segment Progress Bar */}
        <View style={[styles.progressCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
          <View style={[styles.progressTrack, { backgroundColor: palette.raised }]}>
            {total > 0
              ? segments
                  .filter((s) => s.count > 0)
                  .map((seg) => (
                    <View
                      key={seg.key}
                      style={[
                        styles.progressSeg,
                        { flex: seg.count, backgroundColor: seg.color },
                      ]}
                    />
                  ))
              : null}
            {total > 0 && classified.counts.blocked + classified.counts.queued > 0 ? (
              <View
                style={[
                  styles.progressSeg,
                  {
                    flex: classified.counts.blocked + classified.counts.queued,
                    backgroundColor: "transparent",
                  },
                ]}
              />
            ) : null}
          </View>

          <View style={styles.legendRow}>
            {segments
              .filter((s) => s.count > 0)
              .map((seg) => (
                <View key={seg.key} style={styles.legendItem}>
                  <View style={[styles.legendDot, { backgroundColor: seg.color }]} />
                  <Text style={[styles.legendText, { color: palette.muted }]}>
                    {seg.count} {seg.label}
                  </Text>
                </View>
              ))}
            {classified.counts.blocked + classified.counts.queued > 0 ? (
              <View style={styles.legendItem}>
                <View style={[styles.legendDot, { backgroundColor: palette.faint }]} />
                <Text style={[styles.legendText, { color: palette.muted }]}>
                  {classified.counts.blocked + classified.counts.queued} queued/blocked
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        {total === 0 ? (
          <EmptyState
            title="No pieces in this run"
            detail="Pieces will appear here once the orchestrator publishes its DAG."
          />
        ) : null}

        {/* Needs-You Spotlight Cards */}
        {needsYouEntries.map(({ node, meta }) => {
          const { piece, blockedBy } = node;
          const badgeTone = toneColors(palette, meta.tone);
          const workerRef = piece.worker ?? piece.tries?.[piece.tries.length - 1]?.worker;
          return (
            <View
              key={piece.id}
              testID={`run-piece-${piece.id}`}
              style={[
                styles.spotlightCard,
                { backgroundColor: palette.card, borderColor: warningTone.border },
              ]}
            >
              <View style={styles.spotlightTop}>
                <View style={styles.spotlightTitleCol}>
                  <View style={styles.pieceIdRow}>
                    <View style={[styles.pieceIdPill, { backgroundColor: warningTone.bg }]}>
                      <Text style={[styles.pieceIdText, { color: warningTone.fg }]}>{piece.id}</Text>
                    </View>
                    <Text style={[styles.spotlightTitle, { color: palette.ink }]} numberOfLines={2}>
                      {piece.title}
                    </Text>
                  </View>
                  <Text style={[styles.spotlightDetail, { color: palette.ink }]}>
                    {pieceSubtitle(piece, blockedBy)}
                  </Text>
                </View>

                <View
                  style={[
                    styles.statusBadge,
                    { backgroundColor: badgeTone.bg, borderColor: badgeTone.border },
                  ]}
                >
                  <Text style={[styles.statusBadgeText, { color: badgeTone.fg }]}>{meta.label}</Text>
                </View>
              </View>

              {workerRef?.sessionId ? (
                <Pressable
                  testID={`run-piece-transcript-${piece.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Open worker transcript for ${piece.id}`}
                  onPress={() => onOpenWorkerSession(workerRef.sessionId, workerRef.tabId)}
                  style={({ pressed }) => [
                    styles.transcriptBtn,
                    {
                      backgroundColor: palette.raised,
                      borderColor: palette.border,
                      opacity: pressed ? 0.76 : 1,
                    },
                  ]}
                >
                  <View style={styles.transcriptLeft}>
                    <Terminal size={14} color={palette.accent} strokeWidth={2.1} />
                    <Text style={[styles.transcriptText, { color: palette.ink }]} numberOfLines={1}>
                      Open worker transcript · {shortModelName(piece.model)} · Try {piece.attempts || 1}
                    </Text>
                  </View>
                  <ChevronRight size={15} color={palette.faint} strokeWidth={2} />
                </Pressable>
              ) : null}

              {renderSteeringGrid(piece, true)}
            </View>
          );
        })}

        {/* Remaining Live Pieces List */}
        {otherEntries.length > 0 ? (
          <View style={[styles.listCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
            {otherEntries.map(({ node, meta }, idx) => {
              const { piece, blockedBy } = node;
              const badgeTone = toneColors(palette, meta.tone);
              const isExpanded = expandedId === piece.id;
              const isFailed = meta.key === "failed";
              const isMuted = meta.key === "blocked" || meta.key === "queued";
              const workerRef = piece.worker ?? piece.tries?.[piece.tries.length - 1]?.worker;

              return (
                <View
                  key={piece.id}
                  testID={`run-piece-${piece.id}`}
                  style={[
                    styles.pieceRowWrap,
                    idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${piece.id} ${piece.title}, ${meta.label}`}
                    accessibilityState={{ expanded: isExpanded }}
                    onPress={() => setExpandedId((curr) => (curr === piece.id ? null : piece.id))}
                    style={styles.pieceRow}
                  >
                    <View
                      style={[
                        styles.rowDot,
                        { backgroundColor: isMuted ? palette.faint : badgeTone.fg },
                      ]}
                    />
                    <View style={styles.rowBody}>
                      <View style={styles.rowHeader}>
                        <Text
                          style={[
                            styles.rowTitle,
                            { color: isMuted ? palette.muted : palette.ink },
                          ]}
                          numberOfLines={1}
                        >
                          {piece.id} · {piece.title}
                        </Text>
                        <View style={[styles.statusBadge, { backgroundColor: badgeTone.bg, borderColor: badgeTone.border }]}>
                          <Text style={[styles.statusBadgeText, { color: badgeTone.fg }]}>
                            {meta.label}
                          </Text>
                        </View>
                      </View>
                      <Text
                        style={[
                          styles.rowSubtitle,
                          { color: isFailed ? palette.danger : isMuted ? palette.faint : palette.muted },
                        ]}
                        numberOfLines={2}
                      >
                        {pieceSubtitle(piece, blockedBy)}
                      </Text>
                    </View>
                    <ChevronRight size={16} color={palette.faint} strokeWidth={2} />
                  </Pressable>

                  {/* Quick inline Retry / Take Over for failed pieces */}
                  {isFailed && !isExpanded && canDrive ? (
                    <View style={styles.quickActionRow}>
                      <Pressable
                        testID={`run-piece-quick-retry-${piece.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={`Retry ${piece.id}`}
                        disabled={mutating}
                        onPress={() => { void handleRetry(piece); }}
                        style={({ pressed }) => [
                          styles.quickBtn,
                          {
                            backgroundColor: palette.raised,
                            borderColor: palette.border,
                            opacity: mutating ? 0.45 : pressed ? 0.75 : 1,
                          },
                        ]}
                      >
                        <RotateCw size={12} color={palette.ink} strokeWidth={2} />
                        <Text style={[styles.quickBtnText, { color: palette.ink }]}>Retry</Text>
                      </Pressable>
                      <Pressable
                        testID={`run-piece-quick-takeover-${piece.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={`Take over ${piece.id}`}
                        disabled={mutating}
                        onPress={() => { void handleTakeOver(piece); }}
                        style={({ pressed }) => [
                          styles.quickBtn,
                          {
                            backgroundColor: palette.raised,
                            borderColor: palette.border,
                            opacity: mutating ? 0.45 : pressed ? 0.75 : 1,
                          },
                        ]}
                      >
                        <Hand size={12} color={palette.ink} strokeWidth={2} />
                        <Text style={[styles.quickBtnText, { color: palette.ink }]}>Take Over</Text>
                      </Pressable>
                    </View>
                  ) : null}

                  {/* Expanded piece transcript & steering controls */}
                  {isExpanded ? (
                    <View style={styles.expandedBlock}>
                      {workerRef?.sessionId ? (
                        <Pressable
                          testID={`run-piece-transcript-${piece.id}`}
                          accessibilityRole="button"
                          accessibilityLabel={`Open worker transcript for ${piece.id}`}
                          onPress={() => onOpenWorkerSession(workerRef.sessionId, workerRef.tabId)}
                          style={({ pressed }) => [
                            styles.transcriptBtn,
                            {
                              backgroundColor: palette.raised,
                              borderColor: palette.border,
                              opacity: pressed ? 0.76 : 1,
                            },
                          ]}
                        >
                          <View style={styles.transcriptLeft}>
                            <Terminal size={14} color={palette.accent} strokeWidth={2.1} />
                            <Text style={[styles.transcriptText, { color: palette.ink }]} numberOfLines={1}>
                              Open worker transcript · {shortModelName(piece.model)}
                            </Text>
                          </View>
                          <ChevronRight size={15} color={palette.faint} strokeWidth={2} />
                        </Pressable>
                      ) : null}
                      {renderSteeringGrid(piece, false)}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}
      </ScrollView>

      {/* Sticky Merge Pieces Bar or Read-Only Notice */}
      {!canDrive ? (
        <View
          style={[
            styles.footer,
            {
              backgroundColor: palette.card,
              borderTopColor: palette.border,
              paddingBottom: Math.max(insets.bottom, 10) + 6,
            },
          ]}
        >
          <View style={styles.readOnlyRow} testID="run-steering-readonly-banner">
            <Lock size={14} color={palette.muted} strokeWidth={2} />
            <Text style={[styles.readOnlyText, { color: palette.muted }]}>
              {SWARM_ORCHESTRATION_FORBIDDEN_MESSAGE}
            </Text>
          </View>
        </View>
      ) : donePieces.length > 0 && run.state !== "done" ? (
        <View
          testID="run-merge-bar"
          style={[
            styles.footer,
            {
              backgroundColor: palette.card,
              borderTopColor: palette.border,
              paddingBottom: Math.max(insets.bottom, 10) + 6,
            },
          ]}
        >
          <View style={styles.mergeMetaRow}>
            <Text style={[styles.mergeMetaLabel, { color: palette.ink }]}>
              {donePieces.length} verified piece{donePieces.length === 1 ? "" : "s"} ready to merge
            </Text>
            {run.merge?.into ? (
              <Text style={[styles.mergeBranch, { color: palette.muted }]} numberOfLines={1}>
                → {run.merge.into}
              </Text>
            ) : null}
          </View>
          <Button
            testID="run-merge-pieces-btn"
            label={
              mutating || run.mergeUnderWay
                ? "Merging Pieces…"
                : `Merge ${donePieces.length} Verified Piece${donePieces.length === 1 ? "" : "s"}`
            }
            icon={(color) => <GitMerge size={17} color={color} strokeWidth={2.2} />}
            disabled={mutating || Boolean(run.mergeUnderWay)}
            onPress={() => { void handleMerge(); }}
          />
        </View>
      ) : null}

      {/* Send Back Feedback Sheet */}
      <Modal
        visible={sendBackTarget !== null}
        transparent statusBarTranslucent
        animationType="slide"
        onRequestClose={() => setSendBackTarget(null)}
      >
        <Pressable
          accessibilityLabel="Close send back sheet"
          style={styles.backdrop}
          onPress={() => setSendBackTarget(null)}
        />
        <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()}>
          <View
            testID="run-sendback-sheet"
            style={[
              styles.sheet,
              { backgroundColor: palette.card, paddingBottom: Math.max(insets.bottom, 16) + 8 },
            ]}
          >
            <View style={[styles.grabber, { backgroundColor: palette.border }]} />
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: palette.ink }]}>
                Send Back {sendBackTarget?.id}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close"
                onPress={() => setSendBackTarget(null)}
                style={[styles.closeCircle, { backgroundColor: palette.raised }]}
              >
                <X size={15} color={palette.muted} strokeWidth={2.2} />
              </Pressable>
            </View>
            <Text style={[styles.sheetSubtitle, { color: palette.muted }]}>
              Give the worker concrete feedback on what to fix before re-verifying.
            </Text>
            <TextInput
              testID="run-sendback-input"
              accessibilityLabel="Send back feedback"
              value={sendBackNote}
              onChangeText={setSendBackNote}
              multiline
              placeholder="Describe what needs to change…"
              placeholderTextColor={palette.faint}
              style={[
                styles.multilineInput,
                { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
              ]}
            />
            <Button
              testID="run-sendback-submit"
              label={mutating ? "Sending…" : "Send Back to Worker"}
              disabled={mutating}
              onPress={() => { void handleConfirmSendBack(); }}
            />
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Widen Scope Sheet */}
      <Modal
        visible={widenTarget !== null}
        transparent statusBarTranslucent
        animationType="slide"
        onRequestClose={() => setWidenTarget(null)}
      >
        <Pressable
          accessibilityLabel="Close widen scope sheet"
          style={styles.backdrop}
          onPress={() => setWidenTarget(null)}
        />
        <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()}>
          <View
            testID="run-widen-scope-sheet"
            style={[
              styles.sheet,
              { backgroundColor: palette.card, paddingBottom: Math.max(insets.bottom, 16) + 8 },
            ]}
          >
            <View style={[styles.grabber, { backgroundColor: palette.border }]} />
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: palette.ink }]}>
                Widen Scope · {widenTarget?.id}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close"
                onPress={() => setWidenTarget(null)}
                style={[styles.closeCircle, { backgroundColor: palette.raised }]}
              >
                <X size={15} color={palette.muted} strokeWidth={2.2} />
              </Pressable>
            </View>
            <Text style={[styles.sheetSubtitle, { color: palette.muted }]}>
              Add one or more file paths (one per line or comma-separated) that this piece is
              allowed to edit.
            </Text>
            <TextInput
              testID="run-widen-scope-input"
              accessibilityLabel="Paths to allow"
              value={widenInput}
              onChangeText={setWidenInput}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="src-tauri/src/phone/mod.rs"
              placeholderTextColor={palette.faint}
              style={[
                styles.multilineInput,
                styles.monoInput,
                { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
              ]}
            />
            <Button
              testID="run-widen-scope-submit"
              label={mutating ? "Updating Scope…" : "Allow Paths & Resume"}
              disabled={!widenInput.trim() || mutating}
              onPress={() => { void handleConfirmWiden(); }}
            />
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  scroll: { flex: 1 },
  content: { padding: 16, gap: 12, paddingBottom: 24 },
  errorBanner: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  errorBannerText: {
    flex: 1,
    fontSize: 12.5,
    lineHeight: 17,
  },
  pauseBanner: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  pauseText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  progressCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 8,
  },
  progressTrack: {
    height: 8,
    borderRadius: 999,
    overflow: "hidden",
    flexDirection: "row",
    gap: 2,
  },
  progressSeg: {
    height: "100%",
  },
  legendRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  legendItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  legendDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  legendText: {
    fontSize: 11.5,
    fontVariant: ["tabular-nums"],
  },
  spotlightCard: {
    borderRadius: 16,
    borderWidth: 1.5,
    padding: 14,
    gap: 10,
  },
  spotlightTop: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
  },
  spotlightTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 5,
  },
  pieceIdRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  pieceIdPill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  pieceIdText: {
    fontFamily: MONO,
    fontSize: 11.5,
    fontWeight: "700",
  },
  spotlightTitle: {
    fontSize: 15,
    fontWeight: "600",
    flexShrink: 1,
  },
  spotlightDetail: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  statusBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
  },
  statusBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  transcriptBtn: {
    minHeight: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  transcriptLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  transcriptText: {
    fontSize: 12.5,
    fontWeight: "500",
    flexShrink: 1,
  },
  steeringGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  steeringBtn: {
    flexBasis: "47%",
    flexGrow: 1,
    minHeight: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  steeringBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
  listCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  pieceRowWrap: {
    padding: 14,
    gap: 10,
  },
  pieceRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  rowDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    flexShrink: 0,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  rowHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rowTitle: {
    fontSize: 14.5,
    fontWeight: "600",
    flexShrink: 1,
  },
  rowSubtitle: {
    fontSize: 12,
    lineHeight: 16,
  },
  quickActionRow: {
    flexDirection: "row",
    gap: 8,
    paddingLeft: 18,
  },
  quickBtn: {
    minHeight: 32,
    paddingHorizontal: 11,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  quickBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  expandedBlock: {
    gap: 10,
    paddingTop: 2,
  },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 8,
  },
  mergeMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  mergeMetaLabel: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  mergeBranch: {
    fontFamily: MONO,
    fontSize: 11.5,
    flexShrink: 1,
  },
  readOnlyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 4,
  },
  readOnlyText: {
    flex: 1,
    fontSize: 12.5,
    lineHeight: 17,
  },
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.48)",
  },
  sheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    paddingHorizontal: 18,
    paddingTop: 10,
    gap: 12,
  },
  grabber: {
    alignSelf: "center",
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  sheetTitle: {
    fontSize: 16.5,
    fontWeight: "700",
  },
  sheetSubtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
  closeCircle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
  },
  multilineInput: {
    minHeight: 84,
    maxHeight: 160,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    textAlignVertical: "top",
  },
  monoInput: {
    fontFamily: MONO,
  },
});
