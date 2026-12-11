/**
 * PRO-635: Desktop-synced Inline Diff Comment Bubble (Superdesign 35.01).
 *
 * Displays an inline review comment anchored to a diff line with Driver-gated
 * Edit (inline editor) and Delete controls.
 */
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { Check, Pencil, Trash2 } from "lucide-react-native";
import type { ReviewComment } from "../../data/phase2-types";
import { useTheme } from "../../ui/theme";
import { MONO_FONT } from "../CodeView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

function formatAuthorLabel(comment: ReviewComment): string {
  if (comment.author.login) return `@${comment.author.login}`;
  if (comment.author.name) return comment.author.name;
  if (comment.author.kind === "agent") return "Agent";
  if (comment.author.kind === "github") return "GitHub";
  return "You";
}

export interface InlineCommentBubbleProps {
  comment: ReviewComment;
  canDrive: boolean;
  busy?: boolean;
  onUpdate?: (id: string, revision: number, note: string) => Promise<boolean | void> | boolean | void;
  onDelete?: (id: string, revision: number) => Promise<boolean | void> | boolean | void;
}

export function InlineCommentBubble({
  comment,
  canDrive,
  busy = false,
  onUpdate,
  onDelete,
}: InlineCommentBubbleProps) {
  const { palette } = useTheme();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment.note);
  const [saving, setSaving] = useState(false);

  const lineLabel =
    comment.startLine === comment.endLine
      ? `L${comment.startLine}`
      : `L${comment.startLine}–${comment.endLine}`;

  const handleSave = async () => {
    const trimmed = draft.trim();
    if (!trimmed || !onUpdate) return;
    setSaving(true);
    try {
      const ok = await onUpdate(comment.id, comment.revision, trimmed);
      if (ok !== false) setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <View
      accessibilityLabel={`Inline comment on line ${comment.startLine}`}
      style={[
        styles.bubble,
        {
          backgroundColor: palette.card,
          borderColor: comment.sent ? palette.border : tint(palette.accent, "58") ?? palette.border,
        },
      ]}
    >
      <View style={styles.topRow}>
        <View style={styles.metaRow}>
          <Text style={[styles.author, { color: palette.ink }]}>{formatAuthorLabel(comment)}</Text>
          <View style={[styles.pill, { backgroundColor: palette.raised }]}>
            <Text style={[styles.pillText, { color: palette.muted }]}>
              {lineLabel} · {comment.side}
            </Text>
          </View>
          {comment.sent ? (
            <View style={[styles.pill, { backgroundColor: tint(palette.success, "22") }]}>
              <Text style={[styles.pillText, { color: palette.success }]}>Sent</Text>
            </View>
          ) : (
            <View style={[styles.pill, { backgroundColor: tint(palette.accent, "22") }]}>
              <Text style={[styles.pillText, { color: palette.accent }]}>Pending</Text>
            </View>
          )}
          {comment.outdated ? (
            <View style={[styles.pill, { backgroundColor: tint(palette.warning, "22") }]}>
              <Text style={[styles.pillText, { color: palette.warning }]}>Outdated</Text>
            </View>
          ) : null}
        </View>

        {canDrive && !editing ? (
          <View style={styles.iconActions}>
            {onUpdate ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Edit comment ${comment.id}`}
                disabled={busy}
                onPress={() => {
                  setDraft(comment.note);
                  setEditing(true);
                }}
                style={[styles.iconBtn, { backgroundColor: palette.raised }]}
              >
                <Pencil size={12} color={palette.ink} />
              </Pressable>
            ) : null}
            {onDelete ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Delete comment ${comment.id}`}
                disabled={busy}
                onPress={() => void onDelete(comment.id, comment.revision)}
                style={[styles.iconBtn, { backgroundColor: tint(palette.danger, "20") }]}
              >
                <Trash2 size={12} color={palette.danger} />
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>

      {editing ? (
        <View style={styles.editWrap}>
          <TextInput
            accessibilityLabel={`Edit note for comment ${comment.id}`}
            value={draft}
            onChangeText={setDraft}
            multiline
            style={[
              styles.input,
              { backgroundColor: palette.page, borderColor: palette.border, color: palette.ink },
            ]}
          />
          <View style={styles.editActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Cancel editing comment"
              disabled={saving}
              onPress={() => {
                setEditing(false);
                setDraft(comment.note);
              }}
              style={[styles.smallBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <Text style={[styles.smallBtnText, { color: palette.muted }]}>Cancel</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Save edited comment"
              disabled={saving || !draft.trim()}
              onPress={() => void handleSave()}
              style={[
                styles.saveBtn,
                { backgroundColor: palette.accent, opacity: saving || !draft.trim() ? 0.5 : 1 },
              ]}
            >
              <Check size={12} color={palette.accentInk} />
              <Text style={[styles.saveBtnText, { color: palette.accentInk }]}>Save</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <Text style={[styles.noteText, { color: palette.ink }]}>{comment.note}</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  bubble: {
    marginHorizontal: 10,
    marginVertical: 5,
    padding: 10,
    borderRadius: 12,
    borderWidth: 1,
    gap: 6,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  metaRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 5,
  },
  author: { fontSize: 12, fontWeight: "700" },
  pill: { paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: 999 },
  pillText: { fontSize: 10, fontWeight: "600", fontFamily: MONO_FONT },
  iconActions: { flexDirection: "row", alignItems: "center", gap: 6 },
  iconBtn: {
    width: 26,
    height: 26,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  noteText: { fontSize: 12.5, lineHeight: 18 },
  editWrap: { gap: 7 },
  input: {
    minHeight: 54,
    paddingHorizontal: 9,
    paddingVertical: 7,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 12.5,
    textAlignVertical: "top",
  },
  editActions: { flexDirection: "row", justifyContent: "flex-end", gap: 7 },
  smallBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  smallBtnText: { fontSize: 12, fontWeight: "600" },
  saveBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 8,
  },
  saveBtnText: { fontSize: 12, fontWeight: "600" },
});
