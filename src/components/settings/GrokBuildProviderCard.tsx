import { useCallback, useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Cloud, ExternalLink, KeyRound, RefreshCw, Unplug } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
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

/**
 * Organization settings card for connecting and managing Grok Build Cloud
 * Agents (Ubuntu, Windows, and macOS VMs) under Cloud compute → Providers.
 * The API key is collected in a native OS secure dialog and never enters the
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
      setNotice("Grok Build Cloud Agents key connected and validated.");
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
      setNotice("Grok Build API key validated.");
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
      body: "Remove the organization's Grok Build Cloud Agents API key. Existing runs on Grok Build are not deleted, but new tasks cannot be launched from TerminalX until a key is reconnected.",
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
      setNotice("Grok Build disconnected.");
    } catch (failure) {
      const { code, retryAfterSeconds } = errorCodeOf(failure);
      setError(grokBuildErrorMessage(code, { retryAfterSeconds }));
    } finally {
      setBusy(null);
    }
  };

  const statusTone = connected
    ? "border-add/30 bg-add/10 text-add"
    : needsAttention
      ? "border-warning/30 bg-warning/10 text-warning"
      : "border-hairline bg-well text-muted-foreground";
  const statusLabel = connected ? "Connected" : needsAttention ? "Needs attention" : "Not connected";
  const rawHelpUrl = provider?.credentialFields?.[0]?.helpUrl;
  const helpUrl = isSafeHttpsUrl(rawHelpUrl) ? rawHelpUrl : GROK_BUILD_API_KEY_HELP_URL;

  return (
    <section
      className="flex flex-col gap-3 rounded-xl border border-hairline bg-card p-4"
      aria-label="Grok Build Cloud Agents"
      data-testid="grok-build-provider-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-hairline bg-well text-foreground">
            <Cloud className="size-4" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-medium text-foreground">Grok Build Cloud Agents</h3>
              <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium ${statusTone}`} data-testid="grok-build-provider-status">
                {loading && !provider ? "Checking…" : statusLabel}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Launch autonomous coding tasks on Grok Build's managed Ubuntu, Windows, and macOS virtual machines from desktop and mobile.
            </p>
          </div>
        </div>
        <Button variant="ghost" size="icon-xs" aria-label="Refresh Grok Build status" disabled={loading || busy !== null} onClick={() => void load()}>
          <RefreshCw className={loading ? "animate-spin" : undefined} />
        </Button>
      </div>

      {provider && provider.platforms.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="grok-build-platforms">
          {provider.platforms.map((platform) => (
            <span
              key={platform.id}
              className="inline-flex items-center gap-1 rounded-md border border-hairline bg-well px-2 py-0.5 text-2xs text-foreground"
            >
              {platform.label}
              {platform.beta && <span className="text-faint">Beta</span>}
            </span>
          ))}
        </div>
      )}

      {provider?.connection && (
        <div className="rounded-lg border border-hairline bg-well/60 px-3 py-2 text-xs text-muted-foreground" data-testid="grok-build-connection-details">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {provider.connection.keyName || "Cloud Agents API key"}
              {provider.connection.keyOwner ? ` (${provider.connection.keyOwner === "service-account" ? "Service account" : "Personal key"})` : ""}
            </span>
            <span className="font-mono text-2xs text-faint">{provider.connection.credentialFingerprint}</span>
          </div>
        </div>
      )}

      {canManage ? (
        <div className="flex flex-col gap-2.5 border-t border-hairline pt-3">
          {!connected && (
            <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={billingAccepted}
                  onChange={(e) => setBillingAccepted(e.target.checked)}
                  data-testid="grok-build-accept-billing"
                />
                <span>I understand Cloud Agent usage is billed directly to this Grok Build account.</span>
              </label>
              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={orgUseAccepted}
                  onChange={(e) => setOrgUseAccepted(e.target.checked)}
                  data-testid="grok-build-accept-org"
                />
                <span>Allow members of this organization to launch Grok Build Cloud Agents using this key.</span>
              </label>
            </div>
          )}

          {!secureDialogReady && (
            <p className="text-xs text-warning">{SECURE_DIALOG_OFF}</p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant={connected ? "outline" : "accent"}
              disabled={busy !== null || !secureDialogReady || (!connected && !disclosureAccepted)}
              onClick={() => void handleConnect()}
              data-testid="grok-build-connect-button"
            >
              {busy === "connect" ? <ProcessingMark size="icon" tone="current" decorative /> : <KeyRound />}
              {connected ? "Replace API key" : "Connect API key"}
            </Button>

            {(connected || needsAttention) && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => void handleRevalidate()}
                  data-testid="grok-build-revalidate-button"
                >
                  {busy === "revalidate" ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
                  Check key
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => void handleDisconnect()}
                  data-testid="grok-build-disconnect-button"
                >
                  {busy === "disconnect" ? <ProcessingMark size="icon" tone="current" decorative /> : <Unplug />}
                  Disconnect
                </Button>
              </>
            )}

            <button
              type="button"
              className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => {
                if (isSafeHttpsUrl(helpUrl)) void openUrl(helpUrl);
              }}
            >
              Get API key
              <ExternalLink className="size-3" />
            </button>
          </div>
        </div>
      ) : (
        provider && (
          <p className="text-xs text-muted-foreground">
            {connected
              ? "Ready to use from Cloud VMs. Only organization owners and administrators can change the saved API key."
              : "Ask an organization owner or administrator to connect a Grok Build Cloud Agents API key."}
          </p>
        )
      )}

      {notice && (
        <p className="text-xs text-add" role="status" data-testid="grok-build-provider-notice">
          {notice}
        </p>
      )}
      {error && (
        <p className="text-xs text-destructive" role="alert" data-testid="grok-build-provider-error">
          {error}
        </p>
      )}
    </section>
  );
}
