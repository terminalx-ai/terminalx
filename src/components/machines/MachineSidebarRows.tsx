import { useEffect, useId, useState } from "react";
import { Archive, ArchiveRestore, ArrowLeftRight, ChevronDown, Copy, EllipsisVertical, Folder, FolderGit2, Pencil, Pin, PinOff, Plus } from "@/icons";
import { copyText } from "@/lib/clipboard";
import { openTransferDialog } from "@/components/transfer/transferDialogStore";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { AsyncDropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { StatusMarkIcon, rowMeta } from "@/components/ui/SessionStatus";
import { RowActions, actionRow, yieldsToRowActions } from "@/components/layout/RowActions";
import { SIDEBAR_MENU_PLACEMENT } from "@/components/layout/sidebarMenu";
import { RowTime } from "@/components/layout/SidebarRows";
import { useFold } from "@/components/layout/useFold";
import { sessionStatus as detailedStatus, statusText } from "@terminalx/portable/sessionStatus";
import { errorMessage } from "@/lib/api";
import { pipelineRowStatus, useSessionPipelines } from "@/lib/issuePipeline";
import { machineSessionStatus, updateMachineSession, type MachineProjectNode, type MachineSessionRow } from "@/lib/machineCatalog";
import { machineConnection, useMachineConnections } from "@/lib/machineConnections";
import { conversationTime } from "@/lib/messageActivity";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { useReducedMotion } from "@/lib/reducedMotion";
import { selectCloudSession, useSessionStore } from "@/lib/sessions";
import { cn } from "@/lib/cn";
import { startMachineSession } from "./machineNewSession";

/**
 * A paired machine's projects in its sidebar section (PRO-346, screen 21.01):
 * each project (folder and name), then its sessions drawn as local session
 * rows are, with the status mark and the PR number or time. A row's menu pins,
 * archives and renames the session on the machine; what only means something
 * on this Mac (Reveal in Finder, local git, sections, drag order) is not
 * offered. While the machine cannot be reached the rows are its last known
 * ones, and changing them waits for it.
 */

/** Which sessions of a project the sidebar shows: archived ones only with Show archived, and what the filter passes. */
export function shownMachineSessions(sessions: readonly MachineSessionRow[], options: { showArchived: boolean; shows: (key: string) => boolean; selectedId: string | null }): MachineSessionRow[] {
  return sessions.filter((row) => (row.archived ? options.showArchived || row.key === options.selectedId : true) && (row.key === options.selectedId || options.shows(row.key)));
}

export function MachineProjectGroup({ node, sessions, reachable, filtered }: { node: MachineProjectNode; sessions: MachineSessionRow[]; reachable: boolean; filtered: boolean }) {
  const store = useSessionStore();
  const connections = useMachineConnections();
  const { machine, connection } = machineConnection(connections, node.machineId);
  const reduced = useReducedMotion();
  const [expanded, toggle] = useFold(node.key, true);
  const menu = useRowMenu();
  // A filter shows what it found: the project is open while it is on.
  const open = expanded || filtered;
  const name = node.project.name;
  const holdsSelection = sessions.some((row) => row.key === store.selectedSessionId);
  // A selection inside opens the project, as local navigation does.
  useEffect(() => {
    if (holdsSelection && !expanded) setPrefs({ sidebarSections: { ...getPrefs().sidebarSections, [node.key]: "expanded" } });
  }, [holdsSelection, store.navigationVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const Glyph = node.project.kind === "git" ? FolderGit2 : Folder;
  const client = connection?.client ?? null;
  const canTransfer = reachable && client != null;
  const why = reachable ? undefined : "The machine is not connected";
  return (
    <div role="group" aria-label={name} data-testid="machine-project" data-project={node.key}>
      <div
        className={cn(actionRow, "relative flex h-8 min-w-0 items-center gap-1.5 rounded-lg pl-2.5 pr-1 transition-colors duration-150 hover:bg-surface-hover")}
        title={node.project.path}
        {...menu.surface}
      >
        <button
          type="button"
          data-row-trigger
          onClick={toggle}
          aria-expanded={open}
          aria-label={open ? `Collapse ${name}` : `Expand ${name}`}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-left outline-none"
        >
          <span aria-hidden className="flex shrink-0">
            <Glyph className="size-4 text-faint" />
          </span>
          <span className="min-w-0 flex-1 truncate text-sm font-normal text-muted-foreground transition-colors group-hover/row:text-foreground">{name}</span>
        </button>
        <RowActions persistent open={menu.open} trailingInset="chevron">
          <AsyncDropdownMenu {...menu.root}>
            <DropdownMenuTrigger asChild {...menu.trigger}>
              <Button variant="ghost" size="icon-xs" aria-label={`Project menu for ${name}`}>
                <EllipsisVertical />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-56">
              <DropdownMenuItem onSelect={() => startMachineSession(node.machineId, node.project.projectId)}>
                <Plus /> New session
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!canTransfer}
                title={why}
                data-testid="machine-sidebar-project-transfer"
                onSelect={() => {
                  if (!client) return;
                  openTransferDialog({
                    kind: "machine",
                    machineId: node.machineId,
                    machineName: machine?.name ?? node.machineId,
                    projectId: node.project.projectId,
                    projectName: node.project.name,
                    branch: node.project.defaultBranch ?? null,
                    client,
                  });
                }}
              >
                <ArrowLeftRight /> Transfer to another machine…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => void copyText(node.project.path)}>
                <Copy /> Copy path
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={toggle}>
                <ChevronDown className={cn(!open && "-rotate-90")} /> {open ? "Collapse project" : "Expand project"}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </AsyncDropdownMenu>
          <WithTooltip label={`New session in ${name}`}>
            <Button variant="ghost" size="icon-xs" aria-label={`New session in ${name}`} onClick={() => startMachineSession(node.machineId, node.project.projectId)}>
              <Plus />
            </Button>
          </WithTooltip>
        </RowActions>
        <span
          aria-hidden
          className="pointer-events-none flex size-5 shrink-0 items-center justify-center text-faint"
          data-testid="machine-project-chevron"
        >
          <ChevronDown className={cn("size-3 transition-transform duration-200", !open && "-rotate-90")} />
        </span>
      </div>
      <div
        className={cn("grid", !reduced && "transition-[grid-template-rows,opacity] duration-200 ease-out", open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0")}
        aria-hidden={!open}
        inert={!open}
      >
        <div className="min-h-0 overflow-hidden">
          {sessions.length > 0 && (
            <ul
              className="ml-3.5 mt-0.5 flex flex-col gap-px border-l border-border/50 pl-2"
              data-testid="machine-project-sessions"
            >
              {sessions.map((row) => (
                <MachineSessionItem
                  key={row.key}
                  row={row}
                  projectName={name}
                  machineName={machine?.name ?? node.machineId}
                  reachable={reachable}
                  selected={store.selectedSessionId === row.key}
                />
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * A session on a machine, as a local row: its status mark, its name, and the
 * open PR's number or when it was last active (PRO-159: a mark and metadata,
 * no status label). An Autopilot run marks it as it marks its card on the
 * Overview.
 */
export function MachineSessionItem({ row, projectName, machineName, reachable, selected }: { row: MachineSessionRow; projectName?: string; machineName?: string; reachable: boolean; selected: boolean }) {
  const statusDescriptionId = useId();
  const connections = useMachineConnections();
  const { machine, connection } = machineConnection(connections, row.machineId);
  const agents = machineSessionStatus(row);
  const run = useSessionPipelines().get(row.key);
  const status = pipelineRowStatus(run, agents) ?? detailedStatus(row.rowStatus ?? { tabs: [{ status: agents }] });
  const meta = rowMeta(status, { additions: 0, deletions: 0 });
  const unread = row.tabs.some((tab) => tab.unread);
  const menu = useRowMenu();
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(row.title);
  const [error, setError] = useState<string | null>(null);
  const act = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const commitRename = () => {
    setRenaming(false);
    const next = title.trim();
    if (next && next !== row.title) void act(() => updateMachineSession(row.key, { title: next }));
  };
  const client = connection?.client ?? null;
  const why = reachable ? undefined : "The machine is not connected";
  return (
    <li>
      <div
        data-row-selected={selected ? "true" : undefined}
        className={cn(actionRow, "relative flex h-8 items-center gap-2 rounded-lg pl-2 pr-1 transition-colors duration-150", selected ? "bg-selected text-foreground" : "text-foreground/85 hover:bg-surface-hover")}
        title={row.branch ? `${row.branch} · ${row.title}` : row.title}
        data-testid="machine-session-row"
        data-session={row.key}
        data-status={status.id}
        {...menu.surface}
      >
        {renaming ? (
          <input
            autoFocus
            value={title}
            aria-label="Session name"
            onChange={(event) => setTitle(event.target.value)}
            onBlur={commitRename}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitRename();
              if (event.key === "Escape") {
                setTitle(row.title);
                setRenaming(false);
              }
              event.stopPropagation();
            }}
            className="h-6 min-w-0 flex-1 rounded-sm bg-well px-1.5 text-xs outline-none focus:ring-2 focus:ring-ring/40"
          />
        ) : (
          <button
            type="button"
            data-row-trigger
            onClick={() => selectCloudSession(row.key)}
            aria-describedby={statusDescriptionId}
            aria-current={selected ? "true" : undefined}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none"
          >
            <StatusMarkIcon status={status} decorative />
            <span id={statusDescriptionId} hidden>
              {statusText(status)}
            </span>
            {row.pinned && <Pin className="size-3 shrink-0 text-faint" aria-label="Pinned" />}
            <span className={cn("min-w-0 flex-1 truncate text-sm", row.archived && "text-faint")}>{row.title}</span>
            {row.archived && <span className="shrink-0 text-2xs text-faint">archived</span>}
            {unread && <span role="img" aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-info" />}
            {meta.kind === "pr" ? (
              <span data-row-meta="pr" className={cn("shrink-0 font-mono text-2xs tabular-nums text-muted-foreground", yieldsToRowActions)}>
                PR #{meta.number}
              </span>
            ) : (
              <span data-row-meta="time" className={cn("shrink-0 font-mono text-2xs empty:hidden", yieldsToRowActions)}>
                <RowTime at={conversationTime(row)} yields={false} />
              </span>
            )}
          </button>
        )}
        {!renaming && (
          <RowActions persistent open={menu.open}>
            <AsyncDropdownMenu {...menu.root}>
              <DropdownMenuTrigger asChild {...menu.trigger}>
                <Button variant="ghost" size="icon-xs" aria-label={`Session menu for ${row.title}`}>
                  <EllipsisVertical />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-56">
                <DropdownMenuItem
                  disabled={!reachable}
                  title={why}
                  onSelect={() => {
                    setTitle(row.title);
                    setRenaming(true);
                  }}
                >
                  <Pencil /> Rename
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!reachable} title={why} onSelect={() => void act(() => updateMachineSession(row.key, { pinned: !row.pinned }))}>
                  {row.pinned ? <PinOff /> : <Pin />} {row.pinned ? "Unpin" : "Pin"}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={!reachable || !client}
                  title={why}
                  data-testid="machine-session-transfer"
                  onSelect={() => {
                    if (!client) return;
                    openTransferDialog({
                      kind: "machine",
                      machineId: row.machineId,
                      machineName: machineName ?? machine?.name ?? row.machineId,
                      projectId: row.projectId,
                      projectName: projectName ?? row.title,
                      sessionId: row.sessionId,
                      tabId: row.activeTab ?? row.tabs[0]?.tabId,
                      branch: row.branch,
                      client,
                    });
                  }}
                >
                  <ArrowLeftRight /> Transfer to another machine…
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={!reachable} title={why} onSelect={() => void act(() => updateMachineSession(row.key, { archived: !row.archived }))}>
                  {row.archived ? <ArchiveRestore /> : <Archive />} {row.archived ? "Unarchive" : "Archive"}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </AsyncDropdownMenu>
          </RowActions>
        )}
      </div>
      {error && <p className="ml-2 text-2xs text-destructive">{error}</p>}
    </li>
  );
}
