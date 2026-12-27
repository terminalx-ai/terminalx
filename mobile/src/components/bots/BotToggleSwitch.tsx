import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useTheme } from "@mobile/ui/theme";

export const MONO_FONT =
  typeof Platform.select === "function"
    ? Platform.select({ ios: "Menlo", default: "monospace" })
    : Platform.OS === "ios"
      ? "Menlo"
      : "monospace";

/**
 * Accessible pill toggle switch styled to match Superdesign 38.01–38.04 across Dark & Light Den themes.
 */
export function BotToggleSwitch({
  value,
  onValueChange,
  label,
  disabled,
  testID,
}: {
  value: boolean;
  onValueChange(next: boolean): void;
  label: string;
  disabled?: boolean;
  testID?: string;
}) {
  const { palette } = useTheme();
  return (
    <Pressable
      testID={testID}
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled: Boolean(disabled) }}
      disabled={disabled}
      hitSlop={6}
      onPress={() => onValueChange(!value)}
      style={({ pressed }) => [
        styles.switchTrack,
        {
          backgroundColor: value ? palette.accent : palette.faint,
          justifyContent: value ? "flex-end" : "flex-start",
          opacity: disabled ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }],
        },
      ]}
    >
      <View style={[styles.switchKnob, { backgroundColor: palette.page }]} />
    </Pressable>
  );
}

export interface SegmentedOption<T extends string> {
  key: T;
  label: string;
  testID?: string;
}

/**
 * Compact segmented control used for Edit/Preview, Duties/Schedule, and Wake trigger selectors.
 */
export function BotSegmentedControl<T extends string>({
  options,
  value,
  onChange,
  accessibilityLabel,
}: {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange(next: T): void;
  accessibilityLabel: string;
}) {
  const { palette } = useTheme();
  return (
    <View
      accessibilityRole="tablist"
      accessibilityLabel={accessibilityLabel}
      style={[
        styles.segmentTrack,
        { backgroundColor: palette.raised, borderColor: palette.border },
      ]}
    >
      {options.map((option) => {
        const active = option.key === value;
        return (
          <Pressable hitSlop={5}
            key={option.key}
            testID={option.testID}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(option.key)}
            style={({ pressed }) => [
              styles.segmentTab,
              active && { backgroundColor: palette.thumb },
              pressed && !active && { opacity: 0.72 },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.segmentLabel,
                {
                  color: active ? palette.ink : palette.muted,
                  fontWeight: active ? "600" : "500",
                },
              ]}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  switchTrack: {
    width: 44,
    height: 26,
    borderRadius: 13,
    padding: 2,
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
  },
  switchKnob: {
    width: 22,
    height: 22,
    borderRadius: 11,
  },
  segmentTrack: {
    flexDirection: "row",
    alignItems: "center",
    padding: 3,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  segmentTab: {
    flex: 1,
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  segmentLabel: {
    fontSize: 13,
  },
});
