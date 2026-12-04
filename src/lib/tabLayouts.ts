import type { TabEditorEntry } from "@/lib/editors";
import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, type ClosedTab, type TabLayout, type TabPane, type TabState } from "@/lib/api";
import { conversationBranch } from "@/lib/checkout";
import type { Prefs } from "@/lib/prefs";
import type { SessionEntry, Workspace } from "@/types/session";

/**
 * How each workspace's tabs are arranged: their order, which are pinned or
 * muted, and the reader's own titles. One layout per workspace (a checkout),
 * across the sessions that run in it, kept by the backend in the session
 * index so every window and device has the same one.
 *
 * The backend is the source of truth. A change made here is shown at once
 * and sent; every window then hears the saved state back.
 */
export type TabKind = "agent" | "terminal" | "browser" | "review";

/** What a layout names a tab by. */
export function tabKey(kind: TabKind, id: string): string {
  return `${kind}:${id}`;
}

const canon = (path: string) => path.replace(/\/+$/, "");

/**
 * Where a session's tabs are listed: with the other sessions' in the same
 * checkout. A quick chat and a session whose worktree was removed each stand
 * apart. A chat (a session in the chats folder, `chatsPath`) is placed by its
 * link, the repo its agent last worked in, so its tabs are listed with that
 * checkout's and not with every other chat's; a chat with no link is a
 * workspace of its own.
 */
export function workspaceKey(
  session: Pick<SessionEntry, "id" | "kind" | "cwd" | "projectPath" | "link" | "worktreeRemoved" | "removedWorkspace">,
  chatsPath: string | null = null,
): string {
  if (session.kind === "quick") return `quick:${session.id}`;
  if (chatsPath != null && canon(session.projectPath) === canon(chatsPath)) return session.link ? canon(session.link.path) : `chat:${session.id}`;
  if (session.worktreeRemoved) return `removed:${canon(session.removedWorkspace?.path ?? session.cwd)}`;
  return canon(session.cwd);
}

/**
 * The project a conversation is listed under in the sidebar: a chat's is the
 * repo it is linked to, any other conversation's is its own project.
 */
function listedProject(session: Pick<SessionEntry, "id" | "projectPath" | "link">, chatsPath: string | null): string {
  if (chatsPath != null && canon(session.projectPath) === canon(chatsPath)) return session.link ? canon(session.link.path) : `chat:${session.id}`;
  return canon(session.projectPath);
}

/**
 * The sessions whose tabs are listed with `session`'s: its siblings, the ones
 * open in the same workspace, of the same project and on the same branch, as
 * the sidebar lists them (`conversationBranch`). Two conversations in a
 * project's own checkout that work on different branches are two rows in the
 * sidebar, and so two rows of tabs; a quick chat, or a session of another
 * project, that runs in the same folder is never a sibling (#721). A
 * session whose branch is not known (a chat linked with none, a checkout not
 * listed yet) is on "No branch", a row of its own in the sidebar and so in
 * the tab bar. `session` is always one of them, known to `sessions` or not: a
 * row never lacks its own session's tabs.
 */
export function workspaceSessions(
  sessions: readonly SessionEntry[],
  session: SessionEntry,
  chatsPath: string | null = null,
  workspaces: Record<string, Workspace[]> = {},
): SessionEntry[] {
  const key = workspaceKey(session, chatsPath);
  const project = listedProject(session, chatsPath);
  const branch = conversationBranch(session, chatsPath, workspaces);
  const sibling = (other: SessionEntry) =>
    !other.archived &&
    workspaceKey(other, chatsPath) === key &&
    listedProject(other, chatsPath) === project &&
    conversationBranch(other, chatsPath, workspaces) === branch;
  const members = sessions.filter((other) => other.id === session.id || sibling(other));
  return members.some((member) => member.id === session.id) ? members : [session, ...members];
}

/**
 * Whether a branch's sessions sit beside each other as tabs: the tab bar is
 * on and the reader keeps them there (`branchSessions`). Otherwise the
 * sidebar lists them and a row holds the open session's own tabs only.
 */
export function branchSessionsAsTabs(prefs: Partial<Pick<Prefs, "tabStrip" | "branchSessions">>): boolean {
  return !!prefs.tabStrip && prefs.branchSessions !== "sidebar";
}

export const NO_LAYOUT: TabLayout = { order: [], pinned: [], muted: [], titles: {} };

/**
 * A tab closed in this window, with where it was: enough to put it back in
 * its place. An agent tab's conversation is the backend's to keep
 * (`ClosedTab`); a browser page is reopened at its address.
 */
export interface ClosedHere {
  workspace: string;
  key: string;
  at: number;
  /** Where it stood in the workspace's row. */
  index: number;
  pinned: boolean;
  muted: boolean;
  title?: string;
  /** A browser page's address; a page belongs to its workspace, not to a session. */
  page?: { url: string; cwd: string };
  /** A closed review or file tab, as it was: where it points, never unsaved text. */
  review?: TabEditorEntry;
}

/** The saved state, and what this window closed in this run of the app. */
export interface TabStore extends TabState {
  closedHere: ClosedHere[];
}

let state: TabStore = { workspaces: {}, closed: [], closedHere: [] };
const listeners = new Set<() => void>();
function set(patch: Partial<TabStore>) {
  state = { ...state, ...patch };
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTabState(): TabStore {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

export function getTabState(): TabStore {
  return state;
}

/** A workspace's layout; one nobody arranged is empty. */
export function layoutOf(tabs: TabState, workspace: string): TabLayout {
  const saved = tabs.workspaces[workspace];
  if (!saved) return NO_LAYOUT;
  return { ...saved, order: saved.order ?? [], pinned: saved.pinned ?? [], muted: saved.muted ?? [], titles: saved.titles ?? {} };
}

const names = (layout: TabLayout, key: string) => layout.order.includes(key) || layout.pinned.includes(key) || layout.muted.includes(key) || key in layout.titles || !!layout.panes?.some((pane) => pane.tabs.includes(key));

/**
 * A layout as it stands for these sessions. A shell an agent was started in
 * is that agent's tab from then on, under the tab's id (#437): what the
 * layout says of the shell (its place, a pin, a mute, the reader's title) is
 * said of the tab. The backend rewrites the saved layout the same way; this
 * is for the moment before a window hears of it, so the tab never leaves its
 * place on the way.
 */
export function followedLayout(layout: TabLayout, sessions: readonly Pick<SessionEntry, "tabs">[]): TabLayout {
  const became = new Map<string, string>();
  for (const session of sessions) {
    for (const tab of session.tabs) {
      const shell = tab.pane ? tabKey("terminal", tab.pane) : null;
      if (shell && names(layout, shell)) became.set(shell, tabKey("agent", tab.id));
    }
  }
  if (!became.size) return layout;
  // A layout that already names the tab keeps what it says of it.
  const renamed = (keys: readonly string[]) => keys.flatMap((key) => (!became.has(key) ? [key] : keys.includes(became.get(key)!) ? [] : [became.get(key)!]));
  const titles: Record<string, string> = {};
  for (const [key, title] of Object.entries(layout.titles)) if (!became.has(key)) titles[key] = title;
  for (const [key, title] of Object.entries(layout.titles)) if (became.has(key)) titles[became.get(key)!] ??= title;
  return { ...layout, order: renamed(layout.order), pinned: renamed(layout.pinned), muted: renamed(layout.muted), titles,
    ...(layout.panes ? { panes: layout.panes.map((pane) => ({ ...pane, tabs: renamed(pane.tabs), active: pane.active ? became.get(pane.active) ?? pane.active : null })) } : {}),
  };
}

function receive(next: TabState | null | undefined) {
  set({ workspaces: next?.workspaces ?? {}, closed: next?.closed ?? [] });
}

let booted: Promise<void> | null = null;
export function bootTabLayouts(): Promise<void> {
  return (booted ??= boot());
}

async function boot() {
  try {
    await listen<TabState>("tab_state_changed", (event) => receive(event.payload));
  } catch {
    /* outside a webview */
  }
  try {
    receive(await api.tabState());
  } catch {
    /* outside a webview, or a backend that keeps no layouts: tabs stay in the order they were opened */
  }
}

const sameList = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((value, i) => value === b[i]);

function sameSizes(a: TabLayout["paneSizes"], b: TabLayout["paneSizes"]): boolean {
  const names = Object.keys(a ?? {});
  return names.length === Object.keys(b ?? {}).length && names.every((name) => a![name] === b?.[name]);
}

function sameLayout(a: TabLayout, b: TabLayout): boolean {
  const titles = Object.keys(a.titles);
  const panes = a.panes ?? [];
  const other = b.panes ?? [];
  const samePanes = panes.length === other.length && panes.every((pane, index) => pane.id === other[index].id && pane.active === other[index].active && sameList(pane.tabs, other[index].tabs));
  return samePanes && a.focusedPane === b.focusedPane && a.splitRatio === b.splitRatio && sameSizes(a.paneSizes, b.paneSizes) && sameList(a.order, b.order) && sameList(a.pinned, b.pinned) && sameList(a.muted, b.muted) && titles.length === Object.keys(b.titles).length && titles.every((key) => a.titles[key] === b.titles[key]);
}

/** Save a workspace's layout: shown at once here, then kept for every window and device. */
export function saveTabLayout(workspace: string, layout: TabLayout) {
  if (sameLayout(layoutOf(state, workspace), layout)) return;
  set({ workspaces: { ...state.workspaces, [workspace]: layout } });
  void api.setTabLayout(workspace, layout).catch((error) => {
    console.error("saving the tab layout failed", error);
    // What is shown must be what is saved.
    void api.tabState().then(receive, () => undefined);
  });
}

// ---------------------------------------------------------------- order

/**
 * Tabs in the order a layout gives them: pinned ones first, then the saved
 * order, then tabs the layout has not seen (opened since) in the order they
 * were opened.
 */
export function sortByLayout<T extends { key: string; created: string }>(tabs: readonly T[], layout: TabLayout): T[] {
  const rank = new Map(layout.order.map((key, at) => [key, at]));
  const pinned = new Set(layout.pinned);
  const place = (tab: T) => rank.get(tab.key) ?? Number.MAX_SAFE_INTEGER;
  return tabs
    .map((tab, at) => ({ tab, at }))
    .sort((a, b) => Number(pinned.has(b.tab.key)) - Number(pinned.has(a.tab.key)) || place(a.tab) - place(b.tab) || a.tab.created.localeCompare(b.tab.created) || a.at - b.at)
    .map((entry) => entry.tab);
}

/** `keys` with `key` moved so that it ends up at index `to`. */
export function moveKey(keys: readonly string[], key: string, to: number): string[] {
  const rest = keys.filter((other) => other !== key);
  if (rest.length === keys.length) return [...keys];
  rest.splice(Math.max(0, Math.min(to, rest.length)), 0, key);
  return rest;
}

/**
 * The order to save when the tabs on screen are now `visible`. A key the
 * saved order has that is not on screen (a tab this window has not listed
 * yet) keeps its place after the tab it followed, so it is where it was when
 * it shows up.
 */
export function mergeOrder(saved: readonly string[], visible: readonly string[]): string[] {
  const out = [...visible];
  const shown = new Set(visible);
  let after: string | null = null;
  for (const key of saved) {
    if (!shown.has(key)) {
      out.splice(after == null ? 0 : out.indexOf(after) + 1, 0, key);
      shown.add(key);
    }
    after = key;
  }
  return out;
}

/** A layout with every trace of the keys `gone` says are closed for good taken out, in the order `visible` gives. */
export function settleLayout(layout: TabLayout, visible: readonly string[], gone: (key: string) => boolean): TabLayout {
  const kept = (key: string) => !gone(key);
  const next: TabLayout = {
    ...layout,
    ...(layout.panes ? { panes: layout.panes.map((pane) => {
      const tabs = pane.tabs.filter(kept);
      return { ...pane, tabs, active: pane.active && kept(pane.active) ? pane.active : tabs[0] ?? null };
    }).filter((pane) => pane.tabs.length) } : {}),
    order: mergeOrder(layout.order.filter(kept), visible),
    pinned: layout.pinned.filter(kept),
    muted: layout.muted.filter(kept),
    titles: Object.fromEntries(Object.entries(layout.titles).filter(([key]) => kept(key))),
  };
  if (next.panes?.length === 1) {
    next.panes = [{ ...next.panes[0], id: "left" }];
    next.focusedPane = "left";
  }
  // A closed pane takes its sizes with it: the rest share the width equally.
  if ((next.panes?.length ?? 0) !== (layout.panes?.length ?? 0)) delete next.paneSizes;
  return next;
}

/** True when this agent tab raises nothing: the reader muted it. */
export function isTabMuted(session: SessionEntry, tabId: string, chatsPath: string | null = null): boolean {
  return followedLayout(layoutOf(state, workspaceKey(session, chatsPath)), [session]).muted.includes(tabKey("agent", tabId));
}

// ---------------------------------------------------------------- panes

/** At most this many panes side by side. */
export const MAX_PANES = 4;
/** The names new panes take, first free first; the first two are the ones layouts saved before more panes had. */
const PANE_IDS = ["left", "right", "third", "fourth"] as const;

/** The name a new pane gets, or null when there are already `MAX_PANES`. */
export function newPaneId(panes: readonly TabPane[]): string | null {
  if (panes.length >= MAX_PANES) return null;
  return PANE_IDS.find((id) => !panes.some((pane) => pane.id === id)) ?? null;
}

/** The pane after the one holding `key`, in turn; a lone pane's is a new one at the right. */
export function nextPaneId(panes: readonly TabPane[], key: string): string | null {
  if (panes.length < 2) return newPaneId(panes);
  const at = panes.findIndex((pane) => pane.tabs.includes(key));
  return panes[(Math.max(0, at) + 1) % panes.length].id;
}

/** A projection of the saved panes onto this row. Missing tabs may be another
 * branch's or not loaded yet: reading never deletes them from the saved layout.
 * The row's order (including pins) remains the ordering within each pane. */
export function panesOf(layout: TabLayout, keys: readonly string[], selected: string | null = null): TabPane[] {
  const seen = new Set<string>();
  const panes: TabPane[] = [];
  for (const saved of layout.panes ?? []) {
    // A pane past the limit, or a second one of a name, is read into the focused pane.
    if (typeof saved.id !== "string" || !saved.id || panes.length >= MAX_PANES || panes.some((pane) => pane.id === saved.id)) continue;
    const tabs = keys.filter((key) => saved.tabs.includes(key) && !seen.has(key));
    tabs.forEach((key) => seen.add(key));
    panes.push({ id: saved.id, tabs, active: tabs.includes(saved.active ?? "") ? saved.active : tabs[0] ?? null });
  }
  if (!panes.length) panes.push({ id: "left", tabs: [], active: null });
  const target = panes.find((pane) => pane.id === layout.focusedPane) ?? panes[0];
  target.tabs = keys.filter((key) => target.tabs.includes(key) || !seen.has(key));
  target.active ??= target.tabs[0] ?? null;
  if (selected) {
    const pane = panes.find((pane) => pane.tabs.includes(selected));
    if (pane) pane.active = selected;
  }
  const visible = panes.filter((pane) => pane.tabs.length || panes.every((other) => !other.tabs.length) && pane === panes[0]);
  if (visible.length === 1) visible[0].id = "left";
  return visible;
}

/** Save just the visible row's assignments, retaining tabs not listed here. */
function withPanes(layout: TabLayout, keys: readonly string[], panes: TabPane[], focusedPane: TabPane["id"]): TabLayout {
  const visible = new Set(keys);
  const merged = panes.map((pane) => ({ ...pane, tabs: mergeOrder(layout.panes?.find((saved) => saved.id === pane.id)?.tabs.filter((key) => !visible.has(key)) ?? [], pane.tabs) }));
  for (const saved of layout.panes ?? []) {
    if (merged.some((pane) => pane.id === saved.id)) continue;
    const tabs = saved.tabs.filter((key) => !visible.has(key));
    if (tabs.length) merged.push({ ...saved, tabs, active: tabs.includes(saved.active ?? "") ? saved.active : tabs[0] });
  }
  if (merged.length === 1) {
    merged[0] = { ...merged[0], id: "left" };
    focusedPane = "left";
  }
  return { ...layout, panes: merged, focusedPane };
}

export function selectPaneTab(layout: TabLayout, keys: readonly string[], key: string): TabLayout {
  const panes = panesOf(layout, keys, key);
  const pane = panes.find((pane) => pane.tabs.includes(key));
  return pane ? withPanes(layout, keys, panes, pane.id) : layout;
}

/** Move, never clone, a tab. A single tab cannot split itself. Empty panes disappear. */
export function moveToPane(layout: TabLayout, keys: readonly string[], key: string, target: TabPane["id"], selected: string | null = null): TabLayout {
  const panes = panesOf(layout, keys, selected);
  const source = panes.find((pane) => pane.tabs.includes(key));
  if (!source || source.id === target || (panes.length === 1 && source.tabs.length < 2)) return layout;
  let destination = panes.find((pane) => pane.id === target);
  if (!destination) {
    // A new pane opens at the right, while there is room for one.
    if (panes.length >= MAX_PANES) return layout;
    destination = { id: target, tabs: [], active: null };
    panes.push(destination);
  }
  const index = source.tabs.indexOf(key);
  source.tabs = source.tabs.filter((tab) => tab !== key);
  if (source.active === key) source.active = source.tabs[Math.min(index, source.tabs.length - 1)] ?? null;
  destination.tabs.push(key);
  destination.active = key;
  // The panes keep their places: a new one is at the right, an emptied one closes.
  const opened = panes.length;
  const kept = panes.filter((pane) => pane.tabs.length);
  // A pane that opens or closes resets the sizes: the panes share the width equally.
  const before = (layout.panes ?? []).filter((pane) => pane.tabs.length).length;
  const { paneSizes: _sizes, ...rest } = layout;
  return withPanes(kept.length === opened && kept.length === before ? layout : rest, keys, kept, target);
}

export function paneRatio(layout: TabLayout): number {
  return Number.isFinite(layout.splitRatio) ? Math.max(0.2, Math.min(0.8, layout.splitRatio!)) : 0.5;
}

/** The smallest share of the width a pane is given, by how many there are. */
export function minPaneSize(count: number): number {
  return count <= 2 ? 0.2 : 0.1;
}

/**
 * Each pane's share of the width, in the order of `panes`: two panes read the
 * divider every version saves; more read their own sizes, kept by pane name so
 * a pane that moves keeps its width. Sizes that do not name exactly these
 * panes, or would leave one too narrow, give way to equal shares.
 */
export function paneSizesOf(layout: TabLayout, panes: readonly Pick<TabPane, "id">[]): number[] {
  const count = panes.length;
  if (count <= 1) return [1];
  if (count === 2) {
    const ratio = paneRatio(layout);
    return [ratio, 1 - ratio];
  }
  const saved = layout.paneSizes ?? {};
  const sizes = panes.map((pane) => saved[pane.id]);
  const total = sizes.reduce((sum, size) => sum + (size ?? 0), 0);
  const fits = Object.keys(saved).length === count && sizes.every((size) => typeof size === "number" && Number.isFinite(size) && size > 0)
    && total > 0 && sizes.every((size) => size! / total >= minPaneSize(count) - 1e-9);
  return fits ? sizes.map((size) => size! / total) : Array.from({ length: count }, () => 1 / count);
}

/** `layout` with `panes` sized `sizes`: two as the divider every version reads, more by pane name. */
export function withPaneSizes(layout: TabLayout, panes: readonly Pick<TabPane, "id">[], sizes: readonly number[]): TabLayout {
  const { paneSizes: _sizes, ...rest } = layout;
  if (sizes.length === 2) return { ...rest, splitRatio: Math.max(0.2, Math.min(0.8, sizes[0])) };
  return { ...rest, paneSizes: Object.fromEntries(panes.map((pane, at) => [pane.id, sizes[at]])) };
}

// ---------------------------------------------------------------- closed tabs

const CLOSED_HERE_KEPT = 25;

export function rememberClosed(record: ClosedHere) {
  set({ closedHere: [...state.closedHere.filter((other) => other.key !== record.key), record].slice(-CLOSED_HERE_KEPT) });
}

export function forgetClosed(key: string) {
  if (state.closedHere.some((record) => record.key === key)) set({ closedHere: state.closedHere.filter((record) => record.key !== key) });
}

/** A closed tab is on its way back: it is not offered again while the backend restores it. */
export function dropClosedTab(sessionId: string, tabId: string) {
  set({ closed: state.closed.filter((closed) => !(closed.sessionId === sessionId && closed.tab.id === tabId)) });
}

/** Read the saved state again, after the backend refused a change: what is shown must be what is saved. */
export function refreshTabState(): Promise<void> {
  return api.tabState().then(receive, () => undefined);
}

/** The closed agent tabs of these sessions, as the backend keeps them. */
export function closedTabsOf(tabs: TabState, sessionIds: readonly string[]): ClosedTab[] {
  return tabs.closed.filter((closed) => sessionIds.includes(closed.sessionId));
}

/** Tests only. */
export function resetTabLayouts(next: TabState = { workspaces: {}, closed: [] }) {
  set({ ...next, closedHere: [] });
}

// Module state lives here; a hot update would lose it, so edits reload the page.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
