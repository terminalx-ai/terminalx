import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { quickAnswers, type WaitingAsk } from "@mobile/data/use-waiting-asks";
import { shortTime, spokenTime, type ChatRow } from "@mobile/data/session-list";
import type { PendingAsk } from "@terminalx/portable/transcript";
import { askWords, isCommandTool, isPlainTool, type AskWords } from "./asks";
import { Button } from "./primitives";
import { rowActionProps, type RowAction } from "./row-actions";
import { useTheme } from "./theme";

/** The most of a request the list shows whole. A longer one is read, and allowed, in its conversation. */
const WHOLE_LINES = 6;
const WHOLE_LENGTH = 240;
/** The most of a question's answers, with what each means: none of it is cut off, so this only keeps the row from filling the page. */
const ANSWERS_LENGTH = 700;

/**
 * Characters that draw nothing, draw a blank or turn the text around: what is read is then not what would run.
 * Written out as ranges, for engines that do not know Unicode properties.
 */
const UNSEEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028-\u202E\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB]|\uDB40[\uDC00-\uDFFF]/;

/** Whether everything the request would do is on this row: named, not cut off, and nothing more that the call carries. */
function showsAll(ask: PendingAsk, { question, subject, rest }: AskWords): boolean {
  if (!subject?.trim() || rest || !isPlainTool(ask.toolName)) return false;
  const input = ask.input && typeof ask.input === "object" ? ask.input as Record<string, unknown> : null;
  // An empty call says nothing of what it does; its title alone is no reason to allow it from here.
  if (input && !Object.keys(input).length) return false;
  const note = input?.description;
  if (note !== undefined && !isCommandTool(ask.toolName)) return false;
  if (ask.description?.trim() && ask.description !== note) return false;
  return fits([question, subject, ask.reason].filter(Boolean).join("\n"));
}

const fits = (said: string, most = WHOLE_LENGTH) => !UNSEEN.test(said) && said.length <= most && said.split(/\r\n|[\n\r]/).length <= WHOLE_LINES + 1;

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

/**
 * A session that waits for the person, with the answer in place: whose it is, what it asks, and the one or two
 * answers it can take here. A press anywhere else opens the conversation, for a longer look or a longer answer.
 * Allow is one of them only while the whole request can be read on the row: nobody approves what they cannot see.
 * Until its question has been read, or where this phone may not answer, it says what it waits for and opens.
 */
export function WaitingRow({ row, waiting, busy, disabled, error, first, last, active = false, actions = [], onLongPressSheet, onOpen, onRespond, onAnswer }: {
  row: ChatRow;
  waiting: WaitingAsk | null;
  busy: boolean;
  disabled: boolean;
  error?: string;
  first: boolean;
  last: boolean;
  /** The session open beside the list, on a tablet. */
  active?: boolean;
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
  const whole = !ask || !words || showsAll(ask, words);
  // A question that does not fit with all its answers and what they mean is read, and answered, in its conversation.
  const offered = ask ? quickAnswers(ask) : [];
  const meant = offered.map(({ label, description }) => [label, description].filter(Boolean).join("\n")).join("\n");
  const answers = fits(question) && fits(meant, ANSWERS_LENGTH) ? offered : [];
  const off = busy || disabled;
  // The others are in the session's own tab strip; a press opens the one that waits.
  const tabs = row.tabs.length > 1 ? `${row.tabs.length} tabs` : "";
  return <View testID={`waiting-row-${row.session.id}`} style={[styles.card, { borderColor: `${palette.warning}66` }, first && styles.top, last && styles.bottom, active && { backgroundColor: palette.selected }]}>
    {first ? null : <View style={[styles.divider, { backgroundColor: palette.border }]} />}
    {active ? <View testID={`session-row-active-bar-${row.session.id}`} style={[styles.activeBar, { backgroundColor: palette.accent }]} /> : null}
    <Pressable
      testID={`session-row-${row.session.id}`}
      accessibilityRole="button"
      accessibilityLabel={[row.title, row.status.words, tabs, words || answers.length ? question : "", words?.subject, words && ask?.reason, spokenTime(row.time)].filter(Boolean).join(", ")}
      accessibilityHint="Opens the conversation"
      accessibilityState={active ? { selected: true } : undefined}
      {...rowActionProps(row.title, actions)}
      {...(onLongPressSheet ? { onLongPress: onLongPressSheet } : {})}
      onPress={onOpen}
      style={({ pressed }) => [styles.body, !waiting?.answerable && styles.alone, pressed && { backgroundColor: palette.raised }]}
    >
      <View style={styles.from}>
        <View style={[styles.dot, { backgroundColor: palette.warning }]} />
        <Text numberOfLines={1} style={[styles.name, { color: palette.muted }]}>{row.title}</Text>
        {tabs ? <Text style={[styles.time, { color: palette.faint }]}>{tabs}</Text> : null}
        <Text style={[styles.time, { color: palette.faint }]}>{shortTime(row.time)}</Text>
      </View>
      <Text numberOfLines={(words && whole) || answers.length ? undefined : 3} style={[styles.question, { color: palette.ink }]}>{question}</Text>
      {words?.subject ? <Text numberOfLines={whole ? undefined : 2} style={[styles.subject, { color: palette.muted }]}>{words.subject}</Text> : null}
      {words && ask?.reason ? <Text numberOfLines={whole ? undefined : 2} style={[styles.reason, { color: palette.muted }]}>{ask.reason}</Text> : null}
    </Pressable>
    {waiting?.answerable && (allow || deny) ? <View style={styles.answers}>
      {deny ? <Button testID={`deny-${row.session.id}`} label={deny.label} accessibilityLabel={`${deny.label}, ${row.title}`} kind="secondary" disabled={off} onPress={() => onRespond(deny.id)} style={styles.answer} /> : null}
      {allow && !whole ? <Button testID={`review-${row.session.id}`} label="Read it all" accessibilityLabel={`Read the whole request, ${row.title}`} onPress={onOpen} style={styles.answer} /> : null}
      {allow && whole ? <Button testID={`allow-${row.session.id}`} label={allow.label} accessibilityLabel={`${allow.label}, ${row.title}`} busy={busy} disabled={disabled} onPress={() => onRespond(allow.id)} style={styles.answer} /> : null}
    </View> : null}
    {waiting?.answerable && answers.length ? <View style={styles.choices}>
      {answers.map((choice, index) => {
        const answer = { testID: `answer-${row.session.id}-${index}`, accessibilityLabel: [choice.label, choice.description, row.title].filter(Boolean).join(", "), disabled: off, onPress: () => onAnswer(choice.answers) };
        return choice.description
          ? <Pressable key={choice.label} accessibilityRole="button" {...answer} style={({ pressed }) => [styles.choice, { backgroundColor: palette.raised, opacity: off ? 0.42 : 1, transform: [{ scale: pressed ? 0.97 : 1 }] }]}>
            <Text style={[styles.choiceLabel, { color: palette.ink }]}>{choice.label}</Text>
            <Text style={[styles.choiceMeans, { color: palette.muted }]}>{choice.description}</Text>
          </Pressable>
          : <Button key={choice.label} label={choice.label} kind="secondary" {...answer} />;
      })}
    </View> : null}
    {error ? <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{`${error} Open the session to see where it is.`}</Text> : null}
  </View>;
}

const styles = StyleSheet.create({
  card: { marginHorizontal: 16, borderLeftWidth: StyleSheet.hairlineWidth, borderRightWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  top: { borderTopWidth: StyleSheet.hairlineWidth, borderTopLeftRadius: 14, borderTopRightRadius: 14 },
  bottom: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomLeftRadius: 14, borderBottomRightRadius: 14 },
  activeBar: { position: "absolute", left: 0, top: 8, bottom: 8, width: 3, borderTopRightRadius: 3, borderBottomRightRadius: 3, zIndex: 2 },
  divider: { height: StyleSheet.hairlineWidth },
  body: { paddingHorizontal: 14, paddingTop: 12, paddingBottom: 12, gap: 3 },
  alone: { minHeight: 64 },
  from: { flexDirection: "row", alignItems: "center", gap: 7 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  name: { flex: 1, fontSize: 13, lineHeight: 18 },
  time: { fontSize: 13, lineHeight: 18, fontVariant: ["tabular-nums"] },
  question: { fontSize: 16, lineHeight: 22, fontWeight: "600" },
  subject: { fontSize: 13, lineHeight: 19, fontFamily: MONO },
  reason: { fontSize: 13, lineHeight: 19 },
  answers: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingHorizontal: 14, paddingBottom: 14 },
  answer: { flex: 1, minWidth: 110, minHeight: 44 },
  choices: { gap: 8, paddingHorizontal: 14, paddingBottom: 14 },
  choice: { minHeight: 48, justifyContent: "center", gap: 2, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 10 },
  choiceLabel: { fontSize: 16, fontWeight: "600" },
  choiceMeans: { fontSize: 13, lineHeight: 18 },
  error: { fontSize: 13, lineHeight: 18, paddingHorizontal: 14, paddingBottom: 12 },
});
