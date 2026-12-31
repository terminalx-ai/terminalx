import { typography } from "@mobile/ui/typography";
import { useCallback, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { BookOpen, Bot as BotGlyph, Bug, ClipboardList, Compass, Eye, PenTool, Rocket, ShieldCheck } from "lucide-react-native";
import { answerOrder, questionKey, type Bot, type BotItem, type TeamTone } from "../data/bots";
import type { HostApi } from "../data/host-api";
import { screenMessage } from "../transport/connection-errors";
import { Button, Card } from "./primitives";
import { useTheme, type Palette } from "./theme";

/**
 * The 5 canonical bot status kinds (V2.1 / SuperDesign 45.06 & 45.07):
 * - `needsYou`: warning amber
 * - `working`: info blue
 * - `failed`: danger red
 * - `paused`: muted
 * - `quiet`: faint
 */
export type BotStatusKind = "needsYou" | "working" | "failed" | "paused" | "quiet";

/** Canonical semantic color for each of the 5 bot statuses. */
export function botStatusColor(kind: BotStatusKind, palette: Palette): string {
  switch (kind) {
    case "needsYou": return palette.warning;
    case "working": return palette.info;
    case "failed": return palette.danger;
    case "paused": return palette.muted;
    case "quiet": return palette.faint;
  }
}

/** Human-readable canonical status label. */
export function botStatusLabel(kind: BotStatusKind): string {
  switch (kind) {
    case "needsYou": return "Needs you";
    case "working": return "Working";
    case "failed": return "Failed";
    case "paused": return "Paused";
    case "quiet": return "Quiet";
  }
}

/** Maps a `teamStatus()` tone to the canonical 5-state `BotStatusKind`. */
export function teamToneToStatusKind(tone: TeamTone): BotStatusKind {
  switch (tone) {
    case "needs": return "needsYou";
    case "working": return "working";
    case "paused": return "paused";
    case "quiet": return "quiet";
  }
}

/** Each role template's mark (23.08 draws a compass for the CTO, a pen for the designer); a role it does not know, a bot. */
const MARKS: Record<string, typeof Compass> = {
  cto: Compass,
  "ux-designer": PenTool,
  "security-auditor": ShieldCheck,
  watcher: Eye,
  "qa-engineer": Bug,
  "release-manager": Rocket,
  "docs-writer": BookOpen,
  "chief-of-staff": ClipboardList,
};

/** A bot's mark on a quiet square: colour is kept for its status dot, drawn when there is one to say. */
export function BotAvatar({ bot, size = 40, dot }: { bot: Pick<Bot, "roleTemplateId" | "name">; size?: number; dot?: BotStatusKind | null }) {
  const { palette } = useTheme();
  const Mark = MARKS[bot.roleTemplateId] ?? BotGlyph;
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.avatar, { width: size, height: size, borderRadius: size * 0.28, backgroundColor: palette.raised }]}>
    <Mark size={size * 0.5} color={palette.ink} strokeWidth={1.8} />
    {dot ? <View testID={`bot-avatar-dot-${dot}`} style={[styles.dot, { borderColor: palette.card, backgroundColor: botStatusColor(dot, palette) }]} /> : null}
  </View>;
}

/** Compact canonical status dot (Needs you = amber, Working = blue, Failed = red, Paused = muted, Quiet = faint). */
export function BotStatusDot({ kind, size = 8, testID }: { kind: BotStatusKind; size?: number; testID?: string }) {
  const { palette } = useTheme();
  return <View testID={testID} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: botStatusColor(kind, palette) }} />;
}

/** A status as a word with its dot, for bot rows and session rows. */
export function BotStatusPill({ kind, label, testID }: { kind: BotStatusKind; label?: string; testID?: string }) {
  const { palette } = useTheme();
  const color = botStatusColor(kind, palette);
  return <View testID={testID} style={styles.statusPill}>
    <View style={[styles.statusPillDot, { backgroundColor: color }]} />
    <Text numberOfLines={1} style={[styles.statusPillText, { color }]}>{label ?? botStatusLabel(kind)}</Text>
  </View>;
}

/** "Needs you 3", in the warning colour with its dot, as every page heads what waits for this person. */
export function NeedsYouHeading({ count }: { count: number }) {
  const { palette } = useTheme();
  return <View accessibilityRole="header" accessibilityLabel={`Needs you, ${count}`} style={styles.heading}>
    <View style={[styles.statusPillDot, { backgroundColor: palette.warning }]} />
    <Text style={[styles.headingText, { color: palette.warning }]}>{count > 1 ? `Needs you ${count}` : "Needs you"}</Text>
  </View>;
}

/** A section's name, in sentence case ("In progress · 3"). */
export function BotSection({ children }: { children: string }) {
  const { palette } = useTheme();
  return <Text accessibilityRole="header" style={[styles.section, { color: palette.ink }]}>{children}</Text>;
}

/** How an answer from the phone went, in words: null once the bot has it. */
export type AnswerOutcome = { ok: true; note: string | null } | { ok: false; message: string };

/**
 * Answering a bot's question from the phone (PRO-479): through `bots.answer`,
 * the Mac's record of the owner's answer, as the window answers it. One at a
 * time; `answering` names the item under way.
 */
export function useBotAnswer(api: HostApi, onAnswered?: () => void) {
  const [answering, setAnswering] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const answer = useCallback(async (bot: Pick<Bot, "id" | "name">, item: BotItem, reply: { answer: number } | { text: string }): Promise<AnswerOutcome> => {
    const question = item.question;
    const key = `${bot.id}:${item.number}`;
    if (!question) return { ok: false, message: `${bot.name} no longer asks this.` };
    setAnswering(key);
    setErrors((current) => { const next = { ...current }; delete next[key]; return next; });
    try {
      const result = await api.answerBot(bot.id, item.number, reply, questionKey(question));
      onAnswered?.();
      // Recorded either way; one that did not reach the chat yet goes when it next starts.
      const note = result.delivery && !result.delivery.sent ? `Saved. TerminalX keeps trying to give it to ${bot.name}.` : null;
      return { ok: true, note };
    } catch (cause) {
      const message = screenMessage(cause, "Couldn’t reach the computer. Try again once it is connected.");
      setErrors((current) => ({ ...current, [key]: message }));
      return { ok: false, message };
    } finally {
      setAnswering(null);
    }
  }, [api, onAnswered]);
  return { answering, errors, answer };
}

/**
 * A bot's question on one of its items, as 23.08 draws it on a bot's Home:
 * the question, the item's summary under it, the recommended answer first
 * and solid, the rest under it. `compact` is the Bots tab's newest
 * question, which leaves out the summary.
 */
export function BotQuestionCard({ bot, item, asker, busy, disabled, error, compact, time, onAnswer, onOpen }: {
  bot: Pick<Bot, "id" | "name">;
  item: BotItem;
  /** "Atlas asks", over the question on the Bots tab. */
  asker?: ReactNode;
  busy: boolean;
  disabled: boolean;
  error?: string;
  compact?: boolean;
  time?: string;
  onAnswer(index: number): void;
  onOpen(): void;
}) {
  const { palette } = useTheme();
  const question = item.question;
  if (!question) return null;
  const answers = answerOrder(question);
  return <Card testID="bot-question-card" style={[styles.card, { borderColor: `${palette.warning}66` }]}>
    {asker ? <View style={styles.askerRow}>{asker}{time ? <Text style={[styles.time, { color: palette.muted }]}>{time}</Text> : null}</View> : null}
    <Pressable accessibilityRole="button" accessibilityHint="Opens the question with every answer and room to reply" onPress={onOpen}>
      <Text style={[styles.question, { color: palette.ink }]}>{question.text}</Text>
      {!compact && item.summary ? <Text style={[styles.summary, { color: palette.muted }]}>{item.summary}</Text> : null}
    </Pressable>
    {/* A few answers are all here, the recommended one solid. More than that, or none, and the question opens. */}
    {compact && answers.length > 3 ? <Button label="See the answers" kind="secondary" onPress={onOpen} />
      : answers.length ? <View style={styles.answers}>{answers.map((answer) => <Button key={answer.index} label={answer.label} accessibilityHint={answer.recommended ? `${bot.name} recommends this` : undefined} kind={answer.recommended ? "primary" : "secondary"} disabled={disabled || busy} accessibilityState={{ busy }} onPress={() => onAnswer(answer.index)} />)}</View>
        : <Button label="Reply" kind="secondary" onPress={onOpen} />}
    {error ? <Text accessibilityLiveRegion="polite" style={[styles.error, { color: palette.danger }]}>{error}</Text> : null}
  </Card>;
}

/** "Atlas asks", with its mark, over a question. */
export function Asker({ bot }: { bot: Pick<Bot, "roleTemplateId" | "name"> }) {
  const { palette } = useTheme();
  return <View style={styles.asker}>
    <BotAvatar bot={bot} size={22} />
    <Text numberOfLines={1} style={[styles.askerText, { color: palette.muted }]}>{`${bot.name} asks`}</Text>
  </View>;
}

const styles = StyleSheet.create({
  avatar: { alignItems: "center", justifyContent: "center" },
  dot: { position: "absolute", right: -2, bottom: -2, width: 11, height: 11, borderRadius: 6, borderWidth: 2 },
  statusPill: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 },
  statusPillDot: { width: 6, height: 6, borderRadius: 3 },
  statusPillText: { ...typography.body, fontWeight: "500" },
  heading: { flexDirection: "row", alignItems: "center", gap: 6, marginLeft: 4, marginTop: 8 },
  headingText: { ...typography.heading, fontWeight: "600" },
  section: { ...typography.heading, fontWeight: "600", marginLeft: 4, marginTop: 12 },
  card: { padding: 14, gap: 10 },
  askerRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  asker: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8 },
  askerText: { flexShrink: 1, ...typography.body },
  time: { ...typography.support, fontVariant: ["tabular-nums"] },
  question: { fontSize: 16, fontWeight: "600", lineHeight: 22 },
  summary: { ...typography.support, marginTop: 4 },
  answers: { gap: 8 },
  error: { ...typography.body },
});
