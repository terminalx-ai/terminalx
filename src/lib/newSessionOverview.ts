import { getPrefs, setPrefs } from "@/lib/prefs";

/**
 * Coordinates the post-send landing state for newly started sessions:
 * the right sidebar stays closed (rather than automatically inheriting an
 * open `prefs.panelOpen` from prior sessions), and the Session Overview menu
 * opens in its clicked state so workspace options remain immediately visible
 * without consuming sidebar width.
 */
let pendingSessionId: string | null = null;
const listeners = new Set<(sessionId: string) => void>();

/**
 * Prepare a newly created session whose first message was just sent:
 * ensure the right panel does not auto-open and arm a one-shot auto-open
 * of `SessionOverviewMenu` for `sessionId`.
 */
export function prepareNewSessionOverview(sessionId: string): void {
  if (!sessionId) return;
  if (getPrefs().panelOpen) setPrefs({ panelOpen: false });
  pendingSessionId = sessionId;
  for (const listener of listeners) listener(sessionId);
}

/**
 * Consume the one-shot Session Overview auto-open request if it targets `sessionId`.
 */
export function consumeNewSessionOverview(sessionId: string): boolean {
  if (!sessionId || pendingSessionId !== sessionId) return false;
  pendingSessionId = null;
  return true;
}

/**
 * Preserve an unconsumed auto-open request across optimistic-to-real session
 * reconciliation (e.g. if `SessionView` finishes lazy-loading after the backend
 * returns). If the optimistic session already consumed it, this is a no-op so
 * a dismissed menu is never re-opened on reconciliation.
 */
export function migrateNewSessionOverview(optimisticId: string, realSessionId: string): void {
  if (!optimisticId || !realSessionId) return;
  if (pendingSessionId === optimisticId) pendingSessionId = realSessionId;
}

/**
 * Clear a pending auto-open request (e.g. when an optimistic start rolls back,
 * or between tests).
 */
export function clearNewSessionOverview(sessionId?: string): void {
  if (!sessionId || pendingSessionId === sessionId) pendingSessionId = null;
}

/**
 * Subscribe to `prepareNewSessionOverview` notifications for already-mounted
 * `SessionOverviewMenu` instances (such as reused branch-tab session views).
 */
export function onNewSessionOverview(listener: (sessionId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
