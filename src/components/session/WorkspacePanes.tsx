import { lazy, memo, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { joinKeycaps } from "@/lib/shortcuts";
import { cn } from "@/lib/cn";
import { useShortcut } from "@/lib/hotkeys";
import { openRowTab, peerEditor, tabNodeId, tabPanelId, useTabRow, type PeerTab, type TabRow } from "@/lib/sessionTabs";
import { moveTabToPane, otherPane } from "@/lib/tabActions";
import { paneRatio, panesOf, saveTabLayout, selectPaneTab, tabKey } from "@/lib/tabLayouts";
import { tabViewIn } from "@/lib/tabFront";
import { toggleTabView, useTabViews } from "@/lib/tabViews";
import { isTerminalTab } from "@/lib/tabFront";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { useShortcutKeys } from "@/lib/hotkeys";
import { Kbd } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import {
  ArrowLeftRight,
  Columns2,
  FileDiff,
  Globe,
  Maximize2,
  MessageSquare,
  Minimize2,
  Network,
  Plus,
  Rows2,
  SquareTerminal,
  X,
} from "@/icons";
import type { TabEntry } from "@/types/session";
import { localRemovableWorkspace } from "@/lib/workspaceRemoval";
import { openTerminal, useTerminals, type SelectedSessionTab } from "@/lib/terminal";
import { openBrowserPage, pagesFor, useBrowser } from "@/lib/browser";
import { useActiveSwarmId } from "@/lib/swarmCommand";
import { useReducedMotion } from "@/lib/reducedMotion";
import { useTabLogEvents } from "@/lib/agentEvents";
import type { SessionEntry } from "@/types/session";
import type { CloudSessionModel } from "@/lib/cloudSession";
import { EnvironmentNotice } from "@/components/terminal/EnvironmentNotice";
import { TerminalView } from "@/components/terminal/TerminalView";
import { CloudTerminalPane } from "@/components/cloud/CloudTerminalPane";
import { SplitPaneTree, type SplitPaneRenderContext } from "@/components/layout/SplitPaneTree";
import {
  countPaneLeaves,
  focusPane as focusTreePane,
  getPaneLeaves,
  swapPanes,
  type PaneKind,
  type PaneLeafNode,
  type SplitDirection,
} from "@/lib/paneTree";
import {
  createSplitPaneLeaf,
  defaultPaneTitle,
  openWorkspaceSplitPane,
  setWorkspaceSplitTree,
  updateWorkspaceSplitLeaf,
  useWorkspaceSplitTree,
} from "@/lib/workspaceSplitTree";
import { EmptySession } from "./EmptySession";
import { TabView } from "./TabView";
import { TabActions } from "./TabStrip";
import { WorkspaceTabStrip, stripTabId } from "./WorkspaceTabStrip";

const BrowserView = lazy(() => import("@/components/browser/BrowserView").then((m) => ({ default: m.BrowserView })));
const ReviewTab = lazy(() => import("@/components/editor/EditorSplit").then((m) => ({ default: m.ReviewTab })));
const ChangesPanel = lazy(() => import("@/components/changes/ChangesPanel").then((m) => ({ default: m.ChangesPanel })));
const LiveSwarmBoard = lazy(() =>
  import("@/components/orchestration/LiveSwarmBoard").then((m) => ({ default: m.LiveSwarmBoard })),
);

type SplitPanePresetId = "terminal" | "diff" | "preview" | "swarm" | "chat";

interface SplitPanePreset {
  readonly id: SplitPanePresetId;
  readonly kind: PaneKind;
  readonly label: string;
  readonly title?: string;
  readonly payload?: Record<string, unknown>;
}

const SPLIT_PANE_PRESETS: readonly SplitPanePreset[] = [
  { id: "terminal", kind: "terminal", label: "Terminal" },
  { id: "diff", kind: "diff", label: "Diff" },
  { id: "preview", kind: "preview", label: "Preview", title: "Preview" },
  { id: "swarm", kind: "preview", label: "Swarm", title: "Swarm", payload: { surface: "swarm" } },
  { id: "chat", kind: "chat", label: "Chat" },
];

function isSwarmLeaf(leaf: Pick<PaneLeafNode, "kind" | "payload">): boolean {
  return leaf.kind === "preview" && leaf.payload?.surface === "swarm";
}

function PaneKindIcon({
  kind,
  swarm = false,
  className = "size-3.5 shrink-0",
}: {
  kind: PaneKind;
  swarm?: boolean;
  className?: string;
}) {
  if (swarm) return <Network className={className} aria-hidden />;
  if (kind === "terminal") return <SquareTerminal className={className} aria-hidden />;
  if (kind === "diff") return <FileDiff className={className} aria-hidden />;
  if (kind === "preview" || kind === "browser") return <Globe className={className} aria-hidden />;
  return <MessageSquare className={className} aria-hidden />;
}

function createPresetLeaf(preset: SplitPanePreset): PaneLeafNode {
  return createSplitPaneLeaf(preset.kind, {
    title: preset.title,
    payload: preset.payload ? { ...preset.payload } : undefined,
  });
}

/**
 * Dropdown trigger to enter or extend multi-pane `SplitPaneTree` layout mode
 * (PRO-613), allowing horizontal/vertical splits across Chat, Terminal, Diff,
 * Preview, and Swarm panes.
 */
export function SplitPaneMenuButton({
  workspace,
  initialKind = "chat",
  initialTitle,
  initialPayload,
  className,
}: {
  workspace: string;
  initialKind?: PaneKind;
  initialTitle?: string;
  initialPayload?: Record<string, unknown>;
  className?: string;
}) {
  const splitTree = useWorkspaceSplitTree(workspace);
  const leafCount = splitTree ? countPaneLeaves(splitTree.root) : 0;

  const triggerSplit = (direction: SplitDirection, preset: SplitPanePreset) => {
    openWorkspaceSplitPane(workspace, {
      initialKind,
      initialTitle,
      initialPayload,
      direction,
      newKind: preset.kind,
      newTitle: preset.title,
      newPayload: preset.payload ? { ...preset.payload } : undefined,
    });
  };

  const triggerSwapFocused = () => {
    if (!splitTree) return;
    const leaves = getPaneLeaves(splitTree.root);
    if (leaves.length < 2) return;
    const index = leaves.findIndex((leaf) => leaf.id === splitTree.focusedPaneId);
    const current = index >= 0 ? leaves[index] : leaves[0];
    const nextLeaf = leaves[((index >= 0 ? index : 0) + 1) % leaves.length];
    if (!current || !nextLeaf || current.id === nextLeaf.id) return;
    setWorkspaceSplitTree(workspace, swapPanes(splitTree, current.id, nextLeaf.id));
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="split-pane-trigger"
          aria-label="Split pane"
          title={splitTree ? `Split pane (${leafCount} panes)` : "Split pane"}
          aria-pressed={splitTree !== null}
          className={cn(
            "relative flex h-7 items-center justify-center rounded-md px-1.5 text-xs text-faint outline-none transition-colors hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
            splitTree !== null && "bg-veil-strong text-foreground",
            className,
          )}
        >
          <Columns2 className="size-3.5" aria-hidden />
          {splitTree !== null && (
            <span
              aria-hidden
              className="absolute right-1 top-1 size-1.5 rounded-full bg-accent"
            />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        {splitTree !== null && (
          <>
            <DropdownMenuLabel className="flex items-center justify-between gap-2">
              <span>Workbench split</span>
              <span className="rounded-full border border-hairline bg-well px-1.5 py-0.5 font-mono text-3xs tabular-nums text-muted-foreground">
                {leafCount} {leafCount === 1 ? "pane" : "panes"}
              </span>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuLabel>Split horizontally</DropdownMenuLabel>
        {SPLIT_PANE_PRESETS.map((preset) => (
          <DropdownMenuItem
            key={`h-${preset.id}`}
            data-testid={`split-horizontal-${preset.id}`}
            onSelect={() => triggerSplit("horizontal", preset)}
          >
            <PaneKindIcon kind={preset.kind} swarm={preset.id === "swarm"} className="size-3.5 text-muted-foreground" />
            <span className="flex-1">Split right · {preset.label}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Split vertically</DropdownMenuLabel>
        {SPLIT_PANE_PRESETS.map((preset) => (
          <DropdownMenuItem
            key={`v-${preset.id}`}
            data-testid={`split-vertical-${preset.id}`}
            onSelect={() => triggerSplit("vertical", preset)}
          >
            <PaneKindIcon kind={preset.kind} swarm={preset.id === "swarm"} className="size-3.5 text-muted-foreground" />
            <span className="flex-1">Split down · {preset.label}</span>
          </DropdownMenuItem>
        ))}
        {splitTree !== null && (
          <>
            <DropdownMenuSeparator />
            {leafCount > 1 && (
              <DropdownMenuItem
                data-testid="split-swap-focused"
                onSelect={triggerSwapFocused}
              >
                <ArrowLeftRight />
                Swap focused pane
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              data-testid="split-exit-layout"
              onSelect={() => setWorkspaceSplitTree(workspace, null)}
            >
              <X />
              Exit split layout
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SplitDiffPaneBody({
  session,
  activeAgentTab,
  remote,
}: {
  session: SessionEntry;
  activeAgentTab: TabEntry | null;
  remote?: RemotePaneParts;
}) {
  const log = useTabLogEvents(
    remote ? remote.cloud.backend.logSessionId : session.id,
    activeAgentTab?.id ?? "",
  );
  const live = activeAgentTab?.status === "in_progress" || activeAgentTab?.status === "waiting";
  return (
    <Suspense fallback={<div className="p-3 text-xs text-muted-foreground">Loading diff…</div>}>
      <ChangesPanel
        sessionId={session.id}
        cwd={remote ? remote.cloud.root : session.cwd}
        reviewTabId={activeAgentTab?.id ?? null}
        source={remote?.cloud.gitSource}
        events={log.events}
        version={log.version}
        active
        live={live}
      />
    </Suspense>
  );
}

function SplitTerminalPaneBody({
  workspace,
  leaf,
  session,
  row,
  focused,
  remote,
}: {
  workspace: string;
  leaf: PaneLeafNode;
  session: SessionEntry;
  row: TabRow;
  focused: boolean;
  remote?: RemotePaneParts;
}) {
  const [opening, setOpening] = useState(false);
  const boundId = typeof leaf.payload?.terminalId === "string" ? leaf.payload.terminalId : null;
  const fallbackTab = row.tabs.find((tab) => tab.kind === "terminal");
  const terminalId = boundId ?? fallbackTab?.id ?? null;

  if (terminalId) {
    if (remote) {
      return <RemoteTerminal cloud={remote.cloud} id={terminalId} active />;
    }
    return <TerminalView id={terminalId} visible focused={focused} shell />;
  }

  return (
    <div
      data-testid={`split-terminal-empty-${leaf.id}`}
      className="flex flex-1 flex-col items-center justify-center gap-2.5 p-6 text-center text-xs text-muted-foreground"
    >
      <span className="flex size-9 items-center justify-center rounded-lg border border-hairline bg-well text-faint shadow-surface">
        <SquareTerminal className="size-4" aria-hidden />
      </span>
      <div className="space-y-0.5">
        <p className="font-medium text-foreground">No shell terminal attached</p>
        <p className="text-2xs text-muted-foreground">Start a shell in this workspace to run commands side by side.</p>
      </div>
      {!remote && (
        <Button
          size="xs"
          variant="secondary"
          disabled={opening}
          data-testid={`split-open-terminal-${leaf.id}`}
          onClick={() => {
            setOpening(true);
            void openTerminal(session.id, session.cwd)
              .then((pane) => {
                updateWorkspaceSplitLeaf(workspace, leaf.id, {
                  title: pane.title ?? "Terminal",
                  payload: { terminalId: pane.id },
                });
              })
              .catch(() => {})
              .finally(() => setOpening(false));
          }}
        >
          <Plus className="size-3" aria-hidden />
          {opening ? "Opening terminal…" : "Open shell terminal"}
        </Button>
      )}
    </div>
  );
}

function SplitPreviewPaneBody({
  workspace,
  leaf,
  session,
  remote,
}: {
  workspace: string;
  leaf: PaneLeafNode;
  session: SessionEntry;
  remote?: RemotePaneParts;
}) {
  const [opening, setOpening] = useState(false);
  const browser = useBrowser();
  const workspacePages = remote ? [] : pagesFor(browser.pages, session.cwd);
  const boundPageId = typeof leaf.payload?.pageId === "string" ? leaf.payload.pageId : null;
  const page =
    (boundPageId ? workspacePages.find((candidate) => candidate.id === boundPageId) : undefined) ??
    workspacePages[0] ??
    null;

  if (page) {
    return (
      <Suspense fallback={<div className="p-3 text-xs text-muted-foreground">Loading preview…</div>}>
        <BrowserView session={session} page={page} active compact />
      </Suspense>
    );
  }

  return (
    <div
      data-testid={`split-preview-empty-${leaf.id}`}
      className="flex flex-1 flex-col items-center justify-center gap-2.5 p-6 text-center text-xs text-muted-foreground"
    >
      <span className="flex size-9 items-center justify-center rounded-lg border border-hairline bg-well text-faint shadow-surface">
        <Globe className="size-4" aria-hidden />
      </span>
      <div className="space-y-0.5">
        <p className="font-medium text-foreground">No live preview open</p>
        <p className="text-2xs text-muted-foreground">
          {remote
            ? "Open a forwarded port from the side panel to preview this cloud workspace."
            : "Launch an embedded preview pane to inspect UI changes alongside your chat."}
        </p>
      </div>
      {!remote && (
        <Button
          size="xs"
          variant="secondary"
          disabled={opening}
          data-testid={`split-open-preview-${leaf.id}`}
          onClick={() => {
            setOpening(true);
            void openBrowserPage(session.cwd)
              .then((pageId) => {
                updateWorkspaceSplitLeaf(workspace, leaf.id, {
                  title: "Preview",
                  payload: { pageId },
                });
              })
              .catch(() => {})
              .finally(() => setOpening(false));
          }}
        >
          <Plus className="size-3" aria-hidden />
          {opening ? "Opening preview…" : "Open preview"}
        </Button>
      )}
    </div>
  );
}

function SplitSwarmPaneBody({ leaf }: { leaf: PaneLeafNode }) {
  const activeSwarmId = useActiveSwarmId();
  const boundSwarmId = typeof leaf.payload?.swarmId === "string" ? leaf.payload.swarmId : null;
  const effectiveSwarmId = boundSwarmId ?? activeSwarmId;

  return (
    <div
      data-testid={`split-swarm-pane-${leaf.id}`}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-chat p-2.5"
    >
      <Suspense fallback={<div className="p-3 text-xs text-muted-foreground">Loading swarm board…</div>}>
        <LiveSwarmBoard swarmId={effectiveSwarmId} className="min-h-0 flex-1" />
      </Suspense>
    </div>
  );
}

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
  const chatTerminalHandoffEnabled = useExperimentalSettings(!onToggle)?.experimentalChatTerminalHandoff === true;
  const terminal = isTerminalTab(tab);
  if (terminal && !tab.providerSessionId && !tab.history?.length) return null;
  const on = tabViewIn(views.views, tab) === "terminal";
  if (!chatTerminalHandoffEnabled && !on) return null;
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
  const split = panes.length === 2;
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
  const [dragTarget, setDragTarget] = useState<"left" | "right" | null>(null);
  const target = useRef<typeof dragTarget>(null);
  const [resizing, setResizing] = useState<number | null>(null);
  const ratio = resizing ?? paneRatio(row.layout);
  const views = useTabViews();
  const reducedMotion = useReducedMotion();
  const splitTree = useWorkspaceSplitTree(row.workspace);
  const latest = useRef({ row, keys, selectedKey });
  latest.current = { row, keys, selectedKey };

  // Selections can come from the sidebar, new-tab commands, or the CLI as well
  // as the strips. Keep the other pane's active tab when following one.
  useLayoutEffect(() => {
    const { row, keys, selectedKey } = latest.current;
    if (selectionRequested && selectedKey && row.layout.panes?.length) saveTabLayout(row.workspace, selectPaneTab(row.layout, keys, selectedKey));
  }, [session.id, selectedKey, selectionRequested]);

  useEffect(() => { setResizing(null); }, [row.workspace]);

  const focusPane = (id: "left" | "right") => {
    const pane = panes.find((pane) => pane.id === id);
    const tab = row.tabs.find((tab) => tab.key === pane?.active);
    if (tab && tab.key !== selectedKey) openRowTab(row, tab);
  };
  useShortcut("session.focusOtherPane", () => {
    if (splitTree !== null) {
      const leaves = getPaneLeaves(splitTree.root);
      if (leaves.length < 2) return;
      const index = leaves.findIndex((leaf) => leaf.id === splitTree.focusedPaneId);
      const nextLeaf = leaves[((index >= 0 ? index : 0) + 1) % leaves.length];
      if (nextLeaf) setWorkspaceSplitTree(row.workspace, focusTreePane(splitTree, nextLeaf.id));
      return;
    }
    const other = panes.find((pane) => pane.id !== focused.id);
    if (other) focusPane(other.id);
  });
  useShortcut("session.moveTabToOtherPane", () => {
    if (splitTree !== null) {
      const leaves = getPaneLeaves(splitTree.root);
      if (leaves.length < 2) return;
      const index = leaves.findIndex((leaf) => leaf.id === splitTree.focusedPaneId);
      const current = index >= 0 ? leaves[index] : leaves[0];
      const nextLeaf = leaves[((index >= 0 ? index : 0) + 1) % leaves.length];
      if (current && nextLeaf && current.id !== nextLeaf.id) {
        setWorkspaceSplitTree(row.workspace, swapPanes(splitTree, current.id, nextLeaf.id));
      }
      return;
    }
    const tab = row.tabs.find((tab) => tab.key === selectedKey);
    if (tab) moveTabToPane(row, tab, otherPane(row, tab), selected);
  });

  const paneDrag = {
    move(tab: PeerTab, x: number, y: number) {
      const box = root.current?.getBoundingClientRect();
      let next: typeof dragTarget = null;
      if (box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) {
        const source = panes.find((pane) => pane.tabs.includes(tab.key));
        if (!split && keys.length > 1 && x >= box.right - Math.min(64, box.width / 4)) next = "right";
        else if (split) {
          const at = x < box.left + box.width * ratio ? panes[0].id : panes[1].id;
          if (at !== source?.id) next = at;
        }
      }
      target.current = next;
      setDragTarget(next);
      return next !== null;
    },
    drop(tab: PeerTab) {
      if (!target.current) return false;
      moveTabToPane(latest.current.row, tab, target.current, selected);
      return true;
    },
    cancel() { target.current = null; setDragTarget(null); },
  };
  const saveRatio = (value: number) => saveTabLayout(row.workspace, { ...row.layout, splitRatio: Math.max(0.2, Math.min(0.8, value)) });
  const pointerRatio = (x: number) => {
    const box = root.current!.getBoundingClientRect();
    return Math.max(0.2, Math.min(0.8, (x - box.left) / box.width));
  };

  const activeAgentPeer =
    row.tabs.find((tab) => tab.kind === "agent" && tab.key === selectedKey) ??
    row.tabs.find((tab) => tab.kind === "agent");
  const activeAgentTab = activeAgentPeer?.kind === "agent" ? activeAgentPeer.tab : (session.tabs.find((t) => t.id === session.activeTab) ?? session.tabs[0] ?? null);
  const activeAgentOwner = activeAgentPeer ? (row.sessions.find((owner) => owner.id === activeAgentPeer.sessionId) ?? session) : session;

  if (splitTree !== null) {
    const renderSplitLeaf = (leaf: PaneLeafNode, ctx: SplitPaneRenderContext) => {
      const swarmLeaf = isSwarmLeaf(leaf);
      const nextQuickKind: PaneKind =
        leaf.kind === "chat" ? "terminal" : leaf.kind === "terminal" ? "diff" : "terminal";
      const leafTabId = typeof leaf.payload?.tabId === "string" ? leaf.payload.tabId : null;
      const leafAgentPeer = leafTabId
        ? row.tabs.find((tab) => tab.kind === "agent" && tab.id === leafTabId)
        : activeAgentPeer;
      const leafTab = leafAgentPeer?.kind === "agent" ? leafAgentPeer.tab : activeAgentTab;
      const leafOwner = leafAgentPeer ? (row.sessions.find((owner) => owner.id === leafAgentPeer.sessionId) ?? session) : activeAgentOwner;
      const paneLabel = leaf.title ?? (swarmLeaf ? "Swarm" : defaultPaneTitle(leaf.kind));

      return (
        <div className="group/pane flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
          <div
            data-testid={`split-pane-header-${leaf.id}`}
            onDoubleClick={(e) => {
              if (!ctx.canClose) return;
              if ((e.target as Element).closest("button")) return;
              ctx.onToggleZoom();
            }}
            className={cn(
              "flex h-8 shrink-0 select-none items-center gap-1.5 border-b border-hairline px-2.5 text-xs",
              !reducedMotion && "transition-colors duration-150",
              ctx.isFocused
                ? "bg-raised/85 text-foreground"
                : "bg-well/45 text-muted-foreground hover:bg-well/70 hover:text-foreground",
            )}
          >
            {ctx.totalLeaves > 1 && (
              <span
                aria-hidden
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  !reducedMotion && "transition-colors duration-150",
                  ctx.isFocused ? "bg-accent" : "bg-hairline-strong",
                )}
              />
            )}
            <PaneKindIcon
              kind={leaf.kind}
              swarm={swarmLeaf}
              className={cn(
                "size-3.5 shrink-0",
                ctx.isFocused ? "text-foreground" : "text-faint",
              )}
            />
            <span className="min-w-0 flex-1 truncate font-medium tracking-tight">
              {paneLabel}
            </span>
            <div
              data-testid={`split-pane-actions-${leaf.id}`}
              className={cn(
                "flex shrink-0 items-center gap-0.5",
                !reducedMotion && "transition-opacity duration-150",
                ctx.isZoomed || !ctx.canClose
                  ? "opacity-100"
                  : ctx.isFocused
                    ? "opacity-65 group-hover/pane:opacity-100 group-focus-within/pane:opacity-100"
                    : "opacity-0 group-hover/pane:opacity-100 group-focus-within/pane:opacity-100",
              )}
            >
              <button
                type="button"
                data-testid={`split-pane-h-${leaf.id}`}
                aria-label="Split pane horizontally"
                title="Split right"
                onClick={(e) => {
                  e.stopPropagation();
                  ctx.onSplit("horizontal", createSplitPaneLeaf(nextQuickKind));
                }}
                className="grid size-6 place-items-center rounded-md text-faint outline-none transition-colors hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <Columns2 className="size-3.5" aria-hidden />
              </button>
              <button
                type="button"
                data-testid={`split-pane-v-${leaf.id}`}
                aria-label="Split pane vertically"
                title="Split down"
                onClick={(e) => {
                  e.stopPropagation();
                  ctx.onSplit("vertical", createSplitPaneLeaf(nextQuickKind));
                }}
                className="grid size-6 place-items-center rounded-md text-faint outline-none transition-colors hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <Rows2 className="size-3.5" aria-hidden />
              </button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    data-testid={`split-pane-add-${leaf.id}`}
                    aria-label="Add split pane"
                    title="Add pane…"
                    onClick={(e) => e.stopPropagation()}
                    className="grid size-6 place-items-center rounded-md text-faint outline-none transition-colors hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <Plus className="size-3.5" aria-hidden />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-48">
                  <DropdownMenuLabel>Split right</DropdownMenuLabel>
                  {SPLIT_PANE_PRESETS.map((preset) => (
                    <DropdownMenuItem
                      key={`leaf-h-${preset.id}`}
                      onSelect={() => ctx.onSplit("horizontal", createPresetLeaf(preset))}
                    >
                      <PaneKindIcon kind={preset.kind} swarm={preset.id === "swarm"} className="size-3.5 text-muted-foreground" />
                      {preset.label}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>Split down</DropdownMenuLabel>
                  {SPLIT_PANE_PRESETS.map((preset) => (
                    <DropdownMenuItem
                      key={`leaf-v-${preset.id}`}
                      onSelect={() => ctx.onSplit("vertical", createPresetLeaf(preset))}
                    >
                      <PaneKindIcon kind={preset.kind} swarm={preset.id === "swarm"} className="size-3.5 text-muted-foreground" />
                      {preset.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              {ctx.canSwap && !ctx.isZoomed && (
                <button
                  type="button"
                  data-testid={`split-pane-swap-${leaf.id}`}
                  aria-label="Swap pane"
                  title="Swap with next pane"
                  onClick={(e) => {
                    e.stopPropagation();
                    ctx.onSwapNext();
                  }}
                  className="grid size-6 place-items-center rounded-md text-faint outline-none transition-colors hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <ArrowLeftRight className="size-3.5" aria-hidden />
                </button>
              )}
              {ctx.canClose && (
                <button
                  type="button"
                  data-testid={`split-pane-zoom-${leaf.id}`}
                  aria-label={ctx.isZoomed ? "Restore pane" : "Zoom pane"}
                  aria-pressed={ctx.isZoomed}
                  title={ctx.isZoomed ? "Restore split layout" : "Zoom pane"}
                  onClick={(e) => {
                    e.stopPropagation();
                    ctx.onToggleZoom();
                  }}
                  className={cn(
                    "grid size-6 place-items-center rounded-md text-faint outline-none transition-colors hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
                    ctx.isZoomed && "bg-accent/15 text-accent hover:bg-accent/25 hover:text-accent",
                  )}
                >
                  {ctx.isZoomed ? <Minimize2 className="size-3.5" aria-hidden /> : <Maximize2 className="size-3.5" aria-hidden />}
                </button>
              )}
              {ctx.canClose ? (
                <button
                  type="button"
                  data-testid={`split-pane-close-${leaf.id}`}
                  aria-label="Close pane"
                  title="Close pane"
                  onClick={(e) => {
                    e.stopPropagation();
                    ctx.onClose();
                  }}
                  className="grid size-6 place-items-center rounded-md text-faint outline-none transition-colors hover:bg-destructive/15 hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <X className="size-3.5" aria-hidden />
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="split-pane-exit"
                  aria-label="Exit split view"
                  title="Exit split view"
                  onClick={(e) => {
                    e.stopPropagation();
                    setWorkspaceSplitTree(row.workspace, null);
                  }}
                  className="rounded-md border border-hairline bg-card px-2 py-0.5 text-2xs font-medium text-muted-foreground shadow-surface transition-colors hover:bg-veil-strong hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  Exit split
                </button>
              )}
            </div>
          </div>
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {leaf.kind === "diff" ? (
              <SplitDiffPaneBody session={session} activeAgentTab={activeAgentTab} remote={remote} />
            ) : leaf.kind === "terminal" ? (
              <SplitTerminalPaneBody
                workspace={row.workspace}
                leaf={leaf}
                session={session}
                row={row}
                focused={ctx.isFocused}
                remote={remote}
              />
            ) : swarmLeaf ? (
              <SplitSwarmPaneBody leaf={leaf} />
            ) : leaf.kind === "preview" || leaf.kind === "browser" ? (
              <SplitPreviewPaneBody
                workspace={row.workspace}
                leaf={leaf}
                session={session}
                remote={remote}
              />
            ) : leafTab ? (
              remote ? (
                <TabView
                  session={leafOwner}
                  tab={leafTab}
                  active
                  focused={ctx.isFocused}
                  continuationOpen={continuationOpen}
                  backend={remote.cloud.backend}
                  gitSource={remote.cloud.gitSource}
                  workspace={remote.cloud.removableWorkspace}
                />
              ) : (
                <>
                  <EnvironmentNotice id={leafTab.pane ?? `tab:${leafTab.id}`} active={tabViewIn(views.views, leafTab) !== "terminal"} />
                  <TabView
                    session={leafOwner}
                    tab={leafTab}
                    active
                    focused={ctx.isFocused}
                    continuationOpen={continuationOpen}
                    workspace={localRemovableWorkspace(leafOwner)}
                  />
                </>
              )
            ) : (
              remote ? remote.empty : <EmptySession session={session} />
            )}
          </div>
        </div>
      );
    };

    return (
      <div
        ref={root}
        data-testid="workspace-panes"
        data-split-mode="tree"
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <SplitPaneTree
          state={splitTree}
          onChange={(next) => setWorkspaceSplitTree(row.workspace, next)}
          renderPane={renderSplitLeaf}
          className="min-h-0 flex-1"
        />
      </div>
    );
  }

  return (
    <div ref={root} data-testid="workspace-panes" className="relative grid min-h-0 min-w-0 flex-1 overflow-hidden"
      style={{ gridTemplateColumns: split ? `minmax(0, ${ratio}fr) 5px minmax(0, ${1 - ratio}fr)` : "minmax(0, 1fr)", gridTemplateRows: showStrip ? "auto minmax(0, 1fr)" : "minmax(0, 1fr)" }}>
      {showStrip && panes.map((pane, index) => (
        <div key={`strip-${pane.id}`} data-pane-id={pane.id} data-pane-focused={pane.id === focused.id} style={{ gridColumn: index * 2 + 1, gridRow: 1 }} className={cn("min-w-0", split && pane.id === focused.id && "bg-veil-raised")}>
          <WorkspaceTabStrip session={session} selected={row.tabs.find((tab) => tab.key === (split ? pane.active : selectedKey)) ?? null}
            paneRow={{ ...row, tabs: row.tabs.filter((tab) => pane.tabs.includes(tab.key)) }} paneDrag={paneDrag}
            trailing={strip && index === 0 ? (remote ? remote.newTab : <TabActions session={session} selected={selected} />) : undefined}
            readOnlyReason={remote ? remote.cloud.closeBlockedReason : undefined}
            accounts={!remote}
            end={(() => {
              const shown = row.tabs.find((tab) => tab.key === (split ? pane.active : selectedKey));
              const viewSwitch = (() => {
                if (shown?.kind !== "agent") return null;
                // A remote tab has the switch only while its runtime serves the agent's terminal; the header says why when it does not.
                const toggle = row.remote ? row.remote.terminalView(shown.tab) : undefined;
                if (toggle === null) return null;
                return <TerminalViewSwitch session={row.sessions.find((owner) => owner.id === shown.sessionId) ?? session} tab={shown.tab} onToggle={toggle} />;
              })();
              const splitTrigger = index === 0 ? (
                <SplitPaneMenuButton
                  workspace={row.workspace}
                  initialKind={shown?.kind === "terminal" ? "terminal" : shown?.kind === "browser" ? "preview" : "chat"}
                  initialTitle={shown?.kind === "agent" ? (shown.tab.title?.trim() || undefined) : shown?.kind === "browser" ? "Preview" : undefined}
                  initialPayload={
                    shown?.kind === "terminal"
                      ? { terminalId: shown.id }
                      : shown?.kind === "agent"
                        ? { tabId: shown.id }
                        : shown?.kind === "browser"
                          ? { pageId: shown.id }
                          : undefined
                  }
                />
              ) : null;
              if (!viewSwitch && !splitTrigger) return null;
              return (
                <div className="flex shrink-0 items-center gap-0.5">
                  {viewSwitch}
                  {splitTrigger}
                </div>
              );
            })()} />
        </div>
      ))}
      {split && (
        <div
          role="separator"
          aria-label="Resize tab panes"
          aria-orientation="vertical"
          aria-valuemin={20}
          aria-valuemax={80}
          aria-valuenow={Math.round(ratio * 100)}
          title="Drag to resize · Double-click to reset 50/50"
          data-dragging={resizing !== null ? "true" : "false"}
          tabIndex={0}
          className="group/divider relative z-20 flex cursor-col-resize select-none touch-none items-center justify-center outline-none"
          style={{ gridColumn: 2, gridRow: "1 / -1" }}
          onPointerDown={(event) => { if (event.button !== 0) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); setResizing(ratio); }}
          onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) setResizing(pointerRatio(event.clientX)); }}
          onPointerUp={(event) => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) return; saveRatio(pointerRatio(event.clientX)); event.currentTarget.releasePointerCapture(event.pointerId); setResizing(null); }}
          onPointerCancel={() => setResizing(null)}
          onLostPointerCapture={() => setResizing(null)}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 0.15 : 0.05;
            const value =
              event.key === "ArrowLeft"
                ? ratio - step
                : event.key === "ArrowRight"
                  ? ratio + step
                  : event.key === "Home"
                    ? 0.2
                    : event.key === "End"
                      ? 0.8
                      : event.key === "Enter" || event.key === "0"
                        ? 0.5
                        : null;
            if (value !== null) { event.preventDefault(); saveRatio(value); }
          }}
          onDoubleClick={() => saveRatio(0.5)}
        >
          <span
            aria-hidden
            className={cn(
              "pointer-events-none h-full w-px bg-hairline",
              !reducedMotion && "transition-[width,background-color] duration-150",
              resizing !== null
                ? "w-[2px] bg-accent"
                : "group-hover/divider:w-[2px] group-hover/divider:bg-accent/80 group-focus-visible/divider:w-[2px] group-focus-visible/divider:bg-accent",
            )}
          />
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute left-1/2 top-1/2 h-7 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full border border-hairline-strong bg-popover opacity-0 shadow-surface",
              !reducedMotion && "transition-opacity duration-150",
              resizing !== null
                ? "border-accent bg-accent opacity-100"
                : "group-hover/divider:opacity-90 group-focus-visible/divider:border-accent group-focus-visible/divider:bg-accent group-focus-visible/divider:opacity-100",
            )}
          />
        </div>
      )}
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
      {dragTarget && (
        <div
          data-testid="pane-drop-preview"
          className="pointer-events-none absolute inset-y-0 z-30 flex items-center justify-center border border-accent/60 bg-accent/10 backdrop-blur-[1px]"
          style={dragTarget === "right" ? { right: 0, width: split ? `${(1 - ratio) * 100}%` : "50%" } : { left: 0, width: `${ratio * 100}%` }}
        >
          <span className="rounded-lg border border-hairline bg-popover/95 px-3 py-1.5 text-xs font-medium text-popover-foreground shadow-card">
            {split ? "Move to pane" : "Split right"}
          </span>
        </div>
      )}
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
