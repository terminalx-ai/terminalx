import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { agentLogins } from "@/lib/agentLogins";
import { announceReadiness, checkAgentReadiness } from "@/lib/agentReadiness";
import { onAgentSetupEnd, startAgentSetup } from "@/lib/agentSetupFlow";
import { errorMessage } from "@/lib/api";
import { privacyEnabled, subscribeDataPrivacy } from "@/lib/dataPrivacy";
import { subscribeIdleActivity, workingTabsOf } from "@/lib/idleUpdate";
import { getPrefs, subscribePrefs } from "@/lib/prefs";
import { PausableTimerMap } from "@/lib/toastHover";

/**
 * Updates of the agents' own CLIs, shared by the card in the corner, the
 * sidebar's button and Settings → Agents. The backend says which agents are
 * behind and how each is updated (`src-tauri/src/harness/updates.rs`); this
 * decides when the card shows, and in what order updates run. Nothing
 * installs until the reader asks for it.
 */
export interface AgentRelease {
  harness: string;
  name: string;
  installed: string;
  latest: string;
  behind: boolean;
  /** How it is updated from here; null when only the reader knows how it was installed. */
  offer: AgentUpdateOffer | null;
}

export interface AgentUpdateOffer {
  /** `terminal`: it may ask something, so it runs where the reader can answer. */
  action: "run" | "terminal";
  command: string;
  /** "npm", "Homebrew"; null for the agent's own installer. */
  installedWith: string | null;
  /** It replaces files a running agent still reads. */
  inPlace: boolean;
}

export type AgentUpdateRun =
  | { phase: "queued"; release: AgentRelease; now: boolean }
  | { phase: "running"; release: AgentRelease; line: string | null }
  | { phase: "done"; release: AgentRelease; version: string; openTabs: number }
  | { phase: "failed"; release: AgentRelease; reason: string; output: string };

/** An agent behind its latest release that can be updated from here. */
export type AgentUpdate = AgentRelease & { offer: AgentUpdateOffer };

export interface AgentUpdatesSnapshot {
  releases: readonly AgentRelease[];
  checkedAt: number | null;
  checking: boolean;
  /** Updates asked for since the card last closed, in the order they were asked for. */
  runs: readonly AgentUpdateRun[];
  /** The card in the corner is showing. */
  card: boolean;
  dialog: AgentUpdateDialog | null;
}

/** An update in its terminal, or what a failed one printed. */
export interface AgentUpdateDialog { kind: "terminal" | "output"; harness: string }

const FIRST_CHECK_MS = 20_000;
const EVERY_MS = 4 * 60 * 60_000;
/** Agents publish several times a week: a card for each release would be a daily nag. */
const QUIET_MS = 24 * 60 * 60_000;
/** How long the card says that everything worked. */
export const DONE_MS = 6_000;
const DISMISSED_KEY = "raccoon.agentUpdates.dismissed";

/** What the card was last closed on: releases it does not come back for, and when that was. */
interface Dismissed { at: number; seen: readonly string[] }

let snapshot: AgentUpdatesSnapshot = { releases: [], checkedAt: null, checking: false, runs: [], card: false, dialog: null };
/** The reader closed the card while updates ran: they go on without it. */
let hidden = false;
/** Views that list the updates themselves: Settings → Agents. The card would only cover them. */
let lists = 0;
let dismissed: Dismissed = readDismissed();
const listeners = new Set<() => void>();
const timers = new PausableTimerMap<"done">();
let wake: ReturnType<typeof setTimeout> | undefined;

const seenKey = (release: AgentRelease) => `${release.harness}@${release.latest}`;
const active = (run: AgentUpdateRun) => run.phase === "queued" || run.phase === "running";

function readDismissed(): Dismissed {
  try {
    const kept = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "null") as Partial<Dismissed> | null;
    if (kept && typeof kept.at === "number" && Array.isArray(kept.seen)) return { at: kept.at, seen: kept.seen.filter((key) => typeof key === "string") };
  } catch {
    // Without storage the card may show again after a restart.
  }
  return { at: 0, seen: [] };
}

export function availableUpdates({ releases }: Pick<AgentUpdatesSnapshot, "releases"> = snapshot): AgentUpdate[] {
  return releases.filter((release): release is AgentUpdate => release.behind && release.offer !== null);
}

/** How long until the card may offer these; 0 is now, null is not for these releases. */
function offerWait(updates: readonly AgentRelease[], now: number): number | null {
  if (!updates.some((update) => !dismissed.seen.includes(seenKey(update)))) return null;
  // At most a day, so a clock set back does not hold the card off for longer.
  return Math.min(QUIET_MS, Math.max(0, dismissed.at + QUIET_MS - now));
}

function set(next: Partial<AgentUpdatesSnapshot>) {
  const merged = { ...snapshot, ...next };
  const wait = getPrefs().agentUpdateNotices && !privacyEnabled() ? offerWait(availableUpdates(merged), Date.now()) : null;
  snapshot = { ...merged, card: lists === 0 && (merged.runs.length > 0 ? !hidden : wait === 0) };
  clearTimeout(wake);
  if (wait) wake = setTimeout(() => set({}), wait);
  for (const listener of [...listeners]) listener();
}

export const getAgentUpdates = () => snapshot;
export function subscribeAgentUpdates(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const useAgentUpdates = () => useSyncExternalStore(subscribeAgentUpdates, getAgentUpdates, getAgentUpdates);

/** Keep the card away while a view lists the updates, until the returned function is called. */
export function listAgentUpdates(): () => void {
  lists++;
  set({});
  return () => { lists--; set({}); };
}

export const openAgentUpdateDialog = (dialog: AgentUpdateDialog) => set({ dialog });
export const closeAgentUpdateDialog = () => set({ dialog: null });

let check: Promise<void> | null = null;
/** Counts finished updates: a check they overtook read the old versions. */
let updated = 0;

/**
 * Look for new releases. A check nobody asked for uses answers up to an hour
 * old; `fresh` asks for each one again. Joins a check already under way.
 */
export function checkAgentUpdates({ fresh = false }: { fresh?: boolean } = {}): Promise<void> {
  if (privacyEnabled()) return Promise.resolve();
  check ??= (async () => {
    set({ checking: true });
    try {
      let before: number;
      let releases: AgentRelease[];
      do {
        before = updated;
        releases = await invoke<AgentRelease[]>("agent_updates_check", { fresh });
      } while (before !== updated);
      if (!privacyEnabled()) set({ releases, checkedAt: Date.now() });
    } catch {
      // Nobody can act on a failed look-up: what was known stays.
    } finally {
      check = null;
      set({ checking: false });
    }
  })();
  return check;
}

function putRun(harness: string, next: AgentUpdateRun | null) {
  const at = snapshot.runs.findIndex((run) => run.release.harness === harness);
  const runs = [...snapshot.runs];
  if (!next) { if (at >= 0) runs.splice(at, 1); }
  else if (at >= 0) runs[at] = next;
  else runs.push(next);
  set({ runs });
}

/** The tabs a queued update waits for; 0 when it may start. */
export function waitsForTabs(run: AgentUpdateRun): number {
  return run.phase === "queued" && !run.now && run.release.offer?.inPlace ? workingTabsOf(run.release.harness) : 0;
}

/**
 * Update these agents, one after the other. One that would replace files
 * under a working tab waits for it and lets the others go first.
 */
export function updateAgents(harnesses: readonly string[]): void {
  const available = availableUpdates();
  // One that failed counts too, also when it has dropped out of the list since.
  const failed = snapshot.runs.filter((run) => run.phase === "failed" && !available.some((update) => update.harness === run.release.harness)).map((run) => run.release);
  start([...available, ...failed].filter((update) => harnesses.includes(update.harness)));
}

/**
 * Try a failed update again, by the release the failure was about: an agent
 * that no longer starts, or was updated by hand since, is not among the
 * available ones, and the reader still gets an answer.
 */
export function retryAgentUpdate(release: AgentRelease): void {
  start([release]);
}

function start(updates: readonly AgentRelease[]) {
  if (privacyEnabled()) return;
  hidden = false;
  timers.clear("done");
  for (const update of updates) {
    if (update.offer?.action !== "run") continue;
    if (snapshot.runs.some((run) => run.release.harness === update.harness && active(run))) continue;
    putRun(update.harness, { phase: "queued", release: update, now: false });
  }
  pump();
}

/** Start a waiting update though a tab is working. */
export function updateAgentNow(harness: string): void {
  const run = snapshot.runs.find((candidate) => candidate.release.harness === harness);
  if (run?.phase !== "queued") return;
  putRun(harness, { ...run, now: true });
  pump();
}

/** Update an agent in a terminal, where its package manager can ask what it needs to. */
export function updateAgentInTerminal(harness: string): void {
  void startAgentSetup(harness, "update");
}

function pump(): void {
  if (snapshot.runs.some((run) => run.phase === "running")) return;
  const next = snapshot.runs.find((run) => run.phase === "queued" && waitsForTabs(run) === 0);
  if (next) void runUpdate(next.release);
  // What is left waits for a tab: say for how many.
  else if (snapshot.runs.some(active)) set({});
}

async function runUpdate(release: AgentRelease): Promise<void> {
  const { harness } = release;
  putRun(harness, { phase: "running", release, line: null });
  await hearProgress();
  let ended: AgentUpdateRun;
  try {
    const outcome = await invoke<{ ok: boolean; version: string | null; reason: string | null; output: string }>("agent_update_run", { harness });
    ended = outcome.ok && outcome.version
      ? { phase: "done", release, version: outcome.version, openTabs: await openTabsOf(harness) }
      : { phase: "failed", release, reason: outcome.reason ?? `Still on ${release.installed}.`, output: outcome.output };
  } catch (error) {
    ended = { phase: "failed", release, reason: errorMessage(error), output: "" };
  }
  // A failure is news, also when the card was closed meanwhile.
  if (ended.phase === "failed") hidden = false;
  else took(harness, ended.version);
  putRun(harness, ended);
  // Settings and the model lists read the new version.
  void checkAgentReadiness(harness).then((value) => announceReadiness(harness, value));
  pump();
  settle();
}

/** `harness` is on `version` now, so it is offered no more. */
function took(harness: string, version: string) {
  updated++;
  set({ releases: snapshot.releases.map((release) => release.harness === harness ? { ...release, installed: version, behind: false, offer: null } : release) });
}

/** Tabs whose agent runs, and so still runs the old version. */
async function openTabsOf(harness: string): Promise<number> {
  try {
    return (await agentLogins.tabs(harness)).length;
  } catch {
    return 0;
  }
}

/** Once every update has ended well the card goes by itself; a failure stays until it is closed. */
function settle() {
  const { runs } = snapshot;
  if (runs.length === 0 || runs.some((run) => run.phase !== "done")) return;
  if (hidden) set({ runs: [] });
  else timers.schedule("done", DONE_MS, () => set({ runs: [] }));
}

/**
 * Close the card. Updates under way go on; releases it offered do not bring
 * it back, a newer one does, a day later at the earliest.
 */
export function dismissAgentUpdates(): void {
  timers.clear("done");
  dismissed = { at: Date.now(), seen: availableUpdates().map(seenKey) };
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissed));
  } catch {
    // Then it shows again after a restart.
  }
  hidden = true;
  set({ runs: snapshot.runs.filter(active) });
}

let progress: Promise<void> | null = null;
function hearProgress(): Promise<void> {
  progress ??= listen<{ harness: string; line: string }>("agent_update_progress", ({ payload }) => {
    const run = snapshot.runs.find((candidate) => candidate.release.harness === payload.harness);
    if (run?.phase === "running") putRun(payload.harness, { ...run, line: payload.line });
  }).then(() => {}, () => {});
  return progress;
}

let started = false;
/** Look a little after launch, so it does not slow the start down, and every few hours from then on. */
export function startAgentUpdateChecks(): void {
  if (started) return;
  started = true;
  const look = () => { if (getPrefs().agentUpdateNotices) void checkAgentUpdates(); };
  setTimeout(look, FIRST_CHECK_MS);
  setInterval(look, EVERY_MS);
  let notices = getPrefs().agentUpdateNotices;
  subscribePrefs(() => {
    const now = getPrefs().agentUpdateNotices;
    if (now === notices) return;
    notices = now;
    set({});
    look();
  });
  subscribeIdleActivity(() => { if (snapshot.runs.some((run) => run.phase === "queued")) pump(); });
  subscribeDataPrivacy(() => { if (privacyEnabled()) set({ releases: [], runs: snapshot.runs.filter((run) => run.phase !== "queued") }); });
  // An update in a terminal ended: what it left installed says whether it worked.
  onAgentSetupEnd((_, step) => { if (step === "update") void checkAgentUpdates(); });
}

/** For tests: forget what was found, asked for and closed. */
export function resetAgentUpdates(): void {
  timers.clearAll();
  hidden = false;
  dismissed = readDismissed();
  set({ releases: [], checkedAt: null, runs: [], dialog: null });
}
