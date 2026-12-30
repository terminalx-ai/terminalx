import { goesOnByItself, tabTurnFailed } from "@terminalx/portable/goesOn";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { closeEditor, getEditors, isReviewEditor, isTabEditor, setActiveEditor, setLastFocused, useEditors, type AttachmentEditorEntry, type FileEditorEntry, type ReviewEditorEntry, type TabEditorEntry } from "@/lib/editors";
import { activateBrowserPage, closeBrowserPage, getBrowserState, isPanelBrowserPage, pagesFor, useBrowser } from "@/lib/browser";
import { lastRunning, offerCloseUndo } from "@/lib/closeUndo";
import type { BrowserPage, TabLayout, TabState } from "@/lib/api";
import { getPrefs, usePrefs } from "@/lib/prefs";
import { getSessionStore, openWelcome, removeTab, selectSession, setActiveTab, useSessionStore } from "@/lib/sessions";
import * as swarmCommand from "@/lib/swarmCommand";
import { followedSelection, isSwarmWorkerTab, isTerminalTab, tabLabel, tabPaneId, type SwarmTabFilterContext } from "@/lib/tabFront";
import { closeTerminal, getTerminalState, setActiveTerminal, useTerminals, type SelectedSessionTab, type TerminalPane } from "@/lib/terminal";
import { NO_LAYOUT, panesOf, selectPaneTab, branchSessionsAsTabs, followedLayout, getTabState, layoutOf, rememberClosed, saveTabLayout, settleLayout, sortByLayout, tabKey, useTabState, workspaceKey, workspaceSessions } from "@/lib/tabLayouts";
import type { SessionEntry, TabEntry, TabStatus, Workspace } from "@/types/session";
import { isLocalKey } from "@/types/target";
import type { CloudTerminal } from "@/lib/cloudTerminals";

interface PeerBase {
  id: string;
  created: string;
  /** What a tab layout names the tab by (`tabKey`). */
  key: string;
  /** Kept at the left of its workspace's row. */
  pinned: boolean;
}

/**
 * One tab of a workspace. An agent tab and a shell belong to a session; a
 * browser page belongs to the workspace, and is shown in whichever of its
 * sessions is open.
 *
 * A tab follows what runs in its terminal (#437). `agent` is a tab the
 * session lists, the same tab throughout: an agent's while one runs in it,
 * and a terminal while none does (`isShellPeer`). `terminal` is a shell that
 * no agent with a chat was ever started in. `paneAgent` is the agent in
 * front of the tab's terminal right now, by harness id, and `pane` an agent
 * tab's terminal when this window has it.
 *
 * `review` is a centre tab an editor fills: a diff, a pull request, a
 * conflict, an attachment, or a file the session opened (PRO-402). A file
 * tab carries the file as `file`, which is what its panel draws; `editor`
 * is how the tab lists read it (`fileTabEntry`).
 */
export type PeerTab =
  | (PeerBase & { kind: "agent"; sessionId: string; tab: TabEntry; pane: TerminalPane | null; paneAgent: string | null })
  | (PeerBase & { kind: "terminal"; sessionId: string; pane: TerminalPane; paneAgent: string | null })
  | (PeerBase & { kind: "browser"; sessionId: null; page: BrowserPage })
  | (PeerBase & { kind: "review"; sessionId: string; editor: ReviewEditorEntry; file?: FileEditorEntry });

/**
 * A session's file tab as the tab lists read a centre tab. The sidebar's row
 * and the strip draw a file by its type's icon, its name and its unsaved
 * dot, which is how they draw an attached file: this is the file under that
 * reading, and never what its panel is given to draw.
 */
export function fileTabEntry(file: FileEditorEntry): AttachmentEditorEntry {
  const { kind, attachment: _attachment, ...rest } = file;
  return { ...rest, kind: "attachment", media: kind, attachment: { path: `${file.root}/${file.rel}` } };
}

export { isSwarmWorkerTab };

const EMPTY_WORKER_TAB_IDS: ReadonlySet<string> = new Set<string>();
const EMPTY_SWARM_TAB_FILTER: SwarmTabFilterContext = {
  hasSwarm: false,
  workerTabIds: EMPTY_WORKER_TAB_IDS,
  coordinatorTabIds: EMPTY_WORKER_TAB_IDS,
};
const noopSwarmSubscribe = () => () => {};

/**
 * Swarm tab-strip filter context resolved for `sessionId` from persisted swarm
 * snapshots, hiding both `members[].tabId` workers and orphaned pre-0.2.52
 * `@handle` worker tabs while keeping coordinator and user tabs visible.
 */
export function useSessionSwarmTabFilter(
  sessionId: string | undefined,
  tabs: readonly { id: string }[] = [],
): SwarmTabFilterContext {
  const localSessionId = sessionId && isLocalKey(sessionId) ? sessionId : undefined;
  const canQuerySwarms =
    Boolean(localSessionId) &&
    typeof swarmCommand.subscribeSessionSwarms === "function" &&
    typeof swarmCommand.getSessionSwarmInfo === "function" &&
    typeof swarmCommand.refreshSessionSwarms === "function";

  const tabIdsKey = localSessionId && tabs.length > 1 ? tabs.map((t) => t.id).join("\0") : "";

  const info = useSyncExternalStore(
    canQuerySwarms ? swarmCommand.subscribeSessionSwarms : noopSwarmSubscribe,
    () => (canQuerySwarms && localSessionId ? swarmCommand.getSessionSwarmInfo(localSessionId) : null),
    () => null,
  );

  useEffect(() => {
    if (!canQuerySwarms || !localSessionId || !tabIdsKey) return;
    void swarmCommand.refreshSessionSwarms(localSessionId, tabIdsKey.split("\0"));
  }, [canQuerySwarms, localSessionId, tabIdsKey]);

  return useMemo(() => {
    if (!info) return EMPTY_SWARM_TAB_FILTER;
    return {
      hasSwarm: info.swarmId !== null,
      workerTabIds: info.workerTabIds,
      coordinatorTabIds: info.coordinatorTabIds,
    };
  }, [info]);
}

/**
 * Non-coordinator swarm worker `tabId`s resolved for `sessionId` from persisted swarm
 * snapshots.
 */
export function useSessionSwarmWorkerTabIds(
  sessionId: string | undefined,
  tabs: readonly { id: string }[] = [],
): ReadonlySet<string> {
  return useSessionSwarmTabFilter(sessionId, tabs).workerTabIds ?? EMPTY_WORKER_TAB_IDS;
}

/**
 * Filter background swarm worker tabs out of the visible session tab strip while keeping
 * all non-worker tabs, the worker tab that is selected, and every worker tab the reader
 * pinned (as "Open tab" in the Swarm panel's Members list does), so one opened there
 * stays in the strip after the reader switches to another tab.
 */
export function visibleSessionStripTabs(
  tabs: readonly PeerTab[],
  selectedKey: string | null,
  swarmFilter?: ReadonlySet<string> | SwarmTabFilterContext | null,
): PeerTab[] {
  return tabs.filter((tab) => {
    if (tab.kind !== "agent") return true;
    if (!isSwarmWorkerTab(tab.tab, swarmFilter)) return true;
    return tab.pinned || tab.key === selectedKey;
  });
}

/** The editor a review tab's panel draws: the file itself for a file tab. */
export function peerEditor(tab: Extract<PeerTab, { kind: "review" }>): TabEditorEntry {
  return tab.file ?? tab.editor;
}

/**
 * Every tab of a workspace in one row: the agent tabs and shells of the
 * sessions open in it and its browser pages, in the order its layout gives
 * (the order they were opened in until the reader moves one). The title bar
 * strip, the sidebar, the tab shortcuts and the bulk closes all list tabs
 * from this, so they cannot disagree, and a tab of another workspace is
 * never in it: only `sessions` are read.
 *
 * A shell an agent was started in is that agent's tab from then on (#437),
 * listed once, where the shell stood: the session's own entry for it carries
 * the time the shell was opened, and `layout` is read as saying of the tab
 * what it said of the shell. `agents` is the agent in front of each pane.
 */
export function workspaceTabs(
  sessions: readonly SessionEntry[],
  panes: readonly TerminalPane[],
  pages: readonly BrowserPage[] = [],
  saved: TabLayout = NO_LAYOUT,
  agents: Readonly<Record<string, string>> = {},
  reviews: readonly TabEditorEntry[] = [],
): PeerTab[] {
  const layout = followedLayout(saved, sessions);
  const ids = new Set(sessions.map((session) => session.id));
  const taken = new Set(sessions.flatMap((session) => session.tabs.map((tab) => tab.pane).filter(Boolean)));
  const pinned = new Set(layout.pinned);
  const peer = <T extends { kind: PeerTab["kind"]; id: string }>(tab: T) => {
    const key = tabKey(tab.kind, tab.id);
    return { ...tab, key, pinned: pinned.has(key) };
  };
  const tabs: PeerTab[] = [
    ...sessions.flatMap((session) =>
      session.tabs.map((tab): PeerTab => {
        const paneId = tabPaneId(tab);
        return peer({ kind: "agent", id: tab.id, created: tab.created, sessionId: session.id, tab, pane: panes.find((pane) => pane.id === paneId) ?? null, paneAgent: agents[paneId] ?? null });
      }),
    ),
    ...panes
      .filter((pane) => ids.has(pane.sessionId) && !pane.hidden && !taken.has(pane.id))
      .map((pane): PeerTab => peer({ kind: "terminal", id: pane.id, created: pane.created, sessionId: pane.sessionId, pane, paneAgent: agents[pane.id] ?? null })),
    ...reviews.filter((entry) => ids.has(entry.sessionId)).map((editor): PeerTab => isReviewEditor(editor)
      ? peer({ kind: "review", id: editor.id, sessionId: editor.sessionId, editor, created: editor.created ?? "9999" })
      : peer({ kind: "review", id: editor.id, sessionId: editor.sessionId, editor: fileTabEntry(editor), file: editor, created: editor.created ?? "9999" })),
    ...pages.map((page): PeerTab => peer({ kind: "browser", id: page.id, created: page.created, sessionId: null, page })),
  ];
  return sortByLayout(tabs, layout);
}

/**
 * How a row whose tabs are another computer's is driven (#1325): a cloud
 * session's agent tabs and terminals are its runtime's, shared by everyone in
 * the workspace, so showing one selects it in the session and closing one
 * closes it on the runtime. Only the row's layout (order, pins, titles, the
 * split into panes) is this computer's, kept per viewer under `workspace`.
 */
export interface RemoteTabs {
  /** Put a tab on screen in the open session. */
  open(tab: PeerTab): void;
  /** Close a tab on the runtime, for everyone in the workspace. */
  close(tab: PeerTab): Promise<void>;
  /** The whole row as it stands now: a pane's strip holds only that pane's tabs. */
  current(): TabRow;
  /** Switches an agent tab between chat and terminal view, when its runtime serves the agent's terminal; else null. */
  terminalView(tab: TabEntry): (() => void) | null;
}

/** A workspace's row of tabs, and the session of it that is open. */
export interface TabRow {
  /** The open session: where a browser page is shown, and whose workspace this is. */
  session: SessionEntry;
  /** The sessions whose tabs are in the row. */
  sessions: SessionEntry[];
  workspace: string;
  /** The workspace's layout, saying of a tab what it said of the shell the tab was (`followedLayout`). */
  layout: TabLayout;
  tabs: PeerTab[];
  /** Set for a remote session's row: its tabs are opened and closed through the runtime, never this computer's stores. */
  remote?: RemoteTabs;
}

/**
 * `shared`: the row holds every session of the workspace (the reader keeps a
 * branch's sessions as tabs); otherwise only the open session's own tabs,
 * and the sidebar lists the others.
 */
function rowOf(session: SessionEntry, all: readonly SessionEntry[], chatsPath: string | null, workspaces: Record<string, Workspace[]>, shared: boolean, saved: TabState, panes: readonly TerminalPane[], agents: Readonly<Record<string, string>>, pages: BrowserPage[], reviews: readonly TabEditorEntry[]): TabRow {
  const workspace = workspaceKey(session, chatsPath);
  const sessions = shared ? workspaceSessions(all, session, chatsPath, workspaces) : [session];
  const layout = followedLayout(layoutOf(saved, workspace), sessions);
  const stripPages = pagesFor(pages, session.cwd).filter((page) => !isPanelBrowserPage(page.id));
  return { session, sessions, workspace, layout, tabs: workspaceTabs(sessions, panes, stripPages, layout, agents, reviews) };
}

/**
 * Where this computer keeps the layout of a remote session's row: per viewer,
 * by the session's key (`cloud:<org>:<workspace>:<session>`), never on the
 * runtime. Distinct from every local workspace key (a path, `quick:`, `chat:`).
 */
export function remoteLayoutKey(sessionKey: string): string {
  return `remote:${sessionKey}`;
}

/** When a runtime terminal was opened, as tabs are sorted: the time it was opened, else after every tab that has one, by number. */
function terminalCreated(terminal: Pick<CloudTerminal, "createdAt" | "number">): string {
  return terminal.createdAt ? new Date(terminal.createdAt).toISOString() : `9999-${String(terminal.number).padStart(8, "0")}`;
}

/**
 * A remote session's tabs in one row (#1325): its agent tabs and the shells
 * its runtime opened for it, in the order this viewer's layout gives. An
 * agent tab's own terminal is its terminal view, and a script's run is the
 * machine dock's, so neither is a tab of the row.
 */
export function remoteTabs(
  session: SessionEntry,
  terminals: readonly CloudTerminal[],
  layout: TabLayout,
  localPanes: readonly TerminalPane[] = [],
): PeerTab[] {
  const pinned = new Set(layout.pinned);
  const peer = <T extends { kind: PeerTab["kind"]; id: string }>(tab: T) => {
    const key = tabKey(tab.kind, tab.id);
    return { ...tab, key, pinned: pinned.has(key) };
  };
  const tabs: PeerTab[] = [
    ...session.tabs.map((tab): PeerTab => peer({ kind: "agent", id: tab.id, created: tab.created, sessionId: session.id, tab, pane: null, paneAgent: null })),
    ...terminals
      .filter((terminal) => !terminal.tabId && !terminal.run)
      .map((terminal): PeerTab => {
        const created = terminalCreated(terminal);
        const pane: TerminalPane = { id: terminal.id, sessionId: session.id, title: terminal.title, created, exited: terminal.exited || !!terminal.gone, exitCode: terminal.exitCode };
        return peer({ kind: "terminal", id: terminal.id, created, sessionId: session.id, pane, paneAgent: null });
      }),
    ...localPanes
      .filter((pane) => !pane.hidden)
      .map((pane): PeerTab => peer({ kind: "terminal", id: pane.id, created: pane.created, sessionId: session.id, pane, paneAgent: null })),
  ];
  return sortByLayout(tabs, layout);
}

/** A remote session's row, from this viewer's saved layouts. */
export function remoteRow(
  session: SessionEntry,
  terminals: readonly CloudTerminal[],
  saved: TabState,
  remote: RemoteTabs,
  localPanes: readonly TerminalPane[] = [],
): TabRow {
  const workspace = remoteLayoutKey(session.id);
  const layout = layoutOf(saved, workspace);
  return { session, sessions: [session], workspace, layout, tabs: remoteTabs(session, terminals, layout, localPanes), remote };
}

/** Show a tab of `row`: through its runtime for a remote row, else as `openPeer` does. */
export function openRowTab(row: TabRow, tab: PeerTab) {
  if (!row.remote) return openPeer(row.session.id, tab);
  const whole = row.remote.current();
  if (whole.layout.panes?.length) saveTabLayout(whole.workspace, selectPaneTab(whole.layout, whole.tabs.map((peer) => peer.key), tab.key));
  row.remote.open(tab);
}

/** A session's workspace row as the stores have it now, outside React. */
export function workspaceRow(session: SessionEntry): TabRow {
  const { panes, agents } = getTerminalState();
  const { sessions, chatsPath, workspaces } = getSessionStore();
  return rowOf(session, sessions, chatsPath, workspaces, branchSessionsAsTabs(getPrefs()), getTabState(), panes, agents, getBrowserState().pages, getEditors().editors.filter(isTabEditor));
}

/** A session's workspace row, kept up to date: what the strip, the tab shortcuts and the tab menus all act on. */
export function useTabRow(session: SessionEntry): TabRow {
  const { sessions, chatsPath, workspaces } = useSessionStore();
  const { panes, agents } = useTerminals();
  // The store's state, not its list of pages: a new state is what says the pages changed.
  const browser = useBrowser();
  const editors = useEditors();
  const saved = useTabState();
  const shared = branchSessionsAsTabs(usePrefs());
  return useMemo(() => rowOf(session, sessions, chatsPath, workspaces, shared, saved, panes, agents, browser.pages, editors.editors.filter(isTabEditor)), [editors, session, sessions, chatsPath, workspaces, shared, panes, agents, browser, saved]);
}

/** The focused pane's row, for tab navigation and bulk actions. */
export function paneRow(row: TabRow, key?: string | null): TabRow {
  if (!row.layout.panes?.length) return row;
  const panes = panesOf(row.layout, row.tabs.map((tab) => tab.key));
  const pane = panes.find((pane) => key ? pane.tabs.includes(key) : pane.id === row.layout.focusedPane) ?? panes[0];
  return { ...row, tabs: row.tabs.filter((tab) => pane.tabs.includes(tab.key)) };
}

/** One session's tabs, in the order its workspace's layout gives them. */
export function peerOrder(session: SessionEntry, panes: readonly TerminalPane[], pages: readonly BrowserPage[] = [], layout: TabLayout = NO_LAYOUT, agents: Readonly<Record<string, string>> = {}): PeerTab[] {
  return workspaceTabs([session], panes, pages, layout, agents);
}

export function selectedPeer(session: SessionEntry, tabs: PeerTab[], asked?: SelectedSessionTab): PeerTab | undefined {
  const requested = followedSelection(session, asked);
  return tabs.find((tab) => tab.kind === requested?.kind && tab.id === requested.id)
    ?? tabs.find((tab) => tab.kind === "agent" && tab.id === session.activeTab)
    ?? tabs.find((tab) => tab.kind === "agent")
    ?? tabs[0];
}

export { tabNodeId, tabPanelId } from "@/lib/sessionTabIds";

export function activatePeer(sessionId: string, tab: SelectedSessionTab) {
  setLastFocused(tab.kind === "review" ? "editor" : "chat");
  if (tab.kind === "review") setActiveEditor(sessionId, tab.id);
  else if (tab.kind === "agent") void setActiveTab(sessionId, tab.id);
  else if (tab.kind === "browser") void activateBrowserPage(sessionId, tab.id);
  else setActiveTerminal(sessionId, tab.id);
}

/** The session a tab is shown in: its own, or the open one (`sessionId`) for a workspace's browser page. */
export function sessionOfPeer(sessionId: string, tab: PeerTab): string {
  return tab.sessionId ?? sessionId;
}

/**
 * Show a tab of the workspace, from the session `sessionId` that is open.
 * Selecting a tab selects its session too, so the breadcrumb, the right
 * panel and the session's actions always describe the tab on screen.
 */
export function openPeer(sessionId: string, tab: PeerTab) {
  const session = getSessionStore().sessions.find((candidate) => candidate.id === sessionId);
  if (session) {
    const row = workspaceRow(session);
    if (row.layout.panes?.length) saveTabLayout(row.workspace, selectPaneTab(row.layout, row.tabs.map((peer) => peer.key), tab.key));
  }
  const target = sessionOfPeer(sessionId, tab);
  if (getSessionStore().selectedSessionId !== target) selectSession(target);
  activatePeer(target, tab);
}

/** Stop a tab and take it out of its session. An agent tab's conversation stays and can be reopened. */
export async function endPeer(sessionId: string, tab: PeerTab) {
  if (tab.kind === "agent") await removeTab(tab.sessionId, tab.id);
  else if (tab.kind === "browser") await closeBrowserPage(sessionId, tab.id);
  else if (tab.kind === "review") await closeEditor(tab.id);
  else await closeTerminal(tab.id);
}

/**
 * What closing these tabs leaves behind for "Reopen closed tab" (where each
 * stood in its workspace's row, and a page's address), and their traces
 * taken out of the layout. `sessionId` is a session of that workspace.
 */
export function noteClosed(sessionId: string, closing: readonly PeerTab[], original?: TabRow) {
  const session = getSessionStore().sessions.find((candidate) => candidate.id === sessionId);
  if (!session || !closing.length) return;
  const { workspace, layout, tabs } = original ?? workspaceRow(session);
  const gone = new Set(closing.map((tab) => tab.key));
  const at = Date.now();
  closing.forEach((tab, order) => {
    // A shell's process ends with its tab: there is nothing of it to bring back.
    if (tab.kind === "terminal") return;
    rememberClosed({
      workspace,
      key: tab.key,
      // Closed together, the later one in the row is reopened first.
      at: at + order,
      index: Math.max(0, tabs.findIndex((candidate) => candidate.key === tab.key)),
      pinned: layout.pinned.includes(tab.key),
      muted: layout.muted.includes(tab.key),
      title: layout.titles[tab.key],
      review: tab.kind === "review" ? { ...peerEditor(tab), dirty: false, jump: undefined } : undefined,
      page: tab.kind === "browser" ? { url: tab.page.url, cwd: session.cwd } : undefined,
    });
  });
  const mentions = (key: string) => layout.order.includes(key) || layout.pinned.includes(key) || layout.muted.includes(key) || key in layout.titles || !!layout.panes?.some((pane) => pane.tabs.includes(key));
  if (![...gone].some(mentions)) return;
  saveTabLayout(workspace, settleLayout(layout, tabs.filter((tab) => !gone.has(tab.key)).map((tab) => tab.key), (key) => gone.has(key)));
}

/** The agent tabs among `tabs`, with their sessions. */
export function agentTabsOf(tabs: readonly PeerTab[]): { sessionId: string; tab: TabEntry }[] {
  return tabs.flatMap((tab) => (tab.kind === "agent" ? [{ sessionId: tab.sessionId, tab: tab.tab }] : []));
}

/** What closing these agent tabs would offer Undo for: the ones that stop the last agent their session has running. */
export function offersUndo(agents: readonly { sessionId: string; tab: TabEntry }[]): Map<string, TabEntry[]> {
  return agents.length ? lastRunning(getSessionStore().sessions, agents) : new Map();
}

/** Offer Undo for what closed: a tab still in its session (its close failed) has nothing to undo. */
export function offerUndoFor(undo: Map<string, TabEntry[]>) {
  for (const [sessionId, tabs] of undo) {
    const open = new Set(getSessionStore().sessions.find((session) => session.id === sessionId)?.tabs.map((tab) => tab.id) ?? []);
    const closed = tabs.filter((tab) => !open.has(tab.id));
    if (closed.length) offerCloseUndo(sessionId, closed);
  }
}

/**
 * Close one tab of `tabs`, the row it is listed in, from the session
 * `sessionId` that row belongs to (the open session, for a workspace's row).
 * When it was the tab on screen (`selected`), its neighbour takes its place:
 * before the tab goes, so the view never falls back to a tab nobody chose.
 */
export async function closePeer(sessionId: string, tab: PeerTab, tabs: PeerTab[], selected?: SelectedSessionTab | null) {
  const index = tabs.findIndex((candidate) => candidate.kind === tab.kind && candidate.id === tab.id);
  const remaining = tabs.filter((_, i) => i !== index);
  const session = getSessionStore().sessions.find((candidate) => candidate.id === sessionId);
  const survivors = remaining.length ? remaining : session ? workspaceRow(session).tabs.filter((candidate) => candidate.key !== tab.key) : [];
  const next = survivors[Math.min(Math.max(index, 0), survivors.length - 1)];
  // Read before it closes: whether this stops the last agent its session has running.
  const undo = offersUndo(agentTabsOf([tab]));
  const original = session ? workspaceRow(session) : undefined;
  // A cancelled dirty review close must not move the selection or add an undo entry.
  if (tab.kind === "review" && !(await closeEditor(tab.id))) return;
  noteClosed(sessionId, [tab], original);
  if (selected?.kind === tab.kind && selected.id === tab.id && next) {
    const target = sessionOfPeer(sessionId, next);
    // The neighbour may be another session's tab: the view follows it there, but only when this session is the one on screen.
    if (target !== sessionId && getSessionStore().selectedSessionId === sessionId) selectSession(target);
    activatePeer(target, next);
  }
  if (tab.kind !== "review") await endPeer(sessionId, tab);
  const owner = getSessionStore().sessions.find((candidate) => candidate.id === sessionId);
  if (owner) {
    const now = workspaceRow(owner);
    saveTabLayout(now.workspace, settleLayout(now.layout, now.tabs.map((peer) => peer.key), (key) => key === tab.key));
  }
  offerUndoFor(undo);
  const current = getSessionStore().sessions.find((session) => session.id === sessionId);
  if (current && getSessionStore().selectedSessionId === sessionId && !workspaceRow(current).tabs.length) openWelcome(sessionId);
}

/** A page's label for the sidebar and tab strip: its title, else its host. */
export function browserPageLabel(page: Pick<BrowserPage, "title" | "url">): string {
  const title = page.title.trim();
  if (title && title !== "about:blank") return title;
  if (!page.url || page.url === "about:blank") return "New tab";
  try {
    const parsed = new URL(page.url);
    return parsed.protocol === "file:" ? parsed.pathname.split("/").pop() || page.url : parsed.host || page.url;
  } catch {
    return page.url;
  }
}

/** True for a tab that is a terminal now: a shell, or a session's tab with no agent in it (#437). */
export function isShellPeer(tab: PeerTab): boolean {
  return tab.kind === "terminal" || (tab.kind === "agent" && isTerminalTab(tab.tab));
}

/**
 * The agent a tab is drawn as, by harness id: the tab's own while it runs
 * there, else the one in front of its terminal (one the app has no chat
 * for). None for a plain terminal and for a page.
 */
export function peerAgent(tab: PeerTab): string | null {
  if (tab.kind === "browser" || tab.kind === "review") return null;
  return tab.kind === "agent" && !isTerminalTab(tab.tab) ? tab.tab.harness : tab.paneAgent;
}

/** The pane of the tab's terminal; none for a page. */
export function peerPaneId(tab: PeerTab): string | null {
  return tab.kind === "agent" ? tabPaneId(tab.tab) : tab.kind === "terminal" ? tab.id : null;
}

/** The shell of a tab that is a terminal now, when this window has it. */
export function peerShell(tab: PeerTab): TerminalPane | null {
  return isShellPeer(tab) && (tab.kind === "terminal" || tab.kind === "agent") ? tab.pane : null;
}

/** True when the reader gave the tab a title of their own. */
export function hasOwnTitle(tab: PeerTab, layout: TabLayout): boolean {
  return !!layout.titles[tab.key]?.trim() || (tab.kind === "agent" && !!tab.tab.titlePinned && !!tab.tab.title?.trim());
}

/**
 * The automatic title a tab goes back to when the reader clears their own name
 * (PRO-289): the conversation's generated title or agent name for an agent tab,
 * the shell's title for a terminal, the page title/host for a browser page.
 */
export function generatedPeerLabel(tab: PeerTab, harnessName: (id: string) => string | undefined): string {
  if (tab.kind === "agent") {
    if (tab.tab.titlePinned) {
      const saved = tab.tab.generatedTitle?.trim();
      if (saved) return saved;
      return tabLabel({ ...tab.tab, title: null, titlePinned: false }, (id) => harnessName(id) || id, tab.paneAgent);
    }
    return tabLabel(tab.tab, (id) => harnessName(id) || id, tab.paneAgent);
  }
  if (tab.kind === "terminal") return tab.pane.title;
  return tab.kind === "review" ? tab.editor.name : browserPageLabel(tab.page);
}

/**
 * The name a tab goes by wherever it is listed: the reader's own title when
 * they gave it one; else what it is called for what runs in it (`tabLabel`):
 * an agent tab's conversation title or its agent's name, a terminal's name,
 * a page's title.
 */
export function peerLabel(tab: PeerTab, layout: TabLayout, harnessName: (id: string) => string | undefined): string {
  const own = layout.titles[tab.key]?.trim();
  if (own) return own;
  if (tab.kind === "agent") return tabLabel(tab.tab, (id) => harnessName(id) || id, tab.paneAgent);
  if (tab.kind === "terminal") return tab.pane.title;
  return tab.kind === "review" ? tab.editor.name : browserPageLabel(tab.page);
}

/** How a full-width review tab is named, by its editor kind. */
const REVIEW_KINDS: Record<string, string> = { diff: "File diff", pr: "Pull request", conflict: "Merge conflict", attachment: "Attached file" };

/** What kind of tab it is now: its agent's name, "Terminal" (with the agent running in it, if one is) or "Browser page". */
export function peerKind(tab: PeerTab, harnessName: (id: string) => string | undefined): string {
  if (tab.kind === "browser") return "Browser page";
  if (tab.kind === "review") return tab.file ? "File" : REVIEW_KINDS[tab.editor.kind] ?? "Pull request";
  const agent = peerAgent(tab);
  const name = agent ? harnessName(agent) || agent : null;
  if (!isShellPeer(tab)) return name ?? "Agent";
  return name ? `${name}, running in a terminal` : "Terminal";
}

const STATUS_WORDS: Record<TabStatus, string | null> = {
  idle: null,
  in_progress: "working",
  waiting: "waiting for an answer",
  completed: "unread reply",
};

/** An agent tab's status while an agent is in it; a tab that is a terminal has none. */
export function peerStatus(tab: PeerTab): TabStatus | null {
  return tab.kind === "agent" && !isTerminalTab(tab.tab) ? tab.tab.status : null;
}

/** The status to show: a chat that goes on by itself is at work, and a failed turn is an end nobody has looked at. What a close or a restart would end is `peerStatus`. */
export function peerShownStatus(tab: PeerTab): TabStatus | null {
  const status = peerStatus(tab);
  if (!status || tab.kind !== "agent") return status;
  return goesOnByItself(tab.tab) ? "in_progress" : tabTurnFailed(tab.tab) ? "completed" : status;
}

/**
 * A tab's state in words, for its tooltip: "working", "waiting for an
 * answer", "needs attention" (`attention`: it stopped on a problem, not on a
 * question), "unread reply", "failed", "exited". Null when there is nothing to say.
 */
export function peerStateWords(tab: PeerTab, attention = false): string | null {
  const status = peerShownStatus(tab);
  if (status && tab.kind === "agent" && tabTurnFailed(tab.tab)) return "failed";
  if (status) return status === "waiting" && attention ? "needs attention" : STATUS_WORDS[status];
  const shell = peerShell(tab);
  return shell?.exited ? (shell.exitCode != null ? `exited (${shell.exitCode})` : "exited") : null;
}

/** True for a tab with something going on that a close would end: a turn in flight, or a question waiting. */
export function peerIsLive(tab: PeerTab): boolean {
  const status = peerStatus(tab);
  return status === "in_progress" || status === "waiting";
}
