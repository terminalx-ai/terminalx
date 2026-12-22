import { useCallback, useEffect, useState } from "react";
import { Check, ChevronRight, KeyRound, Network, Plus, RefreshCw, ShieldAlert, Trash2, Wifi } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { McpGatewayApprovalModal } from "@/components/mcp/McpGatewayApprovalModal";
import {
  hasMcpGatewayApprovalHost,
  openMcpGatewayApproval,
  subscribeMcpGatewayApprovalUpdates,
} from "@/components/mcp/McpGatewayApprovalHost";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import { secretStoreShort } from "@/lib/platform";
import { useSettingsFile } from "@/lib/settingsFile";
import {
  DEFAULT_MCP_GATEWAY_ENDPOINT_URL,
  DEFAULT_MCP_GATEWAY_SERVER_NAME,
  MCP_GATEWAY_MODE_OPTIONS,
  isLoopbackMcpGatewayStatus,
  isPendingMcpAdditionList,
  mcpGateway,
  validateGatewayEndpointUrl,
  validateGatewayProfileName,
  validateGatewayServerName,
  type LoopbackMcpGatewayStatus,
  type McpGatewayConfigView,
  type McpGatewayMode,
  type McpGatewayProfileOverride,
  type McpGatewaySettings as McpGatewaySettingsData,
  type McpGatewayTestResult,
  type PendingMcpAdditionView,
} from "@/lib/mcpGateway";
import { RegisteredSetting } from "./settingsRegistry";

const inputClass =
  "h-7 rounded-md border border-hairline bg-background px-2 text-xs text-foreground placeholder:text-faint outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60";
const selectClass =
  "h-7 rounded-md border border-hairline bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60";

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return String(err);
}

type OverrideEnabledChoice = "inherit" | "enabled" | "disabled";

function toChoice(enabled: boolean | undefined): OverrideEnabledChoice {
  if (enabled === true) return "enabled";
  if (enabled === false) return "disabled";
  return "inherit";
}

function fromChoice(choice: OverrideEnabledChoice): boolean | undefined {
  if (choice === "enabled") return true;
  if (choice === "disabled") return false;
  return undefined;
}

export function McpGatewaySettings() {
  const { revision } = useSettingsFile();
  const [view, setView] = useState<McpGatewayConfigView | null>(null);
  const [endpointDraft, setEndpointDraft] = useState(DEFAULT_MCP_GATEWAY_ENDPOINT_URL);
  const [serverNameDraft, setServerNameDraft] = useState(DEFAULT_MCP_GATEWAY_SERVER_NAME);
  const [defaultProfileDraft, setDefaultProfileDraft] = useState("");
  const [tokenProfile, setTokenProfile] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<McpGatewayTestResult | null>(null);

  const syncFromView = useCallback((next: McpGatewayConfigView) => {
    setView(next);
    setEndpointDraft(next.config.endpointUrl);
    setServerNameDraft(next.config.serverName);
    setDefaultProfileDraft(next.config.defaultProfile ?? "");
  }, []);

  useEffect(() => {
    let live = true;
    mcpGateway
      .getConfig()
      .then((loaded) => {
        if (live) {
          syncFromView(loaded);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (live) setError(formatError(e));
      });
    return () => {
      live = false;
    };
  }, [revision, syncFromView]);

  const config = view?.config ?? null;

  const saveConfig = async (next: McpGatewaySettingsData, successMessage?: string) => {
    const nameErr = validateGatewayServerName(next.serverName);
    if (nameErr) {
      setError(nameErr);
      return;
    }
    const urlErr = validateGatewayEndpointUrl(next.endpointUrl, next.mode);
    if (urlErr) {
      setError(urlErr);
      return;
    }
    const profErr = next.defaultProfile ? validateGatewayProfileName(next.defaultProfile) : null;
    if (profErr) {
      setError(profErr);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await mcpGateway.saveConfig(next);
      syncFromView(updated);
      if (successMessage) setNotice(successMessage);
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEnabled = (enabled: boolean) => {
    if (!config) return;
    void saveConfig({
      ...config,
      enabled,
      endpointUrl: endpointDraft.trim() || config.endpointUrl,
      serverName: serverNameDraft.trim() || config.serverName,
      defaultProfile: defaultProfileDraft.trim() || null,
    });
  };

  const handleModeChange = (mode: McpGatewayMode) => {
    if (!config) return;
    let nextUrl = endpointDraft.trim() || config.endpointUrl;
    if (mode !== "local" && nextUrl === DEFAULT_MCP_GATEWAY_ENDPOINT_URL) {
      nextUrl = "https://";
      setEndpointDraft(nextUrl);
      setView((cur) => (cur ? { ...cur, config: { ...cur.config, mode, endpointUrl: nextUrl } } : cur));
      setError("Enter an https:// endpoint URL, then save.");
      return;
    }
    if (mode === "local" && nextUrl === "https://") {
      nextUrl = DEFAULT_MCP_GATEWAY_ENDPOINT_URL;
      setEndpointDraft(nextUrl);
    }
    void saveConfig({
      ...config,
      mode,
      endpointUrl: nextUrl,
      serverName: serverNameDraft.trim() || config.serverName,
      defaultProfile: defaultProfileDraft.trim() || null,
    });
  };

  const handleSaveEndpointAndAlias = () => {
    if (!config) return;
    void saveConfig(
      {
        ...config,
        endpointUrl: endpointDraft.trim(),
        serverName: serverNameDraft.trim(),
        defaultProfile: defaultProfileDraft.trim() || null,
      },
      "Saved MCP Gateway settings.",
    );
  };

  const handleSaveToken = async () => {
    const trimmedToken = tokenInput.trim();
    if (!trimmedToken) {
      setError("Enter a bearer token to save.");
      return;
    }
    const targetProfile = tokenProfile.trim() || null;
    if (targetProfile) {
      const profErr = validateGatewayProfileName(targetProfile);
      if (profErr) {
        setError(profErr);
        return;
      }
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await mcpGateway.setToken(trimmedToken, targetProfile);
      syncFromView(updated);
      setTokenInput("");
      setNotice(
        targetProfile
          ? `Saved token for profile “${targetProfile}” in ${secretStoreShort}.`
          : `Saved default gateway token in ${secretStoreShort}.`,
      );
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleClearToken = async (profile?: string | null) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await mcpGateway.clearToken(profile ?? null);
      syncFromView(updated);
      setNotice(
        profile
          ? `Removed token for profile “${profile}” from ${secretStoreShort}.`
          : `Removed default gateway token from ${secretStoreShort}.`,
      );
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleTestConnection = async () => {
    if (!config) return;
    setTesting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await mcpGateway.testConnection({
        endpointUrl: endpointDraft.trim() || config.endpointUrl,
        mode: config.mode,
        profile: defaultProfileDraft.trim() || config.defaultProfile || null,
      });
      setTestResult(res);
    } catch (e: unknown) {
      setError(formatError(e));
    } finally {
      setTesting(false);
    }
  };

  const updateProjectOverrides = (nextMap: Record<string, McpGatewayProfileOverride>) => {
    if (!config) return;
    void saveConfig({ ...config, projectProfiles: nextMap }, "Updated project gateway overrides.");
  };

  const updateAccountOverrides = (nextMap: Record<string, McpGatewayProfileOverride>) => {
    if (!config) return;
    void saveConfig({ ...config, accountProfiles: nextMap }, "Updated account gateway overrides.");
  };

  const dirty =
    config !== null &&
    (endpointDraft.trim() !== config.endpointUrl ||
      serverNameDraft.trim() !== config.serverName ||
      defaultProfileDraft.trim() !== (config.defaultProfile ?? ""));

  const endpointError = config ? validateGatewayEndpointUrl(endpointDraft, config.mode) : null;
  const serverNameError = validateGatewayServerName(serverNameDraft);
  const defaultProfileError = validateGatewayProfileName(defaultProfileDraft);
  const hasOverrides =
    config !== null &&
    (Object.keys(config.projectProfiles).length > 0 ||
      Object.keys(config.accountProfiles).length > 0);
  const autoExpanded = Boolean(config && (config.enabled || hasOverrides));
  const expanded = autoExpanded || detailsOpen;
  const selectedProfileKey = tokenProfile.trim();
  const selectedTokenSaved = selectedProfileKey
    ? Boolean(view?.profileTokens[selectedProfileKey])
    : Boolean(view?.hasDefaultToken);

  return (
    <div className="flex flex-col gap-4">
      <SharedLoopbackGatewayCard />
      <section aria-label="Executor MCP Gateway" className="flex flex-col gap-3 rounded-lg border border-hairline p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">Executor MCP Gateway</h3>
            <span
              className={cn(
                "inline-flex items-center rounded-full px-2 py-0.5 text-2xs font-medium",
                config?.enabled
                  ? "bg-add/15 text-add"
                  : "bg-veil-strong text-muted-foreground",
              )}
            >
              {config?.enabled ? "Enabled" : "Off"}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Opt-in external MCP gateway (such as <span className="font-mono">executor.sh</span>) injected additively alongside TerminalX’s built-in tools.
          </p>
        </div>
        {expanded && (
          <div className="flex items-center gap-2">
            {dirty && (
              <Button
                size="sm"
                disabled={busy || Boolean(endpointError || serverNameError || defaultProfileError)}
                onClick={handleSaveEndpointAndAlias}
              >
                Save changes
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={!config || testing || busy}
              onClick={() => void handleTestConnection()}
            >
              {testing ? <ProcessingMark size="icon" tone="current" decorative /> : <Wifi aria-hidden />}
              {testing ? "Testing…" : "Test connection"}
            </Button>
          </div>
        )}
      </div>

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      {testResult && (
        <div
          role="status"
          className={cn(
            "flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-xs",
            testResult.status === "connected"
              ? "border-add/30 bg-add/10 text-foreground"
              : testResult.status === "needs_auth"
                ? "border-warning/30 bg-warning/10 text-foreground"
                : "border-destructive/30 bg-destructive/10 text-destructive",
          )}
        >
          <span className="flex items-center gap-2">
            {testResult.status === "connected" ? (
              <Check aria-hidden className="size-3.5 shrink-0 text-add" />
            ) : (
              <ShieldAlert
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0",
                  testResult.status === "needs_auth" && "text-warning",
                )}
              />
            )}
            <span>{testResult.detail}</span>
          </span>
          <span className="shrink-0 tabular-nums text-muted-foreground">{testResult.latencyMs} ms</span>
        </div>
      )}

      {config === null ? (
        <p className="text-xs text-muted-foreground">Loading MCP Gateway settings…</p>
      ) : (
        <div className="flex flex-col divide-y divide-hairline">
          <RegisteredSetting
            setting="mcp.gatewayEnabled"
            control={
              <Switch
                aria-label="Enable Executor MCP Gateway"
                checked={config.enabled}
                disabled={busy}
                onCheckedChange={handleToggleEnabled}
              />
            }
          />
          <details
            className="group/gateway"
            open={expanded}
            onToggle={(e) => setDetailsOpen(e.currentTarget.open)}
          >
            <summary
              className={cn(
                "flex cursor-pointer list-none items-center gap-1.5 rounded py-2 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-details-marker]:hidden",
                autoExpanded && "hidden",
              )}
            >
              <ChevronRight
                aria-hidden
                className="size-3.5 shrink-0 transition-transform group-open/gateway:rotate-90"
              />
              <span>{expanded ? "Hide configuration" : "Configure…"}</span>
            </summary>
            <div className="flex flex-col divide-y divide-hairline">
              <RegisteredSetting
                setting="mcp.gatewayMode"
                control={
                  <Segmented
                    aria-label="Gateway mode"
                    value={config.mode}
                    options={MCP_GATEWAY_MODE_OPTIONS.map((opt) => ({
                      value: opt.value,
                      label: opt.label,
                    }))}
                    onChange={(val) => handleModeChange(val as McpGatewayMode)}
                  />
                }
              />
          <RegisteredSetting
            setting="mcp.gatewayEndpointUrl"
            control={
              <div className="flex flex-col items-end gap-1">
                <input
                  type="url"
                  aria-label="Gateway endpoint URL"
                  placeholder={config.mode === "local" ? DEFAULT_MCP_GATEWAY_ENDPOINT_URL : "https://executor.example.com/mcp"}
                  value={endpointDraft}
                  disabled={busy}
                  onChange={(e) => setEndpointDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !endpointError) handleSaveEndpointAndAlias();
                  }}
                  className={cn(inputClass, "w-72 font-mono")}
                />
                {endpointError && <span className="text-2xs text-destructive">{endpointError}</span>}
              </div>
            }
          />
          <RegisteredSetting
            setting="mcp.gatewayServerName"
            control={
              <div className="flex flex-col items-end gap-1">
                <input
                  type="text"
                  aria-label="Gateway server name"
                  placeholder={DEFAULT_MCP_GATEWAY_SERVER_NAME}
                  value={serverNameDraft}
                  disabled={busy}
                  onChange={(e) => setServerNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !serverNameError) handleSaveEndpointAndAlias();
                  }}
                  className={cn(inputClass, "w-48 font-mono")}
                />
                {serverNameError && <span className="text-2xs text-destructive">{serverNameError}</span>}
              </div>
            }
          />
          <RegisteredSetting
            setting="mcp.gatewayDefaultProfile"
            control={
              <div className="flex flex-col items-end gap-1">
                <input
                  type="text"
                  aria-label="Default gateway profile"
                  placeholder="Optional profile name"
                  value={defaultProfileDraft}
                  disabled={busy}
                  onChange={(e) => setDefaultProfileDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !defaultProfileError) handleSaveEndpointAndAlias();
                  }}
                  className={cn(inputClass, "w-48")}
                />
                {defaultProfileError && <span className="text-2xs text-destructive">{defaultProfileError}</span>}
              </div>
            }
          />

          <div className="py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <KeyRound aria-hidden className="size-3.5 text-muted-foreground" />
                  <span>Authentication token</span>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Stored strictly in {secretStoreShort}, never in <span className="font-mono">settings.json</span>. Leave profile empty for the default token.
                </p>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span className="text-muted-foreground">
                  Default token: {view?.hasDefaultToken ? "Saved" : "Not set"}
                </span>
                {view?.hasDefaultToken && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void handleClearToken(null)}
                  >
                    Clear default
                  </Button>
                )}
              </div>
            </div>

            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <input
                type="text"
                aria-label="Token profile"
                placeholder="Profile (optional, default)"
                value={tokenProfile}
                disabled={busy}
                onChange={(e) => setTokenProfile(e.target.value)}
                className={cn(inputClass, "w-44")}
              />
              <input
                type="password"
                aria-label="Gateway bearer token"
                placeholder={selectedTokenSaved ? "Saved · paste to replace" : "Paste bearer token"}
                value={tokenInput}
                disabled={busy}
                onChange={(e) => setTokenInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && tokenInput.trim()) void handleSaveToken();
                }}
                className={cn(inputClass, "min-w-[14rem] flex-1 font-mono")}
              />
              <Button size="sm" disabled={busy || !tokenInput.trim()} onClick={() => void handleSaveToken()}>
                Save token
              </Button>
            </div>

            {view && Object.keys(view.profileTokens).length > 0 && (
              <ul className="mt-2 flex flex-wrap gap-2">
                {Object.entries(view.profileTokens).map(([profileName, saved]) => (
                  <li
                    key={profileName}
                    className="inline-flex items-center gap-1.5 rounded-md border border-hairline px-2 py-1 text-2xs"
                  >
                    <span className="font-mono">{profileName}</span>
                    <span className={saved ? "text-add" : "text-muted-foreground"}>
                      {saved ? "Token saved" : "Inherits default"}
                    </span>
                    {saved && (
                      <button
                        type="button"
                        aria-label={`Clear token for ${profileName}`}
                        disabled={busy}
                        onClick={() => void handleClearToken(profileName)}
                        className="rounded p-0.5 text-muted-foreground outline-none hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <Trash2 aria-hidden className="size-3" />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <RegisteredSetting setting="mcp.gatewayProjectProfiles">
            <OverrideEditor
              title="Project overrides"
              description="Opt specific projects in or out of the MCP Gateway, or assign a project-specific profile or endpoint."
              keyLabel="Project path"
              keyPlaceholder="/path/to/repo"
              mode={config.mode}
              entries={config.projectProfiles}
              busy={busy}
              onChange={updateProjectOverrides}
            />
          </RegisteredSetting>

          <RegisteredSetting setting="mcp.gatewayAccountProfiles">
            <OverrideEditor
              title="Account overrides"
              description="Override gateway enablement, profile, or endpoint for a specific agent account (takes precedence over project and global defaults)."
              keyLabel="Account"
              keyPlaceholder="work"
              mode={config.mode}
              entries={config.accountProfiles}
              busy={busy}
              onChange={updateAccountOverrides}
            />
          </RegisteredSetting>
            </div>
          </details>
        </div>
      )}
      </section>
    </div>
  );
}

function formatTransportKind(kind: string): string {
  const normalized = kind.trim().toLowerCase();
  if (normalized === "stdio") return "stdio (1 proc)";
  if (normalized === "sse") return "SSE";
  if (normalized === "http") return "Streamable HTTP";
  return kind || "MCP";
}

function SharedLoopbackGatewayCard() {
  const [loadState, setLoadState] = useState<"loading" | "ready" | "unavailable">("loading");
  const [loopback, setLoopback] = useState<LoopbackMcpGatewayStatus | null>(null);
  const [pendingAdditions, setPendingAdditions] = useState<PendingMcpAdditionView[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [localReviewProposal, setLocalReviewProposal] = useState<PendingMcpAdditionView | null>(null);

  const loadLoopback = useCallback(async (isManual = false) => {
    if (isManual) setRefreshing(true);
    try {
      const [statusRes, pendingRes] = await Promise.allSettled([
        mcpGateway.loopbackStatus(),
        mcpGateway.listPendingAdditions(),
      ]);
      const validStatus =
        statusRes.status === "fulfilled" && isLoopbackMcpGatewayStatus(statusRes.value)
          ? statusRes.value
          : null;
      const validPending =
        pendingRes.status === "fulfilled" && isPendingMcpAdditionList(pendingRes.value)
          ? pendingRes.value.filter((item) => item.status === "pending")
          : [];

      if (validStatus) {
        setLoopback(validStatus);
        setPendingAdditions(validPending);
        setLoadState("ready");
      } else {
        setLoopback(null);
        setPendingAdditions(validPending);
        setLoadState("unavailable");
      }
    } finally {
      if (isManual) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      const [statusRes, pendingRes] = await Promise.allSettled([
        mcpGateway.loopbackStatus(),
        mcpGateway.listPendingAdditions(),
      ]);
      if (!live) return;
      const validStatus =
        statusRes.status === "fulfilled" && isLoopbackMcpGatewayStatus(statusRes.value)
          ? statusRes.value
          : null;
      const validPending =
        pendingRes.status === "fulfilled" && isPendingMcpAdditionList(pendingRes.value)
          ? pendingRes.value.filter((item) => item.status === "pending")
          : [];

      if (validStatus) {
        setLoopback(validStatus);
        setPendingAdditions(validPending);
        setLoadState("ready");
      } else {
        setLoopback(null);
        setPendingAdditions(validPending);
        setLoadState("unavailable");
      }
    })();

    const unsubscribe = subscribeMcpGatewayApprovalUpdates(() => {
      if (live) void loadLoopback(false);
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }, [loadLoopback]);

  const loopbackHostLabel =
    loopback?.boundPort != null ? `127.0.0.1:${loopback.boundPort}` : "127.0.0.1";

  const handleReview = (addition: PendingMcpAdditionView) => {
    if (hasMcpGatewayApprovalHost()) {
      openMcpGatewayApproval(addition, loopbackHostLabel);
      return;
    }
    setLocalReviewProposal(addition);
  };

  const sharedServerCount = loopback
    ? Math.max(loopback.poolStats.registeredServers, loopback.upstreams.length)
    : 0;
  const activeSessionCount = loopback ? loopback.activeTokens : 0;

  return (
    <section
      aria-label="Shared Loopback MCP Gateway"
      className="flex flex-col gap-3 rounded-card border border-hairline bg-card p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <div
            className={cn(
              "mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg border border-hairline",
              loopback?.running ? "bg-add/15 text-add" : "bg-veil-raised text-muted-foreground",
            )}
          >
            <Network aria-hidden className="size-4" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                Shared Loopback MCP Gateway
              </h3>
              <span
                data-testid="loopback-gateway-state"
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-3xs font-medium",
                  loadState === "ready" && loopback?.running
                    ? "bg-add/15 text-add"
                    : "bg-veil-strong text-muted-foreground",
                )}
              >
                {loadState === "loading"
                  ? "Checking…"
                  : loadState === "unavailable"
                    ? "Unavailable"
                    : loopback?.running
                      ? "Running"
                      : "Standby"}
              </span>
              {loadState === "ready" && (
                <span
                  data-testid="loopback-gateway-address"
                  className="inline-flex items-center rounded-full border border-hairline bg-veil-raised px-2 py-0.5 font-mono text-3xs text-secondary-foreground"
                >
                  {loopbackHostLabel}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {loadState === "loading" && "Checking local loopback MCP gateway status…"}
              {loadState === "unavailable" &&
                "Loopback MCP gateway status is available in the TerminalX desktop runtime."}
              {loadState === "ready" && loopback && (
                <>
                  {sharedServerCount} shared {sharedServerCount === 1 ? "server" : "servers"} ·{" "}
                  {activeSessionCount} active {activeSessionCount === 1 ? "session" : "sessions"} ·
                  0 duplicate processes
                </>
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-veil-card px-2.5 py-1 text-3xs font-medium text-secondary-foreground">
            <KeyRound aria-hidden className="size-3 text-info" />
            <span>Centralized OAuth PKCE</span>
          </span>
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={refreshing}
            aria-label="Refresh loopback gateway status"
            onClick={() => void loadLoopback(true)}
          >
            {refreshing ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw aria-hidden />}
          </Button>
        </div>
      </div>

      {loadState === "ready" && loopback && (
        <>
          <div className="grid grid-cols-3 gap-2 rounded-lg border border-hairline bg-surface-subtle p-3">
            <div>
              <div
                data-testid="loopback-shared-upstreams-count"
                className="font-mono text-sm font-semibold tabular-nums text-foreground"
              >
                {sharedServerCount}
              </div>
              <div className="text-3xs text-faint">Shared Upstreams</div>
            </div>
            <div>
              <div
                data-testid="loopback-active-sessions-count"
                className="font-mono text-sm font-semibold tabular-nums text-foreground"
              >
                {activeSessionCount}
              </div>
              <div className="text-3xs text-faint">Active Sessions</div>
            </div>
            <div>
              <div className="font-mono text-sm font-semibold tabular-nums text-info">
                PKCE
              </div>
              <div className="text-3xs text-faint">OAuth Broker</div>
            </div>
          </div>

          {pendingAdditions.length > 0 && (
            <div
              data-testid="loopback-pending-additions"
              className="flex flex-col gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3"
            >
              <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                <ShieldAlert aria-hidden className="size-3.5 shrink-0 text-warning" />
                <span>
                  {pendingAdditions.length} pending MCP{" "}
                  {pendingAdditions.length === 1 ? "addition" : "additions"} awaiting approval
                </span>
              </div>
              <ul className="flex flex-col gap-1.5">
                {pendingAdditions.map((addition) => (
                  <li
                    key={addition.approvalId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline bg-card px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <span className="font-mono font-medium text-foreground">
                        {addition.name}
                      </span>
                      <span className="rounded border border-hairline bg-veil-raised px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                        {formatTransportKind(addition.transportKind)}
                      </span>
                      <span className="min-w-0 truncate font-mono text-2xs text-faint">
                        {addition.target}
                      </span>
                    </div>
                    <Button
                      size="xs"
                      variant="accent"
                      onClick={() => handleReview(addition)}
                    >
                      Review
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {loopback.upstreams.length > 0 ? (
            <div className="overflow-hidden rounded-lg border border-hairline">
              <div className="flex items-center justify-between border-b border-hairline bg-veil-card px-3 py-2 text-3xs font-semibold uppercase tracking-wider text-faint">
                <span>Pooled Upstream MCP Servers</span>
                <span>Transport · Attached Sessions</span>
              </div>
              <ul className="divide-y divide-hairline text-xs">
                {loopback.upstreams.map((upstream) => (
                  <li
                    key={upstream.serverId}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        aria-hidden
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          upstream.transportKind === "stdio" && !upstream.stdioRunning
                            ? "bg-faint"
                            : "bg-add",
                        )}
                      />
                      <span className="truncate font-mono font-medium text-foreground">
                        {upstream.name}
                      </span>
                    </div>
                    <div className="flex items-center gap-2.5 text-2xs text-muted-foreground">
                      <span className="rounded border border-hairline bg-veil-raised px-2 py-0.5 font-mono">
                        {formatTransportKind(upstream.transportKind)}
                      </span>
                      <span className="font-mono tabular-nums text-faint">
                        {upstream.refcount} {upstream.refcount === 1 ? "session" : "sessions"}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="rounded-lg border border-dashed border-hairline px-3.5 py-2.5 text-xs text-muted-foreground">
              No shared upstream MCP servers are active yet. Servers pool automatically here as agent sessions connect.
            </p>
          )}
        </>
      )}

      {localReviewProposal && (
        <McpGatewayApprovalModal
          open
          proposal={localReviewProposal}
          gatewayHostLabel={loopbackHostLabel}
          pendingCount={pendingAdditions.length}
          onResolved={() => {
            setLocalReviewProposal(null);
            void loadLoopback(false);
          }}
        />
      )}
    </section>
  );
}

function OverrideEditor({
  title,
  description,
  keyLabel,
  keyPlaceholder,
  mode,
  entries,
  busy,
  onChange,
}: {
  title: string;
  description: string;
  keyLabel: string;
  keyPlaceholder: string;
  mode: McpGatewayMode;
  entries: Record<string, McpGatewayProfileOverride>;
  busy: boolean;
  onChange: (next: Record<string, McpGatewayProfileOverride>) => void;
}) {
  const [newKey, setNewKey] = useState("");
  const [newChoice, setNewChoice] = useState<OverrideEnabledChoice>("enabled");
  const [newProfile, setNewProfile] = useState("");
  const [newEndpoint, setNewEndpoint] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  const handleAdd = () => {
    const key = newKey.trim();
    if (!key) {
      setLocalError(`Enter a ${keyLabel.toLowerCase()}.`);
      return;
    }
    const profErr = newProfile.trim() ? validateGatewayProfileName(newProfile.trim()) : null;
    if (profErr) {
      setLocalError(profErr);
      return;
    }
    const urlErr = newEndpoint.trim() ? validateGatewayEndpointUrl(newEndpoint.trim(), mode) : null;
    if (urlErr) {
      setLocalError(urlErr);
      return;
    }
    const entry: McpGatewayProfileOverride = {};
    const enabled = fromChoice(newChoice);
    if (enabled !== undefined) entry.enabled = enabled;
    if (newProfile.trim()) entry.profile = newProfile.trim();
    if (newEndpoint.trim()) entry.endpointUrl = newEndpoint.trim();
    if (Object.keys(entry).length === 0) {
      setLocalError("Set an enablement override, profile, or endpoint URL.");
      return;
    }
    setLocalError(null);
    onChange({ ...entries, [key]: entry });
    setNewKey("");
    setNewProfile("");
    setNewEndpoint("");
  };

  const handleRemove = (key: string) => {
    const next = { ...entries };
    delete next[key];
    onChange(next);
  };

  const rows = Object.entries(entries);
  return (
    <div className="py-3">
      <div className="text-xs font-medium text-foreground">{title}</div>
      <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      {rows.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1.5">
          {rows.map(([key, override]) => (
            <li
              key={key}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline px-2.5 py-1.5 text-xs"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="truncate font-mono font-medium">{key}</span>
                <span className="rounded bg-veil-strong px-1.5 py-0.5 text-2xs text-muted-foreground">
                  {toChoice(override.enabled)}
                </span>
                {override.profile && (
                  <span className="text-2xs text-muted-foreground">
                    profile: <span className="font-mono text-foreground">{override.profile}</span>
                  </span>
                )}
                {override.endpointUrl && (
                  <span className="truncate font-mono text-2xs text-muted-foreground">
                    {override.endpointUrl}
                  </span>
                )}
              </div>
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={busy}
                aria-label={`Remove ${title.toLowerCase()} for ${key}`}
                onClick={() => handleRemove(key)}
              >
                <Trash2 aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          type="text"
          aria-label={`${title} ${keyLabel}`}
          placeholder={keyPlaceholder}
          value={newKey}
          disabled={busy}
          onChange={(e) => setNewKey(e.target.value)}
          className={cn(inputClass, "min-w-[10rem] flex-1 font-mono")}
        />
        <select
          aria-label={`${title} enablement`}
          value={newChoice}
          disabled={busy}
          onChange={(e) => setNewChoice(e.target.value as OverrideEnabledChoice)}
          className={selectClass}
        >
          <option value="enabled">Enable</option>
          <option value="disabled">Disable</option>
          <option value="inherit">Inherit</option>
        </select>
        <input
          type="text"
          aria-label={`${title} profile`}
          placeholder="Profile (optional)"
          value={newProfile}
          disabled={busy}
          onChange={(e) => setNewProfile(e.target.value)}
          className={cn(inputClass, "w-36")}
        />
        <input
          type="url"
          aria-label={`${title} endpoint`}
          placeholder="Endpoint override (optional)"
          value={newEndpoint}
          disabled={busy}
          onChange={(e) => setNewEndpoint(e.target.value)}
          className={cn(inputClass, "w-52 font-mono")}
        />
        <Button size="sm" variant="outline" disabled={busy} onClick={handleAdd}>
          <Plus aria-hidden />
          Add
        </Button>
      </div>
      {localError && <p className="mt-1 text-2xs text-destructive">{localError}</p>}
    </div>
  );
}
