import { useSyncExternalStore } from "react";
import type { SessionEntry } from "@/types/session";

/**
 * Tracks live session activity and queued follow-up counts so
 * "Restart to update when idle" (PRO-147 / PRO-304) and agent keep-awake (PRO-151)
 * react immediately without coupling callers to `@/lib/sessions`.
 */
let trackedSessions: readonly SessionEntry[] = [];
const heldCounts = new Map<string, number>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function syncSessionActivity(sessions: readonly SessionEntry[]): void {
  trackedSessions = sessions;
  notify();
}

export function noteTabHeldCount(tabKey: string, count: number): void {
  const normalized = Math.max(0, Math.floor(count));
  const previous = heldCounts.get(tabKey) ?? 0;
  if (normalized === 0) {
    if (!heldCounts.has(tabKey)) return;
    heldCounts.delete(tabKey);
  } else {
    if (previous === normalized) return;
    heldCounts.set(tabKey, normalized);
  }
  notify();
}

export function clearTabHeldCounts(): void {
  if (!heldCounts.size) return;
  heldCounts.clear();
  notify();
}

export function totalHeldMessageCount(): number {
  let total = 0;
  for (const count of heldCounts.values()) total += count;
  return total;
}

export function hasWorkingTabs(sessions: readonly SessionEntry[] = trackedSessions): boolean {
  for (const session of sessions) {
    if (session.archived) continue;
    for (const tab of session.tabs) {
      if (tab.status === "in_progress") return true;
    }
    if (session.rowStatus?.tabs.some((tab) => tab.status === "in_progress" || tab.activity === "setting_up")) {
      return true;
    }
  }
  return false;
}

/**
 * How many of this computer's tabs are in a turn on `harness` now. One that waits for an answer is: the agent goes on
 * with the same turn, and the same files, as soon as it has it.
 */
export function workingTabsOf(harness: string, sessions: readonly SessionEntry[] = trackedSessions): number {
  let working = 0;
  for (const session of sessions) {
    if (session.archived) continue;
    for (const tab of session.tabs) if (tab.harness === harness && (tab.status === "in_progress" || tab.status === "waiting")) working++;
  }
  return working;
}

/** True only when no tab is working and no tab holds a queued follow-up message. */
export function isAppIdleForUpdate(sessions: readonly SessionEntry[] = trackedSessions): boolean {
  return !hasWorkingTabs(sessions) && totalHeldMessageCount() === 0;
}

export function subscribeIdleActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Follow-ups held across one session's open tabs: the sidebar row's Queued signal. */
export function sessionHeldCount(sessionId: string, sessions: readonly SessionEntry[] = trackedSessions): number {
  const session = sessions.find((entry) => entry.id === sessionId);
  if (!session) return 0;
  let total = 0;
  for (const tab of session.tabs) total += heldCounts.get(tab.id) ?? 0;
  return total;
}

export function useSessionHeldCount(sessionId: string): number {
  return useSyncExternalStore(subscribeIdleActivity, () => sessionHeldCount(sessionId), () => sessionHeldCount(sessionId));
}
