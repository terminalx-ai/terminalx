import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type RefreshControlProps,
} from "react-native";
import { ArrowDown, ArrowUp, CornerDownRight, CornerUpLeft, Lock, Search, X } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type {
  RpcMutationResult,
  SanitizedSwarmMember,
  SwarmBoardMessage,
  SwarmPostMessageResult,
} from "@mobile/data/host-api";
import {
  insertMentionToken,
  SWARM_ORCHESTRATION_FORBIDDEN_MESSAGE,
} from "@mobile/data/use-swarm-runs";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { EmptyState } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import {
  formatRelativeTime,
  initialsOf,
  memberStateMeta,
  parseMessageSegments,
  shortModelName,
  toneColors,
} from "./swarm-format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

type BoardFilter = "all" | "mentions" | "decisions" | "done";

export interface SwarmBoardTabProps {
  messages: readonly SwarmBoardMessage[];
  members: readonly SanitizedSwarmMember[];
  mentionTargets: readonly string[];
  canDrive: boolean;
  mutating: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  initialFilterQuery?: string;
  prefillMention?: string | null;
  onConsumedPrefill?: () => void;
  onLoadMore(): Promise<void>;
  onRefreshNewer(): Promise<void>;
  onPostMessage(
    text: string,
    opts?: { replyToSeq?: number },
  ): Promise<RpcMutationResult<SwarmPostMessageResult>>;
  refreshControl?: React.ReactElement<RefreshControlProps>;
}

/**
 * Swarm Board Tab (Superdesign 39.02a):
 * - Search + filter chips (All / @Mentions / Decisions / Done) + cursor pagination ("Load more")
 * - Chronological message cards with @mention highlighting, reply context, tags, and Reply action
 * - Sticky Driver live composer with quick @coordinator / @worker / @all mention chips
 */
export function SwarmBoardTab({
  messages,
  members,
  mentionTargets,
  canDrive,
  mutating,
  hasMore,
  loadingMore,
  initialFilterQuery,
  prefillMention,
  onConsumedPrefill,
  onLoadMore,
  onRefreshNewer,
  onPostMessage,
  refreshControl,
}: SwarmBoardTabProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState(initialFilterQuery ?? "");
  const [filter, setFilter] = useState<BoardFilter>("all");
  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<SwarmBoardMessage | null>(null);
  const [postError, setPostError] = useState<string | null>(null);

  useEffect(() => {
    if (initialFilterQuery !== undefined) {
      setQuery(initialFilterQuery);
    }
  }, [initialFilterQuery]);

  useEffect(() => {
    if (!prefillMention) return;
    setDraft((prev) => insertMentionToken(prev, prefillMention));
    onConsumedPrefill?.();
  }, [prefillMention, onConsumedPrefill]);

  const memberByName = useMemo(() => {
    const map = new Map<string, SanitizedSwarmMember>();
    for (const m of members) map.set(m.name, m);
    return map;
  }, [members]);

  const messageBySeq = useMemo(() => {
    const map = new Map<number, SwarmBoardMessage>();
    for (const msg of messages) map.set(msg.seq, msg);
    return map;
  }, [messages]);

  const visibleMessages = useMemo(
    () => messages.filter((m) => !m.isControl),
    [messages],
  );

  const counts = useMemo(() => {
    let mentions = 0;
    let decisions = 0;
    let done = 0;
    for (const msg of visibleMessages) {
      if (msg.mentions.length > 0 || /@[a-zA-Z0-9._-]+/.test(msg.text)) mentions += 1;
      if ((msg.tags ?? []).some((t) => /decision|contract|plan/i.test(t))) decisions += 1;
      if (msg.isDone || (msg.tags ?? []).some((t) => /done/i.test(t))) done += 1;
    }
    return { all: visibleMessages.length, mentions, decisions, done };
  }, [visibleMessages]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return visibleMessages.filter((msg) => {
      if (filter === "mentions" && msg.mentions.length === 0 && !/@[a-zA-Z0-9._-]+/.test(msg.text)) {
        return false;
      }
      if (filter === "decisions" && !(msg.tags ?? []).some((t) => /decision|contract|plan/i.test(t))) {
        return false;
      }
      if (filter === "done" && !msg.isDone && !(msg.tags ?? []).some((t) => /done/i.test(t))) {
        return false;
      }
      if (!needle) return true;
      return (
        msg.text.toLowerCase().includes(needle)
        || msg.sender.toLowerCase().includes(needle)
        || (msg.tags ?? []).some((t) => t.toLowerCase().includes(needle))
      );
    });
  }, [visibleMessages, filter, query]);

  const accentTone = toneColors(palette, "accent");
  const infoTone = toneColors(palette, "info");
  const warningTone = toneColors(palette, "warning");
  const successTone = toneColors(palette, "success");

  const handleInsertMention = (target: string) => {
    setDraft((prev) => insertMentionToken(prev, target));
  };

  const handleStartReply = (msg: SwarmBoardMessage) => {
    setReplyTo(msg);
    setDraft((prev) => (prev.trim().length === 0 ? insertMentionToken("", msg.sender) : prev));
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || !canDrive || mutating) return;
    setPostError(null);
    const res = await onPostMessage(text, replyTo ? { replyToSeq: replyTo.seq } : undefined);
    if (res.ok) {
      setDraft("");
      setReplyTo(null);
    } else {
      setPostError(res.message);
    }
  };

  const filterChips: readonly { key: BoardFilter; label: string; count: number }[] = [
    { key: "all", label: "All", count: counts.all },
    { key: "mentions", label: "@Mentions", count: counts.mentions },
    { key: "decisions", label: "Decisions", count: counts.decisions },
    { key: "done", label: "Done", count: counts.done },
  ];

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={keyboardAvoidingBehavior()}
      testID="swarm-board-tab"
    >
      {/* Search & Filter Strip */}
      <View style={[styles.filterBar, { borderBottomColor: palette.border, backgroundColor: palette.page }]}>
        <View style={styles.searchRow}>
          <View style={[styles.searchBox, { backgroundColor: palette.raised, borderColor: palette.border }]}>
            <Search size={15} color={palette.muted} strokeWidth={2} />
            <TextInput
              accessibilityLabel="Filter board messages"
              testID="swarm-board-search"
              value={query}
              onChangeText={setQuery}
              placeholder="Filter board messages…"
              placeholderTextColor={palette.faint}
              style={[styles.searchInput, { color: palette.ink }]}
            />
            {query ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Clear search"
                onPress={() => setQuery("")}
                hitSlop={8}
              >
                <X size={14} color={palette.muted} strokeWidth={2.2} />
              </Pressable>
            ) : null}
          </View>

          <Pressable
            testID="swarm-board-sync-button"
            accessibilityRole="button"
            accessibilityLabel={hasMore ? "Load more board messages" : "Sync latest board messages"}
            disabled={loadingMore}
            onPress={() => {
              void (hasMore ? onLoadMore() : onRefreshNewer());
            }}
            style={({ pressed }) => [
              styles.syncButton,
              {
                backgroundColor: accentTone.bg,
                borderColor: accentTone.border,
                opacity: loadingMore ? 0.5 : pressed ? 0.78 : 1,
              },
            ]}
          >
            {loadingMore ? (
              <ActivityIndicator size="small" color={accentTone.fg} />
            ) : (
              <ArrowDown size={13} color={accentTone.fg} strokeWidth={2.2} />
            )}
            <Text style={[styles.syncButtonText, { color: accentTone.fg }]}>
              {hasMore ? "Load more" : "Sync"}
            </Text>
          </Pressable>
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterChips}>
          {filterChips.map((chip) => {
            const active = filter === chip.key;
            return (
              <Pressable
                key={chip.key}
                testID={`swarm-board-filter-${chip.key}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setFilter(chip.key)}
                style={[
                  styles.filterChip,
                  {
                    backgroundColor: active ? palette.ink : palette.card,
                    borderColor: active ? palette.ink : palette.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.filterChipText,
                    { color: active ? palette.page : palette.muted },
                  ]}
                >
                  {chip.label} · {chip.count}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      {/* Chronological Feed */}
      <ScrollView
        style={styles.feed}
        contentContainerStyle={styles.feedContent}
        keyboardShouldPersistTaps="handled"
        refreshControl={refreshControl}
      >
        {filtered.length === 0 ? (
          <EmptyState
            title={query || filter !== "all" ? "No matching messages" : "Board is quiet"}
            detail={
              query || filter !== "all"
                ? "Try clearing your search or switching back to All."
                : "Messages posted by the coordinator, workers, or you will stream here live."
            }
          />
        ) : (
          filtered.map((msg) => {
            const senderMember = memberByName.get(msg.sender);
            const senderMeta = senderMember ? memberStateMeta(senderMember.state) : null;
            const isCoordinator = msg.sender === "coordinator";
            const avatarTone = isCoordinator
              ? accentTone
              : senderMeta
                ? toneColors(palette, senderMeta.tone)
                : infoTone;
            const isWaitingHighlight = senderMember?.state === "waiting" || senderMember?.state === "blocked";
            const parentMsg = msg.replyToSeq !== undefined ? messageBySeq.get(msg.replyToSeq) : undefined;
            const segments = parseMessageSegments(msg.text);

            return (
              <View
                key={msg.seq}
                testID={`swarm-board-msg-${msg.seq}`}
                style={[
                  styles.msgCard,
                  {
                    backgroundColor: palette.card,
                    borderColor: isWaitingHighlight ? warningTone.border : palette.border,
                  },
                ]}
              >
                {msg.replyToSeq !== undefined ? (
                  <View style={[styles.replyHeader, { borderBottomColor: palette.border }]}>
                    <CornerDownRight size={12} color={palette.muted} strokeWidth={2} />
                    <Text style={[styles.replyHeaderText, { color: palette.muted }]} numberOfLines={1}>
                      Replying to #{msg.replyToSeq}
                      {parentMsg ? ` @${parentMsg.sender}` : ""}
                    </Text>
                  </View>
                ) : null}

                <View style={styles.msgHeader}>
                  <View style={styles.msgAuthorRow}>
                    <View
                      style={[
                        styles.avatar,
                        { backgroundColor: avatarTone.bg, borderColor: avatarTone.border },
                      ]}
                    >
                      <Text style={[styles.avatarText, { color: avatarTone.fg }]}>
                        {initialsOf(msg.sender)}
                      </Text>
                    </View>
                    <View style={styles.authorMeta}>
                      <Text style={[styles.authorHandle, { color: palette.ink }]} numberOfLines={1}>
                        @{msg.sender}
                      </Text>
                      {senderMember?.model ? (
                        <View style={[styles.modelChip, { backgroundColor: palette.raised }]}>
                          <Text style={[styles.modelChipText, { color: palette.muted }]} numberOfLines={1}>
                            {shortModelName(senderMember.model)}
                          </Text>
                        </View>
                      ) : null}
                      {isWaitingHighlight && senderMeta ? (
                        <View style={[styles.modelChip, { backgroundColor: warningTone.bg }]}>
                          <Text style={[styles.modelChipText, { color: warningTone.fg }]}>
                            {senderMeta.label}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </View>

                  <Text style={[styles.seqText, { color: palette.faint }]}>
                    #{msg.seq}
                    {msg.createdAt ? ` · ${formatRelativeTime(msg.createdAt)}` : ""}
                  </Text>
                </View>

                <Text style={[styles.msgBody, { color: palette.ink }]}>
                  {segments.map((seg, i) => {
                    if (seg.kind === "mention") {
                      return (
                        <Text
                          key={i}
                          style={[
                            styles.mentionInline,
                            { color: palette.accent, backgroundColor: accentTone.bg },
                          ]}
                        >
                          {seg.value}
                        </Text>
                      );
                    }
                    if (seg.kind === "code") {
                      return (
                        <Text key={i} style={[styles.codeInline, { color: palette.muted }]}>
                          {seg.value}
                        </Text>
                      );
                    }
                    return <Text key={i}>{seg.value}</Text>;
                  })}
                </Text>

                <View style={styles.msgFooter}>
                  <View style={styles.tagsRow}>
                    {msg.isDone ? (
                      <View style={[styles.tagPill, { backgroundColor: successTone.bg }]}>
                        <Text style={[styles.tagText, { color: successTone.fg }]}>done</Text>
                      </View>
                    ) : null}
                    {(msg.tags ?? []).map((tag) => (
                      <View key={tag} style={[styles.tagPill, { backgroundColor: infoTone.bg }]}>
                        <Text style={[styles.tagText, { color: infoTone.fg }]}>{tag}</Text>
                      </View>
                    ))}
                  </View>

                  {canDrive ? (
                    <Pressable
                      testID={`swarm-board-reply-${msg.seq}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Reply to message ${msg.seq} from ${msg.sender}`}
                      onPress={() => handleStartReply(msg)}
                      style={({ pressed }) => [styles.replyBtn, { opacity: pressed ? 0.65 : 1 }]}
                    >
                      <CornerUpLeft size={13} color={palette.muted} strokeWidth={2} />
                      <Text style={[styles.replyBtnText, { color: palette.muted }]}>Reply</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            );
          })
        )}

        {hasMore ? (
          <Pressable
            testID="swarm-board-load-more"
            accessibilityRole="button"
            accessibilityLabel="Load more messages"
            disabled={loadingMore}
            onPress={() => { void onLoadMore(); }}
            style={({ pressed }) => [
              styles.loadMoreBtn,
              {
                backgroundColor: palette.card,
                borderColor: palette.border,
                opacity: loadingMore ? 0.5 : pressed ? 0.78 : 1,
              },
            ]}
          >
            <Text style={[styles.loadMoreText, { color: palette.accent }]}>
              {loadingMore ? "Loading more…" : "Load more messages"}
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>

      {/* Sticky Composer Footer */}
      <View
        style={[
          styles.composer,
          {
            backgroundColor: palette.card,
            borderTopColor: palette.border,
            paddingBottom: Math.max(insets.bottom, 10) + 6,
          },
        ]}
      >
        {!canDrive ? (
          <View style={styles.readOnlyRow} testID="swarm-board-readonly-banner">
            <Lock size={14} color={palette.muted} strokeWidth={2} />
            <Text style={[styles.readOnlyText, { color: palette.muted }]}>
              {SWARM_ORCHESTRATION_FORBIDDEN_MESSAGE}
            </Text>
          </View>
        ) : (
          <>
            {replyTo ? (
              <View style={styles.replyContext} testID="swarm-composer-reply-context">
                <View style={styles.replyContextLeft}>
                  <CornerUpLeft size={12} color={palette.accent} strokeWidth={2.2} />
                  <Text style={[styles.replyContextText, { color: palette.muted }]} numberOfLines={1}>
                    Replying to{" "}
                    <Text style={[styles.replyContextTarget, { color: palette.ink }]}>
                      #{replyTo.seq} @{replyTo.sender}
                    </Text>
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Clear reply"
                  onPress={() => setReplyTo(null)}
                  hitSlop={8}
                >
                  <X size={14} color={palette.muted} strokeWidth={2.2} />
                </Pressable>
              </View>
            ) : null}

            {/* Quick @mention chips */}
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.mentionChips}
            >
              {mentionTargets.map((target) => {
                const member = memberByName.get(target);
                const stateDotColor = member
                  ? toneColors(palette, memberStateMeta(member.state).tone).fg
                  : target === "coordinator"
                    ? palette.info
                    : null;
                const isHighlighted = replyTo?.sender === target;
                return (
                  <Pressable
                    key={target}
                    testID={`swarm-mention-chip-${target}`}
                    accessibilityRole="button"
                    accessibilityLabel={`Insert @${target}`}
                    onPress={() => handleInsertMention(target)}
                    style={({ pressed }) => [
                      styles.mentionChip,
                      {
                        backgroundColor: isHighlighted ? accentTone.bg : palette.raised,
                        borderColor: isHighlighted ? accentTone.border : palette.border,
                        opacity: pressed ? 0.72 : 1,
                      },
                    ]}
                  >
                    {stateDotColor ? (
                      <View style={[styles.chipDot, { backgroundColor: stateDotColor }]} />
                    ) : null}
                    <Text
                      style={[
                        styles.mentionChipText,
                        { color: isHighlighted ? accentTone.fg : target === "all" ? palette.muted : palette.ink },
                      ]}
                    >
                      @{target}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>

            {postError ? (
              <Text accessibilityRole="alert" style={[styles.errorText, { color: palette.danger }]}>
                {postError}
              </Text>
            ) : null}

            <View style={styles.inputRow}>
              <TextInput
                testID="swarm-board-composer-input"
                accessibilityLabel="Post to swarm board"
                value={draft}
                onChangeText={setDraft}
                multiline
                placeholder="Post update or @mention a worker…"
                placeholderTextColor={palette.faint}
                style={[
                  styles.composerInput,
                  {
                    backgroundColor: palette.raised,
                    borderColor: palette.border,
                    color: palette.ink,
                  },
                ]}
              />
              <Pressable
                testID="swarm-board-send-button"
                accessibilityRole="button"
                accessibilityLabel="Post to swarm board"
                disabled={!draft.trim() || mutating}
                onPress={() => { void handleSend(); }}
                style={({ pressed }) => [
                  styles.sendBtn,
                  {
                    backgroundColor: palette.accent,
                    opacity: !draft.trim() || mutating ? 0.42 : pressed ? 0.78 : 1,
                  },
                ]}
              >
                {mutating ? (
                  <ActivityIndicator size="small" color={palette.accentInk} />
                ) : (
                  <ArrowUp size={20} color={palette.accentInk} strokeWidth={2.4} />
                )}
              </Pressable>
            </View>
          </>
        )}
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  filterBar: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchBox: {
    flex: 1,
    minHeight: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 13.5,
    paddingVertical: 6,
  },
  syncButton: {
    minHeight: 38,
    paddingHorizontal: 11,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  syncButtonText: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  filterChips: {
    gap: 6,
  },
  filterChip: {
    minHeight: 30,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  filterChipText: {
    fontSize: 12.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  feed: { flex: 1 },
  feedContent: { padding: 16, gap: 12, paddingBottom: 24 },
  msgCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 8,
  },
  replyHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingBottom: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  replyHeaderText: {
    fontFamily: MONO,
    fontSize: 11.5,
    flexShrink: 1,
  },
  msgHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  msgAuthorRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  avatar: {
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  avatarText: {
    fontSize: 11.5,
    fontWeight: "700",
  },
  authorMeta: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  authorHandle: {
    fontFamily: MONO,
    fontSize: 13.5,
    fontWeight: "600",
  },
  modelChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  modelChipText: {
    fontSize: 11,
    fontWeight: "600",
  },
  seqText: {
    fontFamily: MONO,
    fontSize: 11.5,
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  msgBody: {
    fontSize: 14,
    lineHeight: 21,
  },
  mentionInline: {
    fontFamily: MONO,
    fontSize: 12.5,
    fontWeight: "600",
  },
  codeInline: {
    fontFamily: MONO,
    fontSize: 12.5,
  },
  msgFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 2,
  },
  tagsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    flex: 1,
  },
  tagPill: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  tagText: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  replyBtn: {
    minHeight: 30,
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  replyBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  loadMoreBtn: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  loadMoreText: {
    fontSize: 14,
    fontWeight: "600",
  },
  composer: {
    paddingHorizontal: 16,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8,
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
  replyContext: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 2,
  },
  replyContextLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  replyContextText: {
    fontSize: 12,
    flexShrink: 1,
  },
  replyContextTarget: {
    fontFamily: MONO,
    fontWeight: "600",
  },
  mentionChips: {
    gap: 6,
    paddingBottom: 2,
  },
  mentionChip: {
    minHeight: 30,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  chipDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  mentionChipText: {
    fontFamily: MONO,
    fontSize: 12,
    fontWeight: "600",
  },
  errorText: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
  },
  composerInput: {
    flex: 1,
    minHeight: 44,
    maxHeight: 120,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14.5,
    textAlignVertical: "top",
  },
  sendBtn: {
    width: 44,
    height: 44,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
});
