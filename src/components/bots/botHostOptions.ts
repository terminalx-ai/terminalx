import { useMemo } from "react";
import { useCloudCatalog, type OrgCatalog } from "@/lib/cloudCatalog";
import { useMachineConnections, type MachineConnectionsState } from "@/lib/machineConnections";
import { familyNow } from "@/lib/platform";
import { cloudPlace, machinePlace, type BotPlace } from "@/types/bots";

export type BotHostStatus = "ready" | "sleeping" | "starting" | "offline" | "attention";

export interface BotCreateHostOption {
  key: string;
  label: string;
  kind: "local" | "machine" | "cloud";
  place: Extract<BotPlace, { kind: "thisMac" | "machine" | "cloud" }>;
  status: BotHostStatus;
  /** Ready hosts can be selected to create a bot; unavailable hosts show a reason and fix. */
  available: boolean;
  /** Concise status note shown calmly beneath or beside the host name. */
  note?: string;
  /** Paired machine ID when kind === "machine". */
  machineId?: string;
  /** Cloud org & workspace IDs when kind === "cloud". */
  orgId?: string;
  workspaceId?: string;
  /** Secondary hint for tooltips and form hints. */
  hint?: string;
}

export function localHostLabel(): string {
  const family = familyNow();
  if (family === "windows") return "Local Windows";
  if (family === "macos") return "Local Mac";
  return "Local Linux";
}

export function buildBotHostOptions(
  machines: Pick<MachineConnectionsState, "machines" | "states" | "connections">,
  orgs: Record<string, OrgCatalog>,
): BotCreateHostOption[] {
  const ready: BotCreateHostOption[] = [
    {
      key: "local",
      label: localHostLabel(),
      kind: "local",
      place: { kind: "thisMac" },
      status: "ready",
      available: true,
    },
  ];
  const unavailable: BotCreateHostOption[] = [];

  const sortedMachines = [...machines.machines].sort((a, b) => a.name.localeCompare(b.name));
  for (const machine of sortedMachines) {
    const connState = machines.states[machine.machineId]?.state;
    const connected =
      (connState === "direct" || connState === "relay") && Boolean(machines.connections[machine.machineId]);
    const place = machinePlace(machine.machineId);
    if (connected) {
      ready.push({
        key: place.key,
        label: machine.name,
        kind: "machine",
        place,
        status: "ready",
        available: true,
        machineId: machine.machineId,
        note: connState === "relay" ? "Relay" : "Connected",
      });
    } else {
      const connecting = connState === "connecting" || connState === "reconnecting";
      unavailable.push({
        key: place.key,
        label: machine.name,
        kind: "machine",
        place,
        status: "offline",
        available: false,
        machineId: machine.machineId,
        note: connecting ? "Connecting…" : "Offline",
        hint: `Can't reach ${machine.name}. Reconnect to create a bot there.`,
      });
    }
  }

  const cloudEntries: BotCreateHostOption[] = [];
  for (const org of Object.values(orgs)) {
    for (const { workspace } of org.workspaces) {
      if (workspace.state === "archived" || workspace.state === "destroyed" || workspace.deletedAt) continue;
      const place = cloudPlace(org.orgId, workspace.id);
      if (workspace.state === "attention-required") {
        unavailable.push({
          key: place.key,
          label: workspace.name,
          kind: "cloud",
          place,
          status: "attention",
          available: false,
          orgId: org.orgId,
          workspaceId: workspace.id,
          note: "Needs attention",
          hint: `${workspace.name} needs attention before it can run a bot.`,
        });
      } else if (workspace.state === "suspended") {
        cloudEntries.push({
          key: place.key,
          label: workspace.name,
          kind: "cloud",
          place,
          status: "sleeping",
          available: true,
          orgId: org.orgId,
          workspaceId: workspace.id,
          note: "Sleeping · wakes on create",
          hint: `${workspace.name} is sleeping and will wake automatically when creating this bot.`,
        });
      } else if (workspace.state === "provisioning") {
        cloudEntries.push({
          key: place.key,
          label: workspace.name,
          kind: "cloud",
          place,
          status: "starting",
          available: true,
          orgId: org.orgId,
          workspaceId: workspace.id,
          note: "Starting…",
        });
      } else {
        cloudEntries.push({
          key: place.key,
          label: workspace.name,
          kind: "cloud",
          place,
          status: "ready",
          available: true,
          orgId: org.orgId,
          workspaceId: workspace.id,
          note: "Cloud",
        });
      }
    }
  }

  cloudEntries.sort((a, b) => a.label.localeCompare(b.label));
  return [...ready, ...cloudEntries, ...unavailable];
}

export function useBotCreateHosts(): BotCreateHostOption[] {
  const machines = useMachineConnections();
  const catalog = useCloudCatalog();
  return useMemo(
    () => buildBotHostOptions(machines, catalog.orgs),
    [machines.machines, machines.states, machines.connections, catalog.orgs],
  );
}
