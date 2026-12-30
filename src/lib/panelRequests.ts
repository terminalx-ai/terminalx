import { getPrefs, setPrefs } from "@/lib/prefs";

/**
 * What is asked of the right panel from elsewhere in the window: a tab, a
 * file, a shell, a task. The stores that open such things ask here, so this
 * imports none of them.
 */

/** The tabs of a session's right panel. Bot is a bot's chat's only; Ports a cloud session's, for someone who may use previews; Browser, Simulator and Computer a local session's. */
export type PanelTab = "bot" | "artifacts" | "branch" | "changes" | "files" | "browser" | "simulator" | "ports" | "computer" | "swarm";

let pending: PanelTab | null = null;
let pendingFile: string | null = null;
let pendingTerminal: string | null = null;
let pendingBackgroundTask: string | null = null;
const listeners = new Set<(tab: PanelTab) => void>();
const fileListeners = new Set<(id: string) => void>();
const terminalListeners = new Set<(id: string) => void>();
const overviewListeners = new Set<() => void>();
const backgroundTaskListeners = new Set<(taskId: string) => void>();

/** Views on screen that have no right panel: the floating window's session. */
let withoutPanel = 0;
/** What Zen mode was left to show, and whether the panel was open under it. */
let leftZenFor: { key: string; panelOpen: boolean } | null = null;

/** Says that the session on screen has no right panel, so asking for one opens none. Returns the undo. */
export function sessionWithoutPanel(): () => void {
  withoutPanel++;
  return () => { withoutPanel--; };
}

/** Puts the panel on screen for something the reader opened. Zen mode hides it, so that ends too. */
function revealPanel(key: string) {
  if (withoutPanel) return;
  const { panelOpen, zenMode } = getPrefs();
  leftZenFor = zenMode ? { key, panelOpen: !!panelOpen } : null;
  if (zenMode) setPrefs({ panelOpen: true, zenMode: false });
  else if (!panelOpen) setPrefs({ panelOpen: true });
}

/** The reader closed something in the panel: when Zen mode was left only to show it, Zen mode is back. */
export function panelItemClosed(key: string) {
  if (leftZenFor?.key !== key) return;
  const { panelOpen } = leftZenFor;
  leftZenFor = null;
  if (!getPrefs().zenMode) setPrefs({ zenMode: true, panelOpen });
}

let dockAsked = false;

/** Opens the panel's terminal dock, unfolded. */
export function showPanelDock() {
  dockAsked = true;
  setPrefs({ panelOpen: true, panelTerminalDock: true, panelTerminalOpen: true, ...(getPrefs().zenMode ? { zenMode: false } : {}) });
}

/** Whether the dock was asked for before the panel was drawn, once: unfolded then, it is not left over from the last launch. */
export function takePanelDock(): boolean {
  const asked = dockAsked;
  dockAsked = false;
  return asked;
}

/**
 * Opens the right panel on `tab`, from a menu elsewhere in the window. The
 * panel takes the request when it is next drawn, or at once when it is
 * already on screen.
 */
export function showPanelTab(tab: PanelTab) {
  pending = withoutPanel ? null : tab;
  pendingFile = null;
  pendingTerminal = null;
  pendingBackgroundTask = null;
  if (!withoutPanel && !getPrefs().panelOpen) setPrefs({ panelOpen: true });
  for (const listener of listeners) listener(tab);
}

/**
 * Opens the right panel on a bot's own tab, for something about the bot the reader opened: one of its pages, or what
 * it asks of them. Zen mode hides the panel, so that ends too.
 */
export function showBotPanel() {
  if (!withoutPanel && getPrefs().zenMode) setPrefs({ zenMode: false });
  showPanelTab("bot");
}

/** Opens the right panel directly on its Overview / New Tab Hub. */
export function showPanelOverview() {
  pending = null;
  pendingFile = null;
  pendingTerminal = null;
  pendingBackgroundTask = null;
  if (!withoutPanel && !getPrefs().panelOpen) setPrefs({ panelOpen: true });
  for (const listener of overviewListeners) listener();
}

/** Opens the right panel directly on a specific background task's live output tab (or its terminal pane). */
export function showPanelBackgroundTask(taskId: string) {
  pending = null;
  pendingFile = null;
  pendingTerminal = null;
  pendingBackgroundTask = withoutPanel ? null : taskId;
  if (!withoutPanel && !getPrefs().panelOpen) setPrefs({ panelOpen: true });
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
 * Opens the right panel on an editor's tab: a file (`openPanelFile`), or a
 * review of the session (a diff, a pull request, a check's log). So what is
 * clicked in the chat opens beside it. Like `showPanelTab`, a panel not yet
 * drawn takes it when it is.
 */
export function showPanelFile(id: string) {
  pending = null;
  pendingTerminal = null;
  pendingBackgroundTask = null;
  pendingFile = withoutPanel ? null : id;
  revealPanel(id);
  for (const listener of fileListeners) listener(id);
}

/** The file asked for before the panel was drawn, once. */
export function takePanelFile(): string | null {
  const id = pendingFile;
  pendingFile = null;
  return id;
}

/** Opens the right panel on a shell of the session that is not in its dock. */
export function showPanelTerminal(id: string) {
  pending = null;
  pendingFile = null;
  pendingBackgroundTask = null;
  pendingTerminal = withoutPanel ? null : id;
  revealPanel(id);
  for (const listener of terminalListeners) listener(id);
}

/** The shell asked for before the panel was drawn, once. */
export function takePanelTerminal(): string | null {
  const id = pendingTerminal;
  pendingTerminal = null;
  return id;
}

export function onPanelTerminal(listener: (id: string) => void): () => void {
  terminalListeners.add(listener);
  return () => {
    terminalListeners.delete(listener);
  };
}

export function onPanelFile(listener: (id: string) => void): () => void {
  fileListeners.add(listener);
  return () => {
    fileListeners.delete(listener);
  };
}

/** Forgets every asked-for tab (tests). */
export function resetPanelRequests() {
  pending = null;
  pendingFile = null;
  pendingTerminal = null;
  pendingBackgroundTask = null;
  dockAsked = false;
  leftZenFor = null;
}
