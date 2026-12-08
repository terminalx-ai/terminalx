import type { ChangeRange } from "@/lib/changes";
import { showPanelTab } from "@/lib/panelTab";

export interface TurnReviewRequest {
  /** Workspace / git source key (e.g. `local:/path/to/repo`) when known. */
  sourceKey?: string;
  /** Session ID owning the turn. */
  sessionId?: string;
  /** Checkpoint ID matching `checkpointChoices(events)` (`JSON.stringify([sessionId, tabId, seq])`). */
  checkpointId?: string | null;
  /** Immutable git baseline..head snapshot range for this turn, when captured. */
  range?: ChangeRange | null;
  /** Human prompt label shown in the `For Turn  <promptLabel>  ×` bar. */
  promptLabel: string;
  /** Relative paths touched in this turn (fallback filter when no git snapshot range exists). */
  paths?: string[];
  /** Optional file path to focus/scroll to immediately. */
  focusPath?: string;
}

type TurnReviewListener = (request: TurnReviewRequest) => void;

let pending: TurnReviewRequest | null = null;
const listeners = new Set<TurnReviewListener>();

function matchesSource(request: TurnReviewRequest, sourceKey?: string, sessionId?: string): boolean {
  if (request.sourceKey && sourceKey && request.sourceKey !== sourceKey) return false;
  if (request.sessionId && sessionId && request.sessionId !== sessionId) return false;
  return true;
}

/**
 * Opens the Right Panel on the Changes/Review tab scoped to a specific completed turn
 * in combined stacked-diff mode with the right-hand Agent Edits file rail.
 */
export function requestTurnReview(request: TurnReviewRequest): void {
  pending = request;
  showPanelTab("changes");
  for (const listener of listeners) listener(request);
}

/** Consumes a queued turn-review request once when ChangesPanel mounts or activates. */
export function takePendingTurnReview(sourceKey?: string, sessionId?: string): TurnReviewRequest | null {
  if (!pending) return null;
  if (!matchesSource(pending, sourceKey, sessionId)) return null;
  const next = pending;
  pending = null;
  return next;
}

/** Subscribes to live turn-review requests while ChangesPanel is mounted. */
export function onTurnReview(
  sourceKey: string | undefined,
  sessionId: string | undefined,
  listener: TurnReviewListener,
): () => void {
  const wrapped: TurnReviewListener = (request) => {
    if (!matchesSource(request, sourceKey, sessionId)) return;
    if (pending === request) pending = null;
    listener(request);
  };
  listeners.add(wrapped);
  return () => {
    listeners.delete(wrapped);
  };
}

/** Clears pending requests and listeners (for unit tests). */
export function resetTurnReviewScope(): void {
  pending = null;
  listeners.clear();
}
