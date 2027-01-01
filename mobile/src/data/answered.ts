/**
 * The answers that this phone gave, whichever place gave them: a card on the desk, a row of the list, the chat, a
 * notification's button. A request takes one answer. What was answered in one place is gone from the others at once,
 * and a second press sends nothing. Another device can still be first: then the computer refuses this answer itself.
 */
export interface AnsweredRequest { hostId?: string; sessionId: string; tabId: string; requestId: string; seq?: number }
export type AnswerResult = { answered: true } | { answered: false; message: string };

/**
 * How long an answer is remembered. A list or a notice that was on its way when the answer arrived is held off by it.
 * Not longer: some agents count their requests, and after a restart begin again with a number that was answered before.
 */
export const REMEMBERED_FOR_MS = 60_000;

const answered = new Map<string, { at: number; seq?: number }>();
const underWay = new Set<string>();
const changes = new Set<() => void>();
export function subscribeSending(listener: () => void) {
  changes.add(listener);
  return () => { changes.delete(listener); };
}
export const sendingAnswer = (request: AnsweredRequest) => underWay.has(keyOf(request));
const listeners = new Set<(request: AnsweredRequest) => void>();
const keyOf = ({ hostId, sessionId, tabId, requestId }: AnsweredRequest) => JSON.stringify([hostId, sessionId, tabId, requestId]);

export function wasAnswered(request: AnsweredRequest, now = Date.now()): boolean {
  const key = keyOf(request);
  const entry = answered.get(key);
  if (!entry) return false;
  if (request.seq !== undefined && entry.seq !== undefined && request.seq > entry.seq) {
    answered.delete(key);
    return false;
  }
  return now - entry.at < REMEMBERED_FOR_MS;
}

/** A later transcript entry is a new question even when an agent has restarted its numbering. */
export function answeredInLog(request: AnsweredRequest, seq: number): boolean {
  return wasAnswered({ ...request, seq });
}

/** Hears of each answer that arrived. */
export function onAnswered(listener: (request: AnsweredRequest) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Keeps in mind that a request was answered, and tells the places that show it. */
export function noteAnswered(request: AnsweredRequest, seq = request.seq): void {
  const key = keyOf(request);
  const entry = answered.get(key);
  if (entry && wasAnswered({ ...request, seq })) {
    entry.seq ??= seq;
    return;
  }
  const now = Date.now();
  for (const [old, { at }] of answered) if (now - at >= REMEMBERED_FOR_MS) answered.delete(old);
  answered.set(key, { at: now, seq });
  for (const listener of [...listeners]) listener(request);
}

/** Sends one answer to one request, unless one is on its way or has just arrived. One that failed may be sent again. */
export async function answerOnce(request: AnsweredRequest, send: () => Promise<AnswerResult>): Promise<AnswerResult> {
  const key = keyOf(request);
  if (underWay.has(key)) return { answered: false, message: "Your answer is already on its way." };
  if (wasAnswered(request)) return { answered: false, message: "You already answered this." };
  underWay.add(key);
  try {
    for (const changed of changes) changed();
    const result = await send();
    if (result.answered) noteAnswered(request, request.seq);
    return result;
  } finally {
    underWay.delete(key);
    for (const changed of changes) changed();
  }
}

export function resetAnsweredForTests(): void {
  answered.clear();
  underWay.clear();
}
