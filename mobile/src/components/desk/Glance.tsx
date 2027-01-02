import { typography } from "@mobile/ui/typography";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { ChevronRight } from "lucide-react-native";
import type { TightestLimit } from "@mobile/data/usage-limits";
import { useLargeText } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";

export interface GlanceFacts {
  /** Null while it is switched off, or there is nothing to say of it. */
  machines: { connected: number; total: number } | null;
  limit: TightestLimit | null;
}

/** The machines and the limit that ends first, on the way to what needs the person. Each opens the page that has all of it. */
export function Glance({ machines, limit, onMachines, onUsage }: GlanceFacts & { /** Without these it is a picture of itself, for the page that switches it. */ onMachines?(): void; onUsage?(): void }) {
  const large = useLargeText();
  if (!machines && !limit) return null;
  return <View testID="sessions-glance" style={[styles.glance, large && styles.stacked]}>
    {machines ? <GlanceTile testID="glance-machines" figure={String(machines.connected)} rest={`of ${machines.total}`} caption="Machines connected" onPress={onMachines} /> : null}
    {limit ? <GlanceTile testID="glance-usage" figure={`${limit.left}%`} rest="left" caption={`${limit.agentName}, ${limit.name}`} onPress={onUsage} /> : null}
  </View>;
}

function GlanceTile({ figure, rest, caption, onPress, testID }: { figure: string; rest: string; caption: string; onPress?: () => void; testID: string }) {
  const { palette } = useTheme();
  const body = <>
    <Text style={[styles.figure, { color: palette.ink }]}>{figure}<Text style={{ color: palette.faint }}>{` ${rest}`}</Text></Text>
    <View style={styles.caption}>
      <Text numberOfLines={2} style={[styles.captionText, { color: palette.muted }]}>{caption}</Text>
      {onPress ? <ChevronRight size={15} color={palette.faint} /> : null}
    </View>
  </>;
  const said = `${figure} ${rest}, ${caption}`;
  if (!onPress) return <View testID={testID} accessible accessibilityLabel={said} style={[styles.tile, { backgroundColor: palette.quiet }]}>{body}</View>;
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={said} onPress={onPress} style={({ pressed }) => [styles.tile, { backgroundColor: pressed ? palette.raised : palette.quiet }]}>{body}</Pressable>;
}

const styles = StyleSheet.create({
  glance: { flexDirection: "row", gap: 8 },
  stacked: { flexDirection: "column" },
  tile: { flex: 1, minWidth: 0, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 12 },
  figure: { ...typography.title, fontVariant: ["tabular-nums"] },
  caption: { flexDirection: "row", alignItems: "center", gap: 4 },
  captionText: { ...typography.dense, flex: 1 },
});
