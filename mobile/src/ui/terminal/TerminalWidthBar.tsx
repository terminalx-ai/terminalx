import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { Eye, Monitor, Smartphone } from "lucide-react-native";
import { formatTerminalSize, type TerminalSize, type TerminalWidthMode } from "@mobile/terminal/viewport-resize";
import { useTheme } from "@mobile/ui/theme";

export interface TerminalWidthBarProps {
  mode: TerminalWidthMode;
  onModeChange(mode: TerminalWidthMode): void;
  size: TerminalSize | null;
  resizing?: boolean;
  canDrive: boolean;
  canResize: boolean;
  isStandaloneShell: boolean;
  allowSharedResize?: boolean;
  onToggleAllowSharedResize?(): void;
  error?: string | null;
}

/**
 * Compact viewport width & PTY resize control strip (PRO-633 `33.02`):
 * - Segmented toggle between **Fit to phone** and **Desktop** width
 * - Live tabular `cols × rows` indicator
 * - Driver vs Viewer read-only state (and explicit opt-in toggle for shared agent PTYs)
 */
export function TerminalWidthBar({
  mode,
  onModeChange,
  size,
  resizing = false,
  canDrive,
  canResize,
  isStandaloneShell,
  allowSharedResize = false,
  onToggleAllowSharedResize,
  error = null,
}: TerminalWidthBarProps) {
  const { palette } = useTheme();
  const toggleDisabled = !canResize;
  const sizeLabel = formatTerminalSize(size);

  return (
    <View style={[styles.wrap, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
      <View style={styles.row}>
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel="Terminal width mode"
          style={[styles.segmented, { backgroundColor: palette.raised, borderColor: palette.border }]}
        >
          <Pressable
            accessibilityRole="radio"
            accessibilityLabel="Fit to phone width"
            accessibilityState={{ selected: mode === "fit-phone", disabled: toggleDisabled }}
            disabled={toggleDisabled}
            onPress={() => onModeChange("fit-phone")}
            style={[
              styles.segBtn,
              mode === "fit-phone" && { backgroundColor: palette.selected },
              toggleDisabled && styles.disabled,
            ]}
          >
            <Smartphone size={13} color={mode === "fit-phone" ? palette.ink : palette.muted} />
            <Text style={[styles.segText, { color: mode === "fit-phone" ? palette.ink : palette.muted, fontWeight: mode === "fit-phone" ? "600" : "500" }]}>
              Fit to phone
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="radio"
            accessibilityLabel="Desktop width"
            accessibilityState={{ selected: mode === "desktop-width", disabled: toggleDisabled }}
            disabled={toggleDisabled}
            onPress={() => onModeChange("desktop-width")}
            style={[
              styles.segBtn,
              mode === "desktop-width" && { backgroundColor: palette.selected },
              toggleDisabled && styles.disabled,
            ]}
          >
            <Monitor size={13} color={mode === "desktop-width" ? palette.ink : palette.muted} />
            <Text style={[styles.segText, { color: mode === "desktop-width" ? palette.ink : palette.muted, fontWeight: mode === "desktop-width" ? "600" : "500" }]}>
              Desktop
            </Text>
          </Pressable>
        </View>

        <View
          accessibilityLabel={`Terminal size ${sizeLabel}`}
          testID="terminal-dimensions"
          style={[styles.sizePill, { backgroundColor: palette.raised, borderColor: palette.border }]}
        >
          <Text style={[styles.sizeText, { color: resizing ? palette.accent : palette.ink }]}>
            {sizeLabel}
          </Text>
        </View>

        {!canDrive ? (
          <View testID="terminal-viewer-badge" style={[styles.roleBadge, { backgroundColor: `${palette.warning}20`, borderColor: `${palette.warning}44` }]}>
            <Eye size={12} color={palette.warning} />
            <Text style={[styles.roleText, { color: palette.warning }]}>Read-only</Text>
          </View>
        ) : !isStandaloneShell && !canResize && onToggleAllowSharedResize ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Allow shared PTY resize"
            accessibilityState={{ selected: allowSharedResize }}
            onPress={onToggleAllowSharedResize}
            style={[styles.roleBadge, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <Text style={[styles.roleText, { color: palette.muted }]}>Allow resize</Text>
          </Pressable>
        ) : (
          <View style={[styles.roleBadge, { backgroundColor: `${palette.success}1a`, borderColor: `${palette.success}40` }]}>
            <Text style={[styles.roleText, { color: palette.success }]}>Driver</Text>
          </View>
        )}
      </View>

      {!canDrive ? (
        <Text style={[styles.hint, { color: palette.muted }]}>
          View-only device · terminal input and resizing are disabled
        </Text>
      ) : error ? (
        <Text accessibilityRole="alert" style={[styles.hint, { color: palette.danger }]}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: 12, paddingVertical: 8, gap: 5, borderBottomWidth: StyleSheet.hairlineWidth },
  row: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  segmented: { flexDirection: "row", borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, padding: 2 },
  segBtn: { flexDirection: "row", alignItems: "center", gap: 5, minHeight: 30, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 4 },
  segText: { fontSize: 12 },
  sizePill: { minHeight: 30, justifyContent: "center", borderRadius: 9, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 9, paddingVertical: 4 },
  sizeText: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] },
  roleBadge: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 28, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 9, paddingVertical: 3, marginLeft: "auto" },
  roleText: { fontSize: 11, fontWeight: "600" },
  hint: { fontSize: 12, lineHeight: 16 },
  disabled: { opacity: 0.45 },
});
