import { useEffect, useMemo, useState } from "react";
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Sparkles } from "lucide-react-native";
import type { HostSnippet } from "@mobile/data/host-api";
import { extractSnippetVariables, interpolateSnippet } from "@mobile/data/use-composer-extras";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Button } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

export interface SnippetVariablesSheetProps {
  snippet: HostSnippet | null;
  onClose(): void;
  onInsert(interpolatedText: string): void;
}

/**
 * Fill `{{var}}` template placeholders with live interpolated preview before inserting into composer (PRO-630 `30.02`).
 */
export function SnippetVariablesSheet({ snippet, onClose, onInsert }: SnippetVariablesSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const variables = useMemo(() => (snippet ? extractSnippetVariables(snippet.body) : []), [snippet]);
  const [values, setValues] = useState<Record<string, string>>({});

  useEffect(() => {
    setValues({});
  }, [snippet?.id]);

  if (!snippet) return null;

  const filledCount = variables.filter((name) => Boolean(values[name]?.trim())).length;
  const preview = interpolateSnippet(snippet.body, values);

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close template variables" style={styles.backdrop} onPress={onClose} />
      <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()}>
        <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}>
          <View style={[styles.grabber, { backgroundColor: palette.border }]} />
          <View style={styles.headerRow}>
            <View style={styles.titleGroup}>
              <Sparkles size={16} color={palette.accent} />
              <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>Fill Template Variables</Text>
            </View>
            <View style={[styles.countPill, { backgroundColor: palette.raised }]}>
              <Text style={[styles.countText, { color: filledCount === variables.length ? palette.success : palette.muted }]}>
                {filledCount} / {variables.length} filled
              </Text>
            </View>
          </View>

          <Text numberOfLines={1} style={[styles.snippetTitle, { color: palette.muted }]}>{snippet.name}</Text>

          <View style={[styles.previewBox, { backgroundColor: palette.raised, borderColor: palette.border }]}>
            <Text style={[styles.previewText, { color: palette.ink }]}>{preview}</Text>
          </View>

          <ScrollView style={styles.fields} keyboardShouldPersistTaps="handled">
            {variables.map((name) => (
              <View key={name} style={styles.field}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>{`{{${name}}}`}</Text>
                <TextInput
                  accessibilityLabel={`Value for ${name}`}
                  value={values[name] ?? ""}
                  onChangeText={(next) => setValues((prev) => ({ ...prev, [name]: next }))}
                  placeholder={`Enter ${name}…`}
                  placeholderTextColor={palette.faint}
                  style={[styles.input, { color: palette.ink, backgroundColor: palette.raised, borderColor: palette.border }]}
                />
              </View>
            ))}
          </ScrollView>

          <View style={styles.actions}>
            <Button label="Cancel" kind="secondary" onPress={onClose} style={styles.flex} />
            <Button
              label="Insert into composer"
              onPress={() => {
                onInsert(preview);
                onClose();
              }}
              style={styles.flex}
            />
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.48)" },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 10, gap: 12, maxHeight: "84%" },
  grabber: { alignSelf: "center", width: 36, height: 5, borderRadius: 3 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  titleGroup: { flexDirection: "row", alignItems: "center", gap: 7, flex: 1 },
  title: { fontSize: 17, fontWeight: "600" },
  countPill: { paddingHorizontal: 9, paddingVertical: 3, borderRadius: 999 },
  countText: { fontSize: 12, fontWeight: "600" },
  snippetTitle: { fontSize: 13, fontWeight: "500" },
  previewBox: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, padding: 12, maxHeight: 110 },
  previewText: { fontSize: 13, lineHeight: 19 },
  fields: { maxHeight: 230 },
  field: { gap: 5, marginBottom: 10 },
  fieldLabel: { fontSize: 12, fontWeight: "600" },
  input: { minHeight: 42, borderRadius: 11, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, fontSize: 15 },
  actions: { flexDirection: "row", gap: 10 },
  flex: { flex: 1 },
});
