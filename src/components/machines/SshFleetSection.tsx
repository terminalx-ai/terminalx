import { useCallback, useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CloudUpload,
  Copy,
  Link2,
  LoaderCircle,
  RefreshCw,
  Rocket,
  Server,
  SquareTerminal,
  Unplug,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { errorMessage, sshTunnels, type SshTunnelStatus } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import {
  deployRemoteServe,
  useSshHostDiscovery,
  type DeployRemoteServeRequest,
  type DeployRemoteServeResult,
  type DeployStatus,
  type DiscoveredSshHost,
} from "@/lib/sshFleet";
import { INSTALL_COMMAND } from "./HeadlessServerTab";
import { soft } from "./machineText";
import { OpenSshHostDialog } from "./OpenSshHostDialog";

const AUTO_RESOLVE_VERSION = "latest";

let cachedVersion: Promise<string> | null = null;
function readAppVersion(): Promise<string> {
  return (cachedVersion ??= getVersion()
    .then((value) => (typeof value === "string" && /^[A-Za-z0-9._-]+$/.test(value) ? value : AUTO_RESOLVE_VERSION))
    .catch(() => AUTO_RESOLVE_VERSION));
}

/** Normalize a launcher identifier to match `ssh_fleet::deploy::validate_safe_token`. */
export function sanitizeLauncherId(machineId: string | null | undefined): string {
  const cleaned = (machineId ?? "").replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  return cleaned ? `desktop-${cleaned}`.slice(0, 128) : "desktop-local";
}

/** Build the 1-click `deployRemoteServe` payload for a discovered SSH host. */
export function buildDeployRequest(
  host: DiscoveredSshHost,
  options: { version: string; launcherId: string; downloadUrlTemplate?: string },
): DeployRemoteServeRequest {
  return {
    target: host.alias,
    sshPort: host.port,
    identityFile: host.identityFiles[0] ?? null,
    version: options.version,
    launcherId: options.launcherId,
    ownershipMode: "auto",
    delivery: {
      strategy: "downloadWithUploadFallback",
      // Leave empty so the Rust backend resolves the newest compatible `runtime-v*` release automatically.
      downloadUrlTemplate: options.downloadUrlTemplate?.trim() ?? "",
    },
  };
}

type HostDeployState =
  | { phase: "deploying"; detail?: string }
  | { phase: "done"; result: DeployRemoteServeResult; tunnel: SshTunnelStatus | null; tunnelError?: string | null }
  | { phase: "failed"; message: string };

const STATUS_LABELS: Record<DeployStatus, string> = {
  ready: "Ready",
  adopted: "Adopted",
  needUpload: "Upload needed",
  planned: "Planned",
  error: "Error",
};

function hostEndpointLine(host: DiscoveredSshHost): string {
  const endpoint = host.user ? `${host.user}@${host.hostName}` : host.hostName;
  const parts = [endpoint, `port ${host.port}`];
  if (host.proxyJump) parts.push(`via ${host.proxyJump}`);
  return parts.join(" · ");
}

function resultSummaryParts(result: DeployRemoteServeResult): string[] {
  const parts: string[] = [];
  if (result.platform?.targetTriple) parts.push(result.platform.targetTriple);
  if (result.remoteVersion) parts.push(`v${result.remoteVersion}`);
  if (result.remotePort) parts.push(`port ${result.remotePort}`);
  if (result.remotePid != null) parts.push(`pid ${result.remotePid}`);
  return parts;
}

/**
 * Settings → Machines: SSH Config Hosts (`~/.ssh/config`) auto-discovery and
 * 1-click `terminalx-serve` deployment panel (PRO-608).
 */
export function SshFleetSection({ machineId }: { machineId?: string | null }) {
  const { hosts, loading, error, refresh } = useSshHostDiscovery();
  const [deployStates, setDeployStates] = useState<Record<string, HostDeployState>>({});
  const [tunnels, setTunnels] = useState<SshTunnelStatus[]>([]);
  const [sshDialogOpen, setSshDialogOpen] = useState(false);

  const refreshTunnels = useCallback(async () => {
    try {
      const listed = await sshTunnels.list();
      setTunnels(listed.filter((t) => t.alive));
    } catch {
      // Ignore if tunnel management command is unavailable in non-Tauri contexts.
    }
  }, []);

  useEffect(() => {
    void refreshTunnels();
  }, [refreshTunnels]);

  const upsertTunnel = useCallback((tunnel: SshTunnelStatus) => {
    setTunnels((prev) => [...prev.filter((item) => item.tunnelId !== tunnel.tunnelId && item.target !== tunnel.target), tunnel]);
  }, []);

  const removeTunnel = useCallback((tunnelId: string) => {
    setTunnels((prev) => prev.filter((item) => item.tunnelId !== tunnelId));
    setDeployStates((prev) => {
      let changed = false;
      const next: Record<string, HostDeployState> = {};
      for (const [alias, state] of Object.entries(prev)) {
        if (state.phase === "done" && state.tunnel?.tunnelId === tunnelId) {
          changed = true;
          next[alias] = { ...state, tunnel: null };
        } else {
          next[alias] = state;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const stopTunnel = async (tunnelId: string) => {
    try {
      await sshTunnels.stop(tunnelId);
      removeTunnel(tunnelId);
    } catch (err) {
      const message = errorMessage(err);
      setDeployStates((prev) => {
        const next: Record<string, HostDeployState> = { ...prev };
        for (const [alias, state] of Object.entries(prev)) {
          if (state.phase === "done" && state.tunnel?.tunnelId === tunnelId) {
            next[alias] = { ...state, tunnelError: message };
          }
        }
        return next;
      });
    }
  };

  const openTunnelForHost = async (host: DiscoveredSshHost, result: DeployRemoteServeResult) => {
    setDeployStates((prev) => ({
      ...prev,
      [host.alias]: { phase: "deploying", detail: `Opening SSH tunnel to ${host.alias}…` },
    }));
    try {
      const tunnel = await sshTunnels.start({
        target: host.alias,
        sshPort: host.port,
        identityFile: host.identityFiles[0] ?? null,
        remotePort: result.remotePort,
        localPort: result.localTunnelPort ?? null,
      });
      upsertTunnel(tunnel);
      const connectedResult: DeployRemoteServeResult = {
        ...result,
        localTunnelPort: result.localTunnelPort ?? tunnel.localPort,
        healthOk: result.healthOk || tunnel.health.ok,
      };
      setDeployStates((prev) => ({
        ...prev,
        [host.alias]: { phase: "done", result: connectedResult, tunnel, tunnelError: null },
      }));
    } catch (err) {
      setDeployStates((prev) => ({
        ...prev,
        [host.alias]: { phase: "done", result, tunnel: null, tunnelError: errorMessage(err) },
      }));
    }
  };

  const deployHost = async (host: DiscoveredSshHost) => {
    setDeployStates((prev) => ({ ...prev, [host.alias]: { phase: "deploying" } }));
    try {
      const version = await readAppVersion();
      const request = buildDeployRequest(host, {
        version,
        launcherId: sanitizeLauncherId(machineId),
      });
      const result = await deployRemoteServe(request);
      if (result.status === "ready" || result.status === "adopted") {
        await openTunnelForHost(host, result);
        return;
      }
      setDeployStates((prev) => ({
        ...prev,
        [host.alias]: { phase: "done", result, tunnel: null, tunnelError: null },
      }));
    } catch (err) {
      setDeployStates((prev) => ({
        ...prev,
        [host.alias]: { phase: "failed", message: errorMessage(err) },
      }));
    }
  };

  const hostAliases = new Set(hosts.map((host) => host.alias));
  const adHocTunnels = tunnels.filter((tunnel) => !hostAliases.has(tunnel.target));

  return (
    <section className="mt-6" aria-labelledby="ssh-fleet-hosts-heading" data-testid="ssh-fleet-section">
      <div className="flex items-end gap-3">
        <div className="min-w-0 flex-1">
          <h3 id="ssh-fleet-hosts-heading" className="text-sm font-semibold">
            SSH Config Hosts{" "}
            <span className="font-mono text-xs font-normal text-muted-foreground">(~/.ssh/config)</span>
          </h3>
          <p className={cn(soft, "mt-0.5")}>
            Auto-discovered from your local SSH config. Deploy <span className="font-mono text-xs">terminalx-serve</span> in one click over SSH.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
            onClick={() => setSshDialogOpen(true)}
          >
            <SquareTerminal /> Open SSH Host
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="shrink-0"
            aria-label="Refresh SSH config hosts"
            disabled={loading}
            onClick={() => {
              void refresh();
              void refreshTunnels();
            }}
          >
            {loading ? <LoaderCircle className="animate-spin" /> : <RefreshCw />} Refresh
          </Button>
        </div>
      </div>

      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}

      {loading && hosts.length === 0 && !error && (
        <p className="mt-2.5 text-xs text-faint">Scanning ~/.ssh/config…</p>
      )}

      {!loading && hosts.length === 0 && !error && (
        <p className="mt-2.5 text-xs text-faint" data-testid="ssh-fleet-empty">
          No SSH hosts found in ~/.ssh/config.
        </p>
      )}

      {hosts.length > 0 && (
        <ul className="mt-2.5 grid grid-cols-1 gap-2" aria-label="SSH config hosts">
          {hosts.map((host) => {
            const state = deployStates[host.alias];
            const activeTunnel =
              (state?.phase === "done" ? state.tunnel : null) ??
              tunnels.find((tunnel) => tunnel.target === host.alias) ??
              null;
            const deploying = state?.phase === "deploying";
            return (
              <li
                key={host.alias}
                className="rounded-lg border border-hairline px-3 py-2.5"
                data-testid="ssh-fleet-host"
                data-host={host.alias}
              >
                <div className="flex items-center gap-3">
                  <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted">
                    <Server className="size-[15px] text-muted-foreground" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-medium text-foreground">{host.alias}</div>
                    <div className="truncate font-mono text-xs text-faint">{hostEndpointLine(host)}</div>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="shrink-0 whitespace-nowrap"
                    aria-label={`Deploy terminalx-serve to ${host.alias}`}
                    disabled={deploying}
                    onClick={() => void deployHost(host)}
                  >
                    {deploying ? <LoaderCircle className="animate-spin" /> : <Rocket />}
                    {deploying ? "Deploying…" : "Deploy terminalx-serve"}
                  </Button>
                </div>

                {state ? (
                  <DeployStatusLine
                    host={host.alias}
                    state={state}
                    tunnel={activeTunnel}
                    onRetry={() => void deployHost(host)}
                    onRetryTunnel={
                      state.phase === "done"
                        ? () => void openTunnelForHost(host, state.result)
                        : undefined
                    }
                    onDisconnectTunnel={(tunnelId) => void stopTunnel(tunnelId)}
                  />
                ) : (
                  activeTunnel && (
                    <TunnelStatusRow
                      tunnel={activeTunnel}
                      className="mt-2 pl-11"
                      onDisconnect={() => void stopTunnel(activeTunnel.tunnelId)}
                    />
                  )
                )}
              </li>
            );
          })}
        </ul>
      )}
      {adHocTunnels.length > 0 && (
        <div className="mt-3" data-testid="ssh-active-tunnels">
          <div className="mb-1.5 text-xs font-medium text-muted-foreground">Active SSH Connections</div>
          <ul className="grid grid-cols-1 gap-2" aria-label="Active SSH connections">
            {adHocTunnels.map((tunnel) => (
              <li
                key={tunnel.tunnelId}
                data-testid="ssh-active-tunnel"
                data-target={tunnel.target}
                className="rounded-lg border border-hairline px-3 py-2.5"
              >
                <div className="flex items-center gap-3">
                  <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted">
                    <Link2 className="size-[15px] text-add" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-medium text-foreground">{tunnel.target}</div>
                    <div className="truncate font-mono text-xs text-faint">
                      127.0.0.1:{tunnel.localPort} → :{tunnel.remotePort}
                      {tunnel.health.ok ? ` · Healthy (${tunnel.health.latencyMs}ms)` : " · Tunnel active"}
                      {tunnel.health.version ? ` · v${tunnel.health.version}` : ""}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="shrink-0"
                    aria-label={`Disconnect ${tunnel.target}`}
                    onClick={() => void stopTunnel(tunnel.tunnelId)}
                  >
                    <Unplug /> Disconnect
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <OpenSshHostDialog
        open={sshDialogOpen}
        onOpenChange={setSshDialogOpen}
        machineId={machineId}
        onConnected={(_result, _payload, tunnel) => {
          if (tunnel) upsertTunnel(tunnel);
        }}
        onTunnelStopped={removeTunnel}
      />
    </section>
  );
}

function needUploadDetail(message: string | null | undefined): string {
  const trimmed = message?.trim();
  if (!trimmed || trimmed === "download_failed") {
    return "Automatic download failed or the host cannot reach GitHub Releases. Install terminalx-serve on the host, then retry.";
  }
  return `${trimmed} Install terminalx-serve on the host, then retry.`;
}

function TunnelStatusRow({
  tunnel,
  className,
  onDisconnect,
}: {
  tunnel: SshTunnelStatus;
  className?: string;
  onDisconnect: () => void;
}) {
  return (
    <div
      data-testid="ssh-tunnel-status"
      className={cn("flex flex-wrap items-center gap-2 text-xs text-foreground", className)}
    >
      <Link2 className="size-3.5 shrink-0 text-add" aria-hidden />
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
        127.0.0.1:{tunnel.localPort} → :{tunnel.remotePort}
        {tunnel.health.ok ? ` · Healthy (${tunnel.health.latencyMs}ms)` : " · Tunnel active"}
        {" · "}
        {tunnel.endpoint}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={onDisconnect}
        aria-label={`Disconnect ${tunnel.target}`}
        className="h-6 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
      >
        <Unplug className="size-3" /> Disconnect
      </Button>
    </div>
  );
}

function DeployStatusLine({
  host,
  state,
  tunnel,
  onRetry,
  onRetryTunnel,
  onDisconnectTunnel,
}: {
  host: string;
  state: HostDeployState;
  tunnel: SshTunnelStatus | null;
  onRetry: () => void;
  onRetryTunnel?: () => void;
  onDisconnectTunnel?: (tunnelId: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  useEffect(() => () => void (copyTimer.current != null && window.clearTimeout(copyTimer.current)), []);

  const copyInstallCommand = async () => {
    try {
      await copyText(INSTALL_COMMAND);
    } catch {
      return;
    }
    setCopied(true);
    if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
  };

  if (state.phase === "deploying") {
    return (
      <div
        role="status"
        data-testid="ssh-deploy-status"
        data-deploy-status="deploying"
        className="mt-2 flex items-center gap-1.5 pl-11 text-xs text-muted-foreground"
      >
        <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden />
        <span>{state.detail ?? `Connecting to ${host} and staging terminalx-serve…`}</span>
      </div>
    );
  }

  if (state.phase === "failed") {
    return (
      <div
        role="alert"
        data-testid="ssh-deploy-status"
        data-deploy-status="error"
        className="mt-2 flex items-start gap-1.5 pl-11 text-xs text-destructive"
      >
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0">
          <span className="font-medium">Error</span>: {state.message}
        </span>
      </div>
    );
  }

  const { result, tunnelError } = state;
  const status = result.status;
  const isOk = status === "ready" || status === "adopted";
  const isWarning = status === "needUpload";
  const isError = status === "error";
  const details = resultSummaryParts(result);

  if (isWarning) {
    return (
      <div
        role="status"
        data-testid="ssh-deploy-status"
        data-deploy-status="needUpload"
        className="mt-2 grid gap-1.5 pl-11 text-xs"
      >
        <div className="flex items-start gap-1.5 text-warning">
          <CloudUpload className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1">
            <span className="font-medium">{STATUS_LABELS.needUpload}</span>
            <p className="mt-0.5 text-muted-foreground">{needUploadDetail(result.message)}</p>
          </div>
        </div>
        <div className="flex items-center gap-1.5 rounded-md border border-hairline bg-well px-2.5 py-1.5 font-mono text-xs text-foreground">
          <code className="min-w-0 flex-1 truncate" title={INSTALL_COMMAND}>{INSTALL_COMMAND}</code>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => void copyInstallCommand()}
            aria-label={copied ? "Install command copied" : "Copy install command"}
            className="h-6 shrink-0 gap-1 px-2 text-xs"
          >
            {copied ? <Check className="size-3 text-add" /> : <Copy className="size-3" />}
            {copied ? "Copied" : "Copy"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={onRetry}
            className="h-6 shrink-0 gap-1 px-2 text-xs"
          >
            <RefreshCw className="size-3" /> Retry
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      role={isError || tunnelError ? "alert" : "status"}
      data-testid="ssh-deploy-status"
      data-deploy-status={status}
      className="mt-2 grid gap-1 pl-11 text-xs"
    >
      <div
        className={cn(
          "flex items-center gap-1.5",
          isOk && !tunnelError ? "text-add" : isError || tunnelError ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {isOk && !tunnelError && <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />}
        {(isError || Boolean(tunnelError)) && <AlertTriangle className="size-3.5 shrink-0" aria-hidden />}
        <span className="font-medium">{STATUS_LABELS[status]}</span>
        {result.message && <span className="min-w-0 truncate text-foreground">· {result.message}</span>}
      </div>
      {details.length > 0 && (
        <div className="truncate font-mono text-xs text-muted-foreground">{details.join(" · ")}</div>
      )}
      {tunnel && onDisconnectTunnel && (
        <TunnelStatusRow
          tunnel={tunnel}
          onDisconnect={() => onDisconnectTunnel(tunnel.tunnelId)}
        />
      )}
      {tunnelError && (
        <div className="flex items-center gap-2 text-xs text-destructive">
          <span className="min-w-0 flex-1 break-words">SSH tunnel failed: {tunnelError}</span>
          {onRetryTunnel && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onRetryTunnel}
              className="h-6 shrink-0 gap-1 px-2 text-xs"
            >
              <RefreshCw className="size-3" /> Retry tunnel
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
