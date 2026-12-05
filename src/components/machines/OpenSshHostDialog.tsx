import { useEffect, useState, type FormEvent } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { AlertTriangle, CheckCircle2, CloudUpload, LoaderCircle, SquareTerminal, X } from "@/icons";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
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

const FALLBACK_APP_VERSION = "0.2.45";
const DEFAULT_SERVE_DOWNLOAD_TEMPLATE = `${REPO_URL}/releases/download/v{version}/terminalx-serve-{target}`;

let cachedVersion: Promise<string> | null = null;
function readAppVersion(): Promise<string> {
  return (cachedVersion ??= getVersion()
    .then((value) => (typeof value === "string" && /^[A-Za-z0-9._-]+$/.test(value) ? value : FALLBACK_APP_VERSION))
    .catch(() => FALLBACK_APP_VERSION));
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
  /** Invoked when the default `deployRemoteServe` connection succeeds (`ready` or `adopted`). */
  onConnected?: (result: DeployRemoteServeResult, payload: SshHostConnectPayload) => void;
}

type ConnectState =
  | { phase: "idle" }
  | { phase: "connecting"; label: string }
  | { phase: "done"; result: DeployRemoteServeResult | null; label: string }
  | { phase: "failed"; message: string };

const STATUS_LABELS: Record<DeployStatus, string> = {
  ready: "Connected",
  adopted: "Adopted",
  needUpload: "Upload needed",
  planned: "Planned",
  error: "Error",
};

function buildConnectRequest(
  payload: SshHostConnectPayload,
  options: { version: string; launcherId: string },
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
      downloadUrlTemplate: DEFAULT_SERVE_DOWNLOAD_TEMPLATE,
    },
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
}: OpenSshHostDialogProps) {
  if (!open) return null;
  return (
    <OpenSshHostModal
      onClose={() => onOpenChange(false)}
      machineId={machineId}
      initialConfigPath={initialConfigPath}
      onConnect={onConnect}
      onConnected={onConnected}
    />
  );
}

function OpenSshHostModal({
  onClose,
  machineId,
  initialConfigPath,
  onConnect,
  onConnected,
}: {
  onClose: () => void;
  machineId?: string | null;
  initialConfigPath: string | null;
  onConnect?: OpenSshHostDialogProps["onConnect"];
  onConnected?: OpenSshHostDialogProps["onConnected"];
}) {
  const [input, setInput] = useState("");
  const [configPath, setConfigPath] = useState<string | null>(initialConfigPath);
  const [selectedAlias, setSelectedAlias] = useState<string | null>(null);
  const [connectState, setConnectState] = useState<ConnectState>({ phase: "idle" });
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

  const resetDefaultConfig = () => {
    setConfigPath(null);
    setSelectedAlias(null);
    setFilePickerError(null);
    setConnectState({ phase: "idle" });
  };

  const connectPayload = async (payload: SshHostConnectPayload) => {
    setConnectState({ phase: "connecting", label: payload.rawInput });
    try {
      if (onConnect) {
        const result = await onConnect(payload);
        setConnectState({ phase: "done", result: result ?? null, label: payload.rawInput });
        if (result && (result.status === "ready" || result.status === "adopted")) {
          onConnected?.(result, payload);
        }
        return;
      }
      const version = await readAppVersion();
      const request = buildConnectRequest(payload, {
        version,
        launcherId: sanitizeLauncherId(machineId),
      });
      const result = await deployRemoteServe(request);
      setConnectState({ phase: "done", result, label: payload.rawInput });
      if (result.status === "ready" || result.status === "adopted") {
        onConnected?.(result, payload);
      }
    } catch (err) {
      setConnectState({ phase: "failed", message: errorMessage(err) });
    }
  };

  const payloadForDiscoveredHost = (host: DiscoveredSshHost): SshHostConnectPayload => {
    // When using a custom SSH config file, resolve hostName/user/port directly so OpenSSH
    // does not depend on ~/.ssh/config knowing the custom alias.
    const resolvedTarget = configPath
      ? (host.user ? `${host.user}@${host.hostName}` : host.hostName)
      : host.alias;
    return {
      rawInput: host.alias,
      target: resolvedTarget,
      sshPort: host.port,
      identityFile: host.identityFiles[0] ?? null,
      configPath,
      discoveredHost: host,
    };
  };

  const handleSelectHost = async (host: DiscoveredSshHost) => {
    setInput(host.alias);
    setSelectedAlias(host.alias);
    await connectPayload(payloadForDiscoveredHost(host));
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!trimmedInput || connecting) return;

    const matchedHost = hosts.find((host) => host.alias === trimmedInput) ?? null;
    if (matchedHost) {
      setSelectedAlias(matchedHost.alias);
      await connectPayload(payloadForDiscoveredHost(matchedHost));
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
      identityFile: null,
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

        <form onSubmit={(event) => void handleSubmit(event)} className="mt-4 flex items-center gap-2.5">
          <input
            type="text"
            value={input}
            onChange={(event) => {
              setInput(event.target.value);
              if (connectState.phase === "failed") setConnectState({ phase: "idle" });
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

        {connectState.phase !== "idle" && <ConnectStatusBanner state={connectState} />}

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

function ConnectStatusBanner({ state }: { state: Exclude<ConnectState, { phase: "idle" }> }) {
  if (state.phase === "connecting") {
    return (
      <div
        role="status"
        data-testid="open-ssh-connect-status"
        data-connect-status="connecting"
        className="mt-3 flex items-center gap-2 rounded-lg border border-hairline bg-raised/60 px-3 py-2 text-xs text-muted-foreground"
      >
        <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden />
        <span className="min-w-0 truncate">Connecting to {state.label}…</span>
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
        <span className="min-w-0 break-words">{state.message}</span>
      </div>
    );
  }

  const status = state.result?.status ?? "ready";
  const isOk = status === "ready" || status === "adopted";
  const isWarning = status === "needUpload";
  const isError = status === "error";

  return (
    <div
      role={isError ? "alert" : "status"}
      data-testid="open-ssh-connect-status"
      data-connect-status={status}
      className={cn(
        "mt-3 flex items-start gap-2 rounded-lg border border-hairline bg-raised/60 px-3 py-2 text-xs",
        isOk ? "text-add" : isWarning ? "text-warning" : isError ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {isOk && <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden />}
      {isWarning && <CloudUpload className="mt-0.5 size-3.5 shrink-0" aria-hidden />}
      {isError && <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />}
      <span className="min-w-0 break-words">
        <span className="font-medium">{STATUS_LABELS[status]}</span>
        {state.result?.message ? (
          <span className="text-foreground"> · {state.result.message}</span>
        ) : (
          <span className="text-foreground"> · {state.label}</span>
        )}
      </span>
    </div>
  );
}
