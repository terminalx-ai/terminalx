/**
 * PRO-634: PR Conversation & Inline Review Threads Sheet (Superdesign 34.03a).
 *
 * Displays inline review threads with file:line headers, diff hunks, threaded
 * comments, Driver-only reply composer (with optional Resolve), general PR
 * conversation activity, and sticky "Send unresolved threads to agent" CTA.
 */
import { useEffect, useMemo, useState } from "react";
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
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Check, FileCode2, MessageSquare, Send, Sparkles, X } from "lucide-react-native";
import type { PrReviewThread, PullRequest } from "../../data/phase2-types";
import type { PrSyncController } from "../../data/use-pr-sync";
import { useTheme } from "../../ui/theme";
import { MONO_FONT } from "../CodeView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

export interface PrThreadsSheetProps {
  visible: boolean;
  pr: PullRequest | null;
  prSync: PrSyncController;
  onSendUnresolvedToAgent?: (threads: readonly PrReviewThread[]) => Promise<void> | void;
  onClose: () => void;
}

export function PrThreadsSheet({
  visible,
  pr,
  prSync,
  onSendUnresolvedToAgent,
  onClose,
}: PrThreadsSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [filter, setFilter] = useState<"unresolved" | "all">("unresolved");
  const [replyTargetId, setReplyTargetId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState("");
  const [resolveOnReply, setResolveOnReply] = useState(false);
  const [generalComment, setGeneralComment] = useState("");
  const [loadingThreads, setLoadingThreads] = useState(false);
  const [sendingToAgent, setSendingToAgent] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!visible || !pr?.url) return;
    let active = true;
    setLoadingThreads(true);
    setNotice(null);
    void Promise.all([
      prSync.loadConversation(pr.url),
      prSync.loadReviewThreads(pr.url, false),
    ]).finally(() => {
      if (active) setLoadingThreads(false);
    });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, pr?.url]);

  const allThreads = useMemo(() => prSync.reviewThreads?.threads ?? [], [prSync.reviewThreads]);
  const unresolvedThreads = useMemo(
    () => allThreads.filter((thread) => !thread.isResolved),
    [allThreads],
  );
  const visibleThreads = filter === "unresolved" ? unresolvedThreads : allThreads;
  const activity = prSync.conversation?.activity ?? [];
  const canDrive = prSync.canMutate;

  if (!visible || !pr) return null;

  const handleReplySubmit = async (thread: PrReviewThread) => {
    const body = replyText.trim();
    if (!body || !pr.url) return;
    setNotice(null);
    const res = await prSync.replyToThread(pr.url, thread.id, body, resolveOnReply);
    if (res.ok) {
      setReplyText("");
      setReplyTargetId(null);
      setResolveOnReply(false);
      setNotice(resolveOnReply ? "Replied and resolved thread." : "Reply posted.");
      void prSync.loadReviewThreads(pr.url, false);
    }
  };

  const handleGeneralComment = async () => {
    const body = generalComment.trim();
    if (!body) return;
    setNotice(null);
    const res = await prSync.commentOnPr(pr.number, body);
    if (res.ok) {
      setGeneralComment("");
      setNotice("Comment posted to PR conversation.");
      void prSync.loadConversation(pr.url);
    }
  };

  const handleSendToAgent = async () => {
    if (!onSendUnresolvedToAgent || unresolvedThreads.length === 0) return;
    setSendingToAgent(true);
    setNotice(null);
    try {
      await onSendUnresolvedToAgent(unresolvedThreads);
      setNotice(`Sent ${unresolvedThreads.length} unresolved thread${unresolvedThreads.length === 1 ? "" : "s"} to agent.`);
    } finally {
      setSendingToAgent(false);
    }
  };

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={[
          styles.container,
          { backgroundColor: palette.page, paddingTop: insets.top + 8, paddingBottom: insets.bottom },
        ]}
      >
        <View style={[styles.header, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
          <View style={styles.headerMeta}>
            <Text style={[styles.title, { color: palette.ink }]}>
              PR #{pr.number} · Conversation &amp; Threads
            </Text>
            <Text style={[styles.subtitle, { color: palette.muted }]}>
              {unresolvedThreads.length} unresolved · {allThreads.length} total threads
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close PR threads"
            onPress={onClose}
            style={[styles.iconBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <X size={16} color={palette.ink} />
          </Pressable>
        </View>

        <View style={[styles.filterBar, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
          <Pressable
            accessibilityRole="tab"
            accessibilityLabel="Unresolved threads"
            accessibilityState={{ selected: filter === "unresolved" }}
            onPress={() => setFilter("unresolved")}
            style={[
              styles.filterTab,
              filter === "unresolved"
                ? { backgroundColor: palette.selected, borderColor: palette.border }
                : undefined,
            ]}
          >
            <Text style={[styles.filterTabText, { color: filter === "unresolved" ? palette.ink : palette.muted }]}>
              Unresolved ({unresolvedThreads.length})
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="tab"
            accessibilityLabel="All threads"
            accessibilityState={{ selected: filter === "all" }}
            onPress={() => setFilter("all")}
            style={[
              styles.filterTab,
              filter === "all"
                ? { backgroundColor: palette.selected, borderColor: palette.border }
                : undefined,
            ]}
          >
            <Text style={[styles.filterTabText, { color: filter === "all" ? palette.ink : palette.muted }]}>
              All ({allThreads.length})
            </Text>
          </Pressable>
        </View>

        <ScrollView accessibilityLabel="PR review threads" contentContainerStyle={styles.scrollContent} style={styles.body}>
          {notice ? (
            <View style={[styles.noticeBanner, { backgroundColor: tint(palette.success, "20"), borderColor: tint(palette.success, "55") }]}>
              <Text style={[styles.noticeText, { color: palette.success }]}>{notice}</Text>
            </View>
          ) : null}

          {prSync.error ? (
            <View style={[styles.noticeBanner, { backgroundColor: tint(palette.danger, "20"), borderColor: tint(palette.danger, "55") }]}>
              <Text accessibilityRole="alert" style={[styles.noticeText, { color: palette.danger }]}>
                {prSync.error}
              </Text>
            </View>
          ) : null}

          {loadingThreads ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>Loading review threads…</Text>
            </View>
          ) : visibleThreads.length === 0 ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>
                {filter === "unresolved" ? "No unresolved review threads." : "No inline review threads yet."}
              </Text>
            </View>
          ) : (
            visibleThreads.map((thread) => {
              const lineNum = thread.line ?? thread.originalLine;
              const loc = lineNum !== null ? `${thread.path}:${lineNum}` : thread.path;
              const firstHunk = thread.comments[0]?.diffHunk?.trim();
              const isReplying = replyTargetId === thread.id;

              return (
                <View
                  key={thread.id}
                  style={[styles.threadCard, { backgroundColor: palette.card, borderColor: palette.border }]}
                >
                  <View style={[styles.threadHeader, { backgroundColor: palette.raised, borderBottomColor: palette.border }]}>
                    <View style={styles.threadPathRow}>
                      <FileCode2 size={13} color={palette.accent} />
                      <Text numberOfLines={1} style={[styles.threadPath, { color: palette.ink }]}>
                        {loc}
                      </Text>
                    </View>
                    <View style={styles.threadBadges}>
                      {thread.isOutdated ? (
                        <View style={[styles.badge, { backgroundColor: palette.selected }]}>
                          <Text style={[styles.badgeText, { color: palette.muted }]}>Outdated</Text>
                        </View>
                      ) : null}
                      <View
                        style={[
                          styles.badge,
                          {
                            backgroundColor: thread.isResolved
                              ? tint(palette.success, "22")
                              : tint(palette.warning, "22"),
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.badgeText,
                            { color: thread.isResolved ? palette.success : palette.warning },
                          ]}
                        >
                          {thread.isResolved ? "Resolved" : "Unresolved"}
                        </Text>
                      </View>
                    </View>
                  </View>

                  {firstHunk ? (
                    <View style={[styles.hunkBox, { backgroundColor: palette.page, borderBottomColor: palette.border }]}>
                      <Text numberOfLines={3} style={[styles.hunkText, { color: palette.muted }]}>
                        {firstHunk}
                      </Text>
                    </View>
                  ) : null}

                  <View style={styles.commentsWrap}>
                    {thread.comments.map((comment, idx) => (
                      <View
                        key={comment.id}
                        style={[
                          styles.commentItem,
                          idx > 0 ? { borderLeftWidth: 2, borderLeftColor: palette.border, paddingLeft: 10 } : undefined,
                        ]}
                      >
                        <View style={styles.commentHead}>
                          <Text style={[styles.commentAuthor, { color: palette.ink }]}>
                            @{comment.author?.login ?? comment.author?.name ?? "reviewer"}
                          </Text>
                          <Text style={[styles.commentTime, { color: palette.faint }]}>
                            {comment.createdAt ? comment.createdAt.slice(0, 10) : ""}
                          </Text>
                        </View>
                        <Text style={[styles.commentBody, { color: palette.muted }]}>{comment.body}</Text>
                      </View>
                    ))}

                    {canDrive && thread.viewerCanReply ? (
                      isReplying ? (
                        <View style={styles.replyComposer}>
                          <TextInput
                            accessibilityLabel={`Reply to thread ${loc}`}
                            value={replyText}
                            onChangeText={setReplyText}
                            placeholder="Write a reply…"
                            placeholderTextColor={palette.faint}
                            multiline
                            style={[
                              styles.replyInput,
                              { backgroundColor: palette.page, borderColor: palette.border, color: palette.ink },
                            ]}
                          />
                          <View style={styles.replyFooter}>
                            {thread.viewerCanResolve && !thread.isResolved ? (
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel="Resolve thread with reply"
                                accessibilityState={{ selected: resolveOnReply }}
                                onPress={() => setResolveOnReply((v) => !v)}
                                style={styles.resolveToggle}
                              >
                                <View
                                  style={[
                                    styles.checkbox,
                                    {
                                      borderColor: resolveOnReply ? palette.success : palette.border,
                                      backgroundColor: resolveOnReply ? palette.success : "transparent",
                                    },
                                  ]}
                                >
                                  {resolveOnReply ? <Check size={11} color="#ffffff" /> : null}
                                </View>
                                <Text style={[styles.resolveLabel, { color: palette.muted }]}>Resolve thread</Text>
                              </Pressable>
                            ) : (
                              <View />
                            )}
                            <View style={styles.replyBtns}>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel="Cancel reply"
                                onPress={() => {
                                  setReplyTargetId(null);
                                  setReplyText("");
                                  setResolveOnReply(false);
                                }}
                                style={[styles.smallBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
                              >
                                <Text style={[styles.smallBtnText, { color: palette.muted }]}>Cancel</Text>
                              </Pressable>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={`Send reply to ${loc}`}
                                disabled={prSync.busy || !replyText.trim()}
                                onPress={() => void handleReplySubmit(thread)}
                                style={[
                                  styles.sendBtn,
                                  { backgroundColor: palette.accent, opacity: prSync.busy || !replyText.trim() ? 0.5 : 1 },
                                ]}
                              >
                                <Send size={13} color={palette.accentInk} />
                                <Text style={[styles.sendBtnText, { color: palette.accentInk }]}>Reply</Text>
                              </Pressable>
                            </View>
                          </View>
                        </View>
                      ) : (
                        <View style={styles.threadActionRow}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Reply to ${loc}`}
                            onPress={() => {
                              setReplyTargetId(thread.id);
                              setReplyText("");
                              setResolveOnReply(false);
                            }}
                            style={[styles.smallBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
                          >
                            <MessageSquare size={12} color={palette.ink} />
                            <Text style={[styles.smallBtnText, { color: palette.ink }]}>Reply</Text>
                          </Pressable>
                        </View>
                      )
                    ) : null}
                  </View>
                </View>
              );
            })
          )}

          {activity.length > 0 ? (
            <View style={styles.activitySection}>
              <Text style={[styles.sectionEyebrow, { color: palette.muted }]}>PR CONVERSATION</Text>
              {activity.map((item) => (
                <View
                  key={item.id}
                  style={[styles.activityCard, { backgroundColor: palette.card, borderColor: palette.border }]}
                >
                  <View style={styles.commentHead}>
                    <View style={styles.activityAuthorRow}>
                      <View style={[styles.kindPill, { backgroundColor: tint(palette.info, "22") }]}>
                        <Text style={[styles.kindPillText, { color: palette.info }]}>{item.kind}</Text>
                      </View>
                      <Text style={[styles.commentAuthor, { color: palette.ink }]}>@{item.author}</Text>
                    </View>
                    <Text style={[styles.commentTime, { color: palette.faint }]}>
                      {item.at ? item.at.slice(0, 10) : ""}
                    </Text>
                  </View>
                  {item.body ? (
                    <Text style={[styles.commentBody, { color: palette.muted }]}>{item.body}</Text>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}

          {canDrive ? (
            <View style={[styles.generalComposer, { backgroundColor: palette.card, borderColor: palette.border }]}>
              <Text style={[styles.sectionEyebrow, { color: palette.muted }]}>ADD PR COMMENT</Text>
              <TextInput
                accessibilityLabel="PR conversation comment"
                value={generalComment}
                onChangeText={setGeneralComment}
                placeholder="Leave a comment on this pull request…"
                placeholderTextColor={palette.faint}
                multiline
                style={[
                  styles.replyInput,
                  { backgroundColor: palette.page, borderColor: palette.border, color: palette.ink },
                ]}
              />
              <View style={styles.replyBtns}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Post PR comment"
                  disabled={prSync.busy || !generalComment.trim()}
                  onPress={() => void handleGeneralComment()}
                  style={[
                    styles.sendBtn,
                    { backgroundColor: palette.accent, opacity: prSync.busy || !generalComment.trim() ? 0.5 : 1 },
                  ]}
                >
                  <Send size={13} color={palette.accentInk} />
                  <Text style={[styles.sendBtnText, { color: palette.accentInk }]}>Post comment</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </ScrollView>

        {canDrive && unresolvedThreads.length > 0 && onSendUnresolvedToAgent ? (
          <View style={[styles.footer, { backgroundColor: palette.card, borderTopColor: palette.border }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Send unresolved threads to agent (${unresolvedThreads.length})`}
              disabled={sendingToAgent}
              onPress={() => void handleSendToAgent()}
              style={[styles.agentBtn, { backgroundColor: palette.accent, opacity: sendingToAgent ? 0.6 : 1 }]}
            >
              <Sparkles size={16} color={palette.accentInk} />
              <Text style={[styles.agentBtnText, { color: palette.accentInk }]}>
                {sendingToAgent
                  ? "Sending to agent…"
                  : `Send unresolved threads to agent (${unresolvedThreads.length})`}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 16,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerMeta: { flex: 1, minWidth: 0 },
  title: { fontSize: 15.5, fontWeight: "600" },
  subtitle: { fontSize: 11.5, marginTop: 1, fontVariant: ["tabular-nums"] },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  filterBar: {
    flexDirection: "row",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  filterTab: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "transparent",
  },
  filterTabText: { fontSize: 12.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  body: { flex: 1 },
  scrollContent: { padding: 14, gap: 12, paddingBottom: 32 },
  noticeBanner: { padding: 10, borderRadius: 11, borderWidth: 1 },
  noticeText: { fontSize: 12.5, fontWeight: "500" },
  stateBox: { padding: 24, alignItems: "center" },
  stateText: { fontSize: 13.5, textAlign: "center" },
  threadCard: {
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  threadHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  threadPathRow: { flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 },
  threadPath: { fontSize: 12, fontWeight: "600", fontFamily: MONO_FONT, flexShrink: 1 },
  threadBadges: { flexDirection: "row", alignItems: "center", gap: 5 },
  badge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 },
  badgeText: { fontSize: 10.5, fontWeight: "600" },
  hunkBox: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  hunkText: { fontFamily: MONO_FONT, fontSize: 11, lineHeight: 16 },
  commentsWrap: { padding: 12, gap: 10 },
  commentItem: { gap: 4 },
  commentHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  commentAuthor: { fontSize: 12.5, fontWeight: "600" },
  commentTime: { fontSize: 11 },
  commentBody: { fontSize: 12.5, lineHeight: 18 },
  threadActionRow: { flexDirection: "row", gap: 8, paddingTop: 2 },
  replyComposer: { gap: 8, paddingTop: 4 },
  replyInput: {
    minHeight: 62,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13,
    textAlignVertical: "top",
  },
  replyFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  resolveToggle: { flexDirection: "row", alignItems: "center", gap: 6 },
  checkbox: {
    width: 17,
    height: 17,
    borderRadius: 5,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  resolveLabel: { fontSize: 12 },
  replyBtns: { flexDirection: "row", justifyContent: "flex-end", gap: 8 },
  smallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  smallBtnText: { fontSize: 12, fontWeight: "600" },
  sendBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9,
  },
  sendBtnText: { fontSize: 12.5, fontWeight: "600" },
  activitySection: { gap: 8, marginTop: 4 },
  sectionEyebrow: { fontSize: 11, fontWeight: "700", letterSpacing: 0.6 },
  activityCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 6,
  },
  activityAuthorRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  kindPill: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5 },
  kindPillText: { fontSize: 10, fontWeight: "600", textTransform: "uppercase" },
  generalComposer: {
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 8,
  },
  footer: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  agentBtn: {
    minHeight: 44,
    borderRadius: 12,
    paddingHorizontal: 16,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  agentBtnText: { fontSize: 14, fontWeight: "600", fontVariant: ["tabular-nums"] },
});
