import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildTranscript, questionAnswers, type PendingAsk } from "@terminalx/portable/transcript";
import { noteAnswered, onAnswered as onRequestAnswered, answeredInLog } from "./answered";
import type { HostApi } from "./host-api";
import type { ChatRow } from "./session-list";

/** How many waiting sessions the list reads the question of, unless told how many it shows, and how many it reads at once. */
export const WAITING_READS = 4;

const RETRY_FIRST_MS = 3_000;
const RETRY_MOST_MS = 60_000;

export interface WaitingAsk {
  ask: PendingAsk;
  tabId: string;
  /** Whether this phone may answer it in the list: it can drive the computer, which takes such an answer. */
  answerable: boolean;
}

/** One question with a few answers to choose one from: short enough to answer in a list. */
export interface QuickAnswer { label: string; /** What choosing it means, where the agent says so. */ description?: string; answers: Record<string, string> }
export function quickAnswers(ask: PendingAsk): QuickAnswer[] {
  const questions = ask.kind === "questions" ? ask.questions ?? [] : [];
  const question = questions[0];
  if (!question || questions.length > 1 || question.multiSelect || question.secret || !question.options.length || question.options.length > 3) return [];
  return question.options.map((option, index) => ({ label: option.label.replace(/\s*\(recommended\)\s*$/i, ""), ...(option.description?.trim() ? { description: option.description.trim() } : {}), answers: questionAnswers(questions, { 0: [index] }, {}) }));
}

/** The computer a row is on, where the list holds more than one computer's. */
export interface AskPlace { api: HostApi; hostId: string; connected: boolean }

const readKey = (hostId: string, row: ChatRow) => `${hostId}:${row.session.id}:${row.tabId}:${row.status.status.id}:${row.time}`;

/**
 * What the sessions that wait on the person are asking, so the list can take the answer in place. The list itself
 * only says that a session waits; its question is in its conversation, whose newest page is read for the first few.
 * Reading it marks nothing as read. A session whose question cannot be read is a row that opens, as before.
 */
export function useWaitingAsks({ api, hostId, connected, rows, most = WAITING_READS, placeOf, onAnswered }: {
  api: HostApi;
  hostId: string | null;
  connected: boolean;
  rows: readonly ChatRow[];
  /** How many of the rows are read: the ones on screen. */
  most?: number;
  /** Where a row is, when not every row is on the one computer above. Null: nowhere that can be asked now. */
  placeOf?(row: ChatRow): AskPlace | null;
  onAnswered?(row: ChatRow): void;
}) {
  const [read, setRead] = useState<Record<string, (WaitingAsk & { hostId: string; sessionId: string }) | null>>({});
  const [answering, setAnswering] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // In flight as a ref too: a second tap lands before the first one's render.
  const busy = useRef(false);
  const inFlight = useRef(new Set<string>());
  /** Reads that did not work: how often, and when each may be tried again. */
  const failed = useRef(new Map<string, { times: number; at: number }>());
  const [retry, setRetry] = useState(0);
  // For the page's whole life, not for one pass of the effect: one answer arriving must not drop the others.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // Answered anywhere on this phone, a notification included: the row stops asking at once, and is read again for whatever else its agent asks.
  useEffect(() => onRequestAnswered(({ hostId, sessionId, tabId, requestId }) => setRead((current) => {
    const rest = Object.entries(current).filter(([, waiting]) => waiting?.hostId !== hostId || waiting?.sessionId !== sessionId || waiting?.tabId !== tabId || waiting.ask.requestId !== requestId);
    return rest.length === Object.keys(current).length ? current : Object.fromEntries(rest);
  })), []);

  const whereIs = useCallback((row: ChatRow): AskPlace | null => (placeOf ? placeOf(row) : hostId ? { api, hostId, connected } : null), [api, connected, hostId, placeOf]);
  const wanted = useMemo(() => rows.filter((row) => row.needsYou && !row.archived && row.tabId).slice(0, most), [most, rows]);

  useEffect(() => {
    const places = wanted.flatMap((row) => { const place = whereIs(row); return place ? [{ row, ...place, key: readKey(place.hostId, row) }] : []; });
    // Connected again, what could not be read is read at once.
    for (const { key, connected: reached } of places) { const read = failed.current.get(key); if (!reached && read) read.at = 0; }
    const reachable = places.filter((place) => place.connected && typeof place.api?.tail === "function");
    for (const { row, api: from, key, hostId } of reachable) {
      // A question that was read without knowing whether this phone may answer it is asked about again.
      const before = failed.current.get(key);
      if ((key in read && !before) || inFlight.current.has(key) || (before && before.at > Date.now())) continue;
      // The rest follow as these arrive: each one that ends draws the list again.
      if (inFlight.current.size >= WAITING_READS) break;
      inFlight.current.add(key);
      void Promise.all([
        from.tail(row.session.id, row.tabId),
        typeof from.canDrive === "function" ? from.canDrive().catch(() => null) : false,
        typeof from.features === "function" ? from.features().catch(() => null) : ({} as { questions?: number }),
      ]).then(([page, drives, features]) => {
        const pending = buildTranscript(page.events, true).pendingAsks;
        const ask = pending.find(({ requestId, seq }) => !answeredInLog({ hostId, sessionId: row.session.id, tabId: row.tabId, requestId }, seq));
        const permission = ask?.kind === "permission";
        if (mounted.current) setRead((current) => ({ ...current, [key]: ask ? { ask, hostId, sessionId: row.session.id, tabId: row.tabId, answerable: drives === true && (permission || features?.questions === 1) } : null }));
        // A queued decision can still fail downstream. Re-read a still-waiting tab after the guard expires.
        return ask ? drives !== null && (permission || features !== null) : pending.length === 0;
      }).catch(() => false).then((known) => {
        // Not read is not "asks nothing": it is tried again, less and less often.
        inFlight.current.delete(key);
        const times = (failed.current.get(key)?.times ?? 0) + 1;
        if (known) failed.current.delete(key);
        else failed.current.set(key, { times, at: Date.now() + Math.min(RETRY_FIRST_MS * 2 ** (times - 1), RETRY_MOST_MS) });
        // Also for one that was read: a row that had to wait for its turn is read now.
        if (mounted.current) setRetry((count) => count + 1);
      });
    }
    // The next one due, whichever row it is for.
    const due = reachable.map(({ key }) => failed.current.get(key)?.at ?? 0).filter((at) => at > Date.now());
    if (!due.length) return;
    const timer = setTimeout(() => setRetry((count) => count + 1), Math.min(...due) - Date.now());
    return () => clearTimeout(timer);
  }, [read, retry, wanted, whereIs]);

  const askOf = useCallback((row: ChatRow): WaitingAsk | null => { const place = whereIs(row); return place ? read[readKey(place.hostId, row)] ?? null : null; }, [read, whereIs]);

  /** Whether the answer arrived. False also where none was sent, because another is under way. */
  const settle = useCallback(async (row: ChatRow, place: AskPlace, { ask, tabId }: WaitingAsk, work: () => Promise<{ answered: true } | { answered: false; message: string }>): Promise<boolean> => {
    if (busy.current) return false;
    busy.current = true;
    const key = readKey(place.hostId, row);
    setAnswering(row.key);
    setErrors(({ [row.key]: _gone, ...rest }) => rest);
    try {
      const result = await work();
      if (!result.answered) { setErrors((current) => ({ ...current, [row.key]: result.message })); return false; }
      noteAnswered({ hostId: place.hostId, sessionId: row.session.id, tabId, requestId: ask.requestId }, ask.seq);
      setRead(({ [key]: _answered, ...rest }) => rest);
      onAnswered?.(row);
      return true;
    } catch (cause) {
      setErrors((current) => ({ ...current, [row.key]: cause instanceof Error ? cause.message : String(cause) }));
      return false;
    } finally {
      busy.current = false;
      setAnswering(null);
    }
  }, [onAnswered]);

  const respond = useCallback((row: ChatRow, optionId: string): Promise<boolean> => {
    const waiting = askOf(row);
    const place = whereIs(row);
    return waiting && place ? settle(row, place, waiting, () => place.api.respondPermission(row.session.id, waiting.tabId, waiting.ask.requestId, optionId)) : Promise.resolve(false);
  }, [askOf, settle, whereIs]);
  const answer = useCallback((row: ChatRow, answers: Record<string, string>): Promise<boolean> => {
    const waiting = askOf(row);
    const place = whereIs(row);
    return waiting && place ? settle(row, place, waiting, () => place.api.answerQuestions(row.session.id, waiting.tabId, waiting.ask.requestId, answers)) : Promise.resolve(false);
  }, [askOf, settle, whereIs]);

  return { askOf, answering, errors, respond, answer };
}
