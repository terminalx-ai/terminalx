import type { RuntimeAgent } from "@terminalx/portable/workspace";
import type { Capabilities, HarnessInfo } from "@/types/session";

/** Agents installed in stock TerminalX cloud VM images before a live runtime answers `runtime.agents`. */
export const DEFAULT_CLOUD_AGENT_IDS = ["claude", "codex", "antigravity"] as const;

const DEFAULT_CLOUD_AGENT_SET = new Set<string>(DEFAULT_CLOUD_AGENT_IDS);

const FALLBACK_CAPS: Capabilities = {
  images: true,
  steer: true,
  permissionModes: true,
  effort: true,
  slashCommands: true,
  atMentions: true,
  fork: false,
  resume: true,
};

/**
 * Narrows harnesses for a Cloud VM surface to ONLY agents installed on that VM:
 * - When a connected cloud VM has reported `runtime.agents` (`runtimeAgents != null`),
 *   uses strictly those installed agents (preserving local harness metadata when
 *   present and synthesizing a fallback entry for any VM-installed agent not
 *   registered locally).
 * - Before a VM is running/connected (creating a new cloud VM or waking a stopped
 *   one), narrows to the stock cloud-installed set (`claude`, `codex`, `antigravity`)
 *   so local-only harnesses never appear for cloud VMs.
 */
export function cloudInstalledHarnesses(
  localHarnesses: readonly HarnessInfo[],
  runtimeAgents: readonly Pick<RuntimeAgent, "id" | "name">[] | null | undefined,
): HarnessInfo[] {
  const byId = new Map(localHarnesses.map((harness) => [harness.id, harness]));
  if (runtimeAgents) {
    return runtimeAgents.map((agent) => {
      const existing = byId.get(agent.id);
      if (existing) return { ...existing, available: true };
      return {
        id: agent.id,
        name: agent.name,
        binary: agent.id,
        available: true,
        installHint: "",
        installUrl: "",
        caps: FALLBACK_CAPS,
      };
    });
  }
  const filtered = localHarnesses
    .filter((harness) => DEFAULT_CLOUD_AGENT_SET.has(harness.id))
    .map((harness) => ({ ...harness, available: true }));
  return filtered.length ? filtered : localHarnesses.map((harness) => ({ ...harness, available: true }));
}
