import { withoutAuthorBrief } from "@terminalx/portable/transcript";
import { useCallback, useSyncExternalStore } from "react";
import { getDraft, setDraft } from "./drafts";
import { requestRefusalNotice } from "./recovery";
import type { AgentEvent } from "@/types/events";

/** Connection generations govern attachment, not an unresolved mailbox enqueue. */
export function composerSendScope(backend: { kind: string; key: string; logSessionId: string }, tabId: string): string {
  // Keep the full key (including cloud organization/workspace), backend kind,
  // destination session and tab. Never reduce ownership to just a tab ID.
  return JSON.stringify([backend.kind, backend.key, backend.logSessionId, tabId]);
}

/**
 * A message on its way (#727). The composer hands it to the chat as soon as
 * Send is pressed, where it is drawn as sending until the runtime has it.
 */
export interface SendingMessage {
  text: string;
  /** Thumbnails of the images it carries. */
  images: { url: string; name?: string }[];
  /** The other files it carries (PRO-290), by name, for the chips on the message drawn as sending. Absent when there are none. */
  files?: { name: string }[];
  /** When Send was pressed, by this window's clock (milliseconds since the epoch). */
  pressedAt: number;
  /** The tab's newest event when Send was pressed: the message's own comes after it. */
  afterSeq: number;
}

// UI ownership only, not a delivery receipt or a transport retry token. The
// draft is not the send's: the composer clears it on Send and a failure puts
// the message back into whatever it holds then (`withReturned`).
export interface ComposerSend {
  /** What is being sent, for the chat to draw meanwhile. */
  message: SendingMessage | null;
  /** The tab's newest seq when Send was pressed, kept even when `message` is null (e.g. queued follow-ups). */
  afterSeq?: number;
  superseded?: boolean;
  /** The person cancelled it while it was on its way; the request itself cannot be called back. */
  cancelled?: { tabId: string; text: string };
}
interface Snapshot {
  pending: ComposerSend | null;
  error: unknown;
  /** Where the failed send began, including when its composer has since unmounted. */
  failedAfterSeq?: number;
  /** A cancelled message the runtime took after all: sent, and taken back out of the draft. */
  deliveredAfterCancel?: string;
}
const EMPTY: Snapshot = { pending: null, error: null };
const states = new Map<string, Snapshot>();
const listeners = new Map<string, Set<() => void>>();
function publish(key: string, state: Snapshot) {
  if (!state.pending && state.error == null && !state.deliveredAfterCancel) states.delete(key);
  else states.set(key, state);
  for (const listener of listeners.get(key) ?? []) listener();
}
function subscribeComposerKey(key: string, listener: () => void) {
  const set = listeners.get(key) ?? new Set<() => void>();
  listeners.set(key, set);
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size) listeners.delete(key);
  };
}
export function useComposerSend(key: string): Snapshot {
  const subscribe = useCallback((listener: () => void) => subscribeComposerKey(key, listener), [key]);
  return useSyncExternalStore(subscribe, () => states.get(key) ?? EMPTY, () => EMPTY);
}
export function beginComposerSend(key: string, message: SendingMessage | null = null, afterSeq = message?.afterSeq): ComposerSend | null {
  if (states.get(key)?.pending) return null;
  const operation: ComposerSend = { message, ...(afterSeq != null ? { afterSeq } : {}) };
  publish(key, { pending: operation, error: null });
  return operation;
}
export function finishComposerSend(key: string, operation: ComposerSend, error: unknown = null) {
  if (operation.cancelled) {
    // Cancelled while on its way. A failure leaves the message in the draft, where the cancel put it.
    // Taken after all, it is sent: out of the draft again, so sending it twice is not one keypress away.
    if (error != null) return;
    const { tabId, text } = operation.cancelled;
    const now = getDraft(tabId);
    const back = withoutReturned(now, text);
    if (back !== now) setDraft(tabId, back);
    if (!states.get(key)?.pending) publish(key, { pending: null, error: null, deliveredAfterCancel: text });
    return;
  }
  if (states.get(key)?.pending !== operation) return;
  if (operation.superseded && !requestRefusalNotice(error)) error = null;
  publish(key, { pending: null, error, failedAfterSeq: operation.afterSeq ?? operation.message?.afterSeq });
}

type TabProgressListener = (sessionId: string, tabId: string, seq: number) => void;
const tabProgressListeners = new Set<TabProgressListener>();

/** Subscribe to live work progress seq updates without introducing a cycle with `agentEvents` / `sessions`. */
export function onTabProgress(listener: TabProgressListener): () => void {
  tabProgressListeners.add(listener);
  return () => { tabProgressListeners.delete(listener); };
}

/** Retire a local send failure at its owner, even when its composer is unmounted.
 * A late rejection still returns the draft. A command-specific refusal remains actionable.
 * Cloud/machine sends produce specific `commandError` text and are never retired by live progress. */
export function noteLocalComposerProgress(sessionId: string, tabId: string, seq: number) {
  for (const listener of tabProgressListeners) listener(sessionId, tabId, seq);
  if (!states.size) return;
  const key = composerSendScope({ kind: "local", key: sessionId, logSessionId: sessionId }, tabId);
  const state = states.get(key);
  // Only supersede non-queued sends (`message != null`): live progress of the running turn does not prove a queued follow-up was accepted.
  if (state?.pending?.message && state.pending.message.afterSeq < seq) state.pending.superseded = true;
  if (state?.error != null && (state.failedAfterSeq ?? 0) < seq && !requestRefusalNotice(state.error)) {
    clearComposerSendError(key);
  }
}

/** An explicit successful recovery or resumed turn supersedes the prior send failure. */
export function clearComposerSendError(key: string, options?: { keepRefusal?: boolean }) {
  const state = states.get(key);
  if (state?.error != null && !(options?.keepRefusal && requestRefusalNotice(state.error))) {
    publish(key, { ...state, error: null });
  }
}

/** Dismiss any composer notice (error or late-delivery banner) when the user closes it. */
export function dismissComposerSendNotice(key: string) {
  const state = states.get(key);
  if (state && (state.error != null || state.deliveredAfterCancel)) {
    publish(key, { ...state, error: null, deliveredAfterCancel: undefined });
  }
}

/**
 * The draft once a message that was not sent has come back to it (#727):
 * alone in an empty draft, else ahead of what has been typed since, unless
 * that already holds it: as a paragraph of its own, or gone on with after a
 * mark ("hello", then "hello, again"). The same words inside another sentence
 * are not that message. Nothing typed is lost.
 */
function hasReturned(draft: string, text: string): boolean {
  const needle = text.trim();
  if (!needle) return false;
  const trimmed = draft.trim();
  if (trimmed.length < needle.length) return false;
  if (trimmed === needle) return true;
  let from = 0;
  while (from <= trimmed.length - needle.length) {
    const idx = trimmed.indexOf(needle, from);
    if (idx === -1) break;
    const beforeOk = idx === 0 || (idx >= 2 && trimmed.charCodeAt(idx - 1) === 10 && trimmed.charCodeAt(idx - 2) === 10);
    const after = idx + needle.length;
    const afterOk = after === trimmed.length || (after + 1 < trimmed.length && trimmed.charCodeAt(after) === 10 && trimmed.charCodeAt(after + 1) === 10);
    if (beforeOk && afterOk) return true;
    from = idx + 1;
  }
  return draft.startsWith(text) && /^[^\s\p{L}\p{N}]/u.test(draft.slice(text.length, text.length + 2));
}

export function withReturned(draft: string, text: string): string {
  if (!text || hasReturned(draft, text)) return draft;
  return draft.trim() ? `${text}\n\n${draft}` : text;
}

/** Whether the draft has this message, back from a send that failed: it is sent from there. */
export function draftHolds(draft: string, text: string): boolean {
  return !!text.trim() && hasReturned(draft, text);
}

/**
 * Cancel a message on its way (G27). Its request has already left and cannot be called back: the
 * message goes back into the draft, and comes out again if the runtime takes it after all.
 */
export function cancelComposerSend(key: string, operation: ComposerSend, tabId: string) {
  if (states.get(key)?.pending !== operation) return;
  const text = operation.message?.text ?? "";
  operation.cancelled = { tabId, text };
  publish(key, { pending: null, error: null, failedAfterSeq: operation.message?.afterSeq });
  if (text) returnToDraft(tabId, text);
}

/** The inverse of `withReturned`: the draft without a returned message, if it is still as returned. */
export function withoutReturned(draft: string, text: string): string {
  if (!text) return draft;
  if (draft === text) return "";
  if (draft.startsWith(`${text}\n\n`)) return draft.slice(text.length + 2);
  return draft;
}

/** `withReturned` for a tab whose composer is not on screen: into its saved draft. */
export function returnToDraft(tabId: string, text: string) {
  const now = getDraft(tabId);
  const back = withReturned(now, text);
  if (back !== now) setDraft(tabId, back);
}

/**
 * Whether a message being sent has its own event in the conversation yet: a
 * message of the same text after Send was pressed. The runtime's broadcast of
 * it can come before its answer to the send.
 */
export function hasArrived(events: readonly AgentEvent[], message: Pick<SendingMessage, "text" | "afterSeq">): boolean {
  for (let index = events.length - 1; index >= 0 && events[index].seq > message.afterSeq; index--) {
    const payload = events[index].payload;
    // A shared tab's message carries who it is from ahead of the text.
    if (payload.type !== "user_message") continue;
    // Autopilot's instructions go after it.
    const text = withoutAuthorBrief(payload.text);
    if (text === message.text || text.endsWith(message.text)) return true;
  }
  return false;
}
