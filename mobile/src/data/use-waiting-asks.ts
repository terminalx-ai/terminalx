import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildTranscript, questionAnswers, type PendingAsk } from "@terminalx/portable/transcript";
import type { HostApi } from "./host-api";
import type { ChatRow } from "./session-list";

/** How many waiting sessions the list reads the question of. More than this and the person opens them one by one. */
export const WAITING_READS = 4;

export interface WaitingAsk {
  ask: PendingAsk;
  tabId: string;
  /** Whether this phone may answer it in the list: it can drive the computer, which takes such an answer. */
  answerable: boolean;
}

/** One question with a few answers to choose one from: short enough to answer in a list. */
export function quickAnswers(ask: PendingAsk): { label: string; answers: Record<string, string> }[] {
  const questions = ask.kind === "questions" ? ask.questions ?? [] : [];
  const question = questions[0];
  if (!question || questions.length > 1 || question.multiSelect || question.secret || !question.options.length || question.options.length > 3) return [];
  return question.options.map((option, index) => ({ label: option.label.replace(/\s*\(recommended\)\s*$/i, ""), answers: questionAnswers(questions, { 0: [index] }, {}) }));
}

const readKey = (hostId: string, row: ChatRow) => `${hostId}:${row.session.id}:${row.tabId}:${row.status.status.id}:${row.time}`;

/**
 * What the sessions that wait on the person are asking, so the list can take the answer in place. The list itself
 * only says that a session waits; its question is in its conversation, whose newest page is read for the first few.
 * Reading it marks nothing as read. A session whose question cannot be read is a row that opens, as before.
 */
export function useWaitingAsks({ api, hostId, connected, rows, onAnswered }: {
  api: HostApi;
  hostId: string | null;
  connected: boolean;
  rows: readonly ChatRow[];
  onAnswered?(): void;
}) {
  const [read, setRead] = useState<Record<string, WaitingAsk | null>>({});
  const [answering, setAnswering] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // In flight as a ref too: a second tap lands before the first one's render.
  const busy = useRef(false);
  const inFlight = useRef(new Set<string>());
  // For the page's whole life, not for one pass of the effect: one answer arriving must not drop the others.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const wanted = useMemo(() => hostId ? rows.filter((row) => row.needsYou && !row.archived && row.tabId).slice(0, WAITING_READS) : [], [hostId, rows]);

  useEffect(() => {
    if (!connected || !hostId || typeof api?.tail !== "function") return;
    for (const row of wanted) {
      const key = readKey(hostId, row);
      if (key in read || inFlight.current.has(key)) continue;
      inFlight.current.add(key);
      void Promise.all([
        api.tail(row.session.id, row.tabId),
        typeof api.canDrive === "function" ? api.canDrive().catch(() => false) : false,
        typeof api.features === "function" ? api.features().catch(() => null) : null,
      ]).then(([page, drives, features]) => {
        const ask = buildTranscript(page.events, true).pendingAsks[0];
        const takes = ask?.kind === "permission" || features?.questions === 1;
        return ask ? { ask, tabId: row.tabId, answerable: drives === true && takes } : null;
      }).catch(() => null).then((found) => {
        inFlight.current.delete(key);
        if (mounted.current) setRead((current) => ({ ...current, [key]: found }));
      });
    }
  }, [api, connected, hostId, read, wanted]);

  const askOf = useCallback((row: ChatRow): WaitingAsk | null => (hostId ? read[readKey(hostId, row)] ?? null : null), [hostId, read]);

  const settle = useCallback(async (row: ChatRow, work: () => Promise<{ answered: true } | { answered: false; message: string }>) => {
    if (busy.current || !hostId) return;
    busy.current = true;
    const key = readKey(hostId, row);
    setAnswering(row.key);
    setErrors(({ [row.key]: _gone, ...rest }) => rest);
    try {
      const result = await work();
      if (result.answered) {
        // Answered: the row stops asking at once, and the list says the rest when the computer has.
        setRead((current) => ({ ...current, [key]: null }));
        onAnswered?.();
      } else setErrors((current) => ({ ...current, [row.key]: result.message }));
    } catch (cause) {
      setErrors((current) => ({ ...current, [row.key]: cause instanceof Error ? cause.message : String(cause) }));
    } finally {
      busy.current = false;
      setAnswering(null);
    }
  }, [hostId, onAnswered]);

  const respond = useCallback((row: ChatRow, optionId: string) => {
    const waiting = askOf(row);
    if (waiting) void settle(row, () => api.respondPermission(row.session.id, waiting.tabId, waiting.ask.requestId, optionId));
  }, [api, askOf, settle]);
  const answer = useCallback((row: ChatRow, answers: Record<string, string>) => {
    const waiting = askOf(row);
    if (waiting) void settle(row, () => api.answerQuestions(row.session.id, waiting.tabId, waiting.ask.requestId, answers));
  }, [api, askOf, settle]);

  return { askOf, answering, errors, respond, answer };
}
