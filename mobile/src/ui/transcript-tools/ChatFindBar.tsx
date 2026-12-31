import { typography } from "@mobile/ui/typography";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { ChevronDown, ChevronUp, Search, Wrench, X } from "lucide-react-native";
import type { ChatFindController } from "@mobile/data/use-transcript-tools";
import { useTheme } from "@mobile/ui/theme";

export interface ChatFindBarProps {
  controller: ChatFindController;
  onClose?(): void;
}

/**
 * In-chat search bar (`ChatFind`) anchored above the transcript (PRO-631 `31.01`):
 * literal search input, match counter (`3 / 12` / `No matches`), prev/next match
 * navigation, case sensitivity (`Aa`), and tool-output inclusion toggle.
 */
export function ChatFindBar({ controller, onClose }: ChatFindBarProps) {
  const { palette } = useTheme();
  if (!controller.open) return null;

  const hasHits = controller.hits.length > 0;
  const close = () => {
    controller.clear();
    controller.setOpen(false);
    onClose?.();
  };

  return (
    <View
      testID="chat-find-bar"
      style={[styles.bar, { backgroundColor: palette.card, borderBottomColor: palette.border }]}
    >
      <View style={[styles.inputRow, { backgroundColor: palette.raised, borderColor: palette.border }]}>
        <Search size={15} color={palette.faint} />
        <TextInput
          accessibilityLabel="Find in chat"
          value={controller.query}
          onChangeText={controller.setQuery}
          placeholder="Find in chat…"
          placeholderTextColor={palette.faint}
          autoFocus
          returnKeyType="search"
          onSubmitEditing={controller.next}
          style={[styles.input, { color: palette.ink }]}
        />
        {controller.counterLabel ? (
          <Text
            testID="chat-find-counter"
            accessibilityLiveRegion="polite"
            style={[styles.counter, { color: hasHits ? palette.muted : palette.warning }]}
          >
            {controller.counterLabel}
          </Text>
        ) : null}
        {controller.query.length > 0 ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Clear search query" hitSlop={8} onPress={controller.clear}>
            <X size={14} color={palette.faint} />
          </Pressable>
        ) : null}
      </View>

      <View style={styles.controls}>
        <Pressable hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Match case"
          accessibilityState={{ selected: controller.matchCase }}
          onPress={() => controller.setMatchCase(!controller.matchCase)}
          style={[
            styles.toggleBtn,
            {
              backgroundColor: controller.matchCase ? palette.selected : palette.raised,
              borderColor: controller.matchCase ? palette.accent : palette.border,
            },
          ]}
        >
          <Text style={[styles.toggleText, { color: controller.matchCase ? palette.accent : palette.muted }]}>Aa</Text>
        </Pressable>

        <Pressable hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Include tool output"
          accessibilityState={{ selected: controller.includeToolOutput }}
          onPress={() => controller.setIncludeToolOutput(!controller.includeToolOutput)}
          style={[
            styles.toggleBtn,
            {
              backgroundColor: controller.includeToolOutput ? palette.selected : palette.raised,
              borderColor: controller.includeToolOutput ? palette.accent : palette.border,
            },
          ]}
        >
          <Wrench size={12} color={controller.includeToolOutput ? palette.accent : palette.muted} />
          <Text style={[styles.toggleText, { color: controller.includeToolOutput ? palette.ink : palette.muted }]}>Tools</Text>
        </Pressable>

        <View style={styles.navGroup}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Previous match"
            disabled={!hasHits}
            hitSlop={6}
            onPress={controller.prev}
            style={[styles.navBtn, { backgroundColor: palette.raised, borderColor: palette.border, opacity: hasHits ? 1 : 0.4 }]}
          >
            <ChevronUp size={16} color={palette.ink} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Next match"
            disabled={!hasHits}
            hitSlop={6}
            onPress={controller.next}
            style={[styles.navBtn, { backgroundColor: palette.raised, borderColor: palette.border, opacity: hasHits ? 1 : 0.4 }]}
          >
            <ChevronDown size={16} color={palette.ink} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close chat search"
            hitSlop={8}
            onPress={close}
            style={[styles.navBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <X size={15} color={palette.muted} />
          </Pressable>
        </View>
      </View>

      {controller.activeHit ? (
        <Text numberOfLines={1} style={[styles.excerpt, { color: palette.muted }]}>
          Turn #{controller.activeHit.turnIndex + 1} · {controller.activeHit.snippet}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { paddingHorizontal: 12, paddingVertical: 8, gap: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  inputRow: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 38, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 10 },
  input: { flex: 1, ...typography.body, paddingVertical: 6 },
  counter: { ...typography.support, fontWeight: "600", fontVariant: ["tabular-nums"] },
  controls: { flexDirection: "row", alignItems: "center", gap: 6 },
  toggleBtn: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 28, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 8 },
  toggleText: { ...typography.support, fontWeight: "600" },
  navGroup: { flexDirection: "row", alignItems: "center", gap: 6, marginLeft: "auto" },
  navBtn: { width: 30, height: 28, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  excerpt: { ...typography.support },
});
