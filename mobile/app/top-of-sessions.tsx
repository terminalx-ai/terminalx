import { typography } from "@mobile/ui/typography";
import { StyleSheet, Switch, Text, View } from "react-native";
import { Glance } from "@mobile/components/desk/Glance";
import { useGlanceFacts } from "@mobile/state/glance";
import { useGlanceSetting } from "@mobile/data/glance-setting";
import { Card, Screen, SectionTitle } from "@mobile/ui/primitives";
import { ScreenHeader } from "@mobile/ui/SessionChrome";
import { useSplitPane } from "@mobile/ui/split-pane-context";
import { switchColors } from "@mobile/ui/switch-colors";
import { useTheme } from "@mobile/ui/theme";

/** What Sessions says above the work itself. The preview is of this phone's own machines and limits. */
export default function TopOfSessionsScreen() {
  const { palette } = useTheme();
  const split = useSplitPane();
  const [setting, change] = useGlanceSetting();
  const facts = useGlanceFacts(true);
  const shown = { machines: setting.machines ? facts.machines : null, limit: setting.usage ? facts.limit : null };
  const row = (key: "machines" | "usage", label: string, detail: string, first: boolean) => <View style={[styles.row, first ? null : { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }]}>
    <View style={styles.words}>
      <Text style={[styles.label, { color: palette.ink }]}>{label}</Text>
      <Text style={[styles.detail, { color: palette.muted }]}>{detail}</Text>
    </View>
    <Switch accessibilityLabel={label} value={setting[key]} onValueChange={(on) => change({ [key]: on })} {...switchColors(palette, setting[key])} />
  </View>;
  return <View style={[styles.page, { backgroundColor: palette.page }]}>
    {split.isEmbeddedInSplit ? <ScreenHeader title="Top of Sessions" /> : null}
    <Screen testID="top-of-sessions-screen">
      {shown.machines || shown.limit ? <><SectionTitle>Preview</SectionTitle><Glance {...shown} /></> : null}
      <SectionTitle>Show</SectionTitle>
      <Card>
        {row("machines", "Machines", "How many this phone is connected to, when there are several. Keeps it connected to all of them while Sessions is open.", true)}
        {row("usage", "Usage", "The agent limit closest to running out.", false)}
      </Card>
      <Text style={[styles.detail, styles.note, { color: palette.muted }]}>All of it stays in Machines, whatever is shown here.</Text>
    </Screen>
  </View>;
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  row: { minHeight: 64, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  words: { flex: 1, minWidth: 0, gap: 2 },
  label: { ...typography.heading },
  detail: { ...typography.dense },
  note: { paddingHorizontal: 4 },
});
