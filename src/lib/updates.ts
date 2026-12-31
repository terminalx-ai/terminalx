import { privacyEnabled, subscribeDataPrivacy } from "@/lib/dataPrivacy";
import { useSyncExternalStore } from "react";
import { check, type Update } from "@/lib/nativeUpdater";
import { relaunch } from "@tauri-apps/plugin-process";
import { errorMessage, localRuntime, type LocalRuntimeWorkItem } from "@/lib/api";
import { confirmInApp } from "@/lib/confirm";
import { unsavedAnywhere } from "@/lib/editors";
import { getPrefs, setPrefs, subscribePrefs } from "@/lib/prefs";
import { fileManager, isMac, isWindows } from "@/lib/platform";
import { isAppIdleForUpdate, subscribeIdleActivity } from "@/lib/idleUpdate";
import { dismissErrorKey, showError } from "@/lib/errorToasts";
import {
  NoUpdateFeed,
  classifyUpdateFailure,
  formatDownloadStopped,
  openManualDownload,
  plainInstallError,
  revealInstalledApp,
} from "@/lib/updateErrors";
import {
  evaluateCanaryEligibility,
  evaluateChannelDowngrade,
  invokeEvaluateReleaseRollout,
  invokePlanRemoteUpdate,
  type CanaryEligibilitySummary,
  type DowngradeWarning,
  type OrgUpdatePolicy,
  type ReleaseChannel,
  type RemoteUpdatePhase,
  type RemoteUpdatePlanRequest,
  type RemoteUpdatePlanResponse,
  type RolloutEvaluationResult,
} from "@/lib/releaseSafety";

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
  /** No update information for this system: it cannot be said that this is the latest. */
  | { kind: "noFeed" }
  | { kind: "available"; update: Update }
  /** Moving to the update's runtime would stop `work` in runtime `epoch`: Update now, or when they're done. `unkept`: the same, as the runtime names it, when it is handed over (#765). */
  | { kind: "choosing"; update: Update; epoch: string; work: string[]; unkept: LocalRuntimeWorkItem[] }
  | { kind: "installing"; version: string; pct: number }
  | { kind: "error"; message: string };

/** Only the explicit stop choice allows the update to interrupt listed work. */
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
const INSTALL_ID_KEY = "raccoon.update.installId";
const CHECKING_TOAST_KEY = "update:already-checking";
const FAILURE_TOAST_KEY = "update:failure";

let state = { kind: "idle" } as UpdateState;
let dismissed: string | null = readDismissed();
let lastAvailable: Update | null = null;
let lastFailure: UpdateFailure | null = null;
let lastInstallFailure: UpdateFailure | null = null;
let lastRolloutResult: RolloutEvaluationResult | null = null;
let remoteUpdatePhase: RemoteUpdatePhase | null = null;
let deferredRolloutReason: string | null = null;
/** When the update server last answered: what is said about versions is from then. */
let checkedAt: number | null = null;
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export interface UpdateRolloutGuardResult {
  allowed: boolean;
  canary: CanaryEligibilitySummary | null;
  downgrade: DowngradeWarning | null;
  reason: string | null;
}

export interface UpdateSnapshot {
  state: UpdateState;
  dismissed: string | null;
  lastFailure: UpdateFailure | null;
  lastInstallFailure: UpdateFailure | null;
  retryableVersion: string | null;
  lastRolloutResult: RolloutEvaluationResult | null;
  remoteUpdatePhase: RemoteUpdatePhase | null;
  deferredRolloutReason: string | null;
  checkedAt: number | null;
}

/** What React reads: replaced on every change, the corner card's dismissal included. */
let snapshot: UpdateSnapshot = {
  state,
  dismissed,
  lastFailure,
  lastInstallFailure,
  retryableVersion: null,
  lastRolloutResult: null,
  remoteUpdatePhase: null,
  deferredRolloutReason: null,
  checkedAt,
};

// Retire discovered updates and deferred choices on activation. An off/on
// round trip cannot resume an earlier check or installation decision.
let privacyGeneration = 0;
subscribeDataPrivacy(() => {
  if (privacyEnabled()) {
    ++privacyGeneration;
    lastAvailable = null;
    lastFailure = null;
    lastInstallFailure = null;
    lastRolloutResult = null;
    remoteUpdatePhase = null;
    deferredRolloutReason = null;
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
    lastRolloutResult,
    remoteUpdatePhase,
    deferredRolloutReason,
    checkedAt,
  };
  for (const listener of listeners) listener();
}

export function getOrCreateInstallId(): string {
  try {
    const existing = localStorage.getItem(INSTALL_ID_KEY);
    if (existing && existing.trim().length > 0) return existing.trim();
    const generated =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `tx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(INSTALL_ID_KEY, generated);
    return generated;
  } catch {
    return "terminalx-desktop-local";
  }
}

export function getLastRolloutResult(): RolloutEvaluationResult | null {
  return lastRolloutResult;
}

export function getRemoteUpdatePhase(): RemoteUpdatePhase | null {
  return remoteUpdatePhase;
}

export function getDeferredRolloutReason(): string | null {
  return deferredRolloutReason;
}

export function setRemoteUpdatePhase(phase: RemoteUpdatePhase | null): void {
  remoteUpdatePhase = phase;
  publish();
}

/**
 * Evaluates PRO-618 canary eligibility (5% SHA-256 bucket + 24h cooldown) and
 * SemVer / channel downgrade protection before surfacing or installing a release.
 */
export function evaluateUpdateRolloutGuard(params: {
  installId?: string;
  currentVersion?: string | null;
  targetVersion: string;
  currentChannel?: ReleaseChannel;
  targetChannel?: ReleaseChannel;
  publishedAt?: string | null;
  now?: string | Date;
  manualCheck?: boolean;
  urgentSecurityFix?: boolean;
  allowDowngradeWithReset?: boolean;
  orgPolicy?: OrgUpdatePolicy | null;
}): UpdateRolloutGuardResult {
  const currentChannel = params.currentChannel ?? getPrefs().updateChannel;
  const targetChannel = params.targetChannel ?? currentChannel;

  const downgrade = params.currentVersion
    ? evaluateChannelDowngrade({
        currentVersion: params.currentVersion,
        fromChannel: currentChannel,
        targetVersion: params.targetVersion,
        toChannel: targetChannel,
        allowDowngradeWithReset: params.allowDowngradeWithReset ?? false,
      })
    : null;

  const canary = params.publishedAt
    ? evaluateCanaryEligibility({
        installId: params.installId ?? getOrCreateInstallId(),
        targetVersion: params.targetVersion,
        targetChannel,
        publishedAt: params.publishedAt,
        now: params.now,
        canaryThresholdBps: params.orgPolicy?.canaryPercentageBps ?? undefined,
        cooldownHours: params.orgPolicy?.postPublishCooldownHours ?? undefined,
        manualCheck: params.manualCheck,
        urgentSecurityFix: params.urgentSecurityFix,
      })
    : null;

  if (downgrade?.blocked) {
    return {
      allowed: false,
      canary,
      downgrade,
      reason: downgrade.resetWarning,
    };
  }

  if (canary && !canary.eligible) {
    return {
      allowed: false,
      canary,
      downgrade,
      reason: canary.reason,
    };
  }

  return {
    allowed: true,
    canary,
    downgrade,
    reason: null,
  };
}

/**
 * Switches the preferred release channel, blocking `beta -> stable` or SemVer
 * downgrades unless the caller explicitly sets `allowDowngradeWithReset: true`.
 */
export function switchUpdateChannel(
  nextChannel: ReleaseChannel,
  options: {
    currentVersion?: string | null;
    targetVersion?: string | null;
    allowDowngradeWithReset?: boolean;
  } = {},
): { changed: boolean; downgrade: DowngradeWarning | null } {
  const fromChannel = getPrefs().updateChannel;
  if (nextChannel === fromChannel) {
    return { changed: false, downgrade: null };
  }
  const downgrade =
    options.currentVersion && options.targetVersion
      ? evaluateChannelDowngrade({
          currentVersion: options.currentVersion,
          fromChannel,
          targetVersion: options.targetVersion,
          toChannel: nextChannel,
          allowDowngradeWithReset: options.allowDowngradeWithReset ?? false,
        })
      : null;

  if (downgrade?.blocked) {
    return { changed: false, downgrade };
  }

  setPrefs({ updateChannel: nextChannel });
  return { changed: true, downgrade };
}

/**
 * Queries the Rust `evaluate_release_rollout` command (PRO-618) and stores the
 * result in the shared update snapshot.
 */
export async function evaluateDesktopRollout(params: {
  installId?: string;
  currentVersion: string;
  targetVersion?: string;
  currentChannel?: ReleaseChannel;
  targetChannel?: ReleaseChannel;
  publishedAt?: string;
  manualCheck?: boolean;
  urgentSecurityFix?: boolean;
  allowDowngradeWithReset?: boolean;
  orgPolicy?: OrgUpdatePolicy | null;
}): Promise<RolloutEvaluationResult | null> {
  if (privacyEnabled()) return null;
  const generation = privacyGeneration;
  const channel = params.currentChannel ?? getPrefs().updateChannel;
  try {
    const result = await invokeEvaluateReleaseRollout({
      installId: params.installId ?? getOrCreateInstallId(),
      currentVersion: params.currentVersion,
      currentChannel: channel,
      targetVersion: params.targetVersion ?? params.currentVersion,
      targetChannel: params.targetChannel ?? channel,
      publishedAt: params.publishedAt ?? new Date().toISOString(),
      manualCheck: params.manualCheck ?? true,
      urgentSecurityFix: params.urgentSecurityFix ?? false,
      allowDowngradeWithReset: params.allowDowngradeWithReset ?? false,
      orgPolicy: params.orgPolicy ?? null,
    });
    if (!admitted(generation) || !result) return null;
    lastRolloutResult = result;
    publish();
    return result;
  } catch {
    return null;
  }
}

/**
 * Runs the 2-phase mobile-triggered remote desktop update planner (`plan_remote_update`)
 * and publishes the resulting phase (`prepared` / `draining` / `readyToApply` / `rejected`).
 */
export async function planDesktopRemoteUpdate(
  request: RemoteUpdatePlanRequest,
): Promise<RemoteUpdatePlanResponse | null> {
  if (privacyEnabled()) return null;
  const generation = privacyGeneration;
  try {
    const response = await invokePlanRemoteUpdate(request);
    if (!admitted(generation) || !response) return null;
    remoteUpdatePhase = response.applied ?? response.prepared;
    publish();
    return response;
  } catch (error) {
    if (!admitted(generation)) return null;
    remoteUpdatePhase = { phase: "rejected", reason: errorMessage(error) };
    publish();
    return null;
  }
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
export async function checkForUpdate({
  quiet = false,
  currentVersion,
  allowDowngradeWithReset = false,
  orgPolicy = null,
}: {
  quiet?: boolean;
  currentVersion?: string;
  allowDowngradeWithReset?: boolean;
  orgPolicy?: OrgUpdatePolicy | null;
} = {}): Promise<UpdateState> {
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
  const channel = getPrefs().updateChannel;
  try {
    const update = await check({ headers: { "X-Raccoon-Channel": channel } });
    if (!admitted(generation) || channel !== getPrefs().updateChannel) return state;
    dismissErrorKey(CHECKING_TOAST_KEY);
    checkedAt = Date.now();
    if (update?.version) {
      const metadata = update as Update & { date?: string | null; publishedAt?: string | null };
      const publishedAt = metadata.publishedAt ?? metadata.date ?? null;
      const guard = evaluateUpdateRolloutGuard({
        currentVersion,
        targetVersion: update.version,
        currentChannel: channel,
        targetChannel: channel,
        publishedAt,
        manualCheck: !quiet,
        allowDowngradeWithReset,
        orgPolicy,
      });
      if (!guard.allowed) {
        deferredRolloutReason = guard.reason;
        lastAvailable = null;
        lastFailure = null;
        emit(quiet ? before : { kind: "none" });
        return state;
      }
      deferredRolloutReason = null;
      lastAvailable = update;
      lastFailure = null;
      emit({ kind: "available", update });
      void maybeInstallWhenIdle();
    } else {
      deferredRolloutReason = null;
      lastAvailable = null;
      lastFailure = null;
      emit({ kind: "none" });
    }
  } catch (error) {
    if (!admitted(generation) || channel !== getPrefs().updateChannel) return state;
    dismissErrorKey(CHECKING_TOAST_KEY);
    if (error instanceof NoUpdateFeed) {
      deferredRolloutReason = null;
      lastAvailable = null;
      lastFailure = null;
      emit({ kind: "noFeed" });
      return state;
    }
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

/** What a person agreed to lose by the restart of the install under way. */
let agreedLoss: string | null = null;
let asking = false;

/** Whether the app may restart: nothing unsaved goes with it, or the person says that it may. */
async function mayRestart(): Promise<boolean> {
  const loss = await unsavedAnywhere();
  if (!loss || loss === agreedLoss) return true;
  const agreed = await confirmInApp({ title: "Restart to update now?", body: loss, action: "Restart anyway", cancel: "Not now", destructive: true });
  if (agreed) agreedLoss = loss;
  return agreed;
}

/** Downloaded, but not installed: something is unsaved. */
class NotNow extends Error {}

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
  if (!update || asking) return;
  const generation = privacyGeneration;
  const found = state;
  agreedLoss = null;
  asking = true;
  try {
    if (!(await mayRestart()) || !admitted(generation) || state !== found) return;
  } finally {
    asking = false;
  }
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

async function install(update: Update, plan: RuntimePlan | null, generation: number, unattended = false, windows = isWindows): Promise<void> {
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
    }, async () => {
      // The download can take minutes, and a file may have been changed meanwhile.
      if (unattended ? await unsavedAnywhere() : !(await mayRestart())) throw new NotNow();
      if (!windows) return;
      downloaded = true;
      if (admitted(generation)) await leavePlan();
    });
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
    if (error instanceof NotNow) {
      // The one that was found is used up by its download.
      emit({ kind: "idle" });
      void checkForUpdate({ quiet: true });
      return;
    }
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
  lastRolloutResult: RolloutEvaluationResult | null;
  remoteUpdatePhase: RemoteUpdatePhase | null;
  deferredRolloutReason: string | null;
  checkedAt: number | null;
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
    lastRolloutResult: current.lastRolloutResult,
    remoteUpdatePhase: current.remoteUpdatePhase,
    deferredRolloutReason: current.deferredRolloutReason,
    checkedAt: current.checkedAt,
  };
}

let idleInstallPending = false;
let idleRetry: number | undefined;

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
    const [reading, unsaved] = await Promise.all([localRuntime.work().catch((error: unknown) => {
      console.warn(`TerminalX update: ${errorMessage(error)}`);
      return null;
    }), unsavedAnywhere()]);
    if (!admitted(generation) || state.kind !== "available" || state.update !== update || asking) return false;
    if (!getPrefs().restartToUpdateWhenIdle || !isAppIdleForUpdate()) return false;
    // During reconnection the window can be empty while agents are working.
    // And nobody is asked about unsaved files here: it waits until they are saved.
    if (!reading || reading.work.length > 0 || unsaved) {
      // Reconnection and background task completion may leave the visible tabs unchanged.
      idleRetry ??= window.setTimeout(() => {
        idleRetry = undefined;
        void maybeInstallWhenIdle();
      }, 30_000);
      return false;
    }
    emit({ kind: "installing", version: update.version, pct: 0 });
    await install(update, { epoch: reading.epoch, forced: false, quietSince: reading.readAt, stop: [] }, generation, true);
    return true;
  } finally {
    idleInstallPending = false;
  }
}

let channelOfState = getPrefs().updateChannel;

/** What was found, or known, is about the channel it was asked of. An install under way goes on. */
function followChannel() {
  const channel = getPrefs().updateChannel;
  if (channel === channelOfState) return;
  channelOfState = channel;
  if (state.kind === "installing") return;
  const known = state.kind !== "idle";
  lastAvailable = null;
  lastFailure = null;
  lastInstallFailure = null;
  deferredRolloutReason = null;
  dismissErrorKey(FAILURE_TOAST_KEY);
  emit({ kind: "idle" });
  if (known) void checkForUpdate();
}

subscribePrefs(() => {
  followChannel();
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
