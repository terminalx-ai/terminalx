import { typography } from "@mobile/ui/typography";
import { StyleSheet, Text, View } from "react-native";
import { formatResetCountdown, formatTokenCount, formatUsd } from "@mobile/data/usage-words";
import { limitPhrase, type AgentLimits, type LimitRow, type TightestLimit, type WeekOfUse } from "@mobile/data/usage-limits";
import { ago } from "@mobile/state/machines";
import { AgentMark } from "@mobile/ui/AgentMark";
import { MeterRow } from "@mobile/ui/Meter";
import { maxScaleFor } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";

/** The limit that ends first, as the figure the page opens with. */
export function LimitHeadline({ limit, now }: { limit: TightestLimit; now: number }) {
  const { palette } = useTheme();
  const reset = limit.resetsAt === null ? "" : ` ${formatResetCountdown(limit.resetsAt, now)}.`;
  const words = `in ${limitPhrase(limit)}.${reset}`;
  return <View testID="usage-headline" accessible accessibilityRole="header" accessibilityLabel={`${limit.left}% left ${words}`} style={styles.headline}>
    <Text numberOfLines={1} adjustsFontSizeToFit maxFontSizeMultiplier={HERO_MAX_SCALE} style={[styles.hero, { color: palette.ink }]}>{`${limit.left}%`}<Text style={{ color: palette.faint }}> left</Text></Text>
    <Text style={[styles.sentence, { color: palette.muted }]}>{words}</Text>
  </View>;
}

function asideOf(row: LimitRow, now: number): string | null {
  if (row.readAt !== null) return `Read ${ago(row.readAt, now)}`;
  return row.resetsAt === null ? null : formatResetCountdown(row.resetsAt, now);
}

/** One agent, or one of its accounts, with what is left of each of its limits. */
export function AgentLimitTile({ limits, now, note }: { limits: AgentLimits; now: number; /** What else the agent says of itself. */ note?: string | null }) {
  const { palette } = useTheme();
  const { rows, error, unavailable, account } = limits;
  return <View testID={`quota-account-${limits.id.slice(limits.agent.length + 1)}`} style={[styles.tile, { backgroundColor: palette.quiet }]}>
    <View style={styles.agent}>
      <AgentMark id={limits.agent} size={18} color={palette.ink} />
      <View style={styles.names}>
        <Text accessibilityRole="header" style={[styles.name, { color: palette.ink }]}>{limits.name}</Text>
        {account ? <Text numberOfLines={1} style={[styles.quiet, { color: palette.muted }]}>{account}</Text> : null}
      </View>
    </View>
    {rows.map((row) => <MeterRow key={row.key} testID={`quota-window-${row.key}`} label={row.name} aside={asideOf(row, now)} faint={row.readAt !== null}
      value={row.left === null ? "Has reset" : `${row.left}%`} unit={row.left === null ? undefined : "left"} percent={row.left} pressure={row.pressure} />)}
    {error ? <Text style={[styles.quiet, { color: palette.danger }]}>{error}</Text>
      : rows.length ? null : <Text style={[styles.quiet, { color: palette.muted }]}>{unavailable ? "This account does not share its limits." : "Known once the agent has worked."}</Text>}
    {note ? <Text style={[styles.quiet, { color: palette.muted }]}>{note}</Text> : null}
  </View>;
}

/** What the last seven days used, a bar for each, today's in full ink. */
export function WeekChart({ week, on }: { week: WeekOfUse; /** The machine it was used on, where there are others. */ on?: string }) {
  const { palette } = useTheme();
  const most = Math.max(...week.days.map(({ tokens }) => tokens));
  const total = `${formatTokenCount(week.tokens)} tokens${week.cost === null ? "" : `, about ${week.cost < 10 ? formatUsd(week.cost) : `$${Math.round(week.cost)}`}`}`;
  return <View testID="usage-week" style={styles.week}>
    <View style={styles.weekHead}>
      <Text accessibilityRole="header" style={[styles.name, { color: palette.ink }]}>{on ? `Last 7 days on ${on}` : "Last 7 days"}</Text>
      <Text style={[styles.quiet, styles.total, { color: palette.muted }]}>{total}</Text>
    </View>
    <View accessible accessibilityRole="image" accessibilityLabel={week.days.map(({ day, tokens }) => `${weekday(day, "long")} ${formatTokenCount(tokens)}`).join(", ")} style={styles.days}>
      {week.days.map(({ day, tokens }, index) => {
        const today = index === week.days.length - 1;
        return <View key={day} style={styles.day}>
          <View style={[styles.bar, { height: tokens ? Math.max(3, Math.round((tokens / most) * BAR_HEIGHT)) : 0, backgroundColor: palette.ink, opacity: today ? 1 : 0.28 }]} />
          <Text maxFontSizeMultiplier={1.4} style={[styles.letter, { color: today ? palette.ink : palette.faint }, today && styles.today]}>{weekday(day, "narrow")}</Text>
        </View>;
      })}
    </View>
  </View>;
}

const weekday = (day: string, width: "long" | "narrow") => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: width, timeZone: "UTC" });

const BAR_HEIGHT = 58;
const styles = StyleSheet.create({
  headline: { paddingHorizontal: 4, paddingTop: 10, paddingBottom: 14 },
  hero: { ...typography.hero },
  sentence: { ...typography.prose, lineHeight: 22, marginTop: 6 },
  tile: { borderRadius: 20, padding: 16, gap: 14 },
  agent: { flexDirection: "row", alignItems: "center", gap: 10 },
  names: { flex: 1, minWidth: 0 },
  name: { ...typography.heading },
  quiet: { ...typography.dense },
  week: { paddingHorizontal: 4, paddingTop: 18, gap: 14 },
  weekHead: { flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", columnGap: 12 },
  total: { fontVariant: ["tabular-nums"] },
  days: { flexDirection: "row", alignItems: "flex-end", minHeight: BAR_HEIGHT + 22 },
  day: { flex: 1, alignItems: "center", gap: 6 },
  bar: { width: 24, borderTopLeftRadius: 4, borderTopRightRadius: 4 },
  letter: { ...typography.support },
  today: { fontWeight: "600" },
});
const HERO_MAX_SCALE = maxScaleFor(styles.hero.fontSize, 72);
