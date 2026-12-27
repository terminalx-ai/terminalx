import { useSyncExternalStore } from "react";
import type { Turn } from "@terminalx/portable/transcript";
import type { ConversationItem } from "@mobile/ui/conversation-items";

export interface MessageJumpTarget {
  sessionId: string;
  tabId?: string | null;
  seq: number;
  nonce: number;
  label?: string;
}

export interface RequestMessageJumpInput {
  sessionId: string;
  tabId?: string | null;
  seq: number;
  label?: string;
}

type MessageJumpListener = () => void;

const pendingBySession = new Map<string, MessageJumpTarget>();
const listeners = new Set<MessageJumpListener>();
let nextNonce = 1;

function notify(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

/**
 * Queues a cross-screen jump to a specific message (`seq`) inside `sessionId`.
 * Using a shared store lets the Artifacts screen call `router.back()` so we
 * return smoothly to the existing Session screen instead of pushing duplicates.
 */
export function requestMessageJump(input: RequestMessageJumpInput): MessageJumpTarget {
  const target: MessageJumpTarget = {
    sessionId: input.sessionId,
    tabId: input.tabId ?? null,
    seq: input.seq,
    nonce: nextNonce++,
    ...(input.label ? { label: input.label } : {}),
  };
  pendingBySession.set(input.sessionId, target);
  notify();
  return target;
}

/** Reads the pending jump target for `sessionId` without consuming it. */
export function peekMessageJump(sessionId: string): MessageJumpTarget | null {
  return pendingBySession.get(sessionId) ?? null;
}

/**
 * Consumes and removes the pending jump target for `sessionId`.
 * When `expectedNonce` is given, only removes the entry if its nonce still
 * matches so a newer request is never accidentally dropped.
 */
export function consumeMessageJump(
  sessionId: string,
  expectedNonce?: number,
): MessageJumpTarget | null {
  const current = pendingBySession.get(sessionId) ?? null;
  if (!current) return null;
  if (expectedNonce !== undefined && current.nonce !== expectedNonce) {
    return null;
  }
  pendingBySession.delete(sessionId);
  notify();
  return current;
}

/** Subscribes to any jump request or consumption update. */
export function subscribeMessageJump(listener: MessageJumpListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook that reactively exposes the current pending jump for `sessionId`. */
export function usePendingMessageJump(sessionId: string): MessageJumpTarget | null {
  return useSyncExternalStore(
    subscribeMessageJump,
    () => (sessionId ? peekMessageJump(sessionId) : null),
    () => null,
  );
}

/** Clears all pending jump targets (used in unit tests). */
export function clearAllMessageJumps(): void {
  if (pendingBySession.size === 0) return;
  pendingBySession.clear();
  notify();
}

/**
 * Resolves the best visible transcript row key for an event `seq` when jumping
 * back to a message from the Artifacts tab (or an in-chat card).
 */
export function findRowKeyForEventSeq(
  items: readonly ConversationItem[],
  turns: readonly Turn[],
  targetSeq: number,
): string | null {
  const keys = new Set(items.map((item) => item.key));

  // 1. Direct prompt / mid-turn message / assistant text / turn-final rows.
  for (const exact of [
    `prompt:${targetSeq}:0`,
    `m${targetSeq}:0`,
    `q${targetSeq}:0`,
    `a${targetSeq}:0`,
    `f${targetSeq}:0`,
  ]) {
    if (keys.has(exact)) return exact;
  }

  // 2. Direct row metadata match (work items, tool calls, media rows, artifact cards).
  for (const item of items) {
    if (item.kind !== "turn") continue;
    const row = item.row as Record<string, unknown>;
    if (row.kind === "work" && row.item && typeof row.item === "object") {
      const workItem = row.item as { seq?: number };
      if (workItem.seq === targetSeq) return item.key;
    }
    if (row.kind === "calls" && Array.isArray(row.calls)) {
      if ((row.calls as { seq?: number }[]).some((c) => c.seq === targetSeq)) return item.key;
    }
    if (typeof row.seq === "number" && row.seq === targetSeq) return item.key;
    if (row.call && typeof row.call === "object" && (row.call as { seq?: number }).seq === targetSeq) {
      return item.key;
    }
    if (
      item.key.startsWith(`prompt:${targetSeq}:`) ||
      item.key.startsWith(`m${targetSeq}:`) ||
      item.key.startsWith(`q${targetSeq}:`) ||
      item.key.startsWith(`a${targetSeq}:`) ||
      item.key.startsWith(`f${targetSeq}:`)
    ) {
      return item.key;
    }
  }

  // 3. Fall back to the owning turn's closest visible row.
  let owningTurn: Turn | null = null;
  for (const turn of turns) {
    if (
      turn.prompt?.seq === targetSeq ||
      turn.completed?.seq === targetSeq ||
      turn.seq === targetSeq ||
      turn.work.some(
        (w) =>
          ("seq" in w && w.seq === targetSeq) ||
          (w.kind === "tool" && w.call.seq === targetSeq) ||
          (w.kind === "tool_group" && w.calls.some((c) => c.seq === targetSeq)),
      )
    ) {
      owningTurn = turn;
      break;
    }
    if (turn.seq <= targetSeq) owningTurn = turn;
  }

  if (owningTurn) {
    if (owningTurn.completed?.seq === targetSeq && keys.has(`final:${owningTurn.key}:0`)) {
      return `final:${owningTurn.key}:0`;
    }
    const promptSeq = owningTurn.prompt?.seq ?? owningTurn.seq;
    if (targetSeq > promptSeq) {
      for (const work of owningTurn.work) {
        if (keys.has(`${work.key}:0`)) return `${work.key}:0`;
        if (keys.has(work.key)) return work.key;
      }
      if (keys.has(`final:${owningTurn.key}:0`)) return `final:${owningTurn.key}:0`;
    }
    if (owningTurn.prompt && keys.has(`prompt:${owningTurn.prompt.seq}:0`)) {
      return `prompt:${owningTurn.prompt.seq}:0`;
    }
    if (keys.has(`fold:${owningTurn.key}`)) return `fold:${owningTurn.key}`;
  }

  return null;
}
