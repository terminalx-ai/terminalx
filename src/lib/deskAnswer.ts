import { useSyncExternalStore } from "react";
import type { AskChoice } from "@/components/dashboard/askInPlace";
import { respondPermissionOnce } from "@/lib/agentEvents";
import { agent, errorMessage } from "@/lib/api";
import { answerBotItem, refreshNeedsYou } from "@/lib/botItems";
import { answerRemote, type RemoteSession } from "@/lib/remoteWaits";

/**
 * Answers given on the front desk. A request takes one answer: a second press, another row for the same request and a
 * page that was left and opened again all find the first one here. Another window, the phone or the chat itself can
 * still be first; the runtime that holds the request then refuses this answer, and it is told as too late, never sent
 * a second time.
 */

export type Answered =
  | { state: "sending"; choice: string }
  /** It arrived. The row waits for its session to say that it goes on. */
  | { state: "sent"; choice: string; label: string }
  /** Somebody else was first, or the agent stopped waiting: this answer was not used. */
  | { state: "late" }
  /** It left here, and nobody can say whether it arrived: no second one is offered. */
  | { state: "unknown" }
  | { state: "failed"; why: string };

/** Where an answer goes: the agent of a chat here, one on another computer or in a VM, or a bot's question. */
export type AnswerTo =
  | { at: "here"; sessionId: string; tabId: string; requestId: string }
  | { at: "remote"; session: RemoteSession; tabId: string; requestId: string }
  | { at: "bot"; botId: string; number: number; requestId: string };

/** Enough for a day of answers; the oldest are long settled. */
const KEPT = 200;
let answers: ReadonlyMap<string, Answered> = new Map();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

function note(key: string, answered: Answered | null) {
  const next = new Map(answers);
  next.delete(key);
  if (answered) next.set(key, answered);
  while (next.size > KEPT) next.delete(next.keys().next().value as string);
  answers = next;
  for (const listener of [...listeners]) listener();
}

/** Request ids are the agent's own, so two sessions could share one. */
export function answerKey(to: AnswerTo): string {
  return to.at === "bot" ? `bot ${to.botId}#${to.number} ${to.requestId}` : `${to.at === "here" ? to.sessionId : to.session.key} ${to.tabId} ${to.requestId}`;
}

export function useAnswered(to: AnswerTo | null): Answered | null {
  const read = () => (to ? answers.get(answerKey(to)) ?? null : null);
  return useSyncExternalStore(subscribe, read, read);
}

/** The runtimes' own words for a request that somebody else answered, or that ended before the answer came. */
const TOO_LATE = /no longer open|stopped waiting for that|request lapsed|already answered|no longer waits|no longer asks this/i;

/** A machine that restarted while it took the answer cannot say what became of it. */
const UNKNOWN = /cannot say whether/i;

type Outcome = "sent" | "sending" | "already_answered";

async function deliver(to: AnswerTo, choice: AskChoice): Promise<Outcome> {
  const { answer } = choice;
  if (to.at === "bot") {
    if (!("text" in answer)) throw new Error("A bot's question is answered with one of its answers.");
    await answerBotItem(to.botId, to.number, { answer: Number(choice.id) }, to.requestId);
    return "sent";
  }
  const { tabId, requestId } = to;
  if (to.at === "remote") {
    let given: Outcome = "sent";
    const guarded = await once(to.session.sessionId, tabId, requestId, "option" in answer, async () => {
      const became = await answerRemote(to.session, tabId, requestId, "option" in answer ? answer : { answers: { [answer.question]: answer.text } });
      given = became === "earlier" ? "already_answered" : became;
    });
    return guarded === "sent" ? given : guarded;
  }
  return once(to.sessionId, tabId, requestId, "option" in answer, () => ("option" in answer
    ? agent.respondPermission(to.sessionId, tabId, requestId, answer.option)
    : agent.answerQuestions(to.sessionId, tabId, requestId, { [answer.question]: answer.text })));
}

/** A permission goes through the guard its card in the chat uses, so that card and this row cannot both send. */
const once = (sessionId: string, tabId: string, requestId: string, permission: boolean, send: () => Promise<void>): Promise<Outcome> =>
  (permission ? respondPermissionOnce(sessionId, tabId, requestId, send) : send().then(() => "sent" as const));

/**
 * Sends one answer to one request. False when one is on its way or arrived already, and nothing was sent. `again`: the
 * first one is known not to have arrived, though it left here.
 */
export async function answerOnce(to: AnswerTo, choice: AskChoice, again = false): Promise<boolean> {
  const key = answerKey(to);
  const before = answers.get(key)?.state;
  if (before === "sending" || before === "unknown" || (!again && (before === "sent" || before === "late"))) return false;
  note(key, { state: "sending", choice: choice.id });
  try {
    const outcome = await deliver(to, choice);
    // The chat's own card is just answering it: what that says decides, and nothing was sent from here.
    if (outcome === "sending") { note(key, null); return false; }
    note(key, outcome === "already_answered" ? { state: "late" } : { state: "sent", choice: choice.id, label: choice.label });
    // A bot's question is also in the bots' own list, which hears of a session's answer only by reading again.
    refreshNeedsYou();
    return outcome !== "already_answered";
  } catch (cause) {
    const why = errorMessage(cause);
    note(key, UNKNOWN.test(why) ? { state: "unknown" } : TOO_LATE.test(why) ? { state: "late" } : { state: "failed", why });
    return false;
  }
}

/** For tests. */
export function resetDeskAnswers() {
  answers = new Map();
  listeners.clear();
}
