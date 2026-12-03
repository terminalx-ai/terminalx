import { lazy, memo, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { joinKeycaps } from "@/lib/shortcuts";
import { cn } from "@/lib/cn";
import { useShortcut } from "@/lib/hotkeys";
import { openRowTab, peerEditor, tabNodeId, tabPanelId, useTabRow, type PeerTab, type TabRow } from "@/lib/sessionTabs";
import { moveTabToNewPane, moveTabToPane, nextPane } from "@/lib/tabActions";
import { MAX_PANES, minPaneSize, panesOf, paneSizesOf, saveTabLayout, selectPaneTab, tabKey, withPaneSizes } from "@/lib/tabLayouts";
import { tabViewIn } from "@/lib/tabFront";
import { toggleTabView, useTabViews } from "@/lib/tabViews";
import { isTerminalTab } from "@/lib/tabFront";
import { useShortcutKeys } from "@/lib/hotkeys";
import { Kbd } from "@/components/ui/tooltip";
import { MessageSquare, SquareTerminal } from "@/icons";
import type { TabEntry } from "@/types/session";
import { localRemovableWorkspace } from "@/lib/workspaceRemoval";
import { useTerminals, type SelectedSessionTab } from "@/lib/terminal";
import type { SessionEntry } from "@/types/session";
import type { CloudSessionModel } from "@/lib/cloudSession";
import { EnvironmentNotice } from "@/components/terminal/EnvironmentNotice";
import { TerminalView } from "@/components/terminal/TerminalView";
import { CloudTerminalPane } from "@/components/cloud/CloudTerminalPane";
import { EmptySession } from "./EmptySession";
import { TabView } from "./TabView";
import { TabActions } from "./TabStrip";
import { WorkspaceTabStrip, stripTabId } from "./WorkspaceTabStrip";

const BrowserView = lazy(() => import("@/components/browser/BrowserView").then((m) => ({ default: m.BrowserView })));
const ReviewTab = lazy(() => import("@/components/editor/EditorSplit").then((m) => ({ default: m.ReviewTab })));

/** Stable, keyed tab bodies share a grid: moving a tab never remounts its chat,
 * composer or xterm. Both visible terminals observe their own changing boxes. */
/**
 * The switch at the right end of a pane's tab strip (PRO-381, screen 03.14):
 * a terminal icon and the configured shortcut over a chat, and a chat icon to switch back. A tab that
 * is a terminal (#437) offers it only when it held a conversation.
 */
export function TerminalViewSwitch({ session, tab, onToggle }: { session: SessionEntry; tab: TabEntry; /** A remote tab's switch, through its runtime (`RemoteTabs.terminalView`); a local tab's is `toggleTabView`. */ onToggle?: () => void }) {
  const views = useTabViews();
  const keys = useShortcutKeys("session.toggleTerminalView");
  const terminal = isTerminalTab(tab);
  if (terminal && !tab.providerSessionId && !tab.history?.length) return null;
  const on = tabViewIn(views.views, tab) === "terminal";
  const label = terminal ? (on ? "Show the last conversation" : "Back to the terminal") : on ? "Back to chat" : "Show terminal view";
  return (
    <button type="button" data-testid="strip-terminal-view" aria-label={label} title={label} aria-pressed={on} disabled={!!views.switching[tab.id]}
      onClick={() => (onToggle ? onToggle() : void toggleTabView(session, tab))}
      className={cn("flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 text-xs text-faint outline-none hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60")}>
      {on ? <MessageSquare className="size-3.5" aria-hidden />
        : <>{keys.length > 0 && <Kbd>{joinKeycaps(keys)}</Kbd>}<SquareTerminal className="size-3.5" aria-hidden /></>}
    </button>
  );
}

/**
 * Shared with the header so switch placement follows the strips actually rendered.
 * `remoteRow`: a remote session's row (#1325), drawn from its runtime's tabs; a local session's is its workspace's.
 */
export function useWorkspacePaneLayout(session: SessionEntry, selected: SelectedSessionTab | null, strip: boolean, remoteRow?: TabRow | null) {
  const localRow = useTabRow(session);
  const row = remoteRow ?? localRow;
  const keys = row.tabs.map((tab) => tab.key);
  const selectedKey = selected ? tabKey(selected.kind, selected.id) : null;
  const panes = panesOf(row.layout, keys, selectedKey);
  const split = panes.length > 1;
  return { row, keys, selectedKey, panes, split, showStrip: strip || split };
}

/**
 * What a remote session's panes draw with (#1325): its tabs talk to the
 * runtime through `cloud.backend`, its shells are the runtime's terminals,
 * and its "+" and empty page are its own.
 */
export interface RemotePaneParts {
  cloud: CloudSessionModel;
  /** The "+" that ends the first pane's strip. */
  newTab: ReactNode;
  /** Shown while the session has no tab: the workspace's state, or its lock. */
  empty: ReactNode;
}

/** Defer mounting a hidden tab's body until it becomes active for the first time, then keep it alive across tab switches. */
export function LazyTabBody({ active, children }: { active: boolean; children: ReactNode }) {
  const [everActive, setEverActive] = useState(active);
  useEffect(() => {
    if (active) setEverActive(true);
  }, [active]);
  if (!everActive && !active) return null;
  return <>{children}</>;
}

export const WorkspacePanes = memo(function WorkspacePanes({ session, selected, strip, layout, selectionRequested, continuationOpen, remote }: {
  session: SessionEntry;
  selected: SelectedSessionTab | null;
  strip: boolean;
  layout: ReturnType<typeof useWorkspacePaneLayout>;
  selectionRequested: boolean;
  continuationOpen: boolean;
  remote?: RemotePaneParts;
}) {
  const { row, keys, selectedKey, panes, split, showStrip } = layout;
  const focused = panes.find((pane) => pane.tabs.includes(selectedKey ?? "")) ?? panes.find((pane) => pane.id === row.layout.focusedPane) ?? panes[0];
  const root = useRef<HTMLDivElement>(null);
  // A pane's id, or "new" for a new pane at the right.
  const [dragTarget, setDragTarget] = useState<string | null>(null);
  const target = useRef<typeof dragTarget>(null);
  const [resizing, setResizing] = useState<number[] | null>(null);
  const sizes = resizing?.length === panes.length ? resizing : paneSizesOf(row.layout, panes);
  // Where each pane starts, as a share of the width.
  const starts = sizes.map((_, at) => sizes.slice(0, at).reduce((sum, size) => sum + size, 0));
  const canOpenPane = panes.length < MAX_PANES && keys.length > 1;
  const views = useTabViews();
  const latest = useRef({ row, keys, selectedKey });
  latest.current = { row, keys, selectedKey };

  // Selections can come from the sidebar, new-tab commands, or the CLI as well
  // as the strips. Keep the other pane's active tab when following one.
  useLayoutEffect(() => {
    const { row, keys, selectedKey } = latest.current;
    if (selectionRequested && selectedKey && row.layout.panes?.length) saveTabLayout(row.workspace, selectPaneTab(row.layout, keys, selectedKey));
  }, [session.id, selectedKey, selectionRequested]);

  useEffect(() => { setResizing(null); }, [row.workspace]);

  const focusPane = (id: string) => {
    const pane = panes.find((pane) => pane.id === id);
    const tab = row.tabs.find((tab) => tab.key === pane?.active);
    if (tab && tab.key !== selectedKey) openRowTab(row, tab);
  };
  // The next pane in turn, from the last back to the first.
  useShortcut("session.focusOtherPane", () => {
    if (!split) return;
    focusPane(panes[(panes.indexOf(focused) + 1) % panes.length].id);
  });
  useShortcut("session.moveTabToOtherPane", () => {
    const tab = row.tabs.find((tab) => tab.key === selectedKey);
    const to = tab && nextPane(row, tab);
    if (tab && to) moveTabToPane(row, tab, to, selected);
  });

  const paneDrag = {
    move(tab: PeerTab, x: number, y: number) {
      const box = root.current?.getBoundingClientRect();
      let next: typeof dragTarget = null;
      if (box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) {
        const source = panes.find((pane) => pane.tabs.includes(tab.key));
        // The right edge opens a new pane while there is room for one.
        // Not for a pane's only tab: moving it would close one pane to open another.
        if (canOpenPane && (source?.tabs.length ?? 0) > 1 && x >= box.right - Math.min(64, box.width / (4 * panes.length))) next = "new";
        else if (split) {
          const share = (x - box.left) / box.width;
          const at = panes[starts.reduce((found, start, index) => (share >= start ? index : found), 0)].id;
          if (at !== source?.id) next = at;
        }
      }
      target.current = next;
      setDragTarget(next);
      return next !== null;
    },
    drop(tab: PeerTab) {
      if (!target.current) return false;
      if (target.current === "new") moveTabToNewPane(latest.current.row, tab, selected);
      else moveTabToPane(latest.current.row, tab, target.current, selected);
      return true;
    },
    cancel() { target.current = null; setDragTarget(null); },
  };
  const saveSizes = (next: number[]) => saveTabLayout(row.workspace, withPaneSizes(row.layout, panes, next));
  // The divider after pane `at` moved to `share` of the width: only the two panes beside it change.
  const resized = (at: number, share: number) => {
    const min = minPaneSize(panes.length);
    const pair = sizes[at] + sizes[at + 1];
    const left = Math.max(min, Math.min(pair - min, share - starts[at]));
    return sizes.map((size, index) => (index === at ? left : index === at + 1 ? pair - left : size));
  };
  const pointerShare = (x: number) => {
    const box = root.current!.getBoundingClientRect();
    return (x - box.left) / box.width;
  };
  const columns = sizes.map((size) => `minmax(0, ${size}fr)`).join(" 5px ");
  return (
    <div ref={root} data-testid="workspace-panes" className="relative grid min-h-0 min-w-0 flex-1 overflow-hidden"
      style={{ gridTemplateColumns: columns, gridTemplateRows: showStrip ? "auto minmax(0, 1fr)" : "minmax(0, 1fr)" }}>
      {showStrip && panes.map((pane, index) => (
        <div key={`strip-${pane.id}`} data-pane-id={pane.id} data-pane-focused={pane.id === focused.id} style={{ gridColumn: index * 2 + 1, gridRow: 1 }} className={cn("min-w-0", split && pane.id === focused.id && "bg-veil-raised")}>
          <WorkspaceTabStrip session={session} selected={row.tabs.find((tab) => tab.key === (split ? pane.active : selectedKey)) ?? null}
            paneRow={{ ...row, tabs: row.tabs.filter((tab) => pane.tabs.includes(tab.key)) }} paneDrag={paneDrag}
            trailing={strip && index === 0 ? (remote ? remote.newTab : <TabActions session={session} selected={selected} />) : undefined}
            readOnlyReason={remote ? remote.cloud.closeBlockedReason : undefined}
            accounts={!remote}
            end={(() => {
              const shown = row.tabs.find((tab) => tab.key === (split ? pane.active : selectedKey));
              if (shown?.kind !== "agent") return null;
              // A remote tab has the switch only while its runtime serves the agent's terminal; the header says why when it does not.
              const toggle = row.remote ? row.remote.terminalView(shown.tab) : undefined;
              if (toggle === null) return null;
              return <TerminalViewSwitch session={row.sessions.find((owner) => owner.id === shown.sessionId) ?? session} tab={shown.tab} onToggle={toggle} />;
            })()} />
        </div>
      ))}
      {panes.slice(1).map((pane, at) => {
        // The divider between pane `at` and the one after it.
        const edge = starts[at + 1];
        return <div key={`divider-${pane.id}`} role="separator" aria-label={panes.length === 2 ? "Resize tab panes" : `Resize tab panes ${at + 1} and ${at + 2}`} aria-orientation="vertical"
          aria-valuemin={Math.round((starts[at] + minPaneSize(panes.length)) * 100)} aria-valuemax={Math.round((starts[at] + sizes[at] + sizes[at + 1] - minPaneSize(panes.length)) * 100)} aria-valuenow={Math.round(edge * 100)} tabIndex={0}
          className="z-20 cursor-col-resize touch-none bg-hairline hover:bg-ring/40 focus-visible:bg-ring/40 outline-none" style={{ gridColumn: at * 2 + 2, gridRow: "1 / -1" }}
          onPointerDown={(event) => { if (event.button !== 0) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); setResizing(sizes); }}
          onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) setResizing(resized(at, pointerShare(event.clientX))); }}
          onPointerUp={(event) => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) return; saveSizes(resized(at, pointerShare(event.clientX))); event.currentTarget.releasePointerCapture(event.pointerId); setResizing(null); }}
          onPointerCancel={() => setResizing(null)} onLostPointerCapture={() => setResizing(null)}
          onKeyDown={(event) => {
            const pair = sizes[at] + sizes[at + 1];
            const share = event.key === "ArrowLeft" ? edge - 0.05 : event.key === "ArrowRight" ? edge + 0.05 : event.key === "Home" ? 0 : event.key === "End" ? 1 : null;
            if (share !== null) { event.preventDefault(); saveSizes(resized(at, share)); }
            else if (event.key === "Enter") { event.preventDefault(); saveSizes(resized(at, starts[at] + pair / 2)); }
          }} onDoubleClick={() => saveSizes(resized(at, starts[at] + (sizes[at] + sizes[at + 1]) / 2))} />;
      })}
      {row.tabs.map((tab) => {
        const index = Math.max(0, panes.findIndex((pane) => pane.tabs.includes(tab.key)));
        const pane = panes[index];
        const active = tab.key === (split ? pane.active : selectedKey);
        const owner = row.sessions.find((owner) => owner.id === tab.sessionId) ?? session;
        // Single-pane empty sessions keep their own empty page, even when siblings have tabs.
        return <div key={tab.key} id={tabPanelId(tab)} role="tabpanel" aria-labelledby={(showStrip ? stripTabId : tabNodeId)(tab)} aria-hidden={!active}
          data-pane-id={pane.id} className={cn("relative flex min-h-0 min-w-0 flex-col overflow-hidden", !active && "invisible pointer-events-none")}
          style={{ gridColumn: index * 2 + 1, gridRow: showStrip ? 2 : 1 }}
          onPointerDownCapture={() => { if (active) focusPane(pane.id); }} onFocusCapture={() => { if (active) focusPane(pane.id); }}>
          {tab.kind === "agent" && remote ? (
            <LazyTabBody active={active}>
              <TabView session={owner} tab={tab.tab} active={active} focused={active && pane.id === focused.id} continuationOpen={continuationOpen}
                backend={remote.cloud.backend} gitSource={remote.cloud.gitSource} workspace={remote.cloud.removableWorkspace} />
            </LazyTabBody>
          ) : tab.kind === "agent" ? (
            <LazyTabBody active={active}>
              <EnvironmentNotice id={tab.tab.pane ?? `tab:${tab.id}`} active={active && tabViewIn(views.views, tab.tab) !== "terminal"} />
              <TabView session={owner} tab={tab.tab} active={active} focused={active && pane.id === focused.id} continuationOpen={continuationOpen} workspace={localRemovableWorkspace(owner)} />
            </LazyTabBody>
          ) : tab.kind === "terminal" && remote ? (
            <RemoteTerminal cloud={remote.cloud} id={tab.id} active={active} />
          ) : tab.kind === "terminal" ? <>
            <TerminalView id={tab.id} visible={active} focused={active && pane.id === focused.id} moveToDock />
            {tab.pane.exited && <div className="absolute bottom-2 left-3 rounded-md bg-popover px-2 py-1 text-2xs text-muted-foreground hairline">Process exited{tab.pane.exitCode != null ? ` (${tab.pane.exitCode})` : ""}.</div>}
          </> : tab.kind === "review" ? <Suspense fallback={null}><ReviewTab entry={peerEditor(tab)} visible={active} focused={active && pane.id === focused.id} embedded /></Suspense>
          : active ? <Suspense fallback={null}><BrowserView session={session} page={tab.page} active={active} /></Suspense> : null}
        </div>;
      })}
      {!selected && !split && <div className="flex min-h-0 flex-col" style={{ gridColumn: 1, gridRow: showStrip ? 2 : 1 }}>{remote ? remote.empty : <EmptySession session={session} />}</div>}
      {dragTarget && <div data-testid="pane-drop-preview" className="pointer-events-none absolute inset-y-0 z-30 flex items-center justify-center border-2 border-ring bg-ring/10 text-sm font-medium"
        style={(() => {
          if (dragTarget === "new") return { right: 0, width: `${100 / (panes.length + 1)}%` };
          const at = Math.max(0, panes.findIndex((pane) => pane.id === dragTarget));
          return { left: `${starts[at] * 100}%`, width: `${sizes[at] * 100}%` };
        })()}>{dragTarget === "new" ? "Split right" : "Move to pane"}</div>}
    </div>
  );
});

/** A runtime's shell (or a local synced-folder PTY) in a pane. */
function RemoteTerminal({ cloud, id, active }: { cloud: CloudSessionModel; id: string; active: boolean }) {
  const terminal = cloud.terminals.find((candidate) => candidate.id === id);
  const localPane = useTerminals().panes.find((pane) => pane.id === id);
  if (!active) return null;
  if (localPane && !terminal) {
    return (
      <>
        <TerminalView id={localPane.id} visible={active} shell />
        {localPane.exited && (
          <div className="absolute bottom-2 left-3 rounded-md bg-popover px-2 py-1 text-2xs text-muted-foreground hairline">
            Process exited{localPane.exitCode != null ? ` (${localPane.exitCode})` : ""}.
          </div>
        )}
      </>
    );
  }
  if (!terminal || !cloud.client) return null;
  return (
    <CloudTerminalPane
      workspace={cloud.workspaceKey}
      terminal={terminal}
      client={cloud.client}
      connected={cloud.connected}
      manage={cloud.manage}
      mayControl={cloud.mayControlTerminals}
      you={cloud.collab.live ? cloud.collab.you : null}
      base={cloud.terminalBase}
    />
  );
}
