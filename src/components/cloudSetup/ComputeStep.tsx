import { useCallback, useEffect, useRef, useState } from "react";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Notice, StateWord } from "@/components/ui/page";
import { OnyxSelect } from "@/components/ui/select";
import { api, errorMessage, type CloudProviderConnection, type CloudProviderSummary, type CloudWorkspaceProviderId, type CloudWorkspaceSetup } from "@/lib/api";
import { refreshAccount } from "@/lib/account";
import { COMPUTER_COLORS, COMPUTER_NAME, computerColorCss, computerNameOf, saveComputerIdentity, type ComputerColor } from "@/lib/computerIdentity";
import { listedProviders, pausedProviders } from "@/lib/hiddenProviders";
import { PLATFORM_PROVIDER_NOTE, cloudProviderBilled, cloudProviderIcon, cloudProviderInPlace, cloudProviderIsPlatform, cloudProviderLabel, cloudProviderReady } from "@/lib/cloudProviders";
import { formatMicros } from "@/lib/organizationCompute";
import { cn } from "@/lib/cn";
import { providerActionMessage } from "@/components/settings/ProviderControls";
import { FieldLabel, FIELD_CLASS, PrimaryButton, StepActions, StepError, StepFold, StepPage } from "./FlowLayout";
import type { StepProps } from "./stepProps";
import { hasSecureDialog, SECURE_DIALOG_OFF } from "@/lib/platform";

const DISCLOSURE_VERSION = "cloud-provider-connections-2026-08-13";

const NAME_RULE = "Use 1–40 lowercase letters, digits and hyphens, starting and ending with a letter or digit.";

type Busy = "connect" | "allow" | "save" | null;

/** Hourly prices are fractions of a cent apart: four places, where `formatMicros` rounds to two. */
function hourly(micros: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(micros / 1_000_000);
  } catch {
    return formatMicros(micros, currency);
  }
}

function gigabytes(mebibytes: number): string {
  const value = mebibytes / 1024;
  return `${Number.isInteger(value) ? value : value.toFixed(1)} GB`;
}

/** A failure's own message when it has one, else what the provider routes say about it. */
function setupMessage(failure: unknown): string {
  if (typeof failure === "string" && failure) return failure;
  if (failure && typeof failure === "object" && "message" in failure && String((failure as { message: unknown }).message)) return errorMessage(failure);
  return providerActionMessage(failure);
}

function storedColor(color: string | null | undefined): ComputerColor {
  return COMPUTER_COLORS.find((item) => item.id === color)?.id ?? COMPUTER_COLORS[0].id;
}

/** The dot of a choice of which only one holds. */
function RadioMark({ on }: { on: boolean }) {
  return (
    <span aria-hidden className={cn("mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border", on ? "border-foreground bg-foreground" : "border-muted-foreground/50")}>
      {on && <span className="size-1.5 rounded-full bg-background" />}
    </span>
  );
}

/**
 * Step 3 (12.03): the compute provider, its region and machine size, and
 * the name and colour the organization's cloud computer shows with. The key
 * is never typed here: the app asks for it in a native secure dialog. A
 * provider TerminalX itself provides (PRO-452) has no key and no connection
 * to read: it shows as ready, with its regions and sizes, and nothing to
 * connect or replace. The provider, region and size are kept on the setup
 * record for the setup check; the name and colour are saved on Continue.
 * Compute can wait.
 */
export function ComputeStep({ organization, record, onRecord, contextRevision, onContinue }: StepProps) {
  const [providers, setProviders] = useState<CloudProviderSummary[] | null>(null);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [selected, setSelected] = useState<CloudWorkspaceProviderId | null>(null);
  const [connection, setConnection] = useState<CloudProviderConnection | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [setup, setSetup] = useState<CloudWorkspaceSetup | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [replacing, setReplacing] = useState(false);
  const [consented, setConsented] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const canEdit = organization.role === "owner" || organization.role === "admin";
  const initialName = computerNameOf(organization);
  const initialColor = storedColor(organization.computerColor);
  const [name, setName] = useState(initialName);
  const [color, setColor] = useState<ComputerColor>(initialColor);
  const [saveError, setSaveError] = useState<string | null>(null);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const providersSeq = useRef(0);
  const detailSeq = useRef(0);
  // The latest props, for a Continue that lands after an await.
  const latest = useRef({ record, onRecord, onContinue });
  latest.current = { record, onRecord, onContinue };

  const loadProviders = useCallback(async (): Promise<CloudProviderSummary[] | null> => {
    const current = ++providersSeq.current;
    try {
      const result = await api.cloudProviders();
      if (!mounted.current || current !== providersSeq.current) return null;
      const listed = listedProviders(result.providers);
      setProviders(listed);
      setProvidersError(null);
      setSelected((shown) => {
        if (shown && listed.some((provider) => provider.id === shown)) return shown;
        const chosen = latest.current.record.machine?.provider;
        // What the organization connected itself comes before a provider that was ready without it.
        return (
          listed.find((provider) => provider.id === chosen) ??
          listed.find((provider) => provider.connection?.state === "connected") ??
          listed.find(cloudProviderReady) ??
          listed.find(cloudProviderInPlace) ??
          listed.find((provider) => provider.availability !== "disabled-for-create") ??
          listed[0]
        )?.id ?? null;
      });
      return result.providers;
    } catch (failure) {
      if (mounted.current && current === providersSeq.current) setProvidersError(providerActionMessage(failure));
      return null;
    }
  }, [organization.id]);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  const provider = providers?.find((item) => item.id === selected) ?? null;
  // TerminalX provides this one (PRO-452): the list says whether it is ready, and there is no connection to read.
  const platform = cloudProviderIsPlatform(provider);
  const platformReady = platform && provider !== null && cloudProviderReady(provider);

  // The chosen provider's connection, and once it is connected, the regions and sizes it offers.
  useEffect(() => {
    if (!selected) return;
    const current = ++detailSeq.current;
    const fresh = () => mounted.current && current === detailSeq.current;
    setDetailLoading(true);
    setSetupError(null);
    setSetup((shown) => (shown?.provider === selected ? shown : null));
    void (async () => {
      try {
        if (platform) {
          setConnection(null);
          if (!platformReady) {
            setSetup(null);
            return;
          }
        } else {
          const detail = await api.cloudProvider(selected);
          if (!fresh()) return;
          setConnection(detail);
          if (detail.state !== "connected") {
            setSetup(null);
            return;
          }
        }
        try {
          const offered = await api.cloudWorkspaceSetup(selected, organization.id);
          if (fresh()) setSetup(offered);
        } catch (failure) {
          if (fresh()) {
            setSetup(null);
            setSetupError(setupMessage(failure));
          }
        }
      } catch (failure) {
        if (fresh()) {
          setConnection(null);
          setSetup(null);
          setSetupError(providerActionMessage(failure));
        }
      } finally {
        if (fresh()) setDetailLoading(false);
      }
    })();
  }, [selected, reload, organization.id, platform, platformReady]);

  const offered = setup && setup.provider === selected ? setup : null;
  const machine = record.machine?.provider === selected ? record.machine : undefined;
  const locationId = offered ? (offered.locations.some((location) => location.id === machine?.locationId) ? machine!.locationId! : offered.defaults.locationId) : undefined;
  const machineClassId = offered
    ? offered.machineClasses.some((item) => item.id === machine?.machineClassId)
      ? machine!.machineClassId!
      : offered.defaults.machineClassId
    : undefined;

  // The record holds what is shown: the provider, and once its offer is read, the region and size (the defaults until changed).
  useEffect(() => {
    if (!selected) return;
    const current = latest.current.record;
    const base = current.machine?.provider === selected ? current.machine : { provider: selected };
    const next = { ...base, provider: selected, ...(locationId ? { locationId } : {}), ...(machineClassId ? { machineClassId } : {}) };
    const before = current.machine;
    if (before?.provider === next.provider && before.locationId === next.locationId && before.machineClassId === next.machineClassId) return;
    latest.current.onRecord({ ...current, machine: next });
  }, [selected, locationId, machineClassId]);

  const choose = (id: CloudWorkspaceProviderId) => {
    if (id === selected) return;
    setSelected(id);
    setConnection(null);
    setReplacing(false);
    setConsented(false);
    setError(null);
    setNotice(null);
  };

  // A platform provider has no connection to manage: what is left to an owner or admin is allowing its new machines.
  const manage = platform ? Boolean(provider?.canManage) : Boolean(provider?.canManage && connection?.canManage);
  const connected = platform ? platformReady : connection?.state === "connected";
  const paused = provider?.availability === "disabled-for-create";
  const disconnecting = Boolean(connection?.disconnectDisposition || connection?.disconnectRetention === "archive");
  const entering = !platform && manage && !disconnecting && (!connection || connection.state === "not-connected" || replacing);
  const copy = provider?.descriptor ?? null;

  const connect = async () => {
    if (!provider || platform || busy || !consented) return;
    setBusy("connect");
    setError(null);
    setNotice(null);
    try {
      await api.cloudProviderConnect(provider.id, {
        contextRevision,
        disclosure: { version: DISCLOSURE_VERSION, providerBillingAccepted: true, organizationUseAccepted: true },
      });
      if (!mounted.current) return;
      setReplacing(false);
      setConsented(false);
      setNotice(`${provider.displayName} is connected. Connecting a key doesn't create a machine.`);
      await loadProviders();
      setReload((count) => count + 1);
    } catch (failure) {
      if (!mounted.current) return;
      setError(providerActionMessage(failure));
      void loadProviders();
      setReload((count) => count + 1);
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  // Allowing new machines is all a paused connection needs (PRO-112).
  const allow = async () => {
    if (!provider || busy) return;
    setBusy("allow");
    setError(null);
    setNotice(null);
    try {
      await api.cloudProviderSetCreationEnabled(provider.id, contextRevision, true);
      const found = await loadProviders();
      if (!mounted.current) return;
      setReload((count) => count + 1);
      // Allowed for the organization, and still not offered: the server is not taking new machines there.
      if (found && pausedProviders(found).some((other) => other.id === provider.id))
        setError(`New machines are allowed for ${organization.name}, but ${provider.displayName} isn't offered for new VMs right now. Check again later.`);
      else setNotice("New machines are allowed again.");
    } catch (failure) {
      if (mounted.current) setError(providerActionMessage(failure));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const nameValid = COMPUTER_NAME.test(name);
  const identityChanged = canEdit && (name !== initialName || color !== initialColor);

  const goOn = async (saveIdentity: boolean) => {
    if (busy) return;
    if (!saveIdentity || !identityChanged) {
      latest.current.onContinue({ later: !connected });
      return;
    }
    if (!nameValid) return;
    setBusy("save");
    setSaveError(null);
    try {
      await saveComputerIdentity(organization.id, contextRevision, name, color);
      await refreshAccount();
      latest.current.onContinue({ later: !connected });
    } catch (failure) {
      if (mounted.current) setSaveError(errorMessage(failure));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const shownCss = computerColorCss(color);
  const idleMinutes = offered?.defaults.idleSuspendMinutes ?? 0;
  const billed = provider ? cloudProviderBilled(provider) : false;

  return (
    <StepPage
      title="Where should agents run?"
      description={
        platform && provider
          ? `${cloudProviderLabel(provider)} runs cloud VMs on machines TerminalX provides, so there is no account to connect. TerminalX starts, sleeps and removes them.`
          : "Cloud VMs run on machines in your own provider account. TerminalX starts, sleeps and removes them; the provider bills you directly."
      }
    >
      {providers === null ? (
        providersError ? (
          <Notice tone="failed" title="The providers could not be read" action={<Button size="sm" variant="secondary" onClick={() => void loadProviders()}>Try again</Button>}>{providersError}</Notice>
        ) : (
          <div className="tx-late flex items-center gap-2 text-support text-muted-foreground" role="status">
            <ProcessingMark tone="current" decorative className="size-3.5" /> Loading compute providers…
          </div>
        )
      ) : providers.length === 0 ? (
        <Notice title={`No provider is offered to ${organization.name} right now`}>Go on, and connect one later from Settings.</Notice>
      ) : (
        <div role="radiogroup" aria-label="Compute provider" className="-mx-3 flex flex-col">
          {providers.map((item) => {
            const current = item.id === selected;
            const itemCopy = item.descriptor;
            const Icon = cloudProviderIcon(item);
            const state =
              item.availability === "disabled-for-create"
                ? { label: "New machines paused" }
                : item.connection?.state === "attention-required" || item.availability === "attention-required"
                  ? { label: "Needs attention" }
                  : null;
            return (
              <label
                key={item.id}
                data-testid={`cloud-setup-provider-${item.id}`}
                className={cn(
                  "flex cursor-pointer items-start gap-3 rounded-lg px-3 py-2.5 has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring/45",
                  current ? "bg-(--control)" : "hover:bg-(--control)",
                )}
              >
                <input type="radio" name="cloud-setup-provider" className="sr-only" checked={current} onChange={() => choose(item.id)} />
                <RadioMark on={current} />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2">
                    <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    <span className="text-body font-medium">{cloudProviderLabel(item)}</span>
                    {cloudProviderIsPlatform(item) && (
                      <span className="text-support text-muted-foreground" data-testid={`cloud-setup-managed-badge-${item.id}`}>Managed · No cloud account needed</span>
                    )}
                    {state && <StateWord tone="attention">{state.label}</StateWord>}
                  </span>
                  {itemCopy && <span className="mt-0.5 block text-support text-muted-foreground">{itemCopy.description}</span>}
                </span>
                {itemCopy && <span className="mt-0.5 shrink-0 text-support text-faint max-sm:hidden">{itemCopy.billing}</span>}
              </label>
            );
          })}
        </div>
      )}

      {provider && (
        <>
          <div className="mt-8">
              <div className="mb-1.5 flex items-baseline justify-between gap-2">
                <span className="text-body font-medium">{platform ? "Connection" : copy?.credentialFields.map((field) => field.label).join(" · ") || `${cloudProviderLabel(provider)} API token`}</span>
                {/* Replacing the key is a link on the field's own line, not a row of its own (12.03). A platform provider has no key to replace. */}
                {!platform && manage && connection && !entering && !disconnecting && (
                  <button type="button" className="text-body text-muted-foreground hover:text-foreground hover:underline disabled:opacity-60" disabled={Boolean(busy)} onClick={() => setReplacing(true)}>
                    Replace key
                  </button>
                )}
              </div>
              <div className="flex min-h-7 min-w-0 items-center gap-2 text-body" data-testid="cloud-setup-provider-connection">
                {platform ? (
                  // The connected row without a key: there is none to show, replace or remove.
                  <>
                    <span className="truncate text-muted-foreground">{PLATFORM_PROVIDER_NOTE} · no key to connect</span>
                    {connected ? (
                      <StateWord tone="done" className="ml-auto">Ready</StateWord>
                    ) : (
                      <StateWord tone="attention" className="ml-auto">Needs attention</StateWord>
                    )}
                  </>
                ) : detailLoading && !connection ? (
                  <span className="flex items-center gap-2 text-muted-foreground">
                    <ProcessingMark tone="current" decorative className="size-3.5" /> Checking the connection…
                  </span>
                ) : connection && connection.state !== "not-connected" ? (
                  <>
                    <span className="truncate font-mono text-code text-muted-foreground">
                      {"•".repeat(12)}
                      {connection.credentialFingerprint?.slice(-4) ?? ""}
                    </span>
                    {connected ? (
                      <StateWord tone="done" className="ml-auto">Valid{connection.providerAccount ? ` · ${connection.providerAccount}` : ""}</StateWord>
                    ) : (
                      <StateWord tone="attention" className="ml-auto">Needs attention</StateWord>
                    )}
                  </>
                ) : (
                  <span className="text-faint">Not connected</span>
                )}
              </div>
              {!platform &&
                copy?.credentialFields
                  .filter((field) => field.helpUrl?.startsWith("https://"))
                  .map((field) => (
                    <button key={field.name} type="button" className="mt-1 inline-block text-body text-link hover:underline" onClick={() => void openExternalWebUrl(field.helpUrl!).catch(() => undefined)}>
                      Where to get the {field.label}
                    </button>
                  ))}
          </div>

          {disconnecting && (
            <p className="mt-2 text-body text-warning" role="status">
              A disconnect of {provider.displayName} is under way, so no new machine can start on it. Manage it in Settings.
            </p>
          )}
          {platform && !connected && (
            <p className="mt-2 text-body text-warning" role="status" data-testid="cloud-setup-provider-platform-attention">
              {provider.displayName} isn't available to {organization.name} right now. TerminalX provides it, so there is no key to replace here. Check again later, or contact TerminalX support.
            </p>
          )}
          {paused && (
            <div className="mt-3" data-testid="cloud-setup-provider-paused">
              <Notice tone="attention" title={`New machines are paused on ${provider.displayName}.`}
                action={manage && <Button size="sm" variant="secondary" busy={busy === "allow"} disabled={Boolean(busy) && busy !== "allow"} onClick={() => void allow()}>Allow new machines</Button>}>
                {manage ? "Existing VMs keep running; nobody can create a new one here until you allow it." : "An organization owner or administrator can allow new machines again."}
              </Notice>
            </div>
          )}
          {connection && !manage && (
            <p className="mt-2 text-support text-muted-foreground">
              {connected ? "Organization owners and administrators manage provider keys." : `Ask an owner or administrator of ${organization.name} to connect ${provider.displayName}.`}
            </p>
          )}
          {entering && connection && (
            <div className="mt-3" data-testid="cloud-setup-provider-connect">
              <p className="text-support text-muted-foreground">
                A secure system dialog asks for the key, so it never passes through this window. It is saved only after {provider.displayName} accepts it
                {connection.state !== "not-connected" ? ", and only for the same provider account" : ""}.
              </p>
              {!hasSecureDialog && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <p role="note" className="text-body text-warning">{SECURE_DIALOG_OFF}</p>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => void openExternalWebUrl("https://console.terminalx.ai").catch(() => undefined)}
                  >
                    Open web console
                  </Button>
                </div>
              )}
              <Checkbox
                checked={consented}
                disabled={busy === "connect"}
                onChange={setConsented}
                label={`I understand ${provider.displayName} bills ${organization.name}'s provider account directly`}
                className="mt-2.5 items-start gap-2 text-body text-foreground [&>span:first-child]:mt-[3px]"
              >
                <span>
                  I understand {provider.displayName} bills {organization.name}'s provider account directly, and that everyone in {organization.name} can start VMs with this connection.
                </span>
              </Checkbox>
              <div className="mt-3 flex gap-2">
                <Button variant="secondary" busy={busy === "connect"} disabled={!consented || (Boolean(busy) && busy !== "connect") || !hasSecureDialog} onClick={() => void connect()}>
                  {connection.state === "not-connected" ? `Connect ${provider.displayName}` : "Enter the new key"}
                </Button>
                {replacing && (
                  <Button
                    variant="ghost"
                    disabled={busy === "connect"}
                    onClick={() => {
                      setReplacing(false);
                      setConsented(false);
                    }}
                  >
                    Cancel
                  </Button>
                )}
              </div>
            </div>
          )}
          <StepError>{error}</StepError>
          {notice && !error && (
            <p role="status" className="mt-2 text-support text-muted-foreground">
              {notice}
            </p>
          )}

          {(connected || setupError) && <div className="mt-8 mb-1 text-body font-medium">
            Machine size
            {offered && <span className="text-support font-normal text-faint"> · {offered.pricing === "provider-rate" ? `prices from ${provider.displayName}` : "estimated prices"}</span>}
          </div>}
          {offered ? (
            offered.machineClasses.length ? (
              <div role="radiogroup" aria-label="Machine size" className="-mx-3 flex flex-col">
                {offered.machineClasses.map((item) => {
                  const current = item.id === machineClassId;
                  return (
                    <label
                      key={item.id}
                      className={cn(
                        "flex min-h-10 cursor-pointer items-center gap-3 rounded-lg px-3 has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring/45",
                        current ? "bg-(--control)" : "hover:bg-(--control)",
                      )}
                    >
                      <input
                        type="radio"
                        name="cloud-setup-machine-size"
                        className="sr-only"
                        checked={current}
                        disabled={busy === "save"}
                        onChange={() => onRecord({ ...record, machine: { ...(machine ?? { provider: provider.id }), provider: provider.id, ...(locationId ? { locationId } : {}), machineClassId: item.id } })}
                      />
                      <RadioMark on={current} />
                      <span className="min-w-0 flex-1 truncate text-body">
                        <span className="font-medium">{item.label}</span>
                        <span className="ms-2 text-support text-muted-foreground">{item.vcpu} vCPU · {gigabytes(item.memoryMiB)} · {item.diskGiB} GB disk</span>
                      </span>
                      {item.id === offered.defaults.machineClassId && <span className="shrink-0 text-support text-muted-foreground">Recommended</span>}
                      <span className="w-28 shrink-0 text-end text-support text-muted-foreground tabular-nums">
                        {item.activeHourlyMicros === null ? "price unavailable" : `${hourly(item.activeHourlyMicros, offered.currency)} / h`}
                      </span>
                    </label>
                  );
                })}
              </div>
            ) : (
              <p className="text-body text-muted-foreground">{provider.displayName} offers no machine sizes right now.</p>
            )
          ) : (
            <div className="mt-1 text-support text-muted-foreground">
              {setupError ? (
                <Notice tone="failed" title="Regions and sizes could not be read" action={<Button size="sm" variant="secondary" onClick={() => setReload((count) => count + 1)}>Try again</Button>}>{setupError}</Notice>
              ) : connected ? (
                <span className="flex items-center gap-2">
                  <ProcessingMark tone="current" decorative className="size-3.5" /> Loading {provider.displayName}'s regions and machine sizes…
                </span>
              ) : null}
            </div>
          )}
        </>
      )}

      <div className="mt-6">
        <StepFold
          title="Region and name"
          answer={[offered?.locations.find((location) => location.id === locationId)?.label, name || initialName].filter(Boolean).join(" · ")}
        >
        {provider && (
            <div>
              <FieldLabel htmlFor="cloud-setup-region">Region</FieldLabel>
              <OnyxSelect
                id="cloud-setup-region"
                aria-label="Region"
                className="h-9 w-full max-w-72 px-3 text-body"
                disabled={!offered || provider.capabilities.locationSelection === "automatic" || busy === "save"}
                value={locationId ?? ""}
                placeholder={connected ? "Loading…" : platform ? "Unavailable" : "After connecting"}
                onValueChange={(next) =>
                  onRecord({ ...record, machine: { ...(machine ?? { provider: provider.id }), provider: provider.id, locationId: next, ...(machineClassId ? { machineClassId } : {}) } })
                }
                options={(offered?.locations ?? []).map((location) => ({
                  value: location.id,
                  label: location.label.toLowerCase().includes(location.id.toLowerCase()) ? location.label : `${location.label} · ${location.id}`,
                }))}
              />
            </div>
        )}
      <div className="mt-4 flex flex-wrap items-end gap-4">
        <div>
          <FieldLabel htmlFor="cloud-setup-computer-name">Computer name and colour</FieldLabel>
          <div className="flex items-center gap-3">
            <input
              id="cloud-setup-computer-name"
              className={`${FIELD_CLASS} w-[180px]`}
              value={name}
              maxLength={40}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              readOnly={!canEdit}
              disabled={busy === "save"}
              aria-invalid={canEdit && !nameValid}
              aria-describedby={!canEdit || !nameValid ? "cloud-setup-computer-name-help" : undefined}
              onChange={(event) => {
                setName(event.target.value.toLowerCase());
                setSaveError(null);
              }}
            />
            <div role="radiogroup" aria-label="Computer colour" className="flex items-center gap-1">
              {COMPUTER_COLORS.map((item) => {
                const current = item.id === color;
                return (
                  <label
                    key={item.id}
                    title={item.label}
                    className={cn(
                      "grid size-6 place-items-center rounded-[11px] border-2 has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring/40",
                      current ? "border-foreground" : "border-transparent",
                      canEdit ? "cursor-pointer" : "cursor-default",
                    )}
                  >
                    <input
                      type="radio"
                      name="cloud-setup-computer-colour"
                      className="sr-only"
                      aria-label={item.label}
                      checked={current}
                      disabled={!canEdit || busy === "save"}
                      onChange={() => {
                        setColor(item.id);
                        setSaveError(null);
                      }}
                    />
                    <span aria-hidden className="size-[18px] rounded-[11px]" style={{ background: item.css }} />
                  </label>
                );
              })}
            </div>
          </div>
        </div>
        <div className="flex h-9 items-center gap-2 text-body" data-testid="cloud-setup-computer-chip">
          <span className="text-faint">Shows as</span>
          <span className="flex h-6 items-center gap-1.5 rounded-md px-2 text-dense" style={{ background: `color-mix(in oklab, ${shownCss} 15%, transparent)`, color: shownCss }}>
            <span aria-hidden className="size-2 rounded-full" style={{ background: shownCss }} />
            {name || initialName}
          </span>
        </div>
      </div>
      {/* The "Shows as" chip already says how everyone sees the name (12.03); a line shows only for a rule or a restriction. */}
      {(!canEdit || !nameValid) && (
        <p id="cloud-setup-computer-name-help" className={cn("mt-1.5 text-body", canEdit ? "text-destructive" : "text-faint")}>
          {!canEdit ? `Owners and admins of ${organization.name} choose the computer's name and colour.` : NAME_RULE}
        </p>
      )}
        </StepFold>
      </div>

      {((idleMinutes > 0 && provider?.capabilities.suspend) || billed) && (
        <p className="mt-3 text-support leading-[1.4] text-faint">
          {idleMinutes > 0 && provider?.capabilities.suspend ? `Idle VMs sleep after ${idleMinutes} minutes. ` : ""}
          {billed ? "Stopped disks and snapshots keep charging until they're deleted, and provider bills can arrive late." : ""}
        </p>
      )}

      <StepActions note={platform ? "Choosing this doesn't create a machine" : "Connecting a key doesn't create a machine"}>
        <PrimaryButton busy={busy === "save"} disabled={(Boolean(busy) && busy !== "save") || (identityChanged && !nameValid)} onClick={() => void goOn(true)}>
          {connected || !providers ? "Continue" : "Do this later"}
        </PrimaryButton>
      </StepActions>
      {saveError && (
        <StepError action={<Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => void goOn(false)}>Go on without saving them</Button>}>
          The name and colour were not saved: {saveError}
        </StepError>
      )}
    </StepPage>
  );
}
