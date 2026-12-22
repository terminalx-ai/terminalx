/**
 * One-shot handoff so tapping a session from the Machines split pane (or another tab)
 * opens that exact session inline in the Sessions split detail pane on tablets, iPads,
 * and foldables / iPhone Duo.
 */
export interface SplitSessionTarget {
  sessionId: string;
  tabId?: string;
  hostId?: string;
  title?: string;
}

let pending: SplitSessionTarget | null = null;

export function requestSplitSession(target: SplitSessionTarget): void {
  pending = target;
}

export function takeSplitSession(): SplitSessionTarget | null {
  const next = pending;
  pending = null;
  return next;
}
