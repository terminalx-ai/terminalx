import { useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { AlertTriangle, CheckCircle2, CloudUpload, LoaderCircle, RefreshCw, Rocket, Server, SquareTerminal } from "@/icons";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { REPO_URL } from "@/lib/repo";
import {
  deployRemoteServe,
  useSshHostDiscovery,
  type DeployRemoteServeRequest,
  type DeployRemoteServeResult,
  type DeployStatus,
  type DiscoveredSshHost,
} from "@/lib/sshFleet";
import { soft } from "./machineText";
import { OpenSshHostDialog } from "./OpenSshHostDialog";

const FALLBACK_APP_VERSION = "0.2.45";

export const DEFAULT_SERVE_DOWNLOAD_TEMPLATE = `${REPO_URL}/releases/download/v{version}/terminalx-serve-{target}`;

let cachedVersion: Promise<string> | null = null;
function readAppVersion(): Promise<string> {
  return (cachedVersion ??= getVersion()
    .then((value) => (typeof value === "string" && /^[A-Za-z0-9._-]+$/.test(value) ? value : FALLBACK_APP_VERSION))
    .catch(() => FALLBACK_APP_VERSION));
}

/** Normalize a launcher identifier to match `ssh_fleet::deploy::validate_safe_token`. */
export function sanitizeLauncherId(machineId: string | null | undefined): string {
  const cleaned = (machineId ?? "").replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  return cleaned ? `desktop-${cleaned}`.slice(0, 128) : "desktop-local";
}

/** Build the 1-click `deployRemoteServe` payload for a discovered SSH host. */
export function buildDeployRequest(
  host: DiscoveredSshHost,
  options: { version: string; launcherId: string },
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
      downloadUrlTemplate: DEFAULT_SERVE_DOWNLOAD_TEMPLATE,
    },
  };
}

type HostDeployState =
  | { phase: "deploying" }
  | { phase: "done"; result: DeployRemoteServeResult }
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
  const [sshDialogOpen, setSshDialogOpen] = useState(false);

  const deployHost = async (host: DiscoveredSshHost) => {
    setDeployStates((prev) => ({ ...prev, [host.alias]: { phase: "deploying" } }));
    try {
      const version = await readAppVersion();
      const request = buildDeployRequest(host, {
        version,
        launcherId: sanitizeLauncherId(machineId),
      });
      const result = await deployRemoteServe(request);
      setDeployStates((prev) => ({ ...prev, [host.alias]: { phase: "done", result } }));
    } catch (err) {
      setDeployStates((prev) => ({
        ...prev,
        [host.alias]: { phase: "failed", message: errorMessage(err) },
      }));
    }
  };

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
            onClick={() => void refresh()}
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

                {state && <DeployStatusLine host={host.alias} state={state} />}
              </li>
            );
          })}
        </ul>
      )}
      <OpenSshHostDialog open={sshDialogOpen} onOpenChange={setSshDialogOpen} machineId={machineId} />
    </section>
  );
}

function DeployStatusLine({ host, state }: { host: string; state: HostDeployState }) {
  if (state.phase === "deploying") {
    return (
      <div
        role="status"
        data-testid="ssh-deploy-status"
        data-deploy-status="deploying"
        className="mt-2 flex items-center gap-1.5 pl-11 text-xs text-muted-foreground"
      >
        <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden />
        <span>Connecting to {host} and staging terminalx-serve…</span>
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

  const { result } = state;
  const status = result.status;
  const isOk = status === "ready" || status === "adopted";
  const isWarning = status === "needUpload";
  const isError = status === "error";
  const details = resultSummaryParts(result);

  return (
    <div
      role={isError ? "alert" : "status"}
      data-testid="ssh-deploy-status"
      data-deploy-status={status}
      className="mt-2 grid gap-0.5 pl-11 text-xs"
    >
      <div
        className={cn(
          "flex items-center gap-1.5",
          isOk ? "text-add" : isWarning ? "text-warning" : isError ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {isOk && <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />}
        {isWarning && <CloudUpload className="size-3.5 shrink-0" aria-hidden />}
        {isError && <AlertTriangle className="size-3.5 shrink-0" aria-hidden />}
        <span className="font-medium">{STATUS_LABELS[status]}</span>
        {result.message && <span className="min-w-0 truncate text-foreground">· {result.message}</span>}
      </div>
      {details.length > 0 && (
        <div className="truncate font-mono text-xs text-muted-foreground">{details.join(" · ")}</div>
      )}
    </div>
  );
}
