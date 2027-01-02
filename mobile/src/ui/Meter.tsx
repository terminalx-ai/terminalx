import { typography } from "@mobile/ui/typography";
import { StyleSheet, Text, View } from "react-native";
import type { Pressure } from "@mobile/data/usage-limits";
import { useTheme, type Palette } from "./theme";

/** The colour of a figure that is near its end; plain, it has none. */
export function pressureColor(pressure: Pressure, palette: Palette): string {
  return pressure === "danger" ? palette.danger : pressure === "warning" ? palette.warning : palette.ink;
}

/** A thin line filled to `percent`, 0 to 100. The words beside it say the figure, so it says nothing itself. */
export function Meter({ percent, pressure = "plain", faint }: { percent: number; pressure?: Pressure; /** An old reading. */ faint?: boolean }) {
  const { palette } = useTheme();
  const width = Math.max(0, Math.min(100, percent));
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.track, { backgroundColor: palette.selected }]}>
    <View style={[styles.fill, { width: `${width}%`, backgroundColor: faint ? palette.faint : pressureColor(pressure, palette) }]} />
  </View>;
}

/** What is measured with its figure, and the meter under them. `aside` is a quieter word on the same line. */
export function MeterRow({ label, aside, value, unit, percent, pressure = "plain", faint, testID }: { label: string; aside?: string | null; value: string; unit?: string; percent: number | null; pressure?: Pressure; faint?: boolean; testID?: string }) {
  const { palette } = useTheme();
  const quiet = percent === null || faint;
  return <View testID={testID} accessible accessibilityLabel={[label, unit ? `${value} ${unit}` : value, aside].filter(Boolean).join(", ")} style={styles.row}>
    <View style={styles.words}>
      <Text style={[styles.label, { color: palette.muted }]}>{label}{aside ? <Text style={{ color: palette.faint }}>{`  ${aside}`}</Text> : null}</Text>
      <Text style={[styles.value, { color: quiet ? palette.muted : pressureColor(pressure, palette) }]}>{value}{unit ? <Text style={[styles.unit, { color: palette.muted }]}>{` ${unit}`}</Text> : null}</Text>
    </View>
    {percent === null ? null : <Meter percent={percent} pressure={pressure} faint={faint} />}
  </View>;
}

const styles = StyleSheet.create({
  track: { height: 4, borderRadius: 2, overflow: "hidden" },
  fill: { height: 4, borderRadius: 2 },
  row: { gap: 8 },
  words: { flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", columnGap: 8 },
  label: { ...typography.dense, flexShrink: 1 },
  value: { ...typography.body, fontWeight: "600", fontVariant: ["tabular-nums"] },
  unit: { fontWeight: "400" },
});
