import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ThisComputer } from "@/lib/platform";
import { Check, ChevronDown, Cloud, Folder, Laptop, Plus, RefreshCw, Search, Server, X } from "@/icons";
import { WorkspaceRpcError, type MachineProject, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { RemoteGit } from "@terminalx/portable/workspaceGit";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { cloudProviderIcon, useCloudProviderDescriptors } from "@/lib/cloudProviders";
import { MachineIcon, machineViewStatus } from "@/components/machines/connectionStatus";
import { MachineMessage } from "@/components/machines/MachineMessage";
import { useRuntimeModels } from "@/lib/cloudModels";
import { useMachineCatalog } from "@/lib/machineCatalog";
import { machineConnection, useMachineConnections } from "@/lib/machineConnections";
import { machineFeatureMessage } from "@/lib/machineFeatures";
import { openMachinePage } from "@/lib/machinePage";
import { useClientState } from "@/lib/machineUpdate";
import { agentSignIn, machineWhereRow, pickMachineProject, type MachineAgentReport } from "@/lib/machineNewSession";
import { runningSessionCount, useFreeMemory } from "@/components/machines/useRunningSessions";
import { errorMessage, type Issue } from "@/lib/api";
import { runNewSessionHere, startCloudSessionIn, startMachineSessionIn, useSessionStore } from "@/lib/sessions";
import { cn } from "@/lib/cn";
import type { MachineConnectionState, PairedMachine } from "@/types/machines";
import type { BranchInfo, HarnessInfo } from "@/types/session";
import { BaseBranchMenu } from "./BaseBranchMenu";

/**
 * The machine half of the new-session form (PRO-348, screen 21.07): the
 * "Where it runs" menu, and with a machine chosen, its projects, the
 * project's branches there, and the line under the form that says the agent
 * is signed in there and the project exists there. None of it shows until a
 * machine is paired.
 */

/** A connected machine's live client; null while it is not connected. */
function liveClient(client: WorkspaceRpcClient | null | undefined, state: MachineConnectionState): WorkspaceRpcClient | null {
  if (!client || (state.state !== "direct" && state.state !== "relay")) return null;
  return client.connection.state === "connected" ? client : null;
}

/** The new-session form's machine, while a machine is chosen in its "Where it runs" menu. */
export interface MachineDraft {
  machineId: string;
  machine: PairedMachine | null;
  name: string;
  state: MachineConnectionState;
  /** The live connection; null while the machine is not connected. */
  client: WorkspaceRpcClient | null;
  /** Its projects, archived ones left out. */
  projects: MachineProject[];
  /** The project the session is created in. */
  project: MachineProject | null;
  /**
   * The project the form was on here, when the machine has none of that name
   * (21.09: "terminalx isn't a project on dev-server yet"); null otherwise,
   * and while its projects are not read yet.
   */
  missingProject: string | null;
  /** Its agents (`runtime.agents`); null until read. */
  agents: MachineAgentReport[] | null;
  /** This Mac's agent list narrowed to the ones the machine has, so the pickers name what it can run. */
  harnesses: HarnessInfo[];
  /** Whether a new session on this machine creates a fresh worktree (false preserves transferred uncommitted edits). */
  useWorktree?: boolean;
}

/**
 * The machine the new-session form runs on, from the store's
 * `machineSessionPreset`; null for This Mac.
 * `wantedName` is the project the form was on here: the machine's project of
 * that name is chosen unless one was asked for.
 */
export function useMachineDraft(localHarnesses: HarnessInfo[], wantedName: string | null): MachineDraft | null {
  const store = useSessionStore();
  const preset = store.machineSessionPreset;
  const connections = useMachineConnections();
  const catalog = useMachineCatalog();
  const machineId = preset?.machineId ?? "";
  const { machine, state, connection } = machineConnection(connections, machineId);
  // The connection's own state, so the form follows a drop without waiting for the machine's next event.
  const clientState = useClientState(preset ? (connection?.client ?? null) : null);
  const client = clientState.state === "connected" ? liveClient(connection?.client, state) : null;
  const runtime = useRuntimeModels(client);
  const entry = catalog.machines[machineId];
  return useMemo(() => {
    if (!preset) return null;
    const projects = (entry?.projects ?? []).filter((project) => !project.archived);
    const agents = runtime?.agents ?? null;
    const harnesses = agents
      ? localHarnesses.filter((harness) => agents.some((agent) => agent.id === harness.id)).map((harness) => ({ ...harness, available: true }))
      : localHarnesses.map((harness) => ({ ...harness, available: true }));
    return {
      machineId,
      machine,
      name: machine?.name ?? "Machine",
      state,
      client,
      projects,
      project: pickMachineProject(projects, preset.projectId, wantedName),
      missingProject: !preset.projectId && wantedName && entry && !projects.some((project) => project.name === wantedName) ? wantedName : null,
      agents,
      harnesses,
      useWorktree: preset.useWorktree !== false,
    };
  }, [preset, entry, runtime, localHarnesses, machineId, machine, state, client, wantedName]);
}

const chip = "flex h-7 min-w-0 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-xs transition-colors hover:bg-veil-raised disabled:opacity-60";

/** A row of the "Where it runs" menu: an icon, the name, and its second line. */
function WhereItem({ icon, name, detail, chosen, disabled, onSelect, testId }: { icon: ReactNode; name: string; detail: ReactNode; chosen: boolean; disabled?: boolean; onSelect: () => void; testId: string }) {
  return (
    <DropdownMenuItem
      disabled={disabled}
      onSelect={onSelect}
      data-testid={testId}
      aria-checked={chosen}
      role="menuitemradio"
      className={cn("items-start gap-2.5 whitespace-normal px-2.5 py-1.5 text-xs data-[disabled]:opacity-100", chosen && "bg-sel", disabled ? "text-faint [&_svg]:text-faint" : "text-foreground")}
    >
      <span className="mt-[3px] shrink-0 [&_svg]:!size-3.5">{icon}</span>
      <span className="min-w-0 flex-1">
        {name}
        <span className="mt-0.5 block text-xs leading-[17px] text-faint">{detail}</span>
      </span>
      {chosen && <Check className="mr-1 mt-[3px] !size-3.5 shrink-0 !text-accent" aria-hidden />}
    </DropdownMenuItem>
  );
}

/** One paired machine in the menu: its route, its running sessions and free memory, or why it cannot be chosen. */
export function MachineWhereItem({ machine, chosen, wantedProject, onSelect }: { machine: PairedMachine; chosen: boolean; wantedProject: string | null; onSelect: () => void }) {
  const connections = useMachineConnections();
  const catalog = useMachineCatalog();
  const { state, connection } = machineConnection(connections, machine.machineId);
  const client = liveClient(connection?.client, state);
  const runtime = useRuntimeModels(client);
  const free = useFreeMemory(client);
  const entry = catalog.machines[machine.machineId];
  const live = entry?.source === "live";
  const row = machineWhereRow({
    state,
    machine,
    running: live ? runningSessionCount(entry.sessions) : null,
    freeBytes: free,
    agents: runtime?.agents ?? null,
    projects: entry ? entry.projects : null,
    wantedProject,
  });
  return (
    <WhereItem
      testId={`where-machine-${machine.machineId}`}
      icon={<MachineIcon machine={machine} />}
      name={machine.name}
      detail={row.detail}
      chosen={chosen}
      disabled={!row.enabled}
      onSelect={onSelect}
    />
  );
}

/**
 * "Start on…" beside another place's start button (an issue's): the paired
 * machines as the "Where it runs" menu lists them. Choosing one opens the
 * new-session form on it (PRO-348). Nothing while no machine is paired.
 */
export function StartOnMachineMenu({ wantedProject, disabled, onPick, label = "Start on a machine" }: { wantedProject: string | null; disabled?: boolean; onPick: (machineId: string) => void; label?: string }) {
  const menu = useRowMenu();
  const { machines } = useMachineConnections();
  if (machines.length === 0) return null;
  return (
    <DropdownMenu {...menu.root}>
      <DropdownMenuTrigger asChild {...menu.trigger}>
        <button type="button" disabled={disabled} aria-label={label} title={label} data-testid="start-on-machine" className={cn(chip, "h-8 text-muted-foreground")}>
          <ChevronDown className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-96 max-w-[calc(100vw-2rem)] p-1.5">
        <DropdownMenuLabel className="px-2.5 pb-1 pt-2 text-2xs font-normal uppercase tracking-[.08em] text-faint">Start on</DropdownMenuLabel>
        {machines.map((machine) => (
          <MachineWhereItem key={machine.machineId} machine={machine} chosen={false} wantedProject={wantedProject} onSelect={() => onPick(machine.machineId)} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** "~/code/terminalx": a home-relative path, as the screens write one. */
function homePath(path: string): string {
  return path.replace(/^\/Users\/[^/]+(?=\/|$)/, "~").replace(/^\/home\/[^/]+(?=\/|$)/, "~");
}

export interface CloudWhere {
  orgId: string;
  orgName: string;
  /** The project a choice of this organization opens; null when none can be started. */
  startKey: string | null;
  projectCount: number;
  /** Why it cannot be chosen, if it cannot. */
  locked: string | null;
  provider?: string;
  providerLabel?: string;
  detail?: string | null;
}

/** Why Remote cannot be chosen when no organization offers a cloud. */
export const NO_CLOUD_REASON = "No cloud organization yet";

/**
 * The "Where it runs" chip and its menu: This Computer, Remote (each
 * organization's cloud, or one disabled row saying why there is none), and an
 * "SSH Host" submenu with each paired machine and "Add SSH host…". `lead`
 * draws it first in the header; otherwise it sits at the header's end.
 */
export function WhereMenu({
  lead,
  current,
  localProject,
  localWorktree,
  cloud,
  showCloudPlacementNote,
  onCloud,
  onHere,
  onRecheckCloud,
  disabled,
  onAddMachine,
}: {
  lead: boolean;
  /** What runs it now: This Mac, a machine (by id), or an organization's cloud. */
  current: { kind: "local" } | { kind: "machine"; machineId: string; name: string; machine: PairedMachine | null } | { kind: "cloud"; orgId: string; orgName: string; provider?: string; providerLabel?: string };
  localProject: { name: string; path: string } | null;
  localWorktree: boolean;
  cloud: CloudWhere[];
  showCloudPlacementNote?: boolean;
  onCloud?: (row: CloudWhere) => void;
  onHere?: () => void;
  onRecheckCloud?: () => void;
  disabled?: boolean;
  onAddMachine: () => void;
}) {
  const menu = useRowMenu();
  useCloudProviderDescriptors();
  const { machines } = useMachineConnections();
  const label = current.kind === "local" ? ThisComputer : current.kind === "machine" ? current.name : current.providerLabel ? `${current.orgName} · ${current.providerLabel}` : `${current.orgName} cloud`;
  const ProviderIcon = cloudProviderIcon(current.kind === "cloud" ? current.provider : null);
  const icon = current.kind === "local" ? <Laptop className="size-[13px] shrink-0" /> : current.kind === "machine" ? <MachineIcon machine={current.machine} className="size-[13px] shrink-0" /> : <ProviderIcon className="size-[13px] shrink-0 text-info" />;
  return (
    <DropdownMenu {...menu.root}>
      <DropdownMenuTrigger asChild {...menu.trigger}>
        <button
          type="button"
          disabled={disabled}
          aria-label={`Where it runs: ${label}`}
          data-testid={current.kind === "cloud" ? "cloud-runs-in" : "where-it-runs"}
          title={current.kind === "machine" ? `${label} · Where it runs` : "Where it runs"}
          className={cn(
            chip,
            showCloudPlacementNote && "max-w-full shrink",
            current.kind === "machine" && "max-w-[11rem] shrink",
            lead ? "bg-veil-raised text-foreground" : "ml-auto text-xs text-muted-foreground hover:text-foreground",
          )}
        >
          {icon}
          <span className="truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0 text-faint" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={lead ? "start" : "end"} className="w-96 max-w-[calc(100vw-2rem)] p-1.5" data-testid="where-menu">
        <DropdownMenuLabel className="px-2.5 pb-1 pt-2 text-2xs font-normal uppercase tracking-[.08em] text-faint">Where it runs</DropdownMenuLabel>
        <WhereItem
          testId="where-this-mac"
          icon={<Laptop />}
          name={ThisComputer}
          detail={
            <>
              Runs on this machine
              {localProject && (
                <>
                  {" · "}
                  {localWorktree ? "New worktree in " : "In "}
                  <span className="font-mono text-xs">{homePath(localProject.path)}</span>
                </>
              )}
            </>
          }
          chosen={current.kind === "local"}
          onSelect={() => (onHere ? onHere() : runNewSessionHere())}
        />
        {cloud.length === 0 ? (
          <WhereItem
            testId="where-remote"
            icon={<Cloud />}
            name="Remote"
            detail={`Runs in a cloud environment · ${NO_CLOUD_REASON}`}
            chosen={false}
            disabled
            onSelect={() => {}}
          />
        ) : (
          cloud.map((org) => {
            const Icon = cloudProviderIcon(org.provider);
            const where = org.providerLabel ? `${org.orgName} · ${org.providerLabel}` : org.orgName;
            return (
              <WhereItem
                key={JSON.stringify([org.orgId, org.provider])}
                testId={`where-cloud-${org.orgId}${org.provider ? `-${org.provider}` : ""}`}
                icon={<Icon className="!text-info" />}
                name={`Remote · ${where}`}
                detail={org.locked ?? org.detail ?? `Runs in a cloud environment of ${org.orgName} · ${org.projectCount} project${org.projectCount === 1 ? "" : "s"}`}
                chosen={current.kind === "cloud" && current.orgId === org.orgId && current.provider === org.provider}
                disabled={!org.startKey || (!!org.provider && !!org.locked)}
                onSelect={() => onCloud ? onCloud(org) : org.startKey && startCloudSessionIn(org.startKey)}
              />
            );
          })
        )}
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger
            data-testid="where-ssh-host"
            className={cn("h-8 gap-2.5 px-2.5 text-xs", current.kind === "machine" && "bg-sel")}
          >
            <Server className="!size-3.5" />
            <span className="min-w-0 flex-1 truncate">SSH Host</span>
            {current.kind === "machine" && <span className="min-w-0 max-w-[10rem] truncate text-faint">{current.name}</span>}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-80 max-w-[calc(100vw-2rem)] p-1.5" data-testid="where-ssh-menu">
            {machines.length === 0 && <div className="px-2.5 py-1.5 text-xs text-faint">No SSH hosts paired yet.</div>}
            {machines.map((machine) => (
              <MachineWhereItem
                key={machine.machineId}
                machine={machine}
                chosen={current.kind === "machine" && current.machineId === machine.machineId}
                wantedProject={localProject?.name ?? null}
                onSelect={() => startMachineSessionIn(machine.machineId, null)}
              />
            ))}
            {machines.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem className="h-8 gap-2.5 px-2.5 text-xs" onSelect={onAddMachine} data-testid="where-add-machine">
              <Plus className="!size-3.5" />
              Add SSH host…
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {onRecheckCloud && <DropdownMenuItem className="h-8 gap-2.5 px-2.5 text-xs" onSelect={onRecheckCloud}>
          <RefreshCw className="!size-3.5" />
          Recheck cloud placement
        </DropdownMenuItem>}
        <DropdownMenuSeparator />
        <div className="px-2.5 py-1.5 text-xs leading-[17px] text-faint">
          {showCloudPlacementNote ? <p>Cloud placement works with GitHub repositories.</p> : <p>A session runs where it is created and uses that machine’s files, agent sign-ins and git.</p>}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The machine's projects; choosing one keeps the machine. */
export function MachineProjectMenu({ draft, disabled }: { draft: MachineDraft; disabled?: boolean }) {
  const menu = useRowMenu();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const sortedProjects = useMemo(
    () =>
      [...draft.projects].sort(
        (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.path.localeCompare(b.path),
      ),
    [draft.projects],
  );
  const trimmed = query.trim().toLocaleLowerCase();
  const filteredProjects = useMemo(
    () => (trimmed ? sortedProjects.filter((p) => `${p.name} ${p.path}`.toLocaleLowerCase().includes(trimmed)) : sortedProjects),
    [sortedProjects, trimmed],
  );
  const keepSearchFocus = (event: ReactPointerEvent) => {
    if (query && document.activeElement === searchRef.current) event.preventDefault();
  };
  return (
    <DropdownMenu
      open={menu.root.open}
      onOpenChange={(open) => {
        menu.root.onOpenChange(open);
        setQuery("");
        if (open) window.setTimeout(() => searchRef.current?.focus(), 0);
      }}
    >
      <DropdownMenuTrigger asChild {...menu.trigger}>
        <button type="button" className={cn(chip, "max-w-[14rem] shrink text-muted-foreground hover:text-foreground")} disabled={disabled} aria-label={draft.project ? `Project: ${draft.project.name}` : "Choose a project"} data-testid="machine-project">
          <Folder className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{draft.project?.name ?? "Choose a project"}</span>
          <ChevronDown className="size-3 shrink-0 text-faint" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        ref={contentRef}
        align="start"
        data-custom-digit-menu=""
        className="w-60 max-w-[20rem]"
        onPointerMoveCapture={keepSearchFocus}
        onKeyDown={(event) => {
          if (event.key === "ArrowUp" && event.target === contentRef.current?.querySelector('[role="menuitem"]:not([data-disabled])')) {
            event.preventDefault();
            searchRef.current?.focus();
          }
        }}
      >
        <div className="sticky top-0 z-10 -mx-1.5 -mt-1.5 mb-1 bg-popover px-1.5 pb-1 pt-1.5">
          <div className="relative flex items-center">
            <Search aria-hidden className="pointer-events-none absolute left-2 size-3 text-faint" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search projects…"
              aria-label="Search projects"
              data-testid="machine-project-search"
              onKeyDown={(event) => {
                if (event.key === "Escape") return;
                event.stopPropagation();
                if (event.key === "ArrowDown" || event.key === "Tab") {
                  event.preventDefault();
                  const items = contentRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([data-disabled])');
                  items?.[event.shiftKey ? items.length - 1 : 0]?.focus();
                } else if (event.key === "Enter") {
                  const first = filteredProjects[0];
                  if (first) {
                    event.preventDefault();
                    startMachineSessionIn(draft.machineId, first.projectId);
                    setQuery("");
                    menu.root.onOpenChange(false);
                  }
                }
              }}
              className="h-7 w-full rounded-md bg-well pl-7 pr-6 text-xs text-foreground placeholder:text-faint outline-none focus:ring-1 focus:ring-ring/60"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear project search"
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
                className="absolute right-1 flex size-5 items-center justify-center rounded-sm text-faint hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        </div>
        <DropdownMenuLabel>Projects on {draft.name}</DropdownMenuLabel>
        {draft.projects.length === 0 && <div className="px-2 pb-1.5 text-xs text-faint">{draft.name} has no projects yet. Add one there first.</div>}
        {draft.projects.length > 0 && filteredProjects.length === 0 && (
          <div className="px-2 pb-1.5 text-xs text-muted-foreground">No matching projects.</div>
        )}
        {filteredProjects.map((project) => (
          <DropdownMenuItem key={project.projectId} onPointerLeave={keepSearchFocus} onSelect={() => startMachineSessionIn(draft.machineId, project.projectId)} title={project.path}>
            <Folder className={cn(project.projectId === draft.project?.projectId && "text-foreground")} />
            <span className="truncate">{project.name}</span>
            {project.projectId === draft.project?.projectId && <Check className="ml-auto" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * "from main": the branch the session's worktree is cut from, from the
 * project's branches on the machine. `base` null is the project's default
 * branch. A machine without `session-base/1` starts from its default only.
 */
export function MachineBranchMenu({ draft, base, onBase, disabled }: { draft: MachineDraft; base: string | null; onBase: (branch: string | null) => void; disabled?: boolean }) {
  const [listedDefault, setListedDefault] = useState<string | null>(null);
  const projectId = draft.project?.projectId ?? null;
  const client = draft.client;
  const canChoose = !!client?.hasCapability("session-base/1");
  useEffect(() => setListedDefault(null), [client, projectId]);
  const defaultBranch = listedDefault ?? draft.project?.defaultBranch ?? "the default branch";
  const locked = !canChoose && client ? machineFeatureMessage(draft.name, draft.machine?.version ?? null, { id: "baseBranch", label: "Starting from another branch", capability: "session-base/1", action: "start a session from another branch" }) : null;
  if (draft.project?.kind === "folder") return null;
  const only = (name: string): BranchInfo => ({ name, current: false, remote: false });
  const loadBranches = async (): Promise<BranchInfo[]> => {
    if (!client || !projectId || !canChoose) return [only(defaultBranch)];
    const result = await new RemoteGit(client.forProject(projectId), ".").branches().catch((error: unknown) => {
      throw new Error(error instanceof WorkspaceRpcError ? error.message : errorMessage(error));
    });
    const listed = result.defaultBranch ?? defaultBranch;
    setListedDefault(result.defaultBranch);
    const local = result.branches.filter((branch) => !branch.remote);
    return local.some((branch) => branch.name === listed) ? local : [only(listed), ...local];
  };
  return (
    <BaseBranchMenu
      projectPath=""
      value={base ?? defaultBranch}
      defaultBranch={defaultBranch}
      onChange={(branch) => onBase(branch === defaultBranch ? null : branch)}
      disabled={!!disabled || !client || !projectId}
      loadBranches={loadBranches}
      note={locked}
      title={locked ?? "The branch the new worktree is made from"}
      testId="machine-branch"
    />
  );
}

/**
 * Quiet inline guidance below the composer for a paired machine: only shown
 * when something needs attention (disconnected, missing project, no agents
 * installed, or chosen agent signed out) so a ready machine draft stays just as
 * calm and uncluttered as a local New Session.
 */
export function MachineFormLine({ draft, agentId, agentName }: { draft: MachineDraft; agentId: string | null; agentName: string | null }) {
  const signIn = agentSignIn(draft.agents, agentId);
  if (!draft.client) {
    return (
      <div className="mt-2 px-1 text-xs text-warning" role="status" data-testid="machine-form-line">
        {machineViewStatus(draft.state, draft.name)}
      </div>
    );
  }
  const noAgents = draft.agents !== null && (draft.agents.length === 0 || draft.harnesses.length === 0);
  const signedOut = !noAgents && !!agentName && signIn === "signedOut";
  if (!draft.missingProject && !noAgents && !signedOut) return null;
  return (
    <div className="mt-2 space-y-2" data-testid="machine-form-line">
      {draft.missingProject && <MachineMessage kind="projectMissing" name={draft.name} project={draft.missingProject} />}
      {noAgents && (
        <div
          role="status"
          data-testid="machine-no-agents"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline bg-well/60 px-3 py-2 text-xs text-muted-foreground"
        >
          <span className="min-w-0 flex-1">
            No coding agents are installed on <span className="font-medium text-foreground">{draft.name}</span> yet. Install Claude Code, Codex, or Antigravity to start a chat.
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="open-machine-settings"
            onClick={() => openMachinePage(draft.machineId)}
          >
            Open machine settings
          </Button>
        </div>
      )}
      {signedOut && (
        <div
          role="status"
          data-testid="machine-agent-signed-out"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline bg-well/60 px-3 py-2 text-xs text-warning"
        >
          <span className="min-w-0 flex-1">
            {agentName} is not signed in on {draft.name}.
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="open-machine-settings"
            onClick={() => openMachinePage(draft.machineId)}
          >
            Open machine settings
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * What another place hands the new-session form when it opens it on a
 * machine (PRO-348): an issue's start, or a handoff's prompt. The form takes
 * it once, the next time it is drawn.
 */
export interface NewSessionSeed {
  prompt: string;
  issue: Issue | null;
  /** The project on this Mac the issue was read from, for its comments. */
  issueProjectPath: string | null;
  nonce: number;
}

let seed: NewSessionSeed | null = null;
let seeds = 0;
const seedListeners = new Set<() => void>();
const __subscribe_seedListeners = (listener: () => void) => { seedListeners.add(listener); return () => { seedListeners.delete(listener); }; };

function publishSeed() {
  for (const listener of [...seedListeners]) listener();
}

/** Open the new-session form on `machineId` with a prompt or an issue in it; the project of `projectName` there is chosen. */
export function openMachineDraft(machineId: string, draft: { prompt?: string; issue?: Issue | null; issueProjectPath?: string | null }) {
  seed = { prompt: draft.prompt ?? "", issue: draft.issue ?? null, issueProjectPath: draft.issueProjectPath ?? null, nonce: ++seeds };
  publishSeed();
  startMachineSessionIn(machineId, null);
}

export function useNewSessionSeed(): NewSessionSeed | null {
  return useSyncExternalStore(
    __subscribe_seedListeners,
    () => seed,
    () => seed,
  );
}

/** The form has the seed: it is spent. */
export function takeNewSessionSeed(spent: NewSessionSeed) {
  if (seed?.nonce !== spent.nonce) return;
  seed = null;
  publishSeed();
}

/** For tests. */
export function resetNewSessionSeedForTests() {
  seed = null;
  seedListeners.clear();
}
