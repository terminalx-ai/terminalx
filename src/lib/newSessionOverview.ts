import { isCompactWindow } from "@/lib/appWindow";
import { getPrefs, setPrefs } from "@/lib/prefs";

/**
 * Coordinates the post-send landing state for newly started sessions:
 * the right sidebar stays closed (rather than automatically inheriting an
 * open `prefs.panelOpen` from prior sessions), and the Session Overview menu
 * opens in its clicked state so workspace options remain immediately visible
 * without consuming sidebar width.
 */
let pendingSessionId: string | null = null;
let closedPanelForSessionId: string | null = null;
const listeners = new Set<(sessionId: string) => void>();

/**
 * Prepare a newly created session whose first message was just sent:
 * ensure the right panel does not auto-open and arm a one-shot auto-open
 * of `SessionOverviewMenu` for `sessionId`.
 *
 * Compact floating windows render neither the right sidebar nor the Session
 * Overview menu, so they never touch shared `prefs.panelOpen` or arm state.
 */
export function prepareNewSessionOverview(sessionId: string): void {
  if (!sessionId || isCompactWindow()) return;
  const prefs = getPrefs();
  if (prefs.panelOpen) {
    setPrefs({ panelOpen: false });
    closedPanelForSessionId = sessionId;
  } else {
    closedPanelForSessionId = null;
  }
  // In Zen mode the session header (and SessionOverviewMenu) is hidden; avoid
  // leaving a stale armed id that would pop open later when exiting Zen mode.
  if (prefs.zenMode) {
    pendingSessionId = null;
    return;
  }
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
  // Once reconciled, the session exists and will not roll back.
  if (closedPanelForSessionId === optimisticId) closedPanelForSessionId = null;
}

/**
 * Roll back an optimistic session start: clear any pending auto-open request
 * and restore `prefs.panelOpen` if this start was what closed it.
 */
export function rollbackNewSessionOverview(optimisticId: string): void {
  if (!optimisticId) return;
  if (pendingSessionId === optimisticId) pendingSessionId = null;
  if (closedPanelForSessionId === optimisticId) {
    closedPanelForSessionId = null;
    if (!getPrefs().panelOpen) setPrefs({ panelOpen: true });
  }
}

/**
 * Clear pending state (tests).
 */
export function clearNewSessionOverview(sessionId?: string): void {
  if (!sessionId || pendingSessionId === sessionId) pendingSessionId = null;
  if (!sessionId || closedPanelForSessionId === sessionId) closedPanelForSessionId = null;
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
