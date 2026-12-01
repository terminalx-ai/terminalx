import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { listedProviders } from "@/lib/hiddenProviders";
import { cloudProviderInPlace, cloudProviderIsPlatform, cloudProviderLabel, cloudProviderReady } from "@/lib/cloudProviders";
import { hasSecureDialog, SECURE_DIALOG_OFF } from "@/lib/platform";
import {
  api,
  type CloudProviderConnection,
  type CloudProviderSummary,
} from "@/lib/api";

export function providerActionMessage(error: unknown): string {
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  switch (code) {
    case "cloud_provider_account_mismatch":
      return "This key belongs to a different provider account. Existing resources keep their original ownership. Use a key from the original account to clean up resources; migrate them in the provider console before changing accounts.";
    case "cloud_provider_credential_invalid":
      return "Validation failed. The saved credential was not replaced. Ask an organization administrator to validate a working key for the original provider account.";
    case "cloud_provider_permission_denied":
      return "The key is valid but lacks a permission TerminalX needs. Check its scope at the provider, then retry. The saved connection is unchanged.";
    case "cloud_provider_operation_in_progress":
      return "A provider operation is still running. Its credential remains available. Refresh and retry after the operation finishes.";
    case "cloud_provider_connection_required":
    case "cloud_provider_connection_attention_required":
      return "An organization administrator must repair this provider connection. Existing resources may still incur charges.";
    case "cloud_provider_disabled":
      return "This provider isn't offered right now. A saved connection can still be disconnected.";
    case "organization_admin_required":
      return "Only an organization owner or administrator can manage this connection.";
    case "cloud_provider_entry_cancelled":
      return "Key entry canceled. The saved connection is unchanged.";
    case "account_context_changed":
      return "The account or organization changed. Refresh before trying again.";
    default:
      return "The provider request could not be confirmed. Refresh to check its status, then retry. Existing resources may still incur charges.";
  }
}

export function ProviderControls({
  contextRevision,
  providersChanged = 0,
  onChange,
}: {
  contextRevision: string;
  /** Counts the provider changes made elsewhere on the page (the setup steps' "Allow new machines"): each one is read here. */
  providersChanged?: number;
  /** A change made here went through, for the rest of the page to read (PRO-112). */
  onChange?: () => void;
}) {
  const [providers, setProviders] = useState<CloudProviderSummary[]>([]);
  const [selected, setSelected] = useState("");
  const [connection, setConnection] = useState<CloudProviderConnection | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [consented, setConsented] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disposition, setDisposition] = useState<"retain" | "archive" | "destroy" | "">("");
  const epoch = useRef(0);
  const provider = providers.find((item) => item.id === selected);

  // `preferred` is an argument, not the `selected` state: a load that settles on a
  // provider must not change this callback, or the effect below would run it a
  // second time and put the controls it had just shown back behind "Loading…".
  const refresh = useCallback(async (preferred: string) => {
    const request = ++epoch.current;
    setLoading(true);
    try {
      const result = await api.cloudProviders();
      const providers = listedProviders(result.providers);
      // Without a choice, open on the provider the organization connected, not
      // the first one listed (which reads "setup incomplete" when another is in use);
      // failing that, on one TerminalX provides, which is ready without connecting.
      const next =
        providers.find((item) => item.id === preferred) ??
        providers.find((item) => item.connection?.state === "connected") ??
        providers.find(cloudProviderReady) ??
        providers.find(cloudProviderInPlace) ??
        providers[0];
      // A platform provider (PRO-452) has no connection of the organization's to read.
      const detail = next && !cloudProviderIsPlatform(next) ? await api.cloudProvider(next.id) : null;
      if (request !== epoch.current) return;
      setProviders(providers);
      setSelected(next?.id ?? "");
      setConnection(detail);
    } catch (failure) {
      if (request === epoch.current) {
        setError(providerActionMessage(failure));
        setConnection(null);
      }
    } finally {
      if (request === epoch.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh("");
    return () => {
      epoch.current++;
    };
  }, [refresh]);
  const seenChange = useRef(providersChanged);
  useEffect(() => {
    if (seenChange.current === providersChanged) return;
    seenChange.current = providersChanged;
    void refresh(selected);
  }, [providersChanged, refresh, selected]);
  // TerminalX provides this one (PRO-452): no key to connect, replace, check
  // or disconnect. What is left to an owner or admin is pausing its new machines.
  const platform = cloudProviderIsPlatform(provider);
  const manage = Boolean(
    provider?.canManage && (platform || connection?.canManage) && !loading,
  );
  const run = async (action: () => Promise<unknown>, done: string | null = null) => {
    if (!manage || busy) return;
    const request = epoch.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    setConsented(false);
    try {
      await action();
      if (request !== epoch.current) return;
      onChange?.();
      setReplacing(false);
      setConsented(false);
      setDisconnecting(false);
      setDisposition("");
      await refresh(selected);
      setNotice(done);
    } catch (failure) {
      if (request === epoch.current) {
        setError(providerActionMessage(failure));
        await refresh(selected);
      }
    } finally {
      setBusy(false);
    }
  };
  const connected = platform ? Boolean(provider && cloudProviderReady(provider)) : connection?.state === "connected";
  // A disconnect that archives is reported apart from retain and destroy (saas contract §10.7).
  const archiving = connection?.disconnectRetention === "archive";
  const disconnectPending = !!connection?.disconnectDisposition || archiving;
  const setupComplete =
    connected &&
    !connection?.operationsBlocked &&
    !disconnectPending;
  // New machines (PRO-79): an owner or admin can stop a connected provider from
  // being offered for new workspaces without touching its key or what runs on it.
  const creationPaused = provider?.availability === "disabled-for-create";
  const creationSwitchable = connected && !disconnectPending && (provider?.availability === "available" || creationPaused);
  const resources = connection?.resources ?? [];
  const hasContract =
    connection?.credentialVersion != null && connection.resources != null;
  const providerName = provider ? cloudProviderLabel(provider) : "This provider";
  const creationSwitch = creationSwitchable && (
    <Button
      size="sm"
      variant="outline"
      disabled={busy}
      aria-pressed={!creationPaused}
      title={
        creationPaused
          ? "Let people create new cloud workspaces on this provider again."
          : platform
            ? "Stop new cloud workspaces on this provider. Every workspace that exists stays as it is."
            : "Stop new cloud workspaces on this provider. The key, and every workspace that exists, stay as they are."
      }
      onClick={() =>
        void run(
          () => api.cloudProviderSetCreationEnabled(provider!.id, contextRevision, creationPaused),
          creationPaused ? "New machines are allowed again." : "New machines are paused. Existing workspaces are not affected.",
        )
      }
    >
      {creationPaused ? "Allow new machines" : "Pause new machines"}
    </Button>
  );
  return (
    <div className="mt-3 space-y-3 text-xs">
      <div className="flex items-center gap-2">
        <label className="flex-1">
          Provider
          <select
            aria-label="Provider"
            className="mt-1 h-8 w-full rounded-md border border-hairline bg-background px-2"
            value={selected}
            disabled={busy || loading}
            onChange={(event) => {
              setSelected(event.target.value);
              setConnection(null);
              setReplacing(false);
              setConsented(false);
              setDisconnecting(false);
              setDisposition("");
              setError(null);
              setNotice(null);
              void refresh(event.target.value);
            }}
          >
            {!providers.length && (
              <option value="">No providers available</option>
            )}
            {providers.map((item) => (
              <option key={item.id} value={item.id}>
                {item.displayName}
              </option>
            ))}
          </select>
        </label>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || loading}
          onClick={() => {
            setError(null);
            setNotice(null);
            void refresh(selected);
          }}
        >
          Refresh
        </Button>
      </div>
      {loading ? (
        <p role="status">Loading provider connection…</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <p role="status" className="font-medium">
              {disconnectPending &&
              connection?.state !== "not-connected"
                ? archiving
                  ? `Disconnect pending — workspaces are archived${connection?.retentionDeadline ? ` and deleted on ${new Date(connection.retentionDeadline).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}` : ""}; new provisioning blocked`
                  : "Disconnect pending — new provisioning blocked"
                : setupComplete
                  ? platform
                    ? "Setup complete — provided by TerminalX"
                    : "Setup complete — compute connection validated"
                  : connection?.state === "not-connected"
                    ? "Compute setup incomplete — connect a provider"
                    : "Compute setup incomplete — provider needs attention"}
            </p>
            {platform && (
              <span className="rounded bg-add/15 px-1.5 py-0.5 text-2xs font-medium text-add" data-testid="provider-managed-badge">
                Managed · No cloud account needed
              </span>
            )}
          </div>
          <p className="text-muted-foreground" data-testid={platform ? "provider-platform" : undefined}>
            {platform
              ? setupComplete
                ? `Next: create a cloud workspace. Choose its configuration and review the charges before launching. TerminalX provides ${providerName}, so there is no key to connect and it is ready to use.`
                : `${providerName} isn't available to this organization right now. TerminalX provides it, so there is no key to replace here. Check again later, or contact TerminalX support.`
              : setupComplete
                ? "Next: create a cloud workspace. Choose its configuration and review provider charges before launching. Connecting a key does not create a machine."
                : "Your organization remains usable without cloud compute. Finish setup here later; no machine is created by connecting a key."}
          </p>
          {creationPaused && (
            <p role="status" className="font-medium" data-testid="provider-creation-paused">
              New machines are paused on {provider?.displayName ?? "this provider"}.{" "}
              <span className="font-normal text-muted-foreground">
                {manage
                  ? "Existing workspaces keep running and can be resumed; nobody can create a new one here until you allow it again."
                  : "Existing workspaces keep running. An organization owner or administrator can allow new machines again."}
              </span>
            </p>
          )}
          {!manage && !platform && (
            <p className="text-muted-foreground">
              {connected
                ? "Organization owners and administrators manage provider keys."
                : "Ask an organization administrator to repair the provider connection. Only organization owners and administrators can manage provider keys."}
            </p>
          )}
          {/* The connected provider's controls minus everything about a key: what is left is pausing new machines. */}
          {manage && platform && creationSwitch && <div className="flex flex-wrap gap-2">{creationSwitch}</div>}
          {manage && connection && (
            <>
              <dl className="grid grid-cols-[8rem_1fr] gap-1 text-muted-foreground">
                <dt>Credential version</dt>
                <dd>{connection.credentialVersion ?? "Unavailable"}</dd>
                <dt>Provider account</dt>
                <dd className="break-all">
                  {connection.providerAccount ??
                    "Identity unavailable — use the original account"}
                </dd>
                <dt>Last validated</dt>
                <dd>
                  {connection.lastValidatedAt
                    ? new Date(connection.lastValidatedAt).toLocaleString()
                    : "Not validated"}
                </dd>
              </dl>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setReplacing(true);
                    setDisconnecting(false);
                  }}
                >
                  {connection.state === "not-connected"
                    ? "Connect provider"
                    : "Replace / validate key"}
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy || !hasContract}
                  onClick={() => {
                    setDisconnecting(true);
                    setReplacing(false);
                    setDisposition("");
                  }}
                >
                  {disconnectPending &&
                  connection.state !== "not-connected"
                    ? "Retry disconnect / cleanup"
                    : "Disconnect"}
                </Button>
                {/* Not while a disconnect is under way: the key is on its way out, and re-checking it says nothing useful. */}
                {connection.state !== "not-connected" && !disconnectPending && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    title="Checks the saved key with the provider again. The key is not shown or entered."
                    onClick={() =>
                      void run(
                        () => api.cloudProviderRevalidate(provider!.id, contextRevision),
                        "The saved key was checked with the provider and is valid.",
                      )
                    }
                  >
                    Check key again
                  </Button>
                )}
                {creationSwitch}
              </div>
              {!hasContract && (
                <p className="text-muted-foreground">
                  Disconnect controls require the updated provider service with
                  resource and ownership metadata.
                </p>
              )}
              {replacing && (
                <div className="space-y-2 rounded-md border border-hairline p-3">
                  <p>
                    A native secure dialog collects the key. It is activated
                    only after validation against the original provider account.
                  </p>
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={consented}
                      disabled={busy}
                      onChange={(event) => setConsented(event.target.checked)}
                    />
                    I understand provider billing and organization use.
                  </label>
                  {!hasSecureDialog && <p role="note" className="text-warning">{SECURE_DIALOG_OFF}</p>}
                  <Button
                    size="sm"
                    disabled={busy || !consented || !hasSecureDialog}
                    onClick={() =>
                      void run(() =>
                        api.cloudProviderConnect(provider!.id, {
                          contextRevision,
                          disclosure: {
                            version: "cloud-provider-connections-2026-08-13",
                            providerBillingAccepted: true,
                            organizationUseAccepted: true,
                          },
                        }),
                      )
                    }
                  >
                    Validate and save key
                  </Button>
                </div>
              )}
              <div className="space-y-2 rounded-md border border-hairline p-3">
                <div className="font-medium">
                  Resources and remaining charges
                </div>
                <p className="text-muted-foreground">
                  Quoted estimates are not a live bill. Running compute,
                  retained storage and archived resources can continue to incur
                  provider charges until cleanup is confirmed.
                </p>
                {resources.length ? (
                  resources.map((resource) => (
                    <div
                      key={resource.id}
                      className="border-t border-hairline pt-2"
                    >
                      <div className="font-medium">
                        {resource.name} — {resource.state}
                      </div>
                      <p className="text-muted-foreground">
                        {resource.activeHourlyMicros == null
                          ? "Compute charges unknown"
                          : `${resource.currency} ${(resource.activeHourlyMicros / 1e6).toFixed(4)}/hour active`}
                        ;{" "}
                        {resource.suspendedMonthlyMicros == null
                          ? "storage charges unknown"
                          : `${resource.currency} ${(resource.suspendedMonthlyMicros / 1e6).toFixed(2)}/month suspended`}
                        .
                      </p>
                      {resource.operationState && (
                        <p>
                          Operation: {resource.operationState}
                          {resource.cleanupRequired
                            ? " · Cleanup unresolved"
                            : ""}
                        </p>
                      )}
                      {(resource.kind !== "workspace" ||
                        resource.releaseDisposition === "archived" ||
                        resource.releaseDisposition === "terminalx-only") && (
                        <p>
                          Provider console cleanup or migration is required;
                          retain the connection until confirmed.
                        </p>
                      )}
                    </div>
                  ))
                ) : (
                  <p>No unresolved resources reported by the service.</p>
                )}
              </div>
              {disconnecting && (
                <div className="space-y-2 rounded-md border border-destructive/25 p-3">
                  <p>
                    Disconnect blocks new provisioning. Existing operations
                    retain access until resolved. Choose what happens to
                    resources:
                  </p>
                  <label className="flex items-start gap-2">
                    <input
                      type="radio"
                      name="disposition"
                      checked={disposition === "retain"}
                      onChange={() => setDisposition("retain")}
                      disabled={busy}
                    />
                    Retain resources — I accept remaining provider charges.
                  </label>
                  <label className="flex items-start gap-2">
                    <input
                      type="radio"
                      name="disposition"
                      checked={disposition === "archive"}
                      onChange={() => setDisposition("archive")}
                      disabled={busy}
                    />
                    Archive workspaces — stop them and keep them for 30 days,
                    then delete them. Storage keeps billing until then, and
                    they cannot be unarchived while the disconnect is pending.
                  </label>
                  <label className="flex items-start gap-2">
                    <input
                      type="radio"
                      name="disposition"
                      checked={disposition === "destroy"}
                      onChange={() => setDisposition("destroy")}
                      disabled={busy}
                    />
                    Destroy resources — queue cleanup and keep failures visible
                    for retry.
                  </label>
                  <p className="text-muted-foreground">
                    If credentials are unavailable, restore a key from the
                    original account and retry cleanup. Retained resources keep
                    their original ownership.
                  </p>
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busy || !disposition}
                    onClick={() =>
                      void run(() =>
                        api.cloudProviderDisconnect(
                          provider!.id,
                          contextRevision,
                          disposition as "retain" | "archive" | "destroy",
                        ),
                      )
                    }
                  >
                    Confirm disconnect
                  </Button>
                </div>
              )}
            </>
          )}
        </>
      )}
      {notice && !error && (
        <p role="status" className="text-muted-foreground" data-testid="provider-notice">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
