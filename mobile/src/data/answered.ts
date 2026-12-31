/**
 * The answers that this phone gave, whichever place gave them: a card on the desk, a row of the list, the chat, a
 * notification's button. A request takes one answer. What was answered in one place is gone from the others at once,
 * and a second press sends nothing. Another device can still be first: then the computer refuses this answer itself.
 */
export interface AnsweredRequest { sessionId: string; tabId: string; requestId: string }
export type AnswerResult = { answered: true } | { answered: false; message: string };

/**
 * How long an answer is remembered. A list or a notice that was on its way when the answer arrived is held off by it.
 * Not longer: some agents count their requests, and after a restart begin again with a number that was answered before.
 */
export const REMEMBERED_FOR_MS = 60_000;

const answered = new Map<string, number>();
const underWay = new Set<string>();
const listeners = new Set<(request: AnsweredRequest) => void>();
const keyOf = ({ sessionId, tabId, requestId }: AnsweredRequest) => JSON.stringify([sessionId, tabId, requestId]);

export function wasAnswered(request: AnsweredRequest, now = Date.now()): boolean {
  const at = answered.get(keyOf(request));
  return at !== undefined && now - at < REMEMBERED_FOR_MS;
}

/** Hears of each answer that arrived. */
export function onAnswered(listener: (request: AnsweredRequest) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Keeps in mind that a request was answered, and tells the places that show it. */
export function noteAnswered(request: AnsweredRequest): void {
  if (wasAnswered(request)) return;
  const now = Date.now();
  for (const [old, at] of answered) if (now - at >= REMEMBERED_FOR_MS) answered.delete(old);
  answered.set(keyOf(request), now);
  for (const listener of [...listeners]) listener(request);
}

/** Sends one answer to one request, unless one is on its way or has just arrived. One that failed may be sent again. */
export async function answerOnce(request: AnsweredRequest, send: () => Promise<AnswerResult>): Promise<AnswerResult> {
  const key = keyOf(request);
  if (underWay.has(key)) return { answered: false, message: "Your answer is already on its way." };
  if (wasAnswered(request)) return { answered: false, message: "You already answered this." };
  underWay.add(key);
  try {
    const result = await send();
    if (result.answered) noteAnswered(request);
    return result;
  } finally {
    underWay.delete(key);
  }
}

export function resetAnsweredForTests(): void {
  answered.clear();
  underWay.clear();
}
