import { useEffect, useMemo, useState } from "react";
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Bookmark, Plus, Search, Trash2, X } from "lucide-react-native";
import type { HostSnippet, SaveHostSnippetInput, SaveSnippetResult, ControlResult } from "@mobile/data/host-api";
import {
  COMPOSER_EXTRAS_FORBIDDEN_MESSAGE,
  extractSnippetVariables,
  filterSnippets,
  normalizeSnippetKeyword,
} from "@mobile/data/use-composer-extras";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Button } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

export interface SnippetPickerSheetProps {
  visible: boolean;
  snippets: readonly HostSnippet[];
  canEdit: boolean;
  loading?: boolean;
  busy?: boolean;
  error?: string | null;
  currentDraft?: string;
  onClose(): void;
  onSelect(snippet: HostSnippet): void;
  onSave(input: SaveHostSnippetInput): Promise<SaveSnippetResult>;
  onDelete(id: string): Promise<ControlResult>;
}

/**
 * Saved Prompt Snippets bottom sheet with search, Personal/Organization grouping,
 * `{{var}}` badge counts, Save draft as snippet, and personal snippet deletion (PRO-630 `30.02`).
 */
export function SnippetPickerSheet({
  visible,
  snippets,
  canEdit,
  loading = false,
  busy = false,
  error = null,
  currentDraft = "",
  onClose,
  onSelect,
  onSave,
  onDelete,
}: SnippetPickerSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [keyword, setKeyword] = useState("");
  const [body, setBody] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) {
      setQuery("");
      setCreating(false);
      setFormError(null);
    }
  }, [visible]);

  const filtered = useMemo(() => filterSnippets(snippets, query), [snippets, query]);
  const personal = useMemo(() => filtered.filter((s) => s.scope === "personal"), [filtered]);
  const organization = useMemo(() => filtered.filter((s) => s.scope === "organization"), [filtered]);

  if (!visible) return null;

  const openSaveForm = () => {
    setName("");
    setKeyword("");
    setBody(currentDraft.trim());
    setFormError(null);
    setCreating(true);
  };

  const handleSave = async () => {
    setFormError(null);
    const res = await onSave({
      name: name.trim(),
      ...(keyword.trim() ? { keyword: normalizeSnippetKeyword(keyword) } : {}),
      body: body.trim(),
    });
    if (res.saved) {
      setCreating(false);
      setName("");
      setKeyword("");
      setBody("");
    } else {
      setFormError(res.message);
    }
  };

  const renderSnippetRow = (snippet: HostSnippet, idx: number, total: number) => {
    const vars = extractSnippetVariables(snippet.body);
    return (
      <View
        key={snippet.id}
        style={[
          styles.snippetRow,
          idx < total - 1 && { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Use snippet ${snippet.name}`}
          onPress={() => onSelect(snippet)}
          style={styles.snippetMain}
        >
          <View style={styles.snippetHeader}>
            <Text numberOfLines={1} style={[styles.snippetName, { color: palette.ink }]}>{snippet.name}</Text>
            <View style={[styles.varPill, { backgroundColor: vars.length > 0 ? `${palette.accent}1f` : palette.card }]}>
              <Text style={[styles.varPillText, { color: vars.length > 0 ? palette.accent : palette.muted }]}>
                {vars.length > 0 ? `${vars.length} ${vars.length === 1 ? "var" : "vars"}` : "Instant"}
              </Text>
            </View>
          </View>
          <Text numberOfLines={2} style={[styles.snippetBody, { color: palette.muted }]}>
            {snippet.keyword ? `;${snippet.keyword} · ` : ""}{snippet.body}
          </Text>
        </Pressable>
        {canEdit && !snippet.readOnly ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Delete snippet ${snippet.name}`}
            disabled={busy}
            hitSlop={8}
            onPress={() => void onDelete(snippet.id)}
            style={({ pressed }) => [styles.deleteBtn, { opacity: busy ? 0.4 : pressed ? 0.6 : 1 }]}
          >
            <Trash2 size={16} color={palette.danger} />
          </Pressable>
        ) : null}
      </View>
    );
  };

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close prompt snippets" style={styles.backdrop} onPress={onClose} />
      <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()}>
        <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}>
          <View style={[styles.grabber, { backgroundColor: palette.border }]} />
          <View style={styles.headerRow}>
            <View style={styles.titleRow}>
              <Bookmark size={17} color={palette.accent} />
              <Text style={[styles.title, { color: palette.ink }]}>Prompt Snippets</Text>
            </View>
            {canEdit && !creating ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={currentDraft.trim() ? "Save draft as snippet" : "New snippet"}
                onPress={openSaveForm}
                style={({ pressed }) => [styles.saveDraftBtn, { backgroundColor: pressed ? palette.selected : palette.raised, borderColor: palette.border }]}
              >
                <Plus size={14} color={palette.accent} />
                <Text style={[styles.saveDraftText, { color: palette.ink }]}>
                  {currentDraft.trim() ? "Save draft" : "New snippet"}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {creating ? (
            <View style={styles.form}>
              <Text style={[styles.sectionLabel, { color: palette.muted }]}>Save Snippet</Text>
              <TextInput
                accessibilityLabel="Snippet name"
                value={name}
                onChangeText={setName}
                placeholder="Name (e.g. PR Security Audit)"
                placeholderTextColor={palette.faint}
                style={[styles.input, { color: palette.ink, backgroundColor: palette.raised, borderColor: palette.border }]}
              />
              <TextInput
                accessibilityLabel="Snippet keyword"
                value={keyword}
                onChangeText={setKeyword}
                placeholder="Keyword (optional, e.g. pr-audit)"
                placeholderTextColor={palette.faint}
                autoCapitalize="none"
                style={[styles.input, { color: palette.ink, backgroundColor: palette.raised, borderColor: palette.border }]}
              />
              <TextInput
                accessibilityLabel="Snippet body"
                value={body}
                onChangeText={setBody}
                multiline
                placeholder="Prompt template… Use {{variable}} for placeholders"
                placeholderTextColor={palette.faint}
                style={[styles.bodyInput, { color: palette.ink, backgroundColor: palette.raised, borderColor: palette.border }]}
              />
              {formError ? <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{formError}</Text> : null}
              <View style={styles.formActions}>
                <Button label="Cancel" kind="secondary" size="small" disabled={busy} onPress={() => setCreating(false)} style={styles.flex} />
                <Button label={busy ? "Saving…" : "Save snippet"} size="small" disabled={busy || !name.trim() || !body.trim()} onPress={() => void handleSave()} style={styles.flex} />
              </View>
            </View>
          ) : (
            <>
              <View style={[styles.searchBox, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                <Search size={15} color={palette.faint} />
                <TextInput
                  accessibilityLabel="Search snippets"
                  value={query}
                  onChangeText={setQuery}
                  placeholder="Search snippets or /triggers…"
                  placeholderTextColor={palette.faint}
                  style={[styles.searchInput, { color: palette.ink }]}
                />
                {query ? (
                  <Pressable accessibilityRole="button" accessibilityLabel="Clear snippet search" hitSlop={8} onPress={() => setQuery("")}>
                    <X size={15} color={palette.faint} />
                  </Pressable>
                ) : null}
              </View>

              {!canEdit ? (
                <Text style={[styles.readOnlyNote, { color: palette.muted }]}>{COMPOSER_EXTRAS_FORBIDDEN_MESSAGE}</Text>
              ) : null}
              {error ? <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{error}</Text> : null}

              <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
                {loading && snippets.length === 0 ? (
                  <Text style={[styles.emptyText, { color: palette.muted }]}>Loading snippets…</Text>
                ) : filtered.length === 0 ? (
                  <Text style={[styles.emptyText, { color: palette.muted }]}>
                    {snippets.length === 0 ? "No saved snippets on this computer yet." : "No snippets match your search."}
                  </Text>
                ) : (
                  <View style={styles.sections}>
                    {personal.length > 0 ? (
                      <View style={styles.section}>
                        <Text style={[styles.sectionLabel, { color: palette.muted }]}>Personal ({personal.length})</Text>
                        <View style={[styles.group, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                          {personal.map((item, idx) => renderSnippetRow(item, idx, personal.length))}
                        </View>
                      </View>
                    ) : null}
                    {organization.length > 0 ? (
                      <View style={styles.section}>
                        <Text style={[styles.sectionLabel, { color: palette.muted }]}>Organization · Read-only ({organization.length})</Text>
                        <View style={[styles.group, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                          {organization.map((item, idx) => renderSnippetRow(item, idx, organization.length))}
                        </View>
                      </View>
                    ) : null}
                  </View>
                )}
              </ScrollView>
            </>
          )}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.48)" },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 10, gap: 12, maxHeight: "84%" },
  grabber: { alignSelf: "center", width: 36, height: 5, borderRadius: 3 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { fontSize: 17, fontWeight: "600" },
  saveDraftBtn: { flexDirection: "row", alignItems: "center", gap: 5, minHeight: 34, paddingHorizontal: 11, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth },
  saveDraftText: { fontSize: 13, fontWeight: "600" },
  searchBox: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 42, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 11 },
  searchInput: { flex: 1, fontSize: 14, paddingVertical: 8 },
  list: { maxHeight: 360 },
  sections: { gap: 14 },
  section: { gap: 6 },
  sectionLabel: { fontSize: 11, fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.6 },
  group: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  snippetRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 10 },
  snippetMain: { flex: 1, gap: 4 },
  snippetHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  snippetName: { flex: 1, fontSize: 14, fontWeight: "600" },
  varPill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 7 },
  varPillText: { fontSize: 11, fontWeight: "600" },
  snippetBody: { fontSize: 12, lineHeight: 17 },
  deleteBtn: { width: 34, height: 34, alignItems: "center", justifyContent: "center" },
  form: { gap: 10 },
  input: { minHeight: 42, borderRadius: 11, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, fontSize: 14 },
  bodyInput: { minHeight: 96, maxHeight: 160, borderRadius: 11, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, textAlignVertical: "top" },
  formActions: { flexDirection: "row", gap: 10 },
  flex: { flex: 1 },
  readOnlyNote: { fontSize: 12, lineHeight: 17 },
  error: { fontSize: 13, lineHeight: 18 },
  emptyText: { fontSize: 14, textAlign: "center", paddingVertical: 20 },
});
