/**
 * Presence-aware notification routing, 5s wake grace, and cross-device dismissal (PRO-607).
 *
 * Portions adapted from open-source reference implementations:
 * - 180-second presence router (`computeNotificationPlan`) adapted from Paseo (Apache-2.0).
 * - 5-second completion/wake grace window adapted from t3code (MIT).
 * - Cross-device read dismissal events adapted from Orca (MIT).
 */

import { invoke } from "@tauri-apps/api/core";

/** Activity window during which a desktop client is considered actively present (3 minutes). */
export const PRESENCE_THRESHOLD_MS = 180_000;

/** Suppression window after system wake / resume to avoid burst chimes & stale banners. */
export const WAKE_GRACE_MS = 5_000;

/** Clock-jump threshold treated as a system sleep/wake transition by the wake tracker. */
export const WAKE_CLOCK_JUMP_THRESHOLD_MS = 10_000;

export interface ClientPresenceState {
  clientId: string;
  appVisible: boolean;
  lastActivityAtMs: number | null;
  focusedSessionId: string | null;
  focusedTabId?: string | null;
  focusedPaneId?: string | null;
}

export interface AttentionFocusTarget {
  sessionId: string;
  tabId?: string | null;
  paneId?: string | null;
}

export type NotificationSuppressionReason = "focused" | "wake_grace" | "dnd";

export interface NotificationPlan {
  /** Index into `allStates` of the most recently active present client, or `null`. */
  inAppRecipientIndex: number | null;
  /** `clientId` of the chosen present desktop client, or `null`. */
  desktopRecipientClientId: string | null;
  /** Whether a mobile/push notification should be sent (only when no desktop client is present). */
  shouldPush: boolean;
  /** Whether desktop notification delivery is suppressed entirely. */
  suppressed: boolean;
  /** Why desktop delivery was suppressed, when `suppressed` is `true`. */
  suppressReason: NotificationSuppressionReason | null;
}

export interface ComputeNotificationPlanInput {
  allStates: readonly ClientPresenceState[];
  /**
   * A present, visible client focused on this target suppresses notifications entirely.
   * Pass `null` when focus should not suppress notifications.
   */
  focusTarget: AttentionFocusTarget | null;
  /** Whether a mobile push notification is allowed when no desktop client is present. */
  pushEligible: boolean;
  nowMs: number;
  /** Timestamp of the most recent system wake / resume, if known. */
  lastWakeAtMs?: number | null;
  /** Wake grace window duration in ms (defaults to `WAKE_GRACE_MS` = 5000ms). */
  wakeGraceMs?: number;
  /** Whether OS Focus / Do Not Disturb is active on desktop. */
  doNotDisturb?: boolean;
}

function isFocusedOnTarget(
  state: ClientPresenceState,
  target: AttentionFocusTarget | null,
): boolean {
  if (target === null) return false;
  if (state.focusedSessionId !== target.sessionId) return false;
  if (target.paneId && state.focusedPaneId != null && state.focusedPaneId !== target.paneId) {
    return false;
  }
  if (target.tabId && state.focusedTabId != null && state.focusedTabId !== target.tabId) {
    return false;
  }
  return true;
}

/**
 * Returns `true` when `nowMs` falls within the system-wake grace window following `lastWakeAtMs`.
 */
export function isWithinWakeGrace(
  nowMs: number,
  lastWakeAtMs: number | null | undefined,
  graceMs: number = WAKE_GRACE_MS,
): boolean {
  if (lastWakeAtMs == null || !Number.isFinite(lastWakeAtMs) || graceMs <= 0) return false;
  const elapsed = nowMs - lastWakeAtMs;
  return elapsed >= 0 && elapsed < graceMs;
}

/**
 * Pure presence router:
 * 1. Suppress bursts during the 5s system-wake grace window.
 * 2. Suppress completely when any present, visible client is focused on `focusTarget`.
 * 3. If any desktop client was active within 180s, route only to the most recently active
 *    desktop client (unless desktop DND suppresses banners) and do NOT push mobile.
 * 4. If all desktop clients have been idle > 180s (or none exist), route to mobile push
 *    when `pushEligible` is true.
 */
export function computeNotificationPlan({
  allStates,
  focusTarget,
  pushEligible,
  nowMs,
  lastWakeAtMs = null,
  wakeGraceMs = WAKE_GRACE_MS,
  doNotDisturb = false,
}: ComputeNotificationPlanInput): NotificationPlan {
  if (isWithinWakeGrace(nowMs, lastWakeAtMs, wakeGraceMs)) {
    return {
      inAppRecipientIndex: null,
      desktopRecipientClientId: null,
      shouldPush: false,
      suppressed: true,
      suppressReason: "wake_grace",
    };
  }

  let mostRecentPresentIndex: number | null = null;
  let mostRecentPresentAtMs = Number.NEGATIVE_INFINITY;

  for (let clientIndex = 0; clientIndex < allStates.length; clientIndex += 1) {
    const state = allStates[clientIndex];
    const clampedActivityAtMs =
      state.lastActivityAtMs === null ? null : Math.min(state.lastActivityAtMs, nowMs);
    const isPresent =
      clampedActivityAtMs !== null && nowMs - clampedActivityAtMs <= PRESENCE_THRESHOLD_MS;

    if (!isPresent) continue;

    if (state.appVisible && isFocusedOnTarget(state, focusTarget)) {
      return {
        inAppRecipientIndex: null,
        desktopRecipientClientId: null,
        shouldPush: false,
        suppressed: true,
        suppressReason: "focused",
      };
    }

    if (clampedActivityAtMs > mostRecentPresentAtMs) {
      mostRecentPresentIndex = clientIndex;
      mostRecentPresentAtMs = clampedActivityAtMs;
    }
  }

  if (mostRecentPresentIndex !== null) {
    if (doNotDisturb) {
      return {
        inAppRecipientIndex: null,
        desktopRecipientClientId: null,
        shouldPush: false,
        suppressed: true,
        suppressReason: "dnd",
      };
    }
    return {
      inAppRecipientIndex: mostRecentPresentIndex,
      desktopRecipientClientId: allStates[mostRecentPresentIndex].clientId,
      shouldPush: false,
      suppressed: false,
      suppressReason: null,
    };
  }

  return {
    inAppRecipientIndex: null,
    desktopRecipientClientId: null,
    shouldPush: pushEligible,
    suppressed: false,
    suppressReason: null,
  };
}

// ---- wake grace tracker

export interface WakeGraceTracker {
  /** Explicitly record a system wake / resume event. */
  markWake(nowMs?: number): void;
  /** Observe a heartbeat/interaction tick; detects sleep/wake via wall-clock jump. */
  observeTick(nowMs?: number): boolean;
  /** Returns `true` if notifications should be held back under the 5s wake grace window. */
  isSuppressed(nowMs?: number): boolean;
  /** Last recorded wake timestamp, or `null`. */
  lastWakeAt(): number | null;
  /** Reset state (useful in tests). */
  reset(): void;
}

export function createWakeGraceTracker(
  graceMs: number = WAKE_GRACE_MS,
  clockJumpThresholdMs: number = WAKE_CLOCK_JUMP_THRESHOLD_MS,
): WakeGraceTracker {
  let lastWake: number | null = null;
  let lastTick: number | null = null;

  return {
    markWake(nowMs = Date.now()) {
      lastWake = nowMs;
      lastTick = nowMs;
    },
    observeTick(nowMs = Date.now()) {
      if (lastTick !== null && nowMs - lastTick >= clockJumpThresholdMs) {
        lastWake = nowMs;
        lastTick = nowMs;
        return true;
      }
      lastTick = nowMs;
      return false;
    },
    isSuppressed(nowMs = Date.now()) {
      return isWithinWakeGrace(nowMs, lastWake, graceMs);
    },
    lastWakeAt() {
      return lastWake;
    },
    reset() {
      lastWake = null;
      lastTick = null;
    },
  };
}

export const systemWakeGrace = createWakeGraceTracker();

// ---- cross-device dismissal helper

export interface NotificationDismissalEvent {
  type: "dismiss";
  sessionId: string;
  tabId?: string | null;
  paneId?: string | null;
  sourceDevice: "desktop" | "mobile";
  dismissedAtMs: number;
}

export const DISMISSAL_STORAGE_KEY = "terminalx.notification.dismissal.v1";

type DismissalListener = (event: NotificationDismissalEvent) => void;
const dismissalListeners = new Set<DismissalListener>();

/** Subscribe to cross-device notification dismissal events. */
export function subscribeCrossDeviceDismissal(listener: DismissalListener): () => void {
  dismissalListeners.add(listener);
  return () => {
    dismissalListeners.delete(listener);
  };
}

/**
 * Emit a dismissal event when a user views or focuses a session on desktop or mobile
 * so stale banners clear from the OS Notification Center, sibling windows, and paired devices.
 */
export function emitCrossDeviceDismissal(
  input: Omit<NotificationDismissalEvent, "type" | "dismissedAtMs"> & { dismissedAtMs?: number },
  options?: { broadcastStorage?: boolean; clearNativeOs?: boolean },
): NotificationDismissalEvent {
  const event: NotificationDismissalEvent = {
    type: "dismiss",
    sessionId: input.sessionId,
    tabId: input.tabId ?? null,
    paneId: input.paneId ?? null,
    sourceDevice: input.sourceDevice,
    dismissedAtMs: input.dismissedAtMs ?? Date.now(),
  };

  for (const listener of [...dismissalListeners]) {
    try {
      listener(event);
    } catch {
      /* isolate listener errors */
    }
  }

  if (options?.clearNativeOs !== false && event.sessionId) {
    try {
      void invoke("dismiss_session_notifications", { sessionId: event.sessionId }).catch(() => {});
    } catch {
      /* IPC unavailable in unit tests */
    }
  }

  if (options?.broadcastStorage !== false && typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(DISMISSAL_STORAGE_KEY, JSON.stringify(event));
    } catch {
      /* storage unavailable */
    }
  }

  return event;
}

/** Parse a `NotificationDismissalEvent` received from `storage` or remote relay. */
export function parseCrossDeviceDismissal(raw: string | null): NotificationDismissalEvent | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<NotificationDismissalEvent>;
    if (
      parsed.type !== "dismiss" ||
      typeof parsed.sessionId !== "string" ||
      !parsed.sessionId ||
      (parsed.sourceDevice !== "desktop" && parsed.sourceDevice !== "mobile") ||
      typeof parsed.dismissedAtMs !== "number"
    ) {
      return null;
    }
    return {
      type: "dismiss",
      sessionId: parsed.sessionId,
      tabId: typeof parsed.tabId === "string" ? parsed.tabId : null,
      paneId: typeof parsed.paneId === "string" ? parsed.paneId : null,
      sourceDevice: parsed.sourceDevice,
      dismissedAtMs: parsed.dismissedAtMs,
    };
  } catch {
    return null;
  }
}

export function clearDismissalListenersForTest(): void {
  dismissalListeners.clear();
}
