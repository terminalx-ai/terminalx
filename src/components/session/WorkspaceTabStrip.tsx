import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ChevronDown, FileCode2, FileDiff, GitPullRequest, Globe, Lock, ScrollText, TerminalSquare, TriangleAlert, X } from "@/icons";
import { isFailingCheck } from "@/lib/checks";
import { AgentMark } from "@/components/AgentMark";
import { fileChipIcon } from "@/components/chat/FileChip";
import { StatusStripe } from "@/components/layout/SidebarRows";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/menu";
import { Tooltip, TooltipContent, TooltipTrigger, WithTooltip } from "@/components/ui/tooltip";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { getTabLog } from "@/lib/agentEvents";
import { cn } from "@/lib/cn";
import { registerHotkey } from "@/lib/hotkeys";
import { useMobileDrivenTabs } from "@/lib/mobileDriver";
import { recoveryFromEvents } from "@/lib/recovery";
import { useSessionSelector } from "@/lib/sessions";
import { useErrorToasts } from "@/lib/errorToasts";
import { closeRowTabTelling, RemoteTabMenuItems } from "@/components/session/TabMenu";
import { cloudAgentLabel } from "@/lib/cloudAgentLabel";
import { generatedPeerLabel, hasOwnTitle, isShellPeer, openRowTab, peerAgent, peerKind, peerLabel, peerShell, peerStateWords, peerStatus, tabNodeId, tabPanelId, useSessionSwarmTabFilter, useTabRow, visibleSessionStripTabs, type PeerTab, type TabRow } from "@/lib/sessionTabs";
import { tabViewIn } from "@/lib/tabFront";
import { landingIndex, moveTab, renamePeer } from "@/lib/tabActions";
import { tabKey } from "@/lib/tabLayouts";
import { useTabViews } from "@/lib/tabViews";
import type { SelectedSessionTab } from "@/lib/terminal";
import { TAB_STATUS_LABEL, type SessionEntry, type TabStatus } from "@/types/session";
import { InlineTabRenameHint, InlineTabTitleInput } from "./InlineTabRename";
import { TabMenuItems } from "./TabMenu";
import { TabAccountMark } from "./TabStrip";

/** The id of a tab in the strip: what its panel is labelled by while the strip is shown. */
export function stripTabId(tab: SelectedSessionTab): string {
  return `strip-${tabNodeId(tab)}`;
}

/** How far the pointer travels with the button down before a press on a tab is a drag, not a click. */
const DRAG_THRESHOLD = 5;

/** The narrowest a tab gets before the row scrolls: its icon and a few characters. */
const TAB_MIN_REM = 4.75;
/** A tab's width when there is room for it: wide enough that most titles are read whole. */
const TAB_MAX_REM = 14;

const STATUS_DOT: Partial<Record<TabStatus, string>> = {
  waiting: "bg-warning",
  completed: "bg-add",
  in_progress: "bg-info animate-pulse-soft",
};

/** What a tab is now, at a glance: the mark of the agent in it, a terminal, a page. */
export function TabIcon({ tab, className = "size-3.5 shrink-0" }: { tab: PeerTab; className?: string }) {
  if (tab.kind === "review" && tab.editor.kind === "attachment") { const Icon = fileChipIcon(tab.editor.name); return <Icon className={className} />; }
  if (tab.kind === "review") return tab.editor.kind === "diff" ? <FileDiff className={className} />
    : tab.editor.kind === "conflict" ? <TriangleAlert className={cn(className, "text-warning")} aria-label="Merge conflict" />
    : tab.editor.kind === "checkLog" ? <ScrollText className={cn(className, isFailingCheck(tab.editor.check) && "text-destructive")} aria-label="Check log" />
    : tab.editor.kind === "artifact" ? <FileCode2 className={className} aria-label="Artifact" /> : <GitPullRequest className={className} />;
  const agent = peerAgent(tab);
  if (agent) return <AgentMark id={agent} className={className} decorative />;
  return tab.kind === "browser" ? <Globe className={className} /> : <TerminalSquare className={className} />;
}

/**
 * Where a dragged tab lands for a pointer at `x`: the index it ends up at
 * once it is taken out of place `from` and put back, among tabs whose boxes
 * are `rects` (in row order).
 */
export function dropIndex(rects: readonly { left: number; width: number }[], from: number, x: number): number {
  let slot = rects.findIndex((rect) => x < rect.left + rect.width / 2);
  if (slot < 0) slot = rects.length;
  return Math.max(0, Math.min(slot > from ? slot - 1 : slot, rects.length - 1));
}

interface Drag {
  key: string;
  /** Where the tab will land, and where the line that says so is drawn (in the row's own coordinates). */
  to: number;
  x: number | null;
}

/**
 * The workspace's tabs as a row of their own under the title bar: one tab
 * per agent, terminal and browser page of the open workspace, whichever of
 * its sessions each belongs to. A tab is its icon and title; the open one
 * is underlined, the way a document's tabs are, and the others are quieter.
 *
 * It is one view of the list the sidebar draws (`@/lib/sessionTabs`): the
 * same tabs in the same order with the same selection. Tabs share the width
 * and shrink evenly to a minimum, then the row scrolls and a menu at its end
 * lists every tab by its full title. A tab can be dragged to a new place.
 *
 * The row is a tab list for the keyboard: the arrows, Home and End move
 * between tabs, Return or Space opens the one with the focus.
 */
export function WorkspaceTabStrip({
  session,
  selected,
  readOnlyReason,
  hideSingle = false,
  trailing,
  end,
  className,
  paneRow,
  paneDrag,
  accounts = true,
}: {
  session: SessionEntry;
  /** Whether its agent tabs show which of this computer's accounts they run on (#980): not for a cloud session's. */
  accounts?: boolean;
  /** The tab on screen in `session`. */
  selected: SelectedSessionTab | null;
  /** Why this person may not change the tabs (a viewer of a shared session); the tabs still show. */
  readOnlyReason?: string | null;
  /** Draw nothing for a single tab: there is nothing to switch between. */
  hideSingle?: boolean;
  /** What ends the row of tabs: the "+" that opens one. */
  trailing?: ReactNode;
  /** At the strip's right end (PRO-381): the open tab's terminal view switch. */
  end?: ReactNode;
  className?: string;
  paneRow?: TabRow;
  paneDrag?: {
    move: (tab: PeerTab, x: number, y: number) => boolean;
    drop: (tab: PeerTab) => boolean;
    cancel: () => void;
  };
}) {
  const wholeRow = useTabRow(session);
  const row = paneRow ?? wholeRow;
  const harnesses = useSessionSelector((s) => s.harnesses);
  const tabViews = useTabViews();
  const mobileDriven = useMobileDrivenTabs();
  // A tab whose close was refused (PRO-291) keeps its × in red while the toast that says so is up (03.29).
  const closeFailed = new Set(useErrorToasts().flatMap((toast) => (toast.key?.startsWith("close:") ? [toast.key.slice("close:".length)] : [])));
  const scroller = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  /** Which ends of the row have tabs scrolled out of view: those ends fade, so a cut-off tab reads as "more this way". */
  const [more, setMore] = useState({ before: false, after: false });
  const [drag, setDrag] = useState<Drag | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const editingKeyRef = useRef<string | null>(null);
  editingKeyRef.current = editingKey;
  /** A drag ends in a click on the tab under the pointer; that one is not a request to open it. */
  const dragged = useRef(false);
  /** Puts a tab in the hand back; set while one is held. */
  const dropHeld = useRef<(() => void) | null>(null);
  const latest = useRef(row);
  latest.current = row;
  // A row that goes away mid-drag (its session was switched) lets go of the window's pointer and of Escape.
  useEffect(() => () => dropHeld.current?.(), []);

  // A remote session's agents are its runtime's, named as the runtime names them when this computer has none by that id.
  const harnessName = (id: string) => harnesses.find((harness) => harness.id === id)?.name ?? (row.remote ? cloudAgentLabel(id) : undefined);
  const swarmTabFilter = useSessionSwarmTabFilter(row.remote ? undefined : session.id, session.tabs);
  const selectedTabKey = selected ? tabKey(selected.kind, selected.id) : null;
  const tabs = visibleSessionStripTabs(row.tabs, selectedTabKey, swarmTabFilter);
  const active = tabs.find((tab) => tab.kind === selected?.kind && tab.id === selected.id) ?? null;
  const activeKey = active?.key ?? null;
  const keys = tabs.map((tab) => tab.key).join("\n");
  const editingTab = editingKey && !readOnlyReason && !row.remote ? tabs.find((candidate) => candidate.key === editingKey && !candidate.pinned) ?? null : null;
  useEffect(() => {
    if (editingKey && !editingTab) setEditingKey(null);
  }, [editingKey, editingTab]);

  // The row scrolls once its tabs are at their narrowest and still do not fit.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    // A header with no room for the row at all draws none (see `STRIP_MENU` in SessionView): then the menu is the row.
    const measure = () => {
      setOverflowing(getComputedStyle(element).display === "none" || element.scrollWidth > element.clientWidth + 1);
      const before = element.scrollLeft > 1;
      const after = element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
      setMore((was) => (was.before === before && was.after === after ? was : { before, after }));
    };
    measure();
    element.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => {
      element.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [keys]);

  // The tab on screen is always in view, wherever the row was scrolled to.
  useLayoutEffect(() => {
    if (!activeKey) return;
    const element = [...(scroller.current?.querySelectorAll<HTMLElement>("[data-tab-key]") ?? [])].find((node) => node.dataset.tabKey === activeKey);
    element?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeKey, keys, overflowing]);

  if (hideSingle && tabs.length < 2) return null;

  const tabElements = () => [...(scroller.current?.querySelectorAll<HTMLElement>("[data-tab-key]") ?? [])];

  const beginDrag = (event: ReactPointerEvent<HTMLElement>, tab: PeerTab) => {
    if (event.button !== 0 || readOnlyReason || editingKeyRef.current === tab.key || (event.target as Element).closest("[data-tab-close], input")) return;
    const startX = event.clientX;
    const startY = event.clientY;
    let moving = false;
    let to = -1;
    const place = (x: number) => {
      const now = latest.current;
      const current = now.tabs.find((candidate) => candidate.key === tab.key);
      const elements = tabElements();
      const from = elements.findIndex((element) => element.dataset.tabKey === tab.key);
      if (!current || from < 0) return;
      const rects = elements.map((element) => element.getBoundingClientRect());
      to = landingIndex(now, current, dropIndex(rects, from, x));
      const box = scroller.current!.getBoundingClientRect();
      // The line stands where the tab will go: at the far edge of the tab it passes.
      const edge = to === from ? null : to > from ? rects[to].right : rects[to].left;
      setDrag({ key: tab.key, to, x: edge == null ? null : edge - box.left + scroller.current!.scrollLeft });
    };
    let unbindEscape: (() => void) | null = null;
    const onMove = (move: PointerEvent) => {
      if (!moving && Math.hypot(move.clientX - startX, move.clientY - startY) < DRAG_THRESHOLD) return;
      if (!moving) {
        moving = true;
        // Escape puts the tab back; it is not a key for anything else while a tab is in the hand.
        unbindEscape = registerHotkey("escape", () => end(false, true), { global: true, priority: 1000 });
      }
      if (paneDrag?.move(tab, move.clientX, move.clientY)) {
        to = -1;
        setDrag({ key: tab.key, to, x: null });
        return;
      }
      const box = scroller.current?.getBoundingClientRect();
      if (!box || move.clientY < box.top || move.clientY > box.bottom) {
        to = -1;
        setDrag({ key: tab.key, to, x: null });
        return;
      }
      place(move.clientX);
    };
    /** `held`: the button is still down (Escape), so the click that ends the press is still to come. */
    const end = (commit: boolean, held = false) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      unbindEscape?.();
      dropHeld.current = null;
      setDrag(null);
      if (!moving) { paneDrag?.cancel(); return; }
      // The click that ends this press belongs to the drag, not to the tab under the pointer.
      const release = () => window.setTimeout(() => (dragged.current = false), 0);
      if (commit || held) dragged.current = true;
      if (commit) release();
      else if (held) window.addEventListener("pointerup", release, { once: true });
      const now = latest.current;
      const current = now.tabs.find((candidate) => candidate.key === tab.key);
      const transferred = commit && current ? paneDrag?.drop(current) : false;
      paneDrag?.cancel();
      if (commit && current && !transferred && to >= 0) moveTab(now, current, to);
    };
    const onUp = () => end(true);
    const onCancel = () => end(false);
    dropHeld.current = onCancel;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    // A press that ends outside the window never reports its release.
    window.addEventListener("blur", onCancel);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = [...(scroller.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    const at = buttons.indexOf(event.target as HTMLElement);
    if (at < 0 || event.metaKey || event.ctrlKey || event.altKey) return;
    const to = event.key === "ArrowRight" ? at + 1 : event.key === "ArrowLeft" ? at - 1 : event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : null;
    if (to == null) return;
    event.preventDefault();
    buttons[(to + buttons.length) % buttons.length]?.focus();
  };

  const several = row.sessions.length > 1;
  const describe = (tab: PeerTab) => {
    const label = peerLabel(tab, row.layout, harnessName);
    // "Needs attention" is a turn that stopped on a problem; "waiting for an answer" is one that asked.
    const attention = tab.kind === "agent" && peerStatus(tab) === "waiting" && recoveryFromEvents(getTabLog(tab.sessionId, tab.id).events) != null;
    const state = peerStateWords(tab, attention);
    return { label, state, kind: peerKind(tab, harnessName), owner: several && tab.sessionId ? row.sessions.find((candidate) => candidate.id === tab.sessionId)?.title : undefined };
  };
  const fade = more.before || more.after ? `linear-gradient(to right, ${more.before ? "transparent, black 1.25rem" : "black"}, ${more.after ? "black calc(100% - 1.25rem), transparent" : "black"})` : null;

  const startRename = (key: string) => {
    editingKeyRef.current = key;
    setEditingKey(key);
  };
  const cancelRename = () => {
    editingKeyRef.current = null;
    setEditingKey(null);
  };
  const commitRename = (tab: PeerTab, currentLabel: string, raw: string) => {
    cancelRename();
    const wanted = raw.trim();
    if (!wanted) {
      if (hasOwnTitle(tab, row.layout)) void renamePeer(row, tab, null).catch((error) => console.error("resetting the title failed", error));
      return;
    }
    if (wanted === currentLabel) return;
    void renamePeer(row, tab, wanted).catch((error) => console.error("renaming the tab failed", error));
  };

  return (
    <>
    <div className={cn("@container/strip flex w-full shrink-0 items-stretch gap-1 border-b border-hairline px-2", className)} data-testid="workspace-tab-strip">
      <div
        ref={scroller}
        role="tablist"
        aria-label="Workspace tabs"
        aria-orientation="horizontal"
        onKeyDown={onKeyDown}
        onWheel={(event) => {
          // A wheel turned over the row scrolls it sideways.
          if (!event.deltaX && scroller.current) scroller.current.scrollLeft += event.deltaY;
        }}
        // The list takes the width of its tabs and no more, so the + sits right after the last one; it shrinks before it scrolls.
        className="scrollbar-none relative flex min-w-0 shrink items-stretch gap-1 overflow-x-auto overflow-y-hidden"
        style={fade ? { maskImage: fade, WebkitMaskImage: fade } : undefined}
      >
        {tabs.map((tab, index) => {
          const { label, state, kind, owner } = describe(tab);
          const isActive = tab.key === activeKey;
          const isEditing = editingTab?.key === tab.key;
          const status = peerStatus(tab);
          const exited = !!peerShell(tab)?.exited;
          const failedClose = closeFailed.has(tab.key);
          return (
            <ContextMenu key={tab.key}>
              <ContextMenuTrigger asChild>
                <div
                  data-tab-key={tab.key}
                  data-pinned={tab.pinned || undefined}
                  data-dragging={drag?.key === tab.key || undefined}
                  data-editing={isEditing || undefined}
                  onPointerDown={(event) => beginDrag(event, tab)}
                  onAuxClick={(event) => {
                    if (event.button !== 1 || readOnlyReason) return;
                    event.preventDefault();
                    void closeRowTabTelling(row, tab, selected, label);
                  }}
                  className={cn(
                    "group/tab relative flex h-9 select-none items-center",
                    tab.pinned ? "w-8 flex-none justify-center" : "shrink",
                    // The open tab is underlined along its whole width; the others brighten under the pointer.
                    isActive
                      ? "text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-t-full after:bg-foreground"
                      : "text-muted-foreground hover:text-foreground",
                    drag?.key === tab.key && "opacity-60",
                  )}
                  // Keep generous minimum tab width; close button is an absolute overlay so inactive tab hover never shifts the title.
                  style={tab.pinned ? undefined : { width: `${TAB_MAX_REM}rem`, minWidth: `${TAB_MIN_REM + (isActive ? 1 : 0)}rem` }}
                >
                  {isEditing ? (
                    <div
                      role="tab"
                      id={stripTabId(tab)}
                      aria-selected={isActive}
                      aria-controls={tabPanelId(tab)}
                      aria-label={label}
                      className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch rounded-md pl-3 pr-1 text-xs outline-none"
                    >
                      {status ? <StatusStripe status={status} size="tab" /> : null}
                      <TabIcon tab={tab} />
                      <InlineTabTitleInput
                        initialValue={label}
                        onSave={(value) => commitRename(tab, label, value)}
                        onCancel={cancelRename}
                      />
                    </div>
                  ) : (
                  <Tooltip delayDuration={400}>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        role="tab"
                        id={stripTabId(tab)}
                        aria-selected={isActive}
                        aria-controls={tabPanelId(tab)}
                        aria-label={label}
                        aria-description={[kind, state, tab.pinned ? "pinned" : null].filter(Boolean).join(", ")}
                        tabIndex={isActive || (!active && index === 0) ? 0 : -1}
                        onClick={() => {
                          if (dragged.current) return;
                          openRowTab(row, tab);
                        }}
                        onDoubleClick={(event) => {
                          if (readOnlyReason || row.remote || tab.pinned) return;
                          event.preventDefault();
                          event.stopPropagation();
                          startRename(tab.key);
                        }}
                        className={cn(
                          "flex min-w-0 flex-1 items-center gap-1.5 self-stretch rounded-md text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
                          tab.pinned ? "justify-center px-0" : "pl-3 pr-2.5",
                        )}
                      >
                        {tab.kind === "review" && tab.editor.dirty ? <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-label="Unsaved" /> : null}
                        {status ? <StatusStripe status={status} size="tab" /> : null}
                        <TabIcon tab={tab} />
                        {tab.pinned ? null : <span className={cn("min-w-0 flex-1 truncate text-left", exited && "text-faint line-through")}>{label}</span>}
                        {accounts && !tab.pinned && tab.kind === "agent" && !isShellPeer(tab) ? <TabAccountMark tab={tab.tab} /> : null}
                        {!tab.pinned && tab.kind === "agent" && mobileDriven.has(tab.id) ? <Lock className="size-3 shrink-0 text-warning" aria-label="Mobile is driving this terminal" /> : null}
                        {!tab.pinned && tab.kind === "agent" && !isShellPeer(tab) && tabViewIn(tabViews.views, tab.tab) === "terminal" ? <span className="shrink-0 rounded bg-info/15 px-1.5 text-xs leading-4 text-info" aria-label="In terminal view">terminal view</span> : null}
                        {!tab.pinned && tab.kind === "browser" && tab.page.active ? <span className="size-1.5 shrink-0 rounded-full bg-info" aria-label="Active page for agents" /> : null}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom" className="max-w-80 flex-col items-start gap-0.5">
                      <span className="break-words font-medium" data-testid="tab-tooltip-title">{label}</span>
                      <span className="text-muted-foreground">{state ? `${kind} · ${state}` : kind}</span>
                      {tab.kind === "browser" && tab.page.url ? <span className="max-w-full truncate text-faint">{tab.page.url}</span> : null}
                      {owner ? <span className="text-faint">Session: {owner}</span> : null}
                    </TooltipContent>
                  </Tooltip>
                  )}
                  {!tab.pinned && !readOnlyReason ? (
                    <button
                      type="button"
                      data-tab-close
                      aria-label={failedClose ? `Close ${label} (closing failed)` : `Close ${label}`}
                      data-close-failed={failedClose || undefined}
                      onClick={() => void closeRowTabTelling(row, tab, selected, label)}
                      // Absolute overlay so revealing the close button on hover/focus causes 0px horizontal shift on both active and inactive tabs.
                      className={cn(
                        "absolute right-1.5 top-1/2 z-10 flex size-4 -translate-y-1/2 items-center justify-center rounded-sm bg-background/95 outline-none transition-opacity hover:bg-veil-strong hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50",
                        failedClose
                          ? "pointer-events-auto size-5 bg-destructive/15 text-destructive opacity-100 hover:bg-destructive/25"
                          : isActive
                            ? "pointer-events-auto opacity-0 group-hover/tab:opacity-80 group-focus-within/tab:opacity-80"
                            : "pointer-events-none opacity-0 group-hover/tab:pointer-events-auto group-hover/tab:opacity-80 group-focus-within/tab:pointer-events-auto group-focus-within/tab:opacity-80",
                      )}
                    >
                      <X className="size-3" />
                    </button>
                  ) : null}
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent
                onCloseAutoFocus={(event) => {
                  if (editingKeyRef.current) event.preventDefault();
                }}
                className="max-h-(--radix-context-menu-content-available-height) w-[286px] max-w-[calc(100vw-1rem)] overflow-y-auto"
              >
                {row.remote
                  ? <RemoteTabMenuItems row={row} tab={tab} selected={selected} readOnlyReason={readOnlyReason} />
                  : <TabMenuItems row={row} tab={tab} selected={selected} readOnlyReason={readOnlyReason} onRename={!tab.pinned && !readOnlyReason ? () => startRename(tab.key) : undefined} />}
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
        {drag?.x != null ? <span aria-hidden data-testid="tab-drop-indicator" className="pointer-events-none absolute bottom-2 top-2 w-0.5 -translate-x-1/2 rounded-full bg-ring" style={{ left: drag.x }} /> : null}
      </div>
      {trailing || overflowing ? (
        <div className="flex shrink-0 items-center gap-0.5">
          {trailing}
          {overflowing ? <AllTabsMenu row={tabs.length === row.tabs.length ? row : { ...row, tabs }} active={activeKey} describe={describe} /> : null}
        </div>
      ) : null}
      {end ? <div className="ml-auto flex shrink-0 items-center pl-2">{end}</div> : null}
    </div>
    {editingTab ? <InlineTabRenameHint generatedTitle={generatedPeerLabel(editingTab, harnessName)} /> : null}
    </>
  );
}

/** Every tab of the workspace by its full title, for a row too crowded to read. */
function AllTabsMenu({ row, active, describe }: { row: TabRow; active: string | null; describe: (tab: PeerTab) => { label: string; state: string | null; kind: string; owner?: string } }) {
  const menu = useRowMenu();
  return (
    <DropdownMenu {...menu.root}>
      <WithTooltip label="All tabs">
        <DropdownMenuTrigger asChild {...menu.trigger}>
          <Button variant="ghost" size="sm" className="shrink-0 gap-0.5 px-1.5 tabular-nums" aria-label={`All tabs (${row.tabs.length})`} data-testid="all-tabs">
            {row.tabs.length}
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
      </WithTooltip>
      <DropdownMenuContent align="end" className="max-h-[70vh] w-80 max-w-[calc(100vw-1rem)] overflow-y-auto">
        <DropdownMenuLabel>Tabs in this workspace</DropdownMenuLabel>
        {row.tabs.map((tab) => {
          const { label, state, kind } = describe(tab);
          const status = peerStatus(tab);
          return (
            <DropdownMenuItem key={tab.key} onSelect={() => openRowTab(row, tab)} aria-current={tab.key === active ? "true" : undefined} className={cn("items-start whitespace-normal", tab.key === active && "bg-veil-raised")}>
              <TabIcon tab={tab} className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="block break-words">{label}</span>
                <span className="block text-2xs text-faint">{state ? `${kind} · ${state}` : kind}</span>
              </span>
              {status && STATUS_DOT[status] ? <span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", STATUS_DOT[status])} aria-label={TAB_STATUS_LABEL[status]} /> : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
