import { useCallback, useSyncExternalStore } from "react";
import type { SessionEntry } from "@/types/session";

/**
 * Tracks live session activity and queued follow-up counts so
 * "Restart to update when idle" (PRO-147 / PRO-304) and agent keep-awake (PRO-151)
 * react immediately without coupling callers to `@/lib/sessions`.
 */
let trackedSessions: readonly SessionEntry[] = [];
const heldCounts = new Map<string, number>();
let totalHeld = 0;
let sessionHeldCounts = new Map<string, number>();
const tabToSession = new Map<string, string>();
let tabIndexStale = false;
let lastWorking = false;
let lastWorkingByHarness = new Map<string, number>();
const listeners = new Set<() => void>();
const sessionHeldListeners = new Map<string, Set<() => void>>();

function notify() {
  for (const listener of listeners) listener();
}

function notifySessionHeld(sessionId: string) {
  const set = sessionHeldListeners.get(sessionId);
  if (!set) return;
  for (const listener of set) listener();
}

function sameCountMap(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

/** Rebuild `tabToSession` and per-session held sums in one O(N) pass, returning session IDs whose count changed. */
function rebuildHeldIndex(sessions: readonly SessionEntry[]): string[] {
  tabToSession.clear();
  const nextSessionHeld = new Map<string, number>();
  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i];
    const tabs = session.tabs;
    let sessionTotal = 0;
    for (let j = 0; j < tabs.length; j++) {
      const tabId = tabs[j].id;
      tabToSession.set(tabId, session.id);
      const count = heldCounts.get(tabId);
      if (count) sessionTotal += count;
    }
    if (sessionTotal > 0) nextSessionHeld.set(session.id, sessionTotal);
  }
  tabIndexStale = false;
  const changed: string[] = [];
  for (const [sessionId, prevCount] of sessionHeldCounts) {
    if ((nextSessionHeld.get(sessionId) ?? 0) !== prevCount) changed.push(sessionId);
  }
  for (const [sessionId, nextCount] of nextSessionHeld) {
    if (!sessionHeldCounts.has(sessionId) && nextCount !== 0) changed.push(sessionId);
  }
  sessionHeldCounts = nextSessionHeld;
  return changed;
}

function computeActivity(sessions: readonly SessionEntry[]): { working: boolean; workingByHarness: Map<string, number> } {
  let working = false;
  const workingByHarness = new Map<string, number>();
  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i];
    if (session.archived) continue;
    const tabs = session.tabs;
    for (let j = 0; j < tabs.length; j++) {
      const tab = tabs[j];
      if (tab.status === "in_progress") {
        working = true;
        workingByHarness.set(tab.harness, (workingByHarness.get(tab.harness) ?? 0) + 1);
      } else if (tab.status === "waiting") {
        workingByHarness.set(tab.harness, (workingByHarness.get(tab.harness) ?? 0) + 1);
      }
    }
    if (!working && session.rowStatus?.tabs.some((tab) => tab.status === "in_progress" || tab.activity === "setting_up")) {
      working = true;
    }
  }
  return { working, workingByHarness };
}

export function syncSessionActivity(sessions: readonly SessionEntry[]): void {
  trackedSessions = sessions;
  const { working, workingByHarness } = computeActivity(sessions);
  const activityChanged = working !== lastWorking || !sameCountMap(workingByHarness, lastWorkingByHarness);
  lastWorking = working;
  lastWorkingByHarness = workingByHarness;

  if (heldCounts.size === 0 && sessionHeldCounts.size === 0) {
    // Defer tab-to-session indexing until a tab actually holds a queued message.
    tabIndexStale = true;
    if (activityChanged) notify();
    return;
  }

  const changedSessions = rebuildHeldIndex(sessions);
  for (let i = 0; i < changedSessions.length; i++) {
    notifySessionHeld(changedSessions[i]);
  }
  if (activityChanged || changedSessions.length > 0) notify();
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
  totalHeld += normalized - previous;

  if (tabIndexStale) {
    const changedSessions = rebuildHeldIndex(trackedSessions);
    for (let i = 0; i < changedSessions.length; i++) {
      notifySessionHeld(changedSessions[i]);
    }
  } else {
    const sessionId = tabToSession.get(tabKey);
    if (sessionId) {
      const prevSessionCount = sessionHeldCounts.get(sessionId) ?? 0;
      const nextSessionCount = prevSessionCount + (normalized - previous);
      if (nextSessionCount <= 0) sessionHeldCounts.delete(sessionId);
      else sessionHeldCounts.set(sessionId, nextSessionCount);
      if (nextSessionCount !== prevSessionCount) notifySessionHeld(sessionId);
    }
  }
  notify();
}

export function clearTabHeldCounts(): void {
  if (!heldCounts.size) return;
  heldCounts.clear();
  totalHeld = 0;
  const affected = [...sessionHeldCounts.keys()];
  sessionHeldCounts.clear();
  for (let i = 0; i < affected.length; i++) {
    notifySessionHeld(affected[i]);
  }
  notify();
}

export function totalHeldMessageCount(): number {
  return totalHeld;
}

export function hasWorkingTabs(sessions: readonly SessionEntry[] = trackedSessions): boolean {
  if (sessions === trackedSessions) return lastWorking;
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
  if (sessions === trackedSessions) return lastWorkingByHarness.get(harness) ?? 0;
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

function subscribeSessionHeldCount(sessionId: string, listener: () => void): () => void {
  let set = sessionHeldListeners.get(sessionId);
  if (!set) {
    set = new Set();
    sessionHeldListeners.set(sessionId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) sessionHeldListeners.delete(sessionId);
  };
}

/** Follow-ups held across one session's open tabs: the sidebar row's Queued signal. */
export function sessionHeldCount(sessionId: string, sessions: readonly SessionEntry[] = trackedSessions): number {
  if (heldCounts.size === 0) return 0;
  if (sessions === trackedSessions) {
    if (tabIndexStale) rebuildHeldIndex(trackedSessions);
    return sessionHeldCounts.get(sessionId) ?? 0;
  }
  const session = sessions.find((entry) => entry.id === sessionId);
  if (!session) return 0;
  let total = 0;
  for (const tab of session.tabs) total += heldCounts.get(tab.id) ?? 0;
  return total;
}

export function useSessionHeldCount(sessionId: string): number {
  const subscribe = useCallback(
    (listener: () => void) => subscribeSessionHeldCount(sessionId, listener),
    [sessionId],
  );
  return useSyncExternalStore(subscribe, () => sessionHeldCount(sessionId), () => sessionHeldCount(sessionId));
}
