import { goesOnByItself, tabTurnFailed } from "@terminalx/portable/goesOn";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { SESSION_STATUSES, combinedSessionStatus, sessionStatus, type SessionStatusInput, type StatusDescription } from "@terminalx/portable/sessionStatus";
import { api } from "./api";
import type { SessionEntry } from "@/types/session";
import { isLocalKey } from "@/types/target";

export type StatusSession = SessionStatusInput & Pick<SessionEntry, "id" | "rowStatus">;

const visible = new Map<string, number>();
const listeners = new Set<() => void>();
let snapshot: Record<string, SessionStatusInput> = {};
let timer: ReturnType<typeof setTimeout> | undefined;
let reading = false;
/** The last read failed: what the rows say now is only what their tabs say. */
let unreadable = false;
/** A read has succeeded since the first row was drawn. */
let told = false;
/** Asked for while a read was under way: read again as soon as it ends. */
let again = false;
/** Monotonic counter incremented on every live tab status transition so an in-flight poll never overwrites a newer idle/active state. */
let statusEpoch = 0;
const localEpochBySession = new Map<string, number>();
const CLEARED_ON_IN_PROGRESS = new Set([
  "needs_permission",
  "needs_answer",
  "review_plan",
  "setup_failed",
  "stopping",
  "background",
  "turn_failed",
  "going_on",
]);
const CLEARED_ON_COMPLETED = new Set([
  "going_on",
  "stopping",
  "setting_up",
  "needs_permission",
  "needs_answer",
  "review_plan",
  "setup_failed",
]);
const CLEARED_ON_IDLE = new Set([
  "going_on",
  "turn_failed",
  "stopping",
  "setting_up",
  "needs_permission",
  "needs_answer",
  "review_plan",
]);
const GOING_ON = { status: "in_progress", activity: "going_on" } as const;
const FAILED = { status: "completed", activity: "turn_failed" } as const;

/** What a row is drawn from: the runtime's facts, else the session's own tabs. */
function factsOf(session: StatusSession): SessionStatusInput {
  const facts = snapshot[session.id] ?? session.rowStatus;
  if (facts) return facts;
  if (!session.tabs.some((tab) => goesOnByItself(tab) || tabTurnFailed(tab))) return session;
  return { ...session, tabs: session.tabs.map((tab) => (goesOnByItself(tab) ? GOING_ON : tabTurnFailed(tab) ? FAILED : tab)) };
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

function notify() {
  for (const listener of listeners) listener();
}

async function refresh() {
  timer = undefined;
  if (reading || !visible.size) return;
  reading = true;
  const readEpoch = statusEpoch;
  try {
    if (!document.hidden) {
      const rows = await api.sessionRowStatuses([...visible.keys()]);
      const next: Record<string, SessionStatusInput> = {};
      for (const [id, row] of Object.entries(rows)) {
        if (!visible.has(id)) continue;
        // Preserve a newer live tab transition made while this poll was in flight (even before the
        // first snapshot landed); `again` will re-read authoritative facts right away.
        if ((localEpochBySession.get(id) ?? 0) > readEpoch) {
          if (snapshot[id]) next[id] = snapshot[id];
        } else {
          next[id] = row;
        }
      }
      for (const [id, epoch] of localEpochBySession) {
        if (epoch <= readEpoch) localEpochBySession.delete(id);
      }
      const readableAgain = unreadable || !told;
      unreadable = false;
      told = true;
      if (JSON.stringify(next) !== JSON.stringify(snapshot)) {
        snapshot = next;
        notify();
      } else if (readableAgain) notify();
    }
  } catch {
    // An older/disconnected runtime supplies only lifecycle status. Do not
    // keep showing a stale merge-ready or permission verdict after disconnect.
    const firstFailure = !unreadable;
    unreadable = true;
    if (Object.keys(snapshot).length) {
      snapshot = {};
      notify();
    } else if (firstFailure) notify();
  } finally {
    reading = false;
    if (visible.size) timer = setTimeout(() => void refresh(), again ? 0 : 10_000);
    again = false;
  }
}

/**
 * Read a drawn row again now, not at the next poll: its session's status or background tasks changed, so the
 * sidebar's pinwheel appears (or goes) at once. A session that is not drawn costs nothing.
 */
export function refreshSessionRowSoon(sessionId: string) {
  if (!visible.has(sessionId)) return;
  if (reading) {
    again = true;
    return;
  }
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void refresh(), 0);
}

/**
 * Apply a live tab-status transition (`tab_status` / `session_updated`) to the cached row snapshot
 * synchronously so a session moving to idle drops its progressing animation at 0 ms instead of
 * waiting for the next 10 s `session_row_statuses` poll, then immediately schedule an authoritative refresh.
 */
export function syncSessionTabStatus(
  sessionId: string,
  tabs: readonly { status: SessionStatusInput["tabs"][number]["status"]; turnFailed?: boolean; goesOnAt?: number | null }[],
) {
  statusEpoch += 1;
  localEpochBySession.set(sessionId, statusEpoch);
  const current = snapshot[sessionId];
  if (current) {
    const sameLength = tabs.length === current.tabs.length;
    const nextTabs = tabs.map((tab, idx) => {
      const prevTab = sameLength ? current.tabs[idx] : undefined;
      let activity = prevTab?.activity ?? null;
      // As the runtime tells it: a chat that goes on by itself is at work.
      if (goesOnByItself(tab)) return GOING_ON;
      if (tabTurnFailed(tab)) return FAILED;
      if (tab.status === "waiting" && (activity === "going_on" || activity === "turn_failed")) activity = null;
      if (tab.status === "idle") {
        if (activity && CLEARED_ON_IDLE.has(activity)) activity = null;
      } else if (tab.status === "completed") {
        if (activity && CLEARED_ON_COMPLETED.has(activity)) activity = null;
      } else if (tab.status === "in_progress") {
        if (activity && CLEARED_ON_IN_PROGRESS.has(activity)) activity = null;
      }
      return { status: tab.status, activity };
    });
    const updated: SessionStatusInput = { ...current, tabs: nextTabs };
    if (JSON.stringify(updated.tabs) !== JSON.stringify(current.tabs)) {
      snapshot = { ...snapshot, [sessionId]: updated };
      notify();
    }
  }
  refreshSessionRowSoon(sessionId);
}

/** Keep the runtime's status of these rows read while they are drawn. */
function useVisibleRows(sessions: readonly StatusSession[]) {
  // Only this Mac's runtime knows its rows: a cloud or machine session carries its own `rowStatus`.
  const key = JSON.stringify(sessions.filter((s) => isLocalKey(s.id)).map((s) => s.id).sort());
  useEffect(() => {
    const ids: string[] = JSON.parse(key);
    for (const id of ids) visible.set(id, (visible.get(id) ?? 0) + 1);
    if (ids.length && !timer && !reading) timer = setTimeout(() => void refresh(), 0);
    return () => {
      for (const id of ids) {
        const count = (visible.get(id) ?? 1) - 1;
        if (count) visible.set(id, count); else visible.delete(id);
      }
      if (!visible.size) {
        snapshot = {};
        unreadable = false;
        told = false;
        localEpochBySession.clear();
        if (timer) { clearTimeout(timer); timer = undefined; }
      }
    };
  }, [key]);
}

/** Register rendered rows once, across sidebar, overview and dashboard. */
export function useSessionRowStatus(sessions: readonly StatusSession[]) {
  useVisibleRows(sessions);
  // Subscribe to this row's selected value: unrelated row changes do not render it.
  const selected = useSyncExternalStore(subscribe, () => {
    const status = combinedSessionStatus(sessions.map(factsOf));
    return `${status.id}#${status.pr ?? ""}`;
  });
  return useMemo(() => {
    const [id, pr] = selected.split("#");
    return { ...SESSION_STATUSES.find((status) => status.id === id)!, pr: pr ? Number(pr) : null };
  }, [selected]);
}

/**
 * Each session's own status, by id: a folded lead counts which of its workers
 * wait on the person (PRO-281), where `useSessionRowStatus` gives the one
 * status that wins among them.
 */
export function useSessionRowStatuses(sessions: readonly StatusSession[]): Record<string, StatusDescription> {
  useVisibleRows(sessions);
  const selected = useSyncExternalStore(subscribe, () => sessions.map((session) => `${session.id}=${sessionStatus(factsOf(session)).id}`).join(","));
  return useMemo(() => {
    const byId: Record<string, StatusDescription> = {};
    for (const pair of selected ? selected.split(",") : []) {
      const [id, status] = pair.split("=");
      byId[id] = SESSION_STATUSES.find((entry) => entry.id === status)!;
    }
    return byId;
  }, [selected]);
}

/** Whether the last read of the rows failed, so that nothing is known of their branches. False before the first one. */
export function useRowStatesUnreadable(): boolean {
  return useSyncExternalStore(subscribe, () => unreadable);
}

/** Whether the branches of the drawn rows are known: asked for, read, or not to be read now. */
export function useRowStatesRead(): "asking" | "read" | "failed" {
  return useSyncExternalStore(subscribe, () => (unreadable ? "failed" : told ? "read" : "asking"));
}

/** Live local facts for consumers that need to classify sessions, not just display a status label. */
export function useSessionRowFacts(sessions: readonly StatusSession[]): Record<string, SessionStatusInput> {
  useVisibleRows(sessions);
  const localIds = useMemo(() => {
    const ids: string[] = [];
    for (const session of sessions) {
      if (isLocalKey(session.id)) ids.push(session.id);
    }
    ids.sort();
    return ids;
  }, [sessions]);
  const cacheRef = useRef<{ ids: string[]; snap: Record<string, SessionStatusInput>; value: Record<string, SessionStatusInput> } | null>(null);
  return useSyncExternalStore(subscribe, () => {
    const prev = cacheRef.current;
    if (prev && prev.ids === localIds && prev.snap === snapshot) return prev.value;
    // Check whether the slice for `localIds` actually changed before minting a new object.
    if (prev && prev.ids.length === localIds.length) {
      let same = true;
      for (let i = 0; i < localIds.length; i++) {
        const id = localIds[i];
        if (prev.ids[i] !== id || prev.value[id] !== snapshot[id]) {
          same = false;
          break;
        }
      }
      if (same) {
        prev.ids = localIds;
        prev.snap = snapshot;
        return prev.value;
      }
    }
    const next: Record<string, SessionStatusInput> = {};
    for (const id of localIds) {
      const entry = snapshot[id];
      if (entry) next[id] = entry;
    }
    cacheRef.current = { ids: localIds, snap: snapshot, value: next };
    return next;
  });
}
