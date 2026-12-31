import { privacyEnabled, subscribeDataPrivacy } from "@/lib/dataPrivacy";
import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, closeWorkspaceConnections, closeWorkspaceConnectionsIn, errorMessage, type AccountStatus } from "@/lib/api";
import { registerAccountRoles, roleAskStamp } from "@/lib/accountRoles";
import { isMultiOrg, keptCloudOrgs, mayStartCloudSessions } from "@/lib/multiOrg";
import { dropCloudAgentsIn, setCloudAgentAccount } from "@/lib/cloudAgents";
import { closeCloudConnectionsIn, resetCloudConnections } from "@/lib/cloudConnections";
import { dropCloudTerminalsIn, resetCloudTerminals } from "@/lib/cloudTerminals";
import { forgetPendingCreates, setPendingCreateUser } from "@/lib/cloudCreate";
import { forgetOtherSetups, forgetSetups } from "@/lib/organizationSetup";
import { claimCloudMirrorOwner, purgeCloudMirrors } from "@/lib/cloudMirror";
import { dropCollabIn, resetCollab } from "@/lib/cloudCollab";
import { featureFlagEnabled, featureFlags } from "@/lib/featureFlags";
import { forgetOrganizationRoster, invalidateOrganizationRoster, setRosterContext } from "@/lib/organizationRoster";
import { resetPeople } from "@/lib/cloudPeople";
import { dropEditors } from "@/lib/editors";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { pruneCloudPins } from "@/lib/cloudPins";
import { showError } from "@/lib/errorToasts";
import { resetCloudFiles, resetCloudFilesIn } from "@/lib/workspaceFiles";

export interface AccountState {
  status: AccountStatus;
  ready: boolean;
  busy: boolean;
  /** The dev app's sign-in dialog is up, asking for the browser's link (a bare dev binary cannot be opened by it). */
  pasteLink?: boolean;
}

const signedOut: AccountStatus = {
  state: "signed-out",
  identity: null,
  expiresAt: null,
  lastError: null,
};

let state: AccountState = { status: signedOut, ready: false, busy: false };
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
let refreshTimer: number | null = null;
let refreshTimerTransient = false;
let transientRetryAction: (() => void) | null = null;
let transientRefreshRetries = 0;
const TRANSIENT_RETRY_BASE_MS = 5_000;
const TRANSIENT_RETRY_MAX_MS = 60_000;

function set(patch: Partial<AccountState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

/** The status as the native side last reported it; `state.status` is this with newer role signals applied. */
let reported: AccountStatus = signedOut;

/**
 * Who owns the local mirrors on this computer, as the mirror module takes
 * it: the account's own id (the user and cloud profile, never the email,
 * which can change or be reused), `null` when nobody is signed in, and
 * `undefined` when that is not known. A saved session that could not be
 * read (a Keychain failure at launch; the native side says so with
 * `sessionUnreadable`) is not a sign-out: nothing may be removed on the
 * strength of it. A signed-out status that merely carries an error (a
 * sign-in that timed out) is a real signed-out.
 */
export function mirrorOwnerOf(status: AccountStatus): string | null | undefined {
  if (status.state === "signed-in") return status.context?.account || undefined;
  if (status.state === "signed-out") return status.sessionUnreadable ? undefined : null;
  return undefined;
}

function applyStatus(status: AccountStatus) {
  // What a list implied about one account's role says nothing about another's.
  if (status.identity?.email !== reported.identity?.email) roleHints.clear();
  reported = status;
  // Before anything reacts to the change: agent tabs opened from now on read and write this account's cache.
  setCloudAgentAccount(status.state === "signed-in" ? (status.context?.account ?? null) : null);
  status = withRoleHints(status);
  const change = cloudChange(state.status, status);
  if (change.kind === "all") {
    // A new account (or, without every organization live, a new default
    // organization) never reuses cloud connections, or what they cached,
    // from the previous one.
    resetCloudConnections();
    closeWorkspaceConnections();
    resetCloudTerminals();
    resetCollab();
    resetPeople();
    resetCloudFiles();
    dropEditors((entry) => !!entry.source);
  } else {
    // Every member organization is live (CS-18): a change of the default
    // organization closes nothing; only an organization the user left loses
    // its connections and what they cached.
    for (const orgId of change.left) dropCloudOrg(orgId);
  }
  for (const orgId of leftMemberships(state.status, status)) {
    forgetOrganizationRoster(orgId);
    forgetCloudOrg(orgId, status.state === "signed-in" ? (status.identity?.email ?? null) : null);
  }
  // Signing out here (not a launch that finds nobody signed in, and never a
  // Keychain read failure) forgets the setup records: they name organizations
  // and hold a prepared prompt.
  const realSignOut = state.status.state === "signed-in" && status.state === "signed-out" && !status.sessionUnreadable;
  if (realSignOut) forgetOtherSetups(null);
  // Local mirrors of cloud workspaces (PRO-25) go with the access to them:
  // all of them at sign-out, an organization's when the person leaves it.
  // Whoever is signed in now owns the mirrors on this computer. One made
  // under another account, or left by a sign-out while the app was closed,
  // is removed when this account (or nobody) is first reported.
  // The email is passed only so an owner recorded before the account id was
  // used can be recognised as the same person's and rewritten.
  void claimCloudMirrorOwner(mirrorOwnerOf(status), status.state === "signed-in" ? (status.identity?.email ?? null) : null);
  if (realSignOut) void purgeCloudMirrors(() => false);
  else {
    const left = new Set(leftMemberships(state.status, status));
    if (left.size > 0) void purgeCloudMirrors((orgId) => !left.has(orgId));
  }
  syncRosterContext(status);
  if (status.context?.account && status.context.account === state.status.context?.account &&
      status.identity?.name !== state.status.identity?.name) {
    for (const org of status.organizations ?? []) invalidateOrganizationRoster(org.id, { refreshCached: true });
  }
  followUser(status);
  set({ status, ready: true });
  scheduleRefresh(status);
}

/** A read already in flight can return the snapshot from before a name-change event. */
function applyReadStatus(status: AccountStatus, atRequest: AccountStatus) {
  const latest = reported;
  if (latest.identity && status.identity && latest.context?.account &&
      latest.context.account === status.context?.account && latest.context.account === atRequest.context?.account &&
      status.identity.name === atRequest.identity?.name && latest.identity.name !== status.identity.name) {
    status = { ...status, identity: { ...status.identity, name: latest.identity.name } };
  }
  applyStatus(status);
}

/** Retire cached reads and polling while privacy disables cloud work, including live policy changes. */
function syncRosterContext(status: AccountStatus) {
  setRosterContext(status.identity?.organizationId ?? null, status.context?.revision ?? "",
    privacyEnabled() ? [] : status.organizations?.filter((org) => featureFlagEnabled(status, featureFlags.teamRoster, org.id)).map((org) => org.id) ?? []);
}

export function displayNameError(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a display name.";
  if (trimmed.length > 100) return "Display names must be 100 characters or fewer.";
  return null;
}

export const DISPLAY_NAME_UNSUPPORTED = "display_name_unsupported";

function reportDisplayNameSavedForPreviousAccount() {
  showError("", "", {
    title: "Your display name was saved for your previous account.",
    tone: "success",
    stays: true,
  });
  return null;
}

export async function updateDisplayName(name: string, contextRevision: string): Promise<{ name: string; organization: string | null } | null> {
  const invalid = displayNameError(name);
  if (invalid) throw new Error(invalid);
  if (privacyEnabled()) throw new Error("Turn off data privacy mode to edit your display name.");
  const changed = "Your account changed while saving. Open the editor and try again.";
  const before = reported;
  if (before.context?.revision !== contextRevision) throw new Error(changed);

  let result: AccountStatus;
  try {
    result = await invoke<AccountStatus>("account_update_display_name", { name: name.trim(), contextRevision });
  } catch (failure) {
    if (errorMessage(failure) === "display_name_saved_for_previous_account") {
      return reportDisplayNameSavedForPreviousAccount();
    }
    throw failure;
  }
  const latest = reported;
  if (!latest.identity || latest.context?.account !== before.context.account) {
    return reportDisplayNameSavedForPreviousAccount();
  }
  if (!result.identity?.name || result.context?.account !== before.context.account) throw new Error(changed);
  // The native event usually arrived first. If it hasn't, update only the name
  // so newer roles, capabilities or other account details stay intact.
  if (latest.context?.revision === result.context?.revision &&
      latest.identity.name === before.identity?.name && latest.identity.name !== result.identity.name) {
    applyStatus({ ...latest, identity: { ...latest.identity, name: result.identity.name } });
  }
  const status = state.status;
  const organization = status.organizations?.find((org) => org.id === status.identity?.organizationId && !org.isPersonal)?.name ?? null;
  return { name: result.identity.name, organization };
}

/** Apply the server-confirmed removal through the same membership cleanup as role refresh.
 * Never select a replacement organization or apply a late result to another account. */
export async function deleteOrganization(confirmation: { organizationId: string; contextRevision: string; confirmationName: string }): Promise<void> {
  const before = state.status;
  if (before.state !== "signed-in" || before.context?.revision !== confirmation.contextRevision || !before.context.account) {
    throw { code: "account_context_changed" };
  }
  const result = await api.organizationDelete(confirmation.organizationId, confirmation.contextRevision, confirmation.confirmationName);
  if (state.status.state !== "signed-in" || state.status.context?.account !== before.context.account ||
      result.status.context?.account !== before.context.account) throw { code: "account_context_changed_after_send" };
  // Native status events may already have applied the removal or a later selection.
  // Read today's snapshot rather than overwrite them with an earlier command result.
  const observed = state.status;
  let latest = observed === before ? result.status : observed;
  try { latest = await api.accountStatus(); } catch { /* Committed deletion is still a success. */ }
  if (state.status.context?.account !== before.context.account) throw { code: "account_context_changed_after_send" };
  if (state.status === observed && latest.context?.account === before.context.account) {
    applyStatus(result.fresh ? latest : {
      ...latest,
      lastError: latest.lastError ?? "Organization deleted. The organization list and capabilities could not be refreshed; refresh the account before starting more cloud work.",
    });
  }
}

/** Close one organization's cloud connections and drop what they cached in memory. */
function dropCloudOrg(orgId: string) {
  forgetOrganizationRoster(orgId);
  closeCloudConnectionsIn(orgId);
  closeWorkspaceConnectionsIn(orgId);
  dropCloudTerminalsIn(orgId);
  resetCloudFilesIn(orgId);
  dropCloudAgentsIn(orgId);
  dropCollabIn(orgId);
  const prefix = `cloud:${orgId}:`;
  dropEditors((entry) => !!entry.source && (entry.source.startsWith(prefix) || entry.sessionId.startsWith(prefix)));
}

const CLOUD_PREFS = ["cloudPinned", "cloudProjects", "cloudBlankProjects"] as const;

/** Drop the per-organization cloud prefs (and pins) of organizations `keep` does not name. */
function pruneCloudPrefs(keep: (orgId: string) => boolean) {
  const prefs = getPrefs();
  const patch: Partial<Record<(typeof CLOUD_PREFS)[number], Record<string, string[]>>> = {};
  for (const key of CLOUD_PREFS) {
    const current = prefs[key] ?? {};
    if (Object.keys(current).every(keep)) continue;
    patch[key] = Object.fromEntries(Object.entries(current).filter(([orgId]) => keep(orgId)));
  }
  if (Object.keys(patch).length) setPrefs(patch);
  // Pinned cloud projects are kept by the app since #1403; they go with the rest.
  void pruneCloudPins(keep).catch((cause) => console.warn("Could not forget the cloud pins of organizations left", cause));
}

/**
 * Drop personal sidebar sections (`cloudSections`): of organizations `keep`
 * does not name, and, when `user` is given, every other account's.
 */
function pruneCloudSections(keep: (orgId: string) => boolean, user?: string) {
  const all = getPrefs().cloudSections ?? {};
  const next: typeof all = {};
  for (const [who, orgs] of Object.entries(all)) {
    if (user !== undefined && who !== user) continue;
    const kept = Object.fromEntries(Object.entries(orgs).filter(([orgId]) => keep(orgId)));
    if (Object.keys(kept).length) next[who] = kept;
  }
  if (JSON.stringify(next) !== JSON.stringify(all)) setPrefs({ cloudSections: next });
}

/** What is left of an organization the user left: its pending creates (with their prompts) and its sidebar prefs. */
function forgetCloudOrg(orgId: string, user: string | null) {
  forgetPendingCreates((_user, organizationId) => organizationId === orgId);
  if (user) forgetSetups(user, (organizationId) => organizationId === orgId);
  pruneCloudPrefs((id) => id !== orgId);
  pruneCloudSections((id) => id !== orgId);
}

/** Organizations the same signed-in account was a member of and no longer is. Unknown lists count as unchanged. */
export function leftMemberships(before: AccountStatus, after: AccountStatus): string[] {
  if (before.state !== "signed-in" || after.state !== "signed-in" || !before.organizations || !after.organizations) return [];
  if (before.identity?.email !== after.identity?.email) return [];
  const members = new Set(after.organizations.map((org) => org.id));
  if (after.identity?.organizationId) members.add(after.identity.organizationId);
  return before.organizations.map((org) => org.id).filter((orgId) => !members.has(orgId));
}

const LAST_USER_KEY = "terminalx.cloud.lastUser";

/**
 * Scope pending creates to the signed-in user, and when a different user
 * signs in on this Mac, remove the previous user's pending creates and the
 * sidebar prefs of organizations the new user is not a member of. Signing
 * out removes nothing: the same user may sign in again.
 */
function followUser(status: AccountStatus) {
  const user = status.state === "signed-in" ? (status.identity?.email ?? null) : null;
  setPendingCreateUser(user);
  if (!user) return;
  let last: string | null = null;
  try {
    last = localStorage.getItem(LAST_USER_KEY);
  } catch {
    /* storage unavailable */
  }
  if (last === user) return;
  // Pending creates of anyone else (and unscoped ones from before) go, and
  // so do their organization setup records.
  forgetPendingCreates((owner) => last !== null && owner !== user);
  if (last !== null) forgetOtherSetups(user);
  if (last !== null && status.organizations) {
    const members = new Set(status.organizations.map((org) => org.id));
    pruneCloudPrefs((orgId) => members.has(orgId));
    // Another person's own layout is theirs: it does not stay for the next one on this Mac.
    pruneCloudSections((orgId) => members.has(orgId), user);
  }
  try {
    localStorage.setItem(LAST_USER_KEY, user);
  } catch {
    /* storage unavailable */
  }
}

function scopeOf(status: AccountStatus): string | null {
  return status.state === "signed-in" ? (status.context?.scope ?? null) : null;
}

/**
 * What a status change means for cloud state. Without the capability on
 * either side, today's rule: any change of the scope (user, profile or
 * default organization) drops everything. With it on both sides, only a new
 * user or profile drops everything, and an organization that left the
 * membership list is dropped alone.
 */
export function cloudChange(before: AccountStatus, after: AccountStatus): { kind: "all" } | { kind: "orgs"; left: string[] } {
  const account = (status: AccountStatus) => status.context?.account ?? status.context?.scope ?? null;
  const both = isMultiOrg(before) && isMultiOrg(after);
  if (both ? account(before) !== account(after) : scopeOf(before) !== scopeOf(after)) return { kind: "all" };
  // Organizations no longer kept: one the user left, or (the server dropped
  // the capability) every one but the default. Without the capability on
  // either side and the same scope, nothing is left.
  const kept = keptCloudOrgs(after);
  return { kind: "orgs", left: [...keptCloudOrgs(before)].filter((orgId) => !kept.has(orgId)) };
}

function clearRefreshTimer() {
  if (refreshTimer != null && typeof window !== "undefined") window.clearTimeout(refreshTimer);
  refreshTimer = null;
  refreshTimerTransient = false;
  transientRetryAction = null;
  transientRefreshRetries = 0;
}

function scheduleTransientRetry(run: () => void) {
  if (typeof window === "undefined") return;
  // Always point an active transient timer at the latest recovery action so
  // a state transition (e.g. boot IPC error -> native sessionUnreadable event)
  // never fires a stale no-op callback.
  transientRetryAction = run;
  // Keep an already-scheduled transient retry timer instead of resetting it on
  // unrelated status updates (such as a role-refresh poll).
  if (refreshTimer != null && refreshTimerTransient) return;
  if (refreshTimer != null) window.clearTimeout(refreshTimer);
  // Retry promptly with bounded exponential backoff (5s -> 10s -> 20s -> 40s -> 60s)
  // so transient server-restart drops, Keychain read failures, or startup IPC errors
  // recover cleanly without turning a transient failure into a local sign-out.
  const delay = Math.min(TRANSIENT_RETRY_BASE_MS * 2 ** transientRefreshRetries, TRANSIENT_RETRY_MAX_MS);
  refreshTimerTransient = true;
  refreshTimer = window.setTimeout(() => {
    const action = transientRetryAction;
    transientRetryAction = null;
    refreshTimer = null;
    refreshTimerTransient = false;
    transientRefreshRetries = Math.min(transientRefreshRetries + 1, 4);
    action?.();
  }, delay);
}

function scheduleRefresh(status: AccountStatus) {
  if (typeof window === "undefined") return;
  if (privacyEnabled()) {
    clearRefreshTimer();
    return;
  }

  // A saved session that could not be read from the system credential store
  // is not a sign-out: keep retrying with bounded backoff so a transient
  // Keychain lock or post-update hiccup recovers automatically.
  if (status.state === "signed-out" && status.sessionUnreadable) {
    scheduleTransientRetry(() => void refreshAccount());
    return;
  }

  if (status.state !== "signed-in" || status.expiresAt == null) {
    clearRefreshTimer();
    return;
  }

  const untilRefresh = status.expiresAt - Date.now() - 60_000;
  if (untilRefresh > 0) {
    clearRefreshTimer();
    const delay = Math.min(untilRefresh, 2_147_000_000);
    refreshTimer = window.setTimeout(() => {
      refreshTimer = null;
      refreshTimerTransient = false;
      void refreshAccount();
    }, delay);
    return;
  }

  scheduleTransientRetry(() => void refreshAccount());
}

/** For stores outside React (the cloud catalog). */
export function getAccount(): AccountState {
  return state;
}

export function subscribeAccount(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAccount(): AccountState {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => state,
    () => state,
  );
}

let statusListened = false;
let privacySubscribed = false;
let windowListenersAttached = false;
let bootCompleted = false;
let bootFlight: Promise<void> | null = null;

function attachWindowListeners() {
  if (windowListenersAttached) return;
  windowListenersAttached = true;
  // A silent token refresh can bring new organizations, capabilities or a
  // new active organization; the native side announces it, and a focus
  // re-reads it too, in case an announcement was missed.
  if (typeof window !== "undefined") window.addEventListener("focus", refreshOnFocus);
  // Nothing is refused when someone is added back to an organization (or
  // accepts an invite in the browser), so while the window can be seen the
  // list is also read again about once a minute, and when it is shown again.
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", refreshWhenShown);
  if (typeof window !== "undefined") window.setInterval(refreshWhileVisible, VISIBLE_REFRESH_MS);
}

export function bootAccount(): Promise<void> {
  if (bootCompleted) return Promise.resolve();
  if (bootFlight) return bootFlight;
  const flight: Promise<void> = (async () => {
    try {
      if (!statusListened) {
        await listen<AccountStatus>("account_status", (event) => {
          bootCompleted = true;
          applyStatus(event.payload);
        });
        statusListened = true;
      }
      if (!privacySubscribed) {
        subscribeDataPrivacy(() => {
          syncRosterContext(state.status);
          set({ status: { ...state.status } });
          scheduleRefresh(state.status);
          if (!privacyEnabled()) {
            if (!bootCompleted) void bootAccount();
            else { void refreshAccount(); void refreshAccountRoles(true); }
          }
        });
        privacySubscribed = true;
      }
      attachWindowListeners();
      applyStatus(await api.accountStatus());
      bootCompleted = true;
      // The saved session's organizations and roles are as old as its last
      // token refresh (or the last launch): read them again, without holding up the first paint.
      void refreshAccountRoles(true);
    } catch (error) {
      attachWindowListeners();
      set({ status: { ...signedOut, lastError: errorMessage(error) }, ready: true });
      scheduleTransientRetry(() => void bootAccount());
    }
  })().finally(() => {
    if (bootFlight === flight) bootFlight = null;
  });
  bootFlight = flight;
  return flight;
}

const FOCUS_REFRESH_MS = 5_000;
let lastFocusRefresh = 0;
function refreshOnFocus() {
  const now = Date.now();
  if (now - lastFocusRefresh < FOCUS_REFRESH_MS) return;
  lastFocusRefresh = now;
  if (!bootCompleted) {
    void bootAccount();
    return;
  }
  if (reported.state === "signed-out" && reported.sessionUnreadable) {
    void refreshAccount();
    return;
  }
  // The status, and (at most once a minute, throttled natively) the
  // organizations and roles from the server.
  void refreshAccountRoles();
}

/** How often the organizations are read again while the window is visible; the native side reads the server at most once a minute. */
export const VISIBLE_REFRESH_MS = 60_000;

function windowVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function refreshWhenShown() {
  if (windowVisible()) refreshOnFocus();
}

function refreshWhileVisible() {
  // A hidden window, or nobody signed in, asks for nothing.
  if (!windowVisible() || reported.state !== "signed-in") return;
  void refreshAccountRoles();
}

// ---- Organizations and roles ------------------------------------------------

/** The `roleAskStamp()` of the roles read the server last answered: its place among the reads and the lists asked for. */
let rolesAskedAt = 0;
let rolesFlight: Promise<void> | null = null;
let rolesFlightFresh = false;

export function refreshAccountRoles(force = false): Promise<void> {
  if (privacyEnabled()) return Promise.resolve();
  if (rolesFlight) {
    // A forced read that found a throttled one running asks again after it.
    const running = rolesFlight;
    return force ? running.then(() => (rolesFlightFresh ? undefined : refreshAccountRoles(true))) : running;
  }
  const askedAt = roleAskStamp();
  const atRequest = reported;
  const flight: Promise<void> = api
    .accountRefreshRoles(force)
    .then((result) => {
      rolesFlightFresh = result?.fresh === true;
      if (!result?.status) return;
      if (rolesFlightFresh) {
        rolesAskedAt = askedAt;
        // The server's answer is newer than what any list asked for before it implied.
        for (const [orgId, hint] of roleHints) if (hint.at < askedAt) roleHints.delete(orgId);
      }
      applyReadStatus(result.status, atRequest);
    })
    .catch(() => {
      // The roles shown stay the last known ones; the next trigger asks again.
      rolesFlightFresh = false;
    })
    .finally(() => {
      if (rolesFlight === flight) rolesFlight = null;
    });
  rolesFlight = flight;
  return flight;
}

/** Per organization, what a workspace list newer than the account's roles says: whether this person manages it. */
const roleHints = new Map<string, { manages: boolean; at: number }>();

/** The status with the role a newer workspace list implies, until the account service is read again. */
function withRoleHints(status: AccountStatus): AccountStatus {
  if (status.state !== "signed-in" || !status.organizations || !roleHints.size) return status;
  let changed = false;
  const organizations = status.organizations.map((org) => {
    const hint = roleHints.get(org.id);
    if (!hint || hint.at < rolesAskedAt) return org;
    const manages = org.role === "owner" || org.role === "admin";
    if (manages === hint.manages) return org;
    changed = true;
    // Which of owner or admin a promotion made is the account service's to say; admin until it answers.
    return { ...org, role: hint.manages ? "admin" : "member" };
  });
  return changed ? { ...status, organizations } : status;
}

/**
 * What a workspace list says about this person's role (see `accountRoles`).
 * `askedAt` is the `roleAskStamp()` taken when the list was asked for: a list
 * asked for before the roles last answered were says nothing new. Stamps are
 * never equal, so two asked in the same millisecond are still in order.
 */
export function noteListedOrgRole(orgId: string, manages: boolean | null, askedAt: number) {
  if (manages === null || askedAt < rolesAskedAt) return;
  const known = mayStartCloudSessions(reported, orgId);
  if (known === null) return;
  if (known === manages) {
    if (roleHints.delete(orgId)) set({ status: withRoleHints(reported) });
    return;
  }
  roleHints.set(orgId, { manages, at: askedAt });
  set({ status: withRoleHints(reported) });
  void refreshAccountRoles(true);
}

// How the API layer (a refused call) and the catalog (a list) reach this store; see `accountRoles`.
registerAccountRoles({ refresh: (force) => refreshAccountRoles(force), listed: noteListedOrgRole });

let statusFlight: Promise<void> | null = null;
export function refreshAccount(): Promise<void> {
  if (statusFlight) return statusFlight;
  const atRequest = reported;
  return (statusFlight = api
    .accountStatus()
    .then((status) => applyReadStatus(status, atRequest))
    .catch((error) => set({ status: { ...state.status, lastError: errorMessage(error) }, ready: true }))
    .finally(() => {
      statusFlight = null;
      scheduleRefresh(state.status);
    }));
}

export async function signIn(): Promise<void> {
  set({ busy: true, status: { ...state.status, lastError: null } });
  try {
    applyStatus(await api.accountSignIn());
    // Run with `tauri dev`, the app is a bare binary: the browser's Open TerminalX Dev button cannot reach it, so it
    // asks for that button's link straight away. A built app is opened by the button and asks nothing.
    if (import.meta.env.DEV) set({ pasteLink: true });
  } catch (error) {
    set({ status: { ...state.status, lastError: errorMessage(error) }, ready: true });
  } finally {
    set({ busy: false });
  }
}

export async function signInWithSso(organizationId: string, connectionId?: string | null): Promise<void> {
  set({ busy: true, status: { ...state.status, lastError: null } });
  try {
    applyStatus(await api.accountSignInSso(organizationId, connectionId));
    if (import.meta.env.DEV) set({ pasteLink: true });
  } catch (error) {
    set({ status: { ...state.status, lastError: errorMessage(error) }, ready: true });
  } finally {
    set({ busy: false });
  }
}

export async function cancelSignIn(): Promise<void> {
  try {
    applyStatus(await api.accountCancelSignIn());
  } catch {
    // Ignore when already idle or unavailable in test mocks.
  }
}

/** Puts away the dev app's sign-in link dialog; the sign-in itself stays under way. */
export function closePasteLink(): void {
  set({ pasteLink: false });
}

/** Brings the dev app's sign-in link dialog back for the sign-in under way, without starting another. */
export function openPasteLink(): void {
  set({ pasteLink: true });
}

/**
 * Finishes the sign-in under way with the link the browser's Open button
 * carries, pasted here because the button could not open this app (a
 * development build has no URL scheme for it). Resolves to the problem, if
 * the link was not this sign-in's; the exchange itself reports as a delivered
 * link's does, through the account status.
 */
export async function pasteSignInLink(link: string): Promise<string | null> {
  try {
    await api.accountPasteCallback(link);
    return null;
  } catch (error) {
    return errorMessage(error);
  }
}

export async function signOut(): Promise<void> {
  set({ busy: true });
  try {
    applyStatus(await api.accountSignOut());
  } catch (error) {
    set({ status: { ...state.status, lastError: errorMessage(error) } });
  } finally {
    set({ busy: false });
  }
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
