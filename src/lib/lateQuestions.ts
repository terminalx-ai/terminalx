/**
 * The questions the person put away with Skip after the agent had gone on without an answer. Nothing in the transcript
 * says so, since Skip sends nothing, so it is kept here: else the card is back each time the chat is opened. On this
 * device only. `mobile/src/data/late-questions.ts` does the same on the phone.
 */
const KEY = "raccoon.lateQuestionsPutAway";
/** Kept for this many questions at most; the ones put away longest ago go first. */
const KEEP = 200;

/** Agents number their requests, so one is only known together with its tab. */
export const lateQuestionKey = (tabId: string, requestId: string) => `${tabId}:${requestId}`;

function read(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : [];
  } catch {
    return [];
  }
}

export function isLateQuestionPutAway(key: string): boolean {
  return read().includes(key);
}

export function putLateQuestionAway(key: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify([...read().filter((other) => other !== key), key].slice(-KEEP)));
  } catch { /* Storage may be unavailable: the card shows again the next time the chat is opened. */ }
}
