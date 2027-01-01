/**
 * PRO-635: Anchored Inline Diff Comment Composer (Superdesign 35.01).
 *
 * Opened when a Driver taps a diff line gutter (`(path, line, side)`).
 */
import { typography } from "@mobile/ui/typography";
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { Plus, X } from "lucide-react-native";
import type { ReviewCommentSide } from "../../data/phase2-types";
import { useTheme } from "../../ui/theme";
import { MONO_FONT } from "../CodeView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

export interface InlineCommentComposerProps {
  path: string;
  line: number;
  side: ReviewCommentSide;
  lineText?: string;
  busy?: boolean;
  onSubmit: (note: string) => Promise<boolean | void> | boolean | void;
  onCancel: () => void;
}

export function InlineCommentComposer({
  path,
  line,
  side,
  lineText,
  busy = false,
  onSubmit,
  onCancel,
}: InlineCommentComposerProps) {
  const { palette } = useTheme();
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async () => {
    const trimmed = note.trim();
    if (!trimmed) return;
    setSubmitting(true);
    try {
      const ok = await onSubmit(trimmed);
      if (ok !== false) {
        setNote("");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const disabled = busy || submitting || !note.trim();

  return (
    <View
      accessibilityLabel={`Inline comment composer for ${path} line ${line}`}
      style={[
        styles.card,
        {
          backgroundColor: palette.card,
          borderColor: tint(palette.accent, "66") ?? palette.accent,
        },
      ]}
    >
      <View style={[styles.header, { backgroundColor: palette.raised, borderBottomColor: palette.border }]}>
        <Text numberOfLines={1} style={[styles.anchorText, { color: palette.ink }]}>
          Comment on <Text style={{ color: palette.accent }}>L{line}</Text> ({side})
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close inline comment composer"
          onPress={onCancel}
          style={styles.closeBtn}
        >
          <X size={14} color={palette.muted} />
        </Pressable>
      </View>

      {lineText !== undefined && lineText.trim().length > 0 ? (
        <View style={[styles.linePreview, { backgroundColor: palette.page, borderBottomColor: palette.border }]}>
          <Text numberOfLines={1} style={[styles.linePreviewText, { color: palette.muted }]}>
            {lineText}
          </Text>
        </View>
      ) : null}

      <View style={styles.body}>
        <TextInput
          accessibilityLabel="Inline review comment note"
          value={note}
          onChangeText={setNote}
          placeholder="Leave a review comment for the agent…"
          placeholderTextColor={palette.faint}
          multiline
          style={[
            styles.input,
            { backgroundColor: palette.page, borderColor: palette.border, color: palette.ink },
          ]}
        />
        <View style={styles.actions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel inline comment"
            disabled={busy || submitting}
            onPress={onCancel}
            style={[styles.cancelBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <Text style={[styles.cancelText, { color: palette.muted }]}>Cancel</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Add inline comment"
            disabled={disabled}
            onPress={() => void handleSubmit()}
            style={[styles.submitBtn, { backgroundColor: palette.accent, opacity: disabled ? 0.5 : 1 }]}
          >
            <Plus size={13} color={palette.accentInk} />
            <Text style={[styles.submitText, { color: palette.accentInk }]}>
              {submitting ? "Adding…" : "Add comment"}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginHorizontal: 10,
    marginVertical: 6,
    borderRadius: 12,
    borderWidth: 1,
    overflow: "hidden",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  anchorText: {
    fontSize: 12,
    fontFamily: MONO_FONT,
    fontWeight: "600",
    flex: 1,
  },
  closeBtn: { padding: 3 },
  linePreview: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  linePreviewText: {
    fontSize: 12,
    fontFamily: MONO_FONT,
  },
  body: {
    padding: 10,
    gap: 8,
  },
  input: {
    minHeight: 60,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13,
    textAlignVertical: "top",
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
  },
  cancelBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  cancelText: { ...typography.support, fontWeight: "600" },
  submitBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 13,
    paddingVertical: 7,
    borderRadius: 8,
  },
  submitText: { ...typography.support, fontWeight: "600" },
});
