import { useMemo, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View, type RefreshControlProps } from "react-native";
import {
  Activity,
  AtSign,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  GitFork,
  Loader2,
  Lock,
  MessageSquare,
} from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type {
  SanitizedSwarmMember,
  SanitizedSwarmOverview,
  SwarmBoardMessage,
} from "@mobile/data/host-api";
import { EmptyState } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { openable, useMemberPlace, worksElsewhere } from "./member-place";
import {
  buildMentionEdges,
  buildSwarmDagStages,
  memberStateMeta,
  shortModelName,
  toneColors,
  type SwarmDagNode,
} from "./swarm-format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

type GraphSubMode = "dag" | "mentions" | "handoffs";

export interface SwarmGraphTabProps {
  swarm: SanitizedSwarmOverview;
  members: readonly SanitizedSwarmMember[];
  messages: readonly SwarmBoardMessage[];
  head: number;
  onMessageWorker(workerName: string): void;
  onInspectMember(member: SanitizedSwarmMember): void;
  refreshControl?: React.ReactElement<RefreshControlProps>;
}

/**
 * Swarm Mobile Graph & DAG Dependency View (Superdesign 39.02c):
 * - Sub-mode switcher: DAG / Mentions / Handoffs
 * - Compact seq replay scrubber (Live or stepped seq inspection)
 * - Interactive stage-grouped DAG list + sticky Tap-to-Inspect worker footer
 */
export function SwarmGraphTab({
  swarm,
  members,
  messages,
  head,
  onMessageWorker,
  onInspectMember,
  refreshControl,
}: SwarmGraphTabProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [subMode, setSubMode] = useState<GraphSubMode>("dag");
  const [scrubSeq, setScrubSeq] = useState<number | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedMemberName, setSelectedMemberName] = useState<string | null>(null);

  const maxSeq = Math.max(head, messages[messages.length - 1]?.seq ?? 0, swarm.latestSeq ?? 0);
  const effectiveSeq = scrubSeq === null ? maxSeq : Math.min(scrubSeq, maxSeq);
  const isLive = scrubSeq === null || scrubSeq >= maxSeq;

  const scrubbedMessages = useMemo(
    () => (isLive ? messages : messages.filter((m) => m.seq <= effectiveSeq)),
    [messages, isLive, effectiveSeq],
  );

  const stages = useMemo(() => buildSwarmDagStages(swarm, members), [swarm, members]);
  const mentionEdges = useMemo(() => buildMentionEdges(scrubbedMessages), [scrubbedMessages]);
  const handoffEdges = useMemo(
    () => mentionEdges.filter((e) => e.isHandoff),
    [mentionEdges],
  );

  const placeOf = useMemberPlace(members);
  const memberByName = useMemo(() => {
    const map = new Map<string, SanitizedSwarmMember>();
    for (const m of members) map.set(m.name, m);
    return map;
  }, [members]);

  const selectedMember: SanitizedSwarmMember | null = useMemo(() => {
    if (selectedMemberName) {
      return memberByName.get(selectedMemberName) ?? null;
    }
    if (selectedNodeId) {
      for (const stage of stages) {
        const found = stage.nodes.find((n) => n.id === selectedNodeId);
        if (found?.member) return found.member;
        if (found?.owner) return memberByName.get(found.owner) ?? null;
      }
    }
    return members.find((m) => m.name !== "coordinator" && m.state !== "killed") ?? members[0] ?? null;
  }, [selectedMemberName, selectedNodeId, stages, memberByName, members]);

  const scrubRatio = maxSeq > 0 ? Math.min(100, Math.max(0, Math.round((effectiveSeq / maxSeq) * 100))) : 100;

  const stepScrub = (delta: number) => {
    if (maxSeq <= 0) return;
    const next = Math.max(1, Math.min(maxSeq, effectiveSeq + delta));
    setScrubSeq(next >= maxSeq ? null : next);
  };

  const renderNodeIcon = (node: SwarmDagNode) => {
    const tone = toneColors(palette, node.tone);
    const icon =
      node.tone === "success" ? (
        <CheckCircle2 size={17} color={tone.fg} strokeWidth={2.1} />
      ) : node.tone === "warning" ? (
        <Clock size={17} color={tone.fg} strokeWidth={2.1} />
      ) : node.tone === "info" ? (
        <Loader2 size={17} color={tone.fg} strokeWidth={2.1} />
      ) : (
        <Lock size={16} color={tone.fg} strokeWidth={2} />
      );
    return (
      <View style={[styles.nodeIcon, { backgroundColor: tone.bg }]}>
        {icon}
      </View>
    );
  };

  const selectedMeta = selectedMember ? memberStateMeta(selectedMember.state) : null;
  const selectedTone = selectedMeta ? toneColors(palette, selectedMeta.tone) : null;
  const accentTone = toneColors(palette, "accent");

  return (
    <View style={styles.container} testID="swarm-graph-tab">
      {/* Sub-mode Switcher & Replay Scrubber */}
      <View style={[styles.controlsBar, { borderBottomColor: palette.border, backgroundColor: palette.page }]}>
        <View style={[styles.segmented, { backgroundColor: palette.raised }]}>
          {(
            [
              { key: "dag", label: "DAG", icon: GitFork },
              { key: "mentions", label: "Mentions", icon: AtSign },
              { key: "handoffs", label: "Handoffs", icon: Activity },
            ] as const
          ).map(({ key, label, icon: Icon }) => {
            const active = subMode === key;
            return (
              <Pressable hitSlop={5}
                key={key}
                testID={`swarm-graph-mode-${key}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setSubMode(key)}
                style={[
                  styles.segmentBtn,
                  active && {
                    backgroundColor: palette.thumb,
                  },
                ]}
              >
                <Icon size={13} color={active ? palette.accent : palette.muted} strokeWidth={2.2} />
                <Text
                  style={[
                    styles.segmentText,
                    { color: active ? palette.ink : palette.muted, fontWeight: active ? "600" : "500" },
                  ]}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* Compact Replay Scrubber */}
        <View style={[styles.scrubber, { backgroundColor: palette.card, borderColor: palette.border }]}>
          <Pressable hitSlop={8}
            testID="swarm-scrubber-prev"
            accessibilityRole="button"
            accessibilityLabel="Previous sequence step"
            disabled={effectiveSeq <= 1}
            onPress={() => stepScrub(-1)}
            style={({ pressed }) => [
              styles.scrubStepBtn,
              { backgroundColor: palette.raised, opacity: effectiveSeq <= 1 ? 0.4 : 1, transform: [{ scale: pressed ? 0.97 : 1 }] },
            ]}
          >
            <ChevronLeft size={14} color={palette.ink} strokeWidth={2.2} />
          </Pressable>

          <View style={[styles.scrubTrack, { backgroundColor: palette.raised }]}>
            <View
              style={[
                styles.scrubFill,
                { width: `${scrubRatio}%`, backgroundColor: palette.accent },
              ]}
            />
          </View>

          <Pressable hitSlop={8}
            testID="swarm-scrubber-next"
            accessibilityRole="button"
            accessibilityLabel="Next sequence step"
            disabled={isLive}
            onPress={() => stepScrub(1)}
            style={({ pressed }) => [
              styles.scrubStepBtn,
              { backgroundColor: palette.raised, opacity: isLive ? 0.4 : 1, transform: [{ scale: pressed ? 0.97 : 1 }] },
            ]}
          >
            <ChevronRight size={14} color={palette.ink} strokeWidth={2.2} />
          </Pressable>

          <Pressable
            testID="swarm-scrubber-live"
            accessibilityRole="button"
            accessibilityLabel={isLive ? "Live sequence" : "Jump to live sequence"}
            onPress={() => setScrubSeq(null)}
            hitSlop={6}
          >
            <Text
              style={[
                styles.scrubLabel,
                { color: isLive ? palette.success : palette.warning },
              ]}
            >
              Seq {effectiveSeq}/{maxSeq} · {isLive ? "Live" : "Replay"}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* Main Graph / Mentions / Handoffs List */}
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        refreshControl={refreshControl}
      >
        {subMode === "dag" ? (
          stages.length === 0 ? (
            <EmptyState
              title="No dependency graph yet"
              detail="As tasks and agents are added to this team, their dependency stages appear here."
            />
          ) : (
            stages.map((stage, stageIdx) => {
              const doneInStage = stage.nodes.filter((n) => n.tone === "success").length;
              return (
                <View key={stage.stage} style={styles.stageBlock}>
                  {stageIdx > 0 ? (
                    <View style={styles.connectorRow}>
                      <View style={[styles.connectorLine, { backgroundColor: accentTone.border }]} />
                      <Text style={[styles.connectorText, { color: palette.muted }]}>
                        ↳ Stage {stage.stage} dependencies
                      </Text>
                    </View>
                  ) : null}

                  <View style={styles.stageHeader}>
                    <Text style={[styles.stageTitle, { color: palette.muted }]}>
                      Stage {stage.stage}
                    </Text>
                    <Text
                      style={[
                        styles.stageMeta,
                        { color: doneInStage === stage.nodes.length ? palette.success : palette.info },
                      ]}
                    >
                      {doneInStage}/{stage.nodes.length} done
                    </Text>
                  </View>

                  {stage.nodes.map((node) => {
                    const isSelected =
                      selectedNodeId === node.id
                      || (!selectedNodeId && selectedMember?.name && node.owner === selectedMember.name);
                    const nodeTone = toneColors(palette, node.tone);
                    return (
                      <Pressable
                        key={node.id}
                        testID={`swarm-dag-node-${node.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${node.title}, ${node.statusLabel}`}
                        accessibilityState={{ selected: Boolean(isSelected) }}
                        onPress={() => {
                          setSelectedNodeId(node.id);
                          setSelectedMemberName(node.owner ?? null);
                        }}
                        style={({ pressed }) => [
                          styles.nodeCard,
                          {
                            backgroundColor: isSelected ? palette.selected : palette.card,
                            borderColor: isSelected ? palette.accent : palette.border,
                            borderWidth: isSelected ? 1.5 : StyleSheet.hairlineWidth,
                            transform: [{ scale: pressed ? 0.97 : 1 }],
                          },
                        ]}
                      >
                        {renderNodeIcon(node)}
                        <View style={styles.nodeBody}>
                          <Text style={[styles.nodeTitle, { color: palette.ink }]} numberOfLines={1}>
                            {node.title}
                          </Text>
                          <View style={styles.nodeMetaRow}>
                            {node.owner ? (
                              <Text style={[styles.ownerMono, { color: palette.accent }]}>
                                @{node.owner}
                              </Text>
                            ) : null}
                            <Text style={[styles.nodeStatusText, { color: nodeTone.fg }]}>
                              {node.statusLabel}
                            </Text>
                            {node.dependsOn.length > 0 ? (
                              <Text style={[styles.nodeDeps, { color: palette.muted }]} numberOfLines={1}>
                                ← {node.dependsOn.join(", ")}
                              </Text>
                            ) : node.dependents.length > 0 ? (
                              <Text style={[styles.nodeDeps, { color: palette.muted }]} numberOfLines={1}>
                                Unblocks {node.dependents.length}
                              </Text>
                            ) : null}
                          </View>
                        </View>
                        <ChevronRight
                          size={17}
                          color={isSelected ? palette.accent : palette.faint}
                          strokeWidth={2}
                        />
                      </Pressable>
                    );
                  })}
                </View>
              );
            })
          )
        ) : (
          (() => {
            const list = subMode === "mentions" ? mentionEdges : handoffEdges;
            if (list.length === 0) {
              return (
                <EmptyState
                  title={subMode === "mentions" ? "No @mention edges yet" : "No handoffs recorded yet"}
                  detail={
                    subMode === "mentions"
                      ? "Board @mentions between team members appear here as directed edges."
                      : "Completed updates and handoffs between agents appear here."
                  }
                />
              );
            }
            return list.map((edge) => {
              const targetSelected = selectedMember?.name === edge.to;
              return (
                <Pressable
                  key={edge.key}
                  testID={`swarm-edge-${edge.key}`}
                  accessibilityRole="button"
                  accessibilityLabel={`${edge.from} mentioned ${edge.to} ${edge.count} times`}
                  onPress={() => {
                    setSelectedNodeId(null);
                    setSelectedMemberName(memberByName.has(edge.to) ? edge.to : edge.from);
                  }}
                  style={({ pressed }) => [
                    styles.edgeCard,
                    {
                      backgroundColor: targetSelected ? palette.selected : palette.card,
                      borderColor: targetSelected ? palette.accent : palette.border,
                      transform: [{ scale: pressed ? 0.97 : 1 }],
                    },
                  ]}
                >
                  <View style={styles.edgeHeader}>
                    <Text style={[styles.ownerMono, { color: palette.ink }]}>
                      @{edge.from} → <Text style={{ color: palette.accent }}>@{edge.to}</Text>
                    </Text>
                    <View style={[styles.countPill]}>
                      <Text style={[styles.countPillText, { color: accentTone.fg }]}>
                        {edge.count}× · #{edge.latestSeq}
                      </Text>
                    </View>
                  </View>
                  <Text style={[styles.edgeExcerpt, { color: palette.muted }]} numberOfLines={2}>
                    {edge.latestText}
                  </Text>
                </Pressable>
              );
            });
          })()
        )}
      </ScrollView>

      {/* Sticky Tap-to-Inspect Worker Drawer */}
      {selectedMember && selectedMeta && selectedTone ? (
        <View
          testID="swarm-graph-inspector"
          style={[
            styles.inspector,
            {
              backgroundColor: palette.card,
              borderTopColor: palette.border,
              paddingBottom: Math.max(insets.bottom, 10) + 6,
            },
          ]}
        >
          <View style={styles.inspectorTop}>
            <View style={styles.inspectorTitles}>
              <View style={styles.inspectorNameRow}>
                <Text style={[styles.inspectorName, { color: palette.ink }]}>
                  @{selectedMember.name}
                </Text>
                <View style={[styles.stateBadge]}>
                  <Text style={[styles.stateBadgeText, { color: selectedTone.fg }]}>
                    {selectedMeta.label}
                  </Text>
                </View>
              </View>
              <Text style={[styles.inspectorSlice, { color: palette.muted }]} numberOfLines={1}>
                Owns: {selectedMember.ownedSlice || selectedMember.workspaceMode}
              </Text>
              {placeOf(selectedMember) ? (
                <Text style={[styles.inspectorSlice, { color: palette.muted }]} numberOfLines={2}>
                  {placeOf(selectedMember)}
                </Text>
              ) : null}
            </View>
            <Text style={[styles.inspectorModel, { color: palette.muted }]}>
              {shortModelName(selectedMember.model)}
            </Text>
          </View>

          <View style={styles.inspectorActions}>
            <Pressable hitSlop={1}
              testID="swarm-graph-message-worker"
              accessibilityRole="button"
              accessibilityLabel={`Message ${selectedMember.name} on board`}
              onPress={() => onMessageWorker(selectedMember.name)}
              style={({ pressed }) => [
                styles.inspectorBtn,
                {
                  backgroundColor: palette.raised,
                  borderColor: palette.border,
                  borderWidth: StyleSheet.hairlineWidth,
                  transform: [{ scale: pressed ? 0.97 : 1 }],
                },
              ]}
            >
              <MessageSquare size={15} color={palette.ink} strokeWidth={2} />
              <Text style={[styles.inspectorBtnText, { color: palette.ink }]}>Message</Text>
            </Pressable>

            <Pressable hitSlop={1}
              testID="swarm-graph-open-session"
              accessibilityRole="button"
              accessibilityLabel={worksElsewhere(selectedMember) ? `See messages of ${selectedMember.name}` : `Open session for ${selectedMember.name}`}
              onPress={() => onInspectMember(openable(selectedMember))}
              style={({ pressed }) => [
                styles.inspectorBtn,
                {
                  backgroundColor: palette.accent,
                  transform: [{ scale: pressed ? 0.97 : 1 }],
                },
              ]}
            >
              {worksElsewhere(selectedMember) ? null : <ExternalLink size={15} color={palette.accentInk} strokeWidth={2.2} />}
              <Text style={[styles.inspectorBtnText, { color: palette.accentInk }]}>
                {worksElsewhere(selectedMember) ? "See messages" : "Open session"}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  controlsBar: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  segmented: {
    flexDirection: "row",
    padding: 3,
    borderRadius: 12,
    gap: 4,
  },
  segmentBtn: {
    flex: 1,
    minHeight: 34,
    borderRadius: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  segmentText: {
    fontSize: 13,
  },
  scrubber: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  scrubStepBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  scrubTrack: {
    flex: 1,
    height: 5,
    borderRadius: 999,
    overflow: "hidden",
  },
  scrubFill: {
    height: "100%",
    borderRadius: 999,
  },
  scrubLabel: {
    fontFamily: MONO,
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  scroll: { flex: 1 },
  content: { padding: 16, gap: 12, paddingBottom: 24 },
  stageBlock: { gap: 8 },
  connectorRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingLeft: 18,
  },
  connectorLine: {
    width: 2,
    height: 16,
    borderRadius: 1,
  },
  connectorText: {
    fontFamily: MONO,
    fontSize: 12,
  },
  stageHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  stageTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  stageMeta: {
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  nodeCard: {
    borderRadius: 14,
    padding: 13,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  nodeIcon: {
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  nodeBody: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  nodeTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  nodeMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  ownerMono: {
    fontFamily: MONO,
    fontSize: 12,
    fontWeight: "600",
  },
  nodeStatusText: {
    fontSize: 12,
    fontWeight: "600",
  },
  nodeDeps: {
    fontSize: 12,
    flexShrink: 1,
  },
  edgeCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 13,
    gap: 6,
  },
  edgeHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  countPill: {  },
  countPillText: {
    fontFamily: MONO,
    fontSize: 12,
    fontWeight: "600",
  },
  edgeExcerpt: {
    fontSize: 13,
    lineHeight: 18,
  },
  inspector: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 10,
  },
  inspectorTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  inspectorTitles: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  inspectorNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  inspectorName: {
    fontFamily: MONO,
    fontSize: 15,
    fontWeight: "600",
  },
  inspectorSlice: {
    fontFamily: MONO,
    fontSize: 12,
  },
  inspectorModel: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 0,
  },
  stateBadge: {  },
  stateBadgeText: {
    fontSize: 12,
    fontWeight: "600",
  },
  inspectorActions: {
    flexDirection: "row",
    gap: 8,
  },
  inspectorBtn: {
    flex: 1,
    minHeight: 42,
    borderRadius: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  inspectorBtnText: {
    fontSize: 15,
    fontWeight: "600",
  },
});
