import type { MachineConnectionsState } from "@/lib/machineConnections";
import { formatMachineTargetKindBadge, formatMachineTargetLabel, type SwarmWorker } from "@/lib/swarmBoard";

/**
 * Where a worker runs, in the person's words: "Machine · Build box · Not connected". Null on this computer, which is
 * where agents run unless said.
 */
export function workerPlace(worker: Pick<SwarmWorker, "machineTarget" | "state">, connections: Pick<MachineConnectionsState, "machines" | "states">): string | null {
  const { kind, hostId, label } = worker.machineTarget;
  if (kind === "auto") return "Auto";
  const unnamed = (value: string | undefined) => !value || value.toLowerCase() === "local";
  if (kind === "local" && unnamed(label) && unnamed(hostId)) return null;
  // The board keeps a machine's id; a person knows it by its name.
  const machine = kind === "machine" || kind === "ssh"
    ? connections.machines.find((each) => each.machineId === hostId.replace(/^(?:machine|ssh):/, ""))
    : undefined;
  const link = machine && connections.states[machine.machineId]?.state;
  const away = !!machine && worker.state !== "killed" && worker.state !== "stopped" && link !== "direct" && link !== "relay";
  return `${formatMachineTargetKindBadge(kind)} · ${machine?.name.trim() || formatMachineTargetLabel(worker.machineTarget)}${away ? " · Not connected" : ""}`;
}
