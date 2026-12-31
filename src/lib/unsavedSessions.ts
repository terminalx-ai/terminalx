import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import { inAppWindow } from "@/lib/appWindow";

/**
 * Whether changes to sessions could not be saved, and why. The background program keeps them and tries again, at most
 * half a minute apart; it says so with every try, so a window opened meanwhile hears of it too.
 */
let problem: string | null = null;
const readers = new Set<() => void>();

function set(next: string | null) {
  if (next === problem) return;
  problem = next;
  readers.forEach((read) => read());
}

const DISK_FULL = /no space left|not enough space|disk quota|os error (28|112|122)\b/i;

/** What to do about it, in the words of its cause. */
export function unsavedSessionsAdvice(reason: string): string {
  return DISK_FULL.test(reason)
    ? "The disk is full. Free some space: TerminalX keeps trying and saves them by itself. Until then, do not quit."
    : "TerminalX keeps trying and saves them by itself. Until then, do not quit.";
}

export function watchUnsavedSessions(): () => void {
  if (!inAppWindow()) return () => {};
  const stop = Promise.all([
    listen<{ problem: string | null }>("sessions_unsaved", ({ payload }) => set(payload.problem)),
    // A program that started again holds nothing unsaved; one that still does says so within its next try.
    listen("local_runtime_reattached", () => set(null)),
  ]);
  return () => void stop.then((all) => all.forEach((off) => off()));
}

const subscribe = (read: () => void) => { readers.add(read); return () => void readers.delete(read); };

export const useUnsavedSessions = () => useSyncExternalStore(subscribe, () => problem);
