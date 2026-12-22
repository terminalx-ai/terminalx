import { useSyncExternalStore } from "react";
import { getPrefs, setPrefs, type OnboardingStatus, type Prefs } from "@/lib/prefs";

/**
 * Reactive controller for the 60-second Quick Setup flow.
 *
 * Persistence lives in `settings.json#preferences.onboardingStatus` via `prefs.ts`:
 * - `"pending"`   -> eligible for the subtle first-run setup prompt when no projects exist
 * - `"completed"` -> user completed Quick Setup; never prompted automatically again
 * - `"dismissed"` -> user skipped/dismissed Quick Setup; never prompted automatically again
 *
 * Users can reopen Quick Setup anytime from Settings → General, Help, or the Start/Welcome view.
 */
let quickSetupOpen = false;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useQuickSetupOpen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => quickSetupOpen,
    () => false,
  );
}

export function openQuickSetup(): void {
  if (quickSetupOpen) return;
  quickSetupOpen = true;
  emit();
}

export function closeQuickSetup(): void {
  if (!quickSetupOpen) return;
  quickSetupOpen = false;
  emit();
}

/** Mark onboarding completed in user settings and close Quick Setup. */
export function completeQuickSetup(): void {
  setPrefs({ onboardingStatus: "completed" });
  closeQuickSetup();
}

/**
 * Mark onboarding dismissed in user settings (unless already completed) and close Quick Setup,
 * ensuring returning users are never nagged again.
 */
export function dismissQuickSetup(): void {
  const current: OnboardingStatus = getPrefs().onboardingStatus;
  if (current === "pending") {
    setPrefs({ onboardingStatus: "dismissed" });
  }
  closeQuickSetup();
}

/**
 * Whether to show the unobtrusive first-run Quick Setup prompt on the welcome view.
 * Returning users (those who completed/dismissed onboarding OR already have active projects)
 * are never nagged.
 */
export function shouldPromptQuickSetup(
  prefs: Pick<Prefs, "onboardingStatus">,
  projects: readonly { archived?: boolean }[],
): boolean {
  if (prefs.onboardingStatus !== "pending") return false;
  const activeProjects = projects.filter((project) => !project.archived);
  return activeProjects.length === 0;
}

/** Tests only: reset open dialog state without touching persisted preferences. */
export function resetQuickSetupForTests(): void {
  quickSetupOpen = false;
  emit();
}
