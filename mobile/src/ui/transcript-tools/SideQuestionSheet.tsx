import { typography } from "@mobile/ui/typography";
import { useState } from "react";
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import { ArrowUp, Copy, MessageCircleQuestion, Square, Trash2 } from "lucide-react-native";
import {
  TRANSCRIPT_TOOLS_FORBIDDEN_MESSAGE,
  type SideQuestionController,
} from "@mobile/data/use-transcript-tools";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { useTheme } from "@mobile/ui/theme";

export interface SideQuestionSheetProps {
  visible: boolean;
  controller: SideQuestionController;
  onClose(): void;
}

/**
 * Ephemeral non-mutating Side question bottom drawer (`sideQuestion.ask` / `cancel`)
 * (PRO-631 `31.02`). Never mutates or interrupts the main conversation thread.
 */
export function SideQuestionSheet({ visible, controller, onClose }: SideQuestionSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [question, setQuestion] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  if (!visible) return null;

  const asking = controller.status === "asking";
  const canSend = controller.canAsk && !asking && question.trim().length > 0;

  const submit = async () => {
    const text = question.trim();
    if (!text || !controller.canAsk || asking) return;
    setQuestion("");
    await controller.ask(text);
  };

  const copyAnswer = async (id: string, text: string) => {
    await Clipboard.setStringAsync(text).catch(() => undefined);
    setCopiedId(id);
    setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
  };

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close side question" style={styles.backdrop} onPress={onClose} />
      <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()}>
        <View
          testID="side-question-sheet"
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
          style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 14 }]}
        >
          <View style={[styles.grabber, { backgroundColor: palette.border }]} />
          <View style={styles.headerRow}>
            <View style={styles.titleRow}>
              <MessageCircleQuestion size={17} color={palette.accent} />
              <Text style={[styles.title, { color: palette.ink }]}>Side question</Text>
            </View>
            {controller.messages.length > 0 ? (
              <Pressable hitSlop={7}
                accessibilityRole="button"
                accessibilityLabel="Clear side questions"
                onPress={controller.clear}
                style={({ pressed }) => [styles.clearBtn, { backgroundColor: pressed ? palette.selected : palette.raised, borderColor: palette.border }]}
              >
                <Trash2 size={13} color={palette.muted} />
                <Text style={[styles.clearText, { color: palette.muted }]}>Clear</Text>
              </Pressable>
            ) : null}
          </View>

          <View style={[styles.ephemeralBanner, { backgroundColor: palette.raised, borderColor: palette.border }]}>
            <Text style={[styles.ephemeralText, { color: palette.muted }]}>
              Ephemeral · Does not mutate or interrupt the main thread
            </Text>
          </View>

          <ScrollView style={styles.messages} contentContainerStyle={styles.messagesContent} keyboardShouldPersistTaps="handled">
            {controller.messages.length === 0 ? (
              <Text style={[styles.empty, { color: palette.muted }]}>
                Ask a quick question about this session using read-only context. Answers stay in this drawer only.
              </Text>
            ) : (
              controller.messages.map((msg) => {
                const isUser = msg.role === "user";
                return (
                  <View
                    key={msg.id}
                    style={[
                      styles.bubble,
                      isUser
                        ? [styles.userBubble, { backgroundColor: palette.selected }]
                        : [styles.assistantBubble, { backgroundColor: palette.raised, borderColor: palette.border }],
                    ]}
                  >
                    <Text style={[styles.bubbleText, { color: palette.ink }]}>{msg.text}</Text>
                    {!isUser ? (
                      <View style={styles.answerFoot}>
                        <Text style={[styles.answerMeta, { color: palette.faint }]}>
                          {[msg.model ?? msg.harness, typeof msg.durationMs === "number" ? `${(msg.durationMs / 1000).toFixed(1)}s` : null].filter(Boolean).join(" · ")}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel="Copy side question answer"
                          onPress={() => void copyAnswer(msg.id, msg.text)}
                          style={styles.copyBtn}
                        >
                          <Copy size={12} color={palette.muted} />
                          <Text style={[styles.copyText, { color: palette.muted }]}>
                            {copiedId === msg.id ? "Copied" : "Copy"}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}
                  </View>
                );
              })
            )}

            {asking ? (
              <View style={[styles.askingRow, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                <Text style={[styles.askingText, { color: palette.muted }]}>Thinking with read-only context…</Text>
                <Pressable hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Stop side question"
                  onPress={() => void controller.cancel()}
                  style={[styles.stopBtn, { borderColor: `${palette.danger}44` }]}
                >
                  <Square size={11} color={palette.danger} fill={palette.danger} />
                  <Text style={[styles.stopText, { color: palette.danger }]}>Stop</Text>
                </Pressable>
              </View>
            ) : null}
          </ScrollView>

          {controller.error ? (
            <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{controller.error}</Text>
          ) : null}

          {!controller.canDrive ? (
            <Text style={[styles.readOnlyNote, { color: palette.muted }]}>{TRANSCRIPT_TOOLS_FORBIDDEN_MESSAGE}</Text>
          ) : (
            <View style={[styles.composerRow, { backgroundColor: palette.raised, borderColor: palette.border }]}>
              <TextInput
                accessibilityLabel="Ask a side question"
                value={question}
                onChangeText={setQuestion}
                editable={controller.canAsk && !asking}
                multiline
                placeholder="Ask a quick side question…"
                placeholderTextColor={palette.faint}
                style={[styles.input, { color: palette.ink }]}
              />
              <Pressable hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Send side question"
                disabled={!canSend}
                onPress={() => void submit()}
                style={[styles.sendBtn, { backgroundColor: canSend ? palette.accent : palette.selected, opacity: canSend ? 1 : 0.45 }]}
              >
                <ArrowUp size={16} color={canSend ? palette.accentInk : palette.muted} strokeWidth={2.4} />
              </Pressable>
            </View>
          )}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.48)" },
  sheet: { borderTopLeftRadius: 18, borderTopRightRadius: 18, paddingHorizontal: 20, paddingTop: 10, gap: 10, maxHeight: "84%" },
  grabber: { alignSelf: "center", width: 36, height: 5, borderRadius: 3 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { fontSize: 17, fontWeight: "600" },
  clearBtn: { flexDirection: "row", alignItems: "center", gap: 5, minHeight: 30, paddingHorizontal: 10, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth },
  clearText: { ...typography.support, fontWeight: "600" },
  ephemeralBanner: { borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 10, paddingVertical: 6 },
  ephemeralText: { ...typography.support },
  messages: { maxHeight: 320 },
  messagesContent: { gap: 8, paddingVertical: 4 },
  empty: { ...typography.body, paddingVertical: 14, textAlign: "center" },
  bubble: { borderRadius: 14, paddingHorizontal: 12, paddingVertical: 9, gap: 6 },
  userBubble: { alignSelf: "flex-end", maxWidth: "85%" },
  assistantBubble: { alignSelf: "stretch", borderWidth: StyleSheet.hairlineWidth },
  bubbleText: { ...typography.body },
  answerFoot: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  answerMeta: { ...typography.support },
  copyBtn: { flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 2 },
  copyText: { ...typography.support, fontWeight: "600" },
  askingRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 9 },
  askingText: { ...typography.body },
  stopBtn: { flexDirection: "row", alignItems: "center", gap: 5, minHeight: 28, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 9 },
  stopText: { ...typography.support, fontWeight: "600" },
  error: { ...typography.support },
  readOnlyNote: { ...typography.support, paddingVertical: 6 },
  composerRow: { flexDirection: "row", alignItems: "flex-end", gap: 8, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, paddingLeft: 12, paddingRight: 8, paddingVertical: 6 },
  input: { flex: 1, minHeight: 34, maxHeight: 100, fontSize: 15, paddingVertical: 6 },
  sendBtn: { width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center" },
});
