import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { onRovingTabKeyDown } from "@/lib/rovingTabs";
import { joinKeycaps } from "@/lib/shortcuts";
import { useShortcut, useShortcutKeys } from "@/lib/hotkeys";
import { ChevronDown, ChevronUp, Columns2, Eraser, LayoutPanelBottomUndock, Maximize2, Minimize2, PanelBottomClose, Plus, Smartphone, X } from "@/icons";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { ConnectedDevices, useConnectedDevices } from "@/components/pairing/ConnectedDevices";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { claimDockShell, dockPlaceOf, nextDockPlace, openDockPlace, useDockPlaces, type DockPlace } from "@/lib/dockPlaces";
import { closeTerminal, dockPanes, moveTerminal, openDockTerminal, peekInstance, selectSessionTab, useTerminals, type TerminalPane } from "@/lib/terminal";
import { useSessionStore } from "@/lib/sessions";
import { confirmEndShells } from "@/lib/tabActions";
import { visibleActions, type RepositoryAction } from "@/lib/repositoryActions";
import type { ActionRun } from "@/lib/actionRunner";
import { RepositoryIcon } from "@/components/ui/IconPicker";
import { runStateText, startAction, useActionRuns } from "@/components/session/RunMenu";
import { TerminalView } from "./TerminalView";
import { useWorkspaceSetups, type WorkspaceSetup } from "@/lib/workspaceSetup";
import { WorkspaceSetupPane, setupStatus } from "./WorkspaceSetupPane";

const MIN_HEIGHT = 120;
const MAX_HEIGHT = 800;
const clampHeight = (h: number) => Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, h));

/** Where the project's run actions are saved, for the Run tab's empty state. */
const RUN_ACTIONS_PLACE = "Settings → Projects → Actions";

export const dockTabClass = (selected: boolean) => cn("flex h-6 shrink-0 items-center rounded-full px-1 text-2xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 @[340px]:px-1.5 @[340px]:text-xs @[440px]:px-2", selected ? "bg-selected text-foreground shadow-hairline" : "text-muted-foreground hover:bg-veil-raised hover:text-foreground");

export function DockDot({ label, className, working = false }: { label: string; className: string; working?: boolean }) {
  if (working) return <StatusPinwheel state="working" label={label} className="-my-[3px] -mr-[3px] ml-px size-3" />;
  return <span role="img" aria-label={label} title={label} className={cn("ml-1 inline-block size-1.5 shrink-0 rounded-full", className)} />;
}

export function setupDot(setup: Pick<WorkspaceSetup, "status" | "exitCode"> | undefined): { label: string; className: string; working?: boolean } {
  if (!setup) return { label: "Setup not run", className: "ring-1 ring-muted-foreground/60 ring-inset" };
  if (setup.status !== "failed" && setup.status !== "succeeded" && setup.status !== "stopped") return { label: setupStatus(setup), className: "", working: true };
  const className = setup.status === "failed" ? "bg-destructive" : setup.status === "succeeded" ? "bg-add" : "bg-muted-foreground";
  return { label: setupStatus(setup), className };
}

/** Running when any action runs; else the latest exit; hollow when nothing has run. */
export function runDot(runs: ActionRun[]) {
  if (runs.some((run) => run.state === "running")) return { label: "Running", className: "bg-add" };
  const last = [...runs].sort((a, b) => (a.ended ?? a.started).localeCompare(b.ended ?? b.started)).at(-1);
  if (!last) return { label: "Not running", className: "ring-1 ring-muted-foreground/60 ring-inset" };
  return { label: runStateText(last) ?? "Exited", className: last.exitCode ? "bg-destructive" : "bg-muted-foreground" };
}

/** How the drawer under the chat hosts the dock: it owns open state, height and motion. */
export type DockDrawer = {
  /** Whether the drawer is open; closed, the dock stays mounted with its shells hidden. */
  open: boolean;
  maximized: boolean;
  onToggleMaximize: () => void;
  onClose: () => void;
};

/** Stands where a shell would be while its one screen is drawn in the dock's other place. */
function ShellElsewhere({ title, place, onShowHere }: { title: string; place: DockPlace; onShowHere: () => void }) {
  return (
    <div data-testid="terminal-elsewhere" className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-xs text-muted-foreground">
      <p>{title} is shown {place === "drawer" ? "in the drawer under the chat" : "in the right panel"}.</p>
      <Button size="xs" variant="outline" onClick={onShowHere}>Show here</Button>
    </div>
  );
}

/**
 * The session's terminals: shells in the session's folder, below the right
 * panel's tabs and in the drawer under the chat, with the same tabs in both.
 * Any number of them, one shown at a time; folded, only the tab row stays.
 * They are the session's, so each window lists the same ones and they close
 * with the session. A shell shown in one place is not drawn in the other
 * (`dockPlaces`): picking its tab there moves it, still running.
 */
export function TerminalDock({
  sessionId,
  cwd,
  onHideDock,
  drawer,
}: {
  sessionId: string;
  cwd: string;
  onHideDock?: () => void;
  /** Hosted by the terminal drawer: always unfolded, with the drawer's own controls. */
  drawer?: DockDrawer;
}) {
  const prefs = usePrefs();
  const open = drawer ? true : prefs.panelTerminalOpen;
  const unfold = useCallback(() => setPrefs(drawer ? { terminalDrawerOpen: true } : { panelTerminalOpen: true }), [drawer]);
  const connected = useConnectedDevices();
  const deviceCount = connected.devices.length;
  const deviceTabId = useId();
  const devicePanelId = useId();
  const showConnectedDevices = !open && deviceCount > 0;
  const toggleLabel = open ? "Hide terminal" : showConnectedDevices
    ? `Show Device tab (${deviceCount} connected ${deviceCount === 1 ? "phone" : "phones"})`
    : "Show terminal";
  const terminals = useTerminals();
  const panes = dockPanes(sessionId, terminals.panes);
  const place: DockPlace = drawer ? "drawer" : "panel";
  const showing = drawer ? drawer.open : open;
  const places = useDockPlaces();
  const isHere = (paneId: string) => dockPlaceOf(places, sessionId, paneId) === place;
  useLayoutEffect(() => (showing ? openDockPlace(sessionId, place) : undefined), [showing, sessionId, place]);
  // A shell just opened or moved is picked in its own place; the other stays on what it shows.
  const moved = panes.find((pane) => pane.id === terminals.active[sessionId] && isHere(pane.id))?.id;
  const setups = useWorkspaceSetups();
  const setup = setups.runs.find((run) => run.sessionId === sessionId);
  const store = useSessionStore();
  const session = store.sessions.find((entry) => entry.id === sessionId);
  const project = store.projects.find((entry) => entry.path === session?.projectPath);
  const actions = visibleActions(project?.actions ?? []);
  const actionRuns = useActionRuns(sessionId, actions.length > 0);
  const runs = actions.map((action) => actionRuns.get(action.id)).filter((run): run is ActionRun => !!run);
  // A workspace's own checkout runs setup; the project's folder does not.
  const setupHere = !!session && session.cwd !== session.projectPath;
  /** A fixed tab or a docked shell's pane id. */
  const [picked, setPicked] = useState<string | null>(null);
  const [split, setSplit] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const current = panes.find((pane) => pane.id === picked) ?? panes.filter((pane) => isHere(pane.id)).at(-1) ?? panes.at(-1);
  const secondary = split && panes.length > 1 ? (panes.find((pane) => pane.id !== current?.id && isHere(pane.id)) ?? panes.find((pane) => pane.id !== current?.id) ?? null) : null;
  const view = picked === "setup" || picked === "run" || picked === "device" ? picked : current ? "terminal" : "setup";
  /** In a split, the shell last typed in or clicked: the header's buttons and Close Tab are for that one. */
  const [used, setUsed] = useState<string | null>(null);
  const target = view === "terminal" ? [current, secondary].find((pane) => !!pane && pane.id === used && isHere(pane.id)) ?? current : undefined;
  const showingSetup = view === "setup";
  const showingRun = view === "run";
  // One Tab stop for the strip: the selected tab, or Setup when none is (the dock is closed).
  const anyTabSelected = open && (showingSetup || showingRun || view === "device" || (view === "terminal" && !!current));
  // What a place shows is its, so opening the other one takes nothing away.
  const shownHere = [current, secondary].filter((pane) => showing && view === "terminal" && !!pane && isHere(pane.id)).map((pane) => pane!.id).join("\n");
  useLayoutEffect(() => {
    for (const id of shownHere ? shownHere.split("\n") : []) claimDockShell(id, place);
  }, [shownHere, place]);
  useEffect(() => {
    if (panes.length < 2 && split) setSplit(false);
  }, [panes.length, split]);
  useEffect(() => {
    if (setups.shown?.sessionId === sessionId) setPicked("setup");
  }, [sessionId, setups.shown]);
  const [height, setHeight] = useState(() => clampHeight(prefs.panelTerminalHeight));
  useLayoutEffect(() => {
    if (moved) setPicked(moved);
  }, [moved, sessionId]);
  const dragging = useRef<{ y: number; h: number } | null>(null);

  const add = useCallback(async () => {
    if (starting) return;
    nextDockPlace(place);
    setStarting(true);
    setError(null);
    unfold();
    try {
      const pane = await openDockTerminal(sessionId, cwd);
      claimDockShell(pane.id, place);
      setPicked(pane.id);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStarting(false);
    }
  }, [sessionId, cwd, starting, unfold, place]);

  const splitTerminal = useCallback(async () => {
    if (starting) return;
    if (panes.length >= 2 && view === "terminal" && open) {
      setSplit((prev) => !prev);
      return;
    }
    nextDockPlace(place);
    setStarting(true);
    setError(null);
    unfold();
    try {
      const pane = await openDockTerminal(sessionId, cwd);
      claimDockShell(pane.id, place);
      setPicked(pane.id);
      if (panes.length >= 1) setSplit(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStarting(false);
    }
  }, [starting, panes.length, view, open, sessionId, cwd, unfold, place]);

  const show = (tab: string) => {
    // A shell's tab asks for it here; Setup's output is a shell too.
    if (panes.some((pane) => pane.id === tab)) claimDockShell(tab, place);
    else if (tab === "setup" && setup) claimDockShell(setup.paneId, place);
    setPicked(tab);
    unfold();
  };
  const toggle = () => {
    if (open) return setPrefs({ panelTerminalOpen: false });
    if (showConnectedDevices) return show("device");
    if (!panes.length && !setup && view !== "device") return void add();
    unfold();
  };
  // Opening an empty drawer starts a shell, as the old dock's Show terminal did.
  const drawerOpen = drawer?.open ?? false;
  const wasDrawerOpen = useRef(drawerOpen);
  useEffect(() => {
    const opened = drawerOpen && !wasDrawerOpen.current;
    wasDrawerOpen.current = drawerOpen;
    if (opened && !panes.length && !setup && picked === null) void add();
  }, [drawerOpen, panes.length, setup, picked, add]);
  const root = useRef<HTMLElement>(null);
  /** Close a shell, asking first when it is running a command, as its tab elsewhere does. */
  const close = async (pane: TerminalPane) => {
    if (!(await confirmEndShells([pane]))) return;
    await closeTerminal(pane.id);
    // The focus went with it: kept in the dock, so the next Close Tab is not the chat's.
    if (document.activeElement === document.body) root.current?.querySelector<HTMLElement>('[role="tab"][tabindex="0"]')?.focus();
  };
  // Close Tab pressed in here is about the shell, never the chat or panel tab beside it.
  useShortcut("session.closeTab", () => {
    if (!showing || !root.current?.contains(document.activeElement)) return false;
    if (target && isHere(target.id)) void close(target);
  }, { priority: 2 });
  const clearTarget = () => {
    if (!target) return;
    const instance = peekInstance(target.id);
    instance?.term.clear();
    instance?.term.focus();
  };
  const setupMark = setupDot(setup);
  const runMark = runDot(runs);

  // Exited shells keep their output until explicitly closed, including a
  // shell moved here from a tab to inspect its final error.

  const onDown = (e: React.PointerEvent) => {
    dragging.current = { y: e.clientY, h: height };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = dragging.current;
    if (d) setHeight(clampHeight(d.h - (e.clientY - d.y)));
  };
  const onUp = () => {
    if (!dragging.current) return;
    dragging.current = null;
    setPrefs({ panelTerminalHeight: height });
  };

  return (
    <section
      ref={root}
      aria-label={drawer ? "Terminal under the chat" : "Terminal"}
      data-testid={drawer ? "drawer-terminal" : "panel-terminal"}
      className={drawer ? "relative flex h-full min-h-0 flex-col bg-card" : "relative flex shrink-0 flex-col border-t border-hairline bg-card"}
      style={open && !drawer ? { height, maxHeight: "75%" } : undefined}
    >
      {open && !drawer && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize terminal"
          aria-valuemin={MIN_HEIGHT}
          aria-valuemax={MAX_HEIGHT}
          aria-valuenow={Math.round(height)}
          tabIndex={0}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 64 : 24;
            const next =
              e.key === "ArrowUp" ? clampHeight(height + step)
              : e.key === "ArrowDown" ? clampHeight(height - step)
              : e.key === "Home" ? MIN_HEIGHT
              : e.key === "End" ? MAX_HEIGHT
              : null;
            if (next !== null) {
              e.preventDefault();
              setHeight(next);
              setPrefs({ panelTerminalHeight: next });
            }
          }}
          className="absolute -top-1 left-0 z-10 h-2 w-full cursor-row-resize outline-none hover:bg-ring/30 focus-visible:bg-ring/50 focus-visible:ring-2 focus-visible:ring-ring/40"
        />
      )}
      <div className={cn("flex h-10 shrink-0 items-center gap-0.5 bg-card px-1 @[340px]:gap-1 @[340px]:px-1.5", open && (drawer ? "shadow-[inset_0_-1px_0_var(--hairline)]" : "border-b border-hairline"))}>
        {!drawer && <WithTooltip label={showConnectedDevices ? toggleLabel : undefined}>
          <Button variant="ghost" size="icon-xs" aria-label={toggleLabel} aria-expanded={open} onClick={toggle} className="relative shrink-0 text-muted-foreground">
            {open ? <ChevronDown /> : <ChevronUp />}
            {showConnectedDevices && (
              <span className="absolute -right-0.5 -top-0.5 rounded-full bg-card text-add" aria-hidden="true">
                <Smartphone className="size-3" />
              </span>
            )}
          </Button>
        </WithTooltip>}
        <div role="tablist" aria-label="Terminals" onKeyDown={onRovingTabKeyDown} className="flex h-full min-w-0 flex-1 items-center gap-0.5 overflow-x-auto scrollbar-thin">
          <button type="button" role="tab" aria-selected={open && showingSetup} tabIndex={open && showingSetup || !anyTabSelected ? 0 : -1} title={setup ? setupStatus(setup) : "Setup"} onClick={() => show("setup")} className={dockTabClass(open && showingSetup)}>
            Setup<DockDot {...setupMark} />
          </button>
          <button type="button" role="tab" aria-selected={open && showingRun} tabIndex={open && showingRun ? 0 : -1} title={runMark.label} onClick={() => show("run")} className={dockTabClass(open && showingRun)}>
            Run<DockDot {...runMark} />
          </button>
          {!panes.length && (
            <button type="button" role="tab" aria-selected={false} tabIndex={-1} onClick={() => void add()} className={dockTabClass(false)}>
              Terminal
            </button>
          )}
          {panes.map((pane) => {
            const selected = open && view === "terminal" && pane.id === current?.id;
            const isSecondary = open && view === "terminal" && pane.id === secondary?.id;
            const label = panes.length === 1 ? "Terminal" : pane.title;
            return (
              <div
                key={pane.id}
                className={cn(
                  "group flex h-6 shrink-0 items-center rounded-full transition-colors",
                  selected
                    ? "bg-selected text-foreground shadow-hairline"
                    : isSecondary
                      ? "bg-veil-raised text-foreground shadow-hairline"
                      : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => show(pane.id)}
                  className={cn(
                    dockTabClass(selected),
                    "h-full bg-transparent pl-1 pr-0.5 text-inherit shadow-none hover:bg-transparent hover:text-inherit @[340px]:pl-1.5 @[340px]:pr-0.5 @[440px]:pl-2 @[440px]:pr-0.5",
                  )}
                >
                  {label}
                </button>
                <button
                  type="button"
                  aria-label={`Close ${label}`}
                  onClick={() => void close(pane)}
                  className={cn(
                    "mr-0.5 flex size-4 items-center justify-center rounded-full text-muted-foreground outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
                    selected ? "opacity-80 hover:opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
                  )}
                >
                  <X className="size-3" />
                </button>
              </div>
            );
          })}
          <button
            id={deviceTabId}
            type="button"
            role="tab"
            aria-selected={open && view === "device"}
            tabIndex={open && view === "device" ? 0 : -1}
            aria-controls={open && view === "device" ? devicePanelId : undefined}
            onClick={() => show("device")}
            className={dockTabClass(open && view === "device")}
          >
            {deviceCount > 0 ? `Device · ${deviceCount}` : "Device"}
          </button>
        </div>
        <div className="flex shrink-0 items-center">
          <WithTooltip label="New terminal">
            <Button variant="ghost" size="icon-xs" aria-label="New terminal" disabled={starting} onClick={() => void add()} className="text-muted-foreground">
              <Plus />
            </Button>
          </WithTooltip>
          {open && (
            <WithTooltip label={secondary ? "Unsplit terminals" : "Split terminal"}>
              <Button
                variant={secondary ? "secondary" : "ghost"}
                size="icon-xs"
                aria-label="Split terminal"
                aria-pressed={!!secondary}
                disabled={starting}
                onClick={() => void splitTerminal()}
                className="text-muted-foreground"
              >
                <Columns2 />
              </Button>
            </WithTooltip>
          )}
          {drawer && <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-hairline" />}
          {drawer && target && (
            <WithTooltip label="Move to tab">
              <Button variant="ghost" size="icon-xs" aria-label="Move to tab" onClick={() => void moveTerminal(target.id, false).catch((e) => setError(errorMessage(e)))} className="text-muted-foreground">
                <LayoutPanelBottomUndock />
              </Button>
            </WithTooltip>
          )}
          {drawer && (
            <WithTooltip label="Clear terminal">
              <Button variant="ghost" size="icon-xs" aria-label="Clear terminal" disabled={!target} onClick={clearTarget} className="text-muted-foreground">
                <Eraser />
              </Button>
            </WithTooltip>
          )}
          {drawer && (
            <WithTooltip label={drawer.maximized ? "Restore terminal height" : "Maximize terminal height"}>
              <Button variant="ghost" size="icon-xs" aria-label={drawer.maximized ? "Restore terminal height" : "Maximize terminal height"} aria-pressed={drawer.maximized} onClick={drawer.onToggleMaximize} className="text-muted-foreground">
                {drawer.maximized ? <Minimize2 /> : <Maximize2 />}
              </Button>
            </WithTooltip>
          )}
          {drawer && (
            <WithTooltip label="Close terminal drawer">
              <Button variant="ghost" size="icon-xs" aria-label="Close terminal drawer" onClick={drawer.onClose} className="text-muted-foreground hover:text-foreground">
                <X />
              </Button>
            </WithTooltip>
          )}
          {!drawer && open && target && (
            <WithTooltip label="Close active terminal">
              <Button variant="ghost" size="icon-xs" aria-label="Close active terminal" onClick={() => void close(target)} className="text-muted-foreground">
                <X />
              </Button>
            </WithTooltip>
          )}
          {!drawer && <WithTooltip label="Hide bottom terminal dock">
            <Button
              variant="ghost"
              size="icon-xs"
              data-testid="terminal-dock-hide"
              aria-label="Hide bottom terminal dock"
              onClick={() =>
                onHideDock ? onHideDock() : setPrefs({ panelTerminalDock: false, panelTerminalOpen: false })
              }
              className="text-muted-foreground hover:text-foreground"
            >
              <PanelBottomClose className="size-3.5" />
            </Button>
          </WithTooltip>}
        </div>
      </div>
      {open && (
        <div className="relative min-h-0 flex-1">
          {error && (
            <p role="alert" className="px-3 py-2 text-xs text-destructive">
              {error}
            </p>
          )}
          {showingSetup && (setup
            ? setup.hasPane && !isHere(setup.paneId)
              ? <ShellElsewhere title="Setup" place={place === "drawer" ? "panel" : "drawer"} onShowHere={() => show("setup")} />
              : <WorkspaceSetupPane key={setup.paneId} run={setup} />
            : <WorkspaceSetupPane sessionId={setupHere ? sessionId : undefined} script={project?.scripts?.setup} />)}
          {showingRun && <DockRun sessionId={sessionId} cwd={cwd} actions={actions} runs={actionRuns} />}
          {view === "device" && (
            <div id={devicePanelId} role="tabpanel" aria-labelledby={deviceTabId} className="h-full">
              <ConnectedDevices {...connected} />
            </div>
          )}
          {panes.map((pane) => {
            const isPrimary = view === "terminal" && pane.id === current?.id;
            const isSecondary = view === "terminal" && pane.id === secondary?.id;
            const visible = isPrimary || isSecondary;
            return (
              <div
                key={pane.id}
                onFocusCapture={() => setUsed(pane.id)}
                className={cn(
                  "absolute inset-y-0",
                  secondary
                    ? isPrimary
                      ? "left-0 w-1/2 border-r border-hairline"
                      : isSecondary
                        ? "right-0 w-1/2"
                        : "inset-x-0 invisible"
                    : cn("inset-x-0", !isPrimary && "invisible"),
                )}
              >
                {/* The terminal's own header row (title, Move to tab, Clear); the dock's row has no Move button of its own.
                    In the drawer those live in the drawer's header, so the shell gets the whole height. */}
                {!isHere(pane.id)
                  ? visible && <ShellElsewhere title={panes.length === 1 ? "Terminal" : pane.title} place={place === "drawer" ? "panel" : "drawer"} onShowHere={() => show(pane.id)} />
                  : drawer
                  ? <TerminalView id={pane.id} visible={drawer.open && visible} focused={drawer.open && isPrimary} redraw={false} shell />
                  : <TerminalView id={pane.id} visible={visible} focused={isPrimary} redraw={false} moveToTab />}
                {pane.exited && isHere(pane.id) && (
                  <span className="absolute bottom-2.5 left-3 rounded-full bg-popover px-2.5 py-1 text-2xs text-muted-foreground shadow-elevated hairline">
                    Process exited{pane.exitCode != null ? ` (${pane.exitCode})` : ""}.
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/**
 * The dock's Run tab: the project's run actions (Settings → Projects →
 * Actions), each with its latest run's state. Run and Restart go through the
 * Run menu's own `startAction`; a run's output is its terminal tab, which
 * Show brings forward.
 */
function DockRun({ sessionId, cwd, actions, runs }: { sessionId: string; cwd: string; actions: RepositoryAction[]; runs: Map<string, ActionRun> }) {
  const runKeys = joinKeycaps(useShortcutKeys("session.runAction"));
  if (!actions.length) {
    return <div className="flex h-full flex-col gap-2 overflow-auto px-3.5 py-3 scrollbar-thin" data-testid="run-empty">
      <h3 className="text-2xs font-medium tracking-[0.08em] text-faint uppercase">Run</h3>
      <p className="text-xs text-muted-foreground">No run script yet. Add one in <span className="text-foreground">{RUN_ACTIONS_PLACE}</span>: it starts the project's dev server or app{runKeys ? <>, and {runKeys} runs it</> : null}.</p>
    </div>;
  }
  return <div className="flex h-full flex-col gap-2 overflow-auto px-3.5 py-3 scrollbar-thin" data-testid="run-pane">
    <h3 className="text-2xs font-medium tracking-[0.08em] text-faint uppercase">Run</h3>
    <ul className="flex flex-col gap-1.5">
      {actions.map((action) => {
        const run = runs.get(action.id);
        const running = run?.state === "running";
        const state = runStateText(run);
        return <li key={action.id} data-action-id={action.id} className="flex min-w-0 items-center gap-2.5 rounded-xl border border-hairline bg-surface-subtle px-3 py-2">
          <RepositoryIcon value={action.icon} />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-xs text-foreground">{action.name}</span>
            <code className="truncate font-mono text-2xs text-muted-foreground" title={action.command}>{action.command}</code>
          </div>
          {state && <span className={cn("shrink-0 text-2xs", running ? "text-add" : run?.exitCode ? "text-destructive" : "text-faint")}>{state}</span>}
          {run && <Button size="xs" variant="ghost" onClick={() => selectSessionTab(sessionId, { kind: "terminal", id: run.paneId })}>Show</Button>}
          <Button size="xs" variant="outline" onClick={() => void startAction({ id: sessionId, cwd }, action, { restart: running && !action.concurrent })}>
            {running && !action.concurrent ? "Restart" : "Run"}
          </Button>
        </li>;
      })}
    </ul>
  </div>;
}
