import { typography } from "@mobile/ui/typography";
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { AlertCircle, RotateCcw, Send, Square } from "lucide-react-native";
import { ago, type BotItem } from "@mobile/data/bots";
import type {
  BotsItemDeliveryResult,
  BotsItemStopResult,
  RpcMutationResult,
} from "@mobile/data/host-api";
import { formatSpendUsd } from "@mobile/data/use-bots-manage";
import { BotSection } from "@mobile/ui/bots";
import { Button, Card, EmptyState } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { MONO_FONT } from "./BotToggleSwitch";

export interface BotBacklogPanelProps {
  botName: string;
  items: readonly BotItem[];
  now: number;
  canDrive: boolean;
  connected: boolean;
  mutating: boolean;
  onGiveWork(
    title: string,
    options?: { summary?: string; start?: boolean },
  ): Promise<RpcMutationResult<BotsItemDeliveryResult>>;
  onComment(number: number, text: string): Promise<RpcMutationResult<BotsItemDeliveryResult>>;
  onStop(number: number): Promise<RpcMutationResult<BotsItemStopResult>>;
  onResend(number: number): Promise<RpcMutationResult<BotsItemDeliveryResult>>;
  onReopen(number: number): Promise<RpcMutationResult<BotsItemDeliveryResult>>;
  onAfterChange?: () => void;
}

const CLOSED_STATES = new Set(["done", "dropped", "stopped"]);

/**
 * Give-work composer + active & closed backlog items with Comment, Stop, Resend, and Reopen actions (38.04).
 */
export function BotBacklogPanel({
  botName,
  items,
  now,
  canDrive,
  connected,
  mutating,
  onGiveWork,
  onComment,
  onStop,
  onResend,
  onReopen,
  onAfterChange,
}: BotBacklogPanelProps) {
  const { palette } = useTheme();
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [comments, setComments] = useState<Record<number, string>>({});
  const [feedback, setFeedback] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  const activeItems = items.filter(
    (item) => item.state === "inProgress" || item.state === "waiting" || item.state === "planned",
  );
  const closedItems = items.filter((item) => CLOSED_STATES.has(item.state));
  const controlsDisabled = !canDrive || !connected || mutating;

  const submitWork = async () => {
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    setFeedback(null);
    const cleanSummary = summary.trim();
    const res = await onGiveWork(cleanTitle, {
      ...(cleanSummary ? { summary: cleanSummary } : {}),
      start: true,
    });
    if (!res.ok) {
      setFeedback({ tone: "danger", text: res.message });
      return;
    }
    setTitle("");
    setSummary("");
    setFeedback({ tone: "success", text: `Sent "${cleanTitle}" to ${botName}.` });
    onAfterChange?.();
  };

  const submitComment = async (item: BotItem) => {
    const body = (comments[item.number] ?? "").trim();
    if (!body) return;
    setFeedback(null);
    const res = await onComment(item.number, body);
    if (!res.ok) {
      setFeedback({ tone: "danger", text: res.message });
      return;
    }
    setComments((prev) => ({ ...prev, [item.number]: "" }));
    setFeedback({ tone: "success", text: `Comment sent on #${item.number}.` });
    onAfterChange?.();
  };

  const handleStop = async (item: BotItem) => {
    setFeedback(null);
    const res = await onStop(item.number);
    if (!res.ok) {
      setFeedback({ tone: "danger", text: res.message });
      return;
    }
    setFeedback({ tone: "success", text: `Stopped #${item.number}.` });
    onAfterChange?.();
  };

  const handleResend = async (item: BotItem) => {
    setFeedback(null);
    const res = await onResend(item.number);
    if (!res.ok) {
      setFeedback({ tone: "danger", text: res.message });
      return;
    }
    setFeedback({ tone: "success", text: `Resent #${item.number} to Home chat.` });
    onAfterChange?.();
  };

  const handleReopen = async (item: BotItem) => {
    setFeedback(null);
    const res = await onReopen(item.number);
    if (!res.ok) {
      setFeedback({ tone: "danger", text: res.message });
      return;
    }
    setFeedback({ tone: "success", text: `Reopened #${item.number}.` });
    onAfterChange?.();
  };

  return (
    <View testID="bot-backlog-panel" style={styles.root}>
      {canDrive ? (
        <View style={styles.section}>
          <BotSection>{`Give ${botName} work`}</BotSection>
          <Card style={styles.composerCard}>
            <TextInput
              testID="give-work-title"
              accessibilityLabel={`Work title for ${botName}`}
              value={title}
              onChangeText={(next) => {
                setTitle(next);
                setFeedback(null);
              }}
              placeholder={`What should ${botName} work on?`}
              placeholderTextColor={palette.faint}
              editable={!mutating}
              style={[
                styles.input,
                {
                  backgroundColor: palette.raised,
                  borderColor: palette.border,
                  color: palette.ink,
                },
              ]}
            />
            <TextInput
              testID="give-work-summary"
              accessibilityLabel="Done means or details"
              value={summary}
              onChangeText={setSummary}
              placeholder="Done means / details (optional)"
              placeholderTextColor={palette.faint}
              multiline
              editable={!mutating}
              style={[
                styles.summaryInput,
                {
                  backgroundColor: palette.raised,
                  borderColor: palette.border,
                  color: palette.ink,
                },
              ]}
            />
            <View style={styles.composerFooter}>
              <Text numberOfLines={1} style={[styles.composerHint, { color: palette.muted }]}>
                Starts in Home chat
              </Text>
              <Button
                testID="give-work-submit"
                label="Give work"
                size="small"
                disabled={controlsDisabled || !title.trim()}
                icon={(color) => <Send size={14} color={color} strokeWidth={2} />}
                onPress={() => void submitWork()}
              />
            </View>
          </Card>
        </View>
      ) : null}

      {feedback ? (
        <View
          testID="backlog-feedback"
          accessibilityLiveRegion="polite"
          style={[
            styles.feedbackBox,
            {
              backgroundColor:
                feedback.tone === "danger" ? `${palette.danger}20` : "transparent",
              borderColor:
                feedback.tone === "danger" ? `${palette.danger}55` : `${palette.success}55`,
            },
          ]}
        >
          <Text
            style={[
              styles.feedbackText,
              { color: feedback.tone === "danger" ? palette.danger : palette.success },
            ]}
          >
            {feedback.text}
          </Text>
        </View>
      ) : null}

      {activeItems.length > 0 || closedItems.length > 0 ? (
        <View style={styles.section}>
          <BotSection>{`Backlog · ${activeItems.length} active${closedItems.length ? ` · ${closedItems.length} closed` : ""}`}</BotSection>
          <Card>
            {activeItems.map((item, index) => {
              const undeliveredCount = item.undelivered?.length ?? 0;
              const commentValue = comments[item.number] ?? "";
              const when = ago(item.modified, now);
              return (
                <View
                  key={item.number}
                  testID={`backlog-item-${item.number}`}
                  style={[
                    styles.itemBlock,
                    index > 0 && {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: palette.border,
                    },
                  ]}
                >
                  <View style={styles.itemHead}>
                    <View style={styles.itemHeadLeft}>
                      <View style={styles.badgeRow}>
                        <Text style={[styles.itemNum, { color: palette.muted }]}>
                          {`#${item.number}`}
                        </Text>
                        <View
                          style={[
                            styles.statePill,
                            {
                              backgroundColor:
                                item.state === "inProgress"
                                  ? "transparent"
                                  : "transparent",
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.stateText,
                              {
                                color: item.state === "inProgress" ? palette.info : palette.muted,
                              },
                            ]}
                          >
                            {`${item.state === "inProgress" ? "In progress" : item.state === "waiting" ? "Waiting" : "Planned"}${when ? ` · ${when}` : ""}`}
                          </Text>
                        </View>
                      </View>
                      <Text style={[styles.itemTitle, { color: palette.ink }]}>{item.title}</Text>
                      {item.summary ? (
                        <Text numberOfLines={2} style={[styles.itemSummary, { color: palette.muted }]}>
                          {item.summary}
                        </Text>
                      ) : null}
                    </View>
                    {item.spentUsd > 0 ? (
                      <Text style={[styles.spendText, { color: palette.muted }]}>
                        {formatSpendUsd(item.spentUsd)}
                      </Text>
                    ) : null}
                  </View>

                  {undeliveredCount > 0 ? (
                    <View
                      testID={`item-undelivered-${item.number}`}
                      style={[
                        styles.undeliveredStrip,
                        {
                          backgroundColor: "transparent",
                          borderColor: `${palette.warning}55`,
                        },
                      ]}
                    >
                      <View style={styles.undeliveredLeft}>
                        <AlertCircle size={14} color={palette.warning} />
                        <Text numberOfLines={1} style={[styles.undeliveredText, { color: palette.warning }]}>
                          {`${undeliveredCount} message${undeliveredCount === 1 ? "" : "s"} didn’t reach Home chat`}
                        </Text>
                      </View>
                      {canDrive ? (
                        <Pressable
                          testID={`item-resend-${item.number}`}
                          accessibilityRole="button"
                          accessibilityLabel={`Resend item #${item.number}`}
                          disabled={controlsDisabled}
                          onPress={() => void handleResend(item)}
                          style={[styles.resendBtn, { backgroundColor: palette.card }]}
                        >
                          <Text style={[styles.resendText, { color: palette.warning }]}>Resend</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}

                  {canDrive ? (
                    <View style={styles.commentRow}>
                      <TextInput
                        testID={`item-comment-input-${item.number}`}
                        accessibilityLabel={`Comment on item #${item.number}`}
                        value={commentValue}
                        onChangeText={(next) =>
                          setComments((prev) => ({ ...prev, [item.number]: next }))
                        }
                        placeholder={`Add a comment for ${botName}…`}
                        placeholderTextColor={palette.faint}
                        editable={!mutating}
                        style={[
                          styles.commentInput,
                          {
                            backgroundColor: palette.raised,
                            borderColor: palette.border,
                            color: palette.ink,
                          },
                        ]}
                      />
                      <Pressable hitSlop={3}
                        testID={`item-comment-send-${item.number}`}
                        accessibilityRole="button"
                        accessibilityLabel={`Send comment on #${item.number}`}
                        disabled={controlsDisabled || !commentValue.trim()}
                        onPress={() => void submitComment(item)}
                        style={({ pressed }) => [
                          styles.smallAction,
                          {
                            backgroundColor: palette.raised,
                            opacity:
                              controlsDisabled || !commentValue.trim()
                                ? 0.45
                                : pressed
                                  ? 0.72
                                  : 1,
                          },
                        ]}
                      >
                        <Text style={[styles.smallActionText, { color: palette.ink }]}>Comment</Text>
                      </Pressable>
                      {undeliveredCount === 0 ? (
                        <Pressable hitSlop={3}
                          testID={`item-resend-${item.number}`}
                          accessibilityRole="button"
                          accessibilityLabel={`Resend item #${item.number}`}
                          disabled={controlsDisabled}
                          onPress={() => void handleResend(item)}
                          style={({ pressed }) => [
                            styles.smallAction,
                            {
                              backgroundColor: palette.raised,
                              opacity: controlsDisabled ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }],
                            },
                          ]}
                        >
                          <Text style={[styles.smallActionText, { color: palette.muted }]}>
                            Resend
                          </Text>
                        </Pressable>
                      ) : null}
                      <Pressable hitSlop={3}
                        testID={`item-stop-${item.number}`}
                        accessibilityRole="button"
                        accessibilityLabel={`Stop item #${item.number}`}
                        disabled={controlsDisabled}
                        onPress={() => void handleStop(item)}
                        style={({ pressed }) => [
                          styles.smallAction,
                          {
                            backgroundColor: `${palette.danger}22`,
                            opacity: controlsDisabled ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }],
                          },
                        ]}
                      >
                        <Square size={11} color={palette.danger} />
                        <Text style={[styles.smallActionText, { color: palette.danger }]}>Stop</Text>
                      </Pressable>
                    </View>
                  ) : null}
                </View>
              );
            })}

            {closedItems.map((item, idx) => {
              const when = ago(item.closed ?? item.modified, now);
              return (
                <View
                  key={item.number}
                  testID={`backlog-closed-item-${item.number}`}
                  style={[
                    styles.closedRow,
                    (activeItems.length > 0 || idx > 0) && {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: palette.border,
                    },
                  ]}
                >
                  <View style={styles.closedInfo}>
                    <View style={styles.badgeRow}>
                      <Text style={[styles.itemNum, { color: palette.faint }]}>
                        {`#${item.number}`}
                      </Text>
                      <Text style={[styles.closedMeta, { color: palette.muted }]}>
                        {`${item.state === "done" ? "Done" : "Stopped"}${when ? ` · ${when}` : ""}`}
                      </Text>
                    </View>
                    <Text numberOfLines={1} style={[styles.closedTitle, { color: palette.muted }]}>
                      {item.title}
                    </Text>
                  </View>
                  {canDrive ? (
                    <Pressable hitSlop={4}
                      testID={`item-reopen-${item.number}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Reopen item #${item.number}`}
                      disabled={controlsDisabled}
                      onPress={() => void handleReopen(item)}
                      style={({ pressed }) => [
                        styles.reopenBtn,
                        {
                          backgroundColor: palette.raised,
                          borderColor: palette.border,
                          opacity: controlsDisabled ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }],
                        },
                      ]}
                    >
                      <RotateCcw size={13} color={palette.ink} />
                      <Text style={[styles.smallActionText, { color: palette.ink }]}>Reopen</Text>
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
          </Card>
        </View>
      ) : (
        <EmptyState
          title="Nothing in backlog"
          detail={
            canDrive
              ? `Give ${botName} a work item above to get started.`
              : `${botName}'s open and recent work items show here.`
          }
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 12 },
  section: { gap: 8 },
  composerCard: { padding: 14, gap: 10 },
  input: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  summaryInput: {
    minHeight: 54,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 13,
  },
  composerFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  composerHint: { ...typography.support, flex: 1 },
  feedbackBox: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  feedbackText: { ...typography.body, fontWeight: "500" },
  itemBlock: { padding: 14, gap: 10 },
  itemHead: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 },
  itemHeadLeft: { flex: 1, gap: 4 },
  badgeRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  itemNum: { ...typography.code, fontFamily: MONO_FONT, fontWeight: "600" },
  statePill: {  },
  stateText: { ...typography.support, fontWeight: "600" },
  itemTitle: { fontSize: 15, fontWeight: "600", lineHeight: 20 },
  itemSummary: { ...typography.support },
  spendText: { ...typography.code, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"] },
  undeliveredStrip: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
  },
  undeliveredLeft: { flex: 1, flexDirection: "row", alignItems: "center", gap: 6 },
  undeliveredText: { flex: 1, ...typography.support, fontWeight: "500" },
  resendBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  resendText: { ...typography.support, fontWeight: "600" },
  commentRow: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  commentInput: {
    flex: 1,
    minWidth: 130,
    minHeight: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 13,
  },
  smallAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 38,
    paddingHorizontal: 10,
    borderRadius: 10,
  },
  smallActionText: { ...typography.support, fontWeight: "600" },
  closedRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  closedInfo: { flex: 1, gap: 2 },
  closedMeta: { ...typography.support },
  closedTitle: { ...typography.body, fontWeight: "500" },
  reopenBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
