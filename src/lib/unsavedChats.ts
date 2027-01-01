import { useSyncExternalStore } from "react";
import type { AgentEvent } from "@/types/events";

/** Why entries of a chat wait to be saved, as its runtime says it. */
export interface UnsavedChat {
  /** The disk is full, as far as the runtime knows. */
  full: boolean;
  /** More waited than can be kept, and some of it is gone. */
  cut: boolean;
}

/** The runtime says it every ten seconds. Silent for longer than this, it is gone or out of reach, and nobody knows. */
export const UNSAVED_HOLDS_MS = 35_000;

const chats = new Map<string, { state: UnsavedChat; ends: ReturnType<typeof setTimeout> }>();
const listeners = new Set<() => void>();
const keyOf = (sessionId: string, tabId: string) => `${sessionId}:${tabId}`;

function drop(key: string) {
  const known = chats.get(key);
  if (!known) return;
  clearTimeout(known.ends);
  chats.delete(key);
  listeners.forEach((listener) => listener());
}

/** Take in what an event says about unsaved entries. Returns whether it was such an event: it belongs in no chat. */
export function noteUnsaved(ev: AgentEvent): boolean {
  const p = ev.payload;
  if (p.type !== "delta" || p.delta !== "unsaved") return false;
  const key = keyOf(ev.sessionId, ev.tabId);
  if (!p.waiting) {
    drop(key);
    return true;
  }
  const known = chats.get(key);
  if (known) clearTimeout(known.ends);
  const same = known?.state.full === p.full && known.state.cut === p.cut;
  chats.set(key, {
    state: same ? known.state : { full: p.full, cut: p.cut },
    ends: setTimeout(() => drop(key), UNSAVED_HOLDS_MS),
  });
  if (!same) listeners.forEach((listener) => listener());
  return true;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** What waits to be saved in a chat, or null when all of it is saved. */
export function useUnsavedChat(sessionId: string, tabId: string): UnsavedChat | null {
  return useSyncExternalStore(subscribe, () => chats.get(keyOf(sessionId, tabId))?.state ?? null, () => null);
}
