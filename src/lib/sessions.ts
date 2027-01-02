import { GOES_ON_GRACE_MS, goesOnByItself, tabEndUnread } from "@terminalx/portable/goesOn";
import { dropEditors, isReviewEditor, pruneReviewTabs } from "@/lib/editors";
import { forgetClosedTabViews } from "@/lib/tabViews";
import { isSwarmWorkerTab } from "@/lib/tabFront";
import { keepMessageTime } from "@/lib/messageActivity";
import { syncSessionActivity, syncSessionActivityDelta } from "@/lib/idleUpdate";
import { syncSessionTabStatus } from "@/lib/sessionRowStatus";
import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { api, agent, workStatus, type WorkspaceRemoveOptions } from "@/lib/api";
import { forgetSidebarWindow, getPrefs, pruneSidebarWindows, setPrefs, sidebarChatWindowLabels } from "@/lib/prefs";
import { getAccount } from "@/lib/account";
import { botChats } from "@/lib/botChats";
import { cloudKeyOrgId, mayStartCloudSessions } from "@/lib/multiOrg";
import { dismissErrorKey, runTerminalOpen, showError } from "@/lib/errorToasts";
import { discardAttachments, moveAttachments, takeAttachments } from "@/lib/attachmentHandover";
import { activateLatestTerminal, closeSessionShells, dropSessionTerminals, dropTabTerminals, setArchivedTerminalSessions, setSelectedAgent } from "@/lib/terminal";
import { buildPaletteIndex, type PaletteIndex } from "@/lib/commandPalette";
import { bootTabLayouts, getTabState } from "@/lib/tabLayouts";
import { isCompactWindow } from "@/lib/appWindow";
import { listenForChatWindowDrafts } from "@/lib/chatWindowHandoff";
import { scheduleIdle } from "@/lib/idle";
import { clearDrafts, getDraft, setDraft } from "@/lib/drafts";
import { forgetComposerDrafts } from "@/lib/composerDrafts";
import {
  isOptimisticSessionId,
  registerOptimisticSessionHost,
  registerReconciledSessionKey,
  saveOptimisticRollback,
  type OptimisticRollback,
} from "@/lib/optimisticSession";
import { migrateNewSessionOverview, rollbackNewSessionOverview } from "@/lib/newSessionOverview";
import type { NewQuickChat, OpenTarget } from "@/lib/api";
import { isLocalKey } from "@/types/target";
import { hasHeldHandoffs, pruneHandoffs } from "@/lib/pendingHandoffs";
import type {
  ProjectPatch,
  Workspace, WorkspaceRestorePreview, HarnessInfo, IssueRef, Project, SessionEntry, TabEntry } from "@/types/session";

/**
 * The index of sessions and projects, mirrored from ~/.raccoon and kept in a
 * module store so every component reads one copy. Mutations go through the
 * backend first and the store second; the backend is the source of truth.
 */
export interface SessionStoreState {
  loaded: boolean;
  projects: Project[];
  lastProject: string | null;
  sessions: SessionEntry[];
  harnesses: HarnessInfo[];
  /** The folder New chat runs in; its sessions are chats, listed apart from projects. */
  chatsPath: string | null;
  selectedSessionId: string | null;
  /** The workspace whose last tab closed, available to Reopen while at welcome. */
  closedWorkspaceSessionId: string | null;
  /** Explicit navigation also reveals a destination that was collapsed. */
  navigationVersion: number;
  /** What the workspace shows when no session is selected. */
  view: "home" | "welcome" | "new" | "issues" | "agents" | "portfolio" | "automations" | "plans" | "skills" | "project" | "projectSetup" | "bots" | "bot" | "cloud";
  /** Optional workstream section id to focus when opening the Portfolio view. */
  selectedPortfolioWorkstreamId?: string | null;
  /** The issues browser opens its new-issue form when it next shows; it sets this back. */
  newIssueRequested: boolean;
  /** A cross-workspace navigation request can open one automation directly. */
  selectedAutomationId: string | null;
  /** The bot whose view is open (PRO-468): its id, the one stable reference to it. */
  selectedBotId: string | null;
  /** A tab menu can open Skills already narrowed to that tab's reach. */
  skillsFilter: { agent: string; projectPath: string } | null;
  showArchived: boolean;
  /** Which project the sidebar is focused on (its workspaces and sessions). */
  selectedProject: string | null;
  /** Workspaces per project path, refreshed on demand. */
  workspaces: Record<string, Workspace[]>;
  workspacesLoading: Record<string, boolean>;
  /**
   * A cloud workspace shown in the main slot (`cloud:<orgId>:<workspaceId>`),
   * with the sidebar kept. Any other navigation clears it.
   */
  selectedCloudWorkspace: string | null;
  /**
   * The session the new-session form was opened over: it stays drawn behind
   * the form, which is a dialog, and closing the form goes back to it.
   */
  newSessionReturn: { sessionId: string | null; view: SessionStoreState["view"] } | null;
  /** A new-session form pre-filled from a workspace row. */
  newSessionPreset: { projectPath: string; cwd: string | null; fromBranch?: string } | null;
  /** An ordinary chat in the shared Chats directory, composed before its first send. */
  newSessionChat: boolean;
  /** A keyboard request to show Start from in the new-session form. */
  startFromRequest: number;
  /** One-shot prompt draft handed to NewSessionView (e.g. from Automations); consumed once and cleared on navigation away. */
  /** `team`: opened with Team mode on. The command goes in front of what the box already holds; nothing in it is replaced. */
  newSessionPrompt: { text: string; nonce: number; team?: true } | null;
  /** Personal local section chosen from its header; cleared on leaving the composer. */
  newSessionSectionId: string | null;
  /**
   * A new-session form for a cloud project (`cloud:<orgId>:<identity>`),
   * from the project row's `+`. Cleared by the same navigation that clears
   * `newSessionPreset`, and by any local preset.
   */
  cloudSessionPreset: { projectKey: string } | null;
  /**
   * A new-session form that runs on a paired machine (PRO-348): its "Where it
   * runs" menu chose the machine, and the project there when one is chosen
   * (`projectId` from `machine.projects`). Cleared by the same navigation that
   * clears `cloudSessionPreset`, and by any local or cloud preset: choosing
   * This Mac again leaves no machine state behind.
   */
  machineSessionPreset: { machineId: string; projectId: string | null; useWorktree?: boolean } | null;
  /** The cloud project the reader last clicked (`cloud:<orgId>:<identity>`); any local project focus clears it. */
  selectedCloudProject: string | null;
}

type State = SessionStoreState;

const EMPTY_PALETTE_INDEX: PaletteIndex = { sessions: [], workspaces: [], projects: [] };
let cachedPaletteInput: {
  sessions: SessionEntry[];
  projects: Project[];
  workspaces: Record<string, Workspace[]>;
  harnesses: HarnessInfo[];
  index: PaletteIndex;
} | null = null;

/** Lazily build and cache the normalized palette index only when the Command Palette is open. */
export function getPaletteIndex(current: Pick<State, "sessions" | "projects" | "workspaces" | "harnesses"> = state): PaletteIndex {
  if (
    cachedPaletteInput &&
    cachedPaletteInput.sessions === current.sessions &&
    cachedPaletteInput.projects === current.projects &&
    cachedPaletteInput.workspaces === current.workspaces &&
    cachedPaletteInput.harnesses === current.harnesses
  ) {
    return cachedPaletteInput.index;
  }
  const index = !current.sessions.length && !current.projects.length
    ? EMPTY_PALETTE_INDEX
    : buildPaletteIndex(current.sessions, current.projects, current.workspaces, current.harnesses);
  cachedPaletteInput = {
    sessions: current.sessions,
    projects: current.projects,
    workspaces: current.workspaces,
    harnesses: current.harnesses,
    index,
  };
  return index;
}

let state: State = {
  loaded: false,
  projects: [],
  lastProject: null,
  sessions: [],
  harnesses: [],
  chatsPath: null,
  selectedSessionId: null,
  closedWorkspaceSessionId: null,
  navigationVersion: 0,
  view: "welcome",
  selectedPortfolioWorkstreamId: null,
  newIssueRequested: false,
  selectedAutomationId: null,
  selectedBotId: null,
  skillsFilter: null,
  showArchived: getPrefs().sidebarShowArchived,
  selectedProject: null,
  workspaces: {},
  workspacesLoading: {},
  selectedCloudWorkspace: null,
  newSessionReturn: null,
  newSessionPreset: null,
  newSessionChat: false,
  startFromRequest: 0,
  newSessionPrompt: null,
  newSessionSectionId: null,
  cloudSessionPreset: null,
  machineSessionPreset: null,
  selectedCloudProject: null,
};

const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
interface OptimisticOrigin {
  view: State["view"];
  newSessionPreset: State["newSessionPreset"];
  newSessionChat: boolean;
  newSessionSectionId: string | null;
}
const optimisticOrigins = new Map<string, OptimisticOrigin>();
const EMPTY_STRINGS: string[] = [];
/** Cached index of `state.sessions` by session id so single-session upserts/patches are O(1). */
let sessionIndexById = new Map<string, number>();
/** Cached archived session ids so structural updates that do not toggle `archived` skip rescanning all sessions. */
const archivedSessionIds = new Set<string>();
/** Cached workspace paths per project so `upsertSession` checks workspace staleness in O(1). */
const workspacePathsByProject = new Map<string, Set<string>>();

function rebuildSessionIndexes(sessions: readonly SessionEntry[]) {
  sessionIndexById = new Map();
  archivedSessionIds.clear();
  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i];
    sessionIndexById.set(session.id, i);
    if (session.archived) archivedSessionIds.add(session.id);
  }
}

function findSessionIndex(sessions: readonly SessionEntry[], id: string): number {
  const cached = sessionIndexById.get(id);
  if (cached !== undefined && sessions[cached]?.id === id) return cached;
  return sessions.findIndex((x) => x.id === id);
}

/** O(1) lookup of a session in the store by id using `sessionIndexById`. */
export function getSessionById(sessionId: string): SessionEntry | undefined {
  const cached = sessionIndexById.get(sessionId);
  if (cached !== undefined) {
    const entry = state.sessions[cached];
    if (entry?.id === sessionId) return entry;
  }
  return undefined;
}

/** O(1) check for whether `(sessionId, tabId)` exists in the current session list. */
export function hasLiveTab(sessionId: string, tabId: string): boolean {
  const session = getSessionById(sessionId);
  if (!session) return false;
  const tabs = session.tabs;
  for (let i = 0; i < tabs.length; i++) {
    if (tabs[i].id === tabId) return true;
  }
  return false;
}

function syncWorkspacePathIndex(
  nextWorkspaces: Record<string, Workspace[]>,
  prevWorkspaces: Record<string, Workspace[]>,
) {
  for (const key of workspacePathsByProject.keys()) {
    if (!(key in nextWorkspaces)) workspacePathsByProject.delete(key);
  }
  for (const key of Object.keys(nextWorkspaces)) {
    const list = nextWorkspaces[key];
    if (list !== prevWorkspaces[key] || !workspacePathsByProject.has(key)) {
      const set = new Set<string>();
      for (let i = 0; i < list.length; i++) set.add(list[i].path);
      workspacePathsByProject.set(key, set);
    }
  }
}

function isKnownWorkspacePath(projectPath: string, cwd: string): boolean {
  const cached = workspacePathsByProject.get(projectPath);
  if (cached) return cached.has(cwd);
  const known = state.workspaces[projectPath];
  if (!known?.length) return false;
  for (let i = 0; i < known.length; i++) {
    if (known[i].path === cwd) return true;
  }
  return false;
}

/** Whether a row drawn from this tab may read otherwise now: another status, a failed turn, or another time to go on by itself. */
const tabReadsOtherwise = (before: TabEntry, after: TabEntry | undefined) =>
  after?.status !== before.status || (after.goesOnAt ?? null) !== (before.goesOnAt ?? null) || !!after.turnFailed !== !!before.turnFailed;

function diffSessionTabs(
  prevTabs: readonly TabEntry[],
  nextTabs: readonly TabEntry[],
): { closed: string[]; tabIdsUnchanged: boolean; tabStatusChanged: boolean } {
  const prevLen = prevTabs.length;
  const nextLen = nextTabs.length;
  let sameOrderIds = prevLen === nextLen;
  let tabStatusChanged = prevLen !== nextLen;
  if (sameOrderIds) {
    for (let i = 0; i < prevLen; i++) {
      if (prevTabs[i].id !== nextTabs[i].id) {
        sameOrderIds = false;
        break;
      }
      if (tabReadsOtherwise(prevTabs[i], nextTabs[i])) tabStatusChanged = true;
    }
    if (sameOrderIds) {
      return { closed: EMPTY_STRINGS, tabIdsUnchanged: true, tabStatusChanged };
    }
  }
  if (!tabStatusChanged) {
    for (let i = 0; i < prevLen; i++) {
      if (tabReadsOtherwise(prevTabs[i], nextTabs[i])) {
        tabStatusChanged = true;
        break;
      }
    }
  }
  const closed: string[] = [];
  if (prevLen > 0) {
    if (nextLen === 0) {
      for (let i = 0; i < prevLen; i++) closed.push(prevTabs[i].id);
    } else if (nextLen <= 6) {
      for (let i = 0; i < prevLen; i++) {
        const id = prevTabs[i].id;
        let kept = false;
        for (let j = 0; j < nextLen; j++) {
          if (nextTabs[j].id === id) {
            kept = true;
            break;
          }
        }
        if (!kept) closed.push(id);
      }
    } else {
      const nextIds = new Set<string>();
      for (let j = 0; j < nextLen; j++) nextIds.add(nextTabs[j].id);
      for (let i = 0; i < prevLen; i++) {
        if (!nextIds.has(prevTabs[i].id)) closed.push(prevTabs[i].id);
      }
    }
  }
  return { closed, tabIdsUnchanged: false, tabStatusChanged };
}

interface SessionSetDelta {
  removedTabs: string[];
  archivedChanged: boolean;
  selectedAffected: boolean;
  closedWorkspaceAffected: boolean;
  /** Present when indices of untouched sessions did not shift (single/batch upsert or patch). */
  indexUpdates?: Array<{ id: string; index: number; archived: boolean }>;
}

interface SessionActivityDelta {
  prev: SessionEntry | undefined;
  next: SessionEntry | undefined;
}

function set(
  patch: Partial<State>,
  options?: { membershipUnchanged?: boolean; delta?: SessionSetDelta; activityDelta?: SessionActivityDelta },
) {
  const membershipUnchanged = options?.membershipUnchanged === true;
  const delta = options?.delta;
  // Preserve pending optimistic sessions across background `listSessions` refreshes.
  let sessionsPatch = patch.sessions;
  if (sessionsPatch && !membershipUnchanged && !delta && optimisticOrigins.size > 0) {
    const incomingIds = new Set<string>();
    for (let i = 0; i < sessionsPatch.length; i++) incomingIds.add(sessionsPatch[i].id);
    const missingOptimistic = state.sessions.filter(
      (session) => optimisticOrigins.has(session.id) && !incomingIds.has(session.id),
    );
    if (missingOptimistic.length) {
      sessionsPatch = [...sessionsPatch, ...missingOptimistic];
    }
  }
  const next = { ...state, ...patch, ...(sessionsPatch ? { sessions: sessionsPatch } : {}) };
  // Background deletion/archival must not replace another destination or an explicit draft.
  if (sessionsPatch && !membershipUnchanged && !("selectedSessionId" in patch)) {
    if (delta) {
      if (delta.selectedAffected) {
        next.selectedSessionId = null;
        next.view = "welcome";
      }
    } else if (state.selectedSessionId) {
      const prevIdx = findSessionIndex(state.sessions, state.selectedSessionId);
      const previous = prevIdx >= 0 ? state.sessions[prevIdx] : undefined;
      if (previous) {
        const selected = sessionsPatch.find((session) => session.id === previous.id);
        if (!selected || (!previous.archived && selected.archived)) {
          next.selectedSessionId = null;
          next.view = "welcome";
        }
      }
    }
  }
  if ((patch.view && patch.view !== "welcome") || patch.selectedSessionId || patch.selectedCloudWorkspace) next.closedWorkspaceSessionId = null;
  if (sessionsPatch && !membershipUnchanged && next.closedWorkspaceSessionId) {
    if (delta) {
      if (delta.closedWorkspaceAffected) next.closedWorkspaceSessionId = null;
    } else if (!sessionsPatch.some((session) => session.id === next.closedWorkspaceSessionId && !session.archived && !session.worktreeRemoved)) {
      next.closedWorkspaceSessionId = null;
    }
  }
  // Clear the draft destination when navigating away, not in React cleanup
  // (Strict Mode also runs cleanup when a workspace first mounts).
  if ((patch.view && patch.view !== "new") || patch.selectedSessionId) next.newSessionPreset = null;
  if (next.view !== "new" || next.selectedSessionId || "newSessionPreset" in patch || "cloudSessionPreset" in patch || "machineSessionPreset" in patch) next.newSessionChat = patch.newSessionChat ?? false;
  if (next.view !== "new" || next.selectedSessionId || patch.cloudSessionPreset || patch.machineSessionPreset) next.newSessionSectionId = null;
  // Opened from a session, the form remembers it; any other way out forgets it.
  // Only an explicit "New session" (`openNewSession`, a project's or branch's +) records where to go back to; any way out forgets it.
  if (next.view !== "new" || next.selectedSessionId) {
    next.newSessionReturn = null;
    next.startFromRequest = 0;
    next.newSessionPrompt = null;
  } else if ("navigationVersion" in patch && !("newSessionPrompt" in patch)) {
    next.newSessionPrompt = null;
  }
  // A cloud draft goes the same way, and gives way to any local one.
  if ((patch.view && patch.view !== "new") || patch.selectedSessionId || (("newSessionPreset" in patch || "machineSessionPreset" in patch) && !("cloudSessionPreset" in patch))) next.cloudSessionPreset = null;
  // A machine draft too; a local or cloud one gives it up (PRO-348).
  if ((patch.view && patch.view !== "new") || patch.selectedSessionId || (("newSessionPreset" in patch || "cloudSessionPreset" in patch) && !("machineSessionPreset" in patch))) next.machineSessionPreset = null;
  if ("selectedProject" in patch && !("selectedCloudProject" in patch)) next.selectedCloudProject = null;
  // Selecting a session or another view leaves the cloud workspace.
  if (!("selectedCloudWorkspace" in patch) && ("selectedSessionId" in patch || "view" in patch)) next.selectedCloudWorkspace = null;
  let removedTabs: string[] = EMPTY_STRINGS;
  if (patch.sessions && !membershipUnchanged) {
    if (delta) {
      removedTabs = delta.removedTabs;
    } else {
      const activeTabs = new Set<string>();
      for (let i = 0; i < next.sessions.length; i++) {
        const tabs = next.sessions[i].tabs;
        for (let j = 0; j < tabs.length; j++) activeTabs.add(tabs[j].id);
      }
      const removed: string[] = [];
      for (let i = 0; i < state.sessions.length; i++) {
        const tabs = state.sessions[i].tabs;
        for (let j = 0; j < tabs.length; j++) {
          const tabId = tabs[j].id;
          if (!activeTabs.has(tabId)) removed.push(tabId);
        }
      }
      removedTabs = removed;
    }
  }
  const prevWorkspaces = state.workspaces;
  const prevSessions = state.sessions;
  const shownChanged = next.selectedSessionId !== state.selectedSessionId;
  state = next;
  if (patch.workspaces) syncWorkspacePathIndex(next.workspaces, prevWorkspaces);
  if (patch.sessions && !membershipUnchanged) {
    if (delta?.indexUpdates) {
      for (let i = 0; i < delta.indexUpdates.length; i++) {
        const u = delta.indexUpdates[i];
        sessionIndexById.set(u.id, u.index);
        if (u.archived) archivedSessionIds.add(u.id);
        else archivedSessionIds.delete(u.id);
      }
    } else {
      rebuildSessionIndexes(next.sessions);
    }
  }
  if (shownChanged) reportShownSession(next.selectedSessionId);
  if (removedTabs.length) forgetClosedTabViews(removedTabs);
  if (patch.sessions) {
    if (!membershipUnchanged && (!delta || delta.archivedChanged)) {
      setArchivedTerminalSessions([...archivedSessionIds]);
    }
    if (options?.activityDelta) {
      syncSessionActivityDelta(next.sessions, options.activityDelta.prev, options.activityDelta.next, prevSessions);
    } else {
      syncSessionActivity(next.sessions);
    }
    watchGoesOn(next.sessions);
  }
  for (const l of listeners) l();
}

export function useSessionStore(): State {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => state,
    () => state,
  );
}

/** Narrow selector subscription: skips re-renders when unrelated session store fields change. */
export function useSessionSelector<T>(selector: (store: State) => T): T {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => selector(state),
    () => selector(state),
  );
}

export function getSessionStore() {
  return state;
}

/** Told after every change, outside React. */
export function subscribeSessionStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

let booted = false;
let bootListened = false;
const workspaceRefreshVersions = new Map<string, number>();
/** The newest list being read for each project, and the one read that follows it when it was asked for meanwhile. */
const workspaceReads = new Map<string, Promise<void>>();
const workspaceFollowUps = new Map<string, Promise<void>>();
const singleWorkspaceRefreshVersions = new Map<string, number>();
const singleWorkspaceReads = new Map<string, Promise<void>>();
const singleWorkspaceFollowUps = new Map<string, Promise<void>>();
export async function bootSessions() {
  if (booted) return;
  booted = true;
  if (!bootListened) await listenForBoot();
  // How the tabs are arranged is read alongside the sessions and not waited for: a window must never
  // fail to list its sessions over it. Until it lands, tabs are in the order they were opened.
  void bootTabLayouts();
  try {
    await loadIndex();
  } catch (cause) {
    // Nothing is listed, so it can be asked for again.
    booted = false;
    throw cause;
  }
}

async function listenForBoot() {
  bootListened = true;
  try {
    await Promise.all([
      listen<SessionEntry>("session_updated", (e) => {
        if (state.loaded) upsertSession(e.payload);
        else hearSession(e.payload);
      }),
      // Before the first list too: it may have been taken before these.
      listen<SessionEntry>("session_created", (e) => {
        if (state.loaded) upsertSession(e.payload);
        else hearSession(e.payload);
      }),
      listen<string>("session_deleted", (e) => removeSessions([e.payload])),
      // A new live connection (#643): what changed during the gap was never
      // heard of here, and a window that opened during it has read nothing yet.
      listen<LocalRuntimeReattachedPayload>(
        "local_runtime_reattached",
        (event) => void resyncSessions(event?.payload).catch(() => {}),
      ),
    ]);
  } catch {
    /* outside a webview */
  }
}

const PROJECTS_UNREADABLE = "projects-unreadable";
/** The saved projects, or null when they cannot be read: the chats are listed without them, and the person is told. */
async function readProjects() {
  try {
    const projects = await api.listProjects();
    dismissErrorKey(PROJECTS_UNREADABLE);
    return projects;
  } catch (cause) {
    showError("Your chats are still here. Projects are missing until the list can be read again", cause, {
      title: "Couldn't read your project list",
      key: PROJECTS_UNREADABLE,
      actions: [{
        label: "Try again", icon: "retry", primary: true,
        run: async () => {
          const projects = await readProjects();
          if (!projects) return false;
          set({ projects: projects.projects, lastProject: projects.lastSelected });
        },
      }],
    });
    return null;
  }
}

let indexListened = false;
async function loadIndex() {
  // Projects and sessions are two file reads; the harness probe may shell out
  // to a login shell and take seconds, so it lands on its own.
  const heard = startHearing();
  try {
    const [projects, sessions] = await Promise.all([readProjects(), api.listSessions()]);
    // Raised by the window when its first read failed (AppShell).
    dismissErrorKey("sessions-unreadable");
    set({ loaded: true, ...(projects ? { projects: projects.projects, lastProject: projects.lastSelected } : {}), sessions: withHeard(sessions, heard) });
  } finally {
    listening.delete(heard);
  }
  void api.listHarnesses().then((harnesses) => set({ harnesses })).catch(() => {});
  void api.chatsDir().then((chatsPath) => set({ chatsPath })).catch(() => {});
  if (indexListened) return;
  indexListened = true;
  try {
    const registrations: Promise<unknown>[] = [
      listen<string>("workspaces_changed", (e) => void readWorkspacesNow(e.payload)),
      // Another window added, removed or edited a project.
      listen("projects_changed", () => void refreshProjects()),
    ];
    // The floating window hands a session over ("Open in main window").
    if (!isCompactWindow()) {
      registrations.push(
        listen<string>("chat_window_closed", (e) => forgetSidebarWindow(e.payload)),
        listen<OpenTarget>("open_session", (e) => openTarget(e.payload)),
        listenForChatWindowDrafts(),
      );
      // Include leftovers from a crash or quit, without deleting a window opened during this read.
      const candidates = sidebarChatWindowLabels();
      void import("@tauri-apps/api/window").then(({ getAllWindows }) => getAllWindows())
        .then((windows) => pruneSidebarWindows(windows.map((window) => window.label), candidates)).catch(() => {});
    }
    await Promise.all(registrations);
  } catch {
    /* outside a webview */
  }
}

type LocalRuntimeReattachedPayload = {
  generation?: number;
  missedEvents?: number;
} | null | undefined;

/**
 * Projects whose workspace lists are already loaded or currently in focus.
 * Resyncing after a reconnect refreshes only these so collapsed projects never
 * trigger a full-account git scan.
 */
function activeWorkspaceProjectPaths(): string[] {
  const known = new Set(state.projects.map((project) => project.path));
  const targets = new Set<string>();
  for (const path of Object.keys(state.workspaces)) {
    if (known.has(path)) targets.add(path);
  }
  if (state.selectedProject && known.has(state.selectedProject)) {
    targets.add(state.selectedProject);
  }
  if (state.selectedSessionId) {
    const idx = findSessionIndex(state.sessions, state.selectedSessionId);
    const selected = idx >= 0 ? state.sessions[idx] : undefined;
    if (selected && selected.kind !== "quick" && known.has(selected.projectPath)) {
      targets.add(selected.projectPath);
    }
  }
  return [...targets];
}

/** Read the index again after a gap in the live connection: never send, start or stop anything. */
async function resyncSessions(payload?: LocalRuntimeReattachedPayload) {
  if (!state.loaded) return loadIndex();
  // On cold launch, loadIndex() already read projects and sessions from disk and
  // started harness discovery, leaving collapsed projects' workspaces unloaded.
  // The initial runtime attach (generation 1) only needs a session refresh to
  // pick up orphaned-tab resets from runtime startup, without scanning every repo.
  if (payload?.generation === 1) {
    await refreshSessions();
    return;
  }
  await Promise.all([refreshSessions(), refreshHarnesses(false).catch(() => {})]);
  await refreshProjects();
  await Promise.all(activeWorkspaceProjectPaths().map((path) => refreshWorkspaces(path)));
}

/**
 * What the window hears while it reads the whole list again. The runtime may have taken the list before that, and says
 * each change only once: a warning raised in between would be gone from every row for good.
 */
interface Heard { whole: Map<string, SessionEntry>; gone: Set<string>; tabs: Map<string, Partial<TabEntry>> }
const listening = new Set<Heard>();

function startHearing(): Heard {
  const heard: Heard = { whole: new Map(), gone: new Set(), tabs: new Map() };
  listening.add(heard);
  return heard;
}

function hearSession(session: SessionEntry) {
  for (const heard of listening) {
    // What was heard of its tabs before is older than this.
    for (const tab of session.tabs) heard.tabs.delete(tab.id);
    heard.whole.set(session.id, keepMessageTime(session, heard.whole.get(session.id)));
    heard.gone.delete(session.id);
  }
}

/** The list as it was read, with what was heard since. To be stored at once, with nothing awaited in between. */
function withHeard(incoming: SessionEntry[], heard: Heard): SessionEntry[] {
  const now = new Map(state.sessions.map((session) => [session.id, session]));
  const told = (session: SessionEntry) => session.tabs.some((tab) => heard.tabs.has(tab.id))
    ? { ...session, tabs: session.tabs.map((tab) => ({ ...tab, ...heard.tabs.get(tab.id) })) } : session;
  const known = new Set(incoming.map((session) => session.id));
  return [
    ...incoming.filter((session) => !heard.gone.has(session.id)).map((session) => {
      const whole = heard.whole.get(session.id);
      return whole ? keepMessageTime(now.get(session.id) ?? told(whole), session) : told(session);
    }),
    ...[...heard.whole.values()].filter((session) => !known.has(session.id)).map((session) => now.get(session.id) ?? told(session)),
  ];
}

export async function refreshSessions() {
  const heard = startHearing();
  try {
    const list = await api.listSessions();
    takeList(withHeard(list, heard));
  } finally {
    listening.delete(heard);
  }
}

function takeList(incoming: SessionEntry[]) {
  pruneReviewTabs(incoming);
  const before = state.sessions;
  const beforeById = new Map(before.map((session) => [session.id, session]));
  const sessions = incoming.map((session) => {
    const old = beforeById.get(session.id);
    return keepActiveOffSwarmWorkers(keepMessageTime(session, old), old);
  });
  set({ sessions });
  for (const session of sessions) {
    const old = beforeById.get(session.id);
    if (
      old != null &&
      tabStatusesDiffer(old.tabs, session.tabs)
    ) {
      syncSessionTabStatus(session.id, session.tabs);
    }
  }
  // The list was replaced wholesale: what is no longer in it has no row to be closed from.
  const kept = new Map(sessions.map((session) => [session.id, session]));
  const gone = before.filter((session) => !kept.has(session.id)).map((session) => session.id);
  const closed = before.flatMap((session) => {
    const now = kept.get(session.id);
    if (!now) return [];
    const tabIds = new Set(now.tabs.map((tab) => tab.id));
    return session.tabs.filter((tab) => !tabIds.has(tab.id)).map((tab) => tab.id);
  });
  if (gone.length || closed.length) {
    queueMicrotask(() => {
      dropSessionTerminals(gone);
      dropTabTerminals(closed);
    });
  }
}

/**
 * A swarm worker's tab never takes the active tab from the reader on its
 * own. The backend adds worker tabs without moving the active tab; a runtime
 * from before that still does, and then names the worker active in every
 * update after it. So whenever an update moves the active tab off a tab of
 * the reader's that is still there onto a worker's, the reader's stays
 * active: on the update that adds the worker and on each one that follows.
 * The reader opening a worker here moves this window's active tab first
 * (`setActiveTab`), so its echo is no change and passes.
 */
function keepActiveOffSwarmWorkers(next: SessionEntry, prev: SessionEntry | undefined): SessionEntry {
  if (!prev?.activeTab || !next.activeTab || next.activeTab === prev.activeTab) return next;
  const kept = next.tabs.find((tab) => tab.id === prev.activeTab);
  const taking = next.tabs.find((tab) => tab.id === next.activeTab);
  if (!kept || isSwarmWorkerTab(kept) || !isSwarmWorkerTab(taking)) return next;
  return { ...next, activeTab: prev.activeTab };
}

export function upsertSession(s: SessionEntry) {
  if (s.worktreeRemoved) dropEditors((e) => e.sessionId === s.id && isReviewEditor(e));
  const i = findSessionIndex(state.sessions, s.id);
  const prev = i >= 0 ? state.sessions[i] : undefined;
  s = keepMessageTime(s, prev);
  s = keepActiveOffSwarmWorkers(s, prev);
  // Its checkout was just removed: a shell left running there has no directory.
  if (s.worktreeRemoved && prev && !prev.worktreeRemoved) void closeSessionShells(s.id);
  const sessions = state.sessions.slice();
  const targetIndex = i >= 0 ? i : sessions.length;
  sessions[targetIndex] = s;
  const { closed, tabIdsUnchanged, tabStatusChanged } = prev
    ? diffSessionTabs(prev.tabs, s.tabs)
    : { closed: EMPTY_STRINGS, tabIdsUnchanged: false, tabStatusChanged: false };
  const archivedChanged = prev ? Boolean(prev.archived) !== Boolean(s.archived) : Boolean(s.archived);
  const membershipUnchanged =
    prev != null &&
    closed.length === 0 &&
    !archivedChanged &&
    prev.worktreeRemoved === s.worktreeRemoved &&
    tabIdsUnchanged;
  if (membershipUnchanged) {
    set({ sessions }, { membershipUnchanged: true, activityDelta: { prev, next: s } });
  } else {
    const selectedAffected =
      prev != null &&
      state.selectedSessionId === s.id &&
      !prev.archived &&
      Boolean(s.archived);
    const closedWorkspaceAffected =
      state.closedWorkspaceSessionId === s.id &&
      (Boolean(s.archived) || Boolean(s.worktreeRemoved));
    set(
      { sessions },
      {
        delta: {
          removedTabs: closed,
          archivedChanged,
          selectedAffected,
          closedWorkspaceAffected,
          indexUpdates: [{ id: s.id, index: targetIndex, archived: Boolean(s.archived) }],
        },
        activityDelta: { prev, next: s },
      },
    );
  }
  hearSession(s);
  if (tabStatusChanged) syncSessionTabStatus(s.id, s.tabs);
  // After the list changed, so no view of a closed tab is left to ask for its terminal again.
  if (closed.length) queueMicrotask(() => dropTabTerminals(closed));
  // A quick chat has no project, so there are no workspaces to catch up on.
  if (s.kind === "quick") return;
  // A session that just cut its own worktree is ahead of the cached workspace
  // list, and the sidebar files an unknown cwd under "missing". Every creation
  // path lands here, so the catch-up belongs here rather than in each caller.
  const stale = !s.worktreeRemoved && !isKnownWorkspacePath(s.projectPath, s.cwd);
  if (stale && !state.workspacesLoading[s.projectPath]) void refreshWorkspaces(s.projectPath);
  // A chat that followed its agent into a repo the app had not seen: the
  // backend registered it as a project, so the list catches up.
  const linked = s.link?.path;
  if (linked && !state.projects.some((project) => project.path === linked)) {
    void api.listProjects().then((projects) => set({ projects: projects.projects })).catch(() => {});
    if (!state.workspacesLoading[linked]) void refreshWorkspaces(linked);
  }
}

/**
 * Apply a batch of session updates in a single store commit so bulk operations
 * (archive, workspace rename/remove/restore, branch rename) notify listeners
 * and synchronize downstream indices once instead of once per session.
 */
export function upsertSessions(incoming: readonly SessionEntry[]) {
  if (incoming.length === 0) return;
  if (incoming.length === 1) {
    upsertSession(incoming[0]);
    return;
  }
  const sessions = state.sessions.slice();
  const batchIndices = new Map<string, number>();
  const indexUpdates = new Map<string, { id: string; index: number; archived: boolean }>();
  const closedTabs: string[] = [];
  const tabStatusChangedSessions = new Map<string, SessionEntry>();
  const worktreeRemovedEditorIds = new Set<string>();
  const newlyRemovedWorktreeIds: string[] = [];
  const staleProjects = new Set<string>();
  const linkedProjects = new Set<string>();
  let archivedChanged = false;
  let allMembershipUnchanged = true;
  let selectedAffected = false;
  let closedWorkspaceAffected = false;

  for (let k = 0; k < incoming.length; k++) {
    let s = incoming[k];
    if (s.worktreeRemoved) worktreeRemovedEditorIds.add(s.id);
    const prevIdx = batchIndices.get(s.id) ?? findSessionIndex(sessions, s.id);
    const prev = prevIdx >= 0 ? sessions[prevIdx] : undefined;
    s = keepMessageTime(s, prev);
    s = keepActiveOffSwarmWorkers(s, prev);
    if (s.worktreeRemoved && prev && !prev.worktreeRemoved) newlyRemovedWorktreeIds.push(s.id);
    const targetIndex = prevIdx >= 0 ? prevIdx : sessions.length;
    sessions[targetIndex] = s;
    batchIndices.set(s.id, targetIndex);

    const { closed, tabIdsUnchanged, tabStatusChanged } = prev
      ? diffSessionTabs(prev.tabs, s.tabs)
      : { closed: EMPTY_STRINGS, tabIdsUnchanged: false, tabStatusChanged: false };
    for (let c = 0; c < closed.length; c++) closedTabs.push(closed[c]);
    if (tabStatusChanged) tabStatusChangedSessions.set(s.id, s);

    const itemArchivedChanged = prev ? Boolean(prev.archived) !== Boolean(s.archived) : Boolean(s.archived);
    if (itemArchivedChanged) archivedChanged = true;
    const itemUnchanged =
      prev != null &&
      closed.length === 0 &&
      !itemArchivedChanged &&
      prev.worktreeRemoved === s.worktreeRemoved &&
      tabIdsUnchanged;
    if (!itemUnchanged) {
      allMembershipUnchanged = false;
      indexUpdates.set(s.id, { id: s.id, index: targetIndex, archived: Boolean(s.archived) });
    }
    if (state.selectedSessionId === s.id && prev != null && !prev.archived && Boolean(s.archived)) {
      selectedAffected = true;
    }
    if (state.closedWorkspaceSessionId === s.id) {
      closedWorkspaceAffected = Boolean(s.archived) || Boolean(s.worktreeRemoved);
    }

    if (s.kind !== "quick") {
      if (!s.worktreeRemoved && !isKnownWorkspacePath(s.projectPath, s.cwd)) {
        staleProjects.add(s.projectPath);
      }
      const linked = s.link?.path;
      if (linked) linkedProjects.add(linked);
    }
  }

  if (worktreeRemovedEditorIds.size > 0) {
    dropEditors((e) => worktreeRemovedEditorIds.has(e.sessionId) && isReviewEditor(e));
  }
  for (let i = 0; i < newlyRemovedWorktreeIds.length; i++) {
    void closeSessionShells(newlyRemovedWorktreeIds[i]);
  }

  if (allMembershipUnchanged) {
    set({ sessions }, { membershipUnchanged: true });
  } else {
    set(
      { sessions },
      {
        delta: {
          removedTabs: closedTabs,
          archivedChanged,
          selectedAffected,
          closedWorkspaceAffected,
          indexUpdates: [...indexUpdates.values()],
        },
      },
    );
  }

  for (const at of batchIndices.values()) hearSession(sessions[at]);
  for (const session of tabStatusChangedSessions.values()) {
    syncSessionTabStatus(session.id, session.tabs);
  }
  if (closedTabs.length) queueMicrotask(() => dropTabTerminals(closedTabs));

  for (const projectPath of staleProjects) {
    if (!state.workspacesLoading[projectPath]) void refreshWorkspaces(projectPath);
  }
  if (linkedProjects.size > 0) {
    let refreshProjectsList = false;
    for (const linked of linkedProjects) {
      if (!state.projects.some((project) => project.path === linked)) {
        refreshProjectsList = true;
        if (!state.workspacesLoading[linked]) void refreshWorkspaces(linked);
      }
    }
    if (refreshProjectsList) {
      void api.listProjects().then((projects) => set({ projects: projects.projects })).catch(() => {});
    }
  }
}

/**
 * What was typed and attached in a starting session's composers moves to the real tabs, so
 * nothing added while the backend was creating the session is lost. A real tab
 * that already has a draft keeps it, with the typed text after it.
 */
function moveOptimisticDrafts(optimistic: SessionEntry | undefined, realSession: SessionEntry) {
  if (!optimistic) return;
  optimistic.tabs.forEach((tab, index) => {
    const typed = getDraft(tab.id);
    const real = realSession.tabs[index]?.id;
    if (!real || real === tab.id) return;
    moveAttachments(tab.id, real);
    if (!typed) return;
    const existing = getDraft(real);
    setDraft(real, existing ? `${existing.trimEnd()}\n\n${typed}` : typed);
  });
  const ids = new Set(optimistic.tabs.map((tab) => tab.id));
  clearDrafts((tabId) => ids.has(tabId));
  for (const id of ids) discardAttachments(id);
}

/** The starting session's composer text, cleared from its tabs. */
function takeOptimisticDrafts(optimistic: SessionEntry | undefined): string {
  if (!optimistic) return "";
  const ids = new Set(optimistic.tabs.map((tab) => tab.id));
  const typed = optimistic.tabs.map((tab) => getDraft(tab.id).trim()).filter(Boolean).join("\n\n");
  clearDrafts((tabId) => ids.has(tabId));
  for (const id of ids) discardAttachments(id);
  return typed;
}

/**
 * Synchronously insert and select an optimistic session so Home / New Session
 * transitions to Chat in <16ms without waiting on backend `create_session`.
 */
export function beginOptimisticSession(session: SessionEntry) {
  optimisticOrigins.set(session.id, {
    view: state.view,
    newSessionPreset: state.newSessionPreset,
    newSessionChat: state.newSessionChat,
    newSessionSectionId: state.newSessionSectionId,
  });
  const sessions = [...state.sessions.filter((x) => x.id !== session.id), session];
  const patch: Partial<State> = {
    sessions,
    selectedSessionId: session.id,
    view: "welcome",
  selectedPortfolioWorkstreamId: null,
    newSessionPreset: null,
    newSessionSectionId: null,
    navigationVersion: state.navigationVersion + 1,
    selectedAutomationId: null,
    ...(session.kind !== "quick" && session.projectPath ? { selectedProject: session.projectPath } : {}),
  };
  set(patch);
}

/**
 * Atomically replace an optimistic session with the reconciled backend session,
 * preserving active selection and deferring non-critical workspace refresh.
 */
export function reconcileOptimisticSession(optimisticId: string, realSession: SessionEntry) {
  optimisticOrigins.delete(optimisticId);
  registerReconciledSessionKey(realSession.id, optimisticId);
  migrateNewSessionOverview(optimisticId, realSession.id);
  moveOptimisticDrafts(state.sessions.find((x) => x.id === optimisticId), realSession);
  const existingReal = state.sessions.find((x) => x.id === realSession.id);
  const merged = keepMessageTime(realSession, existingReal);
  const withoutDuplicate = state.sessions.filter((x) => x.id !== optimisticId && x.id !== realSession.id);
  const optimisticIndex = state.sessions.findIndex((x) => x.id === optimisticId);
  const sessions = optimisticIndex >= 0
    ? [...withoutDuplicate.slice(0, Math.min(optimisticIndex, withoutDuplicate.length)), merged, ...withoutDuplicate.slice(Math.min(optimisticIndex, withoutDuplicate.length))]
    : [...withoutDuplicate, merged];
  const keepingSelection = state.selectedSessionId === optimisticId;
  set({
    sessions,
    ...(keepingSelection ? { selectedSessionId: merged.id } : {}),
  });
  if (merged.kind !== "quick" && merged.projectPath) {
    const known = state.workspaces[merged.projectPath] ?? [];
    const stale = !merged.worktreeRemoved && !known.some((w) => w.path === merged.cwd);
    if (stale && !state.workspacesLoading[merged.projectPath]) {
      scheduleIdle(() => void refreshWorkspaces(merged.projectPath), 200);
    }
  }
}

/**
 * Cleanly remove a failed optimistic session and return to the New Session view
 * with the user's draft, attachments, and inline error restored.
 */
export function rollbackOptimisticSession(optimisticId: string, rollback?: OptimisticRollback) {
  const origin = optimisticOrigins.get(optimisticId);
  optimisticOrigins.delete(optimisticId);
  rollbackNewSessionOverview(optimisticId);
  // Anything typed into the starting session's composer goes back with the first prompt.
  const starting = state.sessions.find((x) => x.id === optimisticId);
  const typed = takeOptimisticDrafts(starting);
  if (rollback) {
    const added = (starting?.tabs ?? []).flatMap((tab) => takeAttachments(tab.id)).filter((item) => !item.refused);
    saveOptimisticRollback({
      ...rollback,
      ...(typed ? { text: [rollback.text.trimEnd(), typed].filter(Boolean).join("\n\n") } : {}),
      images: [...rollback.images, ...added.flatMap((item) => item.image ?? [])],
      files: [...rollback.files, ...added.flatMap((item) => (item.image ? [] : item.file ?? []))],
    });
  }
  const stillSelected = state.selectedSessionId === optimisticId;
  const remaining = state.sessions.filter((x) => x.id !== optimisticId);
  if (stillSelected) {
    set({
      sessions: remaining,
      selectedSessionId: null,
      view: origin?.view === "home" ? "home" : "new",
      newSessionPreset: origin?.newSessionPreset ?? null,
      newSessionChat: origin?.newSessionChat ?? false,
      newSessionSectionId: origin?.newSessionSectionId ?? null,
      navigationVersion: state.navigationVersion + 1,
    });
  } else {
    set({ sessions: remaining });
  }
}

registerOptimisticSessionHost({
  begin: beginOptimisticSession,
  reconcile: reconcileOptimisticSession,
  rollback: rollbackOptimisticSession,
});

/** Forget sessions the backend has deleted, dropping the selection if it was one of them. */
export function removeSessions(ids: string[]) {
  for (const id of ids) optimisticOrigins.delete(id);
  const gone = new Set(ids);
  for (const heard of listening) for (const id of ids) { heard.gone.add(id); heard.whole.delete(id); }
  // Its tabs do not come back, the closed ones neither: what was set aside in them has nowhere to be restored to.
  const tabs = [
    ...state.sessions.filter((s) => gone.has(s.id)).flatMap((s) => s.tabs.map((tab) => tab.id)),
    ...getTabState().closed.filter((closed) => gone.has(closed.sessionId)).map((closed) => closed.tab.id),
  ];
  dropEditors((e) => gone.has(e.sessionId));
  dropSessionTerminals(ids);
  forgetComposerDrafts(tabs);
  const selectedGone = !!state.selectedSessionId && gone.has(state.selectedSessionId);
  const remaining: SessionEntry[] = [];
  const removedTabs: string[] = [];
  let removedAny = false;
  let archivedChanged = false;
  let closedWorkspaceAffected = false;
  for (let i = 0; i < state.sessions.length; i++) {
    const session = state.sessions[i];
    if (gone.has(session.id)) {
      removedAny = true;
      if (session.archived) archivedChanged = true;
      if (state.closedWorkspaceSessionId === session.id) closedWorkspaceAffected = true;
      for (let j = 0; j < session.tabs.length; j++) removedTabs.push(session.tabs[j].id);
    } else {
      remaining.push(session);
    }
  }
  if (!selectedGone && !removedAny) return;
  set(
    {
      sessions: remaining,
      ...(selectedGone ? { selectedSessionId: null, view: "welcome" as const } : {}),
    },
    {
      delta: {
        removedTabs,
        archivedChanged,
        selectedAffected: selectedGone,
        closedWorkspaceAffected,
      },
    },
  );
}

export function patchSession(id: string, patch: Partial<SessionEntry>) {
  const index = findSessionIndex(state.sessions, id);
  if (index < 0) return;
  const prev = state.sessions[index];
  const updated = { ...prev, ...patch };
  const nextSessions = state.sessions.slice();
  nextSessions[index] = updated;
  const idChanged = "id" in patch && updated.id !== prev.id;
  if (idChanged) {
    set({ sessions: nextSessions });
    return;
  }
  const { closed, tabIdsUnchanged } = "tabs" in patch
    ? diffSessionTabs(prev.tabs, updated.tabs)
    : { closed: EMPTY_STRINGS, tabIdsUnchanged: true };
  const archivedChanged = "archived" in patch && Boolean(prev.archived) !== Boolean(updated.archived);
  const membershipUnchanged =
    closed.length === 0 &&
    !archivedChanged &&
    prev.worktreeRemoved === updated.worktreeRemoved &&
    tabIdsUnchanged;
  if (membershipUnchanged) {
    set({ sessions: nextSessions }, { membershipUnchanged: true, activityDelta: { prev, next: updated } });
    return;
  }
  set(
    { sessions: nextSessions },
    {
      delta: {
        removedTabs: closed,
        archivedChanged,
        selectedAffected: state.selectedSessionId === id && !prev.archived && Boolean(updated.archived),
        closedWorkspaceAffected: state.closedWorkspaceSessionId === id && (Boolean(updated.archived) || Boolean(updated.worktreeRemoved)),
        indexUpdates: [{ id, index, archived: Boolean(updated.archived) }],
      },
      activityDelta: { prev, next: updated },
    },
  );
}

const tabStatusesDiffer = (before: readonly TabEntry[], after: readonly TabEntry[]) =>
  before.length !== after.length || before.some((tab, idx) => tabReadsOtherwise(tab, after[idx]));

let goesOnTimer: ReturnType<typeof setTimeout> | undefined;
let goesOnDue: number | null = null;

/**
 * A chat that goes on by itself says until when it needs nobody. If that time passes without a word (the runtime may
 * have ended), nothing else would change here and its rows would say "Working" for ever: the mark is taken off then, so
 * that every row, count and notice sees a chat that waits for the person. One timer, for the first that runs out.
 */
function watchGoesOn(sessions: readonly SessionEntry[]) {
  let due: number | null = null;
  for (const session of sessions) for (const tab of session.tabs) {
    if (tab.status !== "waiting" || typeof tab.goesOnAt !== "number") continue;
    due = Math.min(due ?? Infinity, tab.goesOnAt + GOES_ON_GRACE_MS);
  }
  if (due === goesOnDue) return;
  goesOnDue = due;
  clearTimeout(goesOnTimer);
  if (due !== null) goesOnTimer = setTimeout(dropRunOut, Math.min(Math.max(0, due - Date.now()), 2 ** 31 - 1));
}

function dropRunOut() {
  goesOnDue = null;
  // As `watchGoesOn` chooses them: one it waits for and this leaves alone would arm the timer again at once, for ever.
  const ranOut = (tab: TabEntry) => tab.status === "waiting" && typeof tab.goesOnAt === "number" && !goesOnByItself(tab);
  const changed = state.sessions.filter((session) => session.tabs.some(ranOut));
  if (!changed.length) return watchGoesOn(state.sessions);
  const without = new Map(changed.map((session) => [session, { ...session, tabs: session.tabs.map((tab) => (ranOut(tab) ? { ...tab, goesOnAt: undefined } : tab)) }]));
  set({ sessions: state.sessions.map((session) => without.get(session) ?? session) }, { membershipUnchanged: true });
  for (const session of without.values()) syncSessionTabStatus(session.id, session.tabs);
}

export function patchTab(sessionId: string, tabId: string, patch: Partial<TabEntry>) {
  for (const heard of listening) heard.tabs.set(tabId, { ...heard.tabs.get(tabId), ...patch });
  const sessionIndex = findSessionIndex(state.sessions, sessionId);
  if (sessionIndex < 0) return;
  const session = state.sessions[sessionIndex];
  const tabIndex = session.tabs.findIndex((t) => t.id === tabId);
  if (tabIndex < 0) return;
  const nextTabs = session.tabs.slice();
  nextTabs[tabIndex] = { ...session.tabs[tabIndex], ...patch };
  const nextSessions = state.sessions.slice();
  const nextSession = { ...session, tabs: nextTabs };
  nextSessions[sessionIndex] = nextSession;
  const idChanged = "id" in patch && patch.id !== tabId;
  set(
    { sessions: nextSessions },
    idChanged ? undefined : { membershipUnchanged: true, activityDelta: { prev: session, next: nextSession } },
  );
}

function focusProject(path: string | null, patch: Partial<State> = {}) {
  set({ ...patch, selectedProject: path });
  if (path) void refreshWorkspaces(path);
}

/** Open the welcome actions even when projects and sessions already exist. */
export function openHome() {
  set({ selectedSessionId: null, view: "home", selectedAutomationId: null });
}

/** Return to the resting screen without requesting a new session. */
export function openWelcome(closedWorkspaceSessionId: string | null = null) {
  set({ selectedSessionId: null, view: "welcome", selectedAutomationId: null, closedWorkspaceSessionId });
}

export function selectSession(id: string | null) {
  const selected = id ? state.sessions.find((session) => session.id === id) : null;
  const patch: Partial<State> = { selectedSessionId: id, view: id ? "welcome" : "new", newSessionPreset: null, newSessionSectionId: null, navigationVersion: state.navigationVersion + 1, selectedAutomationId: null };
  // A quick chat has no project to focus: the one in focus stays as it is.
  if (selected && selected.kind !== "quick") focusProject(selected.projectPath, patch);
  else set(patch);
}

/** Show a session another window asked for, on the tab it named. */
export function openTarget(target: OpenTarget) {
  if (!state.sessions.some((session) => session.id === target.sessionId)) return;
  selectSession(target.sessionId);
  if (target.tabId) setSelectedAgent(target.sessionId, target.tabId);
}

async function refreshProjects() {
  try {
    const projects = await api.listProjects();
    // A project removed outside this window (`terminalx projects remove`) is
    // no longer the one New Session starts in: take the store's choice.
    const gone = state.lastProject !== null && !projects.projects.some((project) => project.path === state.lastProject);
    set(gone ? { projects: projects.projects, lastProject: projects.lastSelected ?? projects.projects[0]?.path ?? null } : { projects: projects.projects });
  } catch {
    /* keep what is listed; the next change tries again */
  }
}

/**
 * Select a cloud session by its key, `cloud:<orgId>:<workspaceId>:<sessionId>`
 * (PRO-23). Selecting only renders it: nothing here attaches, resumes or
 * wakes the workspace. Local project focus is left as it is.
 */
export function selectCloudSession(key: string) {
  set({ selectedSessionId: key, view: "welcome", newSessionPreset: null, newSessionSectionId: null, navigationVersion: state.navigationVersion + 1, selectedAutomationId: null });
}

/** The issues browser takes the workspace; no session stays selected. */
export function openIssues() {
  set({ selectedSessionId: null, view: "issues", selectedAutomationId: null });
}

/** The issues browser with its new-issue form open (the command palette's "New issue…"). */
export function openNewIssue() {
  set({ selectedSessionId: null, view: "issues", selectedAutomationId: null, newIssueRequested: true });
}

/** The issues browser has opened the form it was asked for. */
export function takeNewIssueRequest() {
  if (state.newIssueRequested) set({ newIssueRequested: false });
}

/** A project's overview page: its branches, contributors and latest work, from its name in the sidebar. */
export function openProjectOverview(path: string) {
  focusProject(path, { selectedSessionId: null, view: "project", selectedAutomationId: null, lastProject: path, navigationVersion: state.navigationVersion + 1 });
}

/** A project's setup and verification page (`Set up <project>`). */
export function openProjectSetup(path: string) {
  focusProject(path, { selectedSessionId: null, view: "projectSetup", selectedAutomationId: null, lastProject: path, navigationVersion: state.navigationVersion + 1 });
}

/** The agent dashboard, like the issues browser, replaces the whole workspace. */
export function openAgents() {
  set({ selectedSessionId: null, view: "agents", selectedAutomationId: null });
}

/** The Portfolio control room, optionally focused on a specific workstream section. */
export function openPortfolio(workstreamId?: string | null) {
  set({
    selectedSessionId: null,
    selectedCloudWorkspace: null,
    view: "portfolio",
    selectedPortfolioWorkstreamId: workstreamId ?? null,
    selectedAutomationId: null,
    navigationVersion: state.navigationVersion + 1,
  });
}

/** Sync the selected workstream detail inside the Portfolio view without bumping navigation history. */
export function setSelectedPortfolioWorkstreamId(workstreamId: string | null) {
  if (state.selectedPortfolioWorkstreamId !== workstreamId) {
    set({ selectedPortfolioWorkstreamId: workstreamId });
  }
}

/** The Bots page (PRO-467), shown only while Settings → Bots is on. */
export function openBots() {
  set({ selectedSessionId: null, view: "bots", selectedAutomationId: null });
}

/** The Cloud VMs fleet & live desktop hub. */
export function openCloudVms() {
  set({ selectedSessionId: null, selectedCloudWorkspace: null, view: "cloud", selectedAutomationId: null, navigationVersion: state.navigationVersion + 1 });
}

/** Saved agent runs share the full workspace with issues and the dashboard. */
export function openAutomations() {
  set({ selectedSessionId: null, view: "automations", selectedAutomationId: null });
}

/** Open the account's in-app plan comparison. */
export function openPlans() {
  set({ selectedSessionId: null, selectedCloudWorkspace: null, view: "plans", selectedAutomationId: null, navigationVersion: state.navigationVersion + 1 });
}

/**
 * A bot, on its home chat (PRO-468). The chat is selected like any session, so what acts on the open session (its
 * terminals, its run, the palette) acts on it. A bot with no home chat yet has the `bot` view, which makes one.
 */
export function openBot(id: string) {
  const home = botChats(state.sessions, id).chats.find((chat) => chat.bot?.home);
  set({ selectedSessionId: home?.id ?? null, view: home ? "welcome" : "bot", selectedBotId: id, selectedAutomationId: null, navigationVersion: state.navigationVersion + 1 });
}

/** Open a saved automation after creating it from another workspace. */
export function openAutomation(id: string) {
  set({ selectedSessionId: null, view: "automations", selectedAutomationId: id });
}

/** The filesystem-backed skills reader, optionally scoped to one agent tab. */
export function openSkills(filter: State["skillsFilter"] = null) {
  set({ selectedSessionId: null, view: "skills", skillsFilter: filter, selectedAutomationId: null, navigationVersion: state.navigationVersion + 1 });
}

/**
 * Show a cloud workspace in the main slot. Selecting only looks: it never
 * resumes the workspace (the view connects with `connect`, never `wake`).
 */
export function selectCloudWorkspace(key: string | null) {
  set({ selectedCloudWorkspace: key, selectedSessionId: null, view: "welcome", newSessionPreset: null, selectedAutomationId: null });
}

/** Open a workspace's view from elsewhere (a machine's card in Settings → Machines): selects it and leaves Settings. */
export function openCloudWorkspace(key: string) {
  set({ selectedCloudWorkspace: key, selectedSessionId: null, view: "welcome", newSessionPreset: null, selectedAutomationId: null, navigationVersion: state.navigationVersion + 1 });
}

/** Open the full-screen new-session composer for a cloud project, as the project row's `+` does. */
export function startCloudSessionIn(projectKey: string) {
  // Every way into the cloud new-session form passes here. A member (or an
  // account whose role is not known yet) only focuses the project: the form
  // could end in nothing but a refusal.
  if (mayStartCloudSessions(getAccount().status, cloudKeyOrgId(projectKey)) !== true) {
    set({ selectedCloudProject: projectKey, navigationVersion: state.navigationVersion + 1 });
    return;
  }
  set({
    newSessionReturn: null,
    selectedCloudProject: projectKey,
    selectedSessionId: null,
    view: "new",
    newSessionPreset: null,
    cloudSessionPreset: { projectKey },
    navigationVersion: state.navigationVersion + 1,
    selectedAutomationId: null,
  });
}

/**
 * Run the full-screen new-session composer on a paired machine (PRO-348), from
 * its "Where it runs" menu, an issue or a handoff: the same form, with the
 * project, branch and agents of that machine. `projectId` null lets the form choose.
 */
export function startMachineSessionIn(machineId: string, projectId: string | null, options?: { useWorktree?: boolean }) {
  set({
    newSessionReturn: null,
    selectedSessionId: null,
    view: "new",
    machineSessionPreset: {
      machineId,
      projectId,
      ...(options?.useWorktree !== undefined ? { useWorktree: options.useWorktree } : {}),
    },
    navigationVersion: state.navigationVersion + 1,
    selectedAutomationId: null,
  });
}

/** Back to This Mac in the new-session form: no machine or cloud draft is left (PRO-348). */
export function runNewSessionHere() {
  if (state.machineSessionPreset || state.cloudSessionPreset) set({ machineSessionPreset: null, cloudSessionPreset: null });
}

export function selectProjectInSidebar(path: string | null) {
  focusProject(path, { navigationVersion: state.navigationVersion + 1, ...(!state.selectedSessionId && state.view === "new" ? { newSessionPreset: null } : {}) });
}

/** Open the full-screen new-session view for a project, optionally inside one of its workspaces. */
export function startSessionIn(projectPath: string, cwd: string | null, fromBranch?: string) {
  focusProject(projectPath, { newSessionReturn: null, selectedSessionId: null, view: "new", newSessionSectionId: null, newSessionPreset: { projectPath, cwd, ...(fromBranch ? { fromBranch } : {}) }, lastProject: projectPath, navigationVersion: state.navigationVersion + 1, selectedAutomationId: null });
}

/** New session in a project, opened on Start from a branch, issue or PR (the project menu's ⇧⌘N item). */
export function startFromIn(projectPath: string) {
  startSessionIn(projectPath, null);
  set({ startFromRequest: state.startFromRequest + 1 });
}

const openingWorkspaces = new Map<string, Promise<SessionEntry>>();

/**
 * Show a checkout opened without an agent: its session, on its shell, with
 * the panel open on its files. Selecting a session opens nothing in it by
 * itself (#721); opening a checkout is asking for its shell.
 */
function showCheckout(session: SessionEntry) {
  selectSession(session.id);
  if (!getPrefs().panelOpen) setPrefs({ panelOpen: true });
  void runTerminalOpen(session.id, () => activateLatestTerminal(session.id, session.cwd), "Couldn't open terminal");
}

/** Open a checkout without starting an agent, on its shell, reusing its open session. */
export function openWorkspace(projectPath: string, cwd: string): Promise<SessionEntry> {
  const pathKey = cwd.replace(/\/+$/, "");
  const existing = state.sessions.find(
    (s) =>
      s.projectPath === projectPath &&
      !s.archived &&
      !s.worktreeRemoved &&
      !s.tabs.length &&
      s.cwd.replace(/\/+$/, "") === pathKey,
  );
  if (existing) {
    showCheckout(existing);
    return Promise.resolve(existing);
  }

  const key = `${projectPath}\0${pathKey}`;
  const pending = openingWorkspaces.get(key);
  if (pending) return pending;
  const request = api
    .createSession({ projectPath, cwd, useWorktree: false })
    .then((session) => {
      upsertSession(session);
      showCheckout(session);
      return session;
    })
    .finally(() => openingWorkspaces.delete(key));
  openingWorkspaces.set(key, request);
  return request;
}

/** Where the new-session dialog goes back to when it is opened from here; kept when it is already open. */
function returnHere(): State["newSessionReturn"] {
  if (state.view === "new" && !state.selectedSessionId) return state.newSessionReturn;
  return state.loaded ? { sessionId: state.selectedSessionId, view: state.view } : null;
}

/** "New session" (⌘N, the + buttons): navigate directly to the full-screen new-session view by default. */
export function openNewSession(startFrom = false, options?: { modal?: boolean }) {
  const back = options?.modal ? returnHere() : null;
  selectSession(null);
  set({ newSessionReturn: back, startFromRequest: startFrom ? state.startFromRequest + 1 : 0 });
}

/** Opt-in overlay dialog entry point kept intact for secondary callers that request modal mode explicitly. */
export function openNewSessionDialog(startFrom = false) {
  openNewSession(startFrom, { modal: true });
}

let newSessionPromptNonce = 0;

export interface OpenNewSessionPromptOptions {
  /** Optional local project path to pre-select; defaults to current/last project, or projectless chat when no local projects exist. */
  projectPath?: string;
  /** Force opening in the projectless chat composer instead of a project workspace. */
  chat?: boolean;
  /** Open as an overlay dialog over the current view instead of full-screen New Session. */
  modal?: boolean;
  /** Open with Team mode on (see `openNewTeam`). */
  team?: boolean;
}

/**
 * Navigate to the New Session composer with `prompt` pre-seeded and focused.
 * Falls back to a projectless chat composer when the workspace has no local
 * projects so AppShell opens NewSessionView instead of StartScreen.
 */
export function openNewSessionWithPrompt(prompt: string, options?: OpenNewSessionPromptOptions) {
  const back = options?.modal ? returnHere() : null;
  const newSessionPrompt = { text: prompt, nonce: ++newSessionPromptNonce, ...(options?.team ? { team: true as const } : {}) };
  if (options?.projectPath) {
    focusProject(options.projectPath, {
      newSessionReturn: back,
      selectedSessionId: null,
      view: "new",
      newSessionSectionId: null,
      newSessionPreset: { projectPath: options.projectPath, cwd: null },
      newSessionChat: false,
      newSessionPrompt,
      startFromRequest: 0,
      lastProject: options.projectPath,
      navigationVersion: state.navigationVersion + 1,
      selectedAutomationId: null,
    });
    return;
  }
  const useChat = options?.chat === true || state.projects.length === 0;
  set({
    selectedSessionId: null,
    view: "new",
    newSessionReturn: back,
    newSessionPreset: null,
    newSessionSectionId: null,
    newSessionChat: useChat,
    newSessionPrompt,
    startFromRequest: 0,
    selectedAutomationId: null,
    navigationVersion: state.navigationVersion + 1,
  });
}

/** The new-session page with Team mode on: what "New team" does in the command palette. */
export function openNewTeam() {
  openNewSessionWithPrompt("/swarm ", { team: true });
}

/** Mark the pending one-shot new-session prompt draft as consumed once NewSessionView applies it. */
export function takeNewSessionPrompt(nonce?: number) {
  if (!state.newSessionPrompt) return;
  if (nonce !== undefined && state.newSessionPrompt.nonce !== nonce) return;
  set({ newSessionPrompt: null });
}

/** Close the new-session dialog: back to the session or view it was opened over. */
export function closeNewSession() {
  const back = state.newSessionReturn;
  if (back?.sessionId && state.sessions.some((session) => session.id === back.sessionId)) return selectSession(back.sessionId);
  set({ view: back && back.view !== "new" ? back.view : "welcome", navigationVersion: state.navigationVersion + 1 });
}

export function clearNewSessionPreset() {
  if (state.newSessionPreset) set({ newSessionPreset: null });
}

/**
 * Read a project's workspaces again. Each read asks Git about every worktree,
 * so asks made while one is running share a single read after it. The promise
 * ends with a read that began after the ask.
 */
export function refreshWorkspaces(projectPath: string): Promise<void> {
  if (!workspaceReads.has(projectPath)) return readWorkspacesNow(projectPath);
  let next = workspaceFollowUps.get(projectPath);
  if (!next) {
    next = (async () => {
      for (let running = workspaceReads.get(projectPath); running; running = workspaceReads.get(projectPath)) await running;
      workspaceFollowUps.delete(projectPath);
      await readWorkspacesNow(projectPath);
    })();
    workspaceFollowUps.set(projectPath, next);
  }
  return next;
}

function workspaceKey(projectPath: string, path: string): string {
  return `${projectPath}\0${path}`;
}

/**
 * Read a single workspace again and patch its entry in the cached project list,
 * avoiding a full-project scan of every sibling worktree when a single turn
 * ends. Falls back to `refreshWorkspaces(projectPath)` when the project list
 * has not been loaded yet, when `path` is not in the cached list, when the
 * worktree disappeared on disk, or when the single-workspace command fails.
 */
export function refreshWorkspace(projectPath: string, path: string): Promise<void> {
  if (!Object.hasOwn(state.workspaces, projectPath) || !isKnownWorkspacePath(projectPath, path)) {
    return refreshWorkspaces(projectPath);
  }
  const key = workspaceKey(projectPath, path);
  if (!singleWorkspaceReads.has(key)) return readSingleWorkspaceNow(projectPath, path, key);
  let next = singleWorkspaceFollowUps.get(key);
  if (!next) {
    next = (async () => {
      for (let running = singleWorkspaceReads.get(key); running; running = singleWorkspaceReads.get(key)) await running;
      singleWorkspaceFollowUps.delete(key);
      if (!Object.hasOwn(state.workspaces, projectPath) || !isKnownWorkspacePath(projectPath, path)) {
        await refreshWorkspaces(projectPath);
        return;
      }
      await readSingleWorkspaceNow(projectPath, path, key);
    })();
    singleWorkspaceFollowUps.set(key, next);
  }
  return next;
}

function readSingleWorkspaceNow(projectPath: string, path: string, key: string): Promise<void> {
  const read = readSingleWorkspace(projectPath, path, key).finally(() => {
    if (singleWorkspaceReads.get(key) === read) singleWorkspaceReads.delete(key);
  });
  singleWorkspaceReads.set(key, read);
  return read;
}

async function readSingleWorkspace(projectPath: string, path: string, key: string) {
  let waitedForFull = false;
  for (let running = workspaceReads.get(projectPath); running; running = workspaceReads.get(projectPath)) {
    waitedForFull = true;
    await running;
  }
  if (!Object.hasOwn(state.workspaces, projectPath)) {
    await refreshWorkspaces(projectPath);
    return;
  }
  if (!isKnownWorkspacePath(projectPath, path)) {
    if (!waitedForFull) await refreshWorkspaces(projectPath);
    return;
  }
  const listVersion = workspaceRefreshVersions.get(projectPath) ?? 0;
  const version = (singleWorkspaceRefreshVersions.get(key) ?? 0) + 1;
  singleWorkspaceRefreshVersions.set(key, version);
  try {
    const updated = await api.getWorkspace(projectPath, path);
    if (
      workspaceRefreshVersions.get(projectPath) !== listVersion ||
      singleWorkspaceRefreshVersions.get(key) !== version
    ) {
      return;
    }
    if (!updated) {
      await refreshWorkspaces(projectPath);
      return;
    }
    const current = state.workspaces[projectPath];
    if (!current) {
      await refreshWorkspaces(projectPath);
      return;
    }
    const idx = current.findIndex((w) => w.path === path || w.path === updated.path);
    if (idx === -1) {
      await refreshWorkspaces(projectPath);
      return;
    }
    const next = current.slice();
    next[idx] = updated;
    set({ workspaces: { ...state.workspaces, [projectPath]: next } });
  } catch {
    if (
      workspaceRefreshVersions.get(projectPath) === listVersion &&
      singleWorkspaceRefreshVersions.get(key) === version
    ) {
      await refreshWorkspaces(projectPath);
    }
  }
}

/** Without waiting for a read that is running: a workspace was removed, restored or renamed, and the list shows it at once. */
function readWorkspacesNow(projectPath: string): Promise<void> {
  const read = readWorkspaces(projectPath).finally(() => {
    if (workspaceReads.get(projectPath) === read) workspaceReads.delete(projectPath);
  });
  workspaceReads.set(projectPath, read);
  return read;
}

async function readWorkspaces(projectPath: string) {
  const version = (workspaceRefreshVersions.get(projectPath) ?? 0) + 1;
  workspaceRefreshVersions.set(projectPath, version);
  set({ workspacesLoading: { ...state.workspacesLoading, [projectPath]: true } });
  try {
    const list = await api.listWorkspaces(projectPath);
    if (workspaceRefreshVersions.get(projectPath) === version) {
      set({ workspaces: { ...state.workspaces, [projectPath]: list } });
    }
  } catch {
    /* not a repo, or gone; keep whatever was known */
  } finally {
    if (workspaceRefreshVersions.get(projectPath) === version) {
      set({ workspacesLoading: { ...state.workspacesLoading, [projectPath]: false } });
    }
  }
}

export async function renameWorkspace(projectPath: string, path: string, name: string) {
  const renamed = await api.renameWorkspace(projectPath, path, name);
  if (state.newSessionPreset?.projectPath === projectPath && state.newSessionPreset.cwd === path) {
    set({ newSessionPreset: { projectPath, cwd: renamed.path } });
  }
  upsertSessions(renamed.sessions);
  await readWorkspacesNow(projectPath);
  return renamed;
}

/** The global refresh: projects, sessions and every project's workspaces. */
export async function refreshEverything() {
  // One list that cannot be read does not hold back the other.
  const [projects, sessions] = await Promise.allSettled([api.listProjects(), api.listSessions()]);
  set({
    ...(projects.status === "fulfilled" ? { projects: projects.value.projects } : {}),
    ...(sessions.status === "fulfilled" ? { sessions: sessions.value } : {}),
  });
  if (projects.status === "rejected") throw projects.reason;
  if (sessions.status === "rejected") throw sessions.reason;
  await Promise.all(projects.value.projects.map((p) => refreshWorkspaces(p.path)));
}

export async function updateProject(path: string, patch: ProjectPatch) {
  const p = await api.updateProject(path, patch);
  set({ projects: state.projects.map((x) => (x.path === path ? p : x)) });
  return p;
}

export async function leaveProjectTrial(path: string) {
  const p = await api.leaveProjectTrial(path);
  set({ projects: state.projects.map((x) => (x.path === path ? p : x)) });
  return p;
}

export async function setProjectLogo(path: string, source: string | null) {
  const p = await api.setProjectLogo(path, source);
  set({ projects: state.projects.map((x) => (x.path === path ? p : x)) });
  return p;
}

/**
 * Remove a workspace. Deleting it removes the sessions that ran in it;
 * settling (`keepSessions`) keeps them and moves them to the project.
 */
export async function removeWorkspace(projectPath: string, path: string, options: WorkspaceRemoveOptions) {
  const report = await api.removeWorkspace(projectPath, path, options);
  const current = state.workspaces[projectPath];
  const patch: Partial<State> = {};
  if (state.newSessionPreset?.projectPath === projectPath && state.newSessionPreset.cwd === path) {
    patch.newSessionPreset = { projectPath, cwd: projectPath };
  }
  if (current) {
    patch.workspaces = { ...state.workspaces, [projectPath]: current.filter((w) => w.path !== path) };
  }
  if (Object.keys(patch).length > 0) set(patch);
  if (options.keepSessions) upsertSessions(report.sessions);
  else removeSessions(report.sessions.map((s) => s.id));
  // Reconcile the full workspace list without blocking the caller or UI.
  void readWorkspacesNow(projectPath);
  return report;
}

/** Reopen the retained tabs after the owner has restored their checkout. */
/** Restore a removed workspace: on its branch, a new branch (`newBranch`), or detached at its recorded commit. */
export async function restoreWorkspace(sessionId: string, expected: WorkspaceRestorePreview, newBranch: string | null, detached = false) {
  const restored = await api.restoreWorkspace(sessionId, expected, newBranch, detached);
  upsertSessions(restored);
  await readWorkspacesNow(expected.projectPath);
  selectSession(sessionId);
}

export async function refreshHarnesses(refresh = true) {
  const harnesses = await api.listHarnesses(refresh);
  set({ harnesses });
}

export function getSessions(): State {
  return state;
}

export function subscribeSessions(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function debug(message: string) {
  void invoke("frontend_log", { level: "info", message }).catch(() => {});
}

/** Show archived: each project's archived sessions, and the chats', under a fold of their own (#718). */
export function setShowArchived(v: boolean) {
  setPrefs({ sidebarShowArchived: v });
  set({ showArchived: v });
}

export async function addProject(path: string) {
  const p = await api.addProject(path);
  const exists = state.projects.some((x) => x.path === p.path);
  set({ projects: exists ? state.projects.map((existing) => existing.path === p.path ? p : existing) : [...state.projects, p], lastProject: p.path });
  return p;
}

/** Open New chat without creating a session, workspace, or running tab until the first send. */
export async function startChat(place?: { projectPath: string; cwd?: string; fromBranch?: string }): Promise<void> {
  if (place) {
    // Retained conversations can outlive their project's sidebar entry. Resolve
    // that project again instead of letting the composer choose a different one.
    const project = state.projects.find((item) => item.path === place.projectPath) ?? await addProject(place.projectPath);
    startSessionIn(project.path, place.cwd ?? null, place.fromBranch);
    return;
  }
  selectSession(null);
  set({ newSessionReturn: null, newSessionChat: true });
}

export function startSessionInSection(sectionId: string) {
  selectSession(null);
  set({ newSessionReturn: null, newSessionChat: true, newSessionSectionId: sectionId });
}

export async function removeProject(path: string) {
  await api.removeProject(path);
  set({
    projects: state.projects.filter((p) => p.path !== path),
    lastProject: state.lastProject === path ? (state.projects.find((p) => p.path !== path)?.path ?? null) : state.lastProject,
  });
}

export async function selectProject(path: string) {
  set({ lastProject: path });
  await api.selectProject(path);
}

export async function archiveSession(id: string, archived: boolean) {
  await api.setSessionArchived(id, archived);
  patchSession(id, { archived });
}

/**
 * Archive or bring back several sessions at once: all of them, or none when one is gone (#718). Archiving keeps a
 * session whole (its transcript, its worktree, its agent's conversation) and lists it under Show archived.
 */
export async function archiveSessions(ids: string[], archived: boolean) {
  if (!ids.length) return;
  upsertSessions(await api.setSessionsArchived(ids, archived));
}

/** The local session this window last said it shows. */
let reportedShown: string | null = null;

/**
 * Tell the backend which local session this window shows, so the idle sweep leaves it in the list. Only a change of
 * local session is said: a cloud or machine session (`cloud:…`, `machine:…`) is not the sweep's, and showing one asks nothing local (PRO-23).
 * Best effort: a window that cannot say is still covered by `runIdleArchive`'s `keep`.
 */
function reportShownSession(id: string | null) {
  const local = id && isLocalKey(id) && !isOptimisticSessionId(id) ? id : null;
  if (local === reportedShown) return;
  reportedShown = local;
  void Promise.resolve()
    .then(() => api.setShownSession(local))
    .catch(() => {});
}

/** How long after launch the first sweep runs: the runtime has its tabs back, and message times have been read by then. */
const IDLE_ARCHIVE_FIRST = 60_000;
/** How often after that. The limits are whole days, so a sweep every half hour is never late by much. */
const IDLE_ARCHIVE_EVERY = 30 * 60_000;
let idleArchiveStarted = false;

/**
 * Archive what nobody has written in for the limit in Settings (#718). The runtime decides, with what it knows of
 * each session's tabs; this window adds the session it shows. What it archives reaches every window as an update.
 */
export async function runIdleArchive(): Promise<string[]> {
  const shown = state.selectedSessionId && isLocalKey(state.selectedSessionId) ? [state.selectedSessionId] : [];
  try {
    return await api.archiveIdleSessions(shown);
  } catch {
    // An owner that is restarting, or an older one: the next sweep tries again.
    return [];
  }
}

/** The main window runs the idle sweep, once soon after launch and then every half hour. */
export function startIdleArchive() {
  if (idleArchiveStarted || isCompactWindow()) return;
  idleArchiveStarted = true;
  const next = (delay: number) => setTimeout(() => void runIdleArchive().finally(() => next(IDLE_ARCHIVE_EVERY)), delay);
  next(IDLE_ARCHIVE_FIRST);
}

export async function pinSession(id: string, pinned: boolean) {
  await api.setSessionPinned(id, pinned);
  patchSession(id, { pinned });
}

/** Leave a chat out of the sidebar until `until`, or, without a time, until it wants the person. */
export async function setSessionAside(id: string, until: string | null) {
  await api.setSessionSetAside(id, true, until);
  patchSession(id, { setAside: { until, at: new Date().toISOString() } });
}

export async function bringSessionBack(id: string) {
  await api.setSessionSetAside(id, false, null);
  patchSession(id, { setAside: null });
}

export async function renameSession(id: string, title: string) {
  await api.renameSession(id, title);
  patchSession(id, { title });
}

/** Mark every tab represented by a row read, or leave a reminder on its active tab. */
export async function setSessionUnread(ids: string[], unread: boolean) {
  const selected = new Set(ids);
  const targets: { sessionId: string; tabId: string }[] = [];
  for (const session of state.sessions) {
    if (!selected.has(session.id)) continue;
    const tabs = unread ? [session.tabs.find((tab) => tab.id === session.activeTab) ?? session.tabs[0]].filter((tab): tab is TabEntry => !!tab) : session.tabs;
    for (const tab of tabs) {
      if (!!tab.markedUnread !== unread || (!unread && tabEndUnread(tab))) {
        targets.push({ sessionId: session.id, tabId: tab.id });
      }
    }
  }
  if (!targets.length) return;
  const changed = new Map((await agent.setUnreadMany(targets, unread)).map((session) => [session.id, session]));
  if (!changed.size) return;
  // Update once even without a live subscription, preserving newer message times
  // and the reader's active tab just as a normal refresh would.
  const nextSessions = state.sessions.slice();
  const closedTabs: string[] = [];
  const indexUpdates: Array<{ id: string; index: number; archived: boolean }> = [];
  let archivedChanged = false;
  let allMembershipUnchanged = true;
  let selectedAffected = false;
  let closedWorkspaceAffected = false;
  for (let i = 0; i < nextSessions.length; i++) {
    const old = nextSessions[i];
    const incoming = changed.get(old.id);
    if (!incoming) continue;
    const next = keepActiveOffSwarmWorkers(keepMessageTime(incoming, old), old);
    nextSessions[i] = next;
    const { closed, tabIdsUnchanged } = diffSessionTabs(old.tabs, next.tabs);
    for (let c = 0; c < closed.length; c++) closedTabs.push(closed[c]);
    const itemArchivedChanged = Boolean(old.archived) !== Boolean(next.archived);
    if (itemArchivedChanged) archivedChanged = true;
    if (closed.length > 0 || itemArchivedChanged || old.worktreeRemoved !== next.worktreeRemoved || !tabIdsUnchanged) {
      allMembershipUnchanged = false;
      indexUpdates.push({ id: next.id, index: i, archived: Boolean(next.archived) });
    }
    if (state.selectedSessionId === next.id && !old.archived && Boolean(next.archived)) selectedAffected = true;
    if (state.closedWorkspaceSessionId === next.id && (Boolean(next.archived) || Boolean(next.worktreeRemoved))) closedWorkspaceAffected = true;
  }
  set(
    { sessions: nextSessions },
    allMembershipUnchanged
      ? { membershipUnchanged: true }
      : { delta: { removedTabs: closedTabs, archivedChanged, selectedAffected, closedWorkspaceAffected, indexUpdates } },
  );
}

/**
 * A conversation's name. A chat of one tab goes by its agent's (or the
 * reader's) title for that tab once there is one. A session of several tabs
 * goes by its own title, whichever tab is in front: a Reviewer or Conflict
 * resolver tab a pipeline opens must never rename the row (PRO-331).
 */
export function conversationTitle(session: SessionEntry): string {
  const own = session.title?.trim();
  if (session.tabs.length > 1 && own) return own;
  const tab = session.tabs.find((entry) => entry.id === session.activeTab) ?? session.tabs[0];
  return tab?.title?.trim() || session.title;
}

/** Rename a conversation by the title the sidebar shows: the session's, and its tab's when it is the one tab and has its own. */
export async function renameConversation(session: SessionEntry, title: string) {
  await renameSession(session.id, title);
  // With several tabs the name shown is the session's, and the front tab may be a helper's.
  if (session.tabs.length > 1) return;
  const tab = session.tabs[0];
  if (tab) await api.renameTab(session.id, tab.id, title);
}

/** Rename a branch in git where it is checked out; its sessions and its label go with it. */
export async function renameBranch(projectPath: string, from: string, to: string) {
  const renamed = await api.renameBranch(projectPath, from, to);
  upsertSessions(renamed.sessions);
  set({ projects: state.projects.map((x) => (x.path === projectPath ? renamed.project : x)) });
  await readWorkspacesNow(projectPath);
  return renamed.branch;
}

/** "Link to issue…": the session works on `issue` from now on, and says so to the reader's other machines and team (#441). */
export async function linkSessionIssue(id: string, issue: IssueRef) {
  upsertSession(await workStatus.linkIssue(id, issue));
}

/** "Unlink": the session works on no issue, and is never linked to this one again by itself. */
export async function unlinkSessionIssue(id: string) {
  upsertSession(await workStatus.unlinkIssue(id));
}

/** "Don't share this session": its work status stays on this Mac. */
export async function setSessionWorkPrivate(id: string, isPrivate: boolean) {
  upsertSession(await workStatus.setPrivate(id, isPrivate));
}

/** Delete one session. Its workspace stays, and so does every other session. */
export async function deleteSession(id: string) {
  await api.deleteSession(id);
  removeSessions([id]);
}

/** Ordinary sidebar chats keep their retention and automatic project linking through the shared Chats path. */
export async function createChat(req: NewQuickChat) {
  const chatsPath = state.chatsPath ?? await api.chatsDir();
  if (chatsPath !== state.chatsPath) set({ chatsPath });
  const session = await api.createSession({
    ...(req.sectionId ? { sectionId: req.sectionId } : {}),
    projectPath: chatsPath,
    cwd: req.cwd ?? chatsPath,
    title: req.title,
    useWorktree: false,
    tab: req.tab ?? undefined,
    // The account the person chose for it (#980); none starts on the agent's default, as before accounts.
    ...(req.account ? { account: req.account } : {}),
  });
  upsertSession(session);
  return session;
}

/** Start a quick chat: a session with no project. The caller selects it and sends the first prompt. */
export async function createQuickChat(req: NewQuickChat) {
  const session = await api.createQuickChat(req);
  upsertSession(session);
  return session;
}

/** Run a quick chat in another folder (`null`: its scratch directory again). The folder does not become a project. */
export async function setQuickChatCwd(id: string, cwd: string | null) {
  const session = await api.setQuickChatCwd(id, cwd);
  upsertSession(session);
  return session;
}

/** Turn a quick chat into an ordinary session of a project, keeping its history. */
export async function moveQuickChatToProject(id: string, projectPath: string) {
  const session = await api.moveQuickChatToProject(id, projectPath);
  // The project may be new to this window; the event that says so can land after the session does.
  await refreshProjects();
  upsertSession(session);
  return session;
}

/** Keep the worktree on disk but run the session in the project itself from now on. */
export async function relocateSession(id: string) {
  const session = await api.relocateSession(id);
  upsertSession(session);
  return session;
}

export async function forkSession(id: string, tabId: string) {
  const s = await api.forkSession(id, tabId);
  upsertSession(s);
  selectSession(s.id);
  return s;
}

/** Fork a tab into a new tab in the same workspace from its latest state, even mid-turn (PRO-236). */
export async function forkTab(id: string, tabId: string) {
  const forked = await api.forkTab(id, tabId);
  upsertSession(forked.session);
  selectSession(forked.session.id);
  setSelectedAgent(forked.session.id, forked.tabId);
  return forked;
}

/** Fork at a turn (PRO-236, PRO-379) and open the fork; the result's `note` says what went differently, such as files left as they were. */
export async function forkTurn(id: string, tabId: string, endSeq: number, into: "tab" | "session") {
  const forked = await api.forkTurn(id, tabId, endSeq, into);
  upsertSession(forked.session);
  selectSession(forked.session.id);
  setSelectedAgent(forked.session.id, forked.tabId);
  return forked;
}

export async function addTab(sessionId: string, harness: string, model: string, effort: string | null, permissionMode: string) {
  const tab = await api.addTab(sessionId, { harness, model, effort, permissionMode });
  const s = state.sessions.find((x) => x.id === sessionId);
  if (s) patchSession(sessionId, { tabs: [...s.tabs.filter((t) => t.id !== tab.id), tab], activeTab: tab.id });
  setSelectedAgent(sessionId, tab.id);
  return tab;
}

export async function removeTab(sessionId: string, tabId: string) {
  const s = state.sessions.find((x) => x.id === sessionId);
  if (!s) return;
  await api.removeTab(sessionId, tabId);
  // As it is now: stopping the agent takes seconds, and its neighbours went on meanwhile.
  const now = state.sessions.find((x) => x.id === sessionId);
  if (now) {
    const tabs = now.tabs.filter((t) => t.id !== tabId);
    const listed = now.tabs.some((t) => t.id === tabId) ? now : s;
    const idx = listed.tabs.findIndex((t) => t.id === tabId);
    const next = now.activeTab === tabId ? (tabs[Math.min(idx, tabs.length - 1)]?.id ?? null) : now.activeTab;
    patchSession(sessionId, { tabs, activeTab: next });
  }
  // The backend stopped the tab's CLI; its pane and xterm are this window's to drop.
  queueMicrotask(() => dropTabTerminals([tabId]));
}

/** Bring a closed tab back into its session, with its conversation, and show it. */
export async function reopenTab(sessionId: string, tabId: string) {
  const tab = await api.reopenTab(sessionId, tabId);
  const s = state.sessions.find((x) => x.id === sessionId);
  if (s) patchSession(sessionId, { tabs: [...s.tabs.filter((t) => t.id !== tab.id), tab], activeTab: tab.id });
  setSelectedAgent(sessionId, tab.id);
  return tab;
}

export async function setActiveTab(sessionId: string, tabId: string) {
  setSelectedAgent(sessionId, tabId);
  patchSession(sessionId, { activeTab: tabId });
  if (state.selectedSessionId === sessionId) set({ navigationVersion: state.navigationVersion + 1 });
  await api.setActiveTab(sessionId, tabId);
}

/** Sessions in the order the sidebar draws them: pinned first, then newest. */
export function sortSessions(sessions: SessionEntry[]): SessionEntry[] {
  return [...sessions].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.modified.localeCompare(a.modified);
  });
}

// A switch's history held for a tab is let go once the tab is gone: closed and not kept to reopen, or its session
// deleted. Looked at a moment later, once the backend has also said which closed tabs it kept.
const HANDOFF_PRUNE_DELAY_MS = 5000;
let pruning = false;
listeners.add(() => {
  if (pruning || !state.loaded || !hasHeldHandoffs()) return;
  pruning = true;
  setTimeout(() => void bootTabLayouts().then(() => {
    pruning = false;
    const kept = getTabState().closed.map((closed) => closed.tab.id);
    pruneHandoffs(new Set([...state.sessions.flatMap((session) => session.tabs.map((tab) => tab.id)), ...kept]));
  }), HANDOFF_PRUNE_DELAY_MS);
});

// Module state lives here; a hot update would lose it, so edits reload the page.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
