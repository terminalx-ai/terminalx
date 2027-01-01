import { useCallback, useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, RefreshCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Facts, Notice, StateWord, type Tone } from "@/components/ui/page";
import { confirmInApp } from "@/lib/confirm";
import { hasSecureDialog, SECURE_DIALOG_OFF } from "@/lib/platform";
import { api, type GrokBuildProviderSummary } from "@/lib/api";
import {
  GROK_BUILD_API_KEY_HELP_URL,
  GROK_BUILD_DISCLOSURE_VERSION,
  grokBuildErrorMessage,
  isSafeHttpsUrl,
} from "@terminalx/portable/grokBuild";

function errorCodeOf(error: unknown): { code: string | null; retryAfterSeconds: number | null } {
  if (!error || typeof error !== "object") return { code: null, retryAfterSeconds: null };
  const record = error as Record<string, unknown>;
  return {
    code: typeof record.code === "string" ? record.code : null,
    retryAfterSeconds: typeof record.retryAfterSeconds === "number" ? record.retryAfterSeconds : null,
  };
}

const CONSENT = "shrink items-start [&>span:first-child]:mt-0.5";

/**
 * Connects and manages the organization's Grok Build key, on the Compute page of its settings. The API key is collected in a native OS secure dialog and never enters the
 * WebView.
 */
export function GrokBuildProviderCard({
  organizationId,
  enabled,
}: {
  organizationId?: string | null;
  enabled: boolean;
}) {
  const [provider, setProvider] = useState<GrokBuildProviderSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<"connect" | "revalidate" | "disconnect" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [billingAccepted, setBillingAccepted] = useState(false);
  const [orgUseAccepted, setOrgUseAccepted] = useState(false);

  const load = useCallback(async () => {
    if (!enabled) return;
    setLoading(true);
    setError(null);
    try {
      const summary = await api.grokBuildProvider(organizationId ?? null);
      setProvider(summary);
    } catch (failure) {
      const { code, retryAfterSeconds } = errorCodeOf(failure);
      setError(grokBuildErrorMessage(code, { retryAfterSeconds }));
    } finally {
      setLoading(false);
    }
  }, [enabled, organizationId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!enabled) return null;

  const connected = provider?.availability === "available";
  const needsAttention = provider?.availability === "attention-required";
  const canManage = Boolean(provider?.canManage);
  const disclosureAccepted = billingAccepted && orgUseAccepted;
  const secureDialogReady = hasSecureDialog;

  const handleConnect = async () => {
    if ((!connected && !disclosureAccepted) || busy) return;
    setBusy("connect");
    setError(null);
    setNotice(null);
    try {
      const updated = await api.grokBuildConnect(
        {
          version: GROK_BUILD_DISCLOSURE_VERSION,
          providerBillingAccepted: true,
          organizationUseAccepted: true,
        },
        organizationId ?? null,
      );
      setProvider(updated);
      setNotice("The key works and is connected.");
    } catch (failure) {
      const { code, retryAfterSeconds } = errorCodeOf(failure);
      if (code !== "cloud_provider_entry_cancelled") {
        setError(grokBuildErrorMessage(code, { retryAfterSeconds }));
      }
    } finally {
      setBusy(null);
    }
  };

  const handleRevalidate = async () => {
    if (busy) return;
    setBusy("revalidate");
    setError(null);
    setNotice(null);
    try {
      const updated = await api.grokBuildRevalidate(organizationId ?? null);
      setProvider(updated);
      setNotice("The key works.");
    } catch (failure) {
      const { code, retryAfterSeconds } = errorCodeOf(failure);
      setError(grokBuildErrorMessage(code, { retryAfterSeconds }));
    } finally {
      setBusy(null);
    }
  };

  const handleDisconnect = async () => {
    if (busy) return;
    const confirmed = await confirmInApp({
      title: "Disconnect Grok Build?",
      body: "This removes the organization's API key. Runs on Grok Build are not deleted, but nobody can start a new agent from TerminalX until a key is connected again.",
      action: "Disconnect",
      destructive: true,
    });
    if (!confirmed) return;
    setBusy("disconnect");
    setError(null);
    setNotice(null);
    try {
      const updated = await api.grokBuildDisconnect(organizationId ?? null);
      setProvider(updated);
      setBillingAccepted(false);
      setOrgUseAccepted(false);
      setNotice("Grok Build is disconnected.");
    } catch (failure) {
      const { code, retryAfterSeconds } = errorCodeOf(failure);
      setError(grokBuildErrorMessage(code, { retryAfterSeconds }));
    } finally {
      setBusy(null);
    }
  };

  const status: { tone: Tone; word: string } = !provider
    ? loading || !error ? { tone: "neutral", word: "Checking…" } : { tone: "failed", word: "Could not check" }
    : connected
      ? { tone: "done", word: "Connected" }
      : needsAttention
        ? { tone: "attention", word: "Needs attention" }
        : { tone: "neutral", word: "Not connected" };
  const rawHelpUrl = provider?.credentialFields?.[0]?.helpUrl;
  const helpUrl = isSafeHttpsUrl(rawHelpUrl) ? rawHelpUrl : GROK_BUILD_API_KEY_HELP_URL;
  const connection = provider?.connection;

  return (
    <section
      className="flex min-w-0 flex-col gap-4 border-t border-hairline-strong pt-5"
      aria-label="Grok Build agents"
      data-testid="grok-build-provider-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h3 className="text-body font-medium text-foreground">Grok Build agents</h3>
            <span data-testid="grok-build-provider-status"><StateWord tone={status.tone}>{status.word}</StateWord></span>
          </div>
          <p className="mt-0.5 max-w-[60ch] text-support text-muted-foreground">
            Agents that work on Grok Build&apos;s own VMs. Members start them from Cloud VMs or the phone.
          </p>
        </div>
        <Button variant="ghost" size="icon-sm" aria-label="Refresh Grok Build status" busy={loading} disabled={busy !== null} onClick={() => void load()}><RefreshCw /></Button>
      </div>

      {error && (
        <div data-testid="grok-build-provider-error">
          <Notice tone="failed" action={!provider && <Button size="sm" variant="secondary" busy={loading} onClick={() => void load()}>Try again</Button>}>{error}</Notice>
        </div>
      )}

      {provider && provider.platforms.length > 0 && (
        <p className="text-support text-muted-foreground" data-testid="grok-build-platforms">
          Runs on {provider.platforms.map((platform) => (platform.beta ? `${platform.label} (beta)` : platform.label)).join(", ")}.
        </p>
      )}

      {connection && (
        <div data-testid="grok-build-connection-details">
          <Facts className="text-body" facts={[
            { label: "Key", value: connection.keyName || "No name" },
            connection.keyOwner && { label: "Belongs to", value: connection.keyOwner === "service-account" ? "A service account" : "One person" },
            { label: "Fingerprint", value: <span className="font-mono [overflow-wrap:anywhere]">{connection.credentialFingerprint}</span> },
          ]} />
        </div>
      )}

      {canManage ? (
        <>
          {!connected && (
            <div className="flex flex-col items-start gap-2">
              <Checkbox checked={billingAccepted} onChange={setBillingAccepted} label="Grok Build bills agent use directly to this account" className={CONSENT}>
                <span data-testid="grok-build-accept-billing">I understand that Grok Build bills agent use directly to this Grok Build account.</span>
              </Checkbox>
              <Checkbox checked={orgUseAccepted} onChange={setOrgUseAccepted} label="Members of this organization may start agents with this key" className={CONSENT}>
                <span data-testid="grok-build-accept-org">Members of this organization may start Grok Build agents with this key.</span>
              </Checkbox>
            </div>
          )}

          {!secureDialogReady && <p className="text-body text-warning">{SECURE_DIALOG_OFF}</p>}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              busy={busy === "connect"}
              disabled={busy !== null || !secureDialogReady || (!connected && !disclosureAccepted)}
              onClick={() => void handleConnect()}
              data-testid="grok-build-connect-button"
            >
              {connected ? "Replace API key…" : "Connect API key…"}
            </Button>
            {(connected || needsAttention) && (
              <>
                <Button size="sm" variant="ghost" busy={busy === "revalidate"} disabled={busy !== null} onClick={() => void handleRevalidate()} data-testid="grok-build-revalidate-button">Check key</Button>
                <Button size="sm" variant="ghost" busy={busy === "disconnect"} disabled={busy !== null} onClick={() => void handleDisconnect()} data-testid="grok-build-disconnect-button">Disconnect…</Button>
              </>
            )}
            <Button size="sm" variant="ghost" onClick={() => { if (isSafeHttpsUrl(helpUrl)) void openUrl(helpUrl); }}>Get an API key<ExternalLink /></Button>
            {!connected && secureDialogReady && !disclosureAccepted && <span className="text-support text-muted-foreground">Agree to both to connect.</span>}
          </div>
        </>
      ) : (
        provider && (
          <p className="text-support text-muted-foreground">
            {connected
              ? "Ready to use from Cloud VMs. Only an owner or admin of the organization can change the key."
              : "Ask an owner or admin of the organization to connect a Grok Build key."}
          </p>
        )
      )}

      {notice && <p className="text-support text-muted-foreground" role="status" data-testid="grok-build-provider-notice">{notice}</p>}
    </section>
  );
}
