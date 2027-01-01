import { typography } from "@mobile/ui/typography";
import { memo, useCallback, useMemo } from "react";
import { FlatList, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useApp } from "@mobile/state/AppProvider";
import { useConnectionLogs } from "@mobile/state/connection-log-store";
import type { ConnectionLogEntry } from "@mobile/transport/connection";
import { Card } from "@mobile/ui/primitives";
import { useTabBarInset } from "@mobile/ui/tab-bar-inset";
import { useLargeText } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";

const LOG_TIME_FMT = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

const ConnectionLogRow = memo(function ConnectionLogRow({ entry, first, last }: { entry: ConnectionLogEntry; first: boolean; last: boolean }) {
  const { palette } = useTheme();
  const large = useLargeText();
  const formattedTime = useMemo(() => LOG_TIME_FMT.format(new Date(entry.at)), [entry.at]);
  return <View style={[styles.logCardRow, { backgroundColor: palette.card, borderColor: palette.border }, first && styles.cardTop, last && styles.cardBottom]}>
    <View style={[styles.logRow, large && styles.logRowStacked]}>
      <Text style={[styles.logTime, { color: palette.muted }]}>{formattedTime}</Text>
      <View style={styles.flex}>
        <Text selectable style={[styles.detail, { color: entry.level === "error" ? palette.danger : entry.level === "warning" ? palette.warning : palette.ink }]}>{entry.message}</Text>
        {entry.detail ? <Text selectable style={[styles.logDetail, { color: palette.muted }]}>{entry.detail}</Text> : null}
      </View>
    </View>
  </View>;
});

const keyExtractor = (entry: ConnectionLogEntry) => entry.id;

/** The connection log, newest first (#987: moved here from Settings, behind a link; P-79 virtualized). */
export default function ConnectionLogScreen() {
  const storeLogs = useConnectionLogs();
  const app = useApp();
  const logs = storeLogs.length ? storeLogs : app.logs;
  const reversed = useMemo(() => [...logs].reverse(), [logs]);
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const tabBarInset = useTabBarInset();
  const renderItem = useCallback(
    ({ item, index }: { item: ConnectionLogEntry; index: number }) => (
      <ConnectionLogRow entry={item} first={index === 0} last={index === reversed.length - 1} />
    ),
    [reversed.length],
  );
  return <FlatList
    data={reversed}
    keyExtractor={keyExtractor}
    renderItem={renderItem}
    contentInsetAdjustmentBehavior="automatic"
    style={{ backgroundColor: palette.page }}
    contentContainerStyle={[styles.page, { paddingBottom: Math.max(insets.bottom, tabBarInset) + 24 }]}
    initialNumToRender={25}
    maxToRenderPerBatch={25}
    windowSize={7}
    ListHeaderComponent={<Text style={[styles.detail, styles.header, { color: palette.muted }]}>{`${logs.length} ${logs.length === 1 ? "entry" : "entries"}, kept on this phone only.`}</Text>}
    ListEmptyComponent={<Card style={styles.log}><Text style={[styles.detail, { color: palette.muted }]}>No connection attempts yet.</Text></Card>}
  />;
}

const styles = StyleSheet.create({
  page: { padding: 16 },
  header: { marginBottom: 12 },
  log: { padding: 14, gap: 11 },
  logCardRow: { borderLeftWidth: StyleSheet.hairlineWidth, borderRightWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 6 },
  cardTop: { borderTopWidth: StyleSheet.hairlineWidth, borderTopLeftRadius: 14, borderTopRightRadius: 14, paddingTop: 14 },
  cardBottom: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomLeftRadius: 14, borderBottomRightRadius: 14, paddingBottom: 14 },
  logRow: { flexDirection: "row", gap: 10 },
  logRowStacked: { flexDirection: "column", gap: 2 },
  logTime: { minWidth: 70, flexShrink: 0, ...typography.support, fontVariant: ["tabular-nums"] },
  logDetail: { ...typography.support, marginTop: 2 },
  detail: { ...typography.support },
  flex: { flex: 1, minWidth: 0 },
});
