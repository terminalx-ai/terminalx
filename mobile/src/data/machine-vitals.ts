import type { HostApi } from "./host-api";
import type { StatusResourcesResult } from "./phase4-types";

/** How a computer is doing, as it last said. What it does not measure is null, and is not shown. */
export interface MachineVitals {
  /** How busy the whole computer is, 0 to 100. */
  cpu: number | null;
  /** Memory in use, 0 to 100. */
  memory: number | null;
  cores: number;
  totalMemoryMb: number | null;
  availableMemoryMb: number | null;
  /** When this phone heard it, by its own clock: a computer's may differ. */
  heardAt: number;
}

export type VitalsApi = Pick<HostApi, "hasStatsResources" | "statusResources">;

export function vitalsOf(resources: StatusResourcesResult, heardAt: number): MachineVitals {
  const { totalMemoryMb, availableMemoryMb, cores, cpuPercent } = resources.host;
  const known = totalMemoryMb !== null && totalMemoryMb > 0 && availableMemoryMb !== null;
  return {
    cpu: typeof cpuPercent === "number" && Number.isFinite(cpuPercent) ? Math.max(0, Math.min(100, cpuPercent)) : null,
    memory: known ? Math.max(0, Math.min(100, (1 - availableMemoryMb / totalMemoryMb) * 100)) : null,
    cores,
    totalMemoryMb,
    availableMemoryMb,
    heardAt,
  };
}

/** Null from a computer that cannot say, or did not answer. */
export async function readVitals(api: VitalsApi, now: () => number = Date.now): Promise<MachineVitals | null> {
  if (typeof api.hasStatsResources !== "function") return null;
  try {
    if (!(await api.hasStatsResources())) return null;
    return vitalsOf(await api.statusResources(), now());
  } catch {
    return null;
  }
}
