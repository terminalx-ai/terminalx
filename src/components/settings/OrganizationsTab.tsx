import { useState } from "react";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { PrivacyEmptyState } from "./DataPrivacySettings";
import { SETTINGS_CARD_CONTAINER_CLASS, SettingsFold } from "./SettingsCard";
import { SettingsHeaderActions } from "./settingsHeaderActions";
import { RegisteredSetting } from "./settingsRegistry";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { signIn, useAccount } from "@/lib/account";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { organizationName, organizationRunningCount, organizationSwitchTargets, setOrganizationHidden, switchOrganization, useOrganizationVisibility } from "@/lib/organizationVisibility";
import { useOrganizationSwitchingEnabled } from "@/lib/organizationVisibilityGate";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { forgetAgentLoginsRequest } from "@/lib/settingsLinks";
import { OrganizationSettings, type OrganizationPage } from "./OrganizationSettings";
import { openCloudSetup, unfinishedFlow } from "@/lib/cloudSetupFlow";
import { loadSetups } from "@/lib/organizationSetup";
import { OrganizationInvitations } from "@/components/invites/OrganizationInvitations";
import { SsoSignInModal } from "@/components/account/SsoSignInModal";
import type { OrganizationSummary } from "@/lib/api";

import { OrganizationDeleteBulk } from "./OrganizationDeleteBulk";
import { OrganizationsTabState } from "./OrganizationsTabState";
import { organizationRequiresSso } from "@/lib/desktopOrganizations";

import { thisComputer } from "@/lib/platform";
interface OrganizationsTabProps {
  /** The organization whose pages are open in the menu; none: the list of organizations. */
  organizationId?: string;
  page?: OrganizationPage;
  /** Open an organization's General page (by hand: no earlier message's request scrolls it), or the list with null. */
  onOpenOrganization?: (organizationId: string | null) => void;
}

export function OrganizationsTab(props: OrganizationsTabProps = {}) {
  return useDataPrivacy().enabled ? <PrivacyEmptyState /> : <OrganizationsTabContent {...props} />;
}

function OrganizationsTabContent({ organizationId, page, onOpenOrganization }: OrganizationsTabProps) {
  const prefs = usePrefs();
  const { status, busy } = useAccount();
  const [ssoOrg, setSsoOrg] = useState<OrganizationSummary | null>(null);
  const signedInViaSso = status.identity?.authMethod === "sso";
  const { all, selectedOrganization, temporaryOrganization } = useOrganizationVisibility();
  const catalog = useCloudCatalog();
  const switchingEnabled = useOrganizationSwitchingEnabled();
  const switchTargets = switchingEnabled ? organizationSwitchTargets(status) : all.map((org) => ({ id: org.id, org }));
  // Organizations whose full-window setup was left unfinished on this Mac.
  const email = status.state === "signed-in" ? (status.identity?.email ?? "") : "";
  const unfinished = new Set(email ? loadSetups(email).filter(unfinishedFlow).map((record) => record.organizationId!) : []);
  // Every organization the person belongs to has pages, cloud-enabled or not.
  const memberships = status.state === "signed-in" ? (status.organizations ?? []) : [];
  const organization = organizationId ? memberships.find((org) => org.id === organizationId) : undefined;
  if (organization && !organizationRequiresSso(status, organization)) return <OrganizationSettings key={organization.id} organization={organization} page={page} onDeleted={() => onOpenOrganization?.(null)} />;
  const openPage = (id: string) => {
    forgetAgentLoginsRequest();
    onOpenOrganization?.(id);
  };
  const ssoBlocked = (org: (typeof memberships)[number]) =>
    organizationRequiresSso(status, org);
  const settingsButton = (org: (typeof memberships)[number]) => {
    const blocked = ssoBlocked(org);
    return (
      <>
        {blocked && (
          <span
            className="rounded-md bg-warning/15 px-1.5 py-0.5 text-body font-medium text-warning"
            data-testid={`org-requires-sso-${org.id}`}
          >
            Requires single sign-on
          </span>
        )}
        {org.sso?.enabled && !signedInViaSso && (
          <Button size="xs" variant={blocked ? "default" : "outline"} onClick={() => setSsoOrg(org)} data-testid={`org-sso-sign-in-${org.id}`}>
            Sign in with SSO
          </Button>
        )}
        {/* A setup left with "Finish later" resumes at the same step (PRO-370). */}
        {unfinished.has(org.id) && (
          <Button size="xs" aria-label={`Finish setting up ${organizationName(org)}`} onClick={() => openCloudSetup({ kind: "resume", organizationId: org.id })}>
            Finish setting up
          </Button>
        )}
        {/* Its own pages, opened in the menu: agent logins and the organization's other settings (PRO-107, PRO-464). */}
        <Button size="xs" variant="outline" aria-label={`Settings for ${organizationName(org)}`} onClick={() => (blocked ? setSsoOrg(org) : openPage(org.id))}>
          Settings
        </Button>
      </>
    );
  };
  return (
    <div className="flex flex-col gap-6">
      {/* Invitations addressed to the person lead the page (PRO-175, 12.20). */}
      <OrganizationInvitations />
      <OrganizationsTabState alwaysRefresh />
      <SettingsHeaderActions>
        {/* Any signed-in person can create another organization, whatever they belong to (PRO-370): the full-window setup does it. */}
        <RegisteredSetting setting="organizations.create"><div>
          {status.state === "signed-in" && status.identity ? (
            <Button size="sm" onClick={() => openCloudSetup({ kind: "create" })}>Create organization</Button>
          ) : (
            <Button size="sm" disabled={busy} onClick={() => void signIn()}>Sign in to create an organization</Button>
          )}
        </div></RegisteredSetting>
      </SettingsHeaderActions>
      {all.length > 0 && <div className={SETTINGS_CARD_CONTAINER_CLASS}>
      {all.map((org) => {
        const running = organizationRunningCount(org.id, catalog);
        return <RegisteredSetting setting="organizations.organization" instance={org.id} key={org.id} label={organizationName(org)} description={`${org.role} · ${running ? `${running} running VM${running === 1 ? "" : "s"}` : "No running VMs"}${temporaryOrganization === org.id ? " · Shown while selected" : ""}`} control={
          <div className="flex items-center gap-3">
            {settingsButton(org)}
            <label className="flex items-center gap-2 text-body text-muted-foreground">
              Show in sidebar
              <Switch aria-label={`Show ${organizationName(org)} in sidebar`} checked={!prefs.hiddenOrganizations.includes(org.id)} disabled={prefs.organizationDisplay === "one"} onCheckedChange={(shown) => void setOrganizationHidden(org.id, !shown)} />
            </label>
          </div>
        } />;
      })}
      </div>}
      <SettingsFold title="What the sidebar shows" note={prefs.organizationDisplay === "one" ? "One organization at a time" : "Every organization"}>
        <div className={SETTINGS_CARD_CONTAINER_CLASS}>
      <RegisteredSetting setting="organizations.sidebar"
        control={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Segmented aria-label="Organizations in sidebar" value={prefs.organizationDisplay} onChange={(organizationDisplay) => setPrefs({ organizationDisplay, selectedOrganization })} options={[{ value: "all", label: "All organizations" }, { value: "one", label: "One organization" }]} />
            {prefs.organizationDisplay === "one" && (
              <select aria-label="Organization in sidebar" value={selectedOrganization ?? ""} disabled={!switchTargets.length} onChange={(event) => {
                if (switchingEnabled) switchOrganization(event.target.value);
                else setPrefs({ selectedOrganization: event.target.value });
              }} className="h-7 max-w-56 rounded-md border border-hairline bg-well px-2 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
                {switchTargets.map(({ id, org }) => <option key={id} value={id}>{org ? organizationName(org) : `Only ${thisComputer}`}</option>)}
              </select>
            )}
          </div>
        }
      />
      <p className="px-4 py-3.5 text-support text-muted-foreground">Needs you, notifications, and the dock badge include every organization. Working, Done, the command palette, and sidebar keyboard navigation follow the visible organizations; search can find hidden sessions by name. {switchingEnabled && prefs.organizationDisplay === "one" ? "Open sessions stay open when you switch." : "Opening a hidden session shows its organization while selected."} New cloud sessions can use any available organization.</p>
      {prefs.organizationDisplay === "one" && <p className="px-4 py-3.5 text-support text-muted-foreground">Show in sidebar toggles apply in All organizations mode. Switching back restores your choices.</p>}
        </div>
      </SettingsFold>
      <OrganizationDeleteBulk />
      <SsoSignInModal organization={ssoOrg} onClose={() => setSsoOrg(null)} />
    </div>
  );
}
