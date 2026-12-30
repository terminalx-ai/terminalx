import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { pty, type PaneAgent, type ShellPane } from "@/lib/api";
import { dataRate, isOnScreen, rendererOf, webglContexts, type DataRate } from "@/lib/terminalCounters";
import { queuedLocalOutputBytes } from "@/lib/terminalFeed";
import { recordTerminalMemory } from "@/lib/terminalMemory";
import { showPanelDock, showPanelTerminal } from "@/lib/panelRequests";
import { isLocalKey, isMachineKey, parseCloudWorkspaceKey } from "@/types/target";

/**
 * Terminal panes per session, and the live xterm of each one that has been
 * shown.
 *
 * A pane's output comes straight to its xterm over its own channel, attached
 * when the xterm is made (`TerminalView`). A pane that no view has shown yet
 * costs this window nothing: the backend keeps its bounded scrollback and
 * hands it over at attach, so switching to it never loses the tail.
 *
 * The shell tabs themselves are the backend's: it lists them for a window
 * that loads later and announces each one opened, renamed or closed, so the
 * main window and the floating one show the same tabs for a session. Which
 * tab a window has selected stays that window's own.
 */
export interface TerminalPane {
  id: string;
  sessionId: string;
  title: string;
  created: string;
  exited: boolean;
  exitCode: number | null;
  /** Owned by an agent tab's terminal view, so it is not a peer shell tab. */
  hidden?: boolean;
  /** Spawned by the backend for an agent tab, so closing it is the backend's. */
  owned?: boolean;
  /** A shell in the right panel's terminal dock: hidden from the tab strip, listed in the dock. */
  docked?: boolean;
}

export interface OpenTerminalOptions {
  id?: string;
  title?: string;
  /** Run this instead of an interactive shell; the pane exits with it. */
  command?: string;
  hidden?: boolean;
  docked?: boolean;
}

export interface TerminalState {
  panes: TerminalPane[];
  /** session id → most recently selected shell pane id */
  active: Record<string, string>;
  /** session id → selected peer tab (agent or shell) */
  selected: Record<string, SelectedSessionTab>;
  /**
   * pane id → the agent in front of its terminal right now (#437), by
   * harness id. Any agent the app knows: one it also has a chat for becomes
   * the pane's tab (`TabEntry.front`), the others are only drawn as what
   * they are.
   */
  agents: Record<string, string>;
}

export type SelectedSessionTab = { kind: "agent" | "terminal" | "browser" | "review"; id: string };

const SELECTION_KEY = "terminalx:selected-tabs:v1";
export function restoreSessionTabSelection(raw: string | null): Record<string, SelectedSessionTab> {
  try {
    const saved = JSON.parse(raw ?? "{}");
    return Object.fromEntries(Object.entries(saved).filter(([, value]) => {
      const tab = value as SelectedSessionTab | null;
      return tab && ["agent", "terminal", "browser", "review"].includes(tab.kind) && typeof tab.id === "string";
    })) as Record<string, SelectedSessionTab>;
  } catch { return {}; }
}
let state: TerminalState = { panes: [], active: {}, selected: restoreSessionTabSelection((() => {
  try { return localStorage.getItem(SELECTION_KEY); } catch { return null; }
})()), agents: {} };
const listeners = new Set<() => void>();
const PERSIST_DEBOUNCE_MS = 150;
let selectionPersistTimer: ReturnType<typeof setTimeout> | null = null;
let lastPersistedSelection: string | null = null;

/** Immediately write any pending debounced session-tab selection to `localStorage`. */
export function flushTerminalSelectionPersistence(): void {
  if (selectionPersistTimer !== null) {
    clearTimeout(selectionPersistTimer);
    selectionPersistTimer = null;
  }
  const serialized = JSON.stringify(state.selected);
  try {
    if (serialized === lastPersistedSelection && localStorage.getItem(SELECTION_KEY) === serialized) return;
    lastPersistedSelection = serialized;
    localStorage.setItem(SELECTION_KEY, serialized);
  } catch { /* Optional persistence. */ }
}

function scheduleSelectionPersist(): void {
  if (selectionPersistTimer !== null) clearTimeout(selectionPersistTimer);
  selectionPersistTimer = setTimeout(flushTerminalSelectionPersistence, PERSIST_DEBOUNCE_MS);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushTerminalSelectionPersistence);
  window.addEventListener("beforeunload", flushTerminalSelectionPersistence);
}

function set(patch: Partial<TerminalState>) {
  state = { ...state, ...patch };
  if (patch.selected) {
    scheduleSelectionPersist();
  }
  for (const l of listeners) l();
}

function subscribeTerminalState(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function getTerminalSnapshot(): TerminalState {
  return state;
}

export function useTerminals(): TerminalState {
  return useSyncExternalStore(subscribeTerminalState, getTerminalSnapshot, getTerminalSnapshot);
}

/** Narrow selector subscription: skips re-renders when unrelated terminal store fields change. */
export function useTerminalSelector<T>(selector: (state: TerminalState) => T): T {
  return useSyncExternalStore(
    subscribeTerminalState,
    () => selector(state),
    () => selector(state),
  );
}

export function getTerminalState(): TerminalState {
  return state;
}

/**
 * Recently used xterms outlive their views: a pane's element is re-parented
 * into whichever view shows it. Local instances beyond the idle budget are
 * restored from backend scrollback; their processes remain alive.
 */
export interface TerminalInstance {
  el: HTMLDivElement;
  term: Terminal;
  fit: FitAddon;
  /** Stops whatever feeds it output; called when the instance is disposed. */
  release?: () => void;
  /** Attach again over a new connection, the screen redrawn from the backend's scrollback. */
  reattach?: () => void;
  /** Resolves only after output attachment succeeds; retries a failed attachment. */
  ensureAttached?: () => Promise<void>;
  /** Whether it is attached now under `token`, the name of one attachment of its pane's output. */
  attachedAs?: (token: string) => boolean;
  /** May be rebuilt from the backend's bounded scrollback without ending the process. */
  restorable?: boolean;
}
const instances = new Map<string, TerminalInstance>();
const instanceFactories = new Map<string, Set<() => TerminalInstance>>();
/** Mounted views can recreate a parser evicted while their Chat was visible. */
export function registerTerminalFactory(id: string, create: () => TerminalInstance): () => void {
  const factories = instanceFactories.get(id) ?? new Set();
  instanceFactories.set(id, factories);
  factories.add(create);
  return () => {
    factories.delete(create);
    if (!factories.size && instanceFactories.get(id) === factories) instanceFactories.delete(id);
  };
}
const sizes = new Map<string, { cols: number; rows: number }>();
/** Recently used, hidden local terminals. Visible and remote terminals are not evicted. */
export const IDLE_TERMINAL_LIMIT = 8;
let archivedSessions = new Set<string>();
let evictedInstances = 0;

export function trimTerminalInstances(keep?: string) {
  const archivedPanes = new Set(state.panes.filter((pane) => archivedSessions.has(pane.sessionId)).map((pane) => pane.id));
  const idle = [...instances].filter(([, inst]) => inst.restorable && !isOnScreen(inst.term) && !inst.el.isConnected);
  let remaining = idle.length;
  for (const [id] of idle) {
    if (id === keep) continue;
    if (remaining <= IDLE_TERMINAL_LIMIT && !archivedPanes.has(id)) continue;
    disposeInstance(id);
    evictedInstances++;
    remaining--;
  }
}

/** Archiving releases hidden views, while a terminal still being read stays intact. */
export function setArchivedTerminalSessions(ids: readonly string[]) {
  archivedSessions = new Set(ids);
  trimTerminalInstances();
}
/** The live instance of a pane, if it has one. Never makes one: a view that is on its way out must not bring a closed terminal back. */
export function peekInstance(id: string): TerminalInstance | undefined {
  return instances.get(id);
}

/** Pane registration alone does not establish the window's PTY stream. */
export async function ensureTerminalAttached(id: string, fallback?: () => TerminalInstance): Promise<void> {
  const create = instanceFactories.get(id)?.values().next().value ?? fallback;
  const inst = peekInstance(id) ?? (create ? getInstance(id, create) : undefined);
  if (!inst?.ensureAttached) throw new Error("The terminal view is not ready to attach. Keep using Chat and try again.");
  await inst.ensureAttached();
  if (peekInstance(id) !== inst) throw new Error("The terminal connection changed while opening. Keep using Chat and try again.");
}

/** Mount before trimming when a view is acquiring a visible terminal. */
export function getInstance(id: string, create: () => TerminalInstance, host?: HTMLElement): TerminalInstance {
  let inst = instances.get(id);
  if (!inst) {
    inst = create();
    recordTerminalMemory(inst.term);
    const size = sizes.get(id);
    // Replay must use the grid the PTY printed into, before a view refits it.
    if (size) inst.term.resize(size.cols, size.rows);
    instances.set(id, inst);
  }
  // Map order is the last use order, not the order terminals were created in.
  instances.delete(id);
  instances.set(id, inst);
  // The visible instance does not spend an instant in the idle budget. If
  // eight terminals are cached, trimming before mounting the ninth needlessly
  // evicts one of them and forces a scrollback replay on the next switch.
  host?.appendChild(inst.el);
  trimTerminalInstances(id);
  return inst;
}

export interface TerminalCounters {
  /** Live xterm instances, local and cloud, and how many are in the document. */
  instances: number;
  idleInstances: number;
  idleLimit: number;
  evictedInstances: number;
  /** Raw local output received but not yet parsed, including hidden-window output. */
  queuedOutputBytes: number;
  attached: number;
  /** Live instances by the renderer they are on now. A hidden terminal needs none, so `dom` counts those too. */
  webgl: number;
  dom: number;
  /** Terminals a view is showing, and how many of those are on the DOM fallback: should be none. */
  onScreen: number;
  domOnScreen: number;
  /** Terminals in the document that no view is showing. They would draw every frame of output for nobody: should be none. */
  hiddenInDocument: number;
  webglContexts: typeof webglContexts;
  /** Lines held across every live instance's buffers. */
  bufferLines: number;
  panes: number;
  data: { local: DataRate; cloud: DataRate };
}

/** What this window's terminals hold right now, for `terminalx status --json`. */
export function terminalCounters(): TerminalCounters {
  const live = [...instances.values()];
  const webgl = live.filter((inst) => rendererOf(inst.term) === "webgl").length;
  return {
    instances: live.length,
    idleInstances: live.filter((inst) => inst.restorable && !isOnScreen(inst.term) && !inst.el.isConnected).length,
    idleLimit: IDLE_TERMINAL_LIMIT,
    evictedInstances,
    queuedOutputBytes: queuedLocalOutputBytes(),
    attached: live.filter((inst) => inst.el.isConnected).length,
    webgl,
    dom: live.length - webgl,
    onScreen: live.filter((inst) => isOnScreen(inst.term)).length,
    domOnScreen: live.filter((inst) => isOnScreen(inst.term) && rendererOf(inst.term) === "dom").length,
    hiddenInDocument: live.filter((inst) => inst.el.isConnected && !isOnScreen(inst.term)).length,
    webglContexts: { ...webglContexts },
    bufferLines: live.reduce((lines, inst) => lines + inst.term.buffer.normal.length + inst.term.buffer.alternate.length, 0),
    panes: state.panes.length,
    data: { local: dataRate("local"), cloud: dataRate("cloud") },
  };
}

const disposals = new Set<(inst: TerminalInstance) => void>();
/** Call `listener` with each instance right after its xterm is disposed (the renderer releases what it holds). */
export function onInstanceDisposed(listener: (inst: TerminalInstance) => void) {
  disposals.add(listener);
}

/**
 * This window's connection to its panes' output was replaced (#643): the old
 * one delivers nothing more. A terminal on screen attaches again in place and
 * is redrawn from the backend's scrollback; one off screen is let go, and the
 * next view to show it builds it afresh from that same scrollback.
 */
export function reattachLocalTerminals() {
  for (const [id, inst] of [...instances]) {
    if (!inst.reattach) continue;
    if (inst.el.isConnected) inst.reattach();
    else disposeInstance(id);
  }
}

/**
 * One of this window's terminals fell too far behind its pane, and the
 * backend stopped sending it output (#716). Nothing else on the window's
 * connection was touched. On screen it attaches again in place and is
 * redrawn from the pane's scrollback; off screen it is let go, and the next
 * view to show it builds it afresh from that same scrollback. Word of an
 * attachment that has since been replaced changes nothing.
 */
export function catchUpLaggedView(id: string, token: string) {
  const inst = instances.get(id);
  if (!inst?.attachedAs?.(token)) return;
  if (inst.el.isConnected) inst.reattach?.();
  else disposeInstance(id);
}

/** Drop a live instance and its element; its process is the caller's to end. */
export function disposeInstance(id: string) {
  const inst = instances.get(id);
  const paneExists = state.panes.some((pane) => pane.id === id);
  if (!paneExists) sizes.delete(id);
  if (inst) {
    recordTerminalMemory(inst.term, true);
    if (inst.restorable && paneExists) sizes.set(id, { cols: inst.term.cols, rows: inst.term.rows });
    inst.release?.();
    inst.term.dispose();
    for (const listener of disposals) listener(inst);
    inst.el.remove();
    instances.delete(id);
  }
}

// One subscription per window, and callers wait for it: a second caller that
// returned early while the first was still registering would miss the events
// arriving in between.
let subscribed: Promise<void> | null = null;
export function subscribeTerminals(): Promise<void> {
  return (subscribed ??= register());
}

/** List a shell tab another window opened, or one that was open before this page loaded. */
function adoptShell(shell: ShellPane) {
  // Setup has its own persisted status and dock tab; never also list it as a shell.
  if (shell.id.split(":")[1]?.startsWith("workspace-setup-")) return;
  const known = state.panes.find((pane) => pane.id === shell.id);
  if (known) {
    // Its name may have changed in the other window. And the backend's word on when it was opened is
    // the one every window goes by, the window that opened it included: a tab keeps its place when
    // the shell becomes an agent's (#437), and that place is the backend's time for it.
    const title = shell.title || known.title;
    const created = shell.created || known.created;
    const docked = shell.docked ?? isDockPane(shell.id);
    // Agent-owned panes are never repositioned by a late shell notification.
    if (known.owned || (known.hidden && !known.docked)) return;
    if (known.title !== title || known.created !== created || !!known.docked !== docked) {
      set({ panes: state.panes.map((pane) => (pane.id === shell.id ? { ...pane, title, created, docked, hidden: docked } : pane)) });
    }
    return;
  }
  if (shell.docked ?? isDockPane(shell.id)) {
    // The right panel's terminal: listed in its dock in every window, never as a tab.
    const pane: TerminalPane = {
      id: shell.id,
      sessionId: shell.sessionId,
      title: shell.title || `Terminal ${dockPanes(shell.sessionId).length + 1}`,
      created: shell.created ?? new Date().toISOString(),
      exited: shell.exited,
      exitCode: null,
      hidden: true,
      docked: true,
    };
    set({ panes: [...state.panes, pane] });
    return;
  }
  const pane: TerminalPane = {
    id: shell.id,
    sessionId: shell.sessionId,
    title: shell.title ?? `Terminal ${nextTerminalNumber(shell.sessionId)}`,
    // When it was opened, not when this window heard of it: its place among the session's tabs is the same in every window.
    created: shell.created ?? new Date().toISOString(),
    exited: shell.exited,
    exitCode: null,
  };
  // Listed, not selected: a tab opened in the other window must not take this window's view.
  set({ panes: [...state.panes, pane], active: state.active[shell.sessionId] ? state.active : { ...state.active, [shell.sessionId]: shell.id } });
}

async function register() {
  try {
    await listen<{ id: string; code: number | null }>("pty_exit", (e) => {
      const { id, code } = e.payload;
      set({ panes: state.panes.map((p) => (p.id === id ? { ...p, exited: true, exitCode: code } : p)) });
    });
    await listen<ShellPane>("pty_opened", (e) => adoptShell(e.payload));
    await listen<ShellPane>("pty_renamed", (e) => adoptShell(e.payload));
    // Closed in another window: its process is already gone, so only this window's tab and xterm are left to drop.
    await listen<string>("pty_closed", (e) => forgetPane(e.payload));
    await listen<PaneAgent>("pane_agent", (e) => notePaneAgent(e.payload));
    await listen("local_runtime_reattached", () => void resyncPanes().catch(() => {}));
    await listen<{ id: string; token: string }>("pty_view_lagged", (e) => catchUpLaggedView(e.payload.id, e.payload.token));
  } catch {
    /* outside a webview */
  }
  try {
    // A reloaded window: the backend may still be sending to the old page's
    // views. A view attaches only after this (`createInstance` waits for
    // `subscribeTerminals`), or it would be dropped with them.
    await pty.detachAll();
  } catch {
    /* outside a webview */
  }
  // The shells that were open before this page: the floating window opened
  // after the main one, or either of them loaded afresh. Not waited for here:
  // attaching a terminal must never hang on this list.
  shellsListed = Promise.resolve()
    .then(() => pty.shells())
    .then((shells) => {
      for (const shell of shells ?? []) adoptShell(shell);
    })
    .catch(() => {
      /* outside a webview, or a backend that does not list them */
    });
  // The agents that were started in terminals before this page.
  void Promise.resolve()
    .then(() => pty.agents())
    .then((agents) => {
      for (const agent of agents ?? []) notePaneAgent(agent);
    })
    .catch(() => {
      /* outside a webview, or a backend that does not follow terminals */
    });
}

/** Shell tabs whose spawn is on its way: not listed by the backend yet, and not closed. */
const spawning = new Set<string>();

/**
 * The live connection was replaced: shells opened, renamed, closed or ended,
 * and agents started in them, while this window could not hear of it.
 */
async function resyncPanes() {
  const known = new Set(state.panes.map((pane) => pane.id));
  const [shells, agents] = await Promise.all([pty.shells(), pty.agents()]);
  for (const shell of shells) adoptShell(shell);
  const listed = new Map(shells.map((shell) => [shell.id, shell]));
  set({ panes: state.panes.map((pane) => (listed.get(pane.id)?.exited && !pane.exited ? { ...pane, exited: true } : pane)) });
  // Only shell tabs and dock terminals: an agent tab's pane is the tab's to close.
  const closed = state.panes.filter((pane) => known.has(pane.id) && (!pane.hidden || pane.docked) && !pane.owned
    && !isAgentPane(pane.id) && !listed.has(pane.id) && !spawning.has(pane.id));
  for (const pane of closed) forgetPane(pane.id);
  set({ agents: Object.fromEntries(agents.flatMap(({ paneId, harness }) => (harness ? [[paneId, harness]] : []))) });
}

/** An agent came to the front of a pane's terminal, or the one that was there left. */
function notePaneAgent({ paneId, harness }: PaneAgent) {
  if ((state.agents[paneId] ?? null) === harness) return;
  const agents = { ...state.agents };
  if (harness) agents[paneId] = harness;
  else delete agents[paneId];
  set({ agents });
}

/**
 * A shell became an agent's tab (#437): an agent was started in it, and the
 * session now lists it as that tab. A window that had the shell selected has
 * the tab selected; the shell is no longer one of the session's shells.
 */
export function followShellToTab(sessionId: string, paneId: string, tabId: string) {
  const selected = state.selected[sessionId];
  const wasSelected = selected?.kind === "terminal" && selected.id === paneId;
  const wasActive = state.active[sessionId] === paneId;
  if (!wasSelected && !wasActive) return;
  const shells = state.panes.filter((pane) => pane.sessionId === sessionId && !pane.hidden && pane.id !== paneId);
  set({
    selected: wasSelected ? { ...state.selected, [sessionId]: { kind: "agent", id: tabId } } : state.selected,
    active: wasActive ? { ...state.active, [sessionId]: shells.at(-1)?.id ?? "" } : state.active,
  });
}

/** Settles once the shells that were already open are listed, or after a moment if the backend does not answer. */
let shellsListed: Promise<void> = Promise.resolve();
const SHELL_LIST_WAIT_MS = 1500;
function shellsKnown(): Promise<void> {
  return Promise.race([shellsListed, new Promise<void>((resolve) => setTimeout(resolve, SHELL_LIST_WAIT_MS))]);
}

/** The number a session's next shell tab takes: one past the highest "Terminal N" it has in any window. */
function nextTerminalNumber(sessionId: string): number {
  const named = state.panes
    .filter((pane) => pane.sessionId === sessionId && !pane.hidden)
    .map((pane) => Number(/^Terminal (\d+)$/.exec(pane.title)?.[1] ?? 0));
  return Math.max(terminalNumbers.get(sessionId) ?? 0, ...named) + 1;
}

/**
 * Put a terminal of a session on screen. The center of a session is its
 * chats, so its shells are tabs of the right panel; a remote session's own
 * are in the panel's dock.
 */
function revealTerminal(sessionId: string, id: string) {
  // A cloud workspace's page draws its own terminals: only its sessions have the panel.
  if (!isLocalKey(sessionId) && !isMachineKey(sessionId) && !parseCloudWorkspaceKey(sessionId)?.sessionId) return;
  if (isLocalKey(sessionId) || state.panes.some((pane) => pane.id === id)) showPanelTerminal(id);
  else showPanelDock();
}

let counter = 0;
/**
 * This page's own mark in the ids it makes. Two windows open shells for the
 * same session, each counting from one: without it, two opened in the same
 * millisecond would be given one id, and the second would be taken for the first.
 */
const windowMark = Math.random().toString(36).slice(2, 6);
const terminalNumbers = new Map<string, number>();
export async function openTerminal(sessionId: string, cwd: string, cols = 100, rows = 24, opts: OpenTerminalOptions = {}): Promise<TerminalPane> {
  await subscribeTerminals();
  counter++;
  const id = opts.id ?? `${sessionId}:${Date.now().toString(36)}${counter}${windowMark}`;
  if (state.panes.some((p) => p.id === id)) await closeTerminal(id);
  const hidden = opts.hidden || opts.docked;
  const number = nextTerminalNumber(sessionId);
  if (!hidden && !opts.title) terminalNumbers.set(sessionId, number);
  const pane: TerminalPane = {
    id,
    sessionId,
    title: opts.title ?? `Terminal ${number}`,
    created: new Date().toISOString(),
    exited: false,
    exitCode: null,
    hidden,
    docked: opts.docked,
  };
  set({
    panes: [...state.panes, pane],
    active: hidden ? state.active : { ...state.active, [sessionId]: id },
    selected: hidden ? state.selected : { ...state.selected, [sessionId]: { kind: "terminal", id } },
  });
  if (!hidden) revealTerminal(sessionId, id);
  spawning.add(id);
  try {
    // A shell tab or dock terminal is named for every window; an agent tab's own pane is not a tab.
    await pty.spawn(id, cwd, cols, rows, opts.command, opts.hidden ? undefined : pane.title);
  } catch (e) {
    const rest = state.panes.filter((p) => p.id !== id);
    const fallback = rest.filter((p) => p.sessionId === sessionId && !p.hidden).at(-1);
    const selected = { ...state.selected };
    if (selected[sessionId]?.kind === "terminal" && selected[sessionId]?.id === id) {
      if (fallback) selected[sessionId] = { kind: "terminal", id: fallback.id };
      else delete selected[sessionId];
    }
    set({
      panes: rest,
      active: state.active[sessionId] === id ? { ...state.active, [sessionId]: fallback?.id ?? "" } : state.active,
      selected,
    });
    throw e;
  } finally {
    spawning.delete(id);
  }
  return pane;
}

export async function closeTerminal(id: string) {
  if (!state.panes.some((p) => p.id === id)) return;
  await pty.kill(id).catch(() => {});
  forgetPane(id);
}

/** Drop a pane from this window: its tab, its selection and its xterm. Its process is not touched. */
function forgetPane(id: string) {
  const pane = state.panes.find((p) => p.id === id);
  if (!pane) return;
  if (pane.hidden) {
    set({ panes: state.panes.filter((p) => p.id !== id) });
    disposeInstance(id);
    return;
  }
  const visibleBefore = state.panes.filter((p) => p.sessionId === pane.sessionId && !p.hidden);
  const closedIndex = visibleBefore.findIndex((p) => p.id === id);
  const rest = state.panes.filter((p) => p.id !== id);
  const siblings = rest.filter((p) => p.sessionId === pane.sessionId && !p.hidden);
  const nextTerminal = siblings[Math.min(Math.max(closedIndex, 0), siblings.length - 1)];
  const selected = { ...state.selected };
  if (selected[pane.sessionId]?.kind === "terminal" && selected[pane.sessionId]?.id === id) {
    if (nextTerminal) selected[pane.sessionId] = { kind: "terminal", id: nextTerminal.id };
    else delete selected[pane.sessionId];
  }
  set({
    panes: rest,
    active: { ...state.active, [pane.sessionId]: nextTerminal?.id ?? "" },
    selected,
  });
  disposeInstance(id);
}

/**
 * The sessions are gone (deleted, or their workspace was): close every
 * terminal they had, shells and agent panes alike. Nothing else would: a
 * session that is no longer listed has no tab strip to close them from.
 */
export function dropSessionTerminals(sessionIds: readonly string[]) {
  const gone = new Set(sessionIds);
  const doomed = state.panes.filter((pane) => gone.has(pane.sessionId));
  for (const id of gone) terminalNumbers.delete(id);
  const remembered = (record: Record<string, unknown>) => Object.keys(record).some((id) => gone.has(id));
  if (!doomed.length && !remembered(state.active) && !remembered(state.selected)) return;
  const without = <T,>(record: Record<string, T>) => Object.fromEntries(Object.entries(record).filter(([id]) => !gone.has(id)));
  const doomedIds = new Set(doomed.map((pane) => pane.id));
  set({
    panes: state.panes.filter((pane) => !gone.has(pane.sessionId)),
    active: without(state.active),
    selected: without(state.selected),
    agents: Object.fromEntries(Object.entries(state.agents).filter(([id]) => !doomedIds.has(id))),
  });
  for (const pane of doomed) {
    void pty.kill(pane.id).catch(() => {});
    disposeInstance(pane.id);
  }
}

/** The pane an agent tab's CLI runs in. */
export function agentPaneId(tabId: string): string {
  return `tab:${tabId}`;
}

export function isAgentPane(id: string): boolean {
  return id.startsWith("tab:");
}

/**
 * A shell in the right panel's terminal dock. Its id names its session like
 * any shell's, so the backend closes it with the session, and marks it as the
 * dock's as its initial placement. A move keeps this id and overrides that mark.
 */
export function isDockPane(id: string): boolean {
  const [, rest] = id.split(":", 2);
  return !isAgentPane(id) && !!rest?.startsWith("dock-");
}

/** A session's dock terminals, in the order they were opened. */
export function dockPanes(sessionId: string, panes: readonly TerminalPane[] = state.panes): TerminalPane[] {
  return panes.filter((pane) => pane.sessionId === sessionId && pane.docked);
}

/** Open another terminal in a session's right-panel dock. */
export async function openDockTerminal(sessionId: string, cwd: string, cols = 80, rows = 12): Promise<TerminalPane> {
  const numbers = dockPanes(sessionId).map((pane) => Number(/^Terminal (\d+)$/.exec(pane.title)?.[1] ?? 0));
  const title = `Terminal ${Math.max(0, ...numbers) + 1}`;
  counter++;
  const id = `${sessionId}:dock-${Date.now().toString(36)}${counter}${windowMark}`;
  return openTerminal(sessionId, cwd, cols, rows, { id, title, docked: true });
}

/** Move the same shell and cached xterm; only its view's parent changes. */
export async function moveTerminal(id: string, docked: boolean) {
  const pane = state.panes.find((pane) => pane.id === id);
  if (!pane || pane.owned || (pane.hidden && !pane.docked) || isAgentPane(id)) throw new Error("Only shell terminals can be moved.");
  const shell = await pty.setDocked(id, docked);
  // It may have closed while the request was in flight; never resurrect it.
  if (!state.panes.some((pane) => pane.id === id)) return;
  adoptShell(shell);
  const selected = { ...state.selected };
  if (docked) {
    if (selected[pane.sessionId]?.kind === "terminal" && selected[pane.sessionId].id === id) delete selected[pane.sessionId];
  } else {
    selected[pane.sessionId] = { kind: "terminal", id };
  }
  set({ selected, active: { ...state.active, [pane.sessionId]: id } });
  if (!docked) revealTerminal(pane.sessionId, id);
}

/**
 * The agent tabs are gone (closed here, or removed by the backend): let go of
 * their panes and xterms. The backend stops the CLI when it removes a tab, but
 * nothing told this window, so every closed tab kept its terminal and its
 * scrollback until its session was deleted.
 */
export function dropTabTerminals(tabIds: readonly string[]) {
  const gone = new Set(tabIds.map(agentPaneId));
  if (state.panes.some((pane) => gone.has(pane.id))) set({ panes: state.panes.filter((pane) => !gone.has(pane.id)) });
  for (const id of gone) disposeInstance(id);
}

/** Close a session's shells and leave its agent panes: its checkout was removed, so a shell there has nowhere to be. */
export async function closeSessionShells(sessionId: string) {
  for (const pane of state.panes.filter((item) => item.sessionId === sessionId && !item.hidden)) await closeTerminal(pane.id);
}

export function setActiveTerminal(sessionId: string, id: string) {
  const pane = state.panes.find((item) => item.id === id && item.sessionId === sessionId && !item.hidden);
  if (!pane) return;
  set({
    active: { ...state.active, [sessionId]: id },
    selected: { ...state.selected, [sessionId]: { kind: "terminal", id } },
  });
  revealTerminal(sessionId, id);
}

/**
 * Select a tab of a session by kind and id, with no pane lookup: a cloud
 * session's terminals live in the cloud terminal store, not in `panes`.
 */
export function selectSessionTab(sessionId: string, tab: SelectedSessionTab) {
  set({ selected: { ...state.selected, [sessionId]: tab } });
  if (tab.kind === "terminal") revealTerminal(sessionId, tab.id);
}

export function clearSelectedReview(sessionId: string, id: string) {
  if (state.selected[sessionId]?.kind !== "review" || state.selected[sessionId].id !== id) return;
  const selected = { ...state.selected };
  delete selected[sessionId];
  set({ selected });
}

/** Forget the tab asked for in every session whose id starts with `prefix` (a cloud workspace whose content is gone for this person). */
export function clearSessionTabsUnder(prefix: string) {
  const stale = Object.keys(state.selected).filter((sessionId) => sessionId.startsWith(prefix));
  if (!stale.length) return;
  const selected = { ...state.selected };
  for (const sessionId of stale) delete selected[sessionId];
  set({ selected });
}

export function setSelectedAgent(sessionId: string, id: string) {
  set({ selected: { ...state.selected, [sessionId]: { kind: "agent", id } } });
}

/** A browser page is a peer tab too; the page itself lives in the browser store. */
export function setSelectedBrowser(sessionId: string, id: string) {
  set({ selected: { ...state.selected, [sessionId]: { kind: "browser", id } } });
}

/** Drop a browser selection whose page is gone so the session falls back cleanly. */
export function clearSelectedBrowser(sessionId: string, id: string) {
  const current = state.selected[sessionId];
  if (current?.kind !== "browser" || current.id !== id) return;
  const selected = { ...state.selected };
  delete selected[sessionId];
  set({ selected });
}

/**
 * Take over a pane the backend opened — an agent tab's own CLI. The pane may
 * already have produced output before this window heard about it; the view
 * gets that from the backend's scrollback when it attaches.
 */
export async function adoptPane(pane: Omit<TerminalPane, "created" | "exited" | "exitCode">, isCurrent: () => boolean = () => true) {
  await subscribeTerminals();
  if (!isCurrent()) return;
  const live = { ...pane, created: new Date().toISOString(), exited: false, exitCode: null };
  // The same pane can be adopted twice: a tab whose CLI is replaced in place
  // keeps its pane, so the exit the old process reported is stale news.
  const existing = state.panes.some((p) => p.id === pane.id);
  set({
    panes: existing
      ? state.panes.map((p) => (p.id === pane.id ? { ...p, ...live, created: p.created } : p))
      : [...state.panes, live],
  });
}

const terminalActivations = new Map<string, Promise<TerminalPane>>();

/** ⌘J and the header action select the latest shell, creating one when absent. */
export function activateLatestTerminal(sessionId: string, cwd: string): Promise<TerminalPane> {
  const panes = state.panes.filter((p) => p.sessionId === sessionId && !p.hidden);
  const latest = panes.find((p) => p.id === state.active[sessionId]) ?? panes[panes.length - 1];
  if (latest) {
    setActiveTerminal(sessionId, latest.id);
    return Promise.resolve(latest);
  }
  const pending = terminalActivations.get(sessionId);
  if (pending) return pending;
  // A shell another window opened for this session is listed once this window
  // has subscribed; opening a second one beside it would be a surprise.
  const request = subscribeTerminals()
    .then(shellsKnown)
    .then(() => {
      const listed = state.panes.filter((p) => p.sessionId === sessionId && !p.hidden);
      const existing = listed[listed.length - 1];
      if (!existing) return openTerminal(sessionId, cwd);
      setActiveTerminal(sessionId, existing.id);
      return existing;
    })
    .finally(() => terminalActivations.delete(sessionId));
  terminalActivations.set(sessionId, request);
  return request;
}

export function renameTerminal(id: string, title: string) {
  set({ panes: state.panes.map((p) => (p.id === id ? { ...p, title } : p)) });
  // For the other window too.
  void pty.rename(id, title).catch(() => {});
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
