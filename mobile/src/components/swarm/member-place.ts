import { useCallback, useMemo } from "react";
import type { SanitizedSwarmMember, SwarmMachineTarget } from "@mobile/data/phase3-types";
import { useSshFleet } from "@mobile/data/use-transfer-fleet";
import { useApp } from "@mobile/state/AppProvider";

/** What kind of machine it is, in the desktop's words. */
const KIND: Partial<Record<SwarmMachineTarget["kind"], string>> = { machine: "Machine", ssh: "SSH", "cloud-vm": "Cloud VM" };

const bareId = (id: string | undefined) => (id ?? "").trim().replace(/^(?:machine|ssh|vm|cloud-vm):/, "");

/** Whether a member works on another machine than the one that leads the team: its chat is there, not here. */
export const worksElsewhere = (member: SanitizedSwarmMember): boolean => !!KIND[member.machineTarget?.kind];

/** The member for opening: one elsewhere has no chat on this computer, so its messages open instead. */
export const openable = (member: SanitizedSwarmMember): SanitizedSwarmMember => (worksElsewhere(member) ? { ...member, sessionId: undefined, tabId: undefined } : member);

/**
 * Where each member works, as the desktop says it: "Machine · Studio". Null for one on the computer that leads the
 * team. The team keeps a machine's id, which nobody knows it by: its name is read from the computer's list, and
 * without one only the kind is said. The computer does not tell the phone whether that machine is connected.
 */
export function useMemberPlace(members: readonly SanitizedSwarmMember[]): (member: SanitizedSwarmMember) => string | null {
  const { api } = useApp();
  const paired = members.some(({ machineTarget }) => machineTarget?.kind === "machine" || machineTarget?.kind === "ssh");
  const { fleet } = useSshFleet(paired ? api : null, { includeDiscovered: false });
  const names = useMemo(() => new Map((fleet?.pairedMachines ?? []).map((machine) => [machine.machineId, machine.name.trim()])), [fleet]);
  return useCallback((member) => {
    const target = member.machineTarget;
    const kind = KIND[target?.kind];
    if (!kind) return null;
    const id = bareId(target.hostId);
    const label = target.label?.trim();
    const name = names.get(id) || (label && bareId(label) !== id ? label : "");
    return name ? `${kind} · ${name}` : kind;
  }, [names]);
}
