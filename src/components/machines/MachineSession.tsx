import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { thisComputer } from "@/lib/platform";
import { ChevronDown, ChevronUp, MessageSquare, PanelBottomClose, Plus, RotateCw, SquareTerminal, Unplug, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { AgentMark } from "@/components/AgentMark";
import { CloudTerminalPane } from "@/components/cloud/CloudTerminalPane";
import { Button } from "@/components/ui/button";
import { KbdGroup, WithTooltip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { syncLiveTabs } from "@/lib/cloudAgents";
import type { CloudSessionModel } from "@/lib/cloudSession";
import { closeCloudTerminal, selectCloudTerminal, useCloudTerminals, type CloudTerminal } from "@/lib/cloudTerminals";
import { shortcutKeys } from "@/lib/hotkeys";
import { isMachineDisconnected, reconnectMachine, refreshPairedMachines } from "@/lib/machineConnections";
import { machineAgentScope } from "@/lib/machineCatalog";
import { machineVersionView, useThisVersion } from "@/lib/machineUpdate";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { selectSessionTab, type SelectedSessionTab } from "@/lib/terminal";
import { selectCloudWorkspace } from "@/lib/sessions";
import { TAB_STATUS_LABEL, type SessionEntry, type TabStatus } from "@/types/session";
import { TabStatusMark } from "@/components/layout/SidebarRows";
import { machineSectionKey, parseMachineKey } from "@/types/target";
import type { MachineConnectionState } from "@/types/machines";
import { DockDot, dockTabClass, runDot, setupDot } from "@/components/terminal/TerminalDock";
import { useMachineSessionRuns } from "@/lib/machineRuns";
import { MachineChip, MachineLocation, tryingText, useTick } from "./connectionStatus";
import { MachineRunPane, MachineSetupPane } from "./MachineRunPanes";
import { MachineHiddenFeatures } from "./MachineFeatureNotice";
import { MachineMessage } from "./MachineMessage";
import { TabAccountMark } from "@/components/session/TabStrip";
import { AddMachineDialog } from "./AddMachineDialog";

export { MACHINE_LOCAL_ONLY } from "./MachineMessage";

/** The header's first mark for a machine session: the machine, its state and route (21.08, 21.09). */
export function MachineSessionChip({ cloud }: { cloud: CloudSessionModel }) {
  const machine = cloud.machine!;
  const view = machineVersionView(machine.record, machine.state, cloud.client, cloud.ports.state, useThisVersion());
  return <MachineChip machine={machine.record} name={machine.name} state={view.shownState} />;
}

/** Tab states read out beside the tab's title; working and waiting also show the status pinwheel. */
const SPOKEN_STATUS: ReadonlySet<TabStatus> = new Set(["waiting", "completed", "in_progress"]);

/**
 * Whether a machine session's tab strip row is shown: hidden for a single
 * active agent tab in chat view (matching local single-tab chat cleanliness),
 * shown once there are 2+ agent tabs or terminal view is active.
 */
export function showMachineTabStrip(session: Pick<SessionEntry, "tabs">, terminalViewOn: boolean): boolean {
  return session.tabs.length > 1 || terminalViewOn;
}

/**
 * Under a machine session's title bar (21.08): its agent tabs with the "+"
 * that adds one (only when 2+ tabs exist or terminal view is active), the
 * terminal view switch, optional legacy location strip, and what it hides or
 * why it cannot be reached (21.09).
 */
export function MachineSessionStrips({
  session,
  selected,
  cloud,
  newTab,
  terminalView,
  showLocationBanner = false,
}: {
  session: SessionEntry;
  selected: SelectedSessionTab | null;
  cloud: CloudSessionModel;
  /** The "+" that opens a tab (the cloud session's tab actions). */
  newTab: ReactNode;
  /** The chat or terminal switch of the open tab, when it has one. */
  terminalView: { on: boolean; disabled: boolean; toggle: () => void } | null;
  /** Opt-in legacy full-width location banner ("Runs on <machine>..."). Default false. */
  showLocationBanner?: boolean;
}) {
  const machine = cloud.machine!;
  const view = machineVersionView(machine.record, machine.state, cloud.client, cloud.ports.state, useThisVersion());
  const stripVisible = showMachineTabStrip(session, !!terminalView?.on);
  const viewLabel = terminalView?.on ? "Back to chat" : "Show terminal view";
  const [closeError, setCloseError] = useState<string | null>(null);
  const [closingTabs, setClosingTabs] = useState<ReadonlySet<string>>(() => new Set());
  const close = async (tabId: string) => {
    if (closingTabs.has(tabId)) return;
    setClosingTabs((prev) => new Set(prev).add(tabId));
    setCloseError(null);
    const client = cloud.client;
    try {
      if (!client) throw new Error(`Tabs close once ${machine.name} is connected.`);
      const runtimeId = parseMachineKey(session.id)?.sessionId;
      if (!runtimeId) return;
      await client.closeAgentTab(runtimeId, tabId, true);
      await syncLiveTabs(machineAgentScope(machine.machineId), client).catch(() => undefined);
    } catch (error) {
      setCloseError(errorMessage(error));
    } finally {
      setClosingTabs((prev) => {
        if (!prev.has(tabId)) return prev;
        const next = new Set(prev);
        next.delete(tabId);
        return next;
      });
    }
  };
  return (
    <>
      {stripVisible && (
        <div className="flex h-9 shrink-0 items-stretch border-b border-hairline pl-2" role="tablist" aria-label="Tabs" data-testid="machine-tab-strip">
          <div className="flex min-w-0 flex-1 items-stretch overflow-x-auto">
            {session.tabs.map((tab) => {
              const on = selected?.kind === "agent" && selected.id === tab.id;
              return (
                <div key={tab.id} className={cn("group relative flex min-w-[4.75rem] max-w-56 shrink items-center", on && "after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-t-full after:bg-foreground")}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={on}
                    onClick={() => selectSessionTab(session.id, { kind: "agent", id: tab.id })}
                    className={cn("flex h-full min-w-0 items-center gap-1.5 pr-6 pl-2 text-xs", on ? "text-foreground" : "text-muted-foreground hover:text-foreground")}
                    title={tab.title ?? undefined}
                  >
                    <TabStatusMark status={tab.status}>
                      <AgentMark id={tab.harness} className="size-3.5 shrink-0" decorative />
                    </TabStatusMark>
                    <span className="truncate">{tab.title || tab.harness}</span>
                    {/* Which of the machine's accounts its agent runs on, when it has several there (PRO-408). */}
                    <TabAccountMark tab={tab} />
                    {tab.status && SPOKEN_STATUS.has(tab.status) && <span role="img" aria-label={TAB_STATUS_LABEL[tab.status]} className="sr-only" />}
                  </button>
                  {cloud.manage && (
                    <button
                      type="button"
                      aria-label={`Close ${tab.title || tab.harness}`}
                      disabled={closingTabs.has(tab.id)}
                      onClick={() => void close(tab.id)}
                      className="absolute right-1 flex size-4 items-center justify-center rounded-sm text-faint opacity-0 hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 disabled:opacity-40"
                    >
                      <X className="size-3" />
                    </button>
                  )}
                </div>
              );
            })}
            <div className="flex shrink-0 items-center [&_button]:size-7">{newTab}</div>
          </div>
          {terminalView && (
            <WithTooltip label={viewLabel} shortcut="session.toggleTerminalView">
              <button
                type="button"
                aria-label={viewLabel}
                aria-pressed={terminalView.on}
                disabled={terminalView.disabled}
                onClick={terminalView.toggle}
                className={cn("flex shrink-0 items-center gap-1.5 px-3 text-xs", terminalView.on ? "text-foreground" : "text-muted-foreground hover:text-foreground")}
                data-testid="machine-terminal-view"
              >
                {terminalView.on ? <MessageSquare className="size-3.5" aria-hidden /> : (
                  <><KbdGroup keys={shortcutKeys("session.toggleTerminalView")} /><SquareTerminal className="size-3.5" aria-hidden /></>
                )}
              </button>
            </WithTooltip>
          )}
        </div>
      )}
      {closeError && (
        <p role="alert" className="border-b border-hairline px-3 py-1 text-xs text-destructive">
          {closeError}
        </p>
      )}
      {showLocationBanner && <MachineLocation machine={machine.record} name={machine.name} state={machine.state} />}
      <MachineHiddenFeatures machineId={machine.machineId} view={view} />
      <MachineConnectionNotice machineId={machine.machineId} name={machine.name} state={machine.state} />
    </>
  );
}

/**
 * The session while its machine is not there (21.09, "Session while
 * reconnecting" and the inline messages): what is happening, and that the
 * agent keeps working on the machine. The composer keeps what is typed and
 * says it cannot send until the machine is back.
 */
export function MachineConnectionNotice({ machineId, name, state }: { machineId: string; name: string; state: MachineConnectionState }) {
  useTick(state.state === "reconnecting");
  const [pairing, setPairing] = useState(false);
  if (state.state === "connecting" || state.state === "reconnecting" || state.state === "updating") {
    const title = state.state === "updating" ? `${name} is updating` : state.state === "connecting" ? `Connecting to ${name}` : `Reconnecting to ${name}`;
    const trying = state.state === "updating" ? "Back in under a minute." : tryingText(state.trying);
    const detail = [trying, "The agent keeps working there."].filter(Boolean).join(" ");
    return (
      <div className="flex shrink-0 items-start gap-2.5 border-b border-hairline px-4 py-2.5 text-xs" role="status" data-testid="machine-session-reconnecting">
        <ProcessingMark decorative className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <div className="min-w-0">
          <div className="text-foreground">{title}</div>
          <div className="text-muted-foreground">{detail}</div>
        </div>
      </div>
    );
  }
  if (state.state === "offline") {
    return (
      <div className="shrink-0 border-b border-hairline px-3 py-2" data-testid="machine-session-unreachable" data-state="offline">
        <MachineMessage
          kind="unreachable"
          name={name}
          action={
            <Button size="xs" variant="outline" onClick={() => void reconnectMachine(machineId)}>
              <RotateCw /> Try again
            </Button>
          }
        />
      </div>
    );
  }
  if (state.state === "accessRemoved") {
    // Revoked on the machine: pairing again is the way back (AC: "offers pairing again").
    return (
      <div className="shrink-0 border-b border-hairline px-3 py-2" data-testid="machine-session-unreachable" data-state="accessRemoved">
        <MachineMessage
          kind="accessRemoved"
          name={name}
          action={
            <>
              <Button size="xs" variant="outline" onClick={() => setPairing(true)}>
                Pair again
              </Button>
              <Button size="xs" variant="ghost" onClick={() => selectCloudWorkspace(machineSectionKey(machineId))}>
                Machine settings
              </Button>
            </>
          }
        />
        <AddMachineDialog open={pairing} onOpenChange={setPairing} onPaired={() => void refreshPairedMachines().then(() => reconnectMachine(machineId))} />
      </div>
    );
  }
  if (state.state === "disconnected") {
    // The person on the machine pressed Disconnect (PRO-357): nothing retries until Try again, which works once they let this Mac back.
    return (
      <div className="flex shrink-0 items-center gap-2.5 border-b border-hairline px-4 py-2 text-xs" role="status" data-testid="machine-session-unreachable" data-state="disconnected">
        <Unplug className="size-3.5 shrink-0 text-warning" aria-hidden />
        <span className="min-w-0 flex-1 text-foreground">{name} disconnected {thisComputer}. Try again once it lets {thisComputer} back.</span>
        <Button size="xs" variant="outline" onClick={() => void reconnectMachine(machineId)}>
          <RotateCw /> Try again
        </Button>
      </div>
    );
  }
  if (state.state === "idle" && isMachineDisconnected(machineId)) {
    // Let go of with Disconnect: nothing reconnects until Try again. (Idle before the first read at launch says nothing.)
    return (
      <div className="flex shrink-0 items-center gap-2.5 border-b border-hairline px-4 py-2 text-xs" role="status" data-testid="machine-session-disconnected">
        <Unplug className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 text-foreground">Not connected to {name}. Sessions there keep running.</span>
        <Button size="xs" variant="outline" onClick={() => void reconnectMachine(machineId)}>
          <RotateCw /> Try again
        </Button>
      </div>
    );
  }
  return null;
}

const MIN_HEIGHT = 120;
const MAX_HEIGHT = 800;
const clampHeight = (h: number) => Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, h));

/**
 * The right panel's terminals for a machine session (21.08): shells on the
 * machine in the session's folder, named after the machine ("Mac mini
 * terminal 1"), one shown at a time. They are the machine's: they keep
 * running when this Mac closes the view, and every paired computer lists
 * them.
 */
export function MachineTerminalDock({ cloud, onHideDock }: { cloud: CloudSessionModel; onHideDock?: () => void }) {
  const machine = cloud.machine!;
  const prefs = usePrefs();
  const open = prefs.panelTerminalOpen;
  const { selected } = useCloudTerminals(cloud.workspaceKey);
  // Setup and Run (PRO-403): the machine's scripts for this session, and their runs there.
  const runs = useMachineSessionRuns(cloud);
  // Its shells, then each action's run, named by its action; the setup's terminal shows under Setup.
  const terminals = cloud.terminals.filter((terminal) => terminal.run?.kind !== "setup");
  const [fixed, setFixed] = useState<"setup" | "run" | null>(null);
  const current: CloudTerminal | undefined = terminals.find((terminal) => terminal.id === selected) ?? terminals.at(-1);
  const view = fixed ?? "terminal";
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [height, setHeight] = useState(() => clampHeight(prefs.panelTerminalHeight));
  const dragging = useRef<{ y: number; h: number } | null>(null);
  const label = (terminal: CloudTerminal) => (terminal.run?.kind === "action" ? terminal.run.name : `${machine.name} terminal ${terminal.number}`);
  const shells = terminals.filter((terminal) => !terminal.run);
  const setupMark = setupDot(runs?.info?.setup ?? undefined);
  const runMark = runDot([...(runs?.source.runs.values() ?? [])]);
  const showTerminal = (id: string) => {
    selectCloudTerminal(cloud.workspaceKey, id);
    setFixed(null);
    setPrefs({ panelTerminalOpen: true });
  };
  const showFixed = (tab: "setup" | "run") => {
    setFixed(tab);
    setPrefs({ panelTerminalOpen: true });
  };

  const add = async () => {
    if (starting) return;
    setStarting(true);
    setError(null);
    setPrefs({ panelTerminalOpen: true });
    try {
      await cloud.openTerminal();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStarting(false);
    }
  };
  const toggle = () => {
    if (open) return setPrefs({ panelTerminalOpen: false });
    if (!terminals.length && cloud.connected) return void add();
    setPrefs({ panelTerminalOpen: true });
  };
  const closeOne = (terminal: CloudTerminal) => void closeCloudTerminal(cloud.workspaceKey, cloud.client, terminal.id).catch((e: unknown) => setError(errorMessage(e)));
  // When another surface selects a terminal (shortcut, "+" menu, Session Overview), leave Setup/Run view without auto-expanding on initial sync.
  const shown = useRef(selected);
  useLayoutEffect(() => {
    if (selected && selected !== shown.current && terminals.some((terminal) => terminal.id === selected)) {
      setFixed(null);
    }
    shown.current = selected;
  }, [selected, terminals]);
  useEffect(() => setError(null), [cloud.connected]);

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

  const onSeparatorKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 48 : 16;
    let next: number | null = null;
    if (e.key === "ArrowUp") next = clampHeight(height + step);
    else if (e.key === "ArrowDown") next = clampHeight(height - step);
    else if (e.key === "Home") next = MIN_HEIGHT;
    else if (e.key === "End") next = MAX_HEIGHT;
    if (next === null) return;
    e.preventDefault();
    setHeight(next);
    setPrefs({ panelTerminalHeight: next });
  };

  return (
    <section aria-label="Terminal" data-testid="machine-terminal-dock" className="@container relative flex shrink-0 flex-col border-t border-hairline bg-card" style={open ? { height, maxHeight: "75%" } : undefined}>
      {open && (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label="Resize terminal"
          aria-valuemin={MIN_HEIGHT}
          aria-valuemax={MAX_HEIGHT}
          aria-valuenow={height}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onKeyDown={onSeparatorKeyDown}
          className="absolute -top-1 left-0 z-10 h-2 w-full cursor-row-resize outline-none hover:bg-ring/30 focus-visible:bg-ring/50 focus-visible:ring-2 focus-visible:ring-ring/40"
        />
      )}
      <div className={cn("flex h-10 shrink-0 items-center gap-0.5 bg-card px-1 @[340px]:gap-1 @[340px]:px-1.5", open && "border-b border-hairline")}>
        <Button variant="ghost" size="icon-xs" aria-label={open ? "Hide terminal" : "Show terminal"} aria-expanded={open} onClick={toggle} className="shrink-0 text-muted-foreground">
          {open ? <ChevronDown /> : <ChevronUp />}
        </Button>
        <div role="tablist" aria-label="Terminals" className="flex h-full min-w-0 flex-1 items-center gap-0.5 overflow-x-auto scrollbar-thin">
          {runs && (
            <>
              <button type="button" role="tab" aria-selected={open && view === "setup"} title={setupMark.label} onClick={() => showFixed("setup")} className={dockTabClass(open && view === "setup")}>
                Setup<DockDot {...setupMark} />
              </button>
              <button type="button" role="tab" aria-selected={open && view === "run"} title={runMark.label} onClick={() => showFixed("run")} className={dockTabClass(open && view === "run")}>
                Run<DockDot {...runMark} />
              </button>
            </>
          )}
          {!shells.length && (
            <button type="button" onClick={() => (terminals.length ? void add() : toggle())} disabled={!cloud.connected} className={cn(dockTabClass(false), "disabled:opacity-50")}>
              {machine.name} terminal
            </button>
          )}
          {terminals.map((terminal) => {
            const on = open && view === "terminal" && terminal.id === current?.id;
            return (
              <div
                key={terminal.id}
                className={cn(
                  "group flex h-6 shrink-0 items-center rounded-full transition-colors",
                  on ? "bg-selected text-foreground shadow-hairline" : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={on}
                  onClick={() => showTerminal(terminal.id)}
                  className={cn(
                    dockTabClass(on),
                    "h-full bg-transparent text-inherit shadow-none hover:bg-transparent hover:text-inherit",
                    cloud.manage && "pl-1 pr-0.5 @[340px]:pl-1.5 @[340px]:pr-0.5 @[440px]:pl-2 @[440px]:pr-0.5",
                  )}
                >
                  {label(terminal)}
                </button>
                {cloud.manage && (
                  <button
                    type="button"
                    aria-label={`Close ${label(terminal)}`}
                    onClick={() => closeOne(terminal)}
                    className={cn(
                      "mr-0.5 flex size-4 items-center justify-center rounded-full text-muted-foreground outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
                      on ? "opacity-80 hover:opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
                    )}
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <div className="flex shrink-0 items-center">
          <WithTooltip label={`New terminal on ${machine.name}`}>
            <Button variant="ghost" size="icon-xs" aria-label={`New terminal on ${machine.name}`} disabled={starting || !cloud.connected || !cloud.manage} onClick={() => void add()} className="text-muted-foreground">
              <Plus />
            </Button>
          </WithTooltip>
          <WithTooltip label="Hide bottom terminal dock">
            <Button
              variant="ghost"
              size="icon-xs"
              data-testid="terminal-dock-hide"
              aria-label="Hide bottom terminal dock"
              onClick={() => (onHideDock ? onHideDock() : setPrefs({ panelTerminalDock: false, panelTerminalOpen: false }))}
              className="text-muted-foreground hover:text-foreground"
            >
              <PanelBottomClose className="size-3.5" />
            </Button>
          </WithTooltip>
        </div>
      </div>
      {open && (
        <div className="relative flex min-h-0 flex-1 flex-col">
          {error && (
            <p role="alert" className="px-3 py-2 text-xs text-destructive">
              {error}
            </p>
          )}
          {view === "setup" && runs && <MachineSetupPane cloud={cloud} runs={runs} />}
          {view === "run" && runs && <MachineRunPane cloud={cloud} runs={runs} onShow={showTerminal} />}
          {view === "terminal" && !cloud.connected && !terminals.length && <p className="px-3 py-2 text-xs text-muted-foreground">Terminals open once {machine.name} is connected.</p>}
          {view === "terminal" && current && cloud.client && (
            <CloudTerminalPane
              key={current.id}
              workspace={cloud.workspaceKey}
              terminal={current}
              client={cloud.client}
              connected={cloud.connected}
              manage={cloud.manage}
              mayControl={cloud.mayControlTerminals}
              base={cloud.terminalBase}
            />
          )}
        </div>
      )}
    </section>
  );
}
