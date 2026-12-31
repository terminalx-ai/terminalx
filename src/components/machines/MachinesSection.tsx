import { lazy, Suspense, useState } from "react";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { thisComputer } from "@/lib/platform";
import { ChevronDown, Folder, FolderGit2, Plus, RotateCw, ShieldX, SquareTerminal, WifiOff } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { useFold } from "@/components/layout/useFold";
import { actionRow } from "@/components/layout/RowActions";
import { SIDEBAR_MENU_PLACEMENT } from "@/components/layout/sidebarMenu";
import { formatMachineAttachError, machineConnection, reconnectMachine, refreshPairedMachines, useMachineConnections } from "@/lib/machineConnections";
import { useMachineProjects, type MachineProjectNode } from "@/lib/machineCatalog";
import { useSidebarFilter } from "@/lib/sidebarFilter";
import { selectCloudWorkspace, useSessionStore } from "@/lib/sessions";
import { cn } from "@/lib/cn";
import { machineSectionKey } from "@/types/target";
import type { MachineConnectionState, PairedMachine } from "@/types/machines";
import { MachineIcon, MachineStateMark, isSshTunnelRoute, lastSeenSentence, machineStateHint, machineStateLabel, useTick } from "./connectionStatus";
const AddMachineDialog = lazy(() => import("./AddMachineDialog").then((m) => ({ default: m.AddMachineDialog })));
const AddMachineProjectDialog = lazy(() => import("./AddMachineProjectDialog").then((m) => ({ default: m.AddMachineProjectDialog })));
import { MachineProjectGroup, shownMachineSessions } from "./MachineSidebarRows";
const OpenSshHostDialog = lazy(() => import("./OpenSshHostDialog").then((m) => ({ default: m.OpenSshHostDialog })));
import { startMachineSession } from "./machineNewSession";

/**
 * The sidebar's machines (PRO-345, PRO-346, screen 21.01): one section per
 * paired machine. Its header is the machine's name with its live state
 * (`Direct`, `Relay`, `Offline · seen 14:02`), a + that starts a session in
 * one of its projects, and a fold; choosing the name opens the machine's view.
 * Under it come its projects, each with its sessions. A machine that cannot be
 * reached keeps its section, dimmed, with the sessions it last reported.
 * Nothing shows while no machine is paired.
 */
/** `archivedOnly`: in the sidebar's Archived view, each machine lists only its archived sessions. */
export function MachinesSection({ archivedOnly = false }: { archivedOnly?: boolean } = {}) {
  const store = useMachineConnections();
  const sessions = useSessionStore();
  const [sshHostOpen, setSshHostOpen] = useState(false);
  if (!store.machines.length) return null;
  return (
    <div role="group" aria-label="Machines" className="group/machines min-w-0" data-testid="machines-section">
      <div className="flex h-7 min-w-0 items-center gap-1 pl-2.5 pr-1" data-testid="machines-heading">
        <span className="min-w-0 truncate text-body font-medium text-faint">Machines</span>
        <div className="ml-auto flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover/machines:opacity-100 focus-within:opacity-100">
          <WithTooltip label="Connect SSH host…">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Connect SSH host…"
              className="rounded-md text-faint hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-ring/40"
              data-testid="machines-connect-ssh"
              onClick={() => setSshHostOpen(true)}
            >
              <SquareTerminal className="size-3.5" />
            </Button>
          </WithTooltip>
        </div>
      </div>
      {store.machines.map((machine) => {
        const { state, connection, attachError } = machineConnection(store, machine.machineId);
        return (
          <MachineSection
            key={machine.machineId}
            machine={machine}
            state={state}
            client={connection?.client ?? null}
            attachError={attachError}
            selected={sessions.selectedCloudWorkspace === machineSectionKey(machine.machineId)}
            archivedOnly={archivedOnly}
          />
        );
      })}
      {sshHostOpen && (
        <Suspense fallback={null}>
          <OpenSshHostDialog open={sshHostOpen} onOpenChange={setSshHostOpen} />
        </Suspense>
      )}
    </div>
  );
}

function MachineSection({ machine, state, client, attachError, selected, archivedOnly }: { machine: PairedMachine; state: MachineConnectionState; client: WorkspaceRpcClient | null; attachError: string | null; selected: boolean; archivedOnly: boolean }) {
  const now = useTick(state.state === "reconnecting");
  const label = machineStateLabel(state, machine, { seen: true, compact: true });
  const fullLabel = machineStateLabel(state, machine, { seen: true });
  const formattedError = attachError ? formatMachineAttachError(attachError, machine) : null;
  const hint = formattedError
    ? formattedError.message
    : state.state === "direct" && machine.ssh != null && isSshTunnelRoute(state.route, machine)
      ? `Connected over SSH tunnel (${machine.ssh.target})`
      : machineStateHint(state, machine.name, now, machine);
  const sectionKey = machineSectionKey(machine.machineId);
  const [open, toggle] = useFold(sectionKey, true);
  const [pairAgainOpen, setPairAgainOpen] = useState(false);
  const store = useSessionStore();
  const filter = useSidebarFilter();
  const { entry, projects } = useMachineProjects(machine.machineId);
  // What it shows comes from the machine's live answers, or from what it last said.
  const reachable = entry?.source === "live";
  const connected = (state.state === "direct" || state.state === "relay") && client != null;
  const showArchived = store.showArchived && filter.filter === "all";
  const groups = projects
    .map((node) => ({ node, sessions: shownMachineSessions(node.sessions, { showArchived: showArchived || archivedOnly, shows: filter.shows, selectedId: store.selectedSessionId })
      .filter((row) => !archivedOnly || row.archived) }))
    // A filter, or the Archived view, shows only the projects it found something in.
    .filter(({ sessions }) => (!filter.active && !archivedOnly) || sessions.length > 0);
  const startable = projects.filter((node) => !node.project.archived);
  // The header's + and fold sit over the end of its row, beside the section rather than in it:
  // the section's own control is the header button that opens the machine.
  return (
    <div className="relative mb-5 min-w-0">
      <section
        aria-label={machine.name}
        className="min-w-0"
        data-testid="machine-section"
        data-machine={machine.machineId}
        data-state={state.state}
        data-reachable={reachable ? "true" : "false"}
      >
        <div
          data-row-selected={selected ? "true" : undefined}
          className={cn(actionRow, "flex h-7 min-w-0 items-center rounded-lg pr-14 transition-colors duration-150", selected ? "bg-selected" : "hover:bg-surface-hover")}
        >
          <button
            type="button"
            data-row-trigger
            onClick={() => selectCloudWorkspace(sectionKey)}
            aria-current={selected ? "page" : undefined}
            title={hint}
            className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-lg pl-2.5 pr-2 text-left outline-none"
          >
            <MachineIcon machine={machine} className="size-3.5 shrink-0 text-muted-foreground" />
            <span className={cn("min-w-0 flex-1 truncate text-body font-medium transition-colors", selected ? "text-foreground" : "text-muted-foreground group-hover/row:text-foreground")} title={machine.name}>
              {machine.name}
            </span>
            <span
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap"
              title={fullLabel !== label ? fullLabel : undefined}
              data-testid="machine-state-badge"
            >
              <MachineStateMark state={state} />
              <span className="text-support text-faint" title={fullLabel !== label ? fullLabel : undefined} data-testid="machine-state-label">
                {label}
              </span>
            </span>
          </button>
        </div>
        {attachError && formattedError && (
          <div className="mx-2 mt-1 flex items-start gap-1.5 rounded-md px-2 py-1.5 text-body text-destructive bg-destructive/8" role="alert" title={attachError}>
            <span className="min-w-0 flex-1 leading-snug">{formattedError.message}</span>
            {formattedError.action === "pair-again" ? (
              <button
                type="button"
                onClick={() => setPairAgainOpen(true)}
                className="shrink-0 font-medium text-foreground underline underline-offset-2 hover:text-accent"
              >
                {formattedError.actionLabel}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void reconnectMachine(machine.machineId)}
                className="shrink-0 font-medium text-foreground underline underline-offset-2 hover:text-accent"
              >
                {formattedError.actionLabel}
              </button>
            )}
          </div>
        )}
        {pairAgainOpen && (
          <AddMachineDialog
            open={pairAgainOpen}
            onOpenChange={setPairAgainOpen}
            onPaired={() => void refreshPairedMachines().then(() => reconnectMachine(machine.machineId))}
          />
        )}
        {open && groups.length > 0 && (
          <div
            className={cn("mt-0.5 flex flex-col gap-px pl-3.5 transition-opacity", !reachable && "opacity-60")}
            data-testid="machine-projects"
            title={reachable ? undefined : `${machine.name} cannot be reached: these are the sessions it last reported.`}
          >
            {groups.map(({ node, sessions }) => (
              <MachineProjectGroup key={node.key} node={node} sessions={sessions} reachable={reachable} filtered={filter.active} />
            ))}
          </div>
        )}
        {open && <MachineAwayCard machine={machine} state={state} />}
      </section>
      <div className="absolute right-1 top-0 flex h-7 items-center gap-0.5" data-testid="machine-header-actions" data-machine={machine.machineId}>
        <NewMachineSession machine={machine} projects={startable} client={client} connected={connected} />
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={toggle}
          aria-expanded={open}
          aria-label={open ? `Collapse ${machine.name}` : `Expand ${machine.name}`}
          data-testid="machine-fold"
          className="text-faint"
        >
          <ChevronDown className={cn("transition-transform", !open && "-rotate-90")} />
        </Button>
      </div>
    </div>
  );
}

/** The header's +: opens AddMachineProjectDialog when connected with 0 projects, goes straight into the new-agent form with 1 project, else shows a menu of projects. */
function NewMachineSession({
  machine,
  projects,
  client,
  connected,
}: {
  machine: PairedMachine;
  projects: MachineProjectNode[];
  client: WorkspaceRpcClient | null;
  connected: boolean;
}) {
  const [addingProject, setAddingProject] = useState(false);
  const label = `New session on ${machine.name}`;
  const menu = useRowMenu();
  if (projects.length === 0) {
    const canAdd = connected && client != null;
    return (
      <>
        <WithTooltip label={canAdd ? `Add a project on ${machine.name}` : `${machine.name} lists no projects yet`}>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            disabled={!canAdd}
            className="text-faint"
            data-testid="machine-new-session"
            onClick={() => {
              if (canAdd) setAddingProject(true);
            }}
          >
            <Plus />
          </Button>
        </WithTooltip>
        {addingProject && client && (
          <Suspense fallback={null}>
            <AddMachineProjectDialog
              machine={machine}
              client={client}
              onClose={() => setAddingProject(false)}
              onAdded={(project) => {
                setAddingProject(false);
                startMachineSession(machine.machineId, project.projectId);
              }}
            />
          </Suspense>
        )}
      </>
    );
  }
  if (projects.length === 1) {
    const only = projects[0];
    return (
      <WithTooltip label={`New session in ${only.project.name}`}>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={label}
          className="text-faint"
          data-testid="machine-new-session"
          onClick={() => startMachineSession(machine.machineId, only.project.projectId)}
        >
          <Plus />
        </Button>
      </WithTooltip>
    );
  }
  return (
    <DropdownMenu {...menu.root}>
      <WithTooltip label={label}>
        <DropdownMenuTrigger asChild {...menu.trigger}>
          <Button variant="ghost" size="icon-xs" aria-label={label} className="text-faint" data-testid="machine-new-session">
            <Plus />
          </Button>
        </DropdownMenuTrigger>
      </WithTooltip>
      <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-[15rem]">
        <DropdownMenuLabel>New session in…</DropdownMenuLabel>
        {projects.map((node) => {
          const Glyph = node.project.kind === "git" ? FolderGit2 : Folder;
          return (
            <DropdownMenuItem key={node.key} onSelect={() => startMachineSession(machine.machineId, node.project.projectId)} title={node.project.path}>
              <Glyph /> <span className="truncate">{node.project.name}</span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Under a machine's rows while it cannot be reached (21.09, "Sidebar ·
 * machine can't be reached"): that it isn't reachable, when it was last seen,
 * that its sessions keep running and this list catches up when it
 * reconnects, with Try again and Machine settings. A machine that revoked
 * this Mac offers to pair again instead.
 */
export function MachineAwayCard({ machine, state }: { machine: PairedMachine; state: MachineConnectionState }) {
  const [pairing, setPairing] = useState(false);
  if (state.state !== "offline" && state.state !== "accessRemoved") return null;
  const removed = state.state === "accessRemoved";
  const seen = state.state === "offline" && state.lastSeenAt ? state.lastSeenAt : machine.lastSeenAt;
  const Icon = removed ? ShieldX : WifiOff;
  const title = removed ? `${machine.name} no longer allows ${thisComputer}` : `${machine.name} isn’t reachable`;
  const detail = removed
    ? `It was revoked on ${machine.name}. Sessions there keep running; pair again to see them here.`
    : [seen ? lastSeenSentence(seen) : null, "Sessions there keep running, and this list catches up when it reconnects."].filter(Boolean).join(" ");
  const settings = (
    <Button size="sm" variant="outline" onClick={() => selectCloudWorkspace(machineSectionKey(machine.machineId))}>
      Machine settings
    </Button>
  );
  return (
    <div className="tx-quiet mx-1 mt-1.5 grid gap-1.5 rounded-lg p-3" role="status" data-testid="machine-away-card" data-state={state.state}>
      <div className="flex min-w-0 items-center gap-2 text-body font-medium text-foreground">
        <Icon className="size-3.5 shrink-0 text-destructive" aria-hidden />
        <span className="min-w-0 truncate">{title}</span>
      </div>
      <p className="text-support leading-[1.4] text-muted-foreground">{detail}</p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        {removed ? (
          <Button size="sm" onClick={() => setPairing(true)}>
            Pair again
          </Button>
        ) : (
          <Button size="sm" onClick={() => void reconnectMachine(machine.machineId)}>
            <RotateCw /> Try again
          </Button>
        )}
        {settings}
      </div>
      {removed && pairing && (
        <Suspense fallback={null}>
          <AddMachineDialog open={pairing} onOpenChange={setPairing} onPaired={() => void refreshPairedMachines().then(() => reconnectMachine(machine.machineId))} />
        </Suspense>
      )}
    </div>
  );
}
