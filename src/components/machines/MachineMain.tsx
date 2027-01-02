import { useEffect, useMemo, useState } from "react";
import { thisComputer } from "@/lib/platform";
import { PanelLeft, Unplug } from "@/icons";
import type { WorkspaceConnectionState } from "@terminalx/portable/workspace";
import { Button } from "@/components/ui/button";
import { SurfaceState } from "@/components/ui/SurfaceState";
import { WithTooltip } from "@/components/ui/tooltip";
import { openSettingRow } from "@/lib/settingsLinks";
import { TITLEBAR_INSET } from "@/components/layout/AppShell";
import { unscaledTitlebarInset } from "@/lib/appZoom";
import { WorkspaceView } from "@/components/cloud/CloudWorkspaceView";
import { workspaceTargetKey } from "@/lib/api";
import { formatMachineAttachError, machineConnection, reconnectMachine, useMachineConnections } from "@/lib/machineConnections";
import { useMachineProjects } from "@/lib/machineCatalog";
import type { AgentProjects } from "@/components/cloud/CloudAgents";
import { selectCloudSession } from "@/lib/sessions";
import { takeMachineNewSession, useMachineNewSession } from "./machineNewSession";
import { machineVersionView, useThisVersion } from "@/lib/machineUpdate";
import { machineSessionKey, parseMachineKey } from "@/types/target";
import { MachineChip, MachineLocation, machineViewLabel, machineViewStatus } from "./connectionStatus";
import { MachineHiddenFeatures } from "./MachineFeatureNotice";
import { openMachinePage } from "@/lib/machinePage";
import { WindowControls } from "@/components/layout/WindowControls";

/**
 * A paired machine in the main slot (PRO-345, screen 21.08): the header chip
 * with its live state, the strip saying commands run there, and its
 * terminals, agent, files and git over the machine's connection. The sidebar
 * stays beside it.
 */
export function MachineMain({ machineKey, sidebarOpen, onToggleSidebar }: { machineKey: string; sidebarOpen: boolean; onToggleSidebar: () => void }) {
  const parsed = parseMachineKey(machineKey);
  const machineId = parsed?.machineId ?? "";
  const store = useMachineConnections();
  // A machine session opens in the shared SessionView (PRO-347, #1289); this view only lists them.
  const { sessions, projects } = useMachineProjects(machineId);
  // A new agent tab on a machine is created in one of its projects (`session.create` needs one): the
  // sidebar's + chooses it, else the form starts on the focused session's project.
  const request = useMachineNewSession(machineId);
  const listed = useMemo(() => projects.filter((node) => !node.project.archived).map((node) => ({ projectId: node.project.projectId, name: node.project.name })), [projects]);
  const preferred = parsed?.projectId ?? null;
  const { machine, state, connection, attachError } = machineConnection(store, machineId);
  const name = machine?.name ?? "Machine";
  const machineName = name;
  const agentProjects = useMemo<AgentProjects>(
    () => ({
      projects: listed,
      preferred,
      request: request ? { projectId: request.projectId, nonce: request.nonce } : null,
      onRequestTaken: () => request && takeMachineNewSession(request),
      onCreated: (sessionId, projectId) => selectCloudSession(machineSessionKey(machineId, projectId, sessionId)),
      machine: { name: machineName, openPage: () => openMachinePage(machineId) },
    }),
    [listed, preferred, request, machineId, machineName],
  );
  const [clientState, setClientState] = useState<WorkspaceConnectionState>({ state: "idle" });
  // "Needs update" also when the machine is connected but hides a feature this desktop uses (PRO-354).
  const version = machineVersionView(machine, state, connection?.client ?? null, clientState, useThisVersion());
  const shown = version.shownState;
  useEffect(() => {
    if (!connection) return;
    setClientState({ state: "idle" });
    return connection.client.onState(setClientState);
  }, [connection]);

  const activeProjectId = request?.projectId ?? preferred ?? listed[0]?.projectId ?? null;
  const scopedConnection = useMemo(
    () => (connection && activeProjectId ? { ...connection, client: connection.client.forProject(activeProjectId) } : connection),
    [connection, activeProjectId],
  );

  let body;
  if (scopedConnection && machine) {
    body = (
      <WorkspaceView
        key={workspaceTargetKey(scopedConnection.target)}
        opened={{
          connection: scopedConnection,
          name,
          provider: null,
          workspaceState: null,
          machine: { record: machine, status: machineViewStatus(state, name), label: machineViewLabel(state), hasProject: activeProjectId !== null },
        }}
        state={clientState}
        initialAgent={!!request}
        agentProjects={agentProjects}
        onOpenSession={(sessionId) => {
          const row = sessions.find((session) => session.sessionId === sessionId);
          if (row) selectCloudSession(row.key);
        }}
      />
    );
  } else {
    body = (
      <div className="grid min-h-0 flex-1 place-items-center" data-testid="machine-main-empty">
        {!store.ready ? (
          <SurfaceState status="loading" title="Reading your machines…" description="" />
        ) : !machine ? (
          <SurfaceState status="empty" icon={Unplug} title={`This machine is no longer paired with ${thisComputer}.`} description="Pair it again to see its sessions. They keep running there." action={{ label: "Open Machines", onAction: () => openSettingRow("machines.yours") }} />
        ) : attachError ? (
          (() => {
            const formatted = formatMachineAttachError(attachError, machine);
            return <SurfaceState status="error" title={`Could not connect to ${name}: ${formatted.message}`} description="Sessions there keep running." action={{ label: formatted.action === "reconnect-ssh" ? "Reconnect over SSH" : "Try again", onAction: () => void reconnectMachine(machineId) }} />;
          })()
        ) : (
          <SurfaceState status="loading" title={`Connecting to ${name}…`} description="Sessions there keep running." />
        )}
      </div>
    );
  }

  return (
    <main className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-clip" data-testid="machine-main" data-machine={machineId}>
      <header data-tauri-drag-region="deep" className="flex h-(--titlebar-h) shrink-0 items-center gap-2 px-2" style={{ paddingLeft: sidebarOpen ? 8 : unscaledTitlebarInset(TITLEBAR_INSET) }}>
        {!sidebarOpen && (
          <WithTooltip label="Show sidebar" shortcut="app.toggleSidebar">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Show sidebar"
              onFocus={(event) => {
                if (event.currentTarget.dataset.suppressFocusTooltip) {
                  delete event.currentTarget.dataset.suppressFocusTooltip;
                  event.preventDefault();
                }
              }}
              onClick={(event) => {
                if (event.detail > 0) event.currentTarget.blur();
                onToggleSidebar();
              }}
            >
              <PanelLeft />
            </Button>
          </WithTooltip>
        )}
        <MachineChip machine={machine} name={name} state={shown} />
        <WindowControls />
      </header>
      {machine && <MachineLocation machine={machine} name={name} state={state} />}
      {machine && <MachineHiddenFeatures machineId={machineId} view={version} />}
      {body}
    </main>
  );
}
