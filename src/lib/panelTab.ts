import { getPrefs, setPrefs } from "@/lib/prefs";
import { resetLastView, savePanelTab, savedPanelTab } from "@/lib/lastView";

/** The tabs of a session's right panel. Ports is a cloud session's only, for someone who may use previews; Browser, Simulator and Computer a local session's. */
export type PanelTab = "artifacts" | "branch" | "changes" | "files" | "browser" | "simulator" | "ports" | "computer" | "swarm";

let pending: PanelTab | null = null;
let pendingFile: string | null = null;
let pendingBackgroundTask: string | null = null;
const listeners = new Set<(tab: PanelTab) => void>();
const fileListeners = new Set<(id: string) => void>();
const overviewListeners = new Set<() => void>();
const backgroundTaskListeners = new Set<(taskId: string) => void>();

/**
 * Opens the right panel on `tab`, from a menu elsewhere in the window. The
 * panel takes the request when it is next drawn, or at once when it is
 * already on screen.
 */
export function showPanelTab(tab: PanelTab) {
  pending = tab;
  pendingFile = null;
  pendingBackgroundTask = null;
  if (!getPrefs().panelOpen) setPrefs({ panelOpen: true });
  for (const listener of listeners) listener(tab);
}

/** Opens the right panel directly on its Overview / New Tab Hub. */
export function showPanelOverview() {
  pending = null;
  pendingFile = null;
  pendingBackgroundTask = null;
  if (!getPrefs().panelOpen) setPrefs({ panelOpen: true });
  for (const listener of overviewListeners) listener();
}

/** Opens the right panel directly on a specific background task's live output tab (or its terminal pane). */
export function showPanelBackgroundTask(taskId: string) {
  pending = null;
  pendingFile = null;
  pendingBackgroundTask = taskId;
  if (!getPrefs().panelOpen) setPrefs({ panelOpen: true });
  for (const listener of backgroundTaskListeners) listener(taskId);
}

export function takePanelBackgroundTask(): string | null {
  const id = pendingBackgroundTask;
  pendingBackgroundTask = null;
  return id;
}

export function onPanelBackgroundTask(listener: (taskId: string) => void): () => void {
  backgroundTaskListeners.add(listener);
  return () => {
    backgroundTaskListeners.delete(listener);
  };
}

export function onPanelOverview(listener: () => void): () => void {
  overviewListeners.add(listener);
  return () => {
    overviewListeners.delete(listener);
  };
}

/** Read the pending tab request without consuming it (e.g. while a cloud panel is still connecting). */
export function peekPanelTab(): PanelTab | null {
  return pending;
}

/** The tab asked for before the panel was drawn, once. */
export function takePanelTab(): PanelTab | null {
  const tab = pending;
  pending = null;
  return tab;
}

export function onPanelTab(listener: (tab: PanelTab) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Opens the right panel on a file tab, `id` being the panel editor entry
 * (`openPanelFile`), so a file clicked in the chat opens beside it. Like
 * `showPanelTab`, a panel not yet drawn takes it when it is.
 */
export function showPanelFile(id: string) {
  pending = null;
  pendingFile = id;
  if (!getPrefs().panelOpen) setPrefs({ panelOpen: true });
  for (const listener of fileListeners) listener(id);
}

/** The file asked for before the panel was drawn, once. */
export function takePanelFile(): string | null {
  const id = pendingFile;
  pendingFile = null;
  return id;
}

export function onPanelFile(listener: (id: string) => void): () => void {
  fileListeners.add(listener);
  return () => {
    fileListeners.delete(listener);
  };
}

/**
 * The tab a session's panel last showed, per session (PRO-130). Going back
 * to a session, or launching the app on it, opens its panel on that tab; a
 * cloud session's panel, drawn anew when its workspace reconnects, too
 * (Ports included). Kept with the last view, so it outlives a quit.
 */
const shown = new Map<string, PanelTab>();

export function rememberPanelTab(sessionId: string, tab: PanelTab) {
  if (shown.get(sessionId) === tab) return;
  shown.set(sessionId, tab);
  savePanelTab(sessionId, tab);
}

export function rememberedPanelTab(sessionId: string): PanelTab | null {
  return shown.get(sessionId) ?? savedPanelTab(sessionId);
}

/** Forgets every remembered and asked-for tab (tests). */
export function resetPanelTabs() {
  shown.clear();
  pending = null;
  pendingFile = null;
  pendingBackgroundTask = null;
  resetLastView();
}
