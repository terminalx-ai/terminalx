import { privacyEnabled, useDataPrivacy } from "@/lib/dataPrivacy";
import { useEffect, useMemo } from "react";
import { confirmInApp } from "@/lib/confirm";
import { getAccount, useAccount } from "@/lib/account";
import type { AccountStatus, OrganizationSummary } from "@/lib/api";
import { defaultOrgId, getCloudCatalog, liveCloudOrgIds, type CloudCatalogState } from "@/lib/cloudCatalog";
import { getPrefs, setPrefs, usePrefs, type Prefs } from "@/lib/prefs";
import { runningWorkspaces, workspaceUsage } from "@/lib/runningLimit";
import { useSessionStore } from "@/lib/sessions";
import { organizationSwitchingEnabled } from "@/lib/organizationVisibilityGate";
import { parseCloudWorkspaceKey } from "@/types/target";

type VisibilityPrefs = Pick<Prefs, "hiddenOrganizations" | "organizationDisplay" | "selectedOrganization">;

/** What an organization is called, with its short address after it where another of this person's has the same name. */
export function organizationName(org: OrganizationSummary): string {
  if (org.isPersonal) return "Personal";
  const status = getAccount()?.status;
  const mine = status?.state === "signed-in" ? (status.organizations ?? []) : [];
  const shared = mine.some((other) => other.id !== org.id && !other.isPersonal && other.name.trim() === org.name.trim());
  return shared ? `${org.name} · ${org.slug || org.id.slice(-6)}` : org.name;
}

// Stored in the existing One organization preference. This value cannot be a membership ID.
export const ONLY_THIS_MAC = "@only-this-mac";

function orderedOrganizations(orgs: OrganizationSummary[], defaultOrg: string | null) {
  return [...orgs].sort((a, b) => Number(b.id === defaultOrg) - Number(a.id === defaultOrg)
    || organizationName(a).localeCompare(organizationName(b)));
}

export function organizationSwitchTargets(status: AccountStatus) {
  if (privacyEnabled() || status.state !== "signed-in") return [];
  const [first, ...rest] = orderedOrganizations(status.organizations ?? [], defaultOrgId(status))
    .map((org) => ({ id: org.id, org }));
  const local = { id: ONLY_THIS_MAC, org: null };
  return first ? [first, local, ...rest] : [local];
}

export function switchOrganization(id: string): boolean {
  if (!organizationSwitchingEnabled() || !organizationSwitchTargets(getAccount().status).some((target) => target.id === id)) return false;
  setPrefs({ organizationDisplay: "one", selectedOrganization: id });
  return true;
}

/** The sole visibility rule. All organizations remain in the catalog for attention and explicit lookup. */
export function organizationVisibility(status: AccountStatus, prefs: VisibilityPrefs, selectedKey: string | null = null) {
  const defaultOrg = defaultOrgId(status);
  const all = orderedOrganizations(status.state === "signed-in" && !privacyEnabled() ? status.organizations ?? [] : [], defaultOrg);
  const choices = all;
  const one = prefs.organizationDisplay === "one";
  const localChoice = prefs.selectedOrganization === ONLY_THIS_MAC;
  const fallback = status.lastError || !status.organizations ? prefs.selectedOrganization : choices[0]?.id ?? null;
  const selectedOrganization = localChoice ? ONLY_THIS_MAC
    : choices.find((org) => org.id === prefs.selectedOrganization)?.id ?? fallback;
  const hiddenIds = new Set(prefs.hiddenOrganizations);
  const normallyVisible = all.filter((org) => prefs.organizationDisplay === "one" ? org.id === selectedOrganization : !hiddenIds.has(org.id));
  const visibleIds = new Set(normallyVisible.map((org) => org.id));
  const selectedOrg = selectedKey ? parseCloudWorkspaceKey(selectedKey)?.orgId : null;
  // One mode is an explicit sidebar choice; opening another session does not override it.
  const temporaryOrganization = !one && selectedOrg && !visibleIds.has(selectedOrg) && all.some((org) => org.id === selectedOrg) ? selectedOrg : null;
  const orgs = all.filter((org) => visibleIds.has(org.id) || org.id === temporaryOrganization);
  return { all, orgs, choices, hidden: all.filter((org) => !visibleIds.has(org.id)), visibleIds: new Set(orgs.map((org) => org.id)), defaultOrg, selectedOrganization, temporaryOrganization, live: new Set(liveCloudOrgIds(status)) };
}

/** Prune only an authoritative signed-in membership list, never a sign-out or a failed account load. */
export function reconcileOrganizationPrefs(status: AccountStatus) {
  if (privacyEnabled() || status.state !== "signed-in" || !status.organizations || status.lastError) return;
  const prefs = getPrefs();
  const ids = new Set(status.organizations.map((org) => org.id));
  const hiddenOrganizations = prefs.hiddenOrganizations.filter((id) => ids.has(id));
  const selectedOrganization = organizationVisibility(status, prefs).selectedOrganization;
  const patch: Partial<Prefs> = {};
  if (hiddenOrganizations.length !== prefs.hiddenOrganizations.length) patch.hiddenOrganizations = hiddenOrganizations;
  if (prefs.selectedOrganization !== ONLY_THIS_MAC && ((prefs.selectedOrganization && !ids.has(prefs.selectedOrganization))
    || (prefs.organizationDisplay === "one" && prefs.selectedOrganization !== selectedOrganization))) {
    patch.selectedOrganization = selectedOrganization;
  }
  if (Object.keys(patch).length) setPrefs(patch);
}

export function useOrganizationVisibility() {
  const privacy = useDataPrivacy();
  const { status } = useAccount();
  const prefs = usePrefs();
  const { selectedSessionId } = useSessionStore();
  useEffect(() => reconcileOrganizationPrefs(status), [status, prefs.hiddenOrganizations, prefs.organizationDisplay, prefs.selectedOrganization, privacy.enabled]);
  return useMemo(() => organizationVisibility(status, prefs, selectedSessionId), [status, prefs.hiddenOrganizations, prefs.organizationDisplay, prefs.selectedOrganization, selectedSessionId, privacy.enabled]);
}

/** Count running machines even when the member's workspace list is incomplete. Reading never connects. */
export function organizationRunningCount(orgId: string, catalog: CloudCatalogState = getCloudCatalog()): number {
  return Math.max(workspaceUsage(orgId, catalog)?.used ?? 0, runningWorkspaces(orgId, catalog).length);
}

/** Both Settings and the section menus use the same confirmation and update the latest preferences. */
export async function setOrganizationHidden(orgId: string, hidden: boolean): Promise<boolean> {
  const before = getAccount().status;
  const org = organizationVisibility(before, getPrefs()).all.find((entry) => entry.id === orgId);
  if (!org || getPrefs().organizationDisplay === "one") return false;
  const running = hidden ? organizationRunningCount(orgId) : 0;
  if (running > 0) {
    const confirmed = await confirmInApp({
      title: `Hide ${organizationName(org)}?`,
      body: `It has ${running} running workspace${running === 1 ? "" : "s"}. ${running === 1 ? "It keeps" : "They keep"} running and costing money while this organization is hidden from the sidebar on this desktop.`,
      action: "Hide organization",
    });
    if (!confirmed) return false;
  }
  if (getAccount().status.context?.account !== before.context?.account || getAccount().status.identity?.email !== before.identity?.email ||
      getPrefs().organizationDisplay === "one" || !organizationVisibility(getAccount().status, getPrefs()).all.some((entry) => entry.id === orgId)) return false;
  const ids = new Set(getPrefs().hiddenOrganizations);
  if (hidden) ids.add(orgId);
  else ids.delete(orgId);
  setPrefs({ hiddenOrganizations: [...ids] });
  return true;
}
