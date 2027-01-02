import { tabNeedsPerson } from "@terminalx/portable/goesOn";
import { useEffect, useMemo } from "react";
import { askDetail, askQuestion, isSecretQuestion, verbFor } from "@/components/chat/askCardHelpers";
import { Button } from "@/components/ui/button";
import { loadTab, respondPermissionOnce, useTabLogEvents } from "@/lib/agentEvents";
import { agent } from "@/lib/api";
import { approvalFiles } from "@/lib/approvalDiff";
import { isCloudBrowserAsk } from "@/lib/cloudBrowser";
import { isInFolder, trimTrailingSeparators } from "@/lib/paths";
import { busyWith, giveAnswer, LATE_WORDS, requestKey, UNKNOWN_WORDS, useAnsweredTo, type Delivered } from "@/lib/requestAnswers";
import { isSecretRequestAsk } from "@/lib/secretRequests";
import { buildTranscript, type PendingAsk } from "@/lib/transcript";
import type { SessionEntry } from "@/types/session";

/**
 * What a waiting session asks, answered from the Overview without opening it. The request is read from the tab's own
 * log, the same one its chat shows, and answered through the same commands, so either place can answer and the other
 * sees it.
 *
 * Only a request that can be read whole on a row is answered here. An edit has a diff, a plan has pages, a long command
 * can hide what it does at its end, and a secret is typed: those open in the session, where all of it is on screen.
 */

const LONGEST_COMMAND = 240;
const MOST_LINES = 4;
/**
 * What a row can show whole: a command, an address, a search, a file to read. `shown` is the field the row draws, and
 * `quiet` are fields known to change nothing about what may happen. A call with any other field is more than a row says,
 * so a field that an agent adds one day opens the session until somebody has looked at it here.
 */
interface OnARow { shown: string[]; quiet: string[] }
const SHELL: OnARow = { shown: ["command", "cmd"], quiet: ["description"] };
const WHOLE_ON_A_ROW = new Map<string, OnARow>([
  ...["Bash", "shell", "shell_command", "exec_command", "functions.exec_command", "functions.shell_command"].map((tool) => [tool, SHELL] as const),
  ["WebFetch", { shown: ["url"], quiet: ["prompt"] }],
  ["WebSearch", { shown: ["query"], quiet: [] }],
  ["Read", { shown: ["file_path"], quiet: ["offset", "limit"] }],
  ["Grep", { shown: ["pattern"], quiet: ["output_mode", "head_limit", "multiline", "-n", "-i", "-A", "-B", "-C"] }],
  ["Glob", { shown: ["pattern"], quiet: [] }],
]);
const MOST_CHOICES = 4;
const LONGEST_CHOICE = 60;

/** A request, and the folder it runs in when that is not the session's own. */
export type RowAsk = PendingAsk & { folder?: string };

export interface OpenAsk {
  sessionId: string;
  tabId: string;
  ask: RowAsk;
}

/** "build" for a folder inside the session's, the whole path for any other, nothing for the session's own or when the request names none. */
export function otherFolder(cwd: string | undefined, home: string | undefined): string | undefined {
  if (!cwd) return undefined;
  // Without the session's own folder nothing shows that it is the same one, so it is named.
  if (!home) return trimTrailingSeparators(cwd);
  const [at, own] = [trimTrailingSeparators(cwd), trimTrailingSeparators(home)];
  if (!isInFolder(own, at)) return at;
  return isInFolder(at, own) ? undefined : at.slice(own.length).replace(/^[\\/]+/, "");
}

export interface OpenWait {
  /** The oldest open request, answered on the row. */
  ask: OpenAsk | null;
  /** What the agent asks in its own terminal, such as whether to trust a folder. It is answered in the session. */
  terminal: string | null;
}

const NO_WAIT: OpenWait = { ask: null, terminal: null };

type AskingSession = Pick<SessionEntry, "id" | "tabs"> & { cwd?: string };

/** Every open request in a tab's log, the oldest first, each with the folder it runs in when that is not `cwd`, the session's own. */
export function openWaits(events: Parameters<typeof buildTranscript>[0], sessionId: string, tabId: string, cwd: string | undefined): OpenWait[] {
  if (!events.length) return [];
  const { pendingAsks, terminalPrompt } = buildTranscript(events, true);
  if (pendingAsks.length) return pendingAsks.map((ask) => {
    const folder = ask.kind === "permission" ? otherFolder(ask.cwd, cwd) : undefined;
    return { ask: { sessionId, tabId, ask: folder ? { ...ask, folder } : ask }, terminal: null };
  });
  return terminalPrompt ? [{ ask: null, terminal: terminalPrompt.title?.trim() || "Asks something in its terminal" }] : [];
}

/** What a session waits for by its log: nothing while that is read, or when the log does not say. */
export function useOpenWait(session: AskingSession | null): OpenWait {
  const sessionId = session?.id ?? "";
  const tabId = session?.tabs.find((tab) => tabNeedsPerson(tab))?.id ?? "";
  const cwd = session?.cwd;
  const { events } = useTabLogEvents(sessionId, tabId);
  useEffect(() => {
    // A log that cannot be read leaves the row with its summary and the way into the session.
    if (tabId) void loadTab(sessionId, tabId).catch(() => {});
  }, [sessionId, tabId]);
  return useMemo(() => (tabId && openWaits(events, sessionId, tabId, cwd)[0]) || NO_WAIT, [events, sessionId, tabId, cwd]);
}

/** The oldest open request of a session that waits, or null when it has none to answer on a row. */
export const useOpenAsk = (session: AskingSession | null): OpenAsk | null => useOpenWait(session).ask;

/** The request in the words of its card: the question itself, or "Run a command?", with the folder when it is another one. */
export function askTitle(ask: RowAsk): string {
  if (ask.kind === "questions") return ask.questions?.[0]?.question ?? "It has a question";
  if (ask.toolName === "ExitPlanMode") return "Is this plan right?";
  const question = askQuestion(verbFor(ask.toolName ?? "", approvalFiles(ask.toolName, ask.input)?.length));
  return ask.folder ? `${question.slice(0, -1)} in ${ask.folder}?` : question;
}

/** What is allowed, whole, for a request that is shown whole on the row. */
export function askSubject(ask: PendingAsk): string | null {
  return ask.kind === "permission" && ask.toolName !== "ExitPlanMode" && !isCloudBrowserAsk(ask) && !isSecretRequestAsk(ask) ? askDetail(ask) : null;
}

export type AskChoice = { id: string; label: string; answer: { option: string } | { text: string; question: string } };

const shortEnough = (text: string) => text.length <= LONGEST_COMMAND && text.split("\n").length <= MOST_LINES;

/** Letters that are not seen, that look like a space and are none, or that change the order in which the others are read. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/u;
/** Whether a text reads as what it is. A word that mixes Latin letters with their Cyrillic or Greek doubles does not. */
export function readsAsItIs(text: string): boolean {
  if (UNSEEN.test(text.replace(/[\n\t]/g, ""))) return false;
  return !text.split(/[^\p{L}\p{M}]+/u).some((word) => /\p{Script=Latin}/u.test(word) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(word));
}

/** The text a call shows, when that is all there is to it; null when anything about it would go unsaid. */
function wholeCall(ask: RowAsk): string | null {
  const known = WHOLE_ON_A_ROW.get(ask.toolName ?? "");
  const input = ask.input && typeof ask.input === "object" ? ask.input as Record<string, unknown> : null;
  if (!known || !input) return null;
  const given = Object.keys(input).filter((name) => ![undefined, null, false, ""].includes(input[name] as never) && !known.quiet.includes(name));
  // The field itself, never the words an agent put over the request in its place.
  const [name, ...more] = given;
  const text = name === undefined ? undefined : input[name];
  return !more.length && name !== undefined && known.shown.includes(name) && typeof text === "string" && text === askSubject(ask) ? text : null;
}

/** The answers a row can offer, or null where the request has to be opened to be read. */
export function askChoices(ask: RowAsk): AskChoice[] | null {
  if (!readsAsItIs(askTitle(ask))) return null;
  if (ask.kind === "questions") {
    const [question, ...more] = ask.questions ?? [];
    if (!question || more.length || question.multiSelect || isSecretQuestion(question)) return null;
    if (!shortEnough(question.question) || !question.options.length || question.options.length > MOST_CHOICES || question.options.some((option) => option.label.length > LONGEST_CHOICE || !!option.description?.trim() || !readsAsItIs(option.label))) return null;
    return question.options.map((option, index) => ({ id: String(index), label: option.label, answer: { question: question.question, text: option.label } }));
  }
  // A safety check's reason is part of what is allowed: the card says it, a row does not.
  if (ask.reason?.trim() || isSecretRequestAsk(ask) || !shortEnough(askTitle(ask))) return null;
  const subject = wholeCall(ask);
  if (!subject || !shortEnough(subject) || !readsAsItIs(subject)) return null;
  // Only the narrowest yes. "Always allow" is a standing rule, and is given where its words can be read.
  const allow = ask.options?.find((option) => option.kind === "allow_once");
  const deny = ask.options?.find((option) => option.kind === "deny");
  if (!allow || !deny) return null;
  return [{ id: "deny", label: "Deny", answer: { option: deny.id } }, { id: "allow", label: "Allow", answer: { option: allow.id } }];
}

/**
 * Cuts a long request to a few lines, but never one that is answered right beside it: whoever presses Allow has to see
 * all of what they allow, however narrow the card is. `askChoices` keeps such a request short.
 */
export const askClamp = (ask: RowAsk, clamp: string): string | null => (askChoices(ask) ? null : clamp);

/** What opening the session is for, where the row cannot answer. */
export function askOpens(ask: PendingAsk | null): string {
  if (!ask) return "Open";
  return ask.kind === "questions" ? "Answer" : "Review";
}

/** Hands an answer to the agent of a chat on this computer. Not for a button: `sendAnswer` keeps a request to one answer. */
export async function deliverHere({ sessionId, tabId, requestId }: { sessionId: string; tabId: string; requestId: string }, answer: AskChoice["answer"]): Promise<Delivered> {
  // The guard its card in the chat uses, so that card and another place cannot both send.
  if ("option" in answer) return respondPermissionOnce(sessionId, tabId, requestId, () => agent.respondPermission(sessionId, tabId, requestId, answer.option));
  await agent.answerQuestions(sessionId, tabId, requestId, { [answer.question]: answer.text });
  return "sent";
}

/** By which every place in the window finds what was answered to a request of a chat on this computer. */
export const openAskKey = ({ sessionId, tabId, ask }: OpenAsk): string => requestKey(sessionId, tabId, ask.requestId);

/** Sends one answer. "already_answered": one was given before, or it came too late, and this one was not used. "sending": another place is just answering. */
export const sendAnswer = (open: OpenAsk, choice: AskChoice): Promise<Delivered> =>
  giveAnswer(openAskKey(open), choice, () => deliverHere({ ...open, requestId: open.ask.requestId }, choice.answer), false, open.ask.seq);

/** The answers of an open request, on the row or card that shows it. An answer given in another place shows here too. */
export function AskAnswers({ open, onOpen, className }: { open: OpenAsk; onOpen: () => void; className?: string }) {
  const { ask } = open;
  const choices = askChoices(ask);
  const answered = useAnsweredTo(openAskKey(open), ask.seq);
  if (!choices) return <Button size="sm" variant="secondary" className={className} onClick={onOpen}>{askOpens(ask)}</Button>;
  // Sent, the row stays busy until the session itself says that it goes on: only then is it answered.
  const busy = busyWith(answered);
  const error = answered?.state === "failed" ? answered.why : null;
  const closed = answered?.state === "late" || answered?.state === "unknown";
  return (
    <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1" role="group" aria-label={ask.kind === "questions" ? "Answers" : "Permission"} title={error ?? undefined}>
      {error && <span role="alert" className="text-body text-destructive">Not sent. Try again, or open the session.</span>}
      {answered?.state === "late" && <span role="alert" className="text-body text-warning">{LATE_WORDS}</span>}
      {answered?.state === "unknown" && <span role="alert" className="text-body text-warning">{UNKNOWN_WORDS}</span>}
      {closed ? <Button size="sm" variant="secondary" onClick={onOpen}>Open</Button> : choices.map((choice, index) => (
        <Button key={choice.id} size="sm" variant={ask.kind === "questions" || index > 0 ? "secondary" : "ghost"} busy={busy === choice.id}
          disabled={busy !== null && busy !== choice.id} onClick={() => { if (busy === null) void sendAnswer(open, choice).catch(() => {}); }}>{choice.label}</Button>
      ))}
    </span>
  );
}
