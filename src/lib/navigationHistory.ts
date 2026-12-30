import { useSyncExternalStore } from "react";
import type { SettingsTab } from "@/components/settings/SettingsPage";
import { getExperimentalSettings } from "@/lib/experimentalSettings";
import {
  getSessionStore,
  openAgents,
  openAutomation,
  openAutomations,
  openBot,
  openBots,
  openCloudVms,
  openCloudWorkspace,
  openHome,
  openIssues,
  openPlans,
  openProjectOverview,
  openProjectSetup,
  openSkills,
  openWelcome,
  selectCloudSession,
  selectSession,
  subscribeSessionStore,
  type SessionStoreState,
} from "@/lib/sessions";
import { isLocalKey } from "@/types/target";

/**
 * In-memory Back / Forward history for the main window (PRO-134).
 * Tracks sessions, workspace pages (Overview, Issues, Automations, Skills,
 * Project overview, Home, Bots), cloud workspaces, and Settings visits in order.
 */
export type NavigationEntry =
  | { kind: "session"; sessionId: string }
  | { kind: "cloudWorkspace"; workspaceKey: string }
  | {
      kind: "view";
      view: Exclude<SessionStoreState["view"], "new">;
      projectPath?: string | null;
      automationId?: string | null;
      botId?: string | null;
      skillsFilter?: SessionStoreState["skillsFilter"];
    }
  | { kind: "settings"; tab: SettingsTab; projectPath?: string };

export interface NavigationHistoryState {
  entries: readonly NavigationEntry[];
  index: number;
  canGoBack: boolean;
  canGoForward: boolean;
}

interface SettingsNavigator {
  open: (tab: SettingsTab, projectPath?: string) => void;
  close: () => void;
  canLeave: () => boolean;
}

const MAX_HISTORY = 100;

let entries: NavigationEntry[] = [];
let index = -1;
let navigating = false;
let booted = false;
let unsubscribeStore: (() => void) | null = null;
let settingsHandler: SettingsNavigator | null = null;
let snapshot: NavigationHistoryState = buildSnapshot();
const listeners = new Set<() => void>();

function buildSnapshot(): NavigationHistoryState {
  return {
    entries: [...entries],
    index,
    canGoBack: findStep(-1) !== -1,
    canGoForward: findStep(1) !== -1,
  };
}

function emit() {
  snapshot = buildSnapshot();
  for (const listener of listeners) listener();
}

function sameSkillsFilter(
  a: SessionStoreState["skillsFilter"] | undefined,
  b: SessionStoreState["skillsFilter"] | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.agent === b.agent && a.projectPath === b.projectPath;
}

export function sameNavigationEntry(a: NavigationEntry | undefined, b: NavigationEntry | undefined): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  switch (a.kind) {
    case "session":
      return b.kind === "session" && a.sessionId === b.sessionId;
    case "cloudWorkspace":
      return b.kind === "cloudWorkspace" && a.workspaceKey === b.workspaceKey;
    case "settings":
      return b.kind === "settings" && a.tab === b.tab && (a.projectPath ?? undefined) === (b.projectPath ?? undefined);
    case "view":
      return (
        b.kind === "view" &&
        a.view === b.view &&
        (a.projectPath ?? null) === (b.projectPath ?? null) &&
        (a.automationId ?? null) === (b.automationId ?? null) &&
        (a.botId ?? null) === (b.botId ?? null) &&
        sameSkillsFilter(a.skillsFilter, b.skillsFilter)
      );
  }
}

/** Snapshot the current non-Settings destination from the session store, or null for transient drafts. */
export function entryFromSessionStore(store: SessionStoreState = getSessionStore()): NavigationEntry | null {
  if (store.selectedSessionId) {
    return { kind: "session", sessionId: store.selectedSessionId };
  }
  if (store.selectedCloudWorkspace) {
    return { kind: "cloudWorkspace", workspaceKey: store.selectedCloudWorkspace };
  }
  if (store.view === "new") return null;
  if (store.view === "project" || store.view === "projectSetup") {
    return store.selectedProject ? { kind: "view", view: store.view, projectPath: store.selectedProject } : null;
  }
  if (store.view === "bot") {
    return store.selectedBotId ? { kind: "view", view: "bot", botId: store.selectedBotId } : null;
  }
  if (store.view === "automations") {
    return { kind: "view", view: "automations", automationId: store.selectedAutomationId ?? null };
  }
  if (store.view === "skills") {
    return { kind: "view", view: "skills", skillsFilter: store.skillsFilter ?? null };
  }
  return { kind: "view", view: store.view };
}

function isValidEntry(entry: NavigationEntry): boolean {
  const store = getSessionStore();
  switch (entry.kind) {
    case "session": {
      if (isLocalKey(entry.sessionId)) {
        const found = store.sessions.find((session) => session.id === entry.sessionId);
        return !!found && !found.archived;
      }
      return true;
    }
    case "cloudWorkspace":
      return true;
    case "settings":
      return !!settingsHandler;
    case "view": {
      if (entry.view === "project" || entry.view === "projectSetup") {
        return !!entry.projectPath && store.projects.some((project) => project.path === entry.projectPath && !project.archived);
      }
      if (entry.view === "bots" || entry.view === "bot") {
        return getExperimentalSettings()?.bots === true;
      }
      return true;
    }
  }
}

function findStep(direction: -1 | 1): number {
  for (let cursor = index + direction; cursor >= 0 && cursor < entries.length; cursor += direction) {
    if (isValidEntry(entries[cursor])) return cursor;
  }
  return -1;
}

function pushEntry(entry: NavigationEntry) {
  if (navigating) return;
  const current = entries[index];
  if (sameNavigationEntry(current, entry)) return;
  const nextEntries = entries.slice(0, index + 1);
  nextEntries.push(entry);
  if (nextEntries.length > MAX_HISTORY) {
    nextEntries.splice(0, nextEntries.length - MAX_HISTORY);
  }
  entries = nextEntries;
  index = entries.length - 1;
  emit();
}

function applyEntry(entry: NavigationEntry): boolean {
  navigating = true;
  try {
    switch (entry.kind) {
      case "settings":
        if (!settingsHandler) return false;
        settingsHandler.open(entry.tab, entry.projectPath);
        return true;
      case "session":
        settingsHandler?.close();
        if (isLocalKey(entry.sessionId)) {
          selectSession(entry.sessionId);
        } else {
          selectCloudSession(entry.sessionId);
        }
        return true;
      case "cloudWorkspace":
        settingsHandler?.close();
        openCloudWorkspace(entry.workspaceKey);
        return true;
      case "view":
        settingsHandler?.close();
        switch (entry.view) {
          case "home":
            openHome();
            break;
          case "welcome":
            openWelcome();
            break;
          case "issues":
            openIssues();
            break;
          case "agents":
            openAgents();
            break;
          case "automations":
            if (entry.automationId) openAutomation(entry.automationId);
            else openAutomations();
            break;
          case "skills":
            openSkills(entry.skillsFilter ?? null);
            break;
          case "project":
            if (entry.projectPath) openProjectOverview(entry.projectPath);
            break;
          case "projectSetup":
            if (entry.projectPath) openProjectSetup(entry.projectPath);
            break;
          case "bots":
            openBots();
            break;
          case "bot":
            if (entry.botId) openBot(entry.botId);
            break;
          case "cloud":
            openCloudVms();
            break;
          case "plans":
            openPlans();
            break;
        }
        return true;
    }
  } finally {
    navigating = false;
  }
}

/** Register Settings open/close callbacks so Back and Forward can revisit Settings pages. */
export function registerSettingsNavigation(handler: SettingsNavigator | null): () => void {
  settingsHandler = handler;
  emit();
  return () => {
    if (settingsHandler === handler) {
      settingsHandler = null;
      emit();
    }
  };
}

/** Start recording session store navigation into the history stack. Idempotent. */
export function bootNavigationHistory(): void {
  if (booted) return;
  booted = true;
  const initial = entryFromSessionStore();
  if (initial && entries.length === 0) {
    entries = [initial];
    index = 0;
    emit();
  }
  unsubscribeStore = subscribeSessionStore(() => {
    const next = entryFromSessionStore();
    if (next) {
      pushEntry(next);
    } else {
      // Sessions/projects may have been deleted or archived; refresh canGoBack/canGoForward.
      const prevBack = snapshot.canGoBack;
      const prevForward = snapshot.canGoForward;
      const nextBack = findStep(-1) !== -1;
      const nextForward = findStep(1) !== -1;
      if (prevBack !== nextBack || prevForward !== nextForward) emit();
    }
  });
}

/** Record a visit to a Settings tab (and optional repository path). */
export function recordSettingsNavigation(tab: SettingsTab, projectPath?: string): void {
  if (navigating) return;
  // Ensure whatever view the user came from is anchored on the stack before Settings.
  if (entries.length === 0) {
    const base = entryFromSessionStore();
    if (base) {
      entries = [base];
      index = 0;
    }
  }
  pushEntry({ kind: "settings", tab, ...(projectPath ? { projectPath } : {}) });
}

/** Record returning to the underlying workspace when Settings closes manually. */
export function recordSettingsClosed(): void {
  if (navigating) return;
  const current = entries[index];
  if (current?.kind !== "settings") return;
  const underlying = entryFromSessionStore();
  if (underlying) pushEntry(underlying);
}

/** Navigate to the previous valid view in history. Returns true if moved. */
export function goBack(): boolean {
  const target = findStep(-1);
  if (target === -1) return false;
  if (settingsHandler && !settingsHandler.canLeave()) return false;
  const entry = entries[target];
  index = target;
  const ok = applyEntry(entry);
  emit();
  return ok;
}

/** Navigate to the next valid view in history. Returns true if moved. */
export function goForward(): boolean {
  const target = findStep(1);
  if (target === -1) return false;
  if (settingsHandler && !settingsHandler.canLeave()) return false;
  const entry = entries[target];
  index = target;
  const ok = applyEntry(entry);
  emit();
  return ok;
}

export function canGoBack(): boolean {
  return snapshot.canGoBack;
}

export function canGoForward(): boolean {
  return snapshot.canGoForward;
}

export function getNavigationHistory(): NavigationHistoryState {
  return snapshot;
}

export function subscribeNavigationHistory(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useNavigationHistory(): NavigationHistoryState {
  return useSyncExternalStore(
    subscribeNavigationHistory,
    () => snapshot,
    () => snapshot,
  );
}

/** Reset history stack and boot flag (for tests). */
export function resetNavigationHistory(): void {
  unsubscribeStore?.();
  unsubscribeStore = null;
  booted = false;
  navigating = false;
  settingsHandler = null;
  entries = [];
  index = -1;
  emit();
}
