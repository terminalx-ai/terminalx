import type { ReadMarker } from "@/lib/cloudInbox";
import { forgetCloudReadMarkers, reconcileCloudReadMarker } from "@/lib/cloudReadMarkers";
import { privacyEnabled, subscribeDataPrivacy } from "@/lib/dataPrivacy";
import { useSyncExternalStore } from "react";
import type { RuntimeIssuePipeline, RuntimeSession } from "@terminalx/portable/workspace";
import { normalizeRepositoryIdentity } from "@terminalx/portable/repositoryIdentity";
import {
  api,
  closeWorkspaceConnection,
  type AccountStatus,
  type CloudCatalogFeed,
  type CloudCatalogOrganization,
  type CloudSelectedRepository,
  type CloudWorkspace,
  type CloudWorkspaceList,
  type CloudWorkspaceListItem,
  type CloudWorkspaceQuota,
  type CloudWorkspaceRepositoryInput,
  type CloudWorkspaceSnapshot,
  type OrganizationSummary,
} from "@/lib/api";
import { learnCloudProviders } from "@/lib/cloudProviders";
import { getAccount, refreshAccount, subscribeAccount } from "@/lib/account";
import { noteListedOrgRole, refreshAccountRoles, roleAskStamp } from "@/lib/accountRoles";
import { isMultiOrg } from "@/lib/multiOrg";
import { phaseOf, settled } from "@/lib/cloudCreate";
import { reconcileCloudAttention } from "@/lib/cloudAttention";
import { failedStart, forgetDeletedCloudWorkspaces, isArchived, isOpen, machineReachable, machineRunning, machineStarting, purgeTombstones, resuming, type PurgeNotice } from "@/lib/cloudLifecycle";
import { closeCloudConnection, noteCloudWorkspaceListed } from "@/lib/cloudConnections";
import { purgeCloudMirrors } from "@/lib/cloudMirror";
import { onAccessChanged } from "@/lib/cloudCollab";
import { cloudAgentsAccessDenied, denyCloudAgentsWorkspace, resetCloudAgents, setCloudAgentsAccess } from "@/lib/cloudAgents";
import { dropCloudTerminals } from "@/lib/cloudTerminals";
import { dropEditors } from "@/lib/editors";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { cloudProjectKey, cloudWorkspaceKey, type CloudProject, type CloudWorkspaceNode } from "@/types/target";

/**
 * The cloud catalog (PRO-57): per organization, its workspaces, selected
 * repositories, tombstones and quota, kept in one store every surface reads
 * and saved per user so a relaunch renders it before the network answers.
 *
 * - Looking never costs money. Nothing here attaches to a workspace or
 *   resumes one: the store only lists (`cloudWorkspaces`,
 *   `cloudWorkspaceRepositories`) and, for a tombstone, purges what this
 *   desktop kept.
 * - An error never replaces valid cached data: a failed refresh keeps the
 *   rows and says when they were last known.
 * - Every cloud-enabled member organization is listed and polled on a server
 *   that authorizes desktop cloud routes by membership (CS-18,
 *   `cloud.desktop.multi-org.v1`). On an older server only the default
 *   (active) organization is, and the others keep what was saved for them.
 * - `createMemory` is what this desktop recorded when it created a workspace:
 *   the repositories it was built from, so it is placed under its project on a
 *   server that does not list them yet (S1).
 */

export interface OrgCatalog {
  orgId: string;
  workspaces: CloudWorkspaceListItem[];
  /** The organization's selected repositories; null until first listed. */
  repositories: CloudSelectedRepository[] | null;
  repositoriesAt: number | null;
  /** The organization's slots as the last list counted them; a limit is absent where there is none (PRO-371). */
  quota: CloudWorkspaceQuota | null;
  /** When the workspace list last answered; null for never. */
  fetchedAt: number | null;
  /**
   * When the list now shown was asked for (this launch only). What it says
   * was true no earlier than this, so something learned later than it (a
   * revocation seen live) is not contradicted by it.
   */
  requestedAt?: number | null;
  /** `cache` until this launch's first list answers. */
  source: "cache" | "live";
  /** Why the last refresh failed; the rows above are then last known. */
  error: string | null;
  /** Per workspace id, the sessions last read from its runtime (CS-8), so a stopped workspace still lists them. */
  sessions: Record<string, CachedWorkspaceSessions>;
  /** Per workspace id, the issue pipelines last read from its runtime (#433), so a stopped workspace's issues still show them. */
  pipelines?: Record<string, CachedWorkspacePipelines>;
}

/** A workspace's issue pipelines as its runtime last reported them (`pipeline/1`). */
export interface CachedWorkspacePipelines {
  pipelines: RuntimeIssuePipeline[];
  /** Reviewer identity survives history eviction and reviewer replacement. Workspace-local IDs. */
  reviewerSessionIds?: string[];
  at: number;
}

/** A workspace's session list as its runtime last reported it. Paths in it are VM paths. */
export interface CachedWorkspaceSessions {
  sessions: RuntimeSession[];
  /** The runtime's capabilities when it was read; decides which session actions show. */
  capabilities: string[] | null;
  at: number;
}

export interface CreateMemoryEntry {
  /** Repository identities, primary first. */
  repositories: string[];
  createdAt: number;
}

export interface CloudCatalogState {
  /** Authenticated native catalog viewer; not persisted or inferred from roles. */
  viewerUserId?: string;
  /** Whose catalog this is (the account email); null while signed out. */
  owner: string | null;
  /** The account context revision the saved file is fenced by. */
  revision: string | null;
  /** The saved catalog was read (or there was none). */
  loaded: boolean;
  orgs: Record<string, OrgCatalog>;
  /** `${orgId}:${workspaceId}` → what this desktop created it from. */
  createMemory: Record<string, CreateMemoryEntry>;
  /** What went with a workspace deleted elsewhere, until dismissed. */
  notices: PurgeNotice[];
}

let inboxRevision = 0;
let catalogIdentity: string | null = null;
let catalogGeneration = 0;

const EMPTY: CloudCatalogState = { owner: null, revision: null, loaded: false, orgs: {}, createMemory: {}, notices: [] };

let state: CloudCatalogState = EMPTY;
const listeners = new Set<() => void>();

function set(next: CloudCatalogState, persist = true) {
  state = next;
  for (const listener of listeners) listener();
  if (persist) scheduleSave();
}

export function getCloudCatalog(): CloudCatalogState {
  return state;
}

export function subscribeCloudCatalog(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCloudCatalog(): CloudCatalogState {
  return useSyncExternalStore(subscribeCloudCatalog, getCloudCatalog, getCloudCatalog);
}

// ---- Organizations ---------------------------------------------------------

/** Organizations with cloud workspaces enabled, as the desktop session reports them (PRO-69). */
export function cloudOrganizations(status: AccountStatus): OrganizationSummary[] {
  if (privacyEnabled()) return [];
  if (status.state !== "signed-in") return [];
  return (status.organizations ?? []).filter((org) => org.cloud?.enabled === true);
}

/**
 * The organizations whose sections are live: listed, polled and able to open
 * sessions. Every cloud-enabled one on a server with the capability (CS-18);
 * otherwise the default organization only, as before.
 */
export function liveCloudOrgIds(status: AccountStatus): string[] {
  if (privacyEnabled()) return [];
  const enabled = cloudOrganizations(status).map((org) => org.id);
  if (isMultiOrg(status)) return enabled;
  const orgId = defaultOrgId(status);
  return orgId && enabled.includes(orgId) ? [orgId] : [];
}

/**
 * The organization to name in a cloud call: the given one on a server that
 * authorizes by membership (the native side checks it against the membership
 * list), and none (the active organization, exactly as before) otherwise.
 */
export function cloudOrgArg(orgId: string | null | undefined): string | null {
  return orgId && isMultiOrg(getAccount().status) ? orgId : null;
}

/** Today's active organization: the one the server lists workspaces for. */
export function defaultOrgId(status: AccountStatus): string | null {
  if (status.state !== "signed-in" || !status.identity) return null;
  if (status.identity.organizationId) return status.identity.organizationId;
  const name = status.identity.organization;
  return (name && status.organizations?.find((org) => org.name === name)?.id) || null;
}

// ---- Placement -------------------------------------------------------------

export interface CloudPlacement {
  /**
   * Shown: repositories with a non-archived workspace, those the user pinned
   * or added, and blank projects (workspaces with no repository, and blank
   * projects added but not created yet).
   */
  projects: CloudProject[];
  /** Other selected repositories: what "+ Add project" offers. */
  more: CloudProject[];
  /** Archived workspaces, only ever under the organization's "Archived workspaces". */
  archived: CloudWorkspaceNode[];
}

function memoryKey(orgId: string, workspaceId: string): string {
  return `${orgId}:${workspaceId}`;
}

/**
 * A blank project's identity: `blank/<name>`, lower case. It has a slash, so
 * its key (`cloud:<orgId>:blank/<name>`) is a project key and never parses as
 * a workspace key. A blank project is known by its workspace's name, which is
 * what every device sees once it is created.
 */
export function blankIdentity(name: string): string {
  return `blank/${name.trim().toLowerCase()}`;
}

export function isBlankIdentity(identity: string): boolean {
  return identity.startsWith("blank/");
}

function selectedIdentity(repository: CloudSelectedRepository): string | null {
  return normalizeRepositoryIdentity(repository.cloneUrl) ?? normalizeRepositoryIdentity(`github.com/${repository.fullName}`);
}

/**
 * Where a workspace belongs: its primary repository from the server's list
 * (S1) when the server sends one, else from what this desktop recorded when
 * it created it, else nowhere (a blank project named after it). A server that
 * lists the field with no repositories means no repository: blank.
 */
export function repositoryOf(
  item: CloudWorkspaceListItem,
  memory: Record<string, CreateMemoryEntry>,
): { identity: string; fullName: string | null; placedBy: "server" | "createMemory" } | null {
  const listed = item.workspace.repositories;
  if (Array.isArray(listed)) {
    const primary = listed.find((repository) => repository.primary) ?? listed[0];
    const identity = primary ? (normalizeRepositoryIdentity(primary.identity) ?? normalizeRepositoryIdentity(primary.cloneUrl)) : null;
    return identity ? { identity, fullName: primary?.fullName ?? null, placedBy: "server" } : null;
  }
  const remembered = memory[memoryKey(item.workspace.orgId, item.workspace.id)]?.repositories[0];
  return remembered ? { identity: remembered, fullName: null, placedBy: "createMemory" } : null;
}

export function lastActivity(workspace: CloudWorkspace): number {
  return workspace.lastActivityAt ?? workspace.updatedAt ?? workspace.createdAt ?? 0;
}

function byActivity(a: CloudWorkspaceNode, b: CloudWorkspaceNode): number {
  return lastActivity(b.item.workspace) - lastActivity(a.item.workspace);
}

/** `owner/name` from `host/owner/name`. */
function nameOfIdentity(identity: string): string {
  return identity.split("/").slice(1).join("/");
}

export function placeCloudProjects(
  org: Pick<OrgCatalog, "orgId" | "workspaces" | "repositories">,
  memory: Record<string, CreateMemoryEntry>,
  options: { pinned?: readonly string[]; added?: readonly string[]; blank?: readonly string[] } = {},
): CloudPlacement {
  const pinned = new Set(options.pinned ?? []);
  const added = new Set(options.added ?? []);
  const selected = new Map<string, string>();
  for (const repository of org.repositories ?? []) {
    const identity = selectedIdentity(repository);
    if (identity && !selected.has(identity)) selected.set(identity, repository.fullName);
  }
  // Until the organization's repositories are known, nothing reads "not accessible".
  const known = org.repositories !== null;
  const projects = new Map<string, CloudProject>();
  const project = (identity: string, fullName: string | null, blank = false): CloudProject => {
    let found = projects.get(identity);
    if (!found) {
      found = {
        key: cloudProjectKey(org.orgId, identity),
        orgId: org.orgId,
        identity,
        fullName: blank ? (fullName ?? identity.slice("blank/".length)) : (selected.get(identity) ?? fullName ?? nameOfIdentity(identity)),
        selected: blank || !known || selected.has(identity),
        pinned: pinned.has(identity),
        blank,
        workspaces: [],
      };
      projects.set(identity, found);
    }
    return found;
  };
  const archived: CloudWorkspaceNode[] = [];
  for (const item of org.workspaces) {
    const repository = repositoryOf(item, memory);
    const node: CloudWorkspaceNode = { key: cloudWorkspaceKey(org.orgId, item.workspace.id), item, placedBy: repository?.placedBy ?? null };
    if (isArchived(item.workspace)) archived.push(node);
    else if (repository) project(repository.identity, repository.fullName).workspaces.push(node);
    // No repository: a blank project, known by the workspace's name.
    else project(blankIdentity(item.workspace.name), item.workspace.name.trim(), true).workspaces.push(node);
  }
  // Pinned and added projects show while their repository is selected (or before the selection is known).
  for (const identity of [...pinned, ...added]) if (!isBlankIdentity(identity) && (selected.has(identity) || !known)) project(identity, null);
  for (const name of options.blank ?? []) if (name.trim()) project(blankIdentity(name), name.trim(), true);
  const more: CloudProject[] = [];
  for (const [identity, fullName] of selected) {
    if (projects.has(identity)) continue;
    more.push({ key: cloudProjectKey(org.orgId, identity), orgId: org.orgId, identity, fullName, selected: true, pinned: false, blank: false, workspaces: [] });
  }
  const shown = [...projects.values()];
  for (const item of shown) item.workspaces.sort(byActivity);
  shown.sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.fullName.localeCompare(b.fullName));
  more.sort((a, b) => a.fullName.localeCompare(b.fullName));
  archived.sort(byActivity);
  return { projects: shown, more, archived };
}

// ---- Merging lists ---------------------------------------------------------

function emptyOrg(orgId: string): OrgCatalog {
  return { orgId, workspaces: [], repositories: null, repositoriesAt: null, quota: null, fetchedAt: null, source: "cache", error: null, sessions: {}, pipelines: {} };
}

/** Names seen in earlier lists, so a tombstone's notice can say which workspace went. */
const names = new Map<string, string>();
/** The project each workspace was last listed under, by workspace id (this launch only). */
const projectNames = new Map<string, string>();
/** The provider each workspace was last listed on, by workspace id (this launch only). */
const providers = new Map<string, string | null>();

/**
 * What a workspace no longer in this person's list was last called here: its
 * name and its project, as their own sidebar showed them earlier in this
 * launch. Nothing is read from the server for it and nothing is saved, so
 * after a relaunch there is no name to show. Null when it was never listed.
 */
export function lastKnownWorkspace(workspaceId: string): { name: string; project: string; provider: string | null } | null {
  const name = names.get(workspaceId);
  return name ? { name, project: projectNames.get(workspaceId) ?? name, provider: providers.get(workspaceId) ?? null } : null;
}
/** Per organization, when the list now shown was asked for. */
const listedAt = new Map<string, number>();

/**
 * Tell the connection manager what a list says of each workspace's machine,
 * so a connection whose workspace stopped and came back (woken by someone
 * else, resumed from another surface) attaches again. Only ever a `connect`.
 */
function tellConnections(workspaces: readonly CloudWorkspaceListItem[], at: number) {
  for (const item of workspaces) {
    noteCloudWorkspaceListed({ orgId: item.workspace.orgId, workspaceId: item.workspace.id }, { running: machineRunning(item), starting: machineStarting(item), reachable: machineReachable(item), failedStart: failedStart(item), at });
  }
}

/**
 * Take a workspace list: tombstoned workspaces leave the rows, and what this
 * desktop kept of them is purged (their agent data, keys, outbox, terminals,
 * editors and connection). `orgId` is the organization the list is for; the
 * full-window page passes null and the default organization is used.
 * Returns the rows to show and any purge notices.
 */
export async function ingestCloudList(
  list: CloudWorkspaceList,
  orgId: string | null = null,
  now = Date.now(),
  /** When the list was asked for; a list asked for before the one already taken is older and is not taken. */
  requestedAt = now,
): Promise<{ workspaces: CloudWorkspaceListItem[]; notices: PurgeNotice[] }> {
  const identityAsk = catalogGeneration;
  const inboxAsk = inboxRevision;
  const tombstones = list.tombstones ?? [];
  const deleted = new Set(tombstones.map((tombstone) => tombstone.id));
  let workspaces = list.workspaces.filter((item) => !deleted.has(item.workspace.id));
  for (const item of list.workspaces) {
    names.set(item.workspace.id, item.workspace.name);
    providers.set(item.workspace.id, item.workspace.provider ?? null);
    const repository = repositoryOf(item, state.createMemory);
    projectNames.set(item.workspace.id, repository ? (repository.fullName ?? nameOfIdentity(repository.identity)) : item.workspace.name);
  }
  learnCloudProviders(list.workspaces.map((item) => item.workspace.provider));
  const org = orgId ?? defaultOrgId(getAccount().status) ?? list.workspaces[0]?.workspace.orgId ?? null;
  const newer = org !== null && (listedAt.get(org) ?? -Infinity) > requestedAt;
  if (org && !newer) {
    listedAt.set(org, requestedAt);
    const current = state.orgs[org] ?? emptyOrg(org);
    const previous = new Map(current.workspaces.map((item) => [item.workspace.id, item]));
    workspaces = workspaces.map((item) => reconcileCloudAttention(item, previous.get(item.workspace.id), current.sessions[item.workspace.id]?.sessions, now));
    const createMemory = { ...state.createMemory };
    for (const tombstone of tombstones) delete createMemory[memoryKey(tombstone.orgId, tombstone.id)];
    // The server now says where these workspaces belong (S1 `repositories`), so what this desktop remembered of them is never read again.
    for (const item of workspaces) if (Array.isArray(item.workspace.repositories)) delete createMemory[memoryKey(item.workspace.orgId, item.workspace.id)];
    const sessions = { ...current.sessions };
    for (const tombstone of tombstones) delete sessions[tombstone.id];
    // Session lists kept for a workspace this person can no longer open (not
    // shared with them now, or no longer listed for them at all) go too: no
    // title, tab or terminal of it is shown, or saved for the next launch.
    const readable = new Set(workspaces.filter((item) => item.workspace.you?.role !== "none").map((item) => item.workspace.id));
    for (const id of Object.keys(sessions)) if (!readable.has(id)) delete sessions[id];
    for (const item of current.workspaces) if (!readable.has(item.workspace.id)) forgetCloudReadMarkers(item.workspace.id);
    set({
      ...state,
      orgs: { ...state.orgs, [org]: { ...current, workspaces, quota: list.quota ?? current.quota, fetchedAt: now, requestedAt, source: "live", error: null, sessions } },
      createMemory,
    });
    for (const item of workspaces) {
      try { setCloudAgentsAccess({ organizationId: org, workspaceId: item.workspace.id }, item.workspace.you?.role !== "none"); } catch { /* In-memory denial holds even when storage is unavailable. */ }
      if (item.workspace.you?.role === "none") { forgetCloudReadMarkers(item.workspace.id); continue; }
      for (const marker of (item as CloudWorkspaceListItem & { readMarkers?: ReadMarker[] }).readMarkers ?? []) {
        reconcileCloudReadMarker(org, item.workspace.id, marker);
      }
    }
    tellConnections(workspaces, requestedAt);
    forgetCreatedBlankProjects(org, list.workspaces, createMemory);
    // A local mirror (PRO-25) of a workspace this person can no longer open,
    // or that is gone, is removed with the session lists above. Only this
    // organization's mirrors are judged by this organization's list.
    void purgeCloudMirrors((mirrorOrg, workspaceId) => mirrorOrg !== org || readable.has(workspaceId));
  }
  const notices = await purgeTombstones(tombstones, names);
  if (identityAsk === catalogGeneration && inboxAsk === inboxRevision && notices.length) set({ ...state, notices: [...state.notices, ...notices] }, false);
  return { workspaces, notices };
}

/**
 * A blank project added with "New project…" is a name this desktop keeps
 * until its workspace exists. Once the server lists that workspace (archived
 * or not) the project is known by it, so the name is dropped: deleting the
 * workspace then removes the project, here and on every other device, rather
 * than leaving an empty "No sessions yet" project behind.
 */
function forgetCreatedBlankProjects(orgId: string, listed: readonly CloudWorkspaceListItem[], memory: Record<string, CreateMemoryEntry>) {
  const prefs = getPrefs();
  const pending = prefs.cloudBlankProjects?.[orgId];
  if (!pending?.length) return;
  const created = new Set(listed.filter((item) => !repositoryOf(item, memory)).map((item) => blankIdentity(item.workspace.name)));
  const left = pending.filter((name) => !created.has(blankIdentity(name)));
  if (left.length === pending.length) return;
  const next = { ...prefs.cloudBlankProjects };
  if (left.length) next[orgId] = left;
  else delete next[orgId];
  setPrefs({ cloudBlankProjects: next });
}

/**
 * A snapshot from a create, lifecycle or operation poll replaces its row at
 * once. `requestedAt` is when the call that answered with it was made: only
 * with it are the workspace's connections told, as by a list asked for then
 * (a snapshot is no newer than its request, so it never passes for a list
 * asked for after a stop).
 */
export function applyCloudSnapshot(snapshot: CloudWorkspaceSnapshot, requestedAt?: number) {
  const orgId = snapshot.workspace.orgId;
  if (cloudAgentsAccessDenied({ organizationId: orgId, workspaceId: snapshot.workspace.id })) return;
  const current = state.orgs[orgId];
  if (!current) return;
  const item = reconcileCloudAttention(
    { workspace: snapshot.workspace, latestOperation: snapshot.operation },
    current.workspaces.find((row) => row.workspace.id === snapshot.workspace.id),
    current.sessions[snapshot.workspace.id]?.sessions,
  );
  const known = current.workspaces.some((row) => row.workspace.id === item.workspace.id);
  const workspaces = known ? current.workspaces.map((row) => (row.workspace.id === item.workspace.id ? item : row)) : [item, ...current.workspaces];
  set({ ...state, orgs: { ...state.orgs, [orgId]: { ...current, workspaces } } });
  if (requestedAt !== undefined) tellConnections([item], requestedAt);
  schedulePoll(orgId);
}

/** The organization's selected repositories, as a picker just read them. */
export function setCloudRepositories(orgId: string, repositories: CloudSelectedRepository[], now = Date.now()) {
  const current = state.orgs[orgId] ?? emptyOrg(orgId);
  set({ ...state, orgs: { ...state.orgs, [orgId]: { ...current, repositories, repositoriesAt: now } } });
}

/** Keep a workspace's session list (CS-8) with the catalog, so it is on disk for the next launch. */
export function cacheCloudSessions(orgId: string, workspaceId: string, sessions: RuntimeSession[], capabilities: string[] | null, now = Date.now()) {
  if (cloudAgentsAccessDenied({ organizationId: orgId, workspaceId })) return;
  const current = state.orgs[orgId];
  if (!current) return;
  const previous = current.sessions[workspaceId];
  if (previous && JSON.stringify(previous.sessions) === JSON.stringify(sessions) && JSON.stringify(previous.capabilities) === JSON.stringify(capabilities)) return;
  const workspaces = current.workspaces.map((item) => item.workspace.id === workspaceId ? reconcileCloudAttention(item, undefined, sessions, now) : item);
  set({ ...state, orgs: { ...state.orgs, [orgId]: { ...current, workspaces, sessions: { ...current.sessions, [workspaceId]: { sessions, capabilities, at: now } } } } });
}

/** Read reviewer IDs from runtime records, including older saved catalogs. */
export function pipelineReviewerIds(pipelines: RuntimeIssuePipeline[], known: readonly string[] = []): string[] {
  const shared = new Set(pipelines.flatMap((pipeline) => isObject(pipeline.author) && isObject(pipeline.reviewer)
    && pipeline.author.sessionId === pipeline.reviewer.sessionId ? [pipeline.author.sessionId] : []));
  return [...known, ...pipelines.flatMap((pipeline) => isObject(pipeline.reviewer)
    && typeof pipeline.reviewer.sessionId === "string" ? [pipeline.reviewer.sessionId] : [])].filter((id) => !shared.has(id));
}

/** Keep a workspace's issue pipelines with the catalog (#433), so its issues show them while it sleeps. */
export function cacheCloudPipelines(orgId: string, workspaceId: string, pipelines: RuntimeIssuePipeline[], now = Date.now(), knownReviewers: readonly string[] = []) {
  if (cloudAgentsAccessDenied({ organizationId: orgId, workspaceId })) return;
  const current = state.orgs[orgId];
  if (!current) return;
  const previous = current.pipelines?.[workspaceId];
  // Capture the full runtime list before trimming it, and migrate older caches.
  const reviewerSessionIds = [...new Set(pipelineReviewerIds(
    [...(previous?.pipelines ?? []), ...pipelines],
    [...(previous?.reviewerSessionIds ?? []), ...knownReviewers],
  ))].sort();
  // The issue view keeps only the newest 50 records; identities above are not history.
  pipelines = pipelines.slice(0, 50);
  if (JSON.stringify(previous?.pipelines) === JSON.stringify(pipelines) && JSON.stringify(previous?.reviewerSessionIds) === JSON.stringify(reviewerSessionIds)) return;
  set({ ...state, orgs: { ...state.orgs, [orgId]: { ...current, pipelines: { ...current.pipelines, [workspaceId]: { pipelines, reviewerSessionIds, at: now } } } } });
}

/** Forget a workspace's saved pipelines: this person lost access to it. */
export function dropCachedCloudPipelines(orgId: string, workspaceId: string) {
  const current = state.orgs[orgId];
  if (!current?.pipelines?.[workspaceId]) return;
  const pipelines = { ...current.pipelines };
  delete pipelines[workspaceId];
  set({ ...state, orgs: { ...state.orgs, [orgId]: { ...current, pipelines } } });
}

/** Forget a workspace's saved session list: this person lost access to it. */
export function dropCachedCloudSessions(orgId: string, workspaceId: string) {
  const current = state.orgs[orgId];
  if (!current?.sessions[workspaceId]) return;
  const sessions = { ...current.sessions };
  delete sessions[workspaceId];
  set({ ...state, orgs: { ...state.orgs, [orgId]: { ...current, sessions } } });
}

/** The create flow records the repositories a new workspace was built from. */
export function rememberCreatedWorkspace(snapshot: CloudWorkspaceSnapshot, repositories: readonly CloudWorkspaceRepositoryInput[] | null | undefined, now = Date.now()) {
  const identities = (repositories ?? []).map((repository) => normalizeRepositoryIdentity(repository.cloneUrl)).filter((identity): identity is string => !!identity);
  const key = memoryKey(snapshot.workspace.orgId, snapshot.workspace.id);
  set({ ...state, createMemory: { ...state.createMemory, [key]: { repositories: identities, createdAt: now } } });
  applyCloudSnapshot(snapshot);
}

export function dismissCloudNotice(notice: PurgeNotice) {
  set({ ...state, notices: state.notices.filter((other) => other !== notice) }, false);
}

// ---- Lifecycle -------------------------------------------------------------

/**
 * Unarchive: the workspace comes back stopped and stays stopped until it is
 * opened. Stop, archive and delete go through `CloudWorkspaceLifecycleDialog`,
 * which reports its snapshot to `applyCloudSnapshot`. None of these resume.
 */
export async function unarchiveCloudWorkspace(item: CloudWorkspaceListItem): Promise<void> {
  const requestedAt = Date.now();
  const snapshot = await api.cloudWorkspaceUnarchive(item.workspace.id, cloudOrgArg(item.workspace.orgId));
  if (snapshot?.workspace) applyCloudSnapshot(snapshot, requestedAt);
}

/** Resume, asked for explicitly from a workspace's menu. Nothing that only looks calls this. */
export async function resumeCloudWorkspace(item: CloudWorkspaceListItem): Promise<void> {
  const requestedAt = Date.now();
  // The server can take most of a minute to answer: the row says "Resuming" from the click, not from the answer.
  const undo = showResumeAsked(item, requestedAt);
  try {
    const snapshot = await api.cloudWorkspaceResume(item.workspace.id, cloudOrgArg(item.workspace.orgId));
    if (snapshot?.workspace) applyCloudSnapshot(snapshot, requestedAt);
    else undo();
  } catch (error) {
    undo();
    throw error;
  }
}

/** Shows a resume that is asked for and not answered yet; the returned call takes it back unless the server has spoken since. */
function showResumeAsked({ workspace }: CloudWorkspaceListItem, at: number): () => void {
  const { id: workspaceId, orgId } = workspace;
  const replace = (from: (row: CloudWorkspaceListItem) => boolean, latestOperation: CloudWorkspaceListItem["latestOperation"]) => {
    const org = state.orgs[orgId];
    if (!org?.workspaces.some((row) => row.workspace.id === workspaceId && from(row))) return;
    patchOrg(orgId, { workspaces: org.workspaces.map((row) => (row.workspace.id === workspaceId && from(row) ? { ...row, latestOperation } : row)) });
  };
  const before = state.orgs[orgId]?.workspaces.find((row) => row.workspace.id === workspaceId)?.latestOperation ?? null;
  const asked: NonNullable<CloudWorkspaceListItem["latestOperation"]> = {
    id: `asked:${workspaceId}:${at}`, workspaceId, type: "create", action: "resume", state: "queued", stage: "queued", cancelable: false,
    createdAt: at, updatedAt: at, lastProviderContactAt: null, nextAttemptAt: null, retryReason: null, errorCode: null, progress: null, events: null,
  };
  // One the server already runs stays as it is: its time and step are the true ones.
  replace((row) => row.workspace.state === "suspended" && !resuming(row), asked);
  return () => replace((row) => row.latestOperation?.id === asked.id, before);
}

/** The workspace a `cloud:<orgId>:<workspaceId>` key names, from the catalog. */
export function findCloudWorkspace(catalog: CloudCatalogState, orgId: string, workspaceId: string): CloudWorkspaceListItem | null {
  return catalog.orgs[orgId]?.workspaces.find((item) => item.workspace.id === workspaceId) ?? null;
}

// ---- Refresh ---------------------------------------------------------------

const REPOSITORIES_MAX_AGE_MS = 5 * 60 * 1000;
/** After they could not be read, they are left out of this many milliseconds' lists. */
const REPOSITORIES_RETRY_MS = 60 * 1000;
const repositoriesFailedAt = new Map<string, number>();
const repositoriesDue = (org: OrgCatalog | undefined, orgId: string, now: number) =>
  (!org?.repositoriesAt || now - org.repositoriesAt > REPOSITORIES_MAX_AGE_MS)
  && now - (repositoriesFailedAt.get(orgId) ?? -Infinity) > REPOSITORIES_RETRY_MS;
const flights = new Map<string, Promise<void>>();

function patchOrg(orgId: string, patch: Partial<OrgCatalog>) {
  const current = state.orgs[orgId] ?? emptyOrg(orgId);
  set({ ...state, orgs: { ...state.orgs, [orgId]: { ...current, ...patch } } });
}

function errorText(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string") return (error as { code: string }).code;
  return error instanceof Error ? error.message : String(error);
}

const LIST_ERRORS: Record<string, string> = {
  cloud_workspace_unavailable: "The cloud service did not answer.",
  cloud_catalog_feed_unavailable: "The cloud service did not answer.",
  cloud_organization_unavailable: "Cloud workspaces are turned off for this organization.",
  cloud_workspace_invalid_response: "The cloud service sent an answer this app could not read.",
  cloud_workspace_not_found: "You may no longer be a member of this organization.",
  account_signed_out: "You are signed out.",
  account_context_changed: "Your account changed while loading.",
};

/** Why an organization's list could not be read, in words; `error` is the code a failed refresh kept. */
export function catalogErrorText(error: string): string {
  return LIST_ERRORS[error] ?? `Something went wrong (${error}).`;
}

/**
 * List an organization's workspaces (and, every few minutes, its selected
 * repositories). Only a live organization is listed: every cloud-enabled one
 * on a server with the capability, else the default one alone.
 */
export function refreshCloudCatalog(orgId: string | null = defaultOrgId(getAccount().status), now: () => number = Date.now): Promise<void> {
  if (privacyEnabled()) return Promise.resolve();
  if (!orgId || !liveCloudOrgIds(getAccount().status).includes(orgId)) return Promise.resolve();
  const running = flights.get(orgId);
  if (running) return running;
  const owner = state.owner;
  const inboxAsk = inboxRevision;
  const generation = catalogGeneration;
  const context = getAccount().status.context;
  const currentContext = () => !privacyEnabled() && state.owner === owner && inboxAsk === inboxRevision
    && generation === catalogGeneration && getAccount().status.context?.account === context?.account
    && getAccount().status.context?.revision === context?.revision;
  const flight = (async () => {
    const current = state.orgs[orgId];
    const requestedAt = now();
    // Its place among the role reads and the lists, which the clock cannot give within one millisecond.
    const roleAsk = roleAskStamp();
    const wantRepositories = repositoriesDue(current, orgId, now());
    const [list, repositories] = await Promise.allSettled([
      api.cloudWorkspaces(cloudOrgArg(orgId)),
      wantRepositories ? api.cloudWorkspaceRepositories(cloudOrgArg(orgId)) : Promise.resolve(null),
    ]);
    // Signed out or another user while it ran, or (CS-18) the user left the organization: nothing lands.
    if (!currentContext()) return;
    if (isMultiOrg(getAccount().status) && !liveCloudOrgIds(getAccount().status).includes(orgId)) return;
    if (repositories.status === "rejected") repositoriesFailedAt.set(orgId, now());
    if (list.status === "fulfilled") failedInARow.delete(orgId);
    else noteFailed(orgId);
    if (repositories.status === "fulfilled" && repositories.value) {
      patchOrg(orgId, { repositories: repositories.value.repositories, repositoriesAt: now() });
    }
    if (list.status === "fulfilled" && !Array.isArray(list.value?.workspaces)) {
      patchOrg(orgId, { error: "cloud_workspace_invalid_response" });
    } else if (list.status === "fulfilled") {
      // A list for another organization is not this one's: the server's
      // active organization differs from the one shown as default, so the
      // account status here is stale. Read it again rather than show the
      // wrong organization's rows.
      if (list.value.workspaces.some((item) => item.workspace.orgId !== orgId)) {
        // A list named by its organization (CS-18) that answers for another is simply invalid.
        if (isMultiOrg(getAccount().status)) patchOrg(orgId, { error: "cloud_workspace_invalid_response" });
        else void refreshAccount();
        return;
      }
      await ingestCloudList(list.value, orgId, now(), requestedAt);
      if (!currentContext()) return;
      // The list is read every 30 s and names this person's role on every
      // workspace: a role changed by an owner shows here before the account
      // session is next renewed.
      noteListedOrgRole(orgId, listedOrgManages(list.value, getAccount().status.memberWorkspaces === true), roleAsk);
    } else {
      patchOrg(orgId, { error: errorText(list.reason) });
      // A list answers "not found" only to someone who is not a member of the
      // organization: the organizations held are older than the server's.
      if (errorText(list.reason) === "cloud_workspace_not_found") void refreshAccountRoles(true);
    }
  })().finally(() => {
    if (flights.get(orgId) === flight) flights.delete(orgId);
    schedulePoll(orgId);
  });
  flights.set(orgId, flight);
  return flight;
}

/**
 * An organization's list asked for now. One already on its way was asked for
 * earlier, perhaps before a change this caller must see, so it is let land and
 * the list is read again.
 */
export async function relistCloudCatalog(orgId: string): Promise<void> {
  await flights.get(orgId)?.catch(() => undefined);
  await refreshCloudCatalog(orgId);
}

// ---- Cross-organization feed (PRO-74, CS-21) --------------------------------

/** The last feed answer's cursor (this launch only): sent back so an unchanged catalog answers 304. */
let feedCursor: string | null = null;
let feedFlight: Promise<void> | null = null;
/** Organizations the last whole answer could not list; a 304 says they are still not listed. */
const feedErrors = new Map<string, string>();
/** The account for which the server turned out not to serve the feed after all; per-organization lists are used until it changes. */
let feedRefusedFor: string | null = null;

const accountKey = (status: AccountStatus): string | null => (status.state === "signed-in" ? (status.context?.account ?? status.identity?.email ?? null) : null);

/**
 * Whether the workspace lists come from the cross-organization feed: one
 * request per interval for every live organization, mostly answered 304. A
 * server that does not advertise it (or refused it) keeps one list per
 * organization, exactly as before.
 */
export function usesCatalogFeed(status: AccountStatus = getAccount().status): boolean {
  return isMultiOrg(status) && status.catalogFeed === true && feedRefusedFor !== accountKey(status) && Date.now() >= feedPausedUntil;
}

/** Answers that mean "this server has no feed", as opposed to a failure the next poll may not see. */
const FEED_UNSUPPORTED = new Set(["cloud_catalog_feed_unavailable", "cloud_workspace_request_invalid"]);

/** A server that advertises the feed and has no such route answers 404 (the native side reports the status beside its own code). */
function feedUnsupported(error: unknown): boolean {
  if (FEED_UNSUPPORTED.has(errorText(error))) return true;
  return !!error && typeof error === "object" && (error as { status?: unknown }).status === 404;
}

/**
 * The feed failing again and again (a 5xx, a timeout, a catalog over the
 * size cap) must not leave every organization on stale rows while its own
 * list would answer: after this many failures in a row the organizations are
 * listed one by one, and the feed is tried again after the pause.
 */
export const FEED_FAILURES_BEFORE_FALLBACK = 3;
export const FEED_RETRY_AFTER_MS = 10 * 60 * 1000;
let feedFailures = 0;
let feedPausedUntil = 0;

/** An organization's selected repositories, every few minutes: the feed carries the workspace lists only. */
async function refreshRepositories(orgId: string, owner: string | null, now: () => number): Promise<void> {
  const inboxAsk = inboxRevision;
  const generation = catalogGeneration;
  const context = getAccount().status.context;
  const current = state.orgs[orgId];
  if (!repositoriesDue(current, orgId, now())) return;
  try {
    const repositories = await api.cloudWorkspaceRepositories(cloudOrgArg(orgId));
    if (privacyEnabled() || state.owner !== owner || inboxAsk !== inboxRevision || catalogGeneration !== generation
      || getAccount().status.context?.account !== context?.account || getAccount().status.context?.revision !== context?.revision
      || !liveCloudOrgIds(getAccount().status).includes(orgId)) return;
    if (repositories) patchOrg(orgId, { repositories: repositories.repositories, repositoriesAt: now() });
  } catch {
    repositoriesFailedAt.set(orgId, now());
    // The picker reads them again when it opens; the rows do not depend on them.
  }
}

/**
 * A feed answer that lists only what changed (`reset: false`), as the whole
 * list it stands for: the changed workspaces replace their rows, deleted and
 * tombstoned ones leave, every other row stays as it is.
 */
export function mergeFeedDelta(current: readonly CloudWorkspaceListItem[], entry: Pick<CloudCatalogOrganization, "workspaces" | "tombstones" | "quota">, deletedWorkspaceIds: readonly string[]): CloudWorkspaceList {
  const gone = new Set([...deletedWorkspaceIds, ...entry.tombstones.map((tombstone) => tombstone.id)]);
  const changed = new Map(entry.workspaces.map((item) => [item.workspace.id, item]));
  const workspaces = current.filter((item) => !gone.has(item.workspace.id)).map((item) => changed.get(item.workspace.id) ?? item);
  const known = new Set(current.map((item) => item.workspace.id));
  const added = entry.workspaces.filter((item) => !known.has(item.workspace.id) && !gone.has(item.workspace.id));
  return { workspaces: [...added, ...workspaces], tombstones: entry.tombstones, quota: entry.quota ?? undefined };
}

/**
 * Read every live organization's workspaces in one request. Like a list it
 * only looks: nothing attaches or resumes. An unchanged catalog (304) keeps
 * every row as it is; a changed one replaces each organization's rows in one
 * step, so the sidebar never passes through an empty state and the selection
 * stays where it is. An organization the server could not list keeps what it
 * showed, with the error; a failed request keeps everything.
 */
export function refreshCloudFeed(now: () => number = Date.now): Promise<void> {
  if (privacyEnabled()) return Promise.resolve();
  if (!usesCatalogFeed()) return Promise.resolve();
  if (feedFlight) return feedFlight;
  const owner = state.owner;
  const account = accountKey(getAccount().status);
  const inboxAsk = inboxRevision;
  const generation = catalogGeneration;
  const revision = getAccount().status.context?.revision;
  const current = () => !privacyEnabled() && state.owner === owner && inboxAsk === inboxRevision
    && generation === catalogGeneration && accountKey(getAccount().status) === account
    && getAccount().status.context?.revision === revision;
  const asked = liveCloudOrgIds(getAccount().status);
  if (!asked.length) return Promise.resolve();
  let refused = false;
  const flight = (async () => {
    const requestedAt = now();
    const repositories = Promise.allSettled(asked.map((orgId) => refreshRepositories(orgId, owner, now)));
    let feed: CloudCatalogFeed;
    try {
      feed = await api.cloudCatalogFeed(feedCursor);
    } catch (error) {
      await repositories;
      // Signed out or another user while it ran: nothing lands.
      if (!current()) return;
      const code = errorText(error);
      if (feedUnsupported(error)) {
        refused = true;
        feedRefusedFor = account;
        return;
      }
      feedFailures++;
      for (const orgId of asked) noteFailed(orgId);
      if (feedFailures >= FEED_FAILURES_BEFORE_FALLBACK) {
        // Each organization's own list from here; the feed is tried again later, from the start.
        refused = true;
        feedFailures = 0;
        feedPausedUntil = now() + FEED_RETRY_AFTER_MS;
        feedCursor = null;
        feedErrors.clear();
        return;
      }
      // An error never replaces what is shown: the rows stay, with the reason.
      for (const orgId of liveCloudOrgIds(getAccount().status)) patchOrg(orgId, { error: code });
      return;
    }
    await repositories;
    if (!current()) return;
    if (feed.viewerUserId) set({ ...state, viewerUserId: feed.viewerUserId }, false);
    feedFailures = 0;
    for (const orgId of asked) failedInARow.delete(orgId);
    // As of the answer: an organization the user left meanwhile gets nothing.
    const live = liveCloudOrgIds(getAccount().status);
    if (!feed.changed) {
      for (const orgId of live) {
        // Listed by the answer the cursor names; one it could not list still is not.
        if (feedErrors.has(orgId) || !state.orgs[orgId] || state.orgs[orgId].fetchedAt === null) continue;
        patchOrg(orgId, { fetchedAt: now(), requestedAt, error: null });
      }
      return;
    }
    if (!Array.isArray(feed.organizations)) {
      for (const orgId of live) patchOrg(orgId, { error: "cloud_workspace_invalid_response" });
      return;
    }
    const answered = new Map(feed.organizations.map((organization) => [organization.orgId, organization]));
    if (feed.reset) feedErrors.clear();
    // An organization listed on its own after this feed was asked for holds newer rows: the feed's are not taken for it.
    let passedOver = false;
    const take = async (orgId: string, list: CloudWorkspaceList) => {
      if ((listedAt.get(orgId) ?? -Infinity) > requestedAt) passedOver = true;
      await ingestCloudList(list, orgId, now(), requestedAt);
    };
    for (const orgId of live) {
      const entry = answered.get(orgId);
      if (!entry) {
        // A whole catalog without it means the server no longer lists it for
        // this person: the organizations held here are older than the server's.
        if (feed.reset) {
          feedErrors.set(orgId, "cloud_workspace_not_found");
          patchOrg(orgId, { error: "cloud_workspace_not_found" });
          void refreshAccountRoles(true);
          continue;
        }
        // A delta with no entry for it changed none of its rows, but may still name some of them deleted.
        const rows = state.orgs[orgId]?.workspaces ?? [];
        const gone = new Set(feed.deletedWorkspaceIds ?? []);
        if (rows.some((item) => gone.has(item.workspace.id))) {
          await take(orgId, mergeFeedDelta(rows, { workspaces: [], tombstones: [], quota: state.orgs[orgId]?.quota ?? undefined }, feed.deletedWorkspaceIds ?? []));
          if (!current()) return;
        }
        continue;
      }
      if (entry.error) {
        feedErrors.set(orgId, entry.error);
        patchOrg(orgId, { error: entry.error });
        if (entry.error === "cloud_workspace_not_found") void refreshAccountRoles(true);
        continue;
      }
      feedErrors.delete(orgId);
      if (!Array.isArray(entry.workspaces) || entry.workspaces.some((item) => item.workspace.orgId !== orgId)) {
        patchOrg(orgId, { error: "cloud_workspace_invalid_response" });
        continue;
      }
      const list: CloudWorkspaceList = feed.reset
        ? { workspaces: entry.workspaces, tombstones: entry.tombstones ?? [], quota: entry.quota ?? undefined }
        : mergeFeedDelta(state.orgs[orgId]?.workspaces ?? [], { ...entry, tombstones: entry.tombstones ?? [] }, feed.deletedWorkspaceIds ?? []);
      await take(orgId, list);
      if (!current()) return;
      noteListedOrgRole(orgId, listedOrgManages(list, getAccount().status.memberWorkspaces === true), requestedAt);
    }
    // The cursor says "this desktop holds that catalog". Where part of it was
    // not taken it does not, so the next request reads the whole catalog again.
    feedCursor = passedOver ? null : feed.cursor;
  })().finally(() => {
    // Only its own flight: after an account switch a newer one may be running.
    if (feedFlight === flight) feedFlight = null;
    if (!current()) return;
    // No feed after all: each organization is listed on its own from now on.
    if (refused) for (const orgId of liveCloudOrgIds(getAccount().status)) void refreshCloudCatalog(orgId);
    schedulePoll();
  });
  feedFlight = flight;
  return flight;
}

/**
 * What a workspace list says about this person's role in its organization:
 * true for an owner or admin, false for a member, and null when the list
 * does not say (no workspaces, an older server, or rows that disagree).
 *
 * Against a server from before PRO-73 the API's `manager` (or a `manage`
 * authority where it reports no roles) is an owner or admin, so every row
 * agrees one way or the other. With PRO-73 (`creatorsManage`) a member is
 * the manager of the workspaces they created, so a `manager` row is no
 * evidence of an organization role: only a row this person does not manage
 * says something, namely that they are not an owner or admin (who manage
 * every workspace they see).
 */
export function listedOrgManages(list: Pick<CloudWorkspaceList, "workspaces">, creatorsManage = false): boolean | null {
  const signals = list.workspaces
    .map(({ workspace }) => (workspace.you ? workspace.you.role === "manager" : workspace.authority === "manage" ? true : workspace.authority === "participate" ? false : null))
    .filter((signal): signal is boolean => signal !== null);
  if (!signals.length) return null;
  if (creatorsManage) return signals.some((signal) => !signal) ? false : null;
  const manages = signals[0];
  return signals.every((signal) => signal === manages) ? manages : null;
}

/**
 * "Refresh cloud workspaces" and "Refresh all": the organization's list, and
 * the account's organizations and roles from the server, which decide what
 * the menus offer.
 */
export function refreshCloudWorkspaces(orgId: string | null = defaultOrgId(getAccount().status)): Promise<void> {
  return Promise.all([refreshAccountRoles(true), refreshCloudCatalog(orgId)]).then(() => undefined);
}

// ---- Poll policy -----------------------------------------------------------

/** While the window can be seen or has the focus. */
export const POLL_FOCUSED_MS = 30_000;
export const POLL_CHANGING_MS = 500;
/** While the window is hidden: minimized, on another space, or wholly covered by other windows. */
export const POLL_BACKGROUND_MS = 120_000;
/** A burst of access changes (a share dialog, several role notifications) lists once. */
export const ACCESS_REFRESH_DELAY_MS = 400;
/** Coming back to the window lists at once, unless a list was asked for this recently (focus and visibility often change together). */
export const REFRESH_ON_RETURN_FLOOR_MS = 2_000;

/** Starting, or a stop, resume, archive or delete still running. */
export function isChanging(item: CloudWorkspaceListItem): boolean {
  return ((item.workspace.state === "provisioning" || !!item.workspace.launch) && !settled(phaseOf(item))) || isOpen(item.latestOperation);
}

/**
 * How long until an organization's next list.
 *
 * - Seen or focused: every 30 s, and every 500 ms while anything in it is
 *   changing state. A window another app has the focus over is still seen, so
 *   a workspace someone just shared with this person shows within 30 s.
 * - Hidden and not focused: every 2 min, never paused. WKWebView reports
 *   `visibilityState` "hidden" for a window that is minimized, on another
 *   space, or wholly covered by other windows (its occlusion detection), and
 *   WebKit throttles a hidden page's timers, so this is a floor, not a
 *   promise. That is why coming back (focus, or visible again) lists at once.
 *
 * "Seen" is never taken from visibility alone: a window with the focus polls
 * fast whatever `visibilityState` says. Each live organization follows this
 * on its own timer; with the cross-organization feed (CS-21) one request
 * covers them all, at the pace of the organization that needs it soonest.
 * Listing never wakes compute.
 */
export function pollDelay(org: OrgCatalog | undefined, window: { visible: boolean; focused: boolean }, failures = 0): number {
  if (!window.visible && !window.focused) return POLL_BACKGROUND_MS;
  // What is changing is asked for often only while the answers come: after each failure in a row, half as often.
  if (org?.workspaces.some(isChanging)) return Math.min(POLL_FOCUSED_MS, POLL_CHANGING_MS * 2 ** Math.min(failures, 10));
  return POLL_FOCUSED_MS;
}

/** Per organization, how many of its lists failed in a row. */
const failedInARow = new Map<string, number>();
const noteFailed = (orgId: string) => failedInARow.set(orgId, (failedInARow.get(orgId) ?? 0) + 1);

/** Per live organization, its next list. */
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** With the feed: the one next request for every live organization, and when it is due. */
let feedTimer: ReturnType<typeof setTimeout> | null = null;
let feedDueAt = 0;

function clearFeedTimer() {
  if (feedTimer !== null) clearTimeout(feedTimer);
  feedTimer = null;
}

function windowState(): { visible: boolean; focused: boolean } {
  if (typeof document === "undefined") return { visible: false, focused: false };
  return { visible: document.visibilityState !== "hidden", focused: typeof document.hasFocus === "function" ? document.hasFocus() : true };
}

function clearTimers(keep: ReadonlySet<string> = new Set()) {
  for (const [orgId, timer] of timers) {
    if (keep.has(orgId)) continue;
    clearTimeout(timer);
    timers.delete(orgId);
  }
}

/** Schedule the next list of one organization, or (none named) of every live one; an organization no longer live stops. */
function schedulePoll(only?: string) {
  const live = booted ? liveCloudOrgIds(getAccount().status) : [];
  if (booted && usesCatalogFeed()) {
    // One request covers every live organization, at the pace of the one
    // that needs it soonest (500 ms while anything anywhere is changing state).
    clearTimers();
    if (!live.length) return clearFeedTimer();
    const delay = Math.min(...live.map((orgId) => pollDelay(state.orgs[orgId], windowState(), failedInARow.get(orgId))));
    const due = Date.now() + delay;
    // One organization's own refresh never pushes the request for all of them back.
    if (feedTimer !== null && only && feedDueAt <= due) return;
    clearFeedTimer();
    feedDueAt = due;
    feedTimer = setTimeout(() => {
      feedTimer = null;
      void refreshCloudFeed();
    }, delay);
    return;
  }
  clearFeedTimer();
  clearTimers(new Set(live));
  for (const orgId of live) {
    if (only && orgId !== only) continue;
    const existing = timers.get(orgId);
    if (existing) clearTimeout(existing);
    timers.delete(orgId);
    timers.set(
      orgId,
      setTimeout(() => {
        timers.delete(orgId);
        void refreshCloudCatalog(orgId);
      }, pollDelay(state.orgs[orgId], windowState(), failedInARow.get(orgId))),
    );
  }
}

/**
 * The window got the focus, lost it, or its visibility changed. Coming back
 * (focused, or visible again) lists every live organization at once, so
 * nobody waits out a timer that ran slow, or not at all, while the window
 * was hidden. Going away only moves the timers to the slower pace.
 */
function onWindowChange(event?: Event) {
  const { visible, focused } = windowState();
  const returned = event?.type === "focus" || (event?.type === "visibilitychange" && visible);
  if (usesCatalogFeed()) {
    const live = liveCloudOrgIds(getAccount().status);
    const justAsked = live.some((orgId) => {
      const asked = state.orgs[orgId]?.requestedAt ?? null;
      return asked !== null && Date.now() - asked < REFRESH_ON_RETURN_FLOOR_MS;
    });
    if (returned && (visible || focused) && !justAsked) void refreshCloudFeed();
    else schedulePoll();
    return;
  }
  for (const orgId of liveCloudOrgIds(getAccount().status)) {
    const asked = state.orgs[orgId]?.requestedAt ?? null;
    const justAsked = asked !== null && Date.now() - asked < REFRESH_ON_RETURN_FLOOR_MS;
    if (returned && (visible || focused) && !justAsked) void refreshCloudCatalog(orgId);
    else schedulePoll(orgId);
  }
}

/** Lists asked for by an access change, per organization, not yet sent. */
const accessTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Who may open a workspace of `orgId` changed (this person's role, the
 * runtime's member list, or a share made here): list the organization again
 * soon, focused or not, so rows lock, unlock or disappear. Only a list: it
 * never attaches to or resumes anything.
 */
function onAccessChange(orgId: string) {
  if (!booted || accessTimers.has(orgId)) return;
  if (!liveCloudOrgIds(getAccount().status).includes(orgId)) return;
  accessTimers.set(
    orgId,
    setTimeout(() => {
      accessTimers.delete(orgId);
      void refreshCloudCatalog(orgId);
    }, ACCESS_REFRESH_DELAY_MS),
  );
}

/** Replay is retained for 30 days: reconnect must reauthorize from a full list.
 * An old in-flight list/feed cannot substitute for this fresh snapshot. */
let inboxResync: { account: string; revision: string; generation: number; inbox: number; promise: Promise<void> } | null = null;

export function resyncCloudInboxCatalog(): Promise<void> {
  const status = getAccount().status;
  if (privacyEnabled() || status.state !== "signed-in" || !status.context?.account) return Promise.resolve();
  const account = status.context.account;
  const revision = status.context.revision;
  const generation = catalogGeneration;
  if (inboxResync?.account === account && inboxResync.revision === revision
    && inboxResync.generation === generation && inboxResync.inbox === inboxRevision) return inboxResync.promise;
  const inbox = ++inboxRevision;
  feedCursor = null;
  const oldFeed = feedFlight;
  const current = () => {
    const now = getAccount().status;
    return !privacyEnabled() && catalogGeneration === generation && inboxRevision === inbox
      && now.state === "signed-in" && now.context?.account === account && now.context.revision === revision;
  };
  const promise = (async () => {
    // Full per-org lists still recover retained read markers and catalog rows.
    // They cannot supply the authenticated viewer or replace full feed metadata.
    await Promise.all(liveCloudOrgIds(status).map(async (orgId) => {
      await flights.get(orgId)?.catch(() => undefined);
      if (current()) await refreshCloudCatalog(orgId);
    }));
    // The early feed was invalidated above. Joining it alone would discard its
    // viewer and wait for the poll; ask once more after it leaves the flight slot.
    // Inbox replay/receipts never await this task (CloudInboxSubscriber).
    await oldFeed?.catch(() => undefined);
    if (!current()) return;
    feedCursor = null;
    await refreshCloudFeed();
  })().finally(() => {
    if (inboxResync?.promise === promise) inboxResync = null;
  });
  inboxResync = { account, revision, generation, inbox, promise };
  return promise;
}

/** Inbox hints contain no display content. Revoke cached content before reauthorizing by list. */
export function invalidateCloudInboxWorkspace(workspaceId: string, organizationId?: string, revoked = false) {
  ++inboxRevision;
  feedCursor = null;
  let denialError: unknown;
  if (revoked) {
    forgetCloudReadMarkers(workspaceId);
    try { denyCloudAgentsWorkspace(workspaceId); } catch (error) { denialError = error; }
  }
  const status = getAccount().status;
  const affected = organizationId ? [organizationId] : [...new Set([
    ...Object.keys(state.orgs),
    ...(status.organizations ?? []).map((org) => org.id),
    ...(status.identity?.organizationId ? [status.identity.organizationId] : []),
  ])];
  for (const orgId of affected) {
    const org = state.orgs[orgId];
    if (revoked) {
      closeCloudConnection({ orgId, workspaceId });
      closeWorkspaceConnection({ kind: "cloud", organizationId: orgId, workspaceId });
      const workspaceKey = cloudWorkspaceKey(orgId, workspaceId);
      dropCloudTerminals(workspaceKey);
      dropEditors((entry) => entry.sessionId === workspaceKey || entry.source === workspaceKey);
      const sessions = { ...org?.sessions };
      const pipelines = { ...org?.pipelines };
      delete sessions[workspaceId];
      delete pipelines[workspaceId];
      names.delete(workspaceId);
      projectNames.delete(workspaceId);
      providers.delete(workspaceId);
      const createMemory = { ...state.createMemory };
      delete createMemory[memoryKey(orgId, workspaceId)];
      set({ ...state, createMemory, orgs: org ? { ...state.orgs, [orgId]: { ...org, sessions, pipelines, workspaces: org.workspaces.filter((item) => item.workspace.id !== workspaceId) } } : state.orgs });
      void purgeCloudMirrors((mirrorOrg, id) => mirrorOrg !== orgId || id !== workspaceId);
    }
    const identity = getAccount().status.context?.account;
    const revision = inboxRevision;
    void flights.get(orgId)?.catch(() => {}).then(() => {
      if (getAccount().status.context?.account === identity && inboxRevision === revision) void refreshCloudCatalog(orgId);
    });
    if (!flights.has(orgId)) void refreshCloudCatalog(orgId);
  }
  if (denialError) throw denialError;
}

// ---- Saved cache -----------------------------------------------------------

const CATALOG_VERSION = 1;
const SAVE_DELAY_MS = 500;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleSave() {
  if (!state.revision || !state.loaded) return;
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void saveNow();
  }, SAVE_DELAY_MS);
}

/** Presence is current only. Never restore online state or authenticated viewer identity from disk. */
export function withoutLivePresence(item: CloudWorkspaceListItem): CloudWorkspaceListItem {
  const { presence: _presence, ...rest } = item;
  return rest;
}

/** What goes on disk: rows and repositories, never errors or notices. */
export function serializeCatalog(catalog: CloudCatalogState): unknown {
  const orgs: Record<string, unknown> = {};
  for (const [orgId, org] of Object.entries(catalog.orgs)) {
    orgs[orgId] = { workspaces: org.workspaces.map(withoutLivePresence), repositories: org.repositories, repositoriesAt: org.repositoriesAt, quota: org.quota, fetchedAt: org.fetchedAt, sessions: org.sessions, pipelines: org.pipelines };
  }
  return { version: CATALOG_VERSION, orgs, createMemory: catalog.createMemory };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validItem(value: unknown): value is CloudWorkspaceListItem {
  if (!isObject(value) || !isObject(value.workspace)) return false;
  const workspace = value.workspace;
  return typeof workspace.id === "string" && typeof workspace.orgId === "string" && typeof workspace.name === "string" && typeof workspace.state === "string";
}

function validSession(value: unknown): value is RuntimeSession {
  return isObject(value) && typeof value.id === "string" && typeof value.title === "string" && Array.isArray(value.tabs);
}

/** Saved session lists, for workspaces the saved catalog still lists. */
function parseSessions(value: unknown, workspaces: ReadonlySet<string>): Record<string, CachedWorkspaceSessions> {
  const out: Record<string, CachedWorkspaceSessions> = {};
  if (!isObject(value)) return out;
  for (const [workspaceId, raw] of Object.entries(value)) {
    if (!workspaces.has(workspaceId) || !isObject(raw) || !Array.isArray(raw.sessions)) continue;
    out[workspaceId] = {
      sessions: raw.sessions.filter(validSession),
      capabilities: Array.isArray(raw.capabilities) ? raw.capabilities.filter((c): c is string => typeof c === "string") : null,
      at: typeof raw.at === "number" ? raw.at : 0,
    };
  }
  return out;
}

/** Saved pipelines, for workspaces the saved catalog still lists. */
function parsePipelines(value: unknown, workspaces: ReadonlySet<string>): Record<string, CachedWorkspacePipelines> {
  const out: Record<string, CachedWorkspacePipelines> = {};
  if (!isObject(value)) return out;
  for (const [workspaceId, raw] of Object.entries(value)) {
    if (!workspaces.has(workspaceId) || !isObject(raw) || !Array.isArray(raw.pipelines)) continue;
    const pipelines = raw.pipelines.filter((pipeline): pipeline is RuntimeIssuePipeline => isObject(pipeline) && typeof pipeline.id === "string" && (pipeline.issue == null || isObject(pipeline.issue)));
    const reviewerSessionIds = Array.isArray(raw.reviewerSessionIds) ? raw.reviewerSessionIds.filter((id): id is string => typeof id === "string") : [];
    out[workspaceId] = { pipelines, reviewerSessionIds: pipelineReviewerIds(pipelines, reviewerSessionIds), at: typeof raw.at === "number" ? raw.at : 0 };
  }
  return out;
}

/**
 * A saved quota: how many are in use, and the limit where the organization
 * has one. A quota saved without a limit (PRO-371) is kept; it means no limit.
 */
function parseQuota(raw: unknown): CloudWorkspaceQuota | null {
  if (!isObject(raw) || typeof raw.used !== "number") return null;
  if (raw.limit === undefined || raw.limit === null) return { used: raw.used };
  return typeof raw.limit === "number" ? { used: raw.used, limit: raw.limit } : null;
}

/** A saved catalog, or null for anything this version cannot read. */
export function parseCatalog(value: unknown): Pick<CloudCatalogState, "orgs" | "createMemory"> | null {
  if (!isObject(value) || value.version !== CATALOG_VERSION || !isObject(value.orgs)) return null;
  const orgs: Record<string, OrgCatalog> = {};
  for (const [orgId, raw] of Object.entries(value.orgs)) {
    if (!isObject(raw) || !Array.isArray(raw.workspaces)) continue;
    const workspaces = raw.workspaces.filter(validItem).filter((item) => item.workspace.orgId === orgId).map(withoutLivePresence);
    orgs[orgId] = {
      ...emptyOrg(orgId),
      workspaces,
      repositories: Array.isArray(raw.repositories) ? (raw.repositories as CloudSelectedRepository[]) : null,
      repositoriesAt: typeof raw.repositoriesAt === "number" ? raw.repositoriesAt : null,
      quota: parseQuota(raw.quota),
      fetchedAt: typeof raw.fetchedAt === "number" ? raw.fetchedAt : null,
      sessions: parseSessions(raw.sessions, new Set(workspaces.map((item) => item.workspace.id))),
      pipelines: parsePipelines(raw.pipelines, new Set(workspaces.map((item) => item.workspace.id))),
    };
  }
  const createMemory: Record<string, CreateMemoryEntry> = {};
  if (isObject(value.createMemory)) {
    for (const [key, raw] of Object.entries(value.createMemory)) {
      if (!isObject(raw) || !Array.isArray(raw.repositories)) continue;
      createMemory[key] = {
        repositories: raw.repositories.filter((identity): identity is string => typeof identity === "string"),
        createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
      };
    }
  }
  return { orgs, createMemory };
}

async function saveNow() {
  const revision = state.revision;
  if (!revision) return;
  try {
    await api.cloudCatalogSave(revision, serializeCatalog(state));
  } catch {
    /* the account changed or the disk refused; the next change tries again */
  }
}

/** Read the saved catalog; organizations the network already answered for keep the live rows. */
async function loadSaved(owner: string, revision: string) {
  const identityAsk = catalogGeneration;
  const inboxAsk = inboxRevision;
  let saved: Pick<CloudCatalogState, "orgs" | "createMemory"> | null = null;
  try {
    saved = parseCatalog(await api.cloudCatalogLoad(revision));
  } catch {
    saved = null;
  }
  if (state.owner !== owner || identityAsk !== catalogGeneration) return;
  if (inboxAsk !== inboxRevision) saved = null;
  const createMemory = { ...(saved?.createMemory ?? {}), ...state.createMemory };
  const orgs = { ...(saved?.orgs ?? {}) };
  for (const [orgId, org] of Object.entries(state.orgs)) if (org.source === "live" || !orgs[orgId]) orgs[orgId] = org;
  for (const [orgId, org] of Object.entries(orgs)) {
    const allowed = (id: string) => !cloudAgentsAccessDenied({ organizationId: orgId, workspaceId: id });
    for (const item of org.workspaces) if (!allowed(item.workspace.id)) delete createMemory[memoryKey(orgId, item.workspace.id)];
    orgs[orgId] = { ...org,
      workspaces: org.workspaces.filter((item) => allowed(item.workspace.id)),
      sessions: Object.fromEntries(Object.entries(org.sessions).filter(([id]) => allowed(id))),
      pipelines: Object.fromEntries(Object.entries(org.pipelines ?? {}).filter(([id]) => allowed(id))),
    };
  }
  set({ ...state, loaded: true, orgs, createMemory });
  // What was saved for an organization the user has since left is not shown again.
  if (isMultiOrg(getAccount().status)) dropLeftOrganizations(getAccount().status);
}

// ---- Account ---------------------------------------------------------------

/** Forget the feed's cursor and what it could not list: the next request reads the whole catalog. */
function resetFeed() {
  failedInARow.clear();
  repositoriesFailedAt.clear();
  inboxResync = null;
  feedCursor = null;
  feedFlight = null;
  feedErrors.clear();
  feedRefusedFor = null;
  feedFailures = 0;
  feedPausedUntil = 0;
}

let booted = false;
let unsubscribe: (() => void) | null = null;
let unsubscribeAccess: (() => void) | null = null;
let unsubscribePrivacy: (() => void) | null = null;

/** Follow the account: load the saved catalog for a signed-in user, list the default organization, and poll. */
function syncAccount() {
  const { status } = getAccount();
  const signedIn = status.state === "signed-in" && !!status.identity;
  const owner = signedIn ? status.identity!.email : null;
  const revision = signedIn ? (status.context?.revision ?? null) : null;
  const identity = signedIn ? (status.context?.account ?? (owner === state.owner ? catalogIdentity : owner)) : null;
  if (owner !== state.owner || identity !== catalogIdentity) {
    ++inboxRevision;
    catalogIdentity = identity;
    ++catalogGeneration;
    // Signed out, or another user: nothing of the previous one stays in memory,
    // its agent tabs and unsent drafts included (another account may open the same shared workspace).
    // The file stays for the same user and is deleted natively if another signs in.
    if (state.owner !== null) resetCloudAgents();
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = null;
    flights.clear();
    listedAt.clear();
    names.clear();
    providers.clear();
    forgetDeletedCloudWorkspaces();
    projectNames.clear();
    resetFeed();
    set({ ...EMPTY, owner, revision }, false);
    if (owner && revision) void loadSaved(owner, revision);
  } else if (revision !== state.revision) {
    ++inboxRevision;
    resetFeed();
    set({ ...state, revision, viewerUserId: undefined }, false);
  }
  if (owner && isMultiOrg(status)) dropLeftOrganizations(status);
  const live = owner ? liveCloudOrgIds(status) : [];
  // Listing never wakes compute. With several live organizations, one listed
  // moments ago keeps its timer rather than listing again on every status
  // read; the default organization alone (no capability) lists as before.
  const multi = isMultiOrg(status);
  const fresh = (orgId: string) => {
    const org = state.orgs[orgId];
    return multi && org?.source === "live" && org.fetchedAt !== null && Date.now() - org.fetchedAt < POLL_CHANGING_MS;
  };
  if (owner && usesCatalogFeed(status)) {
    // One request for every live organization (PRO-74), unless all of them were read moments ago.
    if (live.length && ((!state.viewerUserId && feedCursor === null) || !live.every(fresh))) void refreshCloudFeed();
  } else {
    for (const orgId of live) if (!fresh(orgId)) void refreshCloudCatalog(orgId);
  }
  schedulePoll();
}

/**
 * The user left an organization (CS-18): its saved rows, session lists and
 * create memory go. Other organizations are untouched, and nothing goes on a
 * change of the default organization.
 */
function dropLeftOrganizations(status: AccountStatus) {
  const members = new Set((status.organizations ?? []).map((org) => org.id));
  if (status.identity?.organizationId) members.add(status.identity.organizationId);
  const left = Object.keys(state.orgs).filter((orgId) => !members.has(orgId));
  const leftMemory = Object.keys(state.createMemory).filter((key) => !members.has(key.split(":")[0]));
  if (!left.length && !leftMemory.length) return;
  const orgs = { ...state.orgs };
  for (const orgId of left) {
    for (const item of orgs[orgId]?.workspaces ?? []) forgetCloudReadMarkers(item.workspace.id);
    delete orgs[orgId];
    listedAt.delete(orgId);
    flights.delete(orgId);
  }
  const createMemory = { ...state.createMemory };
  for (const key of leftMemory) delete createMemory[key];
  set({ ...state, orgs, createMemory });
}

export function bootCloudCatalog() {
  if (booted) return;
  booted = true;
  unsubscribe = subscribeAccount(syncAccount);
  unsubscribePrivacy = subscribeDataPrivacy(() => {
    ++inboxRevision;
    resetFeed();
    set({ ...state, viewerUserId: undefined }, false);
    clearTimers();
    clearFeedTimer();
    for (const timer of accessTimers.values()) clearTimeout(timer);
    accessTimers.clear();
    if (!privacyEnabled()) syncAccount();
  });
  unsubscribeAccess = onAccessChanged(onAccessChange);
  if (typeof window !== "undefined") {
    window.addEventListener("focus", onWindowChange);
    window.addEventListener("blur", onWindowChange);
    document.addEventListener("visibilitychange", onWindowChange);
  }
  syncAccount();
}

/** For tests. */
export function resetCloudCatalog() {
  unsubscribePrivacy?.();
  unsubscribePrivacy = null;
  unsubscribe?.();
  unsubscribe = null;
  unsubscribeAccess?.();
  unsubscribeAccess = null;
  for (const timer of accessTimers.values()) clearTimeout(timer);
  accessTimers.clear();
  if (typeof window !== "undefined") {
    window.removeEventListener("focus", onWindowChange);
    window.removeEventListener("blur", onWindowChange);
    document.removeEventListener("visibilitychange", onWindowChange);
  }
  clearTimers();
  clearFeedTimer();
  resetFeed();
  ++inboxRevision;
  catalogIdentity = null;
  ++catalogGeneration;
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = null;
  booted = false;
  flights.clear();
  names.clear();
  providers.clear();
  forgetDeletedCloudWorkspaces();
  projectNames.clear();
  listedAt.clear();
  state = EMPTY;
  for (const listener of listeners) listener();
}

/** For tests: write now instead of after the debounce. */
export function flushCloudCatalogSave(): Promise<void> {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = null;
  return saveNow();
}
