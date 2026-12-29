import { useSyncExternalStore } from "react";
import { getPrefs, setPrefs, type OnboardingStatus, type Prefs } from "@/lib/prefs";

/**
 * Whether the setup guide is up, and at which step.
 *
 * It is one guide in two places: Home shows it by itself on a first run (`useSetupGuideHeld`), and Settings, Help and
 * the command palette open it over whatever is there (`openQuickSetup`).
 *
 * Persistence lives in `settings.json#preferences.onboardingStatus` via `prefs.ts`:
 * - `"pending"`   -> Home shows the guide while there is no project yet
 * - `"completed"` -> user finished it; it never shows by itself again
 * - `"dismissed"` -> user skipped it; Home keeps a quiet way back until there is a project
 *
 */
let quickSetupOpen = false;
/** Home is showing the guide. Adding a project swaps Home's screen for another, and the guide has to go on there. */
let held = false;
/** How many copies of the guide are on screen now; `held` stays while a person looks at something else. */
let onScreen = 0;
export type SetupStepId = "agent" | "project" | "access" | "task";
interface SetupProgress {
  /** The step a person went back to. */
  picked: SetupStepId | null;
  /** Step 1 was passed without an agent that is ready. */
  agentPassed: boolean;
  accessChosen: boolean;
}
/** Kept here so that it outlives the screen the guide is on. */
let progress: SetupProgress = { picked: null, agentPassed: false, accessChosen: false };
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

export function useSetupGuideHeld(): boolean {
  return useSyncExternalStore(subscribe, () => held, () => false);
}

/** Home's guide is on screen, until the returned function is called. It is held until it is finished or skipped. */
export function holdSetupGuide(): () => void {
  onScreen++;
  if (!held) {
    held = true;
    emit();
  }
  return () => { onScreen--; };
}

/** The guide is on screen: adding a project goes on with it instead of opening the composer. */
export function setupGuideUp(): boolean {
  return onScreen > 0 || quickSetupOpen;
}

export function useSetupProgress(): SetupProgress {
  return useSyncExternalStore(subscribe, () => progress, () => progress);
}

export function setSetupProgress(next: Partial<SetupProgress>): void {
  progress = { ...progress, ...next };
  emit();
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

function letGo() {
  held = false;
  progress = { picked: null, accessChosen: false, agentPassed: false };
  emit();
}

/** The guide is finished: remember it and take it away. */
export function completeQuickSetup(): void {
  letGo();
  setPrefs({ onboardingStatus: "completed" });
  closeQuickSetup();
}

/** Skipped, or closed: remember it unless it was finished before, and take it away. */
export function dismissQuickSetup(): void {
  letGo();
  const current: OnboardingStatus = getPrefs().onboardingStatus;
  if (current === "pending") {
    setPrefs({ onboardingStatus: "dismissed" });
  }
  closeQuickSetup();
}

/** Whether Home shows the guide by itself: never finished or skipped, and nothing to work on yet. */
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
  letGo();
}
