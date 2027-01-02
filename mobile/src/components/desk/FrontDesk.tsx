import { typography } from "@mobile/ui/typography";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { ChevronRight } from "lucide-react-native";
import type { PendingAsk } from "@terminalx/portable/transcript";
import type { HostApi } from "@mobile/data/host-api";
import { questionKey } from "@mobile/data/bots";
import type { DeskThing, Fact, FactTone, ReadyThing } from "@mobile/data/desk";
import { shortTime, spokenTime, type ChatRow } from "@mobile/data/session-list";
import { useWaitingAsks, type AskPlace, type WaitingAsk } from "@mobile/data/use-waiting-asks";
import type { PhoneDesk } from "@mobile/state/desk";
import { screenMessage } from "@mobile/transport/connection-errors";
import { lightTap } from "@mobile/ui/haptics";
import { Button } from "@mobile/ui/primitives";
import type { RowAction } from "@mobile/ui/row-actions";
import { StatusPinwheel } from "@mobile/ui/StatusPinwheel";
import { HEADING_MAX_POINTS, HEADING_SENTENCE_MAX_POINTS, maxScaleFor } from "@mobile/ui/text-size";
import { useTheme, type Palette } from "@mobile/ui/theme";
import { WaitingCard } from "@mobile/ui/WaitingRow";
import { useDeskRows } from "./desk-rows";

/** How many of what waits are on the page at first, and how many more each press brings: only a row on the page reads its chat. */
export const WAITING_SHOWN = 6;
export const READY_SHOWN = 4;
const MORE = 10;
/** How long a card says that its answer was sent while the computer's list still has it waiting. */
const ANSWERED_FOR_MS = 15_000;

/** One more than the limit is simply shown: "Show 1 more" would take the room of the thing it hides. */
export const upTo = <T,>(list: readonly T[], limit: number): readonly T[] => (list.length <= limit + 1 ? list : list.slice(0, limit));

/** What an answer came to, and the request it was for: the next request of the same agent is not answered by it. */
interface Outcome { requestId: string; words: string }

/** Scopes a chat row's lookup key by computer so colliding session ids on two computers keep separate ask state and routing. */
const scopedChat = (hostId: string, row: ChatRow): ChatRow => ({ ...row, key: `host:${hostId}:${row.session.id}` });
const chatRowOf = (thing: DeskThing): ChatRow[] => (thing.source === "chat" ? [scopedChat(thing.hostId, thing.row)] : []);
const NO_ROWS: ChatRow[] = [];

/** Unprefixed display testID for a waiting entry when no second computer collides on the same id. */
function bareSubjectId(thing: DeskThing): string {
  if (thing.source === "chat") return thing.row.session.id;
  if (thing.hostId) {
    const prefix = `host:${thing.hostId}:`;
    if (thing.id.startsWith(prefix)) return thing.id.slice(prefix.length);
  }
  return thing.id;
}

/** A bot's question in the shape of an agent's, so that one rule decides what a row may answer. */
function botAsk(thing: DeskThing): WaitingAsk | null {
  if (thing.source !== "bot" || thing.entry.kind !== "item") return null;
  const { question } = thing.entry.item;
  // What an answer sets off, a run or a merge, has more to it than its words: that is read where all of it is.
  if (!question || question.purpose || thing.away) return null;
  const options = question.answers.map((label, index) => ({ label, description: index === question.recommended ? `${thing.bot.name} recommends this` : "" }));
  return { tabId: "", answerable: thing.drives, ask: { requestId: questionKey(question), toolUseId: "", seq: 0, kind: "questions", questions: [{ question: question.text, header: "", multiSelect: false, options }] } as PendingAsk };
}

/** What the button that opens a thing is for. */
function opensFor(thing: DeskThing): string {
  if (thing.kind === "plan") return "Read the plan";
  if (thing.source === "run") return "Open the run";
  if (thing.source === "cloud") return "Open the VM";
  if (thing.source === "ticket") return "Open the ticket";
  return thing.kind === "answer" ? "Answer" : thing.kind === "allow" ? "Review" : "Open";
}

export interface FrontDeskProps {
  desk: PhoneDesk;
  /** Drawn between how things stand and what waits. */
  glance?: ReactNode;
  /** The computer the page is about: what is on it need not say so. Null when the page is about all of them. */
  hereId: string | null;
  /** The session open beside the list, on a tablet. */
  activeSessionId?: string | null;
  /** The finished work on the page, for a list under it that does not say it twice. */
  readyShown: number;
  onReadyShown(count: number): void;
  actionsFor(thing: DeskThing | ReadyThing): RowAction[];
  onLongPress(row: ChatRow, hostId: string): (() => void) | undefined;
  onOpen(thing: DeskThing): void;
  onOpenReady(thing: ReadyThing): void;
  onWorking?: () => void;
  onLookAgain(): void;
  onLookAtAll?: () => void;
  /** An answer arrived: the lists it changes are read again. */
  onAnswered(hostId: string): void;
}

/**
 * The top of the Sessions tab: how things stand in one sentence, everything that waits for this person in one queue
 * with the answers it can take here, the finished work with what is known of it, and one line for what goes on. With
 * nothing of that it is the sentence alone.
 */
export function FrontDesk({ desk, glance, hereId, activeSessionId, readyShown, onReadyShown, actionsFor, onLongPress, onOpen, onOpenReady, onWorking, onLookAgain, onLookAtAll, onAnswered }: FrontDeskProps) {
  const { palette } = useTheme();
  const { things, ready, working, words, loading, unread, others, placeOf } = desk;
  const { rows, moved, still } = useDeskRows(things);
  const [waitingShown, setWaitingShown] = useState(WAITING_SHOWN);
  const shown = upTo(rows, waitingShown);
  const chats = useMemo(() => shown.filter((row) => row.goneAt === null).flatMap((row) => chatRowOf(row.thing)), [shown]);
  const hostOf = useMemo(() => new Map<string, string>(shown.flatMap(({ thing }) => (thing.source === "chat" ? [[`host:${thing.hostId}:${thing.row.session.id}`, thing.hostId] as const] : []))), [shown]);
  const collidingWaiting = useMemo(() => {
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const { thing } of shown) {
      const bare = bareSubjectId(thing);
      if (seen.has(bare)) dupes.add(bare);
      else seen.add(bare);
    }
    return dupes;
  }, [shown]);
  const finished = upTo(ready, readyShown);
  const collidingReady = useMemo(() => {
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const thing of finished) {
      if (thing.source !== "chat") continue;
      if (seen.has(thing.row.session.id)) dupes.add(thing.row.session.id);
      else seen.add(thing.row.session.id);
    }
    return dupes;
  }, [finished]);
  // A stable look-up for the reader: which computer a chat is on does not change while it waits.
  const askPlace = useCallback((row: ChatRow): AskPlace | null => { const id = hostOf.get(row.key); return id ? placeOf(id) : null; }, [hostOf, placeOf]);
  const asks = useWaitingAsks({ api: null as unknown as HostApi, hostId: null, connected: false, rows: chats.length ? chats : NO_ROWS, most: chats.length, placeOf: askPlace, onAnswered: (row) => { const id = hostOf.get(row.key); if (id) onAnswered(id); } });

  // Beside the words it belongs to: a computer that was not asked is only named once this one has answered.
  const again = onLookAtAll && others && (!loading || unread.length > 0)
    ? <Button testID="desk-look-at-all" label="Look at all machines" kind="secondary" size="small" onPress={onLookAtAll} />
    : unread.length > 0 && <Button testID="desk-look-again" label="Look again" kind="secondary" size="small" onPress={onLookAgain} />;

  return <View testID="front-desk" style={styles.desk}>
    <View style={styles.head} onLayout={moved}>
      <Text testID="desk-title" accessibilityRole="header" accessibilityLiveRegion="polite" maxFontSizeMultiplier={TITLE_MAX_SCALE} style={[styles.title, { color: words.title ? palette.ink : palette.muted }]}>{words.title ?? "Looking at what needs you…"}</Text>
      {words.note ? <Text testID="desk-note" maxFontSizeMultiplier={NOTE_MAX_SCALE} style={[styles.note, { color: palette.muted }]}>{words.note}</Text> : null}
      {words.ready ? <Text testID="desk-finished" maxFontSizeMultiplier={NOTE_MAX_SCALE} style={[styles.note, { color: palette.muted }]}>{`${words.ready}.`}</Text> : null}
      {again ? <View style={styles.again}>{again}</View> : null}
    </View>
    {glance ? <View onLayout={moved} style={styles.glance}>{glance}</View> : null}
    {rows.length ? <View testID="desk-needs-you" onLayout={moved}>
      <Heading title="Needs you" count={things.length} color={palette.warning} />
      {shown.map((row, index) => <DeskRow key={row.id} thing={row.thing} gone={row.goneAt !== null} hereId={hereId} colliding={collidingWaiting.has(bareSubjectId(row.thing))} placeOf={placeOf} asks={asks} still={still} moved={moved}
        first={index === 0} last={index === shown.length - 1} active={!!activeSessionId && row.thing.source === "chat" && row.thing.row.session.id === activeSessionId}
        actions={actionsFor(row.thing)} onLongPress={row.thing.source === "chat" ? onLongPress(row.thing.row, row.thing.hostId) : undefined} onOpen={() => onOpen(row.thing)} onAnswered={onAnswered} />)}
      {shown.length < rows.length ? <More testID="desk-more" count={Math.min(MORE, rows.length - shown.length)} onPress={() => setWaitingShown(waitingShown + MORE)} /> : null}
    </View> : null}
    {ready.length ? <View testID="desk-ready" style={rows.length ? styles.after : undefined}>
      <Heading title="Ready to review" count={ready.length} color={palette.ink} />
      {finished.map((thing, index) => <ReadyRow key={thing.id} thing={thing} place={hereId !== null && thing.hostId === hereId ? null : thing.place} colliding={thing.source === "chat" && collidingReady.has(thing.row.session.id)} first={index === 0} last={index === finished.length - 1}
        active={!!activeSessionId && thing.source === "chat" && thing.row.session.id === activeSessionId} actions={actionsFor(thing)} onLongPress={thing.source === "chat" ? onLongPress(thing.row, thing.hostId) : undefined} onOpen={() => onOpenReady(thing)} />)}
      {finished.length < ready.length ? <More testID="desk-more-ready" count={Math.min(MORE, ready.length - finished.length)} onPress={() => onReadyShown(readyShown + MORE)} /> : null}
    </View> : null}
    {working ? <Pressable testID="desk-working" accessibilityRole="button" accessibilityLabel={`${working} working`} accessibilityHint={onWorking ? "Shows them" : undefined} disabled={!onWorking} onPress={onWorking} style={({ pressed }) => [styles.working, pressed && styles.pressed]}>
      <StatusPinwheel size={14} color={palette.info} />
      <Text style={[styles.workingText, { color: palette.muted }]}>{`${working} working`}</Text>
      {onWorking ? <ChevronRight size={14} color={palette.faint} strokeWidth={2} /> : null}
    </Pressable> : null}
  </View>;
}

function Heading({ title, count, color }: { title: string; count: number; color: string }) {
  return <Text accessibilityRole="header" accessibilityLabel={`${title}, ${count}`} style={[styles.heading, { color }]}>{count > 1 ? `${title}  ${count}` : title}</Text>;
}

function More({ testID, count, onPress }: { testID: string; count: number; onPress(): void }) {
  return <View style={styles.more}><Button testID={testID} label={`Show ${count} more`} kind="plain" onPress={onPress} /></View>;
}

/**
 * One thing that waits. It is `gone` when it is settled and stands here without its buttons until nothing can be
 * pressed by mistake. What it last asked stays on it meanwhile, or nobody could tell what was settled.
 */
function DeskRow({ thing, gone, hereId, colliding, placeOf, asks, still, moved, first, last, active, actions, onLongPress, onOpen, onAnswered }: {
  thing: DeskThing; gone: boolean; hereId: string | null; colliding: boolean; placeOf(hostId: string): AskPlace | null;
  asks: ReturnType<typeof useWaitingAsks>; still(): boolean; moved(): void;
  first: boolean; last: boolean; active: boolean; actions: RowAction[]; onLongPress?: () => void; onOpen(): void; onAnswered(hostId: string): void;
}) {
  const chat = useMemo(() => (thing.source === "chat" ? scopedChat(thing.hostId, thing.row) : null), [thing]);
  const asked = chat ? asks.askOf(chat) : null;
  const bot = useMemo(() => botAsk(thing), [thing]);
  const reached = thing.hostId ? placeOf(thing.hostId)?.connected === true : true;
  const now = asked ?? bot;
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [botBusy, setBotBusy] = useState(false);
  // As a ref too: a second tap lands before the first one's render.
  const botSending = useRef(false);
  const [botError, setBotError] = useState<string | null>(null);
  /** The request a press was not taken for, because the rows had just moved. */
  const [nudgedFor, setNudgedFor] = useState<string | null>(null);
  const kept = useRef<WaitingAsk | null>(null);
  // An answered request is not read again, so what it said is kept while the card says what became of it.
  useLayoutEffect(() => { if (now && !gone) kept.current = now; }, [gone, now]);
  const requestId = now?.ask.requestId ?? null;
  const sent = outcome && (requestId === null || requestId === outcome.requestId) ? outcome.words : null;
  const settled = sent ?? (gone ? "No longer waiting" : null);
  // eslint-disable-next-line react-hooks/refs -- only read once the card is settled, and nothing is asked anymore
  const waiting = settled ? kept.current : now;

  // Another request of the same chat is another thing under the same thumb.
  const open = settled === null;
  useLayoutEffect(() => { moved(); }, [moved, open, requestId]);
  // Still in the queue long after its answer arrived, it waits for something this card does not know of: it opens again.
  useEffect(() => {
    if (!outcome) return;
    const timer = setTimeout(() => setOutcome(null), ANSWERED_FOR_MS);
    return () => clearTimeout(timer);
  }, [outcome]);
  const [height, setHeight] = useState(0);

  /** Whether the press under way began while the row stood still. Null: a press with no beginning, by assistive technology. */
  const began = useRef<boolean | null>(null);
  const meant = () => {
    const started = began.current;
    began.current = null;
    setNudgedFor(started === false ? requestId : null);
    return started !== false;
  };
  const arrived = (id: string, words: string) => { setOutcome({ requestId: id, words }); lightTap(); };

  const respond = (optionId: string) => {
    if (!chat || !now || !meant()) return;
    const label = now.ask.options?.find((option) => option.id === optionId)?.label ?? "Your answer";
    void asks.respond(chat, optionId).then((ok) => { if (ok) arrived(now.ask.requestId, `Sent: ${label}`); });
  };
  const answerBot = async (answers: Record<string, string>) => {
    if (thing.source !== "bot" || thing.entry.kind !== "item" || !thing.entry.item.question || botSending.current) return;
    const { item } = thing.entry;
    const question = thing.entry.item.question;
    const label = Object.values(answers)[0]!;
    const place = placeOf(thing.hostId);
    if (!place) return;
    botSending.current = true;
    setBotBusy(true);
    setBotError(null);
    try {
      const result = await place.api.answerBot(thing.bot.id, item.number, { answer: question.answers.indexOf(label) }, questionKey(question));
      // Recorded either way; one that did not reach the chat yet goes when it next starts.
      arrived(questionKey(question), result.delivery && !result.delivery.sent ? `Saved: ${label}. TerminalX keeps trying to give it to ${thing.bot.name}` : `Sent: ${label}`);
      onAnswered(thing.hostId);
    } catch (cause) {
      setBotError(screenMessage(cause, "Couldn’t reach the computer. Try again once it is connected."));
    } finally {
      botSending.current = false;
      setBotBusy(false);
    }
  };
  const answer = (answers: Record<string, string>) => {
    if (!now || !meant()) return;
    if (thing.source === "bot") { void answerBot(answers); return; }
    if (!chat) return;
    const label = Object.values(answers)[0] ?? "Your answer";
    void asks.answer(chat, answers).then((ok) => { if (ok) arrived(now.ask.requestId, `Sent: ${label}`); });
  };

  const place = hereId !== null && thing.hostId === hereId ? undefined : thing.place;
  const subjectId = colliding ? thing.id : bareSubjectId(thing);
  return <WaitingCard
    subject={{ id: subjectId, title: thing.away ? `Not connected · ${thing.title}` : thing.title, bot: chat?.bot?.name, place, words: thing.words, detail: thing.detail, tabs: chat?.tabs.length, time: thing.since ?? 0 }}
    waiting={waiting} settled={settled} keepHeight={height}
    onLayout={(event) => { moved(); if (!settled) setHeight(event.nativeEvent.layout.height); }}
    busy={chat ? asks.answering === chat.key : botBusy} disabled={!reached || (chat ? asks.answering !== null : botBusy)}
    error={(chat ? asks.errors[chat.key] : botError) ?? undefined}
    note={nudgedFor !== null && nudgedFor === requestId ? "It moved as you pressed. Press again." : null}
    first={first} last={last} active={active} actions={gone ? [] : actions} onLongPressSheet={gone ? undefined : onLongPress} opens={opensFor(thing)}
    onPressStart={() => { began.current = still(); }} onOpen={onOpen} onRespond={respond} onAnswer={answer}
  />;
}

const toneColor = (tone: FactTone, palette: Palette) => ({ good: palette.success, bad: palette.danger, running: palette.info, warn: palette.warning, plain: palette.muted })[tone];

/** Finished work with what is known of it. It opens; a merge is asked for where the pull request is shown whole. */
function ReadyRow({ thing, place, colliding, first, last, active, actions, onLongPress, onOpen }: { thing: ReadyThing; place: string | null; colliding: boolean; first: boolean; last: boolean; active: boolean; actions: RowAction[]; onLongPress?: () => void; onOpen(): void }) {
  const { palette } = useTheme();
  const { title, time, facts } = thing;
  const row = thing.source === "chat" ? thing.row : null;
  const where = [thing.away && "Not connected", row?.bot?.name, row?.session.project, row?.branch, place].filter(Boolean).join(" · ");
  const said = row?.session.lastReply?.replace(/\s+/g, " ").trim() || null;
  return <View style={[styles.card, { borderColor: palette.border }, first && styles.top, last && styles.bottom, active && { backgroundColor: palette.selected }]}>
    {first ? null : <View style={[styles.divider, { backgroundColor: palette.border }]} />}
    <Pressable testID={`session-row-${row && !colliding ? row.session.id : thing.id}`} accessibilityRole="button" accessibilityLabel={[title, where, ...facts.map((fact) => fact.text), said && `The agent says: ${said}`, spokenTime(time)].filter(Boolean).join(", ")} accessibilityHint={row ? "Opens the conversation" : "Opens the ticket"}
      accessibilityActions={actions.map(({ name, label }) => ({ name, label }))} onAccessibilityAction={(event) => actions.find((action) => action.name === event.nativeEvent.actionName)?.run()}
      onLongPress={onLongPress} onPress={onOpen} style={({ pressed }) => [styles.ready, pressed && { backgroundColor: palette.raised }]}>
      <View style={styles.readyLine}>
        <Text numberOfLines={2} style={[styles.readyTitle, { color: palette.ink }]}>{title}</Text>
        <Text style={[styles.small, { color: palette.faint }]}>{shortTime(time)}</Text>
      </View>
      {where ? <Text numberOfLines={1} style={[styles.small, { color: palette.muted }]}>{where}</Text> : null}
      {facts.length ? <Facts facts={facts} palette={palette} /> : null}
      {said ? <Text numberOfLines={2} style={[styles.small, { color: palette.muted }]}>{`The agent says: ${said}`}</Text> : null}
    </Pressable>
  </View>;
}

/** Each a few words, on as many lines as they need: none is cut, since each may be the one that decides. */
function Facts({ facts, palette }: { facts: readonly Fact[]; palette: Palette }) {
  return <View style={styles.facts}>{facts.map((fact) => <Text key={fact.id} testID={`fact-${fact.id}`} style={[styles.small, { color: toneColor(fact.tone, palette) }]}>{fact.text}</Text>)}</View>;
}

const styles = StyleSheet.create({
  desk: { paddingBottom: 10 },
  head: { paddingHorizontal: 20, paddingTop: 10, paddingBottom: 14, gap: 4 },
  glance: { paddingHorizontal: 16, paddingBottom: 14 },
  title: { ...typography.title, fontWeight: "700" },
  note: { ...typography.support },
  again: { flexDirection: "row", marginTop: 8 },
  heading: { ...typography.heading, fontWeight: "600", marginHorizontal: 20, marginTop: 8, marginBottom: 8, fontVariant: ["tabular-nums"] },
  after: { marginTop: 12 },
  more: { marginHorizontal: 16, marginTop: 4 },
  working: { alignSelf: "flex-start", minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 20, marginTop: 6 },
  workingText: { ...typography.body, fontVariant: ["tabular-nums"] },
  pressed: { opacity: 0.65 },
  card: { marginHorizontal: 16, borderLeftWidth: StyleSheet.hairlineWidth, borderRightWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  top: { borderTopWidth: StyleSheet.hairlineWidth, borderTopLeftRadius: 14, borderTopRightRadius: 14 },
  bottom: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomLeftRadius: 14, borderBottomRightRadius: 14, marginBottom: 14 },
  divider: { height: StyleSheet.hairlineWidth },
  ready: { minHeight: 64, paddingHorizontal: 14, paddingVertical: 12, gap: 3 },
  readyLine: { flexDirection: "row", alignItems: "baseline", gap: 10 },
  readyTitle: { flex: 1, ...typography.heading },
  small: { ...typography.body },
  facts: { flexDirection: "row", flexWrap: "wrap", columnGap: 12, rowGap: 1 },
});
const TITLE_MAX_SCALE = maxScaleFor(styles.title.fontSize, HEADING_MAX_POINTS);
const NOTE_MAX_SCALE = maxScaleFor(styles.note.fontSize, HEADING_SENTENCE_MAX_POINTS);
