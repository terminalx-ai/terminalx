import { typography } from "@mobile/ui/typography";
import type { ReactNode } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Check } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "./theme";

/*
 * The parts every screen of the phone is put together from, the desktop's `components/ui/page.tsx` for a thumb:
 *
 *   StateWord   a state is a word with a dot, never a filled badge
 *   MenuSheet   what is needed now and then, in a sheet the thumb reaches, in groups
 *
 * The title, the needs-you part, rows and empty states are `Screen`, `Card`, `SectionTitle` and `EmptyState`
 * (primitives.tsx). A screen answers one question first: does anything need me, and can I answer it here?
 */

export type Tone = "neutral" | "working" | "attention" | "done" | "failed";

/** A state said in a word, with its dot. */
export function StateWord({ tone, children, size = 13, testID }: { tone: Tone; children: string; size?: 12 | 13; testID?: string }) {
  const { palette } = useTheme();
  const dot = { neutral: palette.faint, working: palette.info, attention: palette.warning, done: palette.success, failed: palette.danger }[tone];
  const ink = tone === "neutral" || tone === "done" ? palette.muted : dot;
  return <View testID={testID} style={styles.state}>
    <View style={[styles.dot, { backgroundColor: dot }]} />
    <Text numberOfLines={1} style={[styles.word, { fontSize: size, color: ink }]}>{children}</Text>
  </View>;
}

export interface MenuItem {
  id: string;
  label: string;
  /** Under the label: what it does, or why it cannot be used now. */
  detail?: string;
  icon?: (color: string) => ReactNode;
  /** At the end of the row: what it is set to. */
  value?: string;
  /** Ticked: the one in use among its group. */
  selected?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  testID?: string;
  onPress(): void;
}

export interface MenuGroup { id: string; title?: string; items: readonly (MenuItem | false | null | undefined)[] }

/**
 * A menu on the bottom edge, where a thumb is. A tap closes it and then acts, so a sheet the action opens is not
 * mounted inside this one (iOS shows one at a time). Groups with nothing in them are not drawn.
 */
export function MenuSheet({ visible, title, note, groups, onClose, testID = "menu-sheet" }: {
  visible: boolean;
  title: string;
  note?: string;
  groups: readonly MenuGroup[];
  onClose(): void;
  testID?: string;
}) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  if (!visible) return null;
  const shown = groups.map((group) => ({ ...group, items: group.items.filter((item): item is MenuItem => !!item) })).filter((group) => group.items.length);
  return <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
    <View style={styles.backdrop}>
    <Pressable accessibilityRole="button" accessibilityLabel="Close menu" onPress={onClose} style={styles.scrim} />
    <View testID={testID} accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, { backgroundColor: palette.page, borderColor: palette.border, paddingBottom: Math.max(insets.bottom, 16) }]}>
      <View style={[styles.grabber, { backgroundColor: palette.faint }]} />
      <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { color: palette.ink }]}>{title}</Text>
      {note ? <Text style={[styles.note, { color: palette.muted }]}>{note}</Text> : null}
      <ScrollView style={styles.scroll} contentContainerStyle={styles.groups}>
        {shown.map((group) => <View key={group.id}>
          {group.title ? <Text style={[styles.groupTitle, { color: palette.muted }]}>{group.title}</Text> : null}
          {group.items.map((item) => {
            const color = item.destructive ? palette.danger : palette.ink;
            return <Pressable
              key={item.id}
              testID={item.testID ?? `menu-${item.id}`}
              accessibilityRole="button"
              accessibilityLabel={item.value ? `${item.label}, ${item.value}` : item.label}
              accessibilityHint={item.detail}
              accessibilityState={{ disabled: !!item.disabled, selected: item.selected }}
              disabled={item.disabled}
              onPress={() => { onClose(); item.onPress(); }}
              style={({ pressed }) => [styles.item, { opacity: item.disabled ? 0.45 : 1 }, pressed && { backgroundColor: palette.selected }]}
            >
              {item.icon ? <View style={styles.icon}>{item.icon(item.destructive ? palette.danger : palette.muted)}</View> : null}
              <View style={styles.body}>
                <Text style={[styles.label, { color }]}>{item.label}</Text>
                {item.detail ? <Text style={[styles.detail, { color: palette.muted }]}>{item.detail}</Text> : null}
              </View>
              {item.value ? <Text numberOfLines={1} style={[styles.value, { color: palette.muted }]}>{item.value}</Text> : null}
              {item.selected ? <Check size={18} color={palette.ink} strokeWidth={2.2} /> : null}
            </Pressable>;
          })}
        </View>)}
      </ScrollView>
    </View>
    </View>
  </Modal>;
}

const styles = StyleSheet.create({
  state: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  word: { flexShrink: 1, fontWeight: "500" },
  // The dimmed page reaches behind the sheet, so its round corners stand on it and not on the bare page.
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "#00000080" },
  scrim: { flex: 1 },
  sheet: { maxHeight: "82%", borderTopLeftRadius: 18, borderTopRightRadius: 18, borderWidth: StyleSheet.hairlineWidth, borderBottomWidth: 0, paddingTop: 8 },
  grabber: { alignSelf: "center", width: 36, height: 4, borderRadius: 2, opacity: 0.6, marginBottom: 12 },
  title: { flexShrink: 0, fontSize: 17, lineHeight: 22, fontWeight: "600", paddingHorizontal: 20 },
  note: { ...typography.support, paddingHorizontal: 20, marginTop: 2 },
  scroll: { flexGrow: 0, flexShrink: 1, marginTop: 6 },
  groups: { gap: 10, paddingHorizontal: 8, paddingBottom: 8 },
  groupTitle: { ...typography.body, paddingHorizontal: 12, paddingTop: 6, paddingBottom: 2 },
  item: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 14, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 12 },
  icon: { width: 22, alignItems: "center" },
  body: { flex: 1, minWidth: 0 },
  label: { fontSize: 16, lineHeight: 21 },
  detail: { ...typography.support, marginTop: 1 },
  value: { flexShrink: 1, maxWidth: "45%", ...typography.body },
});
