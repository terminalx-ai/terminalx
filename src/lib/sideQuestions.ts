/**
 * Ephemeral side-question threads inheriting a bounded snapshot of session context (PRO-611).
 *
 * Side-chat fork-point and ephemeral isolation concepts adapted from Orca's
 * side-chat workflow (MIT License) for TerminalX.
 *
 * Side questions run independently in memory without mutating the main transcript,
 * polluting session history, or interrupting an active agent turn. Answers can
 * optionally be inserted back into the main composer draft.
 */
import { useCallback, useSyncExternalStore } from "react";
import type { Turn } from "@/lib/transcript";

export const DEFAULT_SNAPSHOT_MAX_TURNS = 6;
export const DEFAULT_SNAPSHOT_MAX_CHARS = 4_000;
export const DEFAULT_SNAPSHOT_MAX_ENTRY_CHARS = 1_200;

export interface SideQuestionSnapshotTurn {
  role: "user" | "assistant";
  text: string;
  turnSeq: number;
}

export interface SideQuestionContextSnapshot {
  sessionId: string;
  turns: readonly SideQuestionSnapshotTurn[];
  sourceTurnCount: number;
  includedTurnCount: number;
  totalChars: number;
  truncated: boolean;
  capturedAt: string;
}

export interface SideQuestionMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
}

export interface SideQuestionThread {
  id: string;
  sessionId: string;
  snapshot: SideQuestionContextSnapshot;
  messages: readonly SideQuestionMessage[];
  status: "idle" | "thinking" | "error";
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SnapshotOptions {
  maxTurns?: number;
  maxChars?: number;
  maxEntryChars?: number;
  capturedAt?: string;
  fresh?: boolean;
}

export type SideQuestionResponder = (input: {
  question: string;
  prompt: string;
  snapshot: SideQuestionContextSnapshot;
  thread: SideQuestionThread;
}) => Promise<string>;

const threadsBySession = new Map<string, SideQuestionThread>();
const activeAskGeneration = new Map<string, number>();
const listeners = new Set<() => void>();
let idCounter = 0;

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function nextId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${++idCounter}`;
}

function clipText(text: string, maxChars: number): { text: string; clipped: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return { text: trimmed, clipped: false };
  if (maxChars <= 1) return { text: "…", clipped: true };
  return { text: `${trimmed.slice(0, maxChars - 1).trimEnd()}…`, clipped: true };
}

/** Extract clean readable assistant text from a transcript `Turn`, skipping raw tool logs. */
export function extractTurnAssistantText(turn: Turn): string {
  if (turn.finalText && turn.finalText.trim()) {
    return turn.finalText.trim();
  }
  const parts: string[] = [];
  for (const item of turn.work) {
    if (item.kind === "text" && item.text.trim()) {
      parts.push(item.text.trim());
    }
  }
  return parts.join("\n\n").trim();
}

/**
 * Capture a bounded, read-only context snapshot from the current session's `Turn[]`.
 * Keeps the most recent turns within `maxTurns` and `maxChars` so side questions
 * stay fast, cheap, and isolated from noisy tool dumps.
 */
export function buildContextSnapshot(
  sessionId: string,
  turns: readonly Turn[],
  options: SnapshotOptions = {},
): SideQuestionContextSnapshot {
  const maxTurns = Math.max(0, options.maxTurns ?? DEFAULT_SNAPSHOT_MAX_TURNS);
  const maxChars = Math.max(0, options.maxChars ?? DEFAULT_SNAPSHOT_MAX_CHARS);
  const maxEntryChars = Math.max(32, options.maxEntryChars ?? DEFAULT_SNAPSHOT_MAX_ENTRY_CHARS);
  const capturedAt = options.capturedAt ?? new Date().toISOString();

  // Only take turns that actually carry user or assistant text.
  const turnEntries: { turnSeq: number; entries: SideQuestionSnapshotTurn[]; clipped: boolean }[] = [];
  for (const turn of turns) {
    const entries: SideQuestionSnapshotTurn[] = [];
    let clipped = false;
    const promptText = turn.prompt?.text?.trim();
    if (promptText) {
      const bounded = clipText(promptText, maxEntryChars);
      clipped = clipped || bounded.clipped;
      entries.push({ role: "user", text: bounded.text, turnSeq: turn.seq });
    }
    const assistantText = extractTurnAssistantText(turn);
    if (assistantText) {
      const bounded = clipText(assistantText, maxEntryChars);
      clipped = clipped || bounded.clipped;
      entries.push({ role: "assistant", text: bounded.text, turnSeq: turn.seq });
    }
    if (entries.length > 0) {
      turnEntries.push({ turnSeq: turn.seq, entries, clipped });
    }
  }

  const sourceTurnCount = turnEntries.length;
  let truncated = false;
  const recentTurns =
    maxTurns < turnEntries.length
      ? ((truncated = true), turnEntries.slice(turnEntries.length - maxTurns))
      : turnEntries;

  // Walk newest-to-oldest to stay within `maxChars`, prioritizing the freshest context.
  const selectedTurns: { entries: SideQuestionSnapshotTurn[]; clipped: boolean }[] = [];
  let usedChars = 0;
  for (let i = recentTurns.length - 1; i >= 0; i--) {
    const candidate = recentTurns[i];
    const candidateChars = candidate.entries.reduce((sum, entry) => sum + entry.text.length, 0);
    if (usedChars + candidateChars <= maxChars) {
      selectedTurns.unshift(candidate);
      usedChars += candidateChars;
      if (candidate.clipped) truncated = true;
      continue;
    }

    // If nothing has been included yet and we have remaining budget, include a clipped version of the newest turn.
    if (selectedTurns.length === 0 && maxChars > 0) {
      const remainingEntries: SideQuestionSnapshotTurn[] = [];
      let budget = maxChars;
      for (let j = candidate.entries.length - 1; j >= 0 && budget > 0; j--) {
        const entry = candidate.entries[j];
        const bounded = clipText(entry.text, budget);
        remainingEntries.unshift({ ...entry, text: bounded.text });
        budget -= bounded.text.length;
      }
      if (remainingEntries.length > 0) {
        usedChars = remainingEntries.reduce((sum, entry) => sum + entry.text.length, 0);
        selectedTurns.unshift({ entries: remainingEntries, clipped: true });
      }
    }
    truncated = true;
    break;
  }

  const flatEntries = selectedTurns.flatMap((t) => t.entries);
  return {
    sessionId,
    turns: Object.freeze(flatEntries),
    sourceTurnCount,
    includedTurnCount: selectedTurns.length,
    totalChars: usedChars,
    truncated,
    capturedAt,
  };
}

/**
 * Build a self-contained prompt combining the bounded context snapshot,
 * prior side-question Q&A, and the user's new question.
 */
export function buildSideQuestionPrompt(thread: SideQuestionThread, question: string): string {
  const lines: string[] = [
    "You are answering a quick ephemeral side question for the user.",
    "Do not modify files, run destructive actions, or assume control of the main task.",
    "Answer concisely and directly based on the inherited session snapshot below.",
  ];

  if (thread.snapshot.turns.length > 0) {
    lines.push("", "### Session Context Snapshot");
    for (const entry of thread.snapshot.turns) {
      const speaker = entry.role === "user" ? "User" : "Assistant";
      lines.push(`${speaker}: ${entry.text}`);
    }
    if (thread.snapshot.truncated) {
      lines.push("(Earlier session context omitted to stay within the side-question snapshot budget.)");
    }
  }

  if (thread.messages.length > 0) {
    lines.push("", "### Prior Side-Question Exchange");
    for (const msg of thread.messages) {
      lines.push(`${msg.role === "user" ? "User" : "Assistant"}: ${msg.text}`);
    }
  }

  lines.push("", "### Side Question", question.trim());
  return lines.join("\n");
}

/** Cleanly combine a side-question answer into an existing main composer draft. */
export function formatSideAnswerForDraft(answer: string, currentDraft: string): string {
  const cleanAnswer = answer.trim();
  if (!cleanAnswer) return currentDraft;
  if (!currentDraft.trim()) return cleanAnswer;
  const sep = currentDraft.endsWith("\n") ? "\n" : "\n\n";
  return `${currentDraft}${sep}${cleanAnswer}`;
}

/** Read the active ephemeral side-question thread for a session, or `null`. */
export function getSideQuestionThread(sessionId: string): SideQuestionThread | null {
  return threadsBySession.get(sessionId) ?? null;
}

/**
 * Open or reuse an ephemeral side-question thread for `sessionId`.
 * Pass `options.fresh = true` to fork a fresh thread with a new context snapshot.
 */
export function openSideQuestionThread(
  sessionId: string,
  turns: readonly Turn[] = [],
  options: SnapshotOptions = {},
): SideQuestionThread {
  const existing = threadsBySession.get(sessionId);
  if (existing && !options.fresh) return existing;
  const now = options.capturedAt ?? new Date().toISOString();
  const thread: SideQuestionThread = {
    id: nextId("sq-thread"),
    sessionId,
    snapshot: buildContextSnapshot(sessionId, turns, options),
    messages: Object.freeze([]),
    status: "idle",
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  threadsBySession.set(sessionId, thread);
  notify();
  return thread;
}

/** Refresh the bounded context snapshot on an existing (or newly opened) side-question thread. */
export function refreshSideQuestionSnapshot(
  sessionId: string,
  turns: readonly Turn[],
  options: SnapshotOptions = {},
): SideQuestionThread {
  const existing = threadsBySession.get(sessionId);
  const snapshot = buildContextSnapshot(sessionId, turns, options);
  const now = options.capturedAt ?? new Date().toISOString();
  const next: SideQuestionThread = existing
    ? { ...existing, snapshot, updatedAt: now }
    : {
        id: nextId("sq-thread"),
        sessionId,
        snapshot,
        messages: Object.freeze([]),
        status: "idle",
        error: null,
        createdAt: now,
        updatedAt: now,
      };
  threadsBySession.set(sessionId, next);
  notify();
  return next;
}

/**
 * Ask a question in the session's ephemeral side-question thread without touching
 * or interrupting the main agent turn.
 */
export async function askSideQuestion(
  sessionId: string,
  question: string,
  responder: SideQuestionResponder,
  turns: readonly Turn[] = [],
  options: SnapshotOptions = {},
): Promise<SideQuestionMessage | null> {
  const trimmed = question.trim();
  if (!trimmed) return null;

  const base = openSideQuestionThread(sessionId, turns, options);
  const prompt = buildSideQuestionPrompt(base, trimmed);
  const now = new Date().toISOString();
  const userMessage: SideQuestionMessage = {
    id: nextId("sq-msg"),
    role: "user",
    text: trimmed,
    createdAt: now,
  };

  const askGen = (activeAskGeneration.get(sessionId) ?? 0) + 1;
  activeAskGeneration.set(sessionId, askGen);

  const pendingThread: SideQuestionThread = {
    ...base,
    messages: Object.freeze([...base.messages, userMessage]),
    status: "thinking",
    error: null,
    updatedAt: now,
  };
  threadsBySession.set(sessionId, pendingThread);
  notify();

  try {
    const answerText = (
      await responder({
        question: trimmed,
        prompt,
        snapshot: pendingThread.snapshot,
        thread: pendingThread,
      })
    ).trim();

    // If the request was cancelled or the thread was cleared/replaced while waiting, ignore the stale reply cleanly.
    if (activeAskGeneration.get(sessionId) !== askGen) return null;
    const latest = threadsBySession.get(sessionId);
    if (!latest || latest.id !== pendingThread.id) return null;

    const replyNow = new Date().toISOString();
    const assistantMessage: SideQuestionMessage = {
      id: nextId("sq-msg"),
      role: "assistant",
      text: answerText || "(No response returned)",
      createdAt: replyNow,
    };
    const completedThread: SideQuestionThread = {
      ...latest,
      messages: Object.freeze([...latest.messages, assistantMessage]),
      status: "idle",
      error: null,
      updatedAt: replyNow,
    };
    threadsBySession.set(sessionId, completedThread);
    notify();
    return assistantMessage;
  } catch (err) {
    if (activeAskGeneration.get(sessionId) !== askGen) return null;
    const latest = threadsBySession.get(sessionId);
    if (!latest || latest.id !== pendingThread.id) return null;
    const message = err instanceof Error ? err.message : String(err);
    threadsBySession.set(sessionId, {
      ...latest,
      status: "error",
      error: message || "Side question failed",
      updatedAt: new Date().toISOString(),
    });
    notify();
    return null;
  }
}

/** Cancel any in-flight side question for `sessionId` and return the thread to idle. */
export function cancelSideQuestionThread(sessionId: string): void {
  activeAskGeneration.set(sessionId, (activeAskGeneration.get(sessionId) ?? 0) + 1);
  const existing = threadsBySession.get(sessionId);
  if (!existing || existing.status !== "thinking") return;
  threadsBySession.set(sessionId, {
    ...existing,
    status: "idle",
    error: null,
    updatedAt: new Date().toISOString(),
  });
  notify();
}

/** Discard the ephemeral side-question thread for a session. */
export function clearSideQuestionThread(sessionId: string): void {
  activeAskGeneration.set(sessionId, (activeAskGeneration.get(sessionId) ?? 0) + 1);
  if (!threadsBySession.has(sessionId)) return;
  threadsBySession.delete(sessionId);
  notify();
}

export function subscribeSideQuestions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSideQuestionThread(sessionId: string): SideQuestionThread | null {
  const getSnapshot = useCallback(() => getSideQuestionThread(sessionId), [sessionId]);
  return useSyncExternalStore(subscribeSideQuestions, getSnapshot, () => null);
}

/** Reset all ephemeral side-question state between unit tests. */
export function resetSideQuestionsForTest(): void {
  threadsBySession.clear();
  activeAskGeneration.clear();
  idCounter = 0;
  notify();
}

let registeredResponder: SideQuestionResponder | null = null;

/** Register an optional host/AI responder for side questions (cleared when passed `null`). */
export function registerSideQuestionResponder(responder: SideQuestionResponder | null): void {
  registeredResponder = responder;
}

/**
 * Default responder for the Right Panel Side Question tab.
 * Delegates to a registered host responder when configured; otherwise answers
 * transparently from the captured bounded session context snapshot so users can
 * inspect matching context and insert it into the composer draft.
 */
export const defaultSideQuestionResponder: SideQuestionResponder = async (input) => {
  if (registeredResponder) {
    const answer = (await registeredResponder(input)).trim();
    if (answer) return answer;
  }

  const { question, snapshot } = input;

  const terms = question
    .toLowerCase()
    .split(/[^a-z0-9_./-]+/i)
    .filter((t) => t.length >= 3);

  if (snapshot.turns.length === 0) {
    return `No session turns captured yet for "${question}". Use "Insert into chat" to send this directly to the active agent.`;
  }

  const scored = snapshot.turns
    .map((entry, idx) => {
      const lower = entry.text.toLowerCase();
      const hits = terms.reduce((sum, term) => sum + (lower.includes(term) ? 1 : 0), 0);
      return { entry, hits, idx };
    })
    .filter((item) => item.hits > 0)
    .sort((a, b) => b.hits - a.hits || b.idx - a.idx)
    .slice(0, 2);

  const chosen = scored.length > 0 ? scored.map((item) => item.entry) : snapshot.turns.slice(-2);
  const header =
    scored.length > 0
      ? `From session snapshot (${snapshot.includedTurnCount} ${snapshot.includedTurnCount === 1 ? "turn" : "turns"}):`
      : `Latest session context (${snapshot.includedTurnCount} ${snapshot.includedTurnCount === 1 ? "turn" : "turns"}):`;

  const lines = chosen.map((entry) => {
    const speaker = entry.role === "user" ? "You" : "Agent";
    const snippet = entry.text.length > 260 ? `${entry.text.slice(0, 259).trimEnd()}…` : entry.text;
    return `• ${speaker}: ${snippet}`;
  });

  return `${header}\n${lines.join("\n")}`;
};
