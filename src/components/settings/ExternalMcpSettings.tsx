import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  Copy,
  Globe,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import {
  DEFAULT_EXTERNAL_MCP_PORT,
  externalMcp,
  validateExternalMcpPort,
  validateExternalMcpPublicUrl,
  type ExternalMcpClientSnippets,
  type ExternalMcpSettings as ExternalMcpSettingsData,
  type ExternalMcpStatusView,
} from "@/lib/externalMcp";
import { useSettingsFile } from "@/lib/settingsFile";
import { StateWord } from "@/components/ui/page";
import { SETTINGS_CARD_CONTAINER_CLASS, SettingsFold } from "./SettingsCard";
import { RegisteredSetting } from "./settingsRegistry";

const inputClass =
  "tx-field h-8 w-full rounded-[10px] bg-transparent px-3 text-xs outline-none placeholder:text-faint disabled:opacity-50";

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return String(err);
}

function formatPin(pin: string): string {
  return pin.length === 6 ? `${pin.slice(0, 3)} ${pin.slice(3)}` : pin;
}

function formatRemaining(expiresAtSecs: number, nowSecs: number): string {
  const remaining = Math.max(0, expiresAtSecs - nowSecs);
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  return mins > 0 ? `${mins}m ${secs.toString().padStart(2, "0")}s` : `${secs}s`;
}

function formatTimestamp(value: number | string): string {
  try {
    const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return String(value);
  }
}

export function ExternalMcpSettings() {
  const { revision } = useSettingsFile();
  const [status, setStatus] = useState<ExternalMcpStatusView | null>(null);
  const [portDraft, setPortDraft] = useState(String(DEFAULT_EXTERNAL_MCP_PORT));
  const [publicUrlDraft, setPublicUrlDraft] = useState("");
  const [snippets, setSnippets] = useState<ExternalMcpClientSnippets | null>(null);
  const [auditOpen, setAuditOpen] = useState(false);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [nowSecs, setNowSecs] = useState(() => Math.floor(Date.now() / 1000));
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const syncStatus = useCallback((next: ExternalMcpStatusView) => {
    setStatus(next);
    setPortDraft(String(next.settings.port));
    setPublicUrlDraft(next.settings.publicUrl ?? "");
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await externalMcp.status();
      syncStatus(next);
      if (next.activePin) {
        setNowSecs(Math.floor(Date.now() / 1000));
      }
      setError(null);
    } catch (e: unknown) {
      setError(formatError(e));
    }
  }, [syncStatus]);

  useEffect(() => {
    let live = true;
    externalMcp
      .status()
      .then((next) => {
        if (live) {
          syncStatus(next);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (live) setError(formatError(e));
      });
    return () => {
      live = false;
    };
  }, [revision, syncStatus]);

  // Countdown tick while a 6-digit Consent PIN is active.
  useEffect(() => {
    if (!status?.activePin) return;
    const id = window.setInterval(() => {
      setNowSecs(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [status?.activePin]);

  const copyWithFeedback = async (key: string, text: string, label: string) => {
    try {
      await copyText(text);
      if (!mountedRef.current) return;
      setError(null);
      setCopiedKey(key);
      setNotice(`Copied ${label}.`);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) {
          setCopiedKey((cur) => (cur === key ? null : cur));
        }
      }, 2000);
    } catch (e: unknown) {
      if (!mountedRef.current) return;
      setNotice(null);
      setError(`Could not copy to clipboard: ${formatError(e)}`);
    }
  };

  const applySettings = async (next: ExternalMcpSettingsData, successMessage?: string) => {
    const portErr = validateExternalMcpPort(next.port);
    if (portErr) {
      setError(portErr);
      return;
    }
    const urlErr = next.publicUrl ? validateExternalMcpPublicUrl(next.publicUrl) : null;
    if (urlErr) {
      setError(urlErr);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await externalMcp.updateSettings(next);
      syncStatus(updated);
      if (snippetsOpen) {
        const refreshedSnippets = await externalMcp.clientConfig(false);
        setSnippets(refreshedSnippets);
      }
      if (successMessage) setNotice(successMessage);
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setBusy(false);
    }
  };

  const cfg = status?.settings ?? null;
  const parsedPort = Number(portDraft.trim());
  const portError = validateExternalMcpPort(parsedPort);
  const publicUrlError = validateExternalMcpPublicUrl(publicUrlDraft);
  const networkDirty =
    cfg !== null &&
    (parsedPort !== cfg.port || publicUrlDraft.trim() !== (cfg.publicUrl ?? ""));

  const handleToggleEnabled = (enabled: boolean) => {
    if (!cfg) return;
    const port = portError ? cfg.port : parsedPort;
    const publicUrl = publicUrlError ? cfg.publicUrl ?? null : publicUrlDraft.trim() || null;
    void applySettings(
      { ...cfg, enabled, port, publicUrl },
      enabled ? "On. Other apps can connect now." : "Off. No other app can connect.",
    );
  };

  const handleSaveNetwork = () => {
    if (!cfg) return;
    void applySettings(
      {
        ...cfg,
        port: parsedPort,
        publicUrl: publicUrlDraft.trim() || null,
      },
      "Saved.",
    );
  };

  const handleGeneratePin = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await externalMcp.generateConsentPin();
      syncStatus(updated);
      setNowSecs(Math.floor(Date.now() / 1000));
      setNotice("New code. It works once, for 5 minutes.");
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRotateToken = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await externalMcp.rotateToken();
      syncStatus(updated);
      setNotice("New token made. The old one no longer works.");
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeClient = async (clientId: string, clientName: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await externalMcp.revokeClient(clientId);
      syncStatus(updated);
      setNotice(`“${clientName}” can no longer connect.`);
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeAll = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await externalMcp.revokeAllClients();
      syncStatus(updated);
      setNotice("No app can connect any more.");
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleClearAudit = async () => {
    setBusy(true);
    setError(null);
    try {
      const updated = await externalMcp.clearAudit();
      syncStatus(updated);
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleStartTunnel = async () => {
    setTunnelBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await externalMcp.tunnelStart();
      syncStatus(updated);
      if (snippetsOpen) {
        const refreshedSnippets = await externalMcp.clientConfig(false);
        setSnippets(refreshedSnippets);
      }
      setNotice("The public address is on. Give it to ChatGPT or Grok, with a one-time code.");
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleStopTunnel = async () => {
    setTunnelBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await externalMcp.tunnelStop();
      syncStatus(updated);
      if (snippetsOpen) {
        const refreshedSnippets = await externalMcp.clientConfig(false);
        setSnippets(refreshedSnippets);
      }
      setNotice("The public address is off.");
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleToggleSnippets = async () => {
    const nextOpen = !snippetsOpen;
    setSnippetsOpen(nextOpen);
    if (nextOpen) {
      try {
        const nextSnippets = await externalMcp.clientConfig(false);
        setSnippets(nextSnippets);
      } catch (e: unknown) {
        setError(formatError(e));
      }
    }
  };

  const handleCopyBearerToken = async () => {
    setBusy(true);
    setError(null);
    try {
      const withToken = await externalMcp.clientConfig(true);
      if (!withToken.bearerToken) {
        setError("Bearer token is unavailable.");
        return;
      }
      await copyWithFeedback("bearerToken", withToken.bearerToken, "the token");
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setBusy(false);
    }
  };

  const activePin =
    status?.activePin && status.activePin.expiresAt > nowSecs ? status.activePin : null;
  const effectiveUrl = status?.effectiveUrl ?? `http://127.0.0.1:${cfg?.port ?? DEFAULT_EXTERNAL_MCP_PORT}/mcp`;
  const isHttps = effectiveUrl.startsWith("https://");
  const isPublic = !!status?.tunnelRunning || !!cfg?.publicUrl || isHttps;

  return (
    <SettingsFold title="Let other apps use TerminalX" note={status?.running ? "On" : "Off · for ChatGPT, Cursor, Claude Desktop and others"} data-testid="external-mcp">
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <StateWord tone={status?.running ? "done" : "neutral"}>{status?.running ? `On at 127.0.0.1:${cfg?.port ?? DEFAULT_EXTERNAL_MCP_PORT}` : "Off"}</StateWord>
          {status?.tunnelRunning && <StateWord tone="done">Public address on</StateWord>}
          <span>{isPublic ? "Anyone who has the public address can try to connect while this is on." : "Only this computer can reach it, until it has a public address."} At the address, an app needs a one-time code from this window the first time, or the token.</span>
        </p>
        <Button size="xs" variant="ghost" busy={busy} disabled={tunnelBusy} onClick={() => void refresh()}><RefreshCw aria-hidden />Refresh</Button>
      </div>

      {(error || status?.lastError) && (
        <p role="alert" className="text-xs text-destructive">
          {error ?? status?.lastError}
        </p>
      )}
      {notice && (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}

      <div className={SETTINGS_CARD_CONTAINER_CLASS}>
        <RegisteredSetting
          setting="mcp.externalServer"
          control={
            <Switch
              checked={Boolean(cfg?.enabled)}
              disabled={!cfg || busy}
              onCheckedChange={handleToggleEnabled}
            />
          }
        />

        {cfg && (
          <>
            <RegisteredSetting
              setting="mcp.externalReadOnly"
              control={
                <Switch
                  checked={cfg.readOnly}
                  disabled={busy}
                  onCheckedChange={(readOnly) =>
                    void applySettings(
                      { ...cfg, readOnly },
                      readOnly
                        ? "Connected apps can only look now."
                        : "Connected apps can start sessions, send messages and change memory now.",
                    )
                  }
                />
              }
            />

            <RegisteredSetting
              setting="mcp.externalAllowMachines"
              control={
                <Switch
                  checked={cfg.allowPairedMachines}
                  disabled={busy}
                  onCheckedChange={(allowPairedMachines) =>
                    void applySettings(
                      { ...cfg, allowPairedMachines },
                      allowPairedMachines
                        ? "Apps that ask for it can work on your other computers."
                        : "Your other computers are out of reach.",
                    )
                  }
                />
              }
            />

            <RegisteredSetting
              setting="mcp.externalAllowCloud"
              control={
                <Switch
                  checked={cfg.allowCloud}
                  disabled={busy}
                  onCheckedChange={(allowCloud) =>
                    void applySettings(
                      { ...cfg, allowCloud },
                      allowCloud
                        ? "Apps that ask for it can work in your cloud VMs."
                        : "Your cloud VMs are out of reach.",
                    )
                  }
                />
              }
            />
          </>
        )}
      </div>

      {cfg && (
        <div className="flex flex-col gap-3">
          {/* Endpoint, Port & HTTPS Tunnel */}
          <div className="grid gap-3 sm:grid-cols-2">
            <RegisteredSetting setting="mcp.externalPort">
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">Port on this computer</span>
                <input
                  type="number"
                  min={1024}
                  max={65535}
                  value={portDraft}
                  disabled={busy}
                  onChange={(e) => setPortDraft(e.target.value)}
                  className={inputClass}
                />
                {portError && <span className="text-destructive">{portError}</span>}
              </label>
            </RegisteredSetting>

            <RegisteredSetting setting="mcp.externalPublicUrl">
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">Custom HTTPS public URL (optional)</span>
                <input
                  type="url"
                  placeholder="https://mcp.example.com"
                  value={publicUrlDraft}
                  disabled={busy || Boolean(status?.tunnelRunning)}
                  onChange={(e) => setPublicUrlDraft(e.target.value)}
                  className={inputClass}
                />
                {publicUrlError && <span className="text-destructive">{publicUrlError}</span>}
              </label>
            </RegisteredSetting>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {networkDirty && (
              <Button
                size="sm"
                disabled={busy || Boolean(portError || publicUrlError)}
                onClick={handleSaveNetwork}
              >
                Save
              </Button>
            )}
            {status?.tunnelRunning ? (
              <Button
                size="sm"
                variant="outline"
                disabled={tunnelBusy || busy}
                onClick={() => void handleStopTunnel()}
              >
                <Globe aria-hidden className="size-3.5" />
                {tunnelBusy ? "Turning off…" : "Turn off public address"}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={!status?.running || !status?.cloudflaredAvailable || tunnelBusy || busy}
                onClick={() => void handleStartTunnel()}
                title={
                  !status?.cloudflaredAvailable
                    ? "Install cloudflared first"
                    : !status?.running
                      ? "Turn it on first"
                      : "A temporary https:// address, through Cloudflare"
                }
              >
                <Globe aria-hidden className="size-3.5" />
                {tunnelBusy ? "Turning on…" : "Get a public address"}
              </Button>
            )}
            {status && !status.cloudflaredAvailable && (
              <span className="text-xs text-muted-foreground">
                Install <span className="font-mono text-foreground">cloudflared</span> to get a public address with one press, or enter your own above.
              </span>
            )}
          </div>

          {/* Effective MCP Endpoint + One-Time 6-Digit Consent PIN */}
          <div className="flex flex-col gap-2 rounded-xl border border-hairline p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">Address to give the app</p>
                <p className="truncate font-mono text-xs text-muted-foreground">{effectiveUrl}</p>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void copyWithFeedback("mcpUrl", effectiveUrl, "the address")}
              >
                {copiedKey === "mcpUrl" ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />}
                {copiedKey === "mcpUrl" ? "Copied" : "Copy address"}
              </Button>
            </div>
            {!isHttps && (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <ShieldAlert aria-hidden className="size-3.5 shrink-0 text-warning" />
                ChatGPT and Grok run elsewhere, so they need a public address.
              </p>
            )}

            <div className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-2.5">
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">One-time code</p>
                {activePin ? (
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <span
                      data-testid="external-mcp-consent-pin"
                      className="rounded bg-background px-2.5 py-1 font-mono text-base font-semibold tracking-widest text-foreground border border-hairline"
                    >
                      {formatPin(activePin.pin)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      Expires in {formatRemaining(activePin.expiresAt, nowSecs)} · {activePin.remainingAttempts} attempts left
                    </span>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    The app’s sign-in page asks for it, once.
                  </p>
                )}
              </div>
              <Button
                size="sm"
                disabled={busy}
                variant="outline"
                onClick={() => void handleGeneratePin()}
              >
                <Lock aria-hidden className="size-3.5" />
                {activePin ? "New code" : "Make a code"}
              </Button>
            </div>
          </div>

          {/* Static Bearer Token & Client Config Snippets */}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void handleCopyBearerToken()}
            >
              {copiedKey === "bearerToken" ? <Check aria-hidden className="size-3.5" /> : <KeyRound aria-hidden className="size-3.5" />}
              Copy token
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void handleRotateToken()}
            >
              <RefreshCw aria-hidden className="size-3.5" />
              New token
            </Button>
            <button
              type="button"
              onClick={() => void handleToggleSnippets()}
              className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <ChevronRight
                aria-hidden
                className={cn("size-3.5 transition-transform", snippetsOpen && "rotate-90")}
              />
              Settings to paste into an app
            </button>
          </div>

          {snippetsOpen && snippets && (
            <div className="grid gap-3 border-t border-hairline pt-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">Claude Desktop, Cursor, Muse</span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void copyWithFeedback("stdioJson", snippets.stdioJson, "Stdio config")}
                  >
                    <Copy aria-hidden className="size-3" />
                    Copy
                  </Button>
                </div>
                <pre className="max-h-40 overflow-auto rounded bg-background p-2 font-mono text-xs text-foreground border border-hairline">
                  {snippets.stdioJson}
                </pre>
              </div>
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">Cursor and apps elsewhere</span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void copyWithFeedback("httpJson", snippets.httpJson, "HTTP config")}
                  >
                    <Copy aria-hidden className="size-3" />
                    Copy
                  </Button>
                </div>
                <pre className="max-h-40 overflow-auto rounded bg-background p-2 font-mono text-xs text-foreground border border-hairline">
                  {snippets.httpJson}
                </pre>
              </div>
              <div className="flex flex-col gap-1.5 sm:col-span-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">Groq and the OpenAI API</span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void copyWithFeedback("responsesApiJson", snippets.responsesApiJson, "Groq / OpenAI API config")}
                  >
                    <Copy aria-hidden className="size-3" />
                    Copy
                  </Button>
                </div>
                <pre className="max-h-40 overflow-auto rounded bg-background p-2 font-mono text-xs text-foreground border border-hairline">
                  {snippets.responsesApiJson}
                </pre>
              </div>
            </div>
          )}

          {/* Authorized OAuth Clients */}
          <div className="flex flex-col gap-2 border-t border-hairline pt-3">
            <div className="flex items-center justify-between">
              <p className="text-xs font-medium text-foreground">
                Apps that can connect
              </p>
              {(status?.authorizedClients.length ?? 0) > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void handleRevokeAll()}
                >
                  <Trash2 aria-hidden className="size-3.5" />
                  Remove all
                </Button>
              )}
            </div>
            {(status?.authorizedClients.length ?? 0) === 0 ? (
              <p className="text-xs text-muted-foreground">
                None yet.
              </p>
            ) : (
              <div className="flex flex-col divide-y divide-hairline rounded-md border border-hairline">
                {status!.authorizedClients.map((client) => (
                  <div
                    key={client.clientId}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-foreground">{client.clientName}</p>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        {client.scopes.map((scope) => (
                          <span
                            key={scope}
                            className="rounded bg-veil-strong px-1.5 py-0.5 font-mono text-foreground"
                          >
                            {scope}
                          </span>
                        ))}
                        {client.lastUsedAt && (
                          <span>Last used {formatTimestamp(client.lastUsedAt)}</span>
                        )}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void handleRevokeClient(client.clientId, client.clientName)}
                    >
                      Remove
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Redacted Audit Log */}
          <div className="flex flex-col gap-2 border-t border-hairline pt-3">
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => setAuditOpen((open) => !open)}
                className="inline-flex items-center gap-1 text-xs font-medium text-foreground hover:text-accent"
              >
                <ChevronRight
                  aria-hidden
                  className={cn("size-3.5 transition-transform", auditOpen && "rotate-90")}
                />
                What they did
              </button>
              {auditOpen && (status?.recentAudit.length ?? 0) > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void handleClearAudit()}
                >
                  Clear log
                </Button>
              )}
            </div>
            {auditOpen && (
              (status?.recentAudit.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Nothing yet. Your messages, passwords and files are never written down here.
                </p>
              ) : (
                <div className="max-h-56 overflow-auto rounded-md border border-hairline">
                  <table className="w-full text-left text-xs" aria-label="External MCP audit log">
                    <thead className="border-b border-hairline bg-veil-raised text-muted-foreground">
                      <tr>
                        <th className="px-2.5 py-1.5 font-medium">Time</th>
                        <th className="px-2.5 py-1.5 font-medium">Client</th>
                        <th className="px-2.5 py-1.5 font-medium">Target</th>
                        <th className="px-2.5 py-1.5 font-medium">Outcome</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-hairline">
                      {status!.recentAudit.map((entry, idx) => (
                        <tr key={`${entry.timestamp}-${entry.target ?? idx}-${idx}`}>
                          <td className="whitespace-nowrap px-2.5 py-1.5 font-mono text-muted-foreground">
                            {formatTimestamp(entry.timestamp)}
                          </td>
                          <td className="px-2.5 py-1.5 text-foreground">
                            {entry.client}
                            <span className="ml-1 text-muted-foreground">({entry.authKind})</span>
                          </td>
                          <td className="px-2.5 py-1.5 font-mono text-foreground">
                            {entry.target}
                          </td>
                          <td className="px-2.5 py-1.5">
                            <span
                              className={cn(
                                "inline-flex rounded px-1.5 py-0.5 font-medium",
                                entry.allowed
                                  ? "bg-add/15 text-add"
                                  : "bg-destructive/15 text-destructive",
                              )}
                            >
                              {entry.allowed ? "Allowed" : "Denied"}
                            </span>
                            {entry.reason && (
                              <span className="ml-1.5 text-muted-foreground">{entry.reason}</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            )}
          </div>
        </div>
      )}
    </div>
    </SettingsFold>
  );
}
