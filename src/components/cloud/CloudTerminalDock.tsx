import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, PanelBottomClose, Plus, X } from "@/icons";
import { CloudTerminalPane } from "@/components/cloud/CloudTerminalPane";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { CloudSessionModel } from "@/lib/cloudSession";
import { closeCloudTerminal, selectCloudTerminal, useCloudTerminals, type CloudTerminal } from "@/lib/cloudTerminals";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { dockTabClass } from "@/components/terminal/TerminalDock";

const MIN_HEIGHT = 120;
const MAX_HEIGHT = 800;
const clampHeight = (h: number) => Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, h));

/**
 * The right panel's bottom terminal dock for a Cloud VM session, matching
 * Local PC's `TerminalDock` and Paired Machine's `MachineTerminalDock` so
 * shell terminals live in the Right Sidebar rather than as center tabs.
 */
export function CloudTerminalDock({ cloud, onHideDock }: { cloud: CloudSessionModel; onHideDock?: () => void }) {
  const prefs = usePrefs();
  const open = prefs.panelTerminalOpen;
  const { selected, listed } = useCloudTerminals(cloud.workspaceKey);
  const terminals = cloud.terminals;
  const current: CloudTerminal | undefined = terminals.find((terminal) => terminal.id === selected) ?? terminals.at(-1);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [height, setHeight] = useState(() => clampHeight(prefs.panelTerminalHeight));
  const dragging = useRef<{ y: number; h: number } | null>(null);
  const label = (terminal: CloudTerminal) => terminal.title?.trim() || `Terminal ${terminal.number}`;

  const showTerminal = (id: string) => {
    selectCloudTerminal(cloud.workspaceKey, id);
    setPrefs({ panelTerminalOpen: true });
  };

  const add = async () => {
    if (starting) return;
    setStarting(true);
    setError(null);
    setPrefs({ panelTerminalOpen: true });
    try {
      await cloud.openTerminal({ wake: cloud.canWakeForTerminal });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStarting(false);
    }
  };

  /** A new shell in place of one that ended; the ended one stays until the new one is open. */
  const restart = async () => {
    const ended = current;
    await cloud.openTerminal();
    if (ended) await closeCloudTerminal(cloud.workspaceKey, cloud.client, ended.id);
  };

  const canCreate = !starting && !cloud.backend.readOnlyReason && (cloud.connected ? cloud.manage : cloud.canWakeForTerminal);

  const toggle = () => {
    if (open) return setPrefs({ panelTerminalOpen: false });
    if (!terminals.length && canCreate) return void add();
    setPrefs({ panelTerminalOpen: true });
  };

  const closeOne = (terminal: CloudTerminal) =>
    void closeCloudTerminal(cloud.workspaceKey, cloud.client, terminal.id).catch((e: unknown) => setError(errorMessage(e)));

  const shown = useRef(selected);
  useLayoutEffect(() => {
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
    <section
      aria-label="Terminal"
      data-testid="cloud-terminal-dock"
      className="@container relative flex shrink-0 flex-col border-t border-hairline bg-card"
      style={open ? { height, maxHeight: "75%" } : undefined}
    >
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
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={open ? "Hide terminal" : "Show terminal"}
          aria-expanded={open}
          onClick={toggle}
          className="shrink-0 text-muted-foreground"
        >
          {open ? <ChevronDown /> : <ChevronUp />}
        </Button>
        <div role="tablist" aria-label="Terminals" className="flex h-full min-w-0 flex-1 items-center gap-0.5 overflow-x-auto scrollbar-thin">
          {!terminals.length && (
            <button
              type="button"
              onClick={() => (canCreate ? void add() : toggle())}
              disabled={!cloud.connected && !cloud.canWakeForTerminal}
              className={cn(dockTabClass(false), "disabled:opacity-50")}
            >
              Terminal
            </button>
          )}
          {terminals.map((terminal) => {
            const on = open && terminal.id === current?.id;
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
          <WithTooltip label={`New terminal in ${cloud.workspaceName}`}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`New terminal in ${cloud.workspaceName}`}
              disabled={!canCreate}
              onClick={() => void add()}
              className="text-muted-foreground"
            >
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
          {!cloud.connected && !terminals.length && (
            <p className="px-3 py-2 text-xs text-muted-foreground">
              {starting
                ? `Starting ${cloud.workspaceName}…`
                : cloud.comingUp
                  ? `${cloud.workspaceName} is starting. Terminals open once it runs.`
                : cloud.asleep
                  ? "This workspace is stopped. Start it or send a message to open a terminal."
                  : `Terminals open once ${cloud.workspaceName} is connected.`}
            </p>
          )}
          {cloud.connected && !terminals.length && (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-6 text-center text-xs text-muted-foreground" data-testid="cloud-terminal-dock-empty">
              <span role={starting || !listed ? "status" : undefined}>
                {starting
                  ? "Opening a terminal…"
                  : !listed
                    ? "Loading terminals…"
                    : canCreate
                      ? "No terminals open yet."
                      : "No terminals open in this workspace (view-only access)."}
              </span>
              {canCreate && (
                <Button size="xs" variant="secondary" disabled={starting} onClick={() => void add()}>
                  <Plus className="size-3" aria-hidden /> New terminal
                </Button>
              )}
            </div>
          )}
          {current && cloud.client && (
            <CloudTerminalPane
              key={current.id}
              workspace={cloud.workspaceKey}
              terminal={current}
              client={cloud.client}
              connected={cloud.connected}
              manage={cloud.manage}
              mayControl={cloud.mayControlTerminals}
              you={cloud.collab.live ? cloud.collab.you : null}
              base={cloud.terminalBase}
              visible={open}
              focused={open}
              onRestart={cloud.manage ? restart : undefined}
            />
          )}
        </div>
      )}
    </section>
  );
}
