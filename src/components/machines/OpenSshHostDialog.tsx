import { useEffect, useRef, useState, type FormEvent } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CloudUpload,
  Copy,
  Key,
  Link2,
  LoaderCircle,
  RefreshCw,
  SquareTerminal,
  Unplug,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { errorMessage, sshTunnels, type SshTunnelStatus, type StartSshTunnelRequest } from "@/lib/api";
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

const AUTO_RESOLVE_VERSION = "latest";

let cachedVersion: Promise<string> | null = null;
function readAppVersion(): Promise<string> {
  return (cachedVersion ??= getVersion()
    .then((value) => (typeof value === "string" && /^[A-Za-z0-9._-]+$/.test(value) ? value : AUTO_RESOLVE_VERSION))
    .catch(() => AUTO_RESOLVE_VERSION));
}

function sanitizeLauncherId(machineId: string | null | undefined): string {
  const cleaned = (machineId ?? "").replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  return cleaned ? `desktop-${cleaned}`.slice(0, 128) : "desktop-local";
}

/** Format a filesystem path with `~/` when under the user's home directory, or the default label. */
export function shortSshConfigPath(path: string | null | undefined): string {
  const trimmed = path?.trim();
  if (!trimmed) return "~/.ssh/config (default)";
  const home = trimmed.match(/^\/Users\/[^/]+|^\/home\/[^/]+/)?.[0];
  return home ? `~${trimmed.slice(home.length)}` : trimmed;
}

export interface ParsedSshTarget {
  user: string | null;
  host: string;
  port: number | null;
  /** `[user@]host` target string suitable for OpenSSH / `deployRemoteServe`. */
  target: string;
}

/**
 * Parse a `[user@]host[:port]` (or `ssh://[user@]host[:port]`) destination into
 * its OpenSSH target and optional explicit port. Returns `null` when empty or invalid.
 */
export function parseSshHostTarget(raw: string): ParsedSshTarget | null {
  let value = raw.trim();
  if (!value) return null;
  if (value.toLowerCase().startsWith("ssh://")) {
    value = value.slice("ssh://".length).replace(/\/+$/, "");
  }
  if (!value || /\s/.test(value)) return null;

  let user: string | null = null;
  const atIndex = value.lastIndexOf("@");
  if (atIndex >= 0) {
    const rawUser = value.slice(0, atIndex);
    value = value.slice(atIndex + 1);
    if (!rawUser || rawUser.startsWith("-")) return null;
    user = rawUser;
  }

  let host = value;
  let port: number | null = null;

  if (host.startsWith("[")) {
    const closeBracket = host.indexOf("]");
    if (closeBracket <= 1) return null;
    const innerHost = host.slice(1, closeBracket);
    const tail = host.slice(closeBracket + 1);
    if (tail) {
      if (!tail.startsWith(":")) return null;
      const parsedPort = Number(tail.slice(1));
      if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) return null;
      port = parsedPort;
    }
    host = innerHost;
  } else {
    const firstColon = host.indexOf(":");
    const lastColon = host.lastIndexOf(":");
    if (firstColon >= 0 && firstColon === lastColon) {
      const hostPart = host.slice(0, lastColon);
      const portPart = host.slice(lastColon + 1);
      if (!hostPart || !/^\d+$/.test(portPart)) return null;
      const parsedPort = Number(portPart);
      if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) return null;
      host = hostPart;
      port = parsedPort;
    }
  }

  if (!host || host.startsWith("-")) return null;
  return {
    user,
    host,
    port,
    target: user ? `${user}@${host}` : host,
  };
}

export interface SshHostConnectPayload {
  rawInput: string;
  target: string;
  sshPort: number | null;
  identityFile: string | null;
  configPath: string | null;
  discoveredHost: DiscoveredSshHost | null;
}

export interface OpenSshHostDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  machineId?: string | null;
  initialConfigPath?: string | null;
  /** Optional custom connection handler; defaults to deploying/connecting `terminalx-serve` over SSH. */
  onConnect?: (payload: SshHostConnectPayload) => Promise<DeployRemoteServeResult | void> | void;
  /** Invoked when the default `deployRemoteServe` connection succeeds (`ready` or `adopted`) and opens its tunnel. */
  onConnected?: (
    result: DeployRemoteServeResult,
    payload: SshHostConnectPayload,
    tunnel?: SshTunnelStatus | null,
  ) => void;
  /** Invoked when the user disconnects an active SSH tunnel from inside the dialog. */
  onTunnelStopped?: (tunnelId: string) => void;
}

type ConnectState =
  | { phase: "idle" }
  | { phase: "connecting"; label: string; detail?: string }
  | {
      phase: "done";
      result: DeployRemoteServeResult | null;
      tunnel: SshTunnelStatus | null;
      tunnelError?: string | null;
      label: string;
    }
  | { phase: "failed"; message: string };

const STATUS_LABELS: Record<DeployStatus, string> = {
  ready: "Connected",
  adopted: "Adopted",
  needUpload: "Upload needed",
  planned: "Planned",
  error: "Error",
};

export function buildConnectRequest(
  payload: SshHostConnectPayload,
  options: { version: string; launcherId: string; downloadUrlTemplate?: string },
): DeployRemoteServeRequest {
  return {
    target: payload.target,
    sshPort: payload.sshPort,
    identityFile: payload.identityFile,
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

export function buildTunnelRequest(
  payload: Pick<SshHostConnectPayload, "target" | "sshPort" | "identityFile">,
  result: Pick<DeployRemoteServeResult, "remotePort" | "localTunnelPort">,
): StartSshTunnelRequest {
  return {
    target: payload.target,
    sshPort: payload.sshPort,
    identityFile: payload.identityFile,
    remotePort: result.remotePort,
    localPort: result.localTunnelPort ?? null,
  };
}

function folderOf(path: string | null | undefined): string | undefined {
  if (!path) return undefined;
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : undefined;
}

/**
 * Clean modal for connecting to an SSH host by `[user@]host[:port]` or picking
 * a configured host from `~/.ssh/config` (or a chosen SSH config file).
 */
export function OpenSshHostDialog({
  open,
  onOpenChange,
  machineId,
  initialConfigPath = null,
  onConnect,
  onConnected,
  onTunnelStopped,
}: OpenSshHostDialogProps) {
  if (!open) return null;
  return (
    <OpenSshHostModal
      onClose={() => onOpenChange(false)}
      machineId={machineId}
      initialConfigPath={initialConfigPath}
      onConnect={onConnect}
      onConnected={onConnected}
      onTunnelStopped={onTunnelStopped}
    />
  );
}

function OpenSshHostModal({
  onClose,
  machineId,
  initialConfigPath,
  onConnect,
  onConnected,
  onTunnelStopped,
}: {
  onClose: () => void;
  machineId?: string | null;
  initialConfigPath: string | null;
  onConnect?: OpenSshHostDialogProps["onConnect"];
  onConnected?: OpenSshHostDialogProps["onConnected"];
  onTunnelStopped?: OpenSshHostDialogProps["onTunnelStopped"];
}) {
  const [input, setInput] = useState("");
  const [identityFile, setIdentityFile] = useState("");
  const [identityFileEdited, setIdentityFileEdited] = useState(false);
  const [configPath, setConfigPath] = useState<string | null>(initialConfigPath);
  const [selectedAlias, setSelectedAlias] = useState<string | null>(null);
  const [connectState, setConnectState] = useState<ConnectState>({ phase: "idle" });
  const [lastPayload, setLastPayload] = useState<SshHostConnectPayload | null>(null);
  const [filePickerError, setFilePickerError] = useState<string | null>(null);

  const { hosts, loading, error } = useSshHostDiscovery({ configPath });

  useEffect(() => {
    setConfigPath(initialConfigPath);
  }, [initialConfigPath]);

  const trimmedInput = input.trim();
  const connecting = connectState.phase === "connecting";

  const chooseConfigFile = async () => {
    setFilePickerError(null);
    try {
      const picked = await openFileDialog({
        multiple: false,
        directory: false,
        title: "Choose SSH config file",
        defaultPath: folderOf(configPath),
      });
      if (typeof picked === "string" && picked.trim()) {
        setConfigPath(picked.trim());
        setSelectedAlias(null);
        setConnectState({ phase: "idle" });
      }
    } catch (err) {
      setFilePickerError(errorMessage(err));
    }
  };

  const chooseIdentityFile = async () => {
    setFilePickerError(null);
    try {
      const picked = await openFileDialog({
        multiple: false,
        directory: false,
        title: "Choose SSH identity file",
        defaultPath: folderOf(identityFile) ?? folderOf(configPath),
      });
      if (typeof picked === "string" && picked.trim()) {
        setIdentityFile(picked.trim());
        setIdentityFileEdited(true);
        if (connectState.phase === "failed") setConnectState({ phase: "idle" });
      }
    } catch (err) {
      setFilePickerError(errorMessage(err));
    }
  };

  const resetDefaultConfig = () => {
    setConfigPath(null);
    setSelectedAlias(null);
    setFilePickerError(null);
    setConnectState({ phase: "idle" });
  };

  const openTunnelForResult = async (
    payload: SshHostConnectPayload,
    result: DeployRemoteServeResult,
  ) => {
    setConnectState({
      phase: "connecting",
      label: payload.rawInput,
      detail: `Opening SSH tunnel to ${payload.rawInput}…`,
    });
    try {
      const tunnel = await sshTunnels.start(buildTunnelRequest(payload, result));
      const connectedResult: DeployRemoteServeResult = {
        ...result,
        localTunnelPort: result.localTunnelPort ?? tunnel.localPort,
        healthOk: result.healthOk || tunnel.health.ok,
      };
      setConnectState({
        phase: "done",
        result: connectedResult,
        tunnel,
        tunnelError: null,
        label: payload.rawInput,
      });
      onConnected?.(connectedResult, payload, tunnel);
    } catch (err) {
      setConnectState({
        phase: "done",
        result,
        tunnel: null,
        tunnelError: errorMessage(err),
        label: payload.rawInput,
      });
    }
  };

  const stopActiveTunnel = async (tunnelId: string) => {
    try {
      await sshTunnels.stop(tunnelId);
      onTunnelStopped?.(tunnelId);
      setConnectState((prev) =>
        prev.phase === "done" && prev.tunnel?.tunnelId === tunnelId
          ? { ...prev, tunnel: null }
          : prev,
      );
    } catch (err) {
      setConnectState((prev) =>
        prev.phase === "done"
          ? { ...prev, tunnelError: errorMessage(err) }
          : { phase: "failed", message: errorMessage(err) },
      );
    }
  };

  const connectPayload = async (payload: SshHostConnectPayload) => {
    setLastPayload(payload);
    setConnectState({ phase: "connecting", label: payload.rawInput });
    try {
      if (onConnect) {
        const result = await onConnect(payload);
        setConnectState({
          phase: "done",
          result: result ?? null,
          tunnel: null,
          tunnelError: null,
          label: payload.rawInput,
        });
        if (result && (result.status === "ready" || result.status === "adopted")) {
          onConnected?.(result, payload, null);
        }
        return;
      }
      const version = await readAppVersion();
      const request = buildConnectRequest(payload, {
        version,
        launcherId: sanitizeLauncherId(machineId),
      });
      const result = await deployRemoteServe(request);
      if (result.status === "ready" || result.status === "adopted") {
        await openTunnelForResult(payload, result);
        return;
      }
      setConnectState({
        phase: "done",
        result,
        tunnel: null,
        tunnelError: null,
        label: payload.rawInput,
      });
    } catch (err) {
      setConnectState({ phase: "failed", message: errorMessage(err) });
    }
  };

  const payloadForDiscoveredHost = (
    host: DiscoveredSshHost,
    identityOverride?: string | null,
  ): SshHostConnectPayload => {
    // When using a custom SSH config file, resolve hostName/user/port directly so OpenSSH
    // does not depend on ~/.ssh/config knowing the custom alias.
    const resolvedTarget = configPath
      ? (host.user ? `${host.user}@${host.hostName}` : host.hostName)
      : host.alias;
    const resolvedIdentity = identityOverride !== undefined ? identityOverride : (host.identityFiles[0] ?? null);
    return {
      rawInput: host.alias,
      target: resolvedTarget,
      sshPort: host.port,
      identityFile: resolvedIdentity,
      configPath,
      discoveredHost: host,
    };
  };

  const handleSelectHost = async (host: DiscoveredSshHost) => {
    const hostKey = host.identityFiles[0] ?? "";
    setInput(host.alias);
    setSelectedAlias(host.alias);
    setIdentityFile(hostKey);
    setIdentityFileEdited(false);
    await connectPayload(payloadForDiscoveredHost(host, hostKey || null));
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!trimmedInput || connecting) return;

    const trimmedIdentityFile = identityFile.trim() || null;
    const matchedHost = hosts.find((host) => host.alias === trimmedInput) ?? null;
    if (matchedHost) {
      setSelectedAlias(matchedHost.alias);
      const effectiveIdentity = identityFileEdited
        ? trimmedIdentityFile
        : (trimmedIdentityFile ?? matchedHost.identityFiles[0] ?? null);
      if (effectiveIdentity && !identityFile) {
        setIdentityFile(effectiveIdentity);
      }
      await connectPayload(payloadForDiscoveredHost(matchedHost, effectiveIdentity));
      return;
    }

    const parsed = parseSshHostTarget(trimmedInput);
    if (!parsed) {
      setConnectState({
        phase: "failed",
        message: "Enter a valid host in [user@]host[:port] format.",
      });
      return;
    }

    setSelectedAlias(null);
    await connectPayload({
      rawInput: trimmedInput,
      target: parsed.target,
      sshPort: parsed.port,
      identityFile: trimmedIdentityFile,
      configPath,
      discoveredHost: null,
    });
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        width="max-w-[520px]"
        showClose={false}
        className="gap-0 rounded-2xl p-6"
        data-testid="open-ssh-host-dialog"
      >
        <header className="flex items-center justify-between gap-3">
          <DialogTitle className="text-lg font-semibold tracking-tight text-foreground">
            Open SSH Host
          </DialogTitle>
          <DialogClose asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Close"
              className="text-muted-foreground hover:text-foreground"
            >
              <X />
            </Button>
          </DialogClose>
        </header>

        <DialogDescription className="mt-2 text-sm leading-relaxed text-muted-foreground">
          Enter [user@]host[:port], or pick a host from your SSH config. Then create the project in its window.
        </DialogDescription>

        <form onSubmit={(event) => void handleSubmit(event)} className="mt-4 grid gap-2.5">
          <div className="flex items-center gap-2.5">
            <input
              type="text"
              value={input}
              onChange={(event) => {
                const nextValue = event.target.value;
                setInput(nextValue);
                if (connectState.phase === "failed") setConnectState({ phase: "idle" });
                if (!identityFileEdited) {
                  const matched = hosts.find((host) => host.alias === nextValue.trim());
                  setIdentityFile(matched?.identityFiles[0] ?? "");
                }
              }}
              placeholder="user@host:port"
              aria-label="SSH host"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              className="h-10 min-w-0 flex-1 rounded-full border border-hairline-strong bg-well px-4 text-sm text-foreground placeholder:text-faint outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
            />
            <Button
              type="submit"
              variant="accent"
              size="lg"
              disabled={!trimmedInput || connecting}
              className="h-10 shrink-0 rounded-full px-5 font-semibold"
            >
              {connecting ? (
                <>
                  <LoaderCircle className="animate-spin" /> Connecting…
                </>
              ) : (
                "Connect"
              )}
            </Button>
          </div>
          <div className="flex items-center gap-2 rounded-lg border border-hairline bg-well/60 px-3 py-1.5 transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/40">
            <Key className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <label htmlFor="ssh-identity-file" className="shrink-0 text-xs text-muted-foreground">
              Identity file
            </label>
            <input
              id="ssh-identity-file"
              type="text"
              value={identityFile}
              onChange={(event) => {
                const nextKey = event.target.value;
                setIdentityFile(nextKey);
                setIdentityFileEdited(nextKey.trim().length > 0);
                if (connectState.phase === "failed") setConnectState({ phase: "idle" });
              }}
              placeholder="~/.ssh/id_ed25519 (optional)"
              aria-label="Identity file"
              data-testid="ssh-identity-file-input"
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground placeholder:text-faint outline-none"
            />
            {identityFile && (
              <button
                type="button"
                onClick={() => {
                  setIdentityFile("");
                  setIdentityFileEdited(false);
                }}
                aria-label="Clear identity file"
                className="shrink-0 rounded-sm p-0.5 text-faint transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <X className="size-3" />
              </button>
            )}
            <button
              type="button"
              disabled={connecting}
              onClick={() => void chooseIdentityFile()}
              className="shrink-0 rounded-sm text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
            >
              Browse...
            </button>
          </div>
        </form>

        <div className="mt-3 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
          <span className="min-w-0 truncate text-muted-foreground">
            SSH config:{" "}
            <span
              className="font-medium text-foreground"
              data-testid="ssh-config-path"
              title={configPath ?? "~/.ssh/config"}
            >
              {shortSshConfigPath(configPath)}
            </span>
          </span>
          <button
            type="button"
            onClick={() => void chooseConfigFile()}
            className="shrink-0 rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            Choose File...
          </button>
          {configPath && (
            <button
              type="button"
              onClick={resetDefaultConfig}
              className="shrink-0 rounded-sm text-faint transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              Use default
            </button>
          )}
        </div>

        {filePickerError && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {filePickerError}
          </p>
        )}

        {connectState.phase !== "idle" && (
          <ConnectStatusBanner
            state={connectState}
            onRetry={lastPayload ? () => void connectPayload(lastPayload) : undefined}
            onRetryTunnel={
              lastPayload && connectState.phase === "done" && connectState.result
                ? () => void openTunnelForResult(lastPayload, connectState.result!)
                : undefined
            }
            onDisconnectTunnel={(tunnelId) => void stopActiveTunnel(tunnelId)}
          />
        )}

        <div className="mt-5">
          <div className="mb-2 text-xs font-medium text-muted-foreground">SSH Config</div>
          <div
            role="group"
            tabIndex={0}
            aria-label="SSH Config"
            className="max-h-[280px] -mx-2 overflow-y-auto overscroll-contain rounded-lg px-2 outline-none scrollbar-thin focus-visible:ring-1 focus-visible:ring-ring/50"
            data-testid="open-ssh-host-list-scroll"
          >
            {error && (
              <p role="alert" className="px-2 py-2 text-xs text-destructive">
                {error}
              </p>
            )}
            {loading && hosts.length === 0 && !error && (
              <p className="flex items-center gap-2 px-2 py-2 text-xs text-faint">
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden />
                Scanning SSH config…
              </p>
            )}
            {!loading && hosts.length === 0 && !error && (
              <p className="px-2 py-2 text-xs text-faint" data-testid="open-ssh-host-empty">
                No SSH hosts found in {configPath ? shortSshConfigPath(configPath) : "~/.ssh/config"}.
              </p>
            )}
            {hosts.length > 0 && (
              <ul className="space-y-0.5" aria-label="SSH config hosts">
                {hosts.map((host) => {
                  const isActive = selectedAlias === host.alias || trimmedInput === host.alias;
                  const isConnectingThis = connecting && selectedAlias === host.alias;
                  return (
                    <li key={host.alias}>
                      <button
                        type="button"
                        disabled={connecting}
                        onClick={() => void handleSelectHost(host)}
                        data-testid="ssh-config-host-row"
                        data-host={host.alias}
                        className={cn(
                          "flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50",
                          isActive && "bg-selected",
                        )}
                      >
                        <SquareTerminal className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
                          {host.alias}
                        </span>
                        {isConnectingThis && (
                          <LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden />
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function needUploadDetail(message: string | null | undefined): string {
  const trimmed = message?.trim();
  if (!trimmed || trimmed === "download_failed") {
    return "Automatic download failed or the host cannot reach GitHub Releases. Install terminalx-serve on the host, then retry.";
  }
  return `${trimmed} Install terminalx-serve on the host, then retry.`;
}

function ConnectStatusBanner({
  state,
  onRetry,
  onRetryTunnel,
  onDisconnectTunnel,
}: {
  state: Exclude<ConnectState, { phase: "idle" }>;
  onRetry?: () => void;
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

  if (state.phase === "connecting") {
    return (
      <div
        role="status"
        data-testid="open-ssh-connect-status"
        data-connect-status="connecting"
        className="mt-3 flex items-center gap-2 rounded-lg border border-hairline bg-raised/60 px-3 py-2 text-xs text-muted-foreground"
      >
        <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden />
        <span className="min-w-0 truncate">{state.detail ?? `Connecting to ${state.label}…`}</span>
      </div>
    );
  }

  if (state.phase === "failed") {
    return (
      <div
        role="alert"
        data-testid="open-ssh-connect-status"
        data-connect-status="error"
        className="mt-3 flex items-start gap-2 rounded-lg border border-pill-error-border bg-pill-error-bg px-3 py-2 text-xs text-destructive"
      >
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 break-words">{state.message}</span>
      </div>
    );
  }

  const status = state.result?.status ?? "ready";
  const isOk = status === "ready" || status === "adopted";
  const isWarning = status === "needUpload";
  const isError = status === "error";
  const { tunnel, tunnelError } = state;

  if (isWarning) {
    return (
      <div
        role="status"
        data-testid="open-ssh-connect-status"
        data-connect-status="needUpload"
        className="mt-3 grid gap-2 rounded-lg border border-hairline bg-raised/60 px-3 py-2.5 text-xs"
      >
        <div className="flex items-start gap-2 text-warning">
          <CloudUpload className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="font-medium">{STATUS_LABELS.needUpload}</div>
            <p className="mt-0.5 text-muted-foreground">{needUploadDetail(state.result?.message)}</p>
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
          {onRetry && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onRetry}
              className="h-6 shrink-0 gap-1 px-2 text-xs"
            >
              <RefreshCw className="size-3" /> Retry
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      role={isError || tunnelError ? "alert" : "status"}
      data-testid="open-ssh-connect-status"
      data-connect-status={status}
      className={cn(
        "mt-3 grid gap-1.5 rounded-lg border border-hairline bg-raised/60 px-3 py-2 text-xs",
        isOk && !tunnelError ? "text-add" : isError || tunnelError ? "text-destructive" : "text-muted-foreground",
      )}
    >
      <div className="flex items-start gap-2">
        {isOk && !tunnelError && <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden />}
        {(isError || Boolean(tunnelError)) && <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />}
        <span className="min-w-0 flex-1 break-words">
          <span className="font-medium">{STATUS_LABELS[status]}</span>
          {state.result?.message ? (
            <span className="text-foreground"> · {state.result.message}</span>
          ) : (
            <span className="text-foreground"> · {state.label}</span>
          )}
        </span>
        {isError && onRetry && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={onRetry}
            className="h-6 shrink-0 gap-1 px-2 text-xs"
          >
            <RefreshCw className="size-3" /> Retry
          </Button>
        )}
      </div>
      {tunnel && (
        <div
          data-testid="open-ssh-tunnel-status"
          className="flex flex-wrap items-center gap-2 rounded-md border border-hairline bg-well px-2.5 py-1.5 text-xs text-foreground"
        >
          <Link2 className="size-3.5 shrink-0 text-add" aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="truncate font-mono text-xs">
              127.0.0.1:{tunnel.localPort} → :{tunnel.remotePort}
              {tunnel.health.ok ? ` · Healthy (${tunnel.health.latencyMs}ms)` : " · Tunnel active"}
            </div>
            <div className="truncate font-mono text-xs text-muted-foreground">{tunnel.endpoint}</div>
          </div>
          {onDisconnectTunnel && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onDisconnectTunnel(tunnel.tunnelId)}
              aria-label={`Disconnect ${tunnel.target}`}
              className="h-6 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              <Unplug className="size-3" /> Disconnect
            </Button>
          )}
        </div>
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
