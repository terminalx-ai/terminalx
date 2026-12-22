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
  ShieldCheck,
  Trash2,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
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
import { RegisteredSetting } from "./settingsRegistry";

const inputClass =
  "h-7 rounded-md border border-hairline bg-background px-2 text-xs text-foreground placeholder:text-faint outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60";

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
      setNotice(`Copied ${label} to clipboard.`);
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
      enabled ? "External MCP server started on loopback." : "External MCP server stopped.",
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
      "Saved External MCP network settings.",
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
      setNotice("Generated a new one-time 6-digit Consent PIN (valid for 5 minutes).");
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
      setNotice("Rotated static Bearer token. Previous static tokens are immediately invalid.");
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
      setNotice(`Revoked OAuth access for “${clientName}”.`);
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
      setNotice("Revoked all authorized external OAuth clients.");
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
      setNotice("HTTPS quick tunnel is active. Use the HTTPS MCP URL + a Consent PIN to connect ChatGPT or Grok.");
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
      setNotice("Stopped HTTPS tunnel.");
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
      await copyWithFeedback("bearerToken", withToken.bearerToken, "static Bearer token");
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

  return (
    <section
      aria-label="External MCP Server"
      className="flex flex-col gap-3 rounded-lg border border-hairline p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">External MCP Server</h3>
            <span
              className={cn(
                "inline-flex items-center rounded-full px-2 py-0.5 text-2xs font-medium",
                status?.running
                  ? "bg-add/15 text-add"
                  : "bg-veil-strong text-muted-foreground",
              )}
            >
              {status?.running ? `Running · 127.0.0.1:${cfg?.port ?? DEFAULT_EXTERNAL_MCP_PORT}` : "Off"}
            </span>
            {status?.tunnelRunning && (
              <span className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-2 py-0.5 text-2xs font-medium text-accent">
                <Globe aria-hidden className="size-3" />
                HTTPS Tunnel
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Expose TerminalX over Streamable HTTP + OAuth 2.1 so ChatGPT, Grok, Groq API, Muse, Cursor, or Claude Desktop can connect safely.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || tunnelBusy}
          onClick={() => void refresh()}
        >
          {busy ? <ProcessingMark size={14} tone="current" decorative /> : <RefreshCw aria-hidden className="size-3.5" />}
          Refresh
        </Button>
      </div>

      <div className="flex items-start gap-2 rounded-md border border-hairline bg-veil-raised px-3 py-2 text-xs text-muted-foreground">
        <ShieldCheck aria-hidden className="mt-0.5 size-3.5 shrink-0 text-add" />
        <span>
          Binds strictly to loopback (<span className="font-mono text-foreground">127.0.0.1</span>). Remote OAuth clients cannot authorize without a one-time 6-digit Consent PIN from this window. Paired machines and Cloud workspaces stay blocked unless you opt in below.
        </span>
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

      <div className="flex flex-col divide-y divide-hairline">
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
                        ? "Switched External MCP to read-only mode."
                        : "Allowed write tools (sessions, prompts, memory) for authorized external MCP clients.",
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
                        ? "Enabled cross-machine access for clients holding the mcp:machines scope."
                        : "Blocked paired remote machine access from External MCP.",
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
                        ? "Enabled Cloud workspace access for clients holding the mcp:cloud scope."
                        : "Blocked Cloud workspace access from External MCP.",
                    )
                  }
                />
              }
            />
          </>
        )}
      </div>

      {cfg && (
        <div className="flex flex-col gap-3 border-t border-hairline pt-3">
          {/* Endpoint, Port & HTTPS Tunnel */}
          <div className="grid gap-3 sm:grid-cols-2">
            <RegisteredSetting setting="mcp.externalPort">
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">Loopback port</span>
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
                Save network settings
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
                {tunnelBusy ? "Stopping tunnel…" : "Stop HTTPS Tunnel"}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={!status?.running || !status?.cloudflaredAvailable || tunnelBusy || busy}
                onClick={() => void handleStartTunnel()}
                title={
                  !status?.cloudflaredAvailable
                    ? "Install cloudflared (brew install cloudflared) to start a quick HTTPS tunnel"
                    : !status?.running
                      ? "Enable the External MCP Server first"
                      : "Start a temporary Cloudflare HTTPS tunnel to 127.0.0.1"
                }
              >
                <Globe aria-hidden className="size-3.5" />
                {tunnelBusy ? "Starting HTTPS Tunnel…" : "Start HTTPS Tunnel (cloudflared)"}
              </Button>
            )}
            {status && !status.cloudflaredAvailable && (
              <span className="text-xs text-muted-foreground">
                Install <span className="font-mono text-foreground">cloudflared</span> for one-click HTTPS tunneling, or enter a custom HTTPS public URL.
              </span>
            )}
          </div>

          {/* Effective MCP Endpoint + One-Time 6-Digit Consent PIN */}
          <div className="flex flex-col gap-2 rounded-md border border-hairline bg-veil-raised p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">MCP Server URL</p>
                <p className="truncate font-mono text-xs text-muted-foreground">{effectiveUrl}</p>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void copyWithFeedback("mcpUrl", effectiveUrl, "MCP URL")}
              >
                {copiedKey === "mcpUrl" ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />}
                {copiedKey === "mcpUrl" ? "Copied" : "Copy URL"}
              </Button>
            </div>
            {!isHttps && (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <ShieldAlert aria-hidden className="size-3.5 shrink-0 text-warning" />
                Cloud web agents (ChatGPT, Grok) require an <span className="font-mono text-foreground">https://</span> URL — start the HTTPS Tunnel or set a custom HTTPS Public URL.
              </p>
            )}

            <div className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-2.5">
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">OAuth 2.1 Local Consent PIN</p>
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
                    Generate a single-use 6-digit PIN before approving ChatGPT or Grok on the OAuth consent page.
                  </p>
                )}
              </div>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => void handleGeneratePin()}
              >
                <Lock aria-hidden className="size-3.5" />
                {activePin ? "Regenerate PIN" : "Generate Consent PIN"}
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
              Copy Bearer Token
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void handleRotateToken()}
            >
              <RefreshCw aria-hidden className="size-3.5" />
              Rotate Bearer Token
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
              Client configs (Claude, Cursor, Groq)
            </button>
          </div>

          {snippetsOpen && snippets && (
            <div className="grid gap-3 rounded-md border border-hairline bg-veil-raised p-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">Local Stdio (Claude Desktop / Cursor / Muse)</span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void copyWithFeedback("stdioJson", snippets.stdioJson, "Stdio config")}
                  >
                    <Copy aria-hidden className="size-3" />
                    Copy
                  </Button>
                </div>
                <pre className="max-h-40 overflow-auto rounded bg-background p-2 font-mono text-2xs text-foreground border border-hairline">
                  {snippets.stdioJson}
                </pre>
              </div>
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">Streamable HTTP (Cursor / Remote Clients)</span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void copyWithFeedback("httpJson", snippets.httpJson, "HTTP config")}
                  >
                    <Copy aria-hidden className="size-3" />
                    Copy
                  </Button>
                </div>
                <pre className="max-h-40 overflow-auto rounded bg-background p-2 font-mono text-2xs text-foreground border border-hairline">
                  {snippets.httpJson}
                </pre>
              </div>
              <div className="flex flex-col gap-1.5 sm:col-span-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">Groq / OpenAI Responses API (MCP Tool)</span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void copyWithFeedback("responsesApiJson", snippets.responsesApiJson, "Groq / OpenAI API config")}
                  >
                    <Copy aria-hidden className="size-3" />
                    Copy
                  </Button>
                </div>
                <pre className="max-h-40 overflow-auto rounded bg-background p-2 font-mono text-2xs text-foreground border border-hairline">
                  {snippets.responsesApiJson}
                </pre>
              </div>
            </div>
          )}

          {/* Authorized OAuth Clients */}
          <div className="flex flex-col gap-2 border-t border-hairline pt-3">
            <div className="flex items-center justify-between">
              <p className="text-xs font-medium text-foreground">
                Authorized OAuth Clients ({status?.authorizedClients.length ?? 0})
              </p>
              {(status?.authorizedClients.length ?? 0) > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void handleRevokeAll()}
                >
                  <Trash2 aria-hidden className="size-3.5" />
                  Revoke All
                </Button>
              )}
            </div>
            {(status?.authorizedClients.length ?? 0) === 0 ? (
              <p className="text-xs text-muted-foreground">
                No external OAuth clients are authorized yet.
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
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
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
                      Revoke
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
                Recent External MCP Activity ({status?.recentAudit.length ?? 0})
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
                  No tool or resource calls recorded yet. Prompts, credentials, and file contents are never logged.
                </p>
              ) : (
                <div className="max-h-56 overflow-auto rounded-md border border-hairline">
                  <table className="w-full text-left text-2xs" aria-label="External MCP audit log">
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
    </section>
  );
}
