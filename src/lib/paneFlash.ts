/**
 * Brief subtle highlight/flash on the target pane after clicking an OS notification (PRO-607).
 *
 * Adapted from Orca's `focused-pane-rim-flash.ts` (MIT).
 */

import { tabPanelId } from "@/lib/sessionTabIds";

export const PANE_FLASH_CLASS = "pane-focus-rim-flash";
export const PANE_FLASH_MS = 1_500;
const PENDING_PANE_FLASH_MS = 2_000;
const RETRY_INTERVAL_MS = 60;

export interface PaneFlashTarget {
  sessionId: string;
  tabId?: string | null;
  paneId?: string | null;
}

const flashTimersByElement = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
let cancelPendingFlash: (() => void) | null = null;

/** Apply (or restart) the subtle highlight flash animation on a DOM element. */
export function flashPaneElement(element: HTMLElement, durationMs: number = PANE_FLASH_MS): void {
  const existing = flashTimersByElement.get(element);
  if (existing !== undefined) clearTimeout(existing);

  // Remove then force reflow so repeated clicks cleanly restart the CSS animation.
  element.classList.remove(PANE_FLASH_CLASS);
  void element.offsetWidth;
  element.classList.add(PANE_FLASH_CLASS);

  const timer = setTimeout(() => {
    element.classList.remove(PANE_FLASH_CLASS);
    flashTimersByElement.delete(element);
  }, durationMs);
  flashTimersByElement.set(element, timer);
}

function isElementVisible(element: HTMLElement): boolean {
  if (element.hidden || element.getAttribute("aria-hidden") === "true") return false;
  if (element.classList.contains("hidden") || element.classList.contains("invisible")) return false;
  return true;
}

/** Locate the DOM element representing the notification's target pane or tab. */
export function findNotificationTargetElement(target: PaneFlashTarget): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const candidates: (HTMLElement | null)[] = [];

  if (target.paneId) {
    candidates.push(document.getElementById(tabPanelId({ kind: "terminal", id: target.paneId })));
  }
  if (target.tabId) {
    candidates.push(document.getElementById(tabPanelId({ kind: "agent", id: target.tabId })));
    candidates.push(document.getElementById(tabPanelId({ kind: "terminal", id: target.tabId })));
    const safeTab = typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(target.tabId)
      : target.tabId.replace(/"/g, '\\"');
    candidates.push(document.querySelector<HTMLElement>(`[data-tab-composer="${safeTab}"]`));
  }

  for (const el of candidates) {
    if (el && isElementVisible(el)) return el;
  }

  const visiblePanels = document.querySelectorAll<HTMLElement>('[role="tabpanel"]');
  for (const panel of visiblePanels) {
    if (isElementVisible(panel)) return panel;
  }

  return null;
}

/**
 * Flash the target pane immediately if mounted and visible, or poll briefly
 * while React switches sessions/tabs (cancelling on pointer interaction or after 2s).
 */
export function flashNotificationTarget(target: PaneFlashTarget): void {
  if (typeof document === "undefined") return;
  cancelPendingFlash?.();
  cancelPendingFlash = null;

  const immediate = findNotificationTargetElement(target);
  if (immediate) {
    flashPaneElement(immediate);
    return;
  }

  const deadline = Date.now() + PENDING_PANE_FLASH_MS;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    document.removeEventListener("pointerdown", stop, true);
    if (cancelPendingFlash === stop) cancelPendingFlash = null;
  };

  const poll = () => {
    if (stopped) return;
    const found = findNotificationTargetElement(target);
    if (found) {
      stop();
      flashPaneElement(found);
      return;
    }
    if (Date.now() >= deadline) {
      stop();
      return;
    }
    timer = setTimeout(poll, RETRY_INTERVAL_MS);
  };

  cancelPendingFlash = stop;
  document.addEventListener("pointerdown", stop, true);
  timer = setTimeout(poll, RETRY_INTERVAL_MS);
}

export function resetPaneFlashForTest(): void {
  cancelPendingFlash?.();
  cancelPendingFlash = null;
}
