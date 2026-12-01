import { privacyEnabled, subscribeDataPrivacy } from "@/lib/dataPrivacy";
import { useSyncExternalStore } from "react";
import { check, type Update } from "@/lib/nativeUpdater";
import { relaunch } from "@tauri-apps/plugin-process";
import { errorMessage, localRuntime, type LocalRuntimeWorkItem } from "@/lib/api";
import { getPrefs, subscribePrefs } from "@/lib/prefs";
import { fileManager, isMac, isWindows } from "@/lib/platform";
import { isAppIdleForUpdate, subscribeIdleActivity } from "@/lib/idleUpdate";
import { dismissErrorKey, showError } from "@/lib/errorToasts";
import {
  classifyUpdateFailure,
  formatDownloadStopped,
  openManualDownload,
  plainInstallError,
  revealInstalledApp,
} from "@/lib/updateErrors";

/**
 * The app's own update, shared by every place that shows it: the sidebar's
 * Update button, the card in the corner, and Settings → About. Checked a
 * little after launch and then every few hours, so an update is seen without
 * going to look for it; nothing installs until the reader says so.
 *
 * The update brings the runtime with it (#766). The runtime outlives the app,
 * so the relaunched app replaces it with the one it came with; what that
 * would cut short is asked about here, before installing, once, and the
 * relaunched app follows the answer (`update_plan.rs`).
 */
export type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "none" }
  | { kind: "available"; update: Update }
  /** Moving to the update's runtime would stop `work` in runtime `epoch`: Update now, or when they're done. `unkept`: the same, as the runtime names it, when it is handed over (#765). */
  | { kind: "choosing"; update: Update; epoch: string; work: string[]; unkept: LocalRuntimeWorkItem[] }
  | { kind: "installing"; version: string; pct: number }
  | { kind: "error"; message: string };

/** Update now stops what was listed; Update when they're done waits for it, by itself. */
export type UpdateChoice = "now" | "whenDone";

export interface UpdateFailure {
  stage: "check" | "download" | "install";
  message: string;
  /** Human-readable explanation shown in toasts and on About. */
  summary: string;
  targetVersion: string | null;
  stoppedPct?: number;
}

const FIRST_CHECK_MS = 15_000;
const EVERY_MS = 4 * 60 * 60 * 1000;
const DISMISSED_KEY = "raccoon.update.dismissed";
const CHECKING_TOAST_KEY = "update:already-checking";
const FAILURE_TOAST_KEY = "update:failure";

let state = { kind: "idle" } as UpdateState;
let dismissed: string | null = readDismissed();
let lastAvailable: Update | null = null;
let lastFailure: UpdateFailure | null = null;
let lastInstallFailure: UpdateFailure | null = null;
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export interface UpdateSnapshot {
  state: UpdateState;
  dismissed: string | null;
  lastFailure: UpdateFailure | null;
  lastInstallFailure: UpdateFailure | null;
  retryableVersion: string | null;
}

/** What React reads: replaced on every change, the corner card's dismissal included. */
let snapshot: UpdateSnapshot = { state, dismissed, lastFailure, lastInstallFailure, retryableVersion: null };

// Retire discovered updates and deferred choices on activation. An off/on
// round trip cannot resume an earlier check or installation decision.
let privacyGeneration = 0;
subscribeDataPrivacy(() => {
  if (privacyEnabled()) {
    ++privacyGeneration;
    lastAvailable = null;
    lastFailure = null;
    lastInstallFailure = null;
    dismissErrorKey(CHECKING_TOAST_KEY);
    dismissErrorKey(FAILURE_TOAST_KEY);
    emit({ kind: "idle" });
  }
});
const admitted = (generation: number) => !privacyEnabled() && generation === privacyGeneration;

function publish() {
  snapshot = {
    state,
    dismissed,
    lastFailure,
    lastInstallFailure,
    retryableVersion: lastAvailable?.version ?? null,
  };
  for (const listener of listeners) listener();
}

function readDismissed(): string | null {
  try {
    return localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

function emit(next: UpdateState) {
  state = next;
  publish();
}

export function getUpdateState(): UpdateState {
  return state;
}

export function getUpdateFailure(): UpdateFailure | null {
  return lastFailure;
}

export function getLastInstallFailure(): UpdateFailure | null {
  return lastInstallFailure;
}

/**
 * Ask the update server. `quiet` is the background check: it never replaces
 * an update already found, or one installing, with "checking", and a failure
 * leaves what was known (the reader did not ask, so it is not theirs to read).
 * Asking for a manual check while one is already running raises the
 * "Already checking for updates" toast and starts no second check (PRO-304).
 */
export async function checkForUpdate({ quiet = false }: { quiet?: boolean } = {}): Promise<UpdateState> {
  if (privacyEnabled()) return state;
  if (state.kind === "checking") {
    if (!quiet) {
      showError("Wait for the current update check to finish", undefined, {
        title: "Already checking for updates",
        key: CHECKING_TOAST_KEY,
        tone: "warning",
        copy: false,
      });
    }
    return state;
  }
  if (state.kind === "installing" || state.kind === "choosing") return state;
  if (quiet && state.kind === "available") return state;
  const before = state;
  const generation = privacyGeneration;
  if (!quiet) {
    lastFailure = null;
    emit({ kind: "checking" });
  }
  try {
    const update = await check({ headers: { "X-Raccoon-Channel": getPrefs().updateChannel } });
    if (!admitted(generation)) return state;
    dismissErrorKey(CHECKING_TOAST_KEY);
    if (update?.version) {
      lastAvailable = update;
      lastFailure = null;
      emit({ kind: "available", update });
      void maybeInstallWhenIdle();
    } else {
      lastAvailable = null;
      lastFailure = null;
      emit({ kind: "none" });
    }
  } catch (error) {
    if (!admitted(generation)) return state;
    dismissErrorKey(CHECKING_TOAST_KEY);
    const message = errorMessage(error);
    if (!quiet) {
      lastFailure = { stage: "check", message, summary: "Couldn't check for updates", targetVersion: null };
    }
    emit(quiet ? before : { kind: "error", message });
  }
  return state;
}

/** What the relaunched app is to do with the runtime attached now. */
interface RuntimePlan { epoch: string; forced: boolean; quietSince: number | null; stop: LocalRuntimeWorkItem[] }

/**
 * Install the update found and relaunch into it, with its runtime. When
 * moving to that runtime would cut nothing short it just installs, and the
 * relaunched app moves as it attaches. Otherwise nothing installs yet: the
 * card lists what would stop, for {@link chooseUpdate}. A runtime that cannot
 * be read is not asked about: the relaunched app waits until nothing it runs
 * would be cut short, and says so.
 */
export async function installUpdate(): Promise<void> {
  if (privacyEnabled()) return;
  const update = state.kind === "available"
    ? state.update
    : state.kind === "error" && lastAvailable
      ? lastAvailable
      : null;
  if (!update) return;
  const generation = privacyGeneration;
  lastFailure = null;
  dismissErrorKey(FAILURE_TOAST_KEY);
  emit({ kind: "installing", version: update.version, pct: 0 });
  const reading = await localRuntime.work().catch((error: unknown) => {
    console.warn(`TerminalX update: ${errorMessage(error)}`);
    return null;
  });
  if (!admitted(generation)) return;
  if (reading && reading.work.length > 0) {
    emit({ kind: "choosing", update, epoch: reading.epoch, work: reading.work, unkept: reading.unkept ?? [] });
    return;
  }
  await install(update, reading && { epoch: reading.epoch, forced: false, quietSince: reading.readAt, stop: [] }, generation);
}

/** Retry the failed download or install, re-checking first if no update handle is held (PRO-304). */
export async function retryUpdateInstall(): Promise<void> {
  if (privacyEnabled()) return;
  if (state.kind === "available" || (state.kind === "error" && lastAvailable)) {
    await installUpdate();
    return;
  }
  const checked = await checkForUpdate();
  if (checked.kind === "available") {
    await installUpdate();
  }
}

/** The answer to what installing would cut short, or `null` to not update now. */
export async function chooseUpdate(choice: UpdateChoice | null): Promise<void> {
  if (privacyEnabled() || state.kind !== "choosing") return;
  const { update, epoch, unkept } = state;
  if (!choice) {
    emit({ kind: "available", update });
    return;
  }
  emit({ kind: "installing", version: update.version, pct: 0 });
  // Update now stops what the card listed, and, handed over, nothing else.
  await install(update, { epoch, forced: choice === "now", quietSince: null, stop: choice === "now" ? unkept : [] }, privacyGeneration);
}

async function install(update: Update, plan: RuntimePlan | null, generation: number, windows = isWindows): Promise<void> {
  if (!admitted(generation)) return;
  // Left for the relaunched app. Without it, that app waits by itself until nothing would be cut short, and says so:
  // the app is installed either way, and is relaunched into. A plan holds only for a newer app opened within minutes,
  // so one left by an install that then failed is never used.
  const leavePlan = async () => {
    if (plan) await localRuntime.planUpdate(plan.epoch, plan.forced, plan.quietSince, plan.stop).catch((error: unknown) => console.warn(`TerminalX update: ${errorMessage(error)}`));
  };
  let total = 0;
  let got = 0;
  let pct = 0;
  let downloaded = false;
  try {
    await update.downloadAndInstall((event) => {
      if (!admitted(generation)) return;
      if (event.event === "Started") total = event.data.contentLength ?? 0;
      else if (event.event === "Progress") {
        got += event.data.chunkLength;
        if (total) {
          pct = Math.min(100, Math.round((got / total) * 100));
          emit({ kind: "installing", version: update.version, pct });
        }
      } else if (event.event === "Finished") {
        downloaded = true;
      }
    // On Windows the installer ends this app before the install returns: the plan is left between download and install,
    // and the handover below is the relaunched app's.
    }, windows ? async () => {
      downloaded = true;
      if (admitted(generation)) await leavePlan();
    } : undefined);
    if (!admitted(generation)) return;
    lastFailure = null;
    lastInstallFailure = null;
    dismissErrorKey(FAILURE_TOAST_KEY);
    if (!windows) await leavePlan();
    // The runtime moves to the update's own now, before the relaunch, so
    // the app that opens finds it running and has nothing to update. What
    // is not done in the few seconds this takes is the relaunched app's.
    if (plan && admitted(generation)) {
      emit({ kind: "installing", version: update.version, pct: 100 });
      await localRuntime.handOverInstalled(plan.epoch, plan.forced ? plan.stop : []).catch((error: unknown) => console.warn(`TerminalX update: ${errorMessage(error)}`));
    }
    if (admitted(generation)) await relaunch();
  } catch (error) {
    if (!admitted(generation)) return;
    const { stage, raw } = classifyUpdateFailure(error, downloaded);
    const summary = stage === "download"
      ? formatDownloadStopped(pct, got, total)
      : plainInstallError(raw);
    const failure: UpdateFailure = {
      stage,
      message: raw,
      summary,
      targetVersion: update.version,
      ...(stage === "download" ? { stoppedPct: pct } : {}),
    };
    lastAvailable = update;
    lastFailure = failure;
    if (stage === "install") {
      lastInstallFailure = failure;
      const revealLabel = isMac ? "Show in Finder" : `Show in ${fileManager}`;
      showError(summary, raw, {
        title: "Update install failed",
        key: FAILURE_TOAST_KEY,
        tone: "error",
        actions: [
          { label: revealLabel, icon: "external", keepOpen: true, run: () => revealInstalledApp() },
          { label: "Try again", icon: "retry", primary: true, run: () => retryUpdateInstall() },
        ],
      });
    } else {
      showError(summary, raw, {
        title: "Update download failed",
        key: FAILURE_TOAST_KEY,
        tone: "error",
        actions: [
          { label: "Try again", icon: "retry", primary: true, run: () => retryUpdateInstall() },
          { label: "Download from terminalx.ai", icon: "external", keepOpen: true, run: () => openManualDownload() },
        ],
      });
    }
    emit({ kind: "error", message: raw });
  }
}

/** "Later" on the corner card: it stays away for this version; the sidebar button stays. */
export function dismissUpdateNotice(version: string) {
  dismissed = version;
  try {
    localStorage.setItem(DISMISSED_KEY, version);
  } catch {
    /* the card simply comes back next launch */
  }
  publish();
}

/** Every change of the app's update state, outside React (a machine asking this Mac to update reports each step, PRO-354). */
export function subscribeUpdate(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useUpdate(): {
  state: UpdateState;
  noticeDismissed: boolean;
  lastFailure: UpdateFailure | null;
  lastInstallFailure: UpdateFailure | null;
  retryableVersion: string | null;
} {
  const current = useSyncExternalStore(
    __subscribe_listeners,
    () => snapshot,
    () => snapshot,
  );
  return {
    state: current.state,
    noticeDismissed: current.state.kind === "available" && current.dismissed === current.state.update.version,
    lastFailure: current.lastFailure,
    lastInstallFailure: current.lastInstallFailure,
    retryableVersion: current.retryableVersion,
  };
}

let idleInstallPending = false;

/**
 * When "Restart to update when idle" is on (PRO-147 / PRO-304), install an
 * available update automatically once no tab is working or holding a queued
 * message, and the local runtime confirms nothing is in flight.
 */
export async function maybeInstallWhenIdle(): Promise<boolean> {
  if (idleInstallPending || privacyEnabled()) return false;
  if (!getPrefs().restartToUpdateWhenIdle) return false;
  if (state.kind !== "available") return false;
  if (!isAppIdleForUpdate()) return false;
  const generation = privacyGeneration;
  const update = state.update;
  idleInstallPending = true;
  try {
    const reading = await localRuntime.work().catch((error: unknown) => {
      console.warn(`TerminalX update: ${errorMessage(error)}`);
      return null;
    });
    if (!admitted(generation) || state.kind !== "available" || state.update !== update) return false;
    if (!getPrefs().restartToUpdateWhenIdle || !isAppIdleForUpdate()) return false;
    if (reading && reading.work.length > 0) return false;
    emit({ kind: "installing", version: update.version, pct: 0 });
    await install(update, reading && { epoch: reading.epoch, forced: false, quietSince: reading.readAt, stop: [] }, generation);
    return true;
  } finally {
    idleInstallPending = false;
  }
}

subscribePrefs(() => {
  if (getPrefs().restartToUpdateWhenIdle && state.kind === "available") {
    void maybeInstallWhenIdle();
  }
});

subscribeIdleActivity(() => {
  if (getPrefs().restartToUpdateWhenIdle && state.kind === "available") {
    void maybeInstallWhenIdle();
  }
});

let started = false;

/** Start the background checks, once per window. Development builds have no updates to find. */
export function startUpdateChecks() {
  if (started || import.meta.env.DEV) return;
  started = true;
  window.setTimeout(() => void checkForUpdate({ quiet: true }), FIRST_CHECK_MS);
  window.setInterval(() => void checkForUpdate({ quiet: true }), EVERY_MS);
}
