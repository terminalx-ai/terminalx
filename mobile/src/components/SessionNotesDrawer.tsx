/**
 * Session Notes Drawer & Promote-to-Agent UI (PRO-627 / Superdesign 27.06).
 *
 * Shows all worktree notes for the session, displays promotion status badges
 * (`Promoted to <agent> · #<seq>`), and exposes "Promote to agent" strictly for
 * Drivers (`canDrive === true`; completely hidden on Viewer scope).
 */
import { useCallback, useState } from "react";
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
import { AlertCircle, ArrowUp, ArrowUpRight, Bot, CheckCircle2, StickyNote, X } from "lucide-react-native";
import type { ChatNote } from "../data/host-api";
import { LinkedText } from "../ui/LinkedText";
import { useTheme } from "../ui/theme";
import { formatRelativeTime } from "./CommitLogView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

export interface SessionNotesDrawerProps {
  visible: boolean;
  notes: readonly ChatNote[];
  tabId: string;
  agentLabel: string;
  /** True only for Driver scope (`deviceScope === "driver"`). Viewer scope hides Promote actions. */
  canDrive: boolean;
  connected: boolean;
  promotingNoteId?: string | null;
  promoteError?: string | null;
  onPromote(note: ChatNote): void;
  onPostNote?(body: string): Promise<boolean>;
  onClose(): void;
}

export function SessionNotesDrawer({
  visible,
  notes,
  tabId,
  agentLabel,
  canDrive,
  connected,
  promotingNoteId = null,
  promoteError = null,
  onPromote,
  onPostNote,
  onClose,
}: SessionNotesDrawerProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [draft, setDraft] = useState("");
  const [posting, setPosting] = useState(false);

  const handlePost = useCallback(async () => {
    const trimmed = draft.trim();
    if (!trimmed || !onPostNote || posting || !connected) return;
    setPosting(true);
    try {
      const ok = await onPostNote(trimmed);
      if (ok) setDraft("");
    } finally {
      setPosting(false);
    }
  }, [draft, onPostNote, posting, connected]);

  if (!visible) return null;

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.overlay}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss notes drawer"
          onPress={onClose}
          style={styles.scrim}
        />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: palette.page,
              borderTopColor: palette.border,
            },
          ]}
        >
          <View style={[styles.headerArea, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
            <View style={[styles.handle, { backgroundColor: palette.faint }]} />
            <View style={styles.headerRow}>
              <View style={styles.headerCopy}>
                <View style={styles.titleRow}>
                  <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
                    Session notes
                  </Text>
                  <View style={[styles.countPill, { backgroundColor: palette.raised }]}>
                    <Text style={[styles.countText, { color: palette.muted }]}>{notes.length}</Text>
                  </View>
                </View>
                <Text style={[styles.subtitle, { color: palette.muted }]}>
                  {canDrive
                    ? "Shared with collaborators · promote any note to send it to the agent"
                    : "Shared with collaborators · view-only mode"}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close notes drawer"
                onPress={onClose}
                style={[styles.closeButton, { backgroundColor: palette.raised, borderColor: palette.border }]}
              >
                <X size={15} color={palette.ink} />
              </Pressable>
            </View>
          </View>

          {promoteError ? (
            <View
              accessibilityRole="alert"
              style={[
                styles.errorBanner,
                {
                  backgroundColor: tint(palette.danger, "22"),
                  borderColor: tint(palette.danger, "58"),
                },
              ]}
            >
              <AlertCircle size={16} color={palette.danger} />
              <Text style={[styles.errorText, { color: palette.ink }]}>{promoteError}</Text>
            </View>
          ) : null}

          <ScrollView
            accessibilityLabel="Session notes list"
            contentContainerStyle={styles.notesList}
            style={styles.scroll}
          >
            {notes.length === 0 ? (
              <View style={styles.emptyBox}>
                <StickyNote size={22} color={palette.muted} />
                <Text style={[styles.emptyTitle, { color: palette.ink }]}>No session notes yet</Text>
                <Text style={[styles.emptyDetail, { color: palette.muted }]}>
                  Notes added here stay alongside the worktree until you promote them to an agent.
                </Text>
              </View>
            ) : (
              notes.map((note) => {
                const activePromotion =
                  note.promotedTo?.find((p) => p.tabId === tabId) ?? note.promotedTo?.[0] ?? null;
                const isPromoting = promotingNoteId === note.id;
                const relative = formatRelativeTime(note.createdAt);

                return (
                  <View
                    key={note.id}
                    style={[
                      styles.noteCard,
                      {
                        backgroundColor: palette.card,
                        borderColor:
                          !activePromotion && canDrive
                            ? tint(palette.accent, "55") ?? palette.border
                            : palette.border,
                      },
                    ]}
                  >
                    <View style={styles.noteTop}>
                      <Text style={[styles.noteAuthor, { color: palette.accent }]}>
                        {note.author.displayName ?? "Participant"} · note
                      </Text>
                      {relative ? (
                        <Text style={[styles.noteTime, { color: palette.faint }]}>{relative}</Text>
                      ) : null}
                    </View>

                    <LinkedText style={[styles.noteBody, { color: palette.ink }]}>{note.body}</LinkedText>

                    {activePromotion ? (
                      <View style={styles.promotedRow}>
                        <View
                          style={[
                            styles.promotedBadge,
                            { backgroundColor: tint(palette.success, "26") },
                          ]}
                        >
                          <CheckCircle2 size={13} color={palette.success} />
                          <Text style={[styles.promotedText, { color: palette.success }]}>
                            Promoted to {agentLabel} · #{activePromotion.seq}
                          </Text>
                        </View>
                      </View>
                    ) : canDrive ? (
                      <View style={[styles.promoteFooter, { borderTopColor: palette.border }]}>
                        <View style={styles.targetMeta}>
                          <Bot size={14} color={palette.muted} />
                          <Text numberOfLines={1} style={[styles.targetText, { color: palette.muted }]}>
                            Target: <Text style={{ color: palette.ink, fontWeight: "600" }}>{agentLabel}</Text>
                          </Text>
                        </View>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Promote note to agent`}
                          disabled={!connected || promotingNoteId !== null}
                          onPress={() => onPromote(note)}
                          style={[
                            styles.promoteButton,
                            {
                              backgroundColor: palette.accent,
                              opacity: !connected || promotingNoteId !== null ? 0.55 : 1,
                            },
                          ]}
                        >
                          <ArrowUpRight size={15} color={palette.accentInk} />
                          <Text style={[styles.promoteButtonText, { color: palette.accentInk }]}>
                            {isPromoting ? "Promoting…" : "Promote to agent"}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}
                  </View>
                );
              })
            )}
          </ScrollView>

          {onPostNote ? (
            <View
              style={[
                styles.composerBar,
                {
                  backgroundColor: palette.card,
                  borderTopColor: palette.border,
                  paddingBottom: Math.max(16, insets.bottom + 8),
                },
              ]}
            >
              <TextInput
                accessibilityLabel="Add a note for this session"
                value={draft}
                onChangeText={setDraft}
                editable={connected && !posting}
                placeholder="Add a note for this session…"
                placeholderTextColor={palette.faint}
                returnKeyType="send"
                onSubmitEditing={() => void handlePost()}
                style={[
                  styles.composerInput,
                  { backgroundColor: palette.page, color: palette.ink, borderColor: palette.border },
                ]}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Post note"
                disabled={!connected || posting || !draft.trim()}
                onPress={() => void handlePost()}
                style={[
                  styles.postButton,
                  {
                    backgroundColor: draft.trim() && connected ? palette.accent : palette.raised,
                    borderColor: palette.border,
                    opacity: !connected || posting || !draft.trim() ? 0.5 : 1,
                  },
                ]}
              >
                <ArrowUp size={18} color={draft.trim() && connected ? palette.accentInk : palette.ink} />
              </Pressable>
            </View>
          ) : null}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: "flex-end" },
  scrim: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(0, 0, 0, 0.58)" },
  sheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: StyleSheet.hairlineWidth,
    maxHeight: "86%",
    minHeight: "48%",
    overflow: "hidden",
  },
  headerArea: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  handle: { width: 36, height: 4, borderRadius: 2, alignSelf: "center", opacity: 0.45 },
  headerRow: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 10 },
  headerCopy: { flex: 1, minWidth: 0 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { fontSize: 17, fontWeight: "600" },
  countPill: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999 },
  countText: { fontSize: 11.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  subtitle: { fontSize: 12.5, marginTop: 3, lineHeight: 17 },
  closeButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  errorBanner: {
    marginHorizontal: 16,
    marginTop: 12,
    padding: 11,
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  errorText: { flex: 1, fontSize: 12.5, lineHeight: 17 },
  scroll: { flex: 1 },
  notesList: { padding: 16, gap: 12, paddingBottom: 20 },
  emptyBox: { paddingVertical: 32, paddingHorizontal: 16, alignItems: "center", gap: 8 },
  emptyTitle: { fontSize: 15, fontWeight: "600" },
  emptyDetail: { fontSize: 13, textAlign: "center", lineHeight: 19 },
  noteCard: {
    padding: 14,
    borderRadius: 16,
    borderWidth: 1,
    gap: 9,
  },
  noteTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  noteAuthor: { fontSize: 12.5, fontWeight: "600" },
  noteTime: { fontSize: 11.5 },
  noteBody: { fontSize: 14, lineHeight: 20 },
  promotedRow: { flexDirection: "row", alignItems: "center", paddingTop: 2 },
  promotedBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  promotedText: { fontSize: 11.5, fontWeight: "600" },
  promoteFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  targetMeta: { flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 },
  targetText: { fontSize: 12, flexShrink: 1 },
  promoteButton: {
    minHeight: 36,
    paddingHorizontal: 13,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  promoteButtonText: { fontSize: 13, fontWeight: "600" },
  composerBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  composerInput: {
    flex: 1,
    minHeight: 42,
    paddingHorizontal: 14,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 14,
  },
  postButton: {
    width: 42,
    height: 42,
    borderRadius: 21,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
});
