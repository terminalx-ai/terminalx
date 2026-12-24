import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { thisComputer } from "@/lib/platform";
import { ChevronDown, ChevronUp, PanelBottomClose, Play, Plus, RotateCw, SquareTerminal, Unplug, Wrench } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { CloudTerminalPane } from "@/components/cloud/CloudTerminalPane";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { CloudSessionModel } from "@/lib/cloudSession";
import { closeCloudTerminal, selectCloudTerminal, useCloudTerminals, type CloudTerminal } from "@/lib/cloudTerminals";
import { isMachineDisconnected, reconnectMachine, refreshPairedMachines } from "@/lib/machineConnections";
import { machineVersionView, useThisVersion } from "@/lib/machineUpdate";
import { setPrefs, usePrefs } from "@/lib/prefs";
import type { SelectedSessionTab } from "@/lib/terminal";
import { selectCloudWorkspace } from "@/lib/sessions";
import type { SessionEntry } from "@/types/session";
import { machineSectionKey } from "@/types/target";
import type { MachineConnectionState } from "@/types/machines";
import { DockAction, DockActions, DockShellTab, dockTabClass, dockTabIconClass } from "@/components/terminal/DockChrome";
import { DockDot, runDot, setupDot } from "@/components/terminal/TerminalDock";
import { useMachineSessionRuns } from "@/lib/machineRuns";
import { MachineChip, MachineLocation, tryingText, useTick } from "./connectionStatus";
import { MachineRunPane, MachineSetupPane } from "./MachineRunPanes";
import { MachineHiddenFeatures } from "./MachineFeatureNotice";
import { MachineMessage } from "./MachineMessage";
import { AddMachineDialog } from "./AddMachineDialog";

export { MACHINE_LOCAL_ONLY } from "./MachineMessage";

/** The header's first mark for a machine session: the machine, its state and route (21.08, 21.09). */
export function MachineSessionChip({ cloud }: { cloud: CloudSessionModel }) {
  const machine = cloud.machine!;
  const view = machineVersionView(machine.record, machine.state, cloud.client, cloud.ports.state, useThisVersion());
  return <MachineChip machine={machine.record} name={machine.name} state={view.shownState} />;
}

/**
 * Center tab strips have been removed across all session types in favor of
 * left-sidebar session switching and right-sidebar tools.
 */
export function showMachineTabStrip(_session: Pick<SessionEntry, "tabs">, _terminalViewOn: boolean): boolean {
  return false;
}

/**
 * Under a machine session's title bar (21.08): optional legacy location strip
 * and connection/feature notices (21.09). Sessions switch in the left sidebar
 * and terminals live in the right panel dock — no center tab bar is rendered.
 */
export function MachineSessionStrips({
  cloud,
  showLocationBanner = false,
}: {
  session: SessionEntry;
  selected: SelectedSessionTab | null;
  cloud: CloudSessionModel;
  /** Retained for prop compatibility; center tab creation is removed. */
  newTab?: ReactNode;
  /** Retained for prop compatibility; terminal view switching lives in the session header/menu. */
  terminalView?: { on: boolean; disabled: boolean; toggle: () => void } | null;
  /** Opt-in legacy full-width location banner ("Runs on <machine>..."). Default false. */
  showLocationBanner?: boolean;
}) {
  const machine = cloud.machine!;
  const view = machineVersionView(machine.record, machine.state, cloud.client, cloud.ports.state, useThisVersion());
  return (
    <>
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
    <section aria-label="Terminal" data-testid="machine-terminal-dock" className="@container relative flex shrink-0 flex-col border-t border-hairline-strong bg-chat" style={open ? { height, maxHeight: "75%" } : undefined}>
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
      <div className="flex h-10 shrink-0 items-center gap-0.5 px-1 @[340px]:gap-1 @[340px]:px-2">
        <Button variant="ghost" size="icon-xs" aria-label={open ? "Hide terminal" : "Show terminal"} aria-expanded={open} onClick={toggle} className="shrink-0 rounded-[6px] text-muted-foreground">
          {open ? <ChevronDown /> : <ChevronUp />}
        </Button>
        <div role="tablist" aria-label="Terminals" className="flex h-full min-w-0 flex-1 items-center gap-0.5 overflow-x-auto scrollbar-thin">
          {runs && (
            <>
              <button type="button" role="tab" aria-selected={open && view === "setup"} title={setupMark.label} onClick={() => showFixed("setup")} className={dockTabClass(open && view === "setup")}>
                <Wrench aria-hidden className={dockTabIconClass} />Setup<DockDot {...setupMark} />
              </button>
              <button type="button" role="tab" aria-selected={open && view === "run"} title={runMark.label} onClick={() => showFixed("run")} className={dockTabClass(open && view === "run")}>
                <Play aria-hidden className={dockTabIconClass} />Run<DockDot {...runMark} />
              </button>
            </>
          )}
          {!shells.length && (
            <button type="button" onClick={() => (terminals.length ? void add() : toggle())} disabled={!cloud.connected} className={cn(dockTabClass(false), "disabled:opacity-50")}>
              <SquareTerminal aria-hidden className={dockTabIconClass} />{machine.name} terminal
            </button>
          )}
          {terminals.map((terminal) => {
            const on = open && view === "terminal" && terminal.id === current?.id;
            return (
              <DockShellTab
                key={terminal.id}
                label={label(terminal)}
                selected={on}
                onSelect={() => showTerminal(terminal.id)}
                onClose={cloud.manage ? () => closeOne(terminal) : undefined}
              />
            );
          })}
        </div>
        <DockActions>
          <DockAction label={`New terminal on ${machine.name}`} disabled={starting || !cloud.connected || !cloud.manage} onClick={() => void add()}>
            <Plus />
          </DockAction>
          <DockAction
            label="Hide bottom terminal dock"
            data-testid="terminal-dock-hide"
            onClick={() => (onHideDock ? onHideDock() : setPrefs({ panelTerminalDock: false, panelTerminalOpen: false }))}
          >
            <PanelBottomClose />
          </DockAction>
        </DockActions>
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
