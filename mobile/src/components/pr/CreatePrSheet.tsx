/**
 * PRO-634: Create PR Sheet (Superdesign 34.03b).
 *
 * Driver-only modal sheet with Title, Base branch, Description, and Draft toggle
 * calling `prSync.createPr(...)`.
 */
import { typography } from "@mobile/ui/typography";
import { useEffect, useState } from "react";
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
import { Check, GitPullRequest, X } from "lucide-react-native";
import type { PrSyncController } from "../../data/use-pr-sync";
import { useTheme } from "../../ui/theme";
import { MONO_FONT } from "../CodeView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

function defaultTitleFromBranch(branch: string | null | undefined): string {
  if (!branch) return "";
  return branch
    .replace(/^(feat|fix|chore|refactor|docs)\//i, "$1: ")
    .replace(/[-_]+/g, " ")
    .trim();
}

export interface CreatePrSheetProps {
  visible: boolean;
  branch: string | null;
  defaultBase?: string;
  prSync: PrSyncController;
  onCreated?: () => void;
  onClose: () => void;
}

export function CreatePrSheet({
  visible,
  branch,
  defaultBase = "main",
  prSync,
  onCreated,
  onClose,
}: CreatePrSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [base, setBase] = useState(defaultBase);
  const [draft, setDraft] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setTitle((prev) => prev || defaultTitleFromBranch(branch));
      setBase(defaultBase || "main");
      setLocalError(null);
    }
  }, [visible, branch, defaultBase]);

  if (!visible) return null;

  const handleSubmit = async () => {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setLocalError("Enter a pull request title.");
      return;
    }
    setLocalError(null);
    const res = await prSync.createPr({
      title: trimmedTitle,
      body: body.trim() || undefined,
      base: base.trim() || undefined,
      draft,
    });
    if (res.ok) {
      setTitle("");
      setBody("");
      setDraft(false);
      onCreated?.();
      onClose();
    } else {
      setLocalError(res.message);
    }
  };

  const errorMessage = localError ?? prSync.error;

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
            <Text style={[styles.title, { color: palette.ink }]}>Create pull request</Text>
            <Text style={[styles.subtitle, { color: palette.muted }]}>
              {base.trim() || "main"} ← {branch ?? "HEAD"}
            </Text>
          </View>
          <Pressable hitSlop={5}
            accessibilityRole="button"
            accessibilityLabel="Close create PR sheet"
            onPress={onClose}
            style={[styles.iconBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <X size={16} color={palette.ink} />
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={styles.content} style={styles.body}>
          {errorMessage ? (
            <View
              accessibilityRole="alert"
              style={[
                styles.errorBox,
                { backgroundColor: tint(palette.danger, "20"), borderColor: tint(palette.danger, "55") },
              ]}
            >
              <Text style={[styles.errorText, { color: palette.danger }]}>{errorMessage}</Text>
            </View>
          ) : null}

          <View style={styles.field}>
            <Text style={[styles.label, { color: palette.muted }]}>Title</Text>
            <TextInput
              accessibilityLabel="PR title"
              value={title}
              onChangeText={(next) => {
                setTitle(next);
                if (localError) setLocalError(null);
              }}
              placeholder="Summarize your changes…"
              placeholderTextColor={palette.faint}
              style={[styles.input, { backgroundColor: palette.card, borderColor: palette.border, color: palette.ink }]}
            />
          </View>

          <View style={styles.field}>
            <Text style={[styles.label, { color: palette.muted }]}>Base branch</Text>
            <TextInput
              accessibilityLabel="PR base branch"
              value={base}
              onChangeText={setBase}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="main"
              placeholderTextColor={palette.faint}
              style={[
                styles.input,
                styles.monoInput,
                { backgroundColor: palette.card, borderColor: palette.border, color: palette.ink },
              ]}
            />
          </View>

          <View style={styles.field}>
            <Text style={[styles.label, { color: palette.muted }]}>Description</Text>
            <TextInput
              accessibilityLabel="PR description"
              value={body}
              onChangeText={setBody}
              multiline
              placeholder="What changed and how was it tested?"
              placeholderTextColor={palette.faint}
              style={[
                styles.textarea,
                { backgroundColor: palette.card, borderColor: palette.border, color: palette.ink },
              ]}
            />
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Create as draft pull request"
            accessibilityState={{ selected: draft }}
            onPress={() => setDraft((v) => !v)}
            style={[
              styles.draftRow,
              {
                backgroundColor: draft ? palette.selected : palette.card,
                borderColor: draft ? palette.accent : palette.border,
              },
            ]}
          >
            <View style={styles.draftCopy}>
              <Text style={[styles.draftTitle, { color: palette.ink }]}>Create as draft PR</Text>
              <Text style={[styles.draftSub, { color: palette.muted }]}>
                Keep review requests and merge disabled until marked ready.
              </Text>
            </View>
            <View
              style={[
                styles.checkbox,
                {
                  borderColor: draft ? palette.accent : palette.border,
                  backgroundColor: draft ? palette.accent : "transparent",
                },
              ]}
            >
              {draft ? <Check size={13} color={palette.accentInk} /> : null}
            </View>
          </Pressable>
        </ScrollView>

        <View style={[styles.footer, { backgroundColor: palette.card, borderTopColor: palette.border }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel creating PR"
            onPress={onClose}
            style={[styles.cancelBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <Text style={[styles.cancelText, { color: palette.ink }]}>Cancel</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={draft ? "Submit draft PR" : "Submit pull request"}
            disabled={prSync.busy}
            onPress={() => void handleSubmit()}
            style={[styles.submitBtn, { backgroundColor: palette.accent, opacity: prSync.busy ? 0.6 : 1 }]}
          >
            <GitPullRequest size={16} color={palette.accentInk} />
            <Text style={[styles.submitText, { color: palette.accentInk }]}>
              {prSync.busy ? "Creating…" : draft ? "Create draft PR" : "Create PR"}
            </Text>
          </Pressable>
        </View>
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
  title: { fontSize: 16, fontWeight: "600" },
  subtitle: { ...typography.code, fontFamily: MONO_FONT, marginTop: 1 },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  body: { flex: 1 },
  content: { padding: 16, gap: 14, paddingBottom: 32 },
  errorBox: { padding: 11, borderRadius: 12, borderWidth: 1 },
  errorText: { ...typography.body, fontWeight: "500" },
  field: { gap: 6 },
  label: { ...typography.support, fontWeight: "600" },
  input: {
    minHeight: 42,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 15,
  },
  monoInput: { fontFamily: MONO_FONT, ...typography.code },
  textarea: {
    minHeight: 110,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13,
    textAlignVertical: "top",
  },
  draftRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    padding: 13,
    borderRadius: 12,
    borderWidth: 1,
  },
  draftCopy: { flex: 1, gap: 2 },
  draftTitle: { ...typography.body, fontWeight: "600" },
  draftSub: { ...typography.support },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 8,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  cancelBtn: {
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelText: { ...typography.body, fontWeight: "600" },
  submitBtn: {
    flex: 1,
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
  },
  submitText: { ...typography.body, fontWeight: "600" },
});
