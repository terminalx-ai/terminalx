import { typography } from "@mobile/ui/typography";
import { Platform, Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import { quickAnswers, type WaitingAsk } from "@mobile/data/use-waiting-asks";
import { shortTime, spokenTime, type ChatRow } from "@mobile/data/session-list";
import type { PendingAsk } from "@terminalx/portable/transcript";
import { readsAsItIs, wasCut } from "./ask-reading";
import { askWords, isCommandTool, isPlainTool, type AskWords } from "./asks";
import { Button } from "./primitives";
import { rowActionProps, type RowAction } from "./row-actions";
import { useTheme } from "./theme";

/** The most of a request the list shows whole. A longer one is read, and allowed, in its conversation. */
const WHOLE_LINES = 6;
const WHOLE_LENGTH = 240;
/** The most of a question's answers, with what each means: none of it is cut off, so this only keeps the row from filling the page. */
const ANSWERS_LENGTH = 700;

/** Whether everything the request would do is on this row: named, not cut off, and nothing more that the call carries. */
function showsAll(ask: PendingAsk, { question, subject, rest }: AskWords): boolean {
  if (wasCut(ask) || !subject?.trim() || rest || !isPlainTool(ask.toolName)) return false;
  const input = ask.input && typeof ask.input === "object" ? ask.input as Record<string, unknown> : null;
  // An empty call says nothing of what it does; its title alone is no reason to allow it from here.
  if (input && !Object.keys(input).length) return false;
  const note = input?.description;
  if (note !== undefined && !isCommandTool(ask.toolName)) return false;
  if (ask.description?.trim() && ask.description !== note) return false;
  // The folder and the button's own words are part of what is allowed.
  return fits([question, subject, ask.reason, ask.cwd, ask.options?.find((option) => option.kind === "allow_once")?.label].filter(Boolean).join("\n"));
}

const fits = (said: string, most = WHOLE_LENGTH) => readsAsItIs(said) && said.length <= most && said.split("\n").length <= WHOLE_LINES + 1;

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

/** Whose request it is, as the card heads it: a session, a bot, a run or a VM. */
export interface WaitingSubject {
  id: string;
  title: string;
  /** The bot whose chat it is. Said before the title, which is cut at the end of its line. */
  bot?: string;
  /** Where it is, when that is not said by the list it is in. */
  place?: string;
  /** What it waits for in general words, said until its request has been read. */
  words: string;
  /** A line under that: what a plan comes to. */
  detail?: string | null;
  tabs?: number;
  /** Since when it waits, in ms; 0 when nobody said. */
  time: number;
}

/**
 * A session that waits for the person, with the answer in place: whose it is, what it asks, and the one or two
 * answers it can take here. A press anywhere else opens the conversation, for a longer look or a longer answer.
 * Allow is one of them only while the whole request can be read on the row: nobody approves what they cannot see.
 * Until its question has been read, or where this phone may not answer, it says what it waits for and opens.
 */
export function WaitingRow({ row, ...props }: { row: ChatRow } & Omit<WaitingCardProps, "subject">) {
  return <WaitingCard subject={{ id: row.session.id, title: row.title, bot: row.bot?.name, words: row.status.words, tabs: row.tabs.length, time: row.time }} {...props} />;
}

export interface WaitingCardProps {
  subject: WaitingSubject;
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
  /** Names a button that opens it, where no answer can be taken here. Without it a press on the card is the only way. */
  opens?: string;
  /** It takes no more answers, and this is what became of it. The card keeps `keepHeight`, so that nothing below it moves. */
  settled?: string | null;
  keepHeight?: number;
  /** Said under the buttons, in quiet words. */
  note?: string | null;
  onLayout?: (event: LayoutChangeEvent) => void;
  /** A finger went down on an answer. */
  onPressStart?: () => void;
  onOpen(): void;
  onRespond(optionId: string): void;
  onAnswer(answers: Record<string, string>): void;
}

export function WaitingCard({ subject, waiting, busy, disabled, error, first, last, active = false, actions = [], onLongPressSheet, opens, settled = null, keepHeight, note, onLayout, onPressStart, onOpen, onRespond, onAnswer }: WaitingCardProps) {
  const { palette } = useTheme();
  const { id, title } = subject;
  const ask = waiting?.ask ?? null;
  const words = ask?.kind === "permission" ? askWords(ask) : null;
  const question = words ? words.question : ask?.questions?.[0]?.question ?? subject.words;
  const folder = words && ask?.cwd?.trim() ? ask.cwd : null;
  const allow = ask?.options?.find((option) => option.kind === "allow_once");
  const deny = ask?.options?.find((option) => option.kind === "deny");
  const whole = !ask || !words || showsAll(ask, words);
  // A question that does not fit with all its answers and what they mean is read, and answered, in its conversation.
  const offered = ask && !wasCut(ask) ? quickAnswers(ask) : [];
  const meant = offered.map(({ label, description }) => [label, description].filter(Boolean).join("\n")).join("\n");
  const answers = fits(question) && fits(meant, ANSWERS_LENGTH) ? offered : [];
  const meansMore = answers.some((choice) => choice.description);
  const off = busy || disabled;
  // The others are in the session's own tab strip; a press opens the one that waits.
  const tabs = (subject.tabs ?? 0) > 1 ? `${subject.tabs} tabs` : "";
  const takes = !settled && !!waiting?.answerable;
  const choosing = takes && (answers.length > 0 || !!allow || !!deny);
  const from = [subject.bot, title, subject.place].filter(Boolean).join(" · ");
  // Keyed by the request: the button of the next request is a new one, which a press on this one never reaches.
  const key = ask?.requestId ?? "";
  return <View testID={`waiting-row-${id}`} onLayout={onLayout} style={[styles.card, { borderColor: `${palette.warning}66` }, first && styles.top, last && styles.bottom, active && { backgroundColor: palette.selected }, settled && keepHeight ? { minHeight: keepHeight } : null]}>
    {first ? null : <View style={[styles.divider, { backgroundColor: palette.border }]} />}
    {active ? <View testID={`session-row-active-bar-${id}`} style={[styles.activeBar, { backgroundColor: palette.accent }]} /> : null}
    <Pressable
      testID={`session-row-${id}`}
      accessibilityRole="button"
      accessibilityLabel={[from, settled ?? subject.words, tabs, words || answers.length ? question : "", words?.subject, words && ask?.reason, folder && `in ${folder}`, subject.detail, spokenTime(subject.time)].filter(Boolean).join(", ")}
      accessibilityHint="Opens the conversation"
      accessibilityState={active ? { selected: true } : undefined}
      {...rowActionProps(title, actions)}
      {...(onLongPressSheet ? { onLongPress: onLongPressSheet } : {})}
      onPress={onOpen}
      style={({ pressed }) => [styles.body, !waiting?.answerable && styles.alone, pressed && { backgroundColor: palette.raised }]}
    >
      <View style={styles.from}>
        <View style={[styles.dot, { backgroundColor: settled ? palette.faint : palette.warning }]} />
        <Text numberOfLines={1} style={[styles.name, { color: palette.muted }]}>{from}</Text>
        {tabs ? <Text style={[styles.time, { color: palette.faint }]}>{tabs}</Text> : null}
        <Text style={[styles.time, { color: palette.faint }]}>{shortTime(subject.time)}</Text>
      </View>
      <Text numberOfLines={(words && whole) || answers.length ? undefined : 3} style={[styles.question, { color: settled ? palette.muted : palette.ink }]}>{question}</Text>
      {words?.subject ? <Text numberOfLines={whole ? undefined : 2} style={[styles.subject, { color: palette.muted }]}>{words.subject}</Text> : null}
      {words && ask?.reason ? <Text numberOfLines={whole ? undefined : 2} style={[styles.reason, { color: palette.muted }]}>{ask.reason}</Text> : null}
      {/* A command does what it does in its folder. The phone does not know which one is the session's own, so it is said. */}
      {folder ? <Text testID={`folder-${id}`} numberOfLines={whole ? undefined : 2} style={[styles.reason, { color: palette.muted }]}>In <Text style={styles.folder}>{folder}</Text></Text> : null}
      {subject.detail ? <Text style={[styles.reason, { color: palette.muted }]}>{subject.detail}</Text> : null}
    </Pressable>
    {settled ? <Text testID={`settled-${id}`} accessibilityLiveRegion="polite" style={[styles.note, { color: palette.muted }]}>{settled}</Text> : null}
    {takes && (allow || deny) ? <View key={`permission ${key}`} style={styles.answers}>
      {deny ? <Button testID={`deny-${id}`} label={deny.label} accessibilityLabel={`${deny.label}, ${from}`} kind="secondary" disabled={off} onPressIn={onPressStart} onPress={() => onRespond(deny.id)} style={styles.answer} /> : null}
      {allow && !whole ? <Button testID={`review-${id}`} label="Read it all" accessibilityLabel={`Read the whole request, ${from}`} onPress={onOpen} style={styles.answer} /> : null}
      {allow && whole ? <Button testID={`allow-${id}`} label={allow.label} accessibilityLabel={`${allow.label}, ${from}`} busy={busy} disabled={disabled} onPressIn={onPressStart} onPress={() => onRespond(allow.id)} style={styles.answer} /> : null}
    </View> : null}
    {takes && answers.length ? <View key={`answers ${key}`} style={styles.choices}>
      {answers.map((choice, index) => {
        const answer = { testID: `answer-${id}-${index}`, accessibilityLabel: [choice.label, choice.description, from].filter(Boolean).join(", "), disabled: off, onPressIn: onPressStart, onPress: () => onAnswer(choice.answers) };
        // One look for all of them: an answer with nothing to add stands under its fellows as they do.
        return meansMore
          ? <Pressable key={choice.label} accessibilityRole="button" {...answer} style={({ pressed }) => [styles.choice, { backgroundColor: palette.raised, opacity: off ? 0.42 : 1, transform: [{ scale: pressed ? 0.97 : 1 }] }]}>
            <Text style={[styles.choiceLabel, { color: palette.ink }]}>{choice.label}</Text>
            {choice.description ? <Text style={[styles.choiceMeans, { color: palette.muted }]}>{choice.description}</Text> : null}
          </Pressable>
          : <Button key={choice.label} label={choice.label} kind="secondary" {...answer} />;
      })}
    </View> : null}
    {opens && !settled && !choosing ? <View style={styles.answers}>
      <Button testID={`open-${id}`} label={opens} accessibilityLabel={`${opens}, ${from}`} kind="secondary" onPress={onOpen} style={styles.answer} />
    </View> : null}
    {note && !settled ? <Text accessibilityLiveRegion="polite" style={[styles.note, { color: palette.muted }]}>{note}</Text> : null}
    {error && !settled ? <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{`${error} Open the session to see where it is.`}</Text> : null}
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
  name: { flex: 1, ...typography.body },
  time: { ...typography.support, fontVariant: ["tabular-nums"] },
  question: { ...typography.heading, fontWeight: "600" },
  subject: { ...typography.code, fontFamily: MONO },
  folder: { fontFamily: MONO },
  reason: { ...typography.body },
  answers: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingHorizontal: 14, paddingBottom: 14 },
  answer: { flex: 1, minWidth: 110, minHeight: 44 },
  choices: { gap: 8, paddingHorizontal: 14, paddingBottom: 14 },
  choice: { minHeight: 48, justifyContent: "center", gap: 2, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 10 },
  choiceLabel: { fontSize: 16, fontWeight: "600" },
  choiceMeans: { ...typography.support },
  note: { ...typography.support, paddingHorizontal: 14, paddingBottom: 12 },
  error: { ...typography.body, paddingHorizontal: 14, paddingBottom: 12 },
});
