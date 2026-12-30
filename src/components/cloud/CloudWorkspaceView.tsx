import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Bot, Cloud, FolderTree, GitBranch, Globe, Monitor, Plus, TerminalSquare, UserPlus, X } from "@/icons";
import type { WorkspaceConnectionState } from "@terminalx/portable/workspace";
import { cn } from "@/lib/cn";
import { TerminalView, createTerminal } from "@/components/terminal/TerminalView";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { type AgentProjects, CloudAgentSessions } from "./CloudAgents";
import { CloudTerminalPane } from "./CloudTerminalPane";
import { CloudFilesView } from "./CloudFiles";
import { CloudGitView } from "./CloudGit";
import { CloudPortsView } from "./CloudPorts";
import { CloudDesktopPane } from "./CloudDesktopPane";
import { NotSharedNotice, ParticipantsBar } from "./CloudCollab";
import { CloudShareDialog } from "./CloudShareDialog";
import { ensureCloudSyncReady } from "@/lib/cloudMirror";
import { api, workspaceTargetKey, type CloudWorkspaceConnection } from "@/lib/api";
import {
  closeCloudTerminal,
  createCloudTerminal,
  followCloudTerminals,
  selectCloudTerminal,
  setCloudTerminalShown,
  syncCloudTerminals,
  terminalErrorText,
  useCloudTerminals,
  type CloudTerminal,
  type TerminalErrorText,
} from "@/lib/cloudTerminals";
import { closeTerminal, openTerminal, useTerminals } from "@/lib/terminal";
import { canTypeInTerminals, mayUsePreviews, sharingKnown, effectiveYou, notShared, presenceTab, rememberYou, startCollab, useCollab } from "@/lib/cloudCollab";
import { rememberPeople } from "@/lib/cloudPeople";
import { getCloudAgents } from "@/lib/cloudAgents";
import { useCloudDesktopAgent } from "@/lib/cloudBrowser";
import { reconnectCloudWorkspace } from "@/lib/cloudConnections";
import { useTheme } from "@/lib/theme";
import { cloudProviderName } from "@/lib/cloudSession";
import { useCloudProviderDescriptors } from "@/lib/cloudProviders";
import { MachineIcon } from "@/components/machines/connectionStatus";
import type { PairedMachine } from "@/types/machines";
import { WorkspacePlaceProvider, type MachinePlace } from "./workspacePlace";
import { ErrorDetails } from "./ErrorDetails";
import { useCloudUnifiedWorkspace } from "./useCloudUnifiedWorkspace";
import { adaptUnifiedClientForLegacyConsumers } from "@/lib/unifiedWorkspace";

/**
 * The view of one cloud workspace (its terminals, agent tab, files and Git)
 * and the words for its state. `CloudWorkspaceMain` shows it in the main
 * slot beside the sidebar.
 */

/** Where an open workspace's commands run, as its header labels it. */
export interface OpenedWorkspace {
  connection: CloudWorkspaceConnection;
  name: string;
  provider: string | null;
  /** The API state when it was opened (ready, suspended, provisioning); null for a paired machine. */
  workspaceState: string | null;
  /**
   * Set for a paired machine: its record, and what its own connection says
   * while the view is not connected (a sentence, and a word for a chip). Every
   * tab then names the machine and never shows the transport's words for a
   * cloud workspace.
   */
  machine?: { record: PairedMachine; status: string; label: string; hasProject?: boolean };
}

import { archivingText, describeWorkspace } from "@/lib/cloudWorkspaceDescribe";
export { archivingText, describeWorkspace };

/** A cloud provider's display name. */
export const providerName = cloudProviderName;

/** Says, wherever a cloud shell is shown, that it runs in the cloud workspace and not on this computer. */
export function ExecutionLocation({ provider, name, className }: { provider: string | null; name: string; className?: string }) {
  // Provider names come from the descriptors the app has read (PRO-415): re-render when a list brings new ones.
  useCloudProviderDescriptors();
  return (
    <span
      className={cn("inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-hairline bg-well/80 px-2 py-0.5 text-xs text-muted-foreground", className)}
      data-testid="cloud-execution-location"
      title={`Commands run in the cloud VM ${name} (${providerName(provider)}), not on this computer.`}
    >
      <Cloud className="size-3 text-faint" /> Cloud · {providerName(provider)}
    </span>
  );
}

type View = { kind: "terminal" } | { kind: "agent" } | { kind: "files" } | { kind: "git" } | { kind: "ports" } | { kind: "desktop" };

type WorkspaceViewProps = {
  opened: OpenedWorkspace;
  state: WorkspaceConnectionState;
  agentRequest?: number;
  initialAgent?: boolean;
  /** A paired machine's projects, which a new agent session is created in (PRO-346). */
  agentProjects?: AgentProjects | null;
  /** Open one of the workspace's agent sessions in the shared session view (#1289). */
  onOpenSession: (sessionId: string, tabId: string | null) => void;
};

/** The view, with the machine it runs on (if it is one) known to every tab. */
export function WorkspaceView(props: WorkspaceViewProps) {
  const { name } = props.opened;
  const status = props.opened.machine?.status;
  const label = props.opened.machine?.label;
  const place = useMemo<MachinePlace | null>(() => (status === undefined || label === undefined ? null : { name, status, label }), [name, status, label]);
  return (
    <WorkspacePlaceProvider value={place}>
      <WorkspaceViewBody {...props} />
    </WorkspacePlaceProvider>
  );
}

function WorkspaceViewBody({ opened, state, agentRequest = 0, initialAgent = false, agentProjects = null, onOpenSession }: WorkspaceViewProps) {
  const { connection } = opened;
  const client = connection.client;
  const unified = useCloudUnifiedWorkspace(connection);
  const rpcClient = useMemo(
    () => adaptUnifiedClientForLegacyConsumers(unified.client, client),
    [unified.client, client],
  );
  const key = workspaceTargetKey(connection.target);
  const agentScope = connection.target.kind === "cloud" ? connection.target : { organizationId: "", workspaceId: key };
  const { terminals, selected } = useCloudTerminals(key);
  const localTerminalStore = useTerminals();
  const localTerminals = useMemo(
    () => localTerminalStore.panes.filter((pane) => pane.sessionId === key && !pane.hidden),
    [localTerminalStore.panes, key],
  );
  const [selectedLocalId, setSelectedLocalId] = useState<string | null>(null);
  const [preparingLocal, setPreparingLocal] = useState(false);
  const [view, setView] = useState<View>({ kind: initialAgent ? "agent" : "terminal" });
  const [agentShown, setAgentShown] = useState(initialAgent);
  const [filesShown, setFilesShown] = useState(false);
  const [gitShown, setGitShown] = useState(false);
  const [desktopShown, setDesktopShown] = useState(false);
  const selectView = useCallback((next: View) => {
    setView(next);
    if (next.kind === "agent") setAgentShown(true);
    else if (next.kind === "files") setFilesShown(true);
    else if (next.kind === "git") setGitShown(true);
    else if (next.kind === "desktop") setDesktopShown(true);
  }, []);
  useEffect(() => { if (agentRequest > 0) selectView({ kind: "agent" }); }, [agentRequest, selectView]);
  // The sidebar's + on a machine: the agent view, with its new-agent form open.
  useEffect(() => { if (agentProjects?.request) selectView({ kind: "agent" }); }, [agentProjects?.request?.nonce, selectView]);
  // The sidebar marks the terminal's row only while the terminal is what shows.
  const terminalShown = view.kind === "terminal";
  const terminalShownRef = useRef(terminalShown);
  terminalShownRef.current = terminalShown;
  useEffect(() => {
    setCloudTerminalShown(key, terminalShown);
    return () => setCloudTerminalShown(key, false);
  }, [key, terminalShown]);
  const [error, setError] = useState<TerminalErrorText | null>(null);
  const place = opened.machine ? opened.name : undefined;
  const { resolvedMode } = useTheme();
  const mode = useRef(resolvedMode);
  mode.current = resolvedMode;
  const autoCreated = useRef(false);
  const connected = state.state === "connected";
  const base = useCallback(() => createTerminal(mode.current), []);
  const collab = useCollab(key);
  const you = effectiveYou(state, collab);
  const shared = connected && collab.available ? you : null;
  // A demoted admin's manage attachment is not a manager's any more.
  const manage = connected && state.authority === "manage" && (!sharingKnown(shared) || shared.role === "manager");
  // Managers and approving drivers of a shared workspace may take a terminal over; viewers and plain drivers never.
  const mayControl = manage || canTypeInTerminals(shared);
  // PRO-28: Ports is left out for someone the live runtime says may not use previews.
  const portsOffered = !connected || mayUsePreviews(manage, shared);
  useEffect(() => {
    if (!portsOffered) setView((current) => (current.kind === "ports" ? { kind: "terminal" } : current));
  }, [portsOffered]);
  const [sharing, setSharing] = useState(false);
  const cloudTarget = connection.target.kind === "cloud" ? connection.target : null;
  const desktopOffered = Boolean(cloudTarget && !opened.machine);
  const desktopAgent = useCloudDesktopAgent(desktopOffered ? rpcClient : null, desktopOffered ? key : null);

  const generation = connected ? `${state.runtimeGeneration}:${state.runtimeEpoch ?? ""}` : null;

  // Presence, notes and leases, once per connection (only with collab/1).
  useEffect(() => {
    if (!generation) return;
    return startCollab(key, rpcClient);
  }, [generation, key, rpcClient]);

  // Names for the people the runtime reports, from the share list.
  useEffect(() => {
    if (!cloudTarget) return;
    let cancelled = false;
    void api
      .cloudWorkspaceShares(cloudTarget.workspaceId, cloudTarget.organizationId)
      .then((listed) => {
        if (cancelled) return;
        rememberPeople(listed.shares);
        rememberYou(key, listed.you);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [cloudTarget?.workspaceId, cloudTarget?.organizationId, generation]);
  // Terminals are listed again when this person's access changes: a
  // participant shared with mid-connection sees them without reconnecting.
  const hidden = notShared(state, you);
  const role = shared?.role ?? null;
  const hasMachineProject = !opened.machine || opened.machine.hasProject !== false;
  const [syncedGeneration, setSyncedGeneration] = useState<string | null>(null);
  useEffect(() => {
    if (!generation || hidden) return;
    let cancelled = false;
    void (async () => {
      let act: "list" | "open" = "list";
      try {
        const live = await syncCloudTerminals(key, rpcClient, base);
        if (!cancelled) {
          setError(null);
          setSyncedGeneration(generation);
        }
        // A workspace with no shell gets one on the first connect only while
        // the terminal view is active and the user can manage; after that tabs
        // are the user's, and a restarted runtime's ended tabs are never quietly
        // replaced by new shells.
        if (cancelled) return;
        const first = !autoCreated.current;
        if (hasMachineProject && manage && (terminalShownRef.current || !initialAgent)) {
          autoCreated.current = true;
          if (first && live.length === 0) {
            act = "open";
            await createCloudTerminal(key, rpcClient, { cols: 100, rows: 30 }, base);
          }
        }
      } catch (e) {
        if (!cancelled) setError(terminalErrorText(act, e, place));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [generation, key, rpcClient, base, manage, hidden, role, hasMachineProject, place]);
  // When opened on another tab first (e.g. initialAgent), auto-create the first shell once the user opens Terminal.
  useEffect(() => {
    if (!generation || hidden || !terminalShown || !manage || !hasMachineProject || autoCreated.current || syncedGeneration !== generation) return;
    autoCreated.current = true;
    if (terminals.length > 0) return;
    let cancelled = false;
    void createCloudTerminal(key, rpcClient, { cols: 100, rows: 30 }, base).catch((e) => {
      if (!cancelled) setError(terminalErrorText("open", e, place));
    });
    return () => {
      cancelled = true;
    };
  }, [generation, hidden, terminalShown, manage, hasMachineProject, syncedGeneration, terminals.length, key, rpcClient, base, place]);
  // Terminals other people open or close, while connected.
  useEffect(() => {
    if (!generation || hidden) return;
    return followCloudTerminals(key, rpcClient, base);
  }, [generation, key, rpcClient, base, hidden]);

  const newTerminal = async () => {
    setError(null);
    if (opened.machine && opened.machine.hasProject === false) {
      setError({ text: `Add a project on ${opened.name} first to open a terminal.`, details: null });
      return;
    }
    try {
      setSelectedLocalId(null);
      await createCloudTerminal(key, rpcClient, { cols: 100, rows: 30 }, base);
      selectView({ kind: "terminal" });
    } catch (e) {
      setError(terminalErrorText("open", e, place));
    }
  };

  const newLocalTerminal = async () => {
    if (!cloudTarget) return;
    setError(null);
    setPreparingLocal(true);
    try {
      const root = await ensureCloudSyncReady({ orgId: cloudTarget.organizationId, workspaceId: cloudTarget.workspaceId });
      const title = localTerminals.length === 0 ? "Local terminal" : `Local terminal ${localTerminals.length + 1}`;
      const pane = await openTerminal(key, root, 100, 30, { title });
      setSelectedLocalId(pane.id);
      selectView({ kind: "terminal" });
    } catch (e) {
      setError(terminalErrorText("open", e, place));
    } finally {
      setPreparingLocal(false);
    }
  };

  const close = async (terminal: CloudTerminal) => {
    setError(null);
    try {
      await closeCloudTerminal(key, connected ? rpcClient : null, terminal.id);
    } catch (e) {
      setError(terminalErrorText("close", e, place));
    }
  };

  const closeLocal = async (paneId: string) => {
    setError(null);
    try {
      await closeTerminal(paneId);
      setSelectedLocalId((current) => (current === paneId ? null : current));
    } catch (e) {
      setError(terminalErrorText("close", e, place));
    }
  };

  const activeLocal = selectedLocalId ? (localTerminals.find((pane) => pane.id === selectedLocalId) ?? null) : null;
  const active = activeLocal ? null : (terminals.find((terminal) => terminal.id === selected) ?? null);
  const hasSelectedTab = view.kind !== "terminal" || Boolean(activeLocal) || Boolean(active);

  const handleTablistKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([disabled])')];
    if (tabs.length === 0) return;
    const currentIndex = tabs.findIndex((tab) => tab === document.activeElement);
    let nextIndex = 0;
    if (event.key === "ArrowRight") nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = currentIndex < 0 ? tabs.length - 1 : (currentIndex - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    event.preventDefault();
    const target = tabs[nextIndex];
    target?.focus();
    target?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
    target?.click();
  };

  // Others see which terminal this person is on; the agent view reports its own tab.
  const presenceTerminal = view.kind === "terminal" ? (active?.ptyId ?? null) : null;
  useEffect(() => {
    if (view.kind === "terminal" && collab.available) presenceTab(key, presenceTerminal);
  }, [view.kind, presenceTerminal, collab.available, key]);

  const tabLabel = useCallback(
    (tabId: string) => {
      const terminal = terminals.find((item) => item.ptyId === tabId);
      if (terminal) return terminal.title;
      const agent = getCloudAgents({ organizationId: agentScope.organizationId, workspaceId: agentScope.workspaceId }).tabs.find((tab) => tab.tabId === tabId);
      return agent ? (agent.info.title ?? "an agent tab") : null;
    },
    [terminals, agentScope.organizationId, agentScope.workspaceId],
  );

  if (hidden) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {cloudTarget && (
          <div className="flex shrink-0 items-center justify-end border-b border-hairline px-3 py-1">
            <Button size="sm" variant="ghost" onClick={() => setSharing(true)}>
              <UserPlus className="size-3.5" /> People
            </Button>
          </div>
        )}
        <NotSharedNotice requestTarget={cloudTarget ? { orgId: cloudTarget.organizationId, workspaceId: cloudTarget.workspaceId } : undefined} />
        {sharing && cloudTarget && <CloudShareDialog orgId={cloudTarget.organizationId} workspaceId={cloudTarget.workspaceId} name={opened.name} onClose={() => setSharing(false)} />}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-unified-rpc-target={unified.targetKey}>
      {sharing && cloudTarget && <CloudShareDialog orgId={cloudTarget.organizationId} workspaceId={cloudTarget.workspaceId} name={opened.name} onClose={() => setSharing(false)} />}
      <div className="flex min-h-9 shrink-0 items-center gap-1.5 border-b border-hairline bg-background px-2.5 py-1">
        <div
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1 -my-1 scrollbar-none"
          role="tablist"
          aria-label="VM views"
          onKeyDown={handleTablistKeyDown}
        >
        {terminals.map((terminal) => {
          const isSelected = view.kind === "terminal" && !activeLocal && terminal.id === selected;
          return (
          <div key={terminal.id} className="flex shrink-0 items-center" data-testid="cloud-terminal-tab">
            <Button
              size="sm"
              role="tab"
              aria-selected={isSelected}
              tabIndex={isSelected ? 0 : -1}
              variant={isSelected ? "secondary" : "ghost"}
              title={opened.machine ? `${terminal.title} runs on ${opened.name}` : `${terminal.title} runs in the cloud VM ${opened.name}`}
              onClick={() => {
                setSelectedLocalId(null);
                selectCloudTerminal(key, terminal.id);
                selectView({ kind: "terminal" });
              }}
            >
              {opened.machine ? <MachineIcon machine={opened.machine.record} className="size-3.5" /> : <Cloud className="size-3.5" />} {terminal.title}
              {terminal.gone ? " (ended)" : terminal.exited ? " (exited)" : ""}
            </Button>
            {(manage || terminal.gone) && (
              <Button size="icon" variant="ghost" className="size-6" aria-label={`Close ${terminal.title}`} onClick={() => void close(terminal)}>
                <X className="size-3" />
              </Button>
            )}
          </div>
          );
        })}
        {localTerminals.map((pane) => {
          const isSelected = view.kind === "terminal" && activeLocal?.id === pane.id;
          return (
          <div key={pane.id} className="flex shrink-0 items-center" data-testid="local-synced-terminal-tab">
            <Button
              size="sm"
              role="tab"
              aria-selected={isSelected}
              tabIndex={isSelected ? 0 : -1}
              variant={isSelected ? "secondary" : "ghost"}
              title={`${pane.title} runs on this computer in the synced folder`}
              onClick={() => {
                setSelectedLocalId(pane.id);
                selectView({ kind: "terminal" });
              }}
            >
              <TerminalSquare className="size-3.5" /> {pane.title}
              {pane.exited ? " (exited)" : ""}
            </Button>
            <Button size="icon" variant="ghost" className="size-6" aria-label={`Close ${pane.title}`} onClick={() => void closeLocal(pane.id)}>
              <X className="size-3" />
            </Button>
          </div>
          );
        })}
        {manage && opened.machine && (
          <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label={`New terminal on ${opened.name}`} onClick={() => void newTerminal()}>
            <Plus className="size-3.5" />
          </Button>
        )}
        {manage && !opened.machine && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label="New cloud terminal" disabled={preparingLocal}>
                <Plus className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => void newTerminal()}>
                <Cloud className="size-3.5" />
                <span>Cloud terminal</span>
                <span className="ml-auto pl-3 text-xs text-faint">cloud compute</span>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void newLocalTerminal()}>
                <TerminalSquare className="size-3.5" />
                <span>Local terminal</span>
                <span className="ml-auto pl-3 text-xs text-faint">synced folder</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {(terminals.length > 0 || localTerminals.length > 0 || manage) && (
          <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-hairline-strong" />
        )}
        <Button
          size="sm"
          role="tab"
          className="shrink-0"
          aria-selected={view.kind === "agent"}
          tabIndex={view.kind === "agent" || !hasSelectedTab ? 0 : -1}
          variant={view.kind === "agent" ? "secondary" : "ghost"}
          onClick={() => selectView({ kind: "agent" })}
        >
          <Bot className="size-3.5" /> Agent
        </Button>
        <Button
          size="sm"
          role="tab"
          className="shrink-0"
          aria-selected={view.kind === "files"}
          tabIndex={view.kind === "files" ? 0 : -1}
          variant={view.kind === "files" ? "secondary" : "ghost"}
          onClick={() => selectView({ kind: "files" })}
        >
          <FolderTree className="size-3.5" /> Files
        </Button>
        <Button
          size="sm"
          role="tab"
          className="shrink-0"
          aria-selected={view.kind === "git"}
          tabIndex={view.kind === "git" ? 0 : -1}
          variant={view.kind === "git" ? "secondary" : "ghost"}
          onClick={() => selectView({ kind: "git" })}
        >
          <GitBranch className="size-3.5" /> Git
        </Button>
        {portsOffered && (
          <Button
            size="sm"
            role="tab"
            className="shrink-0"
            aria-selected={view.kind === "ports"}
            tabIndex={view.kind === "ports" ? 0 : -1}
            variant={view.kind === "ports" ? "secondary" : "ghost"}
            onClick={() => selectView({ kind: "ports" })}
          >
            <Globe className="size-3.5" /> Ports
          </Button>
        )}
        {desktopOffered && (
          <Button
            size="sm"
            role="tab"
            className="shrink-0"
            aria-selected={view.kind === "desktop"}
            tabIndex={view.kind === "desktop" ? 0 : -1}
            variant={view.kind === "desktop" ? "secondary" : "ghost"}
            onClick={() => selectView({ kind: "desktop" })}
          >
            <Monitor className="size-3.5" /> Desktop
          </Button>
        )}
        </div>
        {(cloudTarget || collab.available) && (
          <div className="flex min-w-0 max-w-[45%] shrink items-center gap-1.5" data-testid="cloud-collab-bar">
            <div className="min-w-0 overflow-hidden">
              <ParticipantsBar collabKey={key} you={shared} tabLabel={tabLabel} />
            </div>
            {cloudTarget && (
              <Button size="xs" variant="ghost" className="shrink-0" onClick={() => setSharing(true)}>
                <UserPlus className="size-3.5" /> Share
              </Button>
            )}
          </div>
        )}
      </div>
      {!connected && (
        <div className="border-b border-hairline bg-well/70 px-4 py-1.5 text-xs text-muted-foreground" data-testid="workspace-connection-status">
          {opened.machine ? opened.machine.status : describe(state)}
        </div>
      )}
      {preparingLocal && (
        <div className="border-b border-hairline bg-well/70 px-4 py-1.5 text-xs text-muted-foreground" role="status" data-testid="local-terminal-preparing">
          Preparing to sync files…
        </div>
      )}
      {error && (
        <div role="alert" className="border-b border-destructive/20 px-4 py-1.5 text-xs text-destructive" data-testid="cloud-terminal-error">
          {error.text}
          <ErrorDetails>{error.details}</ErrorDetails>
        </div>
      )}
      {/* Terminal views stay mounted across reconnects and view switches:
          they live on the runtime, and their streams resume from the last byte. */}
      <div className={view.kind === "terminal" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
        {activeLocal ? (
          <div className="flex min-h-0 flex-1 flex-col" data-testid="local-synced-terminal">
            <TerminalView id={activeLocal.id} visible={view.kind === "terminal"} shell />
          </div>
        ) : active ? (
          <CloudTerminalPane
            key={active.id}
            workspace={key}
            terminal={active}
            client={client}
            unifiedClient={unified.client}
            connected={connected}
            manage={manage}
            mayControl={mayControl}
            you={shared}
            visible={view.kind === "terminal"}
            base={base}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground" data-testid="workspace-no-terminals">
            <TerminalSquare className="mr-2 size-4" />
            {opened.machine
              ? connected
                ? `No terminals on ${opened.name}.`
                : `Terminals appear once ${opened.name} is connected.`
              : connected
                ? "No terminals in this VM."
                : "Terminals appear once the VM is connected."}
          </div>
        )}
      </div>
      {/* The workspace's agent sessions; mounted once first shown so drafts persist across view switches (#1289). */}
      {agentShown && (
        <div className={view.kind === "agent" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
          <CloudAgentSessions
            scope={{ organizationId: agentScope.organizationId, workspaceId: agentScope.workspaceId }}
            client={client}
            unifiedClient={unified.client}
            replicaSessions={unified.cachedSessions}
            replicaStale={unified.isStale}
            onSessionsHydrated={unified.persistSessions}
            state={state}
            workspaceState={opened.workspaceState}
            collabKey={key}
            projects={agentProjects}
            onOpenSession={onOpenSession}
          />
        </div>
      )}
      {/* Mounted once first shown, then kept: open files and unsaved text stay. */}
      {filesShown && (
        <div className={view.kind === "files" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
          <CloudFilesView workspaceKey={key} name={opened.name} client={client} unifiedClient={unified.client} state={state} active={view.kind === "files"} />
        </div>
      )}
      {gitShown && (
        <div className={view.kind === "git" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
          <CloudGitView
            workspaceKey={key}
            client={client}
            unifiedClient={unified.client}
            cachedDiffSummaries={unified.cachedDiffSummaries}
            onDiffSummaryHydrated={unified.persistDiffSummary}
            onRepositoriesListed={unified.pruneDiffSummaries}
            state={state}
            active={view.kind === "git"}
          />
        </div>
      )}
      {/* Only while shown: it reads the workspace's ports on a timer. */}
      {view.kind === "ports" && portsOffered && (
        <div className="flex min-h-0 flex-1 flex-col">
          <CloudPortsView workspaceKey={key} cloudTarget={cloudTarget} client={client} unifiedClient={unified.client} state={state} connectionId={connection.connectionId?.() ?? null} mayOpen={mayControl} active />
        </div>
      )}
      {/* Mounted on demand when first opened, then kept alive across view switches. */}
      {desktopOffered && desktopShown && (
        <div className={view.kind === "desktop" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
          <CloudDesktopPane
            key={key}
            client={rpcClient}
            asleep={opened.workspaceState === "suspended"}
            control={mayControl}
            visible={view.kind === "desktop"}
            workspaceName={opened.name}
            agent={desktopAgent?.driving ?? null}
            onReconnect={() => {
              if (cloudTarget) reconnectCloudWorkspace({ orgId: cloudTarget.organizationId, workspaceId: cloudTarget.workspaceId });
              else void unified.reconnect();
            }}
          />
        </div>
      )}
    </div>
  );
}

export function describe(state: WorkspaceConnectionState): string {
  switch (state.state) {
    case "connected":
      return "Connected";
    case "connecting":
      return "Connecting…";
    case "reconnecting":
      return `Reconnecting (attempt ${state.attempt})…`;
    case "opening":
      return "Checking the VM…";
    case "waitingForRuntime":
      return "Waiting for the VM runtime…";
    case "suspended":
      return "Suspended";
    case "updateRequired":
      return "Update TerminalX to connect to this VM";
    case "unavailable":
      return "Can't be reached";
    case "stopped":
      return "Disconnected";
    default:
      return "Not connected";
  }
}

/** Detailed connection telemetry for tooltips and diagnostics without cluttering the calm header. */
export function describeConnectionDetail(state: WorkspaceConnectionState): string | null {
  if (state.state !== "connected") return null;
  return `Connected · runtime ${state.runtimeVersion} · generation ${state.runtimeGeneration} · ${state.authority}`;
}

