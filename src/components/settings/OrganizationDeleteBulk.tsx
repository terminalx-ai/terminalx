import { useEffect, useRef, useState } from "react";
import { organizationDeletionError, organizationDeletionText, ORGANIZATION_DELETION_REFUSALS } from "@terminalx/portable/organizationDeletion";
import { Button } from "@/components/ui/button";
import { deleteOrganization, getAccount, useAccount } from "@/lib/account";
import { privacyEnabled, useDataPrivacy } from "@/lib/dataPrivacy";
import { desktopOrganizationDeleteReason, refreshDesktopOrganizations } from "@/lib/desktopOrganizations";
import { organizationName } from "@/lib/organizationVisibility";
import type { OrganizationSummary } from "@/lib/api";
import { OrganizationDelete, type OrganizationDeleteConfirmation } from "./OrganizationDelete";

interface Result { id: string; name: string; outcome: string }

export function OrganizationDeleteBulk() {
  const { status } = useAccount();
  const privacy = useDataPrivacy();
  if (privacy.enabled || status.state !== "signed-in") return null;
  // An account switch destroys selection, confirmations and outcomes, including in-flight callbacks.
  return <BulkDeletion key={`${status.context?.account ?? ""}:${status.identity?.email ?? ""}`} />;
}

function BulkDeletion() {
  const { status } = useAccount();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [queue, setQueue] = useState<OrganizationSummary[]>([]);
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const active = useRef(true);
  const flight = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const memberships = status.organizations ?? [];
  const eligible = needsRefresh ? [] : memberships.filter((org) => !desktopOrganizationDeleteReason(status, org));
  const current = queue[0];
  const organization = current && memberships.find((org) => org.id === current.id);
  const reason = current && (!organization ? "This organization is no longer in your memberships. Refresh the list."
    : organization.name !== current.name ? "The organization name changed. Cancel and select it again."
    : desktopOrganizationDeleteReason(status, organization));

  const record = (org: OrganizationSummary, outcome: string) => {
    setResults((previous) => {
      const existing = previous.find((item) => item.id === org.id);
      const message = existing && (outcome === "Skipped" || outcome === "Cancelled") ? `${existing.outcome} ${outcome}.` : outcome;
      return [...previous.filter((item) => item.id !== org.id), { id: org.id, name: org.name, outcome: message }];
    });
  };
  const remove = async (confirmation: OrganizationDeleteConfirmation) => {
    const before = getAccount().status;
    const latest = before.organizations?.find((org) => org.id === confirmation.organizationId);
    if (flight.current || privacyEnabled() || !active.current || before.context?.account !== status.context?.account ||
        before.context?.revision !== confirmation.contextRevision || !latest || latest.name !== confirmation.confirmationName ||
        desktopOrganizationDeleteReason(before, latest)) throw { code: "account_context_changed" };
    flight.current = true;
    setBusy(true);
    const stillCurrent = () => active.current && !privacyEnabled() && getAccount().status.state === "signed-in" &&
      getAccount().status.context?.account === before.context?.account;
    try {
      await deleteOrganization(confirmation);
      if (stillCurrent()) {
        record(latest, "Deleted");
        setQueue((pending) => pending.slice(1));
      }
    } catch (failure) {
      if (stillCurrent()) {
        const code = failure && typeof failure === "object" && "code" in failure ? String(failure.code) : "";
        if (code === "organization_delete_pending") {
          record(latest, organizationDeletionText.pending);
          setQueue((pending) => pending.slice(1));
          return;
        }
        record(latest, organizationDeletionError(failure));
        // Unknown outcomes and authentication/context changes stop the batch. Never retry them automatically.
        if (!(ORGANIZATION_DELETION_REFUSALS as readonly string[]).includes(code) || code === "invalid_access_token") {
          setQueue([]);
          setSelected([]);
          setNeedsRefresh(true);
        }
      }
      throw failure;
    } finally {
      flight.current = false;
      if (active.current) setBusy(false);
    }
  };

  return <section className="my-3 rounded-lg border border-destructive/30 p-3" aria-label="Delete organizations">
    <h3 className="text-sm font-medium">Delete organizations</h3>
    <p className="mt-1 text-xs text-muted-foreground">Select organizations you own or administer, then type each organization's name separately to permanently delete it. Personal organizations are protected. Deletion includes private and archived cloud workspaces.</p>
    {!open ? <Button className="mt-2" size="sm" variant="outline" onClick={() => { setOpen(true); setResults([]); }}>Delete organizations…</Button> : <>
      {needsRefresh && <Button className="mt-2" size="sm" variant="outline" disabled={busy} onClick={() => {
        setBusy(true);
        void refreshDesktopOrganizations().then(() => {
          if (active.current && !getAccount().status.lastError) setNeedsRefresh(false);
        }).catch(() => {}).finally(() => { if (active.current) setBusy(false); });
      }}>Refresh account before continuing</Button>}
      {!current ? <>
        <div className="my-2 flex gap-2">
          <Button size="xs" variant="outline" disabled={!eligible.length} onClick={() => setSelected(eligible.map((org) => org.id))}>Select all eligible</Button>
          <Button size="xs" variant="outline" onClick={() => setSelected([])}>Clear selection</Button>
        </div>
        {memberships.map((org) => {
          const unavailable = needsRefresh ? "Refresh your account before continuing." : desktopOrganizationDeleteReason(status, org);
          return <label key={org.id} className="my-2 flex items-start gap-2 text-xs">
            <input type="checkbox" aria-label={`Select ${organizationName(org)} for deletion`} disabled={!!unavailable}
              checked={!unavailable && selected.includes(org.id)} onChange={(event) => setSelected((ids) => event.target.checked ? [...ids, org.id] : ids.filter((id) => id !== org.id))} />
            <span>{organizationName(org)}{unavailable && <span className="block text-muted-foreground">{unavailable}</span>}</span>
          </label>;
        })}
        <Button size="sm" variant="destructive" disabled={!eligible.some((org) => selected.includes(org.id))} onClick={() => {
          setQueue(eligible.filter((org) => selected.includes(org.id)));
          setSelected([]);
        }}>Review selected organizations</Button>
      </> : <div className="mt-3 flex flex-col gap-2">
        <p role="status" className="text-xs">{queue.length} organization{queue.length === 1 ? "" : "s"} remaining. Confirm {current.name} individually.</p>
        {reason && organization?.role !== "owner" && organization?.role !== "admin" && <p role="status" className="text-xs text-muted-foreground">{reason}</p>}
        <OrganizationDelete key={current.id} organization={organization ?? current} contextRevision={status.context?.revision ?? ""}
          pending={busy} unavailableReason={reason || undefined} remove={remove} onDeleted={() => {}} />
        <Button size="sm" variant="outline" disabled={busy} onClick={() => {
          record(current, "Skipped"); setQueue((pending) => pending.slice(1));
        }}>Skip {current.name}</Button>
      </div>}
      <Button className="mt-2" size="sm" variant="outline" disabled={busy} onClick={() => {
        for (const org of queue) record(org, "Cancelled");
        setQueue([]); setSelected([]); setOpen(false);
      }}>{current ? "Cancel remaining deletions" : "Close deletion selection"}</Button>
    </>}
    {results.length > 0 && <ul aria-label="Organization deletion results" className="mt-3 text-xs" aria-live="polite">
      {results.map((result) => <li key={result.id}>{result.name}: {result.outcome}</li>)}
    </ul>}
  </section>;
}
