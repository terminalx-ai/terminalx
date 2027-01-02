import type { HostApi } from "@mobile/data/host-api";
import type { StoredHost } from "@mobile/store/hosts";
import type { MoveTargetOption } from "./BotSettingsPanel";

/**
 * Returns `api` when it implements the Phase 3 `botsManage` hooks contract,
 * or `null` for partial test doubles that predate PRO-638.
 */
export function resolveBotsManageApi(api: HostApi | null | undefined): HostApi | null {
  if (
    api &&
    typeof api.hasBotsManage === "function" &&
    typeof api.onBotsChanged === "function" &&
    typeof api.onFeaturesChanged === "function"
  ) {
    return api;
  }
  return null;
}

/** Builds human-readable move destinations from the phone's paired hosts list. */
export function buildMoveTargets(
  hosts: readonly StoredHost[] | undefined,
  activeHostId: string | null | undefined,
  thisComputerLabel: string,
): MoveTargetOption[] {
  const options: MoveTargetOption[] = [
    {
      destination: "thisMac",
      label: thisComputerLabel,
      detail: "Run directly on the active host",
    },
  ];
  for (const host of hosts ?? []) {
    if (host.id === activeHostId) continue;
    const display = host.label?.trim() || host.hostName?.trim() || host.id;
    options.push({
      destination: `machine:${host.id}`,
      label: display,
      detail: `Paired machine · machine:${host.id}`,
    });
  }
  return options;
}

/** Where a bot runs, by the name its move destinations have: `runsOn` holds an id, never shown. */
export function runsOnLabel(runsOn: string, targets: readonly Pick<MoveTargetOption, "destination" | "label">[]): string {
  const label = targets.find((target) => target.destination === runsOn)?.label.trim();
  if (label) return label;
  return runsOn === "thisMac" ? "this computer" : runsOn.startsWith("cloud:") ? "a cloud workspace" : "another machine";
}

/** Formats bytes against a byte limit (e.g. "1.8 / 8.0 KB"). */
export function formatBytesLimit(bytes: number, limit: number): string {
  const toKb = (n: number) => `${(Math.max(0, n) / 1024).toFixed(1)}`;
  return `${toKb(bytes)} / ${toKb(limit)} KB`;
}
