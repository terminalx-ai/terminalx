import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { quickAnswers, type WaitingAsk } from "@mobile/data/use-waiting-asks";
import { shortTime, spokenTime, type ChatRow } from "@mobile/data/session-list";
import { askWords } from "./asks";
import { Button } from "./primitives";
import { rowActionProps, type RowAction } from "./row-actions";
import { useTheme } from "./theme";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

/**
 * A session that waits for the person, with the answer in place: whose it is, what it asks, and the one or two
 * answers it can take here. A press anywhere else opens the conversation, for a longer look or a longer answer.
 * Until its question has been read, or where this phone may not answer, it says what it waits for and opens.
 */
export function WaitingRow({ row, waiting, busy, disabled, error, first, last, actions = [], onLongPressSheet, onOpen, onRespond, onAnswer }: {
  row: ChatRow;
  waiting: WaitingAsk | null;
  busy: boolean;
  disabled: boolean;
  error?: string;
  first: boolean;
  last: boolean;
  actions?: RowAction[];
  onLongPressSheet?: () => void;
  onOpen(): void;
  onRespond(optionId: string): void;
  onAnswer(answers: Record<string, string>): void;
}) {
  const { palette } = useTheme();
  const ask = waiting?.ask ?? null;
  const words = ask?.kind === "permission" ? askWords(ask) : null;
  const question = words ? words.question : ask?.questions?.[0]?.question ?? row.status.words;
  const allow = ask?.options?.find((option) => option.kind === "allow_once");
  const deny = ask?.options?.find((option) => option.kind === "deny");
  const answers = ask ? quickAnswers(ask) : [];
  const off = busy || disabled;
  return <View testID={`waiting-row-${row.session.id}`} style={[styles.card, { borderColor: `${palette.warning}66` }, first && styles.top, last && styles.bottom]}>
    {first ? null : <View style={[styles.divider, { backgroundColor: palette.border }]} />}
    <Pressable
      testID={`session-row-${row.session.id}`}
      accessibilityRole="button"
      accessibilityLabel={[row.title, row.status.words, words || answers.length ? question : "", spokenTime(row.time)].filter(Boolean).join(", ")}
      accessibilityHint="Opens the conversation"
      {...rowActionProps(row.title, actions)}
      {...(onLongPressSheet ? { onLongPress: onLongPressSheet } : {})}
      onPress={onOpen}
      style={({ pressed }) => [styles.body, !waiting?.answerable && styles.alone, pressed && { backgroundColor: palette.raised }]}
    >
      <View style={styles.from}>
        <View style={[styles.dot, { backgroundColor: palette.warning }]} />
        <Text numberOfLines={1} style={[styles.name, { color: palette.muted }]}>{row.title}</Text>
        <Text style={[styles.time, { color: palette.faint }]}>{shortTime(row.time)}</Text>
      </View>
      <Text numberOfLines={3} style={[styles.question, { color: palette.ink }]}>{question}</Text>
      {words?.subject ? <Text numberOfLines={2} style={[styles.subject, { color: palette.muted }]}>{words.subject}</Text> : null}
    </Pressable>
    {waiting?.answerable && (allow || deny) ? <View style={styles.answers}>
      {deny ? <Button testID={`deny-${row.session.id}`} label={deny.label} accessibilityLabel={`${deny.label}, ${row.title}`} kind="secondary" disabled={off} onPress={() => onRespond(deny.id)} style={styles.answer} /> : null}
      {allow ? <Button testID={`allow-${row.session.id}`} label={allow.label} accessibilityLabel={`${allow.label}, ${row.title}`} busy={busy} disabled={disabled} onPress={() => onRespond(allow.id)} style={styles.answer} /> : null}
    </View> : null}
    {waiting?.answerable && answers.length ? <View style={styles.choices}>
      {answers.map((choice, index) => <Button key={choice.label} testID={`answer-${row.session.id}-${index}`} label={choice.label} accessibilityLabel={`${choice.label}, ${row.title}`} kind="secondary" disabled={off} onPress={() => onAnswer(choice.answers)} />)}
    </View> : null}
    {error ? <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{`${error} Open the session to see where it is.`}</Text> : null}
  </View>;
}

const styles = StyleSheet.create({
  card: { marginHorizontal: 16, borderLeftWidth: StyleSheet.hairlineWidth, borderRightWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  top: { borderTopWidth: StyleSheet.hairlineWidth, borderTopLeftRadius: 14, borderTopRightRadius: 14 },
  bottom: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomLeftRadius: 14, borderBottomRightRadius: 14 },
  divider: { height: StyleSheet.hairlineWidth },
  body: { paddingHorizontal: 14, paddingTop: 12, paddingBottom: 12, gap: 3 },
  alone: { minHeight: 64 },
  from: { flexDirection: "row", alignItems: "center", gap: 7 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  name: { flex: 1, fontSize: 13, lineHeight: 18 },
  time: { fontSize: 13, lineHeight: 18, fontVariant: ["tabular-nums"] },
  question: { fontSize: 16, lineHeight: 22, fontWeight: "600" },
  subject: { fontSize: 13, lineHeight: 19, fontFamily: MONO },
  answers: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingHorizontal: 14, paddingBottom: 14 },
  answer: { flex: 1, minWidth: 110, minHeight: 44 },
  choices: { gap: 8, paddingHorizontal: 14, paddingBottom: 14 },
  error: { fontSize: 13, lineHeight: 18, paddingHorizontal: 14, paddingBottom: 12 },
});
