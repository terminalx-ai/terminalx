import { lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { joinKeycaps, bindingText } from "@/lib/shortcuts";
import { cn } from "@/lib/cn";
import { useShortcut } from "@/lib/hotkeys";
import { openRowTab, peerEditor, tabNodeId, tabPanelId, useSessionSwarmTabFilter, useTabRow, visibleSessionStripTabs, type PeerTab, type TabRow } from "@/lib/sessionTabs";
import { moveTabToNewPane, moveTabToPane, nextPane } from "@/lib/tabActions";
import { MAX_PANES, minPaneSize, panesOf, paneSizesOf, saveTabLayout, selectPaneTab, tabKey, withPaneSizes } from "@/lib/tabLayouts";
import { activeChatTabIdForSession, isTerminalTab, tabViewIn } from "@/lib/tabFront";
import { toggleTabView, useTabViews } from "@/lib/tabViews";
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
  Columns3,
  Ellipsis,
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
import { runTerminalOpen } from "@/lib/errorToasts";
import { openTerminal, selectSessionTab, useTerminals, type SelectedSessionTab } from "@/lib/terminal";
import { setActiveTab } from "@/lib/sessions";
import { appendToDraftAndFocus } from "@/lib/drafts";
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
  createPaneTree,
  findPaneLeaf,
  focusPane as focusTreePane,
  getPaneLeaves,
  splitPane,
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

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

/**
 * Open a 2-way (Chat | Diff) or 3-way (Chat | Diff | Terminal) workbench split
 * layout for `workspace`.
 */
function openSplitPresetLayout(
  workspace: string,
  layout: "2way" | "3way",
  initial: {
    initialKind?: PaneKind;
    initialTitle?: string;
    initialPayload?: Record<string, unknown>;
  },
): void {
  const firstKind = initial.initialKind ?? "chat";
  if (layout === "2way") {
    const secondKind: PaneKind = firstKind === "diff" ? "terminal" : "diff";
    openWorkspaceSplitPane(workspace, {
      initialKind: firstKind,
      initialTitle: initial.initialTitle,
      initialPayload: initial.initialPayload,
      direction: "horizontal",
      newKind: secondKind,
    });
    return;
  }

  const rootLeaf = createSplitPaneLeaf(firstKind, {
    id: "split-root",
    title: initial.initialTitle,
    payload: initial.initialPayload,
  });
  const secondLeaf = createSplitPaneLeaf(firstKind === "diff" ? "chat" : "diff");
  const thirdLeaf = createSplitPaneLeaf(firstKind === "terminal" ? "preview" : "terminal");
  const base = createPaneTree(rootLeaf);
  const twoWay = splitPane(base, rootLeaf.id, "horizontal", secondLeaf, { ratio: 0.42 });
  const threeWay = splitPane(twoWay, secondLeaf.id, "horizontal", thirdLeaf, { ratio: 0.52 });
  setWorkspaceSplitTree(workspace, focusTreePane(threeWay, rootLeaf.id));
}

/**
 * Dropdown trigger to enter or extend multi-pane `SplitPaneTree` layout mode
 * (PRO-613), allowing horizontal/vertical splits across Chat, Terminal, Diff,
 * Preview, and Swarm panes.
 */
export function SplitPaneMenuButton({
  workspace,
  remote = false,
  initialKind = "chat",
  initialTitle,
  initialPayload,
  className,
}: {
  workspace: string;
  /** Cloud / remote workspaces omit local-only split presets (Preview, Swarm). */
  remote?: boolean;
  initialKind?: PaneKind;
  initialTitle?: string;
  initialPayload?: Record<string, unknown>;
  className?: string;
}) {
  const splitTree = useWorkspaceSplitTree(workspace);
  const leafCount = splitTree ? countPaneLeaves(splitTree.root) : 0;
  const presets = remote ? SPLIT_PANE_PRESETS.filter((preset) => preset.kind !== "preview") : SPLIT_PANE_PRESETS;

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
      <DropdownMenuContent align="end" className="min-w-56">
        {splitTree !== null && (
          <>
            <DropdownMenuLabel className="flex items-center justify-between gap-2">
              <span>Workbench split</span>
              <span className="rounded-full border border-hairline bg-well px-2 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
                {leafCount} {leafCount === 1 ? "pane" : "panes"}
              </span>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuLabel>Quick layouts</DropdownMenuLabel>
        <DropdownMenuItem
          data-testid="split-preset-2way"
          onSelect={() =>
            openSplitPresetLayout(workspace, "2way", {
              initialKind,
              initialTitle,
              initialPayload,
            })
          }
        >
          <Columns2 className="size-3.5 text-muted-foreground" />
          <span className="flex-1">2-way split</span>
          <Kbd>{bindingText("mod+d")}</Kbd>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="split-preset-3way"
          onSelect={() =>
            openSplitPresetLayout(workspace, "3way", {
              initialKind,
              initialTitle,
              initialPayload,
            })
          }
        >
          <Columns3 className="size-3.5 text-muted-foreground" />
          <span className="flex-1">3-way workbench</span>
          <Kbd>{bindingText("mod+shift+d")}</Kbd>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Split horizontally</DropdownMenuLabel>
        {presets.map((preset) => (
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
        {presets.map((preset) => (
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
  const targetTabId =
    activeAgentTab && !isTerminalTab(activeAgentTab)
      ? activeAgentTab.id
      : activeChatTabIdForSession(session);
  const readOnly = remote ? !remote.cloud.manage : false;
  const sendToChat = useMemo(
    () =>
      !readOnly && targetTabId
        ? (prompt: string) => {
            selectSessionTab(session.id, { kind: "agent", id: targetTabId });
            if (!remote && session.activeTab !== targetTabId) {
              void setActiveTab(session.id, targetTabId);
            }
            appendToDraftAndFocus(targetTabId, prompt);
          }
        : undefined,
    [readOnly, targetTabId, session.id, session.activeTab, remote],
  );
  return (
    <Suspense fallback={<div className="p-3 text-xs text-muted-foreground">Loading diff…</div>}>
      <ChangesPanel
        sessionId={session.id}
        cwd={remote ? remote.cloud.root : session.cwd}
        reviewTabId={readOnly ? null : targetTabId}
        onSendCommentsToChat={sendToChat}
        onSendImageAnnotationsToChat={sendToChat}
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
      {!remote ? (
        <Button
          size="xs"
          variant="secondary"
          disabled={opening}
          data-testid={`split-open-terminal-${leaf.id}`}
          onClick={() => {
            setOpening(true);
            void runTerminalOpen(session.id, async () => {
              const pane = await openTerminal(session.id, session.cwd);
              updateWorkspaceSplitLeaf(workspace, leaf.id, {
                title: pane.title ?? "Terminal",
                payload: { terminalId: pane.id },
              });
              return pane;
            }).finally(() => setOpening(false));
          }}
        >
          <Plus className="size-3" aria-hidden />
          {opening ? "Opening terminal…" : "Open shell terminal"}
        </Button>
      ) : (remote.cloud.connected || remote.cloud.canWakeForTerminal) && !remote.cloud.backend.readOnlyReason ? (
        <Button
          size="xs"
          variant="secondary"
          disabled={opening}
          data-testid={`split-open-terminal-${leaf.id}`}
          onClick={() => {
            setOpening(true);
            void remote.cloud.openTerminal({ wake: remote.cloud.canWakeForTerminal })
              .catch(() => {})
              .finally(() => setOpening(false));
          }}
        >
          <Plus className="size-3" aria-hidden />
          {opening ? "Opening terminal…" : "Open shell terminal"}
        </Button>
      ) : null}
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

function SplitSwarmPaneBody({ leaf, sessionId }: { leaf: PaneLeafNode; sessionId?: string }) {
  const activeSwarmId = useActiveSwarmId();
  const boundSwarmId = typeof leaf.payload?.swarmId === "string" ? leaf.payload.swarmId : null;
  const effectiveSwarmId = boundSwarmId ?? activeSwarmId;

  return (
    <div
      data-testid={`split-swarm-pane-${leaf.id}`}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-chat p-2.5"
    >
      <Suspense fallback={<div className="p-3 text-xs text-muted-foreground">Loading swarm board…</div>}>
        <LiveSwarmBoard swarmId={effectiveSwarmId} sessionId={sessionId} className="min-h-0 flex-1" />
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
  if (!onToggle && !chatTerminalHandoffEnabled && !on) return null;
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
  const fullRow = remoteRow ?? localRow;
  const swarmTabFilter = useSessionSwarmTabFilter(remoteRow ? undefined : session.id, session.tabs);
  const selectedKey = selected ? tabKey(selected.kind, selected.id) : null;
  const visibleTabs = visibleSessionStripTabs(fullRow.tabs, selectedKey, swarmTabFilter);
  const row = visibleTabs.length === fullRow.tabs.length ? fullRow : { ...fullRow, tabs: visibleTabs };
  const keys = row.tabs.map((tab) => tab.key);
  const panes = panesOf(row.layout, keys, selectedKey);
  const split = panes.length > 1;
  // Hide the redundant second tab bar when a single active tab is shown and not split.
  const hasMultipleOrUnselectedTabs = keys.length > 1 || (keys.length === 1 && selectedKey !== keys[0]);
  return { row, keys, selectedKey, panes, split, showStrip: split || (strip && hasMultipleOrUnselectedTabs) };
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

  // 2-way (Cmd+D) and 3-way (Shift+Cmd+D) split workbench shortcuts when focus is not inside an editor/input.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() !== "d") return;
      if (isEditableKeyboardTarget(event.target)) return;

      event.preventDefault();
      const { row: curRow, selectedKey: curKey } = latest.current;
      const shown = curRow.tabs.find((tab) => tab.key === curKey);
      const initialKind: PaneKind =
        shown?.kind === "terminal" ? "terminal" : shown?.kind === "browser" ? "preview" : "chat";
      const initialTitle =
        shown?.kind === "agent"
          ? shown.tab.title?.trim() || undefined
          : shown?.kind === "browser"
            ? "Preview"
            : undefined;
      const initialPayload =
        shown?.kind === "terminal"
          ? { terminalId: shown.id }
          : shown?.kind === "agent"
            ? { tabId: shown.id }
            : shown?.kind === "browser"
              ? { pageId: shown.id }
              : undefined;

      openSplitPresetLayout(curRow.workspace, event.shiftKey ? "3way" : "2way", {
        initialKind,
        initialTitle,
        initialPayload,
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const focusPane = (id: string) => {
    const pane = panes.find((pane) => pane.id === id);
    const tab = row.tabs.find((tab) => tab.key === pane?.active);
    if (tab && tab.key !== selectedKey) openRowTab(row, tab);
  };
  // The next pane in turn, from the last back to the first.
  useShortcut("session.focusOtherPane", () => {
    if (splitTree !== null) {
      const leaves = getPaneLeaves(splitTree.root);
      if (leaves.length < 2) return;
      const index = leaves.findIndex((leaf) => leaf.id === splitTree.focusedPaneId);
      const nextLeaf = leaves[((index >= 0 ? index : 0) + 1) % leaves.length];
      if (nextLeaf) setWorkspaceSplitTree(row.workspace, focusTreePane(splitTree, nextLeaf.id));
      return;
    }
    if (!split) return;
    focusPane(panes[(panes.indexOf(focused) + 1) % panes.length].id);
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

  const activeAgentPeer =
    row.tabs.find((tab) => tab.kind === "agent" && tab.key === selectedKey) ??
    row.tabs.find((tab) => tab.kind === "agent");
  const activeAgentTab = activeAgentPeer?.kind === "agent" ? activeAgentPeer.tab : (session.tabs.find((t) => t.id === session.activeTab) ?? session.tabs[0] ?? null);
  const activeAgentOwner = activeAgentPeer ? (row.sessions.find((owner) => owner.id === activeAgentPeer.sessionId) ?? session) : session;

  // Clicking a sibling tab in the slim strip above SplitPaneTree focuses/updates the active split leaf.
  const prevSplitSelectedRef = useRef<string | null>(selectedKey);
  useEffect(() => {
    const prev = prevSplitSelectedRef.current;
    prevSplitSelectedRef.current = selectedKey;
    if (!splitTree || !selectedKey || prev === selectedKey) return;
    const picked = row.tabs.find((tab) => tab.key === selectedKey);
    if (!picked) return;
    const leaves = getPaneLeaves(splitTree.root);
    const focusedLeaf = findPaneLeaf(splitTree.root, splitTree.focusedPaneId) ?? leaves[0];
    if (!focusedLeaf) return;
    if (picked.kind === "agent") {
      const targetLeaf =
        focusedLeaf.kind === "chat"
          ? focusedLeaf
          : (leaves.find((leaf) => leaf.kind === "chat") ?? focusedLeaf);
      if (targetLeaf.kind === "chat") {
        updateWorkspaceSplitLeaf(row.workspace, targetLeaf.id, {
          title: picked.tab.title?.trim() || undefined,
          payload: { ...targetLeaf.payload, tabId: picked.id },
        });
      }
    } else if (picked.kind === "terminal") {
      const targetLeaf =
        focusedLeaf.kind === "terminal"
          ? focusedLeaf
          : leaves.find((leaf) => leaf.kind === "terminal");
      if (targetLeaf) {
        updateWorkspaceSplitLeaf(row.workspace, targetLeaf.id, {
          title: picked.pane.title?.trim() || undefined,
          payload: { ...targetLeaf.payload, terminalId: picked.id },
        });
      }
    } else if (picked.kind === "browser") {
      const targetLeaf =
        focusedLeaf.kind === "preview" || focusedLeaf.kind === "browser"
          ? focusedLeaf
          : leaves.find((leaf) => (leaf.kind === "preview" || leaf.kind === "browser") && !isSwarmLeaf(leaf));
      if (targetLeaf) {
        updateWorkspaceSplitLeaf(row.workspace, targetLeaf.id, {
          title: picked.page.title?.trim() || "Preview",
          payload: { ...targetLeaf.payload, pageId: picked.id },
        });
      }
    }
  }, [selectedKey, splitTree, row.tabs, row.workspace]);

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
        <div
          data-pane-sheet="true"
          className={cn(
            "group/pane flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border bg-card shadow-[inset_0_0_0_0.5px_var(--card-edge,var(--hairline))]",
            ctx.totalLeaves > 1 && ctx.isFocused
              ? "border-accent/45 ring-1 ring-inset ring-accent/25"
              : "border-hairline",
          )}
        >
          <div
            data-testid={`split-pane-header-${leaf.id}`}
            onDoubleClick={(e) => {
              if (!ctx.canClose) return;
              if ((e.target as Element).closest("button")) return;
              ctx.onToggleZoom();
            }}
            className={cn(
              "flex h-9 shrink-0 select-none items-center gap-2 border-b border-hairline px-3 text-xs",
              !reducedMotion && "transition-colors duration-150",
              ctx.isFocused
                ? "bg-raised/85 text-foreground"
                : "bg-well/40 text-muted-foreground hover:bg-well/70 hover:text-foreground",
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
                    ? "opacity-75 group-hover/pane:opacity-100 group-focus-within/pane:opacity-100"
                    : "opacity-0 group-hover/pane:opacity-100 group-focus-within/pane:opacity-100",
              )}
            >
              <button
                type="button"
                data-testid={`split-pane-h-${leaf.id}`}
                aria-label="Split pane horizontally"
                title={`Split right (${bindingText("mod+d")})`}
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
                  {(remote ? SPLIT_PANE_PRESETS.filter((preset) => preset.kind !== "preview") : SPLIT_PANE_PRESETS).map((preset) => (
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
                  {(remote ? SPLIT_PANE_PRESETS.filter((preset) => preset.kind !== "preview") : SPLIT_PANE_PRESETS).map((preset) => (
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
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    data-testid={`split-pane-more-${leaf.id}`}
                    aria-label="More pane actions"
                    title="More actions"
                    onClick={(e) => e.stopPropagation()}
                    className="grid size-6 place-items-center rounded-md text-faint outline-none transition-colors hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <Ellipsis className="size-3.5" aria-hidden />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-48">
                  <DropdownMenuLabel>Pane actions</DropdownMenuLabel>
                  <DropdownMenuItem
                    onSelect={() => ctx.onSplit("horizontal", createSplitPaneLeaf(nextQuickKind))}
                  >
                    <Columns2 className="size-3.5 text-muted-foreground" />
                    <span className="flex-1">Split right</span>
                    <Kbd>{bindingText("mod+d")}</Kbd>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() =>
                      openSplitPresetLayout(row.workspace, "3way", {
                        initialKind: leaf.kind,
                        initialTitle: paneLabel,
                        initialPayload: leaf.payload,
                      })
                    }
                  >
                    <Columns3 className="size-3.5 text-muted-foreground" />
                    <span className="flex-1">3-way workbench</span>
                    <Kbd>{bindingText("mod+shift+d")}</Kbd>
                  </DropdownMenuItem>
                  {ctx.canSwap && !ctx.isZoomed && (
                    <DropdownMenuItem onSelect={() => ctx.onSwapNext()}>
                      <ArrowLeftRight className="size-3.5 text-muted-foreground" />
                      Swap with next pane
                    </DropdownMenuItem>
                  )}
                  {ctx.canClose && (
                    <DropdownMenuItem onSelect={() => ctx.onToggleZoom()}>
                      {ctx.isZoomed ? (
                        <Minimize2 className="size-3.5 text-muted-foreground" />
                      ) : (
                        <Maximize2 className="size-3.5 text-muted-foreground" />
                      )}
                      {ctx.isZoomed ? "Restore split layout" : "Zoom pane"}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => setWorkspaceSplitTree(row.workspace, null)}>
                    <X className="size-3.5 text-muted-foreground" />
                    Exit split layout
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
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
                  className="rounded-full border border-hairline bg-card px-2.5 py-0.5 text-2xs font-medium text-muted-foreground shadow-surface transition-colors hover:bg-veil-strong hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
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
              <SplitSwarmPaneBody leaf={leaf} sessionId={session.id} />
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
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
      >
        {row.tabs.length > 0 && (
          <div data-testid="split-tree-tab-strip" className="shrink-0">
            <WorkspaceTabStrip
              session={session}
              selected={row.tabs.find((tab) => tab.key === selectedKey) ?? null}
              paneRow={row}
              readOnlyReason={remote ? remote.cloud.closeBlockedReason : undefined}
              accounts={!remote}
              className="bg-background"
              trailing={strip ? (remote ? remote.newTab : <TabActions session={session} selected={selected} />) : undefined}
            />
          </div>
        )}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col p-1.5">
          <SplitPaneTree
            state={splitTree}
            onChange={(next) => setWorkspaceSplitTree(row.workspace, next)}
            renderPane={renderSplitLeaf}
            showFocusRing={false}
            className="min-h-0 flex-1"
          />
        </div>
      </div>
    );
  }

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
                  remote={!!remote}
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
      {panes.slice(1).map((pane, at) => {
        // The divider between pane `at` and the one after it.
        const edge = starts[at + 1];
        const pair = sizes[at] + sizes[at + 1];
        return (
          <div
            key={`divider-${pane.id}`}
            role="separator"
            aria-label={panes.length === 2 ? "Resize tab panes" : `Resize tab panes ${at + 1} and ${at + 2}`}
            aria-orientation="vertical"
            aria-valuemin={Math.round((starts[at] + minPaneSize(panes.length)) * 100)}
            aria-valuemax={Math.round((starts[at] + pair - minPaneSize(panes.length)) * 100)}
            aria-valuenow={Math.round(edge * 100)}
            title="Drag to resize · Double-click to reset"
            data-dragging={resizing !== null ? "true" : "false"}
            tabIndex={0}
            className="group/divider relative z-20 flex cursor-col-resize select-none touch-none items-center justify-center outline-none"
            style={{ gridColumn: at * 2 + 2, gridRow: "1 / -1" }}
            onPointerDown={(event) => { if (event.button !== 0) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); setResizing(sizes); }}
            onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) setResizing(resized(at, pointerShare(event.clientX))); }}
            onPointerUp={(event) => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) return; saveSizes(resized(at, pointerShare(event.clientX))); event.currentTarget.releasePointerCapture(event.pointerId); setResizing(null); }}
            onPointerCancel={() => setResizing(null)}
            onLostPointerCapture={() => setResizing(null)}
            onKeyDown={(event) => {
              const step = event.shiftKey ? 0.15 : 0.05;
              const share =
                event.key === "ArrowLeft"
                  ? edge - step
                  : event.key === "ArrowRight"
                    ? edge + step
                    : event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? 1
                        : event.key === "Enter" || event.key === "0"
                          ? starts[at] + pair / 2
                          : null;
              if (share !== null) { event.preventDefault(); saveSizes(resized(at, share)); }
            }}
            onDoubleClick={() => saveSizes(resized(at, starts[at] + pair / 2))}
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
        );
      })}
      {row.tabs.map((tab) => {
        const index = Math.max(0, panes.findIndex((pane) => pane.tabs.includes(tab.key)));
        const pane = panes[index];
        const active = tab.key === (split ? pane.active : selectedKey);
        const owner = row.sessions.find((owner) => owner.id === tab.sessionId) ?? session;
        // Single-pane empty sessions keep their own empty page, even when siblings have tabs.
        return <div key={tab.key} id={tabPanelId(tab)} role="tabpanel" aria-labelledby={(showStrip ? stripTabId : tabNodeId)(tab)} aria-hidden={!active}
          data-pane-id={pane.id} className={cn("relative flex min-h-0 min-w-0 flex-col overflow-hidden", active ? "z-1" : "invisible pointer-events-none opacity-0 z-0")}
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
          style={(() => {
            if (dragTarget === "new") return { right: 0, width: `${100 / (panes.length + 1)}%` };
            const at = Math.max(0, panes.findIndex((pane) => pane.id === dragTarget));
            return { left: `${starts[at] * 100}%`, width: `${sizes[at] * 100}%` };
          })()}
        >
          <span className="rounded-lg border border-hairline bg-popover/95 px-3 py-1.5 text-xs font-medium text-popover-foreground shadow-card">
            {dragTarget === "new" ? "Split right" : "Move to pane"}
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
  if (!terminal || !cloud.client) {
    return (
      <div
        data-testid="remote-terminal-offline"
        className="flex flex-1 flex-col items-center justify-center gap-1.5 p-6 text-center text-xs text-muted-foreground"
      >
        <SquareTerminal className="size-4 text-faint" aria-hidden />
        <p className="font-medium text-foreground">
          {cloud.asleep ? "Workspace is asleep" : "Terminal disconnected"}
        </p>
        <p className="max-w-64 text-2xs text-muted-foreground">
          {cloud.asleep
            ? "This workspace is stopped. Wake it or send a message to reconnect the terminal."
            : "Reconnecting to the cloud workspace terminal…"}
        </p>
      </div>
    );
  }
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
