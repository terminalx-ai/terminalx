import { GOES_ON_GRACE_MS, goesOnSoon } from "@terminalx/portable/goesOn";
import { compareMessageActivity, newestMessageTime, keepMessageTime } from "@/lib/messageActivity";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { RuntimeSession, RuntimeSessionPatch, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { CloudWorkspaceListItem } from "@/lib/api";
import { applyLiveTabs, closeCloudAgentTab, getCloudAgents, loadCloudAgents, markCloudAgentsOffline, syncLiveTabs, useCloudAgents, watchLiveTabs, type CloudAgentTab } from "@/lib/cloudAgents";
import { cacheCloudSessions, dropCachedCloudSessions, getCloudCatalog, useCloudCatalog, type CachedWorkspaceSessions } from "@/lib/cloudCatalog";
import { onWorkspaceAccess } from "@/lib/cloudCollab";
import { cloudTabTitle } from "@/lib/cloudRowState";
import { onCloudConnected, retainCloudConnection, waitCloudConnected, type CloudTarget } from "@/lib/cloudConnections";
import { dropCloudTerminals } from "@/lib/cloudTerminals";
import { dismissErrorKey, showError } from "@/lib/errorToasts";
import { getSessionStore, openWelcome } from "@/lib/sessions";
import { clearSessionTabsUnder } from "@/lib/terminal";
import { remoteLayoutKey } from "@/lib/sessionTabs";
import { NO_LAYOUT, saveTabLayout } from "@/lib/tabLayouts";
import type { SessionDeletion } from "@/lib/worktreeConfirm";
import { cloudSessionKey, cloudWorkspaceKey, parseCloudWorkspaceKey, type CloudKey, type CloudWorkspaceNode } from "@/types/target";
import type { TabStatus } from "@/types/session";

/**
 * Each cloud workspace's sessions (PRO-23 CS-8), built from what is known,
 * cheapest first, without ever connecting to build it:
 *
 * 1. the launch placeholder: a workspace's first session is known from its
 *    launch intent (`launch.sessionId`/`tabId`) before anything is decrypted;
 * 2. the cache: the list its runtime last reported, saved with the catalog;
 * 3. the agent tabs this desktop holds (its tab cache and checkpoints);
 * 4. the live runtime, whenever something else holds a connection: its
 *    `session.list` and `session.tabs`, then the `session.sessions` (session/2)
 *    and `session.tabs` notifications. A live list replaces the cached one
 *    and is saved in its place.
 *
 * Tab states come from the `cloudAgents` store, which follows the runtime
 * while connected. A stopped workspace never shows a tab as working.
 */

/** How long a failed first read of a workspace's agent tabs waits before it is tried again. */
const TABS_RETRY_MS = 3_000;

export interface CloudSessionTab {
  tabId: string;
  harness: string;
  title: string | null;
  status: TabStatus;
  unread: boolean;
  pendingApprovals: number;
  /** Agent activity dates retained for launch-failure recovery, including checkpoints. */
  created?: string;
  lastMessageAt?: string | null;
  /** Streaming live now. */
  live: boolean;
  /** Its last turn failed and nobody has looked since: an end, which calls nobody (`goesOn.ts`). */
  turnFailed?: boolean;
}

export interface CloudSessionRow {
  rowStatus?: import("@terminalx/portable/sessionStatus").SessionStatusInput;
  manualStatus?: import("@/types/session").ManualStatus;
  automation?: { id: string } | null;
  key: CloudKey;
  orgId: string;
  workspaceId: string;
  sessionId: string;
  title: string;
  branch: string | null;
  worktreeName: string | null;
  created: string;
  modified: string;
  lastMessageAt?: string | null;
  hasMessages?: boolean;
  pinned: boolean;
  archived: boolean;
  tabs: CloudSessionTab[];
  /** The agent tab the runtime last had in front, when its list says. */
  activeTab?: string | null;
  /** Where the session itself is known from. */
  source: "launch" | "cache" | "agents" | "live";
}

// ---- the live lists --------------------------------------------------------

interface LiveList {
  sessions: RuntimeSession[];
  capabilities: string[];
  /** The connection manages the workspace (the runtime's effective authority). */
  manage: boolean;
}

const live = new Map<string, LiveList>();
const listeners = new Set<() => void>();

function publish() {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Workspaces whose runtime says this person has no access: nothing of theirs is listed or cached until it says otherwise. */
const locked = new Set<string>();
/** The connection of each connected workspace, to read its list again when access comes back. */
const connected = new Map<string, { target: CloudTarget; client: WorkspaceRpcClient }>();

const ranOut = (tab: RuntimeSession["tabs"][number]) => typeof tab.goesOnAt === "number" && !goesOnSoon(tab.goesOnAt);

/**
 * The sessions without the times to go on that have passed, and without the row state that was told with such a time:
 * those chats wait for the person now. The runtime may have ended, so that nothing else would say it.
 */
function withoutRunOut(sessions: RuntimeSession[]): RuntimeSession[] {
  if (!sessions.some((session) => session.tabs.some(ranOut))) return sessions;
  return sessions.map((session) => {
    if (!session.tabs.some(ranOut)) return session;
    const goingOn = session.rowStatus?.tabs.some((tab) => tab.activity === "going_on");
    return { ...session, ...(goingOn ? { rowStatus: undefined } : {}), tabs: session.tabs.map((tab) => (ranOut(tab) ? { ...tab, goesOnAt: undefined } : tab)) };
  });
}

let goesOnTimer: ReturnType<typeof setTimeout> | undefined;

/** One timer, for the first time to go on that runs out, as `sessions.ts` keeps one for this computer's chats. */
function watchGoesOn() {
  clearTimeout(goesOnTimer);
  let due = Infinity;
  for (const { sessions } of live.values()) for (const session of sessions) for (const tab of session.tabs) if (typeof tab.goesOnAt === "number") due = Math.min(due, tab.goesOnAt + GOES_ON_GRACE_MS);
  if (due === Infinity) return;
  goesOnTimer = setTimeout(() => {
    let changed = false;
    for (const [key, list] of live) {
      const sessions = withoutRunOut(list.sessions);
      if (sessions === list.sessions) continue;
      live.set(key, { ...list, sessions });
      changed = true;
    }
    watchGoesOn();
    if (changed) publish();
  }, Math.min(Math.max(0, due - Date.now()), 2 ** 31 - 1));
}

function takeLive(target: CloudTarget, sessions: RuntimeSession[], capabilities: string[], manage: boolean) {
  if (locked.has(cloudWorkspaceKey(target.orgId, target.workspaceId))) return;
  const previous = live.get(cloudWorkspaceKey(target.orgId, target.workspaceId))?.sessions
    ?? getCloudCatalog().orgs[target.orgId]?.sessions[target.workspaceId]?.sessions ?? [];
  sessions = withoutRunOut(sessions).map((session) => keepMessageTime(session, previous.find((old) => old.id === session.id)));
  live.set(cloudWorkspaceKey(target.orgId, target.workspaceId), { sessions, capabilities, manage });
  watchGoesOn();
  cacheCloudSessions(target.orgId, target.workspaceId, sessions, capabilities);
  publish();
}

/** When a tab goes on by itself, by the list its runtime sends while connected; null for none, and where no list is held. */
export function liveGoesOnAt(orgId: string, workspaceId: string, tabId: string): number | null {
  return live.get(cloudWorkspaceKey(orgId, workspaceId))?.sessions.flatMap((session) => session.tabs).find((tab) => tab.id === tabId)?.goesOnAt ?? null;
}

function capabilitiesOf(client: WorkspaceRpcClient): string[] {
  const state = client.connection;
  return state.state === "connected" ? state.capabilities : [];
}

/** The runtime reports the effective authority: a demoted admin's manage attachment reads participate. */
export function managesOf(client: WorkspaceRpcClient): boolean {
  const state = client.connection;
  return state.state === "connected" && state.authority === "manage" && (!state.you || state.you.listed === false || state.you.role === "manager");
}

/** The connection's hello says this person has no role on a workspace that has a member list. */
function noAccess(client: WorkspaceRpcClient): boolean {
  const state = client.connection;
  return state.state === "connected" && state.authority !== "manage" && state.you?.role === "none" && state.you.listed !== false;
}

/**
 * This person's access to a workspace ended (its runtime says role none, or
 * the API refused the reconnect). Everything the sidebar shows of it goes at
 * once: its live and saved session lists (session and tab rows), its
 * terminals with their views and the pty list they came from, and the tab
 * asked for in each of its sessions, so no row stays selected under a
 * workspace that now reads "Not shared". The session itself stays selected:
 * its view is the lock pane. Nothing here connects, attaches or resumes.
 */
function forgetWorkspaceContent(key: string) {
  const parsed = parseCloudWorkspaceKey(key);
  if (!parsed) return;
  locked.add(key);
  dropCloudTerminals(key);
  clearSessionTabsUnder(`${key}:`);
  dropCachedCloudSessions(parsed.orgId, parsed.workspaceId);
  if (live.delete(key)) publish();
}

function onAccess(key: string, access: "lost" | "regained") {
  if (access === "lost") return forgetWorkspaceContent(key);
  if (!locked.delete(key)) return;
  // Shared again on the same connection: its sessions can be read now.
  const held = connected.get(key);
  if (held) void refreshCloudSessions(held.target, held.client).catch(() => undefined);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false;
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, k) || !sameValue(objA[k], objB[k])) return false;
  }
  return true;
}

function sameRowStatus(
  a: RuntimeSession["rowStatus"],
  b: RuntimeSession["rowStatus"],
): boolean {
  return sameValue(a, b);
}

/** Fast structural + timestamp comparison avoiding `JSON.stringify` allocations on every 10s poll. */
export function sameRuntimeSessionList(
  a: readonly RuntimeSession[] | undefined,
  b: readonly RuntimeSession[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const sa = a[i];
    const sb = b[i];
    if (
      sa.id !== sb.id ||
      sa.title !== sb.title ||
      sa.modified !== sb.modified ||
      sa.created !== sb.created ||
      sa.lastMessageAt !== sb.lastMessageAt ||
      sa.hasMessages !== sb.hasMessages ||
      sa.pinned !== sb.pinned ||
      sa.archived !== sb.archived ||
      sa.branch !== sb.branch ||
      sa.worktreeName !== sb.worktreeName ||
      sa.manualStatus !== sb.manualStatus ||
      sa.activeTab !== sb.activeTab ||
      sa.automation?.id !== sb.automation?.id ||
      sa.tabs.length !== sb.tabs.length ||
      !sameRowStatus(sa.rowStatus, sb.rowStatus)
    ) {
      return false;
    }
    for (let j = 0; j < sa.tabs.length; j++) {
      const ta = sa.tabs[j];
      const tb = sb.tabs[j];
      if (
        ta.id !== tb.id ||
        ta.harness !== tb.harness ||
        ta.title !== tb.title ||
        ta.status !== tb.status ||
        ta.created !== tb.created ||
        ta.lastMessageAt !== tb.lastMessageAt ||
        ta.hasMessages !== tb.hasMessages ||
        (ta.goesOnAt ?? null) !== (tb.goesOnAt ?? null) ||
        !!ta.turnFailed !== !!tb.turnFailed
      ) {
        return false;
      }
    }
  }
  return true;
}

/** Read the lists on every connect and follow them while connected. */
function onConnected(target: CloudTarget, client: WorkspaceRpcClient): () => void {
  const scope = { organizationId: target.orgId, workspaceId: target.workspaceId };
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  const capabilities = capabilitiesOf(client);
  const manage = managesOf(client);
  let open = true;
  connected.set(key, { target, client });
  // This connection's own word on access decides afresh.
  if (noAccess(client)) forgetWorkspaceContent(key);
  else locked.delete(key);
  void client
    .listSessions()
    .then((sessions) => open && takeLive(target, sessions, capabilities, manage))
    .catch(() => undefined);
  // Sessions are read again on the poll below; the tabs are not, so a first read that fails is tried again a few
  // times while the connection is open, rather than leaving the workspace without its agents. After the last try it
  // says so, with a way to read them again.
  const tabsErrorKey = `cloud-tabs:${key}`;
  const readTabs = (left: number): void => void client
    .listAgentTabs()
    .then((tabs) => { if (!open) return; applyLiveTabs(scope, tabs); dismissErrorKey(tabsErrorKey); })
    .catch((e: unknown) => {
      if (!open) return;
      if (left > 0) setTimeout(() => open && readTabs(left - 1), TABS_RETRY_MS);
      else showError("Couldn’t read this VM’s agent tabs", e, { key: tabsErrorKey, tone: "warning", actions: [{ label: "Try again", icon: "retry", primary: true, run: () => readTabs(0) }] });
    });
  readTabs(3);
  let readingStatus = false;
  const statusTimer = setInterval(() => {
    if (readingStatus || document.hidden) return;
    readingStatus = true;
    void client.listSessions().then((sessions) => {
      if (open && !sameRuntimeSessionList(withoutRunOut(sessions), live.get(key)?.sessions)) takeLive(target, sessions, capabilities, manage);
    }).catch(() => {
      const known = live.get(key);
      if (open && known?.sessions.some((session) => session.rowStatus)) takeLive(target, known.sessions.map((session) => ({ ...session, rowStatus: undefined })), capabilities, manage);
    }).finally(() => { readingStatus = false; });
  }, 10_000);
  const stopTabs = watchLiveTabs(scope, client);
  const stopSessions = client.onSessions((sessions) => open && takeLive(target, sessions, capabilities, manage));
  return () => {
    open = false;
    dismissErrorKey(tabsErrorKey);
    clearInterval(statusTimer);
    stopTabs();
    stopSessions();
    if (connected.get(key)?.client === client) connected.delete(key);
    // What the runtime said of each tab is the last known state from here on: a newer checkpoint may say a turn
    // finished. Without the window open on the workspace (the CLI's `read` and `wait`, PRO-109), nothing else says so.
    markCloudAgentsOffline(scope);
    // The cached copy (the same list) takes over.
    if (live.delete(key)) publish();
  };
}

let booted: (() => void) | null = null;

/** Start following every connection's session lists, and each workspace's access. Idempotent. */
export function bootCloudSessions() {
  if (booted) return;
  const stopConnections = onCloudConnected(onConnected);
  const stopAccess = onWorkspaceAccess(onAccess);
  booted = () => {
    stopConnections();
    stopAccess();
  };
}

/** For tests. */
export function resetCloudSessions() {
  booted?.();
  booted = null;
  live.clear();
  watchGoesOn();
  locked.clear();
  connected.clear();
  publish();
}

// ---- building a workspace's rows ------------------------------------------

function tabStatus(status: TabStatus, stopped: boolean): TabStatus {
  // A stopped workspace is never shown as working, whatever was cached.
  return stopped && status === "in_progress" ? "idle" : status;
}

function iso(at: number | null | undefined): string {
  return new Date(at ?? 0).toISOString();
}

/**
 * A workspace's sessions, pinned first then newest (the order local sessions
 * use), archived ones only with `showArchived` (or when selected).
 */
export function buildCloudSessions(input: {
  item: CloudWorkspaceListItem;
  cached?: CachedWorkspaceSessions | null;
  live?: RuntimeSession[] | null;
  agentTabs?: readonly CloudAgentTab[];
  showArchived?: boolean;
  includeArchived?: boolean;
  selectedKey?: string | null;
}): CloudSessionRow[] {
  const { item } = input;
  const { orgId, id: workspaceId, name, state, launch } = item.workspace;
  const stopped = state === "suspended" || state === "archived";
  // Not shared with this person (saas §21.2): nothing this desktop kept of
  // the workspace is listed, no session title, tab or status. One row, named
  // after the workspace, opens the lock pane: the selected session if it is
  // here, else the first one the launch intent names.
  if (item.workspace.you?.role === "none") {
    const prefix = `${cloudWorkspaceKey(orgId, workspaceId)}:`;
    const selected = input.selectedKey?.startsWith(prefix) ? input.selectedKey.slice(prefix.length) : null;
    const sessionId = selected || launch?.sessionId || null;
    if (!sessionId) return [];
    return [
      {
        key: cloudSessionKey(orgId, workspaceId, sessionId),
        orgId,
        workspaceId,
        sessionId,
        title: name,
        branch: null,
        worktreeName: null,
        created: iso(item.workspace.createdAt),
        modified: iso(item.workspace.lastActivityAt ?? item.workspace.updatedAt),
        pinned: false,
        archived: false,
        tabs: [],
        source: "launch",
      },
    ];
  }
  const agentTabs = new Map((input.agentTabs ?? []).map((tab) => [tab.tabId, tab]));
  const rows = new Map<string, CloudSessionRow>();
  const source: CloudSessionRow["source"] = input.live ? "live" : "cache";
  const listed = input.live ?? input.cached?.sessions ?? [];

  const tabOf = (tabId: string, fallback: { harness: string; title?: string | null; status: TabStatus; created?: string; lastMessageAt?: string | null; goesOnAt?: number | null; turnFailed?: boolean }, session?: { title: string | null | undefined; first: boolean }): CloudSessionTab => {
    const known = agentTabs.get(tabId);
    const status = known ? known.info.status : fallback.status;
    const title = known?.info.title ?? fallback.title ?? null;
    // Decided here once, for every row, count and notice: a chat that goes on by itself is at work, and one whose turn
    // failed has ended, though both wait. What the agent asks comes first; only a live list says that a chat goes on.
    const waits = status === "waiting" && !known?.info.pendingPermissions.length;
    const goesOn = waits && !!input.live && goesOnSoon(fallback.goesOnAt);
    const failed = !goesOn && !!fallback.turnFailed && (waits || status === "completed");
    return {
      tabId,
      harness: known?.info.harness || fallback.harness,
      // A tab added to a session has no title of its own until its first message.
      title: session ? cloudTabTitle(title, session.title, session.first) : title,
      status: tabStatus(goesOn ? "in_progress" : failed ? "completed" : status, stopped),
      unread: failed && waits ? true : known ? known.unread : status === "completed",
      pendingApprovals: known?.info.pendingPermissions.length ?? 0,
      live: known?.live ?? false,
      ...(failed ? { turnFailed: true } : {}),
      created: known?.info.created ?? fallback.created,
      lastMessageAt: newestMessageTime(known?.info.lastMessageAt, fallback.lastMessageAt),
    };
  };

  for (const session of listed) {
    rows.set(session.id, {
      key: cloudSessionKey(orgId, workspaceId, session.id),
      orgId,
      workspaceId,
      sessionId: session.id,
      title: session.title || name,
      rowStatus: source === "live" ? session.rowStatus : undefined,
      branch: session.branch ?? null,
      worktreeName: session.worktreeName ?? null,
      created: session.created,
      modified: session.modified,
      lastMessageAt: newestMessageTime(session.lastMessageAt, ...session.tabs.flatMap((tab) => [agentTabs.get(tab.id)?.info.lastMessageAt, agentTabs.get(tab.id)?.info.sessionLastMessageAt])),
      hasMessages: session.hasMessages || session.tabs.some((tab) => tab.hasMessages || agentTabs.get(tab.id)?.info.hasMessages || agentTabs.get(tab.id)?.info.sessionHasMessages),
      pinned: session.pinned,
      manualStatus: session.manualStatus,
      archived: session.archived,
      automation: session.automation,
      tabs: session.tabs.map((tab, index) => tabOf(tab.id, { harness: tab.harness, title: tab.title, status: tab.status, created: tab.created, lastMessageAt: tab.lastMessageAt, goesOnAt: tab.goesOnAt, turnFailed: tab.turnFailed }, { title: session.title, first: index === 0 })),
      activeTab: session.activeTab ?? null,
      source,
    });
  }

  // Tabs this desktop knows whose session the list does not have (yet).
  if (!input.live) {
    for (const tab of agentTabs.values()) {
      const sessionId = tab.info.sessionId;
      if (!sessionId || tab.placeholder) continue;
      let row = rows.get(sessionId);
      if (!row) {
        row = {
          key: cloudSessionKey(orgId, workspaceId, sessionId),
          orgId,
          workspaceId,
          sessionId,
          title: tab.info.title || name,
          branch: null,
          worktreeName: null,
          created: tab.info.sessionCreated || tab.info.created || iso(item.workspace.createdAt),
          modified: tab.info.modified || iso(item.workspace.updatedAt),
          lastMessageAt: tab.info.lastMessageAt,
          hasMessages: tab.info.hasMessages || tab.info.sessionHasMessages,
          pinned: false,
          archived: false,
          tabs: [],
          source: "agents",
        };
        rows.set(sessionId, row);
      }
      row.lastMessageAt = newestMessageTime(row.lastMessageAt, tab.info.lastMessageAt, tab.info.sessionLastMessageAt);
      row.hasMessages ||= tab.info.hasMessages || tab.info.sessionHasMessages;
      if (tab.info.sessionCreated) row.created = tab.info.sessionCreated;
      if (!row.tabs.some((known) => known.tabId === tab.tabId)) row.tabs.push(tabOf(tab.tabId, { harness: tab.info.harness, status: tab.info.status }));
    }
  }

  // The launch placeholder: the first session, before any list names it.
  if (!input.live && launch?.sessionId && !rows.has(launch.sessionId)) {
    rows.set(launch.sessionId, {
      key: cloudSessionKey(orgId, workspaceId, launch.sessionId),
      orgId,
      workspaceId,
      sessionId: launch.sessionId,
      title: name,
      branch: launch.workBranch || null,
      worktreeName: null,
      created: iso(launch.timings?.requestedAt ?? item.workspace.createdAt),
      modified: iso(item.workspace.lastActivityAt ?? item.workspace.updatedAt),
      pinned: false,
      archived: false,
      tabs: launch.tabId ? [tabOf(launch.tabId, { harness: launch.agent, status: "idle" })] : [],
      source: "launch",
    });
  }

  return [...rows.values()]
    .filter((row) => input.includeArchived || row.archived === !!input.showArchived || row.key === input.selectedKey)
    .sort((a, b) => compareMessageActivity(a, b, a.sessionId, b.sessionId));
}

/**
 * Whether an agent has run in the workspace: a session with a tab, from what
 * this desktop knows (the saved list, a live one, its agent tabs), never by
 * connecting. A failed first prompt is then history (#499, `launchFailureStands`).
 */
export function cloudAgentRan(item: CloudWorkspaceListItem): boolean {
  const { orgId, id: workspaceId } = item.workspace;
  const rows = buildCloudSessions({
    item,
    cached: getCloudCatalog().orgs[orgId]?.sessions[workspaceId] ?? null,
    live: live.get(cloudWorkspaceKey(orgId, workspaceId))?.sessions ?? null,
    agentTabs: getCloudAgents({ organizationId: orgId, workspaceId }).tabs,
  });
  return rows.some((row) => row.tabs.length > 0);
}

/** The status a session row's stripe shows: the most urgent of its tabs. */
export function cloudSessionStatus(row: CloudSessionRow): TabStatus {
  let out: TabStatus = "idle";
  for (const tab of row.tabs) {
    if (tab.status === "waiting" || tab.pendingApprovals > 0) return "waiting";
    if (tab.status === "in_progress") out = "in_progress";
    else if (tab.status === "completed" && tab.unread && out === "idle") out = "completed";
  }
  return out;
}

/** What the runtime of a workspace can do with sessions, from the live connection or the cache; null when never known. */
export function cloudSessionCapabilities(orgId: string, workspaceId: string, cached: CachedWorkspaceSessions | undefined): string[] | null {
  return live.get(cloudWorkspaceKey(orgId, workspaceId))?.capabilities ?? cached?.capabilities ?? null;
}

/** A workspace's live session list, while a connection follows it; null otherwise. */
export function liveCloudSessionList(orgId: string, workspaceId: string): RuntimeSession[] | null {
  return live.get(cloudWorkspaceKey(orgId, workspaceId))?.sessions ?? null;
}

/** Told whenever any workspace's live session list changes. */
export function subscribeCloudSessionLists(listener: () => void): () => void {
  return subscribe(listener);
}

/** Whether the workspace's rows come from a live runtime now. */
export function hasLiveCloudSessions(orgId: string, workspaceId: string): boolean {
  return live.has(cloudWorkspaceKey(orgId, workspaceId));
}

/**
 * A workspace's session rows for the sidebar. `load` reads this desktop's tab
 * cache and checkpoint list (no connection, no compute); pass it only for
 * rows that are shown.
 */
export function useCloudWorkspaceSessions(node: CloudWorkspaceNode, options: { load: boolean; showArchived: boolean; selectedKey: string | null }): {
  sessions: CloudSessionRow[];
  capabilities: string[] | null;
  /**
   * May rename, pin, archive and delete sessions: the live connection's
   * authority, else the list's role (saas §21.2), else as before.
   */
  manage: boolean;
  known: boolean;
} {
  const { orgId, id: workspaceId } = node.item.workspace;
  const key = cloudWorkspaceKey(orgId, workspaceId);
  const catalog = useCloudCatalog();
  const cached = catalog.orgs[orgId]?.sessions[workspaceId];
  const liveList = useSyncExternalStore(subscribe, () => live.get(key) ?? null, () => null);
  const scope = useMemo(() => ({ organizationId: orgId, workspaceId }), [orgId, workspaceId]);
  const agents = useCloudAgents(scope);
  useEffect(() => {
    if (options.load) void loadCloudAgents(scope).catch(() => undefined);
  }, [options.load, scope]);
  const sessions = useMemo(
    () => buildCloudSessions({ item: node.item, cached, live: liveList?.sessions ?? null, agentTabs: agents.tabs, showArchived: options.showArchived, selectedKey: options.selectedKey }),
    [node.item, cached, liveList, agents.tabs, options.showArchived, options.selectedKey],
  );
  return {
    sessions,
    capabilities: liveList?.capabilities ?? cached?.capabilities ?? null,
    manage: liveList ? liveList.manage : node.item.workspace.you ? node.item.workspace.you.role === "manager" : true,
    // A tab known only from a checkpoint names no session yet (an admin can list them where a member cannot): it is not knowing the sessions.
    known: !!liveList || !!cached || agents.tabs.some((tab) => !tab.placeholder && !!tab.info.sessionId) || !!node.item.workspace.launch?.sessionId,
  };
}

const NO_ITEM = { workspace: { orgId: "", id: "" } } as CloudWorkspaceListItem;

/** `cloudAgentRan`, following the sessions as they change: a failed first task is then history (#499). */
export function useCloudAgentRan(item: CloudWorkspaceListItem | null): boolean {
  const node = useMemo(() => ({ key: cloudWorkspaceKey(item?.workspace.orgId ?? "", item?.workspace.id ?? ""), item: item ?? NO_ITEM, placedBy: null }), [item]);
  const { sessions } = useCloudWorkspaceSessions(node, { load: false, showArchived: false, selectedKey: null });
  return !!item && sessions.some((row) => row.tabs.length > 0);
}

// ---- session/2 actions ----------------------------------------------------

const CONNECT_WITHIN_MS = 30_000;

/**
 * Run `work` on the workspace's runtime: a connection is held (with
 * `connect`, never `wake`) for as long as it takes. A stopped workspace is
 * refused rather than resumed.
 */
async function onRuntime<T>(row: Pick<CloudSessionRow, "orgId" | "workspaceId">, work: (client: WorkspaceRpcClient) => Promise<T>): Promise<T> {
  const lease = await retainCloudConnection({ orgId: row.orgId, workspaceId: row.workspaceId }, "connect");
  try {
    // The lease's client of now, never one that was replaced since the lease was taken.
    return await work(await waitCloudConnected(lease, CONNECT_WITHIN_MS, { stoppedIsError: true }));
  } finally {
    lease.release();
  }
}

function applySession(row: CloudTarget, session: RuntimeSession | null, removed: readonly string[] = []) {
  const key = cloudWorkspaceKey(row.orgId, row.workspaceId);
  const current = live.get(key);
  if (!current) return;
  let sessions = current.sessions.filter((existing) => !removed.includes(existing.id));
  if (session) sessions = sessions.some((existing) => existing.id === session.id) ? sessions.map((existing) => (existing.id === session.id ? session : existing)) : [...sessions, session];
  takeLive({ orgId: row.orgId, workspaceId: row.workspaceId }, sessions, current.capabilities, current.manage);
}

/** Sessions the runtime deleted (a worktree removed with everything in it): gone from the live list at once. */
export function forgetCloudSessions(target: CloudTarget, removed: readonly string[]) {
  applySession(target, null, removed);
}

export function updateCloudSession(row: CloudSessionRow, patch: RuntimeSessionPatch): Promise<void> {
  const before = getSessionStore();
  return onRuntime(row, async (client) => {
    const session = await client.updateSession(row.sessionId, patch);
    applySession(row, session ?? null);
    const now = getSessionStore();
    if (patch.archived === true && (session?.archived ?? true) && before.selectedSessionId === row.key && now.selectedSessionId === row.key && now.navigationVersion === before.navigationVersion) openWelcome();
  });
}

/**
 * How a runtime's refusal starts when a worktree is not clean and merged and needs the second confirmation.
 * The engine writes it (`NEEDS_CONFIRMATION` in src-tauri `session_ops.rs`), so these are its words, not the app's.
 */
export const NEEDS_SECOND_CONFIRMATION = "This workspace needs a second confirmation before it is removed";

/**
 * Delete a session and its transcripts on the VM. Its worktree goes with it
 * only when no other session runs there, and, when it is not clean and
 * merged, only with `confirmedUnsafe`.
 */
export function deleteCloudSession(row: CloudSessionRow, options: { confirmedUnsafe?: boolean } = {}): Promise<SessionDeletion> {
  return onRuntime(row, async (client) => {
    const result = await client.deleteSession(row.sessionId, { removeWorktree: !!row.worktreeName, confirmedUnsafe: options.confirmedUnsafe });
    const deleted = result.deleted?.length ? result.deleted : [row.sessionId];
    applySession(row, null, deleted);
    // What this viewer arranged of each deleted session's tabs goes with it (#1325).
    for (const sessionId of deleted) saveTabLayout(remoteLayoutKey(cloudSessionKey(row.orgId, row.workspaceId, sessionId)), NO_LAYOUT);
    return { keptBranch: result.keptBranch, worktreeKept: result.worktreeKept };
  });
}

/** Read a workspace's list again now, e.g. after creating a session on a runtime without `session/2` notifications. */
export async function refreshCloudSessions(target: CloudTarget, client: WorkspaceRpcClient): Promise<void> {
  takeLive(target, await client.listSessions(), capabilitiesOf(client), managesOf(client));
}

/** Close one agent tab of a cloud session from the Left Sidebar, matching local tab close. */
export function closeCloudSessionTab(row: Pick<CloudSessionRow, "orgId" | "workspaceId" | "sessionId">, tabId: string): Promise<void> {
  const scope = { organizationId: row.orgId, workspaceId: row.workspaceId };
  return onRuntime(row, async (client) => {
    await closeCloudAgentTab(scope, tabId, client);
    await syncLiveTabs(scope, client).catch(() => undefined);
    await refreshCloudSessions({ orgId: row.orgId, workspaceId: row.workspaceId }, client).catch(() => undefined);
  });
}

/** Rename a cloud session by its composite `cloud:<org>:<ws>:<session>` key. */
export function renameCloudSessionByKey(key: string, title: string): Promise<void> {
  const parsed = parseCloudWorkspaceKey(key);
  if (!parsed?.sessionId) return Promise.resolve();
  const row = {
    key: key as CloudKey,
    orgId: parsed.orgId,
    workspaceId: parsed.workspaceId,
    sessionId: parsed.sessionId,
  } as CloudSessionRow;
  return updateCloudSession(row, { title });
}

/** Archive a cloud session by its composite `cloud:<org>:<ws>:<session>` key (e.g. from `session.archive` shortcut). */
export function archiveCloudSessionByKey(key: string): Promise<void> {
  const parsed = parseCloudWorkspaceKey(key);
  if (!parsed?.sessionId) return Promise.resolve();
  const row = {
    key: key as CloudKey,
    orgId: parsed.orgId,
    workspaceId: parsed.workspaceId,
    sessionId: parsed.sessionId,
  } as CloudSessionRow;
  return updateCloudSession(row, { archived: true });
}

