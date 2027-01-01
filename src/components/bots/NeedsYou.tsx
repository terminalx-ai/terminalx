import { botRequestKey, giveAnswer, requestKey, useAnswerState } from "@/lib/requestAnswers";
import { useLayoutEffect, useState, type FormEvent } from "react";
import { CircleQuestionMark, MessageSquare, Play, RotateCw, Send, Split, TriangleAlert } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { agent, errorMessage } from "@/lib/api";
import { answerBotItem, openBotItem, questionKey, refreshNeedsYou, replyDraftKey, resendBotItem, useBotItemDraft, useNeedsYou } from "@/lib/botItems";
import { runPlanLine } from "@/lib/botRuns";
import { cn } from "@/lib/cn";
import { openBot, openTarget } from "@/lib/sessions";
import { relativeTime } from "@/lib/time";
import type { Bot } from "@/types/bots";
import { suggestionsApi } from "@/lib/botSuggestions";
import type { BotItem, NeedsYouEntry, NeedsYouPermission, NeedsYouSuggestion, NeedsYouUndelivered } from "@/types/botItems";
import { BotAvatar } from "./BotAvatar";

/**
 * "Needs you" (PRO-469, designs 23.01 and 23.02): a bot's question to its owner, asked once, with its answers and the
 * one it recommends. Choosing an answer, or typing one, records "You answered …" on the item and sends the answer to
 * the bot's home chat. A question card open in one of the bot's sessions (AskUserQuestion) shows here too.
 */

/** "8m", "21m", "2h": how long it has waited. */
export function waited(iso: string, now = Date.now()): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

const WHAT: Record<string, string> = { answer: "Your answer", comment: "Your comment", work: "The work you gave" };

/** What a message that has not reached the home chat says: what the owner did is recorded, the bot was not told yet. */
export function undeliveredNote(bot: Pick<Bot, "name">, entry: Pick<NeedsYouUndelivered, "number" | "kind" | "count" | "error">): string {
  const what = entry.count > 1 ? `${entry.count} of your messages` : WHAT[entry.kind] ?? "Your message";
  return `${what} on item #${entry.number} ${entry.count > 1 ? "are" : "is"} recorded but not delivered yet${entry.error ? `: ${entry.error}` : ""}. TerminalX keeps trying to give ${entry.count > 1 ? "them" : "it"} to ${bot.name}, or send again now.`;
}

/**
 * The owner's messages that have not reached a bot (PRO-469 review): kept on the item by the app until they are
 * delivered (at the home chat's next start, or by Send again), so the notice outlives the card that was answered and
 * a restart. On a bot's Home tab and item page for that bot; on the Bots page for every bot.
 */
export function UndeliveredNotes({ bots, botId, number }: { bots: Bot[]; botId: string | null; number?: number }) {
  const needs = useNeedsYou();
  const entries = (needs?.undelivered ?? []).filter((entry) => (botId === null || entry.botId === botId) && (number === undefined || entry.number === number));
  if (entries.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="bot-undelivered">
      {entries.map((entry) => {
        const bot = bots.find((value) => value.id === entry.botId);
        return bot ? <UndeliveredNote key={`${entry.botId}#${entry.number}`} bot={bot} entry={entry} /> : null;
      })}
    </div>
  );
}

function UndeliveredNote({ bot, entry }: { bot: Bot; entry: NeedsYouUndelivered }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const again = () => {
    setBusy(true);
    setError(null);
    resendBotItem(bot.id, entry.number).catch((cause) => setError(errorMessage(cause))).finally(() => setBusy(false));
  };
  return (
    <div role="alert" data-tone="attention" className="tx-notice flex min-w-0 items-start gap-3 rounded-xl px-4 py-2.5 text-body text-foreground">
      <TriangleAlert className="mt-1 size-4 shrink-0 text-warning" />
      {/* In a narrow panel the button goes under the words, which would else run a letter to a line beside it. */}
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5">
        <p className="min-w-0 flex-1 basis-40 break-words">{undeliveredNote(bot, entry)}{error ? ` ${error}` : ""}</p>
        <Button size="xs" variant="outline" disabled={busy} onClick={again} className="shrink-0">{busy ? <ProcessingMark size="icon" tone="current" decorative /> : <RotateCw />} Send again</Button>
      </div>
    </div>
  );
}

export function useItemAnswer(bot: Bot, item: BotItem) {
  const question = item.question;
  const id = question && questionKey(question);
  const key = id == null ? null : botRequestKey(bot.id, item.number, id);
  const { busy, reason, error } = useAnswerState(key);
  const sendReply = async (choice: { answer: number } | { text: string }) => {
    if (!key || !question || id == null) return false;
    const selected = "answer" in choice ? { id: String(choice.answer), label: question.answers[choice.answer] ?? "Answered" } : { id: "reply", label: "Answered" };
    return (await giveAnswer(key, selected, async () => {
      await answerBotItem(bot.id, item.number, choice, id);
      return "sent";
    }).catch(() => null)) === "sent";
  };
  return { busy: busy !== null, blocked: !!reason, error, sendReply };
}

/** The answer buttons of an item's question, numbered in the bot's order with the recommended one accented, then "or reply…". */
function Answers({ bot, item, compact }: { bot: Bot; item: BotItem; compact: boolean }) {
  const question = item.question;
  const { busy, blocked, error, sendReply } = useItemAnswer(bot, item);
  const locked = busy || blocked;
  // A reply typed and not sent is kept across pages; the box is open again when one is kept.
  const [reply, setReply] = useBotItemDraft(replyDraftKey(bot.id, item.number, question));
  const [replying, setReplying] = useState(() => reply !== "");
  if (!question) return null;
  // In the bot's own order and numbered as it numbered them, so "You chose answer 2" is the button marked 2.
  const order = question.answers.map((_, index) => index);
  const send = (choice: { answer: number } | { text: string }) => {
    void sendReply(choice).then((sent) => {
      if (sent) {
        setReply("");
        setReplying(false);
      }
    });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (reply.trim()) send({ text: reply.trim() });
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label={`Answers to ${bot.name}'s question`}>
        {order.map((index) => {
          const recommended = index === question.recommended;
          return (
            <Button
              key={index}
              size={compact ? "xs" : "sm"}
              variant={recommended ? "accent" : "outline"}
              disabled={locked}
              onClick={() => send({ answer: index })}
              data-testid="needs-you-answer"
              className="h-auto max-w-full py-1 text-left whitespace-normal"
            >
              {/* Whole, wrapped: the owner clicks what they read, never a label cut short. */}
              <span className="shrink-0 font-mono text-code opacity-70">{index + 1}</span>
              <span className="min-w-0 break-words">{question.answers[index]}</span>
              {recommended && <span className="text-body font-normal opacity-75">recommended</span>}
            </Button>
          );
        })}
        {!compact && !replying && (
          <button type="button" className="text-body text-faint hover:text-foreground" onClick={() => setReplying(true)} disabled={locked}>
            or reply…
          </button>
        )}
        {busy && <ProcessingMark label="Sending" className="size-3.5 text-faint" />}
      </div>
      {replying && (
        <form onSubmit={submit} className="flex min-w-0 items-center gap-2">
          <input
            autoFocus
            spellCheck={false}
            value={reply}
            onChange={(event) => setReply(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape") setReplying(false); }}
            placeholder={`Your answer to ${bot.name}`}
            aria-label={`Your answer to ${bot.name}`}
            className="h-7 min-w-0 flex-1 rounded-md border border-border bg-transparent px-2 text-body text-foreground outline-none focus:border-ring"
          />
          <Button size="sm" variant="outline" type="submit" disabled={locked || !reply.trim()}><Send /> Answer</Button>
        </form>
      )}
      {error && <p role="alert" className="text-body text-destructive">{error}</p>}
    </div>
  );
}

/** A Needs you card on the bot's Home tab and on an item's page. */
export function ItemQuestionCard({ bot, item, onOpen }: { bot: Bot; item: BotItem; onOpen?: () => void }) {
  if (!item.question) return null;
  // A run's approval (PRO-476): its plan in one line on Home; the chat shows the whole plan above the question.
  const plan = item.question.purpose === "startRun" ? (item.runViews ?? []).find((run) => run.id === item.question?.run && !run.gone) : undefined;
  return (
    <article className="flex min-w-0 gap-3 px-4 py-3" data-testid="needs-you-card" aria-label={`${bot.name} asks: ${item.question.text}`}>
      <CircleQuestionMark className="mt-0.5 size-4 shrink-0 text-warning" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex min-w-0 items-baseline gap-2">
          <QuestionText text={item.question.text} />
          <span className="shrink-0 text-support text-faint" title={item.question.asked}>{waited(item.question.asked)}</span>
        </div>
        {onOpen ? (
          <button type="button" onClick={onOpen} className="w-fit max-w-full truncate text-left text-body text-muted-foreground hover:text-foreground hover:underline">
            #{item.number} {item.title}
          </button>
        ) : null}
        {item.summary && onOpen && <p className="line-clamp-2 text-support whitespace-pre-wrap text-muted-foreground">{item.summary}</p>}
        <Answers bot={bot} item={item} compact={false} />
        {onOpen && plan && <p className="flex min-w-0 items-center gap-1.5 text-support text-faint" data-testid="needs-you-run-plan"><Split className="size-3 shrink-0" /> <span className="truncate">Run plan · {runPlanLine(plan)}</span></p>}
      </div>
    </article>
  );
}

/**
 * Whether the element shows less than it holds, measured as laid out: lines clamped (its height) or a line cut (its
 * width). Measured whenever an element mounts (the callback ref), its `key` (what it shows) changes, or it is
 * resized. `null` until the element showing `key` has been measured: callers take that as cut.
 */
export function useCutOff<T extends HTMLElement>(key: string): [(element: T | null) => void, boolean | null] {
  const [element, setElement] = useState<T | null>(null);
  const [measured, setMeasured] = useState<{ element: T; key: string; cut: boolean } | null>(null);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => setMeasured({ element, key, cut: element.scrollHeight > element.clientHeight + 1 || element.scrollWidth > element.clientWidth + 1 });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, key]);
  return [setElement, measured && element && measured.element === element && measured.key === key ? measured.cut : null];
}

/** A question on its card: four lines, and Show all when the four cut it short. */
function QuestionText({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const [ref, cut] = useCutOff<HTMLParagraphElement>(`${all}\u0000${text}`);
  return (
    <div className="min-w-0 flex-1">
      <p ref={ref} className={cn("text-body font-medium break-words whitespace-pre-wrap text-foreground", !all && "line-clamp-4")} data-testid="needs-you-question">{text}</p>
      {(cut !== false || all) && (
        <button type="button" onClick={() => setAll((value) => !value)} className="text-support text-faint hover:text-foreground" aria-expanded={all}>
          {all ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

/** A question card open in one of the bot's sessions: answered here when it has one choice to make, else opened. */
export function AgentQuestionCard({ bot, entry, compact = false }: { bot: Bot; entry: Extract<NeedsYouEntry, { kind: "agentQuestion" }>; compact?: boolean }) {
  const key = requestKey(entry.sessionId, entry.tabId, entry.requestId);
  const { busy, reason, error } = useAnswerState(key);
  const first = entry.questions[0];
  const simple = entry.questions.length === 1 && !!first && !first.multiSelect && (first.options?.length ?? 0) > 0;
  const choose = (label: string) => {
    if (!first?.options) return;
    const id = String(first.options.findIndex((option) => option.label === label));
    void giveAnswer(key, { id, label }, async () => {
      await agent.answerQuestions(entry.sessionId, entry.tabId, entry.requestId, { [first.question]: label });
      return "sent";
    }).then(refreshNeedsYou, () => {});
  };
  const open = () => openTarget({ sessionId: entry.sessionId, tabId: entry.tabId });
  const title = first?.question ?? `${bot.name} asks a question`;
  const more = entry.questions.length > 1 ? ` (+${entry.questions.length - 1} more)` : "";
  return (
    <article className={cn("flex min-w-0 gap-3", compact ? "items-center px-3 py-2" : "px-4 py-3")} data-testid="needs-you-agent-question" aria-label={`${bot.name} asks: ${title}`}>
      {compact ? <BotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} /> : <MessageSquare className="mt-0.5 size-4 shrink-0 text-warning" />}
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex min-w-0 items-baseline gap-2">
          <p className="min-w-0 flex-1 truncate text-body font-medium text-foreground" title={title}>{title}{more}</p>
          {!compact && <span className="shrink-0 text-support text-faint">{waited(entry.at)}</span>}
        </div>
        <p className="truncate text-support text-faint">{compact ? `${bot.name} · ` : ""}asked in {entry.sessionTitle || "a session"}</p>
        {!compact && (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {simple && first!.options!.map((option) => (
              <Button key={option.label} size="sm" variant="outline" disabled={!!busy || !!reason} title={option.description} onClick={() => choose(option.label)}>
                <span className="truncate">{option.label}</span>
              </Button>
            ))}
            <Button size="sm" variant="ghost" onClick={open}>Open the session</Button>
          </div>
        )}
        {error && <p role="alert" className="text-body text-destructive">{error}</p>}
      </div>
      {compact && (
        <div className="flex shrink-0 items-center gap-2">
          <Button size="xs" variant="ghost" onClick={open} data-testid="needs-you-open">Open</Button>
          <span className="w-8 text-right text-support text-faint">{waited(entry.at)}</span>
        </div>
      )}
    </article>
  );
}

/**
 * Whether a bot may do something, asked in one of its sessions. Allow is offered only while all of what it wants to do
 * is on screen: a longer command is read, and answered, in its session.
 */
export function PermissionCard({ bot, entry, compact = false }: { bot: Bot; entry: NeedsYouPermission; compact?: boolean }) {
  const key = requestKey(entry.sessionId, entry.tabId, entry.requestId);
  const { busy, reason, error } = useAnswerState(key);
  const [detailRef, cutOff] = useCutOff<HTMLPreElement>(entry.detail);
  const whole = !entry.cut && cutOff === false && entry.options.includes("allow") && entry.options.includes("deny");
  const answer = (option: "allow" | "deny") => {
    void giveAnswer(key, { id: option, label: option === "allow" ? "Allow" : "Deny" }, async () => {
      await agent.respondPermission(entry.sessionId, entry.tabId, entry.requestId, option);
      return "sent";
    }).then(refreshNeedsYou, () => {});
  };
  const asks = `${bot.name} asks to ${entry.tool === "Bash" ? "run a command" : `use ${entry.tool}`}`;
  return (
    <article className={cn("flex min-w-0 gap-3", compact ? "px-3 py-2" : "px-4 py-3")} data-testid="needs-you-permission" aria-label={asks}>
      {compact ? <BotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} /> : <CircleQuestionMark className="mt-0.5 size-4 shrink-0 text-warning" />}
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex min-w-0 items-baseline gap-2">
          <p className="min-w-0 flex-1 truncate text-body font-medium text-foreground">{asks}</p>
          <span className="shrink-0 text-support text-faint" title={entry.at}>{waited(entry.at)}</span>
        </div>
        <pre ref={detailRef} className="line-clamp-6 min-w-0 font-mono text-code break-words whitespace-pre-wrap text-foreground" data-testid="needs-you-permission-detail">{entry.detail}</pre>
        <p className="truncate text-support text-faint">in {entry.sessionTitle || "a session"}</p>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {whole && <Button size="xs" variant="secondary" disabled={!!busy || !!reason} busy={busy === "allow"} onClick={() => answer("allow")} data-testid="needs-you-allow">Allow once</Button>}
          {whole && <Button size="xs" variant="ghost" disabled={!!busy || !!reason} busy={busy === "deny"} onClick={() => answer("deny")} data-testid="needs-you-deny">Deny</Button>}
          <Button size="xs" variant="ghost" onClick={() => openTarget({ sessionId: entry.sessionId, tabId: entry.tabId })} data-testid="needs-you-open">{whole ? "Open the session" : "Read it in the session"}</Button>
        </div>
        {error && <p role="alert" className="text-body text-destructive">{error}</p>}
      </div>
    </article>
  );
}

/** What a bot proposes, answered on its own line: Start makes it an item and tells the bot to begin. */
export function SuggestionNote({ bot, suggestion }: { bot: Bot; suggestion: NeedsYouSuggestion }) {
  const [busy, setBusy] = useState<"start" | "dismiss" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = (what: "start" | "dismiss") => {
    setBusy(what);
    setError(null);
    const call = what === "start" ? suggestionsApi.start(bot.id, suggestion.number) : suggestionsApi.dismiss(bot.id, suggestion.number);
    Promise.resolve<unknown>(call).then(() => refreshNeedsYou(), (cause) => setError(errorMessage(cause))).finally(() => setBusy(null));
  };
  return (
    <article className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg px-3 py-2" data-testid="needs-you-suggestion" aria-label={`${bot.name} suggests: ${suggestion.title}`}>
      <BotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} />
      <div className="min-w-[200px] flex-1">
        <p className="text-body break-words text-foreground">{suggestion.title}</p>
        <p className="text-support break-words text-muted-foreground">{bot.name} · {suggestion.why}</p>
        {error && <p role="alert" className="text-body text-destructive">{error}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button size="xs" variant="secondary" disabled={!!busy || !!bot.paused} busy={busy === "start"} title={bot.paused ? `${bot.name} is paused` : `Make it an item and tell ${bot.name} to start`} onClick={() => act("start")}><Play /> Start</Button>
        <Button size="xs" variant="ghost" disabled={!!busy} busy={busy === "dismiss"} onClick={() => act("dismiss")}>Dismiss</Button>
      </div>
    </article>
  );
}

/** One row of the Bots page's Needs you queue (23.02): the question, whose it is, the recommended answer and Open. */
export function NeedsYouRow({ bot, entry }: { bot: Bot; entry: NeedsYouEntry }) {
  if (entry.kind === "agentQuestion") return <AgentQuestionCard bot={bot} entry={entry} compact />;
  if (entry.kind === "permission") return <PermissionCard bot={bot} entry={entry} compact />;
  return <ItemRow bot={bot} item={entry.item} />;
}

function ItemRow({ bot, item }: { bot: Bot; item: BotItem }) {
  const [questionRef, questionCut] = useCutOff<HTMLParagraphElement>(item.question?.text ?? "");
  return (
    <article className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg px-3 py-2" data-testid="needs-you-row" data-bot={bot.id}>
      <BotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} />
      <div className="min-w-[200px] flex-1">
        <p ref={questionRef} className="line-clamp-3 text-body font-medium break-words whitespace-pre-wrap text-foreground" title={item.question?.text} data-testid="needs-you-question">{item.question?.text}</p>
        <p className="truncate text-support text-faint">{bot.name} · #{item.number} {item.title}</p>
      </div>
      <div className="flex min-w-0 max-w-full items-center gap-2">
        <RecommendedOnly bot={bot} item={item} questionCut={questionCut !== false} />
        <Button size="xs" variant="ghost" onClick={() => openBotItem(bot.id, item.number, openBot)} data-testid="needs-you-open">Open</Button>
        <span className="w-8 shrink-0 text-right text-support text-faint" title={item.question?.asked}>{item.question ? waited(item.question.asked) : ""}</span>
      </div>
    </article>
  );
}

/**
 * The row's one answer button: the answer the bot recommends, the rest on the item's page. With no recommendation
 * there is no one-click answer: every answer is read on the item's page first.
 */
function RecommendedOnly({ bot, item, questionCut }: { bot: Bot; item: BotItem; questionCut: boolean }) {
  const question = item.question;
  const { busy, blocked, error, sendReply } = useItemAnswer(bot, item);
  const index = question?.recommended;
  const label = index == null ? "" : question?.answers[index] ?? "";
  // Measured on the answer button as laid out, which stays in the row (hidden while it is not offered) so a new label
  // or a wider row is measured again; a label not measured yet counts as cut.
  const [labelRef, labelCut] = useCutOff<HTMLSpanElement>(label);
  if (!question) return null;
  if (index == null || !question.answers[index]) {
    return <span className="shrink-0 text-support text-faint" data-testid="needs-you-choose">{question.answers.length} answers · open to choose</span>;
  }
  // One click answers only what the row shows whole: a question its three lines cut, or an answer its button cuts,
  // is read on the item's page first.
  const whole = !questionCut && labelCut === false;
  const send = () => {
    void sendReply({ answer: index });
  };
  return (
    <>
      {/* Both buttons share one grid cell, so the cell is as wide as the wider of them: "Read and answer" never
          spills past a short recommended label it stands in for. */}
      <span className="inline-grid min-w-0 max-w-[260px] items-center" data-testid="needs-you-answer-cell">
        <Button
          size="xs"
          variant="secondary"
          busy={busy}
          disabled={busy || blocked || !whole}
          onClick={send}
          title={error ?? undefined}
          aria-hidden={!whole}
          tabIndex={whole ? undefined : -1}
          className={cn("col-start-1 row-start-1 max-w-full", !whole && "invisible")}
          data-testid={whole ? "needs-you-answer" : "needs-you-answer-measured"}
        >
          <span ref={labelRef} className="truncate">{label}</span>
          <span className="font-normal text-muted-foreground">recommended</span>
        </Button>
        {!whole && (
          <Button size="xs" variant="secondary" onClick={() => openBotItem(bot.id, item.number, openBot)} className="col-start-1 row-start-1 justify-self-start" data-testid="needs-you-read">
            Read and answer
          </Button>
        )}
      </span>
      {error && <span role="alert" className="max-w-[200px] truncate text-body text-destructive" title={error}>{error}</span>}
    </>
  );
}

/** Kept for the item rows: when an item was last touched. */
export function touched(item: Pick<BotItem, "modified">): string {
  return relativeTime(item.modified);
}
