import { useEffect, useMemo, useState } from "react";
import { askDetail, askQuestion, isSecretQuestion, verbFor } from "@/components/chat/AskCards";
import { Button } from "@/components/ui/button";
import { loadTab, respondPermissionOnce, useTabLogEvents } from "@/lib/agentEvents";
import { agent, errorMessage } from "@/lib/api";
import { approvalFiles } from "@/lib/approvalDiff";
import { isCloudBrowserAsk } from "@/lib/cloudBrowser";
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
/** What a row can show whole: a command, an address, a search, a file to read. Anything else is more than one line says. */
const WHOLE_ON_A_ROW = new Set(["Bash", "shell", "shell_command", "exec_command", "functions.exec_command", "functions.shell_command", "WebFetch", "WebSearch", "Read", "Grep", "Glob"]);
const MOST_CHOICES = 4;
const LONGEST_CHOICE = 60;

export interface OpenAsk {
  sessionId: string;
  tabId: string;
  ask: PendingAsk;
}

export interface OpenWait {
  /** The oldest open request, answered on the row. */
  ask: OpenAsk | null;
  /** What the agent asks in its own terminal, such as whether to trust a folder. It is answered in the session. */
  terminal: string | null;
}

const NO_WAIT: OpenWait = { ask: null, terminal: null };

/** What a session waits for by its log: nothing while that is read, or when the log does not say. */
export function useOpenWait(session: Pick<SessionEntry, "id" | "tabs"> | null): OpenWait {
  const sessionId = session?.id ?? "";
  const tabId = session?.tabs.find((tab) => tab.status === "waiting")?.id ?? "";
  const { events } = useTabLogEvents(sessionId, tabId);
  useEffect(() => {
    // A log that cannot be read leaves the row with its summary and the way into the session.
    if (tabId) void loadTab(sessionId, tabId).catch(() => {});
  }, [sessionId, tabId]);
  return useMemo(() => {
    if (!tabId || !events.length) return NO_WAIT;
    const { pendingAsks: [ask], terminalPrompt } = buildTranscript(events, true);
    if (ask) return { ask: { sessionId, tabId, ask }, terminal: null };
    return terminalPrompt ? { ask: null, terminal: terminalPrompt.title?.trim() || "Asks something in its terminal" } : NO_WAIT;
  }, [events, sessionId, tabId]);
}

/** The oldest open request of a session that waits, or null when it has none to answer on a row. */
export const useOpenAsk = (session: Pick<SessionEntry, "id" | "tabs"> | null): OpenAsk | null => useOpenWait(session).ask;

/** The request in the words of its card: the question itself, or "Run a command?". */
export function askTitle(ask: PendingAsk): string {
  if (ask.kind === "questions") return ask.questions?.[0]?.question ?? "It has a question";
  if (ask.toolName === "ExitPlanMode") return "Is this plan right?";
  return askQuestion(verbFor(ask.toolName ?? "", approvalFiles(ask.toolName, ask.input)?.length));
}

/** What is allowed, whole, for a request that is shown whole on the row. */
export function askSubject(ask: PendingAsk): string | null {
  return ask.kind === "permission" && ask.toolName !== "ExitPlanMode" && !isCloudBrowserAsk(ask) && !isSecretRequestAsk(ask) ? askDetail(ask) : null;
}

export type AskChoice = { id: string; label: string; answer: { option: string } | { text: string; question: string } };

const shortEnough = (text: string) => text.length <= LONGEST_COMMAND && text.split("\n").length <= MOST_LINES;

/** Parts of a call that change what it does and are not in the text shown for it. */
const UNSHOWN = ["workdir", "cwd", "dangerouslyDisableSandbox", "sandbox_permissions"];

/** The answers a row can offer, or null where the request has to be opened to be read. */
export function askChoices(ask: PendingAsk): AskChoice[] | null {
  if (ask.kind === "questions") {
    const [question, ...more] = ask.questions ?? [];
    if (!question || more.length || question.multiSelect || isSecretQuestion(question)) return null;
    if (!shortEnough(question.question) || !question.options.length || question.options.length > MOST_CHOICES || question.options.some((option) => option.label.length > LONGEST_CHOICE)) return null;
    return question.options.map((option, index) => ({ id: String(index), label: option.label, answer: { question: question.question, text: option.label } }));
  }
  // A safety check's reason and a folder of its own are part of what is allowed: the card says them, a row does not.
  const input = ask.input && typeof ask.input === "object" ? ask.input as Record<string, unknown> : {};
  if (!WHOLE_ON_A_ROW.has(ask.toolName ?? "") || ask.reason?.trim() || UNSHOWN.some((field) => input[field]) || isSecretRequestAsk(ask)) return null;
  const subject = askSubject(ask);
  if (!subject || !shortEnough(subject)) return null;
  // A search in a folder of its own shows only what it looks for.
  if (input.path && input.path !== subject) return null;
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
export const askClamp = (ask: PendingAsk, clamp: string): string | null => (askChoices(ask) ? null : clamp);

/** What opening the session is for, where the row cannot answer. */
export function askOpens(ask: PendingAsk | null): string {
  if (!ask) return "Open";
  return ask.kind === "questions" ? "Answer" : "Review";
}

/** The answers of an open request, on the row or card that shows it. */
export function AskAnswers({ open, onOpen, className }: { open: OpenAsk; onOpen: () => void; className?: string }) {
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { sessionId, tabId, ask } = open;
  const choices = askChoices(ask);
  // The next request of the same session starts clean.
  useEffect(() => { setSending(null); setError(null); }, [ask.requestId]);
  if (!choices) return <Button size="sm" variant="secondary" className={className} onClick={onOpen}>{askOpens(ask)}</Button>;
  const send = (choice: AskChoice) => {
    if (sending) return;
    setSending(choice.id);
    setError(null);
    const { answer } = choice;
    const sent = "option" in answer
      ? respondPermissionOnce(sessionId, tabId, ask.requestId, () => agent.respondPermission(sessionId, tabId, ask.requestId, answer.option))
      : agent.answerQuestions(sessionId, tabId, ask.requestId, { [answer.question]: answer.text });
    // Sent, the row stays busy until the session itself says that it goes on: only then is it answered.
    Promise.resolve(sent).catch((cause: unknown) => { setSending(null); setError(errorMessage(cause)); });
  };
  return (
    <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1" role="group" aria-label={ask.kind === "questions" ? "Answers" : "Permission"} title={error ?? undefined}>
      {error && <span role="alert" className="text-xs text-destructive">Not sent. Try again, or open the session.</span>}
      {choices.map((choice, index) => (
        <Button key={choice.id} size="sm" variant={ask.kind === "questions" || index > 0 ? "secondary" : "ghost"} busy={sending === choice.id}
          disabled={sending !== null && sending !== choice.id} onClick={() => send(choice)}>{choice.label}</Button>
      ))}
    </span>
  );
}
