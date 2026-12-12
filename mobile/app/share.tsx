import { useEffect, useMemo, useState } from "react";
import {
  KeyboardAvoidingView,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import {
  CheckCircle2,
  FileText,
  Image as ImageIcon,
  Link as LinkIcon,
  Plus,
  Send,
  Share2,
} from "lucide-react-native";
import type { SessionSummary } from "@mobile/data/host-api";
import {
  formatShareIntentPrompt,
  parseShareIntentUrl,
  type ParseShareIntentResult,
  type ShareIntentPayload,
} from "@mobile/share/parse-share-intent";
import { useApp } from "@mobile/state/AppProvider";
import { hostDisplayName } from "@mobile/store/host-name";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Button, Card, EmptyState, Screen, SectionTitle } from "@mobile/ui/primitives";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";

type ShareTargetChoice =
  | { kind: "session"; session: SessionSummary; tabId: string }
  | { kind: "new" };

function formatFileSize(bytes: number | null): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function parseIncomingShareParams(params: {
  rawUrl?: string;
  url?: string;
  text?: string;
  title?: string;
  sessionId?: string;
  tabId?: string;
  target?: string;
  error?: string;
}): ParseShareIntentResult | { ok: false; code: "error"; message: string } {
  if (params.error && !params.rawUrl && !params.url && !params.text && !params.title) {
    return { ok: false, code: "error", message: params.error };
  }
  if (params.rawUrl) {
    return parseShareIntentUrl(params.rawUrl);
  }
  const query = new URLSearchParams();
  if (params.title) query.set("title", params.title);
  if (params.text) query.set("text", params.text);
  if (params.url) query.set("url", params.url);
  if (params.sessionId) query.set("sessionId", params.sessionId);
  if (params.tabId) query.set("tabId", params.tabId);
  if (params.target) query.set("target", params.target);
  return parseShareIntentUrl(`terminalx://share?${query.toString()}`);
}

/**
 * PRO-643 Share Extension Target Picker route (`terminalx://share?...`, Superdesign 43.04).
 *
 * Parses and sanitizes shared text, links, and attachment metadata through
 * `parseShareIntentUrl` and lets the user route the shared payload into an
 * active TerminalX session or a new session. Never exposes raw local file paths.
 */
export default function ShareTargetScreen() {
  const params = useLocalSearchParams<{
    rawUrl?: string;
    url?: string;
    text?: string;
    title?: string;
    sessionId?: string;
    tabId?: string;
    target?: string;
    error?: string;
  }>();
  const app = useApp();
  const router = useRouter();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const parsed = useMemo(
    () =>
      parseIncomingShareParams({
        rawUrl: typeof params.rawUrl === "string" ? params.rawUrl : undefined,
        url: typeof params.url === "string" ? params.url : undefined,
        text: typeof params.text === "string" ? params.text : undefined,
        title: typeof params.title === "string" ? params.title : undefined,
        sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
        tabId: typeof params.tabId === "string" ? params.tabId : undefined,
        target: typeof params.target === "string" ? params.target : undefined,
        error: typeof params.error === "string" ? params.error : undefined,
      }),
    [
      params.rawUrl,
      params.url,
      params.text,
      params.title,
      params.sessionId,
      params.tabId,
      params.target,
      params.error,
    ],
  );

  const intent: ShareIntentPayload | null = parsed.ok ? parsed.intent : null;

  const initialPrompt = useMemo(
    () => (intent ? formatShareIntentPrompt(intent) : ""),
    [intent],
  );

  const [note, setNote] = useState(initialPrompt);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  useEffect(() => {
    setNote(initialPrompt);
    setSendError(null);
  }, [initialPrompt]);

  const activeSessions = useMemo(
    () =>
      (app.sessions ?? [])
        .filter((s) => !s.archived && s.tabs.length > 0)
        .map((session) => ({
          session,
          tabId:
            (intent?.sessionId === session.id && intent.tabId
              ? session.tabs.find((t) => t.id === intent.tabId)?.id
              : undefined) ?? session.tabs[0]!.id,
        })),
    [app.sessions, intent?.sessionId, intent?.tabId],
  );

  const defaultChoice = useMemo<ShareTargetChoice>(() => {
    if (intent?.target === "new") return { kind: "new" };
    if (intent?.sessionId) {
      const matched = activeSessions.find((entry) => entry.session.id === intent.sessionId);
      if (matched) return { kind: "session", ...matched };
    }
    if (activeSessions.length > 0) {
      return { kind: "session", ...activeSessions[0]! };
    }
    return { kind: "new" };
  }, [activeSessions, intent?.sessionId, intent?.target]);

  const [selectedKey, setSelectedKey] = useState<string>(
    defaultChoice.kind === "session" ? defaultChoice.session.id : "new",
  );

  useEffect(() => {
    setSelectedKey(defaultChoice.kind === "session" ? defaultChoice.session.id : "new");
  }, [defaultChoice]);

  const selectedChoice = useMemo<ShareTargetChoice>(() => {
    if (selectedKey === "new") return { kind: "new" };
    const found = activeSessions.find((entry) => entry.session.id === selectedKey);
    return found ? { kind: "session", ...found } : { kind: "new" };
  }, [activeSessions, selectedKey]);

  const hostName = app.activeHost ? hostDisplayName(app.activeHost) : "This computer";
  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;
  const warningSoft = paletteTint(palette.warning, "24") ?? palette.raised;

  const dismiss = () => {
    if (typeof router.canGoBack === "function" && router.canGoBack()) {
      router.back();
    } else {
      router.replace("/(tabs)/sessions");
    }
  };

  const buildFinalPrompt = () => {
    const trimmedNote = note.trim();
    const attachmentMentions =
      intent && intent.attachments.length > 0
        ? intent.attachments
            .map((att) => `[Shared ${att.kind}: ${att.name}]`)
            .join("\n")
        : "";
    return [trimmedNote, attachmentMentions].filter(Boolean).join("\n\n").trim();
  };

  const handleSend = async () => {
    if (!intent || sending) return;
    const promptText = buildFinalPrompt();
    if (!promptText) {
      setSendError("Add a message or shared content before sending.");
      return;
    }

    setSending(true);
    setSendError(null);
    try {
      if (selectedChoice.kind === "new") {
        router.replace({
          pathname: "/session/new",
          params: { prompt: promptText },
        });
        return;
      }

      if (!app.api || typeof app.api.sendSession !== "function") {
        setSendError("Connect to a computer before sending to an active session.");
        return;
      }
      const result = await app.api.sendSession(selectedChoice.tabId, promptText);
      if (!result.sent) {
        setSendError(result.message);
        return;
      }
      router.replace({
        pathname: "/session/[sessionId]",
        params: {
          sessionId: selectedChoice.session.id,
          tabId: selectedChoice.tabId,
        },
      });
    } catch (cause) {
      setSendError(cause instanceof Error ? cause.message : "Could not send shared content.");
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <Stack.Screen
        options={{
          title: "Send to TerminalX",
          headerLargeTitle: false,
        }}
      />
      <KeyboardAvoidingView
        style={[styles.flex, { backgroundColor: palette.page }]}
        behavior={keyboardAvoidingBehavior()}
        keyboardVerticalOffset={insets.top + 44}
      >
        <Screen testID="share-target-screen">
          {!intent ? (
            <View testID="share-invalid-state" style={styles.invalidWrap}>
              <EmptyState
                title="Nothing to share"
                detail={!parsed.ok ? parsed.message : "No shareable content was found."}
                icon={(color) => <Share2 size={28} color={color} />}
              />
              <Button label="Done" kind="secondary" onPress={dismiss} />
            </View>
          ) : (
            <>
              {/* Shared payload summary card */}
              <Card testID="share-payload-card" style={styles.payloadCard}>
                <View style={styles.payloadTop}>
                  <View style={[styles.iconWrap, { backgroundColor: accentSoft }]}>
                    <Share2 size={16} color={palette.accent} />
                  </View>
                  <View style={styles.flex}>
                    <Text
                      numberOfLines={2}
                      style={[styles.payloadTitle, { color: palette.ink }]}
                    >
                      {intent.title ?? intent.urls[0] ?? "Shared content"}
                    </Text>
                    {intent.text ? (
                      <Text
                        numberOfLines={2}
                        style={[styles.payloadSub, { color: palette.muted }]}
                      >
                        {intent.text}
                      </Text>
                    ) : null}
                  </View>
                </View>

                <View style={styles.chipRow}>
                  {intent.urls.map((url) => (
                    <View
                      key={url}
                      testID="share-url-chip"
                      style={[styles.chip, { backgroundColor: palette.raised }]}
                    >
                      <LinkIcon size={12} color={palette.info} />
                      <Text
                        numberOfLines={1}
                        style={[styles.chipText, { color: palette.ink }]}
                      >
                        {url.replace(/^https?:\/\//i, "")}
                      </Text>
                    </View>
                  ))}
                  {intent.text ? (
                    <View style={[styles.chip, { backgroundColor: palette.raised }]}>
                      <FileText size={12} color={palette.muted} />
                      <Text style={[styles.chipText, { color: palette.muted }]}>
                        {intent.textTruncated ? "Snippet (trimmed)" : "Snippet"}
                      </Text>
                    </View>
                  ) : null}
                  {intent.attachments.map((att, idx) => {
                    const size = formatFileSize(att.sizeBytes);
                    return (
                      <View
                        key={`${att.name}-${idx}`}
                        testID={`share-attachment-chip-${idx}`}
                        style={[styles.chip, { backgroundColor: palette.raised }]}
                      >
                        {att.kind === "image" ? (
                          <ImageIcon size={12} color={palette.accent} />
                        ) : (
                          <FileText size={12} color={palette.muted} />
                        )}
                        <Text
                          numberOfLines={1}
                          style={[styles.chipText, { color: palette.ink }]}
                        >
                          {size ? `${att.name} · ${size}` : att.name}
                        </Text>
                      </View>
                    );
                  })}
                </View>

                {intent.droppedCount > 0 ? (
                  <View
                    testID="share-dropped-notice"
                    style={[styles.droppedPill, { backgroundColor: warningSoft }]}
                  >
                    <Text style={[styles.droppedText, { color: palette.warning }]}>
                      {`${intent.droppedCount} unsupported or oversized ${intent.droppedCount === 1 ? "item was" : "items were"} skipped for safety.`}
                    </Text>
                  </View>
                ) : null}
              </Card>

              {/* Target session picker */}
              <SectionTitle>Route to session</SectionTitle>
              <Card testID="share-target-list">
                {activeSessions.map(({ session }, index) => {
                  const isSelected = selectedKey === session.id;
                  const harness = session.tabs[0]?.harness ?? "Agent";
                  return (
                    <Pressable
                      key={session.id}
                      testID={`share-target-session-${session.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: isSelected }}
                      onPress={() => setSelectedKey(session.id)}
                      style={[
                        styles.targetRow,
                        index > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.border,
                        },
                        isSelected && { backgroundColor: palette.raised },
                      ]}
                    >
                      <View style={styles.flex}>
                        <Text
                          numberOfLines={1}
                          style={[styles.targetTitle, { color: palette.ink }]}
                        >
                          {session.title}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[styles.targetMeta, { color: palette.muted }]}
                        >
                          {`Active · ${hostName} · ${harness}`}
                        </Text>
                      </View>
                      {isSelected ? (
                        <CheckCircle2 size={18} color={palette.accent} />
                      ) : null}
                    </Pressable>
                  );
                })}

                <Pressable
                  testID="share-target-new"
                  accessibilityRole="button"
                  accessibilityState={{ selected: selectedKey === "new" }}
                  onPress={() => setSelectedKey("new")}
                  style={[
                    styles.targetRow,
                    activeSessions.length > 0 && {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: palette.border,
                    },
                    selectedKey === "new" && { backgroundColor: palette.raised },
                  ]}
                >
                  <View style={[styles.iconWrap, { backgroundColor: palette.selected }]}>
                    <Plus size={15} color={palette.ink} />
                  </View>
                  <View style={styles.flex}>
                    <Text style={[styles.targetTitle, { color: palette.ink }]}>
                      Start new session…
                    </Text>
                    <Text style={[styles.targetMeta, { color: palette.muted }]}>
                      Pick project & agent in TerminalX
                    </Text>
                  </View>
                  {selectedKey === "new" ? (
                    <CheckCircle2 size={18} color={palette.accent} />
                  ) : null}
                </Pressable>
              </Card>

              {/* Editable prompt / note */}
              <SectionTitle>Message</SectionTitle>
              <TextInput
                testID="share-message-input"
                accessibilityLabel="Message to send with shared content"
                value={note}
                editable={!sending}
                onChangeText={setNote}
                multiline
                placeholder="Add instructions for the agent…"
                placeholderTextColor={palette.faint}
                style={[
                  styles.messageInput,
                  {
                    color: palette.ink,
                    backgroundColor: palette.card,
                    borderColor: palette.border,
                  },
                ]}
              />

              {sendError ? (
                <Card
                  testID="share-send-error"
                  style={[styles.errorCard, { borderColor: `${palette.danger}66` }]}
                >
                  <Text accessibilityRole="alert" style={[styles.errorText, { color: palette.danger }]}>
                    {sendError}
                  </Text>
                </Card>
              ) : null}

              <View style={styles.actions}>
                <Button
                  testID="share-send-btn"
                  label={
                    sending
                      ? "Sending…"
                      : selectedChoice.kind === "new"
                        ? "Continue to new session"
                        : "Send to session"
                  }
                  disabled={sending}
                  icon={(color) => <Send size={15} color={color} />}
                  onPress={() => {
                    void handleSend();
                  }}
                />
                <Button
                  testID="share-cancel-btn"
                  label="Cancel"
                  kind="secondary"
                  disabled={sending}
                  onPress={dismiss}
                />
              </View>
            </>
          )}
        </Screen>
      </KeyboardAvoidingView>
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  invalidWrap: { gap: 12 },
  payloadCard: { padding: 14, gap: 10 },
  payloadTop: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  iconWrap: {
    width: 32,
    height: 32,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  payloadTitle: { fontSize: 15, fontWeight: "600", lineHeight: 20 },
  payloadSub: { fontSize: 13, lineHeight: 18, marginTop: 2 },
  chipRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
    maxWidth: "100%",
  },
  chipText: { fontSize: 12, fontWeight: "500", flexShrink: 1 },
  droppedPill: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  droppedText: { fontSize: 12, fontWeight: "500" },
  targetRow: {
    minHeight: 56,
    paddingHorizontal: 14,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  targetTitle: { fontSize: 15, fontWeight: "600" },
  targetMeta: { fontSize: 12, marginTop: 2 },
  messageInput: {
    minHeight: 104,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    fontSize: 15,
    lineHeight: 21,
    textAlignVertical: "top",
  },
  errorCard: { padding: 12 },
  errorText: { fontSize: 13, lineHeight: 18 },
  actions: { gap: 8, marginTop: 4 },
});
