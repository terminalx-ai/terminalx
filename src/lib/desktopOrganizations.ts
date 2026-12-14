import { api, type AccountStatus, type OrganizationSummary } from "@/lib/api";
import { getAccount, refreshAccount } from "@/lib/account";
import { privacyEnabled } from "@/lib/dataPrivacy";

/** accountStatus only reads the native snapshot. Explicit discovery must ask the server for memberships. */
export async function refreshDesktopOrganizations(): Promise<void> {
  const before = getAccount().status;
  if (privacyEnabled()) throw new Error("Organization discovery is unavailable.");
  if (before.state !== "signed-in") {
    await refreshAccount();
    return;
  }
  const result = await api.accountRefreshRoles(true);
  if (privacyEnabled() || !result.fresh || result.status.context?.account !== before.context?.account ||
      getAccount().status.context?.account !== before.context?.account) throw new Error("Could not refresh organizations.");
  await refreshAccount();
  const latest = getAccount().status;
  if (privacyEnabled() || latest.state !== "signed-in" || latest.context?.account !== before.context?.account || latest.lastError) {
    throw new Error("Could not refresh organizations.");
  }
}

export function organizationRequiresSso(status: AccountStatus, org: OrganizationSummary): boolean {
  return !!(org.sso?.enabled && org.sso.required && !org.sso.canBypass && status.identity?.authMethod !== "sso");
}

export function desktopOrganizationDeleteReason(status: AccountStatus, org: OrganizationSummary): string | undefined {
  if (org.isPersonal) return "Personal organizations cannot be deleted.";
  if (org.role !== "owner" && org.role !== "admin") return "Only owners and admins can delete organizations.";
  if (organizationRequiresSso(status, org)) return "Sign in with SSO before deleting this organization.";
  if (status.state !== "signed-in" || !status.context?.account || !status.context.revision || status.lastError || !org.name.trim()) {
    return "Refresh your account before deleting organizations.";
  }
}
