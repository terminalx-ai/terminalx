import { useMemo } from "react";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { cloudInstalledHarnesses } from "@/lib/cloudHarnesses";
import { AUTOMATIONS_CAPABILITY, useMachineAutomations } from "@/lib/machineAutomations";
import { useMachineAgents } from "@/lib/machineAgents";
import { useMachineCatalog } from "@/lib/machineCatalog";
import { useMachineConnections, type MachineConnectionsState } from "@/lib/machineConnections";
import { machineFeature, machineFeatureMessage } from "@/lib/machineFeatures";
import { ThisComputer, thisComputer } from "@/lib/platform";
import { useSessionStore } from "@/lib/sessions";
import { machineProjectKey, machineSessionKey, parseMachineKey } from "@/types/target";
import type { IssuePipelineSettings } from "@/types/issuePipeline";
import type { HarnessInfo } from "@/types/session";

/** Where an automation runs: this computer, or a paired machine. */
export const HERE = "here";

export interface AutomationPlaceChoice {
  /** {@link HERE}, or a machine's id. */
  id: string;
  name: string;
  /** Why it cannot be chosen now, as a sentence, and in the two words a list has room for. */
  unavailable: string | null;
  note: string | null;
}

export interface AutomationPlace {
  id: string;
  /** As a label, and inside a sentence. */
  name: string;
  inSentence: string;
  /** `issuePipeline`: how Autopilot treats it. A machine's project has none until the machine has said. */
  projects: { path: string; name: string; folder: boolean; issuePipeline?: IssuePipelineSettings | null }[];
  sessions: { id: string; title: string; projectPath: string }[];
  harnesses: HarnessInfo[];
  /** The machine's connection, for its own models; null for this computer. */
  client: WorkspaceRpcClient | null;
  /** Its agents are still being read. */
  loading: boolean;
  unavailable: string | null;
}

export function placeIdOf(projectPath: string | null | undefined): string {
  return parseMachineKey(projectPath ?? "")?.machineId ?? HERE;
}

interface Unavailable {
  why: string;
  note: string;
}

function machineUnavailable(store: MachineConnectionsState, machineId: string): Unavailable | null {
  const machine = store.machines.find((each) => each.machineId === machineId);
  if (!machine) return { why: "This machine is no longer paired.", note: "Not paired" };
  const connection = store.connections[machineId]?.client.connection;
  if (connection?.state !== "connected") return { why: `${machine.name} is not connected.`, note: "Not connected" };
  const feature = machineFeature(AUTOMATIONS_CAPABILITY);
  if (feature && !connection.capabilities.includes(AUTOMATIONS_CAPABILITY)) return { why: machineFeatureMessage(machine.name, connection.runtimeVersion ?? null, feature), note: "Needs an update" };
  if (connection.authority !== "manage") return { why: `This computer may look at ${machine.name}, not change it.`, note: "View only" };
  return null;
}

/** This computer and every paired machine, with why one cannot be chosen. */
export function useAutomationPlaces(): AutomationPlaceChoice[] {
  const store = useMachineConnections();
  return useMemo(
    () => [{ id: HERE, name: ThisComputer, unavailable: null, note: null }, ...store.machines.map((machine) => {
      const reason = machineUnavailable(store, machine.machineId);
      return { id: machine.machineId, name: machine.name, unavailable: reason?.why ?? null, note: reason?.note ?? null };
    })],
    [store],
  );
}

/** What the editor chooses from at `id`: that computer's own projects, sessions and agents. */
export function useAutomationPlace(id: string): AutomationPlace {
  const local = useSessionStore();
  const store = useMachineConnections();
  const catalog = useMachineCatalog();
  const autopilot = useMachineAutomations().machines[id]?.autopilot;
  const here = id === HERE;
  const machine = store.machines.find((each) => each.machineId === id);
  const unavailable = here ? null : (machineUnavailable(store, id)?.why ?? null);
  const client = here || unavailable ? null : store.connections[id]?.client ?? null;
  const agents = useMachineAgents(client);
  return useMemo(() => {
    if (here) {
      return {
        id, name: ThisComputer, inSentence: thisComputer, client: null, loading: false, unavailable: null,
        projects: local.projects.map((project) => ({ path: project.path, name: project.name, folder: project.kind === "folder", issuePipeline: project.issuePipeline })),
        sessions: local.sessions.filter((session) => !session.archived),
        harnesses: local.harnesses,
      };
    }
    const entry = catalog.machines[id];
    const name = machine?.name ?? "Machine";
    return {
      id, name, inSentence: name, client, unavailable,
      loading: !!client && !agents.report,
      projects: (entry?.projects ?? []).filter((project) => !project.archived).map((project) => ({ path: machineProjectKey(id, project.projectId), name: project.name, folder: project.kind === "folder", issuePipeline: autopilot?.[project.projectId] })),
      sessions: (entry?.sessions ?? []).flatMap((session) => (session.archived || !session.projectId ? [] : [{ id: machineSessionKey(id, session.projectId, session.id), title: session.title, projectPath: machineProjectKey(id, session.projectId) }])),
      harnesses: agents.report ? cloudInstalledHarnesses(local.harnesses, agents.report.agents) : [],
    };
  }, [here, id, local.projects, local.sessions, local.harnesses, catalog.machines, machine?.name, client, unavailable, agents.report, autopilot]);
}
