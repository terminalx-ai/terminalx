import { ACCOUNT_PAIRING_CAPABILITY, HEADLESS_PHONE_PAIRING_CAPABILITY } from "../pairing/contracts";
import type { AccountHost } from "../pairing/account-client";
import { accountHostIdentityMatches } from "../pairing/account-identity";
import type { InstallationState } from "../pairing/account";
import type { AccountMachinePrefs } from "../store/account-machines";
import type { StoredHost } from "../store/hosts";

export interface AutoPairFilterInput {
  accountHosts: readonly AccountHost[];
  pairedHosts: readonly Pick<StoredHost, "publicKeyB64">[];
  prefs: AccountMachinePrefs;
  installationState: InstallationState;
}

/**
 * Account machines that a freshly signed-in phone can automatically request
 * pairing with (online, verified key, desktop account-pairing capable, not
 * already paired, not a QR-only headless server, and not hidden/forgotten).
 */
export function eligibleAutoPairHosts({
  accountHosts,
  pairedHosts,
  prefs,
  installationState,
}: AutoPairFilterInput): AccountHost[] {
  if (installationState !== "ready") return [];
  const pairedKeys = new Set(pairedHosts.map((host) => host.publicKeyB64));
  const seenHostIds = new Set<string>();
  const eligible: AccountHost[] = [];
  for (const host of accountHosts) {
    if (seenHostIds.has(host.hostId)) continue;
    if (pairedKeys.has(host.hostPublicKeyB64)) continue;
    if (prefs[host.hostId]?.hidden === true) continue;
    if (prefs[host.hostId]?.autoPairDisabled === true) continue;
    if (host.reachability !== "live") continue;
    if (!accountHostIdentityMatches(host)) continue;
    if (host.capabilities.includes(HEADLESS_PHONE_PAIRING_CAPABILITY)) continue;
    if (!host.capabilities.includes(ACCOUNT_PAIRING_CAPABILITY)) continue;
    seenHostIds.add(host.hostId);
    eligible.push(host);
  }
  return eligible;
}
