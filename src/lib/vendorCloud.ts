import { familyNow, type PlatformFamily } from "@/lib/platform";

export const CLAUDE_CLOUD_HARNESS = "claude-cloud";
export const CODEX_CLOUD_HARNESS = "codex-cloud";

export type VendorCloudHarness = typeof CLAUDE_CLOUD_HARNESS | typeof CODEX_CLOUD_HARNESS;
export type LocalCloudCapableHarness = "claude" | "codex";

const LOCAL_BY_CLOUD: Readonly<Record<VendorCloudHarness, LocalCloudCapableHarness>> = {
  "claude-cloud": "claude",
  "codex-cloud": "codex",
};

const CLOUD_BY_LOCAL: Readonly<Record<LocalCloudCapableHarness, VendorCloudHarness>> = {
  claude: "claude-cloud",
  codex: "codex-cloud",
};

/** Whether `harness` runs a chat in its vendor's hosted cloud (Claude Cloud or Codex Cloud). */
export function isVendorCloudHarness(harness: string | null | undefined): harness is VendorCloudHarness {
  const normalized = harness?.trim().toLowerCase();
  return normalized === CLAUDE_CLOUD_HARNESS || normalized === CODEX_CLOUD_HARNESS;
}

/** The local harness whose CLI, account, and icon back `harness`, or `null` if not a vendor cloud harness. */
export function localHarnessForCloud(harness: string | null | undefined): LocalCloudCapableHarness | null {
  const normalized = harness?.trim().toLowerCase();
  if (normalized === CLAUDE_CLOUD_HARNESS || normalized === CODEX_CLOUD_HARNESS) {
    return LOCAL_BY_CLOUD[normalized];
  }
  return null;
}

/** The vendor cloud counterpart for a local harness, or `null` if that harness has no vendor cloud mode. */
export function cloudHarnessForLocal(harness: string | null | undefined): VendorCloudHarness | null {
  const normalized = harness?.trim().toLowerCase();
  if (normalized === "claude" || normalized === "codex") {
    return CLOUD_BY_LOCAL[normalized];
  }
  return null;
}

/** Normalize a harness to its local counterpart (`claude-cloud` → `claude`, `codex-cloud` → `codex`). */
export function baseLocalHarness(harness: string): string {
  return localHarnessForCloud(harness) ?? harness.trim().toLowerCase();
}

/** Whether `family` supports launching vendor cloud chats via the local CLI. */
export function vendorCloudSupportedOnPlatform(family: PlatformFamily | null): boolean {
  return family === "macos" || family === "linux";
}

/** Whether the current host supports vendor cloud chat execution. */
export function vendorCloudSupportedOnHost(): boolean {
  return vendorCloudSupportedOnPlatform(familyNow());
}

/**
 * Whether a remote runtime (Cloud VM or paired/SSH machine) advertised vendor
 * cloud delegation support for `harness` in its `runtime.agents` report.
 */
export function runtimeSupportsVendorCloud(
  agents: readonly { id: string; vendorCloud?: boolean }[] | null | undefined,
  harness: string | null | undefined,
): boolean {
  if (!agents || !harness) return false;
  const base = baseLocalHarness(harness);
  if (!cloudHarnessForLocal(base)) return false;
  return agents.some((agent) => agent.id.trim().toLowerCase() === base && agent.vendorCloud === true);
}

/** Human-readable display name for a vendor cloud harness. */
export function vendorCloudDisplayName(harness: VendorCloudHarness): string {
  return harness === CLAUDE_CLOUD_HARNESS ? "Claude Code" : "Codex";
}

/** Plain-language explanation of what running in the vendor's cloud means for file changes. */
export function vendorCloudOptionDescription(harness: VendorCloudHarness): string {
  if (harness === CLAUDE_CLOUD_HARNESS) {
    return "Runs in Claude Code's cloud on a copy of your GitHub repo. It can push a branch and open a pull request without asking.";
  }
  return "Runs in Codex's cloud on a copy of your GitHub repo. File changes it makes stay there.";
}
