import { useEffect, useState } from "react";
import { KeyboardAvoidingView, Modal, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { X } from "lucide-react-native";
import { keyboardAvoidingBehavior } from "../keyboard";
import { Button } from "../primitives";
import { useTheme } from "../theme";

export const MAX_SESSION_TITLE_LENGTH = 200;

export interface RenameSessionSheetProps {
  visible: boolean;
  currentTitle: string;
  busy?: boolean;
  error?: string | null;
  onSave(nextTitle: string): void;
  onClose(): void;
}

/**
 * Bottom sheet for renaming a session (`sessions.rename`, 1..200 chars).
 */
export function RenameSessionSheet({
  visible,
  currentTitle,
  busy = false,
  error = null,
  onSave,
  onClose,
}: RenameSessionSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [value, setValue] = useState(currentTitle);

  useEffect(() => {
    if (visible) setValue(currentTitle);
  }, [currentTitle, visible]);

  if (!visible) return null;

  const trimmed = value.trim();
  const unchanged = trimmed === currentTitle.trim();
  const invalid = trimmed.length === 0 || trimmed.length > MAX_SESSION_TITLE_LENGTH;
  const saveDisabled = busy || invalid || unchanged;

  const submit = () => {
    if (!saveDisabled) onSave(trimmed);
  };

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()} style={styles.overlay}>
        <Pressable
          testID="rename-session-backdrop"
          accessibilityRole="button"
          accessibilityLabel="Close rename sheet"
          onPress={onClose}
          style={styles.backdrop}
        />
        <View
          testID="rename-session-sheet"
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
          style={[
            styles.sheet,
            { backgroundColor: palette.card, borderColor: palette.border, paddingBottom: insets.bottom + 16 },
          ]}
        >
          <View style={[styles.handle, { backgroundColor: palette.faint }]} />
          <View style={styles.header}>
            <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
              Rename session
            </Text>
            <Pressable hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Close"
              onPress={onClose}
              style={[styles.closeBtn, { backgroundColor: palette.raised }]}
            >
              <X size={16} color={palette.muted} />
            </Pressable>
          </View>

          <TextInput
            accessibilityLabel="Session name"
            value={value}
            onChangeText={setValue}
            placeholder="Session title"
            placeholderTextColor={palette.faint}
            maxLength={MAX_SESSION_TITLE_LENGTH}
            autoFocus
            returnKeyType="done"
            onSubmitEditing={submit}
            editable={!busy}
            style={[
              styles.input,
              { backgroundColor: palette.raised, color: palette.ink, borderColor: palette.border },
            ]}
          />

          {error ? (
            <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>
              {error}
            </Text>
          ) : null}

          <View style={styles.actions}>
            <Button label="Cancel" kind="secondary" onPress={onClose} disabled={busy} style={styles.flex} />
            <Button label={busy ? "Saving…" : "Save"} onPress={submit} disabled={saveDisabled} style={styles.flex} />
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: "flex-end",
  },
  backdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "#00000080",
  },
  sheet: {
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 14,
  },
  handle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    alignSelf: "center",
    opacity: 0.55,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 2,
  },
  title: {
    fontSize: 17,
    fontWeight: "600",
    lineHeight: 22,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  input: {
    minHeight: 46,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    fontSize: 16,
  },
  error: {
    fontSize: 13,
    lineHeight: 18,
  },
  actions: {
    flexDirection: "row",
    gap: 10,
  },
  flex: {
    flex: 1,
  },
});
