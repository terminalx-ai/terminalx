import { createContext, useContext, useSyncExternalStore } from "react";
import { errorMessage } from "@/lib/api";

/**
 * The answers this window gave to requests, whichever place gave them: a row on Home or in Overview, a notice, the
 * island, the chat or a bot. A request takes one answer, so a second press, another row for the same request and a page that was left and
 * opened again all find the first one here. Another window, the phone or the terminal can still be first; the
 * runtime that holds the request then refuses this answer, and it is told as too late, never sent a second time.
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

/** What a delivery came to. "sending": the chat's own card is just answering. */
export type Delivered = "sent" | "sending" | "already_answered";

/** What a place says about an answer that came too late. */
export const LATE_WORDS = "Already closed. Your answer came too late and was not used.";
export const UNKNOWN_WORDS = "Not known whether your answer arrived. Open it to see.";

/** Enough for a day of answers; the oldest are long settled. */
const KEPT = 200;
/**
 * How long an answer that is settled is remembered. By then its session has gone on. An agent that started again may
 * count its requests from the beginning, and a new request must not look answered; the phone forgets after as long.
 */
export const REMEMBERED_MS = 60_000;
let answers: ReadonlyMap<string, Answered> = new Map();
/** The transcript seq for each recorded answer, when known; a newer seq supersedes an earlier answer even when a restarted provider reuses a request id. */
const answerSeqs = new Map<string, number>();
const listeners = new Set<() => void>();
export const subscribeAnswers = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

function note(key: string, answered: Answered | null, seq?: number) {
  const next = new Map(answers);
  next.delete(key);
  if (answered) {
    next.set(key, answered);
    if (seq !== undefined) answerSeqs.set(key, seq);
    else answerSeqs.delete(key);
  } else {
    answerSeqs.delete(key);
  }
  while (next.size > KEPT) {
    const oldest = next.keys().next().value as string;
    next.delete(oldest);
    answerSeqs.delete(oldest);
  }
  answers = next;
  for (const listener of [...listeners]) listener();
  if (answered?.state === "sent" || answered?.state === "late") setTimeout(() => { if (answers.get(key) === answered) note(key, null); }, REMEMBERED_MS);
}

function isSuperseded(key: string, seq?: number): boolean {
  if (seq === undefined) return false;
  const prevSeq = answerSeqs.get(key);
  return prevSeq !== undefined && seq > prevSeq;
}

/** Forget an earlier answer (including `"unknown"`) when a restarted provider reuses its request id at a newer transcript `seq`. */
export function clearSupersededAnswer(key: string | null, seq?: number) {
  if (key !== null && answers.has(key) && isSuperseded(key, seq)) note(key, null);
}

/** Request ids are the agent's own, so two sessions could share one. `session`: its id, or its key where it is not on this computer. */
export const requestKey = (session: string, tabId: string, requestId: string): string => `${session} ${tabId} ${requestId}`;

export const botRequestKey = (bot: string, number: number, question: string) => `bot ${bot}#${number} ${question}`;

/** The key includes the machine or workspace. Two computers can use the same session id. */
export const AnswerTab = createContext<{ prefix: string; queuedPermissions: boolean } | null>(null);

export function useCardAnswer(requestId: string, permission = false, seq?: number) {
  const tab = useContext(AnswerTab);
  return useAnswerState(tab === null ? null : tab.prefix + requestId, permission && tab?.queuedPermissions, seq);
}

export function useAnswerState(key: string | null, queued = false, seq?: number) {
  const answer = useAnsweredTo(key, seq);
  const reason = answer?.state === "unknown" ? UNKNOWN_WORDS : answer?.state === "late" ? LATE_WORDS : null;
  // OpenCode acknowledges enqueueing. While its card is still open the runtime guards delivery and allows a retry after failure.
  return { busy: queued && answer?.state === "sent" ? null : busyWith(answer), reason, error: reason ?? (answer?.state === "failed" ? answer.why : null) };
}

export const answeredTo = (key: string | null, seq?: number): Answered | null => (key === null || isSuperseded(key, seq) ? null : answers.get(key) ?? null);

export function useAnsweredTo(key: string | null, seq?: number): Answered | null {
  const read = () => answeredTo(key, seq);
  return useSyncExternalStore(subscribeAnswers, read, read);
}

/** The choice a request is busy with: one that is on its way, or arrived while its session has not gone on yet. */
export const busyWith = (answered: Answered | null): string | null => (answered?.state === "sending" || answered?.state === "sent" ? answered.choice : null);

/** The runtimes' own words for a request that somebody else answered, or that ended before the answer came. */
const TOO_LATE = /no longer open|stopped waiting for that|request lapsed|already answered|no longer waits|no longer asks this/i;

/** A machine that restarted while it took the answer cannot say what became of it. */
const UNKNOWN = /cannot say whether/i;

/**
 * Sends one answer to one request, unless one is on its way or arrived already. `again`: the first one is known not to
 * have arrived, though it left here. Throws where it could not be sent, or where that cannot be known.
 */
export async function giveAnswer(key: string, choice: { id: string; label: string }, deliver: () => Promise<Delivered>, again = false, seq?: number): Promise<Delivered> {
  const before = isSuperseded(key, seq) ? undefined : answers.get(key)?.state;
  if (before === "sending") return "sending";
  if (before === "unknown" || (!again && (before === "sent" || before === "late"))) return "already_answered";
  note(key, { state: "sending", choice: choice.id }, seq);
  try {
    const outcome = await deliver();
    // The chat's own card is just answering it: what that says decides, and nothing was sent from here.
    note(key, outcome === "sending" ? null : outcome === "already_answered" ? { state: "late" } : { state: "sent", choice: choice.id, label: choice.label }, seq);
    return outcome;
  } catch (cause) {
    const why = errorMessage(cause);
    if (TOO_LATE.test(why)) { note(key, { state: "late" }, seq); return "already_answered"; }
    note(key, UNKNOWN.test(why) ? { state: "unknown" } : { state: "failed", why }, seq);
    throw cause;
  }
}

/** For tests. */
export function resetRequestAnswers() {
  answers = new Map();
  answerSeqs.clear();
  listeners.clear();
}
