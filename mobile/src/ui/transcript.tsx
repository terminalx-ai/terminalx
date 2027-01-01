import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { Keyboard, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { Check, CheckCheck, FileCode2, FileText, Film, Image as ImageIcon } from "lucide-react-native";
import { COMPACTING_LINE, compactionStatus, messageTime, questionAnswers, questionsLabel, toggleQuestionChoice } from "@terminalx/portable/transcript";
import type { PendingAsk, QuestionChoices, ToolCall, Turn, WorkItem } from "@terminalx/portable/transcript";
import type { TurnCheckpointSummary } from "../data/host-api";
import type { MediaPreviewLoader } from "../data/use-transcript-tools";
import { useConversationState } from "../state/conversation-state";
import { useTranscriptReveal } from "./TranscriptList";
import { agentNoteOf, askWords, isPlainTool } from "./asks";
import { unreadable } from "./ask-reading";
import { Button, Card } from "./primitives";
import { useTheme } from "./theme";
import { Markdown, MarkdownBlock } from "./Markdown";
import { textChunks } from "./markdown-blocks";
import { LinkedText, linkedText } from "./LinkedText";
import { deliveryNote, isArtifactPublishCall, messageDelivery, richTurnRows, turnRows, type MessageDelivery, type TurnRow } from "./transcript-rows";
import { WorkGroup } from "./WorkGroup";
import { TurnActivityFold } from "./TurnActivityFold";
import { ShellBlock } from "./ShellBlock";
import { PromptImages } from "./PromptImages";
import { CheckpointBadge } from "./transcript-tools/CheckpointActionSheet";
import { MediaPreviewRow } from "./transcript-tools/MediaPreviewRow";

export interface TranscriptToolsContextValue {
  /** Active in-chat search query (used for hit row highlighting). */
  highlightQuery?: string;
  /** Row key currently focused by ChatFind prev/next navigation. */
  activeHitRowKey?: string | null;
  /** Row key highlighted temporarily after a "Go to message" jump from the Artifacts tab. */
  highlightedRowKey?: string | null;
  /** Map of prompt event `seq` -> turn checkpoint summary (PRO-631). */
  checkpointsBySeq?: ReadonlyMap<number, TurnCheckpointSummary>;
  /** Invoked when the user taps a turn's checkpoint badge. */
  onOpenCheckpoint?(checkpoint: TurnCheckpointSummary): void;
  /** Invoked when the user taps Open on an in-chat `ArtifactPublishedCard`. */
  onOpenArtifact?(ref: { slug: string; title?: string; version?: number }): void;
  /** Lazy worktree-confined host media preview loader (PRO-631). */
  mediaLoader?: MediaPreviewLoader | null;
}

export const TranscriptToolsContext = createContext<TranscriptToolsContextValue | null>(null);

function parsePromptSeq(rowKey: string): number | null {
  const match = /^prompt:(\d+):0$/.exec(rowKey);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function rowContainsQuery(row: TurnRow, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return false;
  if (row.kind === "prompt") return row.text.toLowerCase().includes(needle);
  if (row.kind === "markdown") return ("raw" in row.token && typeof row.token.raw === "string" ? row.token.raw : "").toLowerCase().includes(needle);
  if (row.kind === "artifact_published") {
    const input = (row.call.input && typeof row.call.input === "object" ? row.call.input : {}) as { title?: unknown; slug?: unknown };
    const text = [typeof input.title === "string" ? input.title : "", typeof input.slug === "string" ? input.slug : ""].join(" ").toLowerCase();
    return text.includes(needle);
  }
  if (row.kind === "work" && "text" in row.item && typeof row.item.text === "string") return row.item.text.toLowerCase().includes(needle);
  return false;
}

// How a conversation is drawn: the same cards for a session on a paired Mac
// and for a tab of a cloud workspace.

/** The most of a call that is drawn before the person asks for all of it: a whole file can be very long. */
const SENT_AT_ONCE = 2_000;

/** Why Allow is not here, and what to do instead. */
const NOT_HERE = {
  cut: "Part of this request was too large to send to the phone, so it can’t be allowed here. Read all of it in TerminalX on your computer, and answer there.",
  characters: "This request has characters that don’t show or that look like others, so what runs may not be what you read. Check it in TerminalX on your computer, and answer there.",
} as const;

/**
 * An agent waiting for approval, as a question: what it wants to do, the command or file it is about, and the
 * answers in one row a thumb reaches, Allow last. What else the call carries is never left out: beside a command or
 * something to read it is one tap away; for a change, or a tool only the agent knows, it is what is being approved
 * and shows at once. A long one says how much of it is still to be read. One that cannot be read here, because it was
 * cut on its way or holds characters that read as others, can be denied, and is allowed on the computer.
 */
export function PermissionCard({ ask, connected, answering, error, onRespond }: { ask: PendingAsk; connected: boolean; answering: boolean; error?: string; onRespond(optionId: string): void }) {
  const { palette } = useTheme();
  const [all, setAll] = useState(false);
  const options = ask.kind === "permission" ? ask.options ?? [] : [];
  const agentNote = agentNoteOf(ask);
  const words = askWords(ask);
  const sent = words.rest ? JSON.stringify(words.rest, null, 2) : "";
  const open = all || !words.subject || !isPlainTool(ask.toolName);
  const left = all ? 0 : Math.max(0, sent.length - SENT_AT_ONCE);
  // The whole of a long file is read for it, and the card is drawn again with each word of the chat.
  const hidden = useMemo(() => unreadable(ask), [ask]);
  const deny = options.find((option) => option.kind === "deny") ?? null;
  // Every yes is withheld with it: one that also holds for the next time allows more, not less.
  const allow = hidden ? null : options.find((option) => option.kind === "allow_once") ?? null;
  const others = hidden ? [] : options.filter((option) => option !== allow && option !== deny);
  const off = !connected || answering;
  return <Card style={[styles.permission, { borderColor: `${palette.warning}66` }]}>
    <View style={styles.askLabel}><View style={[styles.askDot, { backgroundColor: palette.warning }]} /><Text style={[styles.permissionLabel, { color: palette.warning }]}>Needs your approval</Text></View>
    <Text accessibilityRole="header" style={[styles.cardTitle, { color: palette.ink }]}>{linkedText(words.question)}</Text>
    {words.subject ? <View testID="permission-subject" style={[styles.askSubject, { borderColor: palette.border }]}><LinkedText style={[styles.monoSmall, { color: palette.ink }]}>{words.subject}</LinkedText></View> : null}
    {/* Why the card is up, in the desktop card's words (#775), apart from what the agent says of the call. */}
    {ask.reason ? <Text testID="permission-reason" style={[styles.askNote, { color: palette.ink }]}>{ask.reason}</Text> : null}
    {agentNote ? <Text testID="permission-agent-note" selectable style={[styles.askNote, { color: palette.muted }]}><Text style={styles.agentLabel}>Agent: </Text>{linkedText(agentNote)}</Text>
      : ask.description ? <LinkedText style={[styles.askNote, { color: palette.muted }]}>{ask.description}</LinkedText> : null}
    {sent && open ? <LinkedText style={[styles.monoSmall, { color: palette.muted }]}>{left ? `${sent.slice(0, SENT_AT_ONCE)}…` : sent}</LinkedText> : null}
    {sent && (!open || left) ? <Pressable accessibilityRole="button" hitSlop={12} onPress={() => setAll(true)} style={styles.askMore}><Text style={[styles.askNote, { color: palette.link }]}>{open ? `Show the rest, ${left.toLocaleString("en-US")} more characters` : "Show everything it sends"}</Text></Pressable> : null}
    {ask.cwd ? <Text testID="permission-folder" style={[styles.askNote, { color: palette.muted }]}>In <Text style={styles.folder}>{ask.cwd}</Text></Text> : null}
    {hidden ? <Text testID="permission-not-here" style={[styles.askNote, { color: palette.warning }]}>{NOT_HERE[hidden]}</Text> : null}
    {hidden && !deny ? null : options.length ? <View style={styles.answers}>
      {allow || deny ? <View style={styles.permissionActions}>
        {deny ? <Button label={deny.label} kind="secondary" disabled={off} onPress={() => onRespond(deny.id)} style={styles.permissionAction} /> : null}
        {allow ? <Button label={allow.label} disabled={off} onPress={() => onRespond(allow.id)} style={styles.permissionAction} /> : null}
      </View> : null}
      {others.map((option) => <Button key={option.id} label={option.label} kind={allow ? "plain" : "secondary"} disabled={off} onPress={() => onRespond(option.id)} />)}
    </View> : <Text style={[styles.askNote, { color: palette.muted }]}>Answer this request from your computer.</Text>}
    {!connected ? <Text style={[styles.permissionHint, { color: palette.warning }]}>Reconnect before answering.</Text> : null}
    {error ? <LinkedText style={[styles.permissionHint, { color: palette.danger }]}>{`${error} The request may have lapsed; check your computer.`}</LinkedText> : null}
  </Card>;
}

/** What a reader has chosen and typed on a question card, before answering. */
interface QuestionDraft { chosen: QuestionChoices; typed: Readonly<Record<number, string>> }
const NO_ANSWERS: QuestionDraft = { chosen: {}, typed: {} };

/**
 * A refusal as a sentence for the card: the Mac's own words ("that question
 * is no longer open") without the code the runtime puts in front of them.
 */
export function refusalSentence(message: string): string {
  const said = message.replace(/^[a-z][a-z_-]*:\s+/, "").trim();
  if (!said) return "The answer was not sent.";
  const sentence = said[0].toUpperCase() + said.slice(1);
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

/**
 * An agent's question (`AskUserQuestion`) as a form, as the desktop's
 * `QuestionCard` draws it (#979): radio rows where one may be chosen, checkbox
 * rows where several may, a field for a typed answer, then Answer and Skip.
 * What Answer sends is `questionAnswers`, the desktop's own format; Skip
 * sends `{}`.
 *
 * - `stateKey` names the conversation. What is chosen and typed is kept under
 *   it per ask, as the composer's draft is, so it is still there after another
 *   tab was opened or the app went to the background.
 * - `readOnly` says why this reader may not answer at all (a viewer, or a Mac
 *   too old to take an answer): the question and its options are shown, with
 *   that reason and nothing to press.
 * - `note` says what is different about this one: that the agent no longer waits for it.
 * - Not `connected`, the options can still be chosen, and Answer and Skip wait
 *   for the connection.
 */
export function QuestionCard({ ask, stateKey, connected, answering, readOnly = null, note, error, onAnswer }: { ask: PendingAsk; stateKey: string; connected: boolean; answering: boolean; readOnly?: string | null; note?: string; error?: string; onAnswer(answers: Record<string, string>): void }) {
  const { palette } = useTheme();
  const [draft, setDraft] = useConversationState<QuestionDraft>(`${stateKey}:question:${ask.requestId}`, NO_ANSWERS);
  const questions = ask.questions ?? [];
  const blocked = !connected || answering;
  return <Card testID="question-card" style={[styles.permission, { borderColor: `${palette.warning}66` }]}>
    <View style={styles.askLabel}><View style={[styles.askDot, { backgroundColor: palette.warning }]} /><Text style={[styles.permissionLabel, { color: palette.warning }]}>{questionsLabel(questions.length)}</Text></View>
    {note ? <Text style={[styles.permissionHint, { color: palette.muted }]}>{note}</Text> : null}
    {questions.map((question, qi) => {
      const picked = draft.chosen[qi] ?? [];
      return <View key={qi} style={styles.question}>
        <Text style={[styles.cardTitle, { color: palette.ink }]}>{linkedText(question.question)}</Text>
        {question.multiSelect && question.options.length ? <Text style={[styles.permissionHint, { color: palette.faint }]}>Choose any that apply</Text> : null}
        {question.options.map((option, oi) => {
          const on = picked.includes(oi);
          // The row is the choice. A link in its text takes its own tap, so opening one chooses nothing.
          return <Pressable key={oi} testID={`question-${qi}-option-${oi}`} accessibilityRole={question.multiSelect ? "checkbox" : "radio"} accessibilityLabel={option.description ? `${option.label}. ${option.description}` : option.label} accessibilityState={{ checked: on, disabled: !!readOnly }} disabled={!!readOnly}
            onPress={() => setDraft((current) => ({ ...current, chosen: toggleQuestionChoice(current.chosen, qi, oi, question.multiSelect) }))}
            style={[styles.choice, { borderColor: on ? palette.accent : "transparent", backgroundColor: on ? palette.selected : palette.raised }]}>
            <View style={[styles.choiceMark, question.multiSelect ? styles.choiceBox : styles.choiceRound, { borderColor: on ? palette.accent : palette.muted, backgroundColor: on ? palette.accent : "transparent" }]}>
              {on ? question.multiSelect ? <Check size={13} color={palette.accentInk} strokeWidth={3} /> : <View style={[styles.choiceDot, { backgroundColor: palette.accentInk }]} /> : null}
            </View>
            <View style={styles.choiceText}>
              <Text style={[styles.choiceLabel, { color: palette.ink }]}>{linkedText(option.label)}</Text>
              {option.description ? <Text style={[styles.choiceDescription, { color: palette.muted }]}>{linkedText(option.description)}</Text> : null}
            </View>
          </Pressable>;
        })}
        {/* A question with nothing to choose from can only be answered in words. */}
        {!readOnly && (question.freeText || !question.options.length) ? <AnswerField question={question.question} only={!question.options.length} value={draft.typed[qi] ?? ""} editable={!answering}
          onChangeText={(text) => setDraft((current) => ({ ...current, typed: { ...current.typed, [qi]: text } }))} /> : null}
      </View>;
    })}
    {readOnly ? <Text testID="question-read-only" style={[styles.body, { color: palette.muted }]}>{readOnly}</Text> : <View style={styles.permissionActions}>
      <Button label="Skip" kind="secondary" disabled={blocked} accessibilityHint="Lets the agent go on without an answer." onPress={() => onAnswer({})} style={styles.questionAction} />
      <Button label="Answer" disabled={blocked} accessibilityState={{ disabled: blocked, busy: answering }} onPress={() => onAnswer(questionAnswers(questions, draft.chosen, draft.typed))} style={styles.questionAction} />
    </View>}
    {!readOnly && !connected ? <Text style={[styles.permissionHint, { color: palette.warning }]}>Reconnect before answering.</Text> : null}
    {error ? <Text testID="question-error" accessibilityLiveRegion="polite" style={[styles.permissionHint, { color: palette.danger }]}>{linkedText(refusalSentence(error))}</Text> : null}
  </Card>;
}

/**
 * The typed answer. Focused, it asks the transcript to bring it into view
 * once the keyboard has taken its room: the keyboard shortens the list from
 * its latest edge, which can push a field higher in a tall card off the top.
 */
function AnswerField({ question, only, value, editable, onChangeText }: { question: string; only: boolean; value: string; editable: boolean; onChangeText(text: string): void }) {
  const { palette } = useTheme();
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const reveal = useTranscriptReveal();
  const waiting = useRef<{ remove(): void } | null>(null);
  useEffect(() => () => waiting.current?.remove(), []);
  const bringIntoView = () => {
    waiting.current?.remove();
    waiting.current = null;
    const show = () => requestAnimationFrame(() => { if (input.current) reveal(input.current); });
    if (Keyboard.isVisible()) return void show();
    const shown = Keyboard.addListener("keyboardDidShow", () => { shown.remove(); waiting.current = null; show(); });
    waiting.current = shown;
  };
  return <TextInput ref={input} accessibilityLabel={`Your own answer to: ${question}`} value={value} onChangeText={onChangeText} onFocus={bringIntoView} editable={editable}
    placeholder={only ? "Type your answer" : "Or type your own answer"} placeholderTextColor={palette.faint} returnKeyType="done" autoCapitalize="sentences"
    style={[styles.answerField, { color: palette.ink, borderColor: palette.border, backgroundColor: palette.raised }]} />;
}

/** A compaction is running (`Transcript.compacting`): said at the newest edge of the conversation, as the desktop's chat does. */
export function CompactingLine() {
  const { palette } = useTheme();
  return <Text accessibilityLiveRegion="polite" style={[styles.compacting, { color: palette.muted }]}>{COMPACTING_LINE}</Text>;
}

/**
 * The reader's own words: a turn's prompt, a message the agent took while the
 * turn ran, or one still queued for it. Under it, its time and where it is
 * (design 22.03): a small tick once the Mac has it, and what it waits for until then.
 */
export function ReaderBubble({ text, ts, note, steered, images, delivery }: { text: string; ts?: string; note?: string; steered?: string; images?: { url: string; name?: string }[]; delivery?: MessageDelivery }) {
  const { palette } = useTheme();
  const chunks = useMemo(() => (text ? textChunks(text) : [""]), [text]);
  return <View style={styles.reader}>
    {steered ? <Text style={[styles.deliveryNote, { color: palette.muted }]}>{steered}</Text> : null}
    {images?.length ? <PromptImages images={images} /> : null}
    {text.trim() || !images?.length ? (
      <View testID="reader-prompt-bubble" style={[styles.promptBubble, { backgroundColor: palette.selected }]}>
        {chunks.map((chunk, index) => (
          <LinkedText key={index} style={[styles.body, { color: palette.ink }]}>{chunk}</LinkedText>
        ))}
      </View>
    ) : null}
    {note ? <Text accessibilityLiveRegion="polite" style={[styles.deliveryNote, { color: palette.warning }]}>{note}</Text> : null}
    <View style={styles.readerFoot}>
      <MessageTime ts={ts} align="right" />
      {delivery ? <DeliveryMark delivery={delivery} /> : null}
    </View>
  </View>;
}

/** What took the reader's message: the paired Mac, or a cloud workspace, which has no Mac (PRO-570). */
export type MessagePlace = "mac" | "workspace";
const DELIVERED: Record<MessagePlace, string> = { mac: "Delivered to your computer", workspace: "Delivered to the workspace" };
const DeliveredTo = createContext<MessagePlace>("mac");

const WAITS: Record<Exclude<MessageDelivery, "delivered">, string> = { queued: "Queued", afterTurn: "Waits for this turn to end", afterAnswer: "Waits for your answer" };

/** Where the reader's message is, in a few words or a tick, beside its time. */
function DeliveryMark({ delivery }: { delivery: MessageDelivery }) {
  const { palette } = useTheme();
  const place = useContext(DeliveredTo);
  if (delivery !== "delivered") return <Text testID="message-queued" accessibilityLiveRegion="polite" style={[styles.deliveryMark, { color: palette.muted }]}>{WAITS[delivery]}</Text>;
  return <View testID="message-delivered" accessible accessibilityLabel={DELIVERED[place]} style={styles.tick}><CheckCheck size={14} color={palette.muted} /></View>;
}

/**
 * A whole turn, drawn row by row as the transcript list draws it: a cloud workspace's tab draws its turns this way.
 * `deliveredTo` is what a delivered message's tick says aloud took it.
 */
export const TurnCard = memo(function TurnCard({ turn, deliveredTo = "mac", richFold = false }: { turn: Turn; deliveredTo?: MessagePlace; richFold?: boolean }) {
  const rows = useMemo(() => (richFold ? richTurnRows(turn) : turnRows(turn)), [turn, richFold]);
  return <DeliveredTo.Provider value={deliveredTo}><View>{rows.map((row) => <TranscriptRow key={row.key} row={row} />)}</View></DeliveredTo.Provider>;
});

export const TranscriptRow = memo(function TranscriptRow({ row }: { row: TurnRow }) {
  const { palette } = useTheme();
  const tools = useContext(TranscriptToolsContext);
  const promptSeq = row.kind === "prompt" && row.startsTurn ? parsePromptSeq(row.key) : null;
  const checkpoint = promptSeq !== null ? tools?.checkpointsBySeq?.get(promptSeq) ?? null : null;
  const isJumpHighlighted = Boolean(tools?.highlightedRowKey && tools.highlightedRowKey === row.key);
  const isActiveHit = Boolean(tools?.activeHitRowKey && tools.activeHitRowKey === row.key);
  const isMatchedHit = !isActiveHit && !isJumpHighlighted && Boolean(tools?.highlightQuery && rowContainsQuery(row, tools.highlightQuery));

  return <View
    testID={isJumpHighlighted ? "transcript-highlighted-row" : isActiveHit ? "transcript-active-hit" : isMatchedHit ? "transcript-search-hit" : undefined}
    style={[
      row.startsTurn ? styles.turnStart : styles.row,
      isJumpHighlighted && [styles.jumpHighlightedRow, { borderColor: palette.accent }],
      !isJumpHighlighted && isActiveHit && [styles.activeHitRow, { borderLeftColor: palette.accent, backgroundColor: palette.selected }],
      isMatchedHit && [styles.matchedHitRow, { backgroundColor: palette.selected }],
    ]}
  >
    {row.kind === "prompt" ? (
      <>
        <ReaderBubble text={row.text} ts={row.ts} note={row.note} steered={row.steered} images={row.images} delivery={row.delivery} />
        {checkpoint && tools?.onOpenCheckpoint ? (
          <View style={styles.checkpointWrap}>
            <CheckpointBadge checkpoint={checkpoint} onPress={tools.onOpenCheckpoint} />
          </View>
        ) : null}
      </>
    ) : (
      <View style={styles.work}>
        {row.kind === "markdown"
          ? <View><MarkdownBlock token={row.token} /><MessageTime ts={row.ts} /></View>
          : row.kind === "calls"
            ? <WorkGroup calls={row.calls} />
            : row.kind === "activity_fold"
              ? <TurnActivityFold turn={row.turn} items={row.items} steps={row.steps} focus={row.focus} />
              : row.kind === "artifact_published"
                ? <ArtifactPublishedCard call={row.call} />
                : <WorkRow item={row.item} />}
      </View>
    )}
  </View>;
});

function formatArtifactCardBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const ARTIFACT_KIND_WORDS = { markdown: "Markdown", image: "Image", video: "Video", pdf: "PDF", html: "Web page", text: "Text", excalidraw: "Drawing" } as const;

/** In-chat card for `terminalx.artifact.publish` calls (never displays raw host paths). */
export function ArtifactPublishedCard({ call }: { call: ToolCall }) {
  const { palette } = useTheme();
  const tools = useContext(TranscriptToolsContext);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as {
    slug?: unknown;
    title?: unknown;
    version?: unknown;
    kind?: unknown;
    sizeBytes?: unknown;
  };
  const slug = typeof input.slug === "string" ? input.slug.trim() : "";
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : (slug || "Artifact");
  const version = typeof input.version === "number" && Number.isFinite(input.version) ? input.version : 1;
  const kind = typeof input.kind === "string" && input.kind.trim() ? input.kind.trim().toLowerCase() : "";
  const sizeLabel = typeof input.sizeBytes === "number" ? formatArtifactCardBytes(input.sizeBytes) : "";
  const kindLabel = kind && kind in ARTIFACT_KIND_WORDS ? ARTIFACT_KIND_WORDS[kind as keyof typeof ARTIFACT_KIND_WORDS] : "";
  const metaText = [kindLabel, sizeLabel].filter(Boolean).map((part) => ` · ${part}`).join("");
  const Icon = kind === "video" ? Film : kind === "image" ? ImageIcon : kind === "pdf" || kind === "markdown" || kind === "text" ? FileText : FileCode2;
  const canOpen = Boolean(slug && tools?.onOpenArtifact);

  return (
    <Card testID="artifact-published-card" style={styles.artifactCard}>
      <Icon size={20} color={palette.muted} />
      <View style={styles.artifactWords}>
        <Text numberOfLines={2} testID="artifact-card-title" style={[styles.artifactTitle, { color: palette.ink }]}>{title}</Text>
        <Text style={[styles.artifactMeta, { color: palette.muted }]}>Published <Text testID="artifact-card-version">{`v${version}`}</Text>{metaText}</Text>
      </View>
      {canOpen ? (
        <Button
          testID="artifact-card-open"
          kind="secondary"
          size="small"
          label="Open"
          accessibilityLabel={`Open artifact ${title}`}
          onPress={() => tools?.onOpenArtifact?.({ slug, title, version })}
        />
      ) : null}
    </Card>
  );
}

function WorkRow({ item }: { item: WorkItem }) {
  const { palette } = useTheme();
  const tools = useContext(TranscriptToolsContext);
  if (item.kind === "text") return <View><Markdown text={item.text} /><MessageTime ts={item.messageTs} /></View>;
  if (item.kind === "reasoning") return <View style={[styles.thought, { borderLeftColor: palette.border }]}><LinkedText style={[styles.thoughtText, { color: palette.muted }]}>{item.text}</LinkedText></View>;
  // `turnRows` folds calls into runs before they get here; a call drawn on its own is a run of one.
  if (item.kind === "tool") return isArtifactPublishCall(item.call) ? <ArtifactPublishedCard call={item.call} /> : <WorkGroup calls={[item.call]} />;
  if (item.kind === "tool_group") return <WorkGroup calls={item.calls} />;
  if (item.kind === "error") {
    const detail = item.detail?.trim();
    const primary = <LinkedText style={[styles.body, { color: palette.danger }]}>{item.text}</LinkedText>;
    if (!detail || detail === item.text.trim()) return primary;
    return <View style={styles.errorBlock}>
      {primary}
      <LinkedText style={[styles.reasoning, { color: palette.muted }]}>{detail}</LinkedText>
    </View>;
  }
  // `turnRows` draws these as the reader's rows; here for a work item drawn on its own.
  if (item.kind === "queued") return <ReaderBubble text={item.text} ts={item.messageTs} note={deliveryNote(item)} images={item.images} delivery={messageDelivery(item, true)} />;
  if (item.kind === "message") return <ReaderBubble text={item.text} ts={item.messageTs} note={deliveryNote(item)} images={item.images} delivery={messageDelivery(item, false)} />;
  if (item.kind === "shell") return <ShellBlock item={item} />;
  if (item.kind === "background_task_cancelled") {
    const preview = item.output?.trim();
    return (
      <View style={[styles.thought, { borderLeftColor: palette.border }]}>
        <LinkedText style={[styles.reasoning, { color: palette.muted }]}>{`Cancelled · ${item.label}`}</LinkedText>
        {item.command ? <Text style={[styles.thoughtText, { color: palette.faint }]}>{`$ ${item.command}`}</Text> : null}
        {preview ? <Text numberOfLines={8} style={[styles.thoughtText, { color: palette.muted }]}>{preview}</Text> : null}
      </View>
    );
  }
  if (item.kind === "decision") return <LinkedText style={[styles.reasoning, { color: item.allowed ? palette.success : palette.danger }]}>{item.label}</LinkedText>;
  if (item.kind === "subagent") return <LinkedText style={[styles.reasoning, { color: palette.muted }]}>{`${item.label ?? "Background agent"} · ${item.done ? "done" : "working"}`}</LinkedText>;
  // Running, it has no row: the conversation's `CompactingLine` says so (#644).
  if (item.kind === "compaction") { const status = compactionStatus(item); return status === null ? null : <Text style={[styles.reasoning, { color: palette.muted }]}>{status}</Text>; }
  if (item.kind === "retry") return <Text style={[styles.reasoning, { color: palette.warning }]}>Retrying · {item.attempt}/{item.maxRetries}</Text>;
  // Inline host media previews when `transcriptTools` is supported; otherwise name the files only.
  if (item.kind === "media") {
    if (tools?.mediaLoader?.supported) return <MediaPreviewRow paths={item.paths} loader={tools.mediaLoader} />;
    return <Text style={[styles.reasoning, { color: palette.muted }]}>{`Made ${item.paths.map((path) => path.split(/[\\/]/).pop() || path).join(", ")}`}</Text>;
  }
  return <LinkedText style={[styles.reasoning, { color: palette.muted }]}>{item.text}</LinkedText>;
}

const MessageTime = memo(function MessageTime({ ts, align = "left" }: { ts?: string; align?: "left" | "right" }) {
  const { palette } = useTheme();
  const [open, setOpen] = useState(false);
  const time = useMemo(() => messageTime(ts), [ts]);
  if (!time) return null;
  return <View>
    <Pressable accessibilityRole="button" accessibilityLabel={`Message time: ${time.full}`} accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} hitSlop={{ top: 12, bottom: 12, left: 16, right: 16 }} style={[styles.time, { alignSelf: align === "right" ? "flex-end" : "flex-start" }]}>
      <Text style={[styles.timeText, { color: palette.faint }]}>{open ? time.full : time.short}</Text>
    </Pressable>
  </View>;
});


const styles = StyleSheet.create({
  row: { paddingTop: 8 },
  turnStart: { paddingTop: 22 },
  reader: { alignSelf: "flex-end", maxWidth: "85%", alignItems: "flex-end", gap: 4 },
  promptBubble: { borderRadius: 18, borderBottomRightRadius: 8, paddingHorizontal: 16, paddingVertical: 11 },
  deliveryNote: { fontSize: 13, lineHeight: 18, textAlign: "right" },
  readerFoot: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 5 },
  deliveryMark: { fontSize: 13, lineHeight: 18, paddingTop: 2 },
  tick: { paddingTop: 2 },
  work: { gap: 8, paddingHorizontal: 2 },
  errorBlock: { gap: 4 },
  body: { fontSize: 16, lineHeight: 23 },
  reasoning: { fontSize: 13, lineHeight: 19 },
  thought: { borderLeftWidth: 2, paddingLeft: 10 },
  thoughtText: { fontSize: 13, lineHeight: 19 },
  compacting: { fontSize: 13, lineHeight: 19, paddingHorizontal: 3, paddingTop: 12 },
  time: { paddingTop: 2 },
  timeText: { fontSize: 12 },
  agentLabel: { fontWeight: "600" },
  permission: { padding: 16, gap: 10, marginTop: 12 },
  askLabel: { flexDirection: "row", alignItems: "center", gap: 6 },
  askDot: { width: 6, height: 6, borderRadius: 3 },
  askNote: { fontSize: 15, lineHeight: 21 },
  askSubject: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10 },
  askMore: { alignSelf: "flex-start" },
  answers: { gap: 6, marginTop: 4 },
  permissionLabel: { fontSize: 13, lineHeight: 18, fontWeight: "500" },
  // Deny, then Allow, side by side: the answer most often given is under the thumb.
  permissionActions: { flexDirection: "row", gap: 8 },
  permissionAction: { flex: 1 },
  permissionHint: { fontSize: 12, lineHeight: 17 },
  cardTitle: { fontSize: 17, lineHeight: 23, fontWeight: "600" },
  question: { gap: 8, marginTop: 4 },
  // A row is the whole touch target: 44 pt at least, taller with a description.
  choice: { minHeight: 44, flexDirection: "row", alignItems: "flex-start", gap: 11, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 11 },
  choiceMark: { width: 20, height: 20, borderWidth: 1.5, alignItems: "center", justifyContent: "center", marginTop: 1 },
  choiceRound: { borderRadius: 10 },
  choiceBox: { borderRadius: 8 },
  choiceDot: { width: 8, height: 8, borderRadius: 4 },
  choiceText: { flex: 1, gap: 2 },
  choiceLabel: { fontSize: 15, lineHeight: 21, fontWeight: "600" },
  choiceDescription: { fontSize: 13, lineHeight: 18 },
  answerField: { minHeight: 44, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
  questionAction: { minHeight: 44, flexGrow: 1 },
  folder: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }) },
  monoSmall: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), fontSize: 12, lineHeight: 17 },
  activeHitRow: { borderLeftWidth: 3, borderRadius: 10, paddingLeft: 8, paddingRight: 4, paddingBottom: 4 },
  jumpHighlightedRow: { borderWidth: 1.5, borderRadius: 12, paddingHorizontal: 8, paddingVertical: 6 },
  matchedHitRow: { borderRadius: 8, paddingHorizontal: 4, paddingBottom: 2 },
  checkpointWrap: { alignItems: "flex-end" },
  artifactCard: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  artifactMeta: { fontSize: 13, lineHeight: 18, fontVariant: ["tabular-nums"] },
  artifactWords: { flex: 1, gap: 2 },
  artifactTitle: { fontSize: 15, fontWeight: "600", lineHeight: 20 },
});
