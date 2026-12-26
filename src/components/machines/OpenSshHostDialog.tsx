import { useEffect, useRef, useState, type FormEvent } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CloudUpload,
  Copy,
  FolderPlus,
  Key,
  Link2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  SquareTerminal,
  Unplug,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  errorMessage,
  sshTunnels,
  workspaceConnection,
  type SshTunnelStatus,
  type StartSshTunnelRequest,
} from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { isOldCopy } from "@/lib/oldServerCopy";
import { getMachineConnections, refreshPairedMachines } from "@/lib/machineConnections";
import {
  deployMessage,
  inspectSshHostKey,
  sshConnectAndPair,
  useSshHostDiscovery,
  type DeployRemoteServeRequest,
  type DeployRemoteServeResult,
  type DeployStatus,
  type DiscoveredSshHost,
  type SshConnectAndPairRequest,
  type SshHostKeyInspection,
  type TrustSshHostKeyRequest,
} from "@/lib/sshFleet";
import { MACHINE_CODE_PREFIX, type PairedMachine } from "@/types/machines";
import { AddMachineProjectDialog } from "./AddMachineProjectDialog";
import { INSTALL_COMMAND } from "./HeadlessServerTab";
import { OldServerCopy, asksAtConnect } from "./MachineOldCopy";
import { startMachineSession } from "./machineNewSession";
import { useMachinePairing } from "./useMachinePairing";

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
  /** `[user@]host` target string suitable for OpenSSH / `sshConnectAndPair`. */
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
  /** Optional custom connection handler; defaults to 1-click `sshConnectAndPair` over SSH. */
  onConnect?: (payload: SshHostConnectPayload) => Promise<DeployRemoteServeResult | void> | void;
  /** Invoked when connecting succeeds (`ready` or `adopted`) and opens its tunnel. */
  onConnected?: (
    result: DeployRemoteServeResult,
    payload: SshHostConnectPayload,
    tunnel?: SshTunnelStatus | null,
  ) => void;
  /** Invoked when the remote host is paired into Your machines. */
  onPaired?: (machine: PairedMachine) => void;
  /** Optional hook invoked when user clicks "Paste pairing code" on legacy fallback. */
  onManualPair?: () => void;
  /** Invoked when the user disconnects an active SSH tunnel from inside the dialog. */
  onTunnelStopped?: (tunnelId: string) => void;
}

type ConnectState =
  | { phase: "idle" }
  | { phase: "inspecting"; label: string }
  | { phase: "hostKeyConfirm"; payload: SshHostConnectPayload; inspection: SshHostKeyInspection }
  | { phase: "hostKeyChanged"; payload: SshHostConnectPayload; inspection: SshHostKeyInspection }
  | { phase: "connecting"; label: string; detail?: string }
  | {
      phase: "done";
      result: DeployRemoteServeResult | null;
      tunnel: SshTunnelStatus | null;
      machine: PairedMachine | null;
      fallbackToManualPair?: boolean;
      fallbackReason?: string | null;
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

export function buildConnectAndPairRequest(
  payload: SshHostConnectPayload,
  options: {
    version: string;
    launcherId: string;
    downloadUrlTemplate?: string;
    trustHostKey?: TrustSshHostKeyRequest | null;
  },
): SshConnectAndPairRequest {
  return {
    target: payload.target,
    sshPort: payload.sshPort,
    identityFile: payload.identityFile,
    configPath: payload.configPath,
    version: options.version,
    launcherId: options.launcherId,
    // Always allocate a unique ephemeral loopback port (never hardcode 6768).
    localPort: null,
    ownershipMode: "auto",
    delivery: {
      strategy: "downloadWithUploadFallback",
      downloadUrlTemplate: options.downloadUrlTemplate?.trim() ?? "",
    },
    trustHostKey: options.trustHostKey ?? null,
  };
}

export function buildTunnelRequest(
  payload: Pick<SshHostConnectPayload, "target" | "sshPort" | "identityFile">,
  result: Pick<DeployRemoteServeResult, "remotePort">,
): StartSshTunnelRequest {
  return {
    target: payload.target,
    sshPort: payload.sshPort,
    identityFile: payload.identityFile,
    remotePort: result.remotePort,
    // Always request an ephemeral local loopback port so multiple tunnels never collide on :6768.
    localPort: null,
  };
}

/** Build a `TrustSshHostKeyRequest` from a host-key inspection's primary fingerprint. */
export function buildTrustHostKeyRequest(
  inspection: SshHostKeyInspection,
): TrustSshHostKeyRequest | null {
  const fp = inspection.fingerprints[0];
  if (!fp) return null;
  return {
    host: inspection.host,
    port: inspection.port,
    keyType: fp.keyType,
    rawKey: fp.rawKey,
    expectedSha256: fp.sha256,
  };
}

export function remediationCommandFor(inspection: SshHostKeyInspection): string {
  if (inspection.remediationCommand?.trim()) return inspection.remediationCommand.trim();
  const hostSpec = inspection.port !== 22 ? `[${inspection.host}]:${inspection.port}` : inspection.host;
  return `ssh-keygen -R ${hostSpec}`;
}

function folderOf(path: string | null | undefined): string | undefined {
  if (!path) return undefined;
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : undefined;
}

/** Resolve a `WorkspaceRpcClient` for a newly paired machine (from store or direct attach). */
export async function resolveMachineClient(machineId: string): Promise<WorkspaceRpcClient | null> {
  const existing = getMachineConnections().connections[machineId]?.client;
  if (existing) return existing;
  try {
    const conn = await workspaceConnection({ kind: "machine", machineId });
    return conn?.client ?? null;
  } catch {
    return null;
  }
}

/**
 * Clean modal for connecting to an SSH host by `[user@]host[:port]` or picking
 * a configured host from `~/.ssh/config` (or a chosen SSH config file), verifying
 * host-key fingerprints, auto-pairing into Your machines, and launching straight
 * into `AddMachineProjectDialog`.
 */
export function OpenSshHostDialog({
  open,
  onOpenChange,
  machineId,
  initialConfigPath = null,
  onConnect,
  onConnected,
  onPaired,
  onManualPair,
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
      onPaired={onPaired}
      onManualPair={onManualPair}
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
  onPaired,
  onManualPair,
  onTunnelStopped,
}: {
  onClose: () => void;
  machineId?: string | null;
  initialConfigPath: string | null;
  onConnect?: OpenSshHostDialogProps["onConnect"];
  onConnected?: OpenSshHostDialogProps["onConnected"];
  onPaired?: OpenSshHostDialogProps["onPaired"];
  onManualPair?: OpenSshHostDialogProps["onManualPair"];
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
  const [projectPicker, setProjectPicker] = useState<{ machine: PairedMachine; client: WorkspaceRpcClient } | null>(null);
  const [openingProjectPicker, setOpeningProjectPicker] = useState(false);
  const [manualPairExpanded, setManualPairExpanded] = useState(false);

  const { hosts, loading, error } = useSshHostDiscovery({ configPath });

  useEffect(() => {
    setConfigPath(initialConfigPath);
  }, [initialConfigPath]);

  const trimmedInput = input.trim();
  const busy = connectState.phase === "connecting" || connectState.phase === "inspecting";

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

  const openProjectBrowserFor = async (machine: PairedMachine) => {
    setOpeningProjectPicker(true);
    try {
      const client = await resolveMachineClient(machine.machineId);
      if (client) {
        setProjectPicker({ machine, client });
      }
    } finally {
      setOpeningProjectPicker(false);
    }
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
        localTunnelPort: tunnel.localPort,
        healthOk: result.healthOk || tunnel.health.ok,
      };
      setConnectState({
        phase: "done",
        result: connectedResult,
        tunnel,
        machine: null,
        tunnelError: null,
        label: payload.rawInput,
      });
      onConnected?.(connectedResult, payload, tunnel);
    } catch (err) {
      setConnectState({
        phase: "done",
        result,
        tunnel: null,
        machine: null,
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

  const executeConnectAndPair = async (
    payload: SshHostConnectPayload,
    trustHostKey: TrustSshHostKeyRequest | null,
  ) => {
    setManualPairExpanded(false);
    setConnectState({
      phase: "connecting",
      label: payload.rawInput,
      detail: `Connecting & pairing with ${payload.rawInput}…`,
    });
    try {
      const version = await readAppVersion();
      const request = buildConnectAndPairRequest(payload, {
        version,
        launcherId: sanitizeLauncherId(machineId),
        trustHostKey,
      });
      const response = await sshConnectAndPair(request);
      const { deploy, tunnel, machine, fallbackToManualPair, fallbackReason } = response;

      if (deploy.status === "needUpload" || deploy.status === "error") {
        setConnectState({
          phase: "done",
          result: deploy,
          tunnel: null,
          machine: null,
          tunnelError: null,
          label: payload.rawInput,
        });
        return;
      }

      const connectedResult: DeployRemoteServeResult = tunnel
        ? {
            ...deploy,
            localTunnelPort: tunnel.localPort,
            healthOk: deploy.healthOk || tunnel.health.ok,
          }
        : deploy;

      if (machine) {
        await refreshPairedMachines();
        setConnectState({
          phase: "done",
          result: connectedResult,
          tunnel,
          machine,
          fallbackToManualPair: false,
          fallbackReason: null,
          tunnelError: null,
          label: payload.rawInput,
        });
        onConnected?.(connectedResult, payload, tunnel);
        onPaired?.(machine);
        // An old copy is asked about first; the folders come after the answer.
        if (!asksAtConnect(machine, isOldCopy(deploy))) void openProjectBrowserFor(machine);
        return;
      }

      setConnectState({
        phase: "done",
        result: connectedResult,
        tunnel,
        machine: null,
        fallbackToManualPair: Boolean(fallbackToManualPair),
        fallbackReason: fallbackReason ?? null,
        tunnelError: null,
        label: payload.rawInput,
      });
      if (deploy.status === "ready" || deploy.status === "adopted") {
        onConnected?.(connectedResult, payload, tunnel);
      }
    } catch (err) {
      setConnectState({ phase: "failed", message: errorMessage(err) });
    }
  };

  const connectPayload = async (payload: SshHostConnectPayload) => {
    setLastPayload(payload);
    setManualPairExpanded(false);
    try {
      if (onConnect) {
        setConnectState({ phase: "connecting", label: payload.rawInput });
        const result = await onConnect(payload);
        setConnectState({
          phase: "done",
          result: result ?? null,
          tunnel: null,
          machine: null,
          tunnelError: null,
          label: payload.rawInput,
        });
        if (result && (result.status === "ready" || result.status === "adopted")) {
          onConnected?.(result, payload, null);
        }
        return;
      }

      setConnectState({ phase: "inspecting", label: payload.rawInput });
      const inspection = await inspectSshHostKey({
        target: payload.target,
        sshPort: payload.sshPort,
        identityFile: payload.identityFile,
        configPath: payload.configPath,
      });

      if (inspection.changed) {
        setConnectState({ phase: "hostKeyChanged", payload, inspection });
        return;
      }
      if (!inspection.known) {
        setConnectState({ phase: "hostKeyConfirm", payload, inspection });
        return;
      }

      await executeConnectAndPair(payload, null);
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
    if (!trimmedInput || busy) return;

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

  if (projectPicker) {
    return (
      <AddMachineProjectDialog
        machine={projectPicker.machine}
        client={projectPicker.client}
        onClose={() => setProjectPicker(null)}
        onAdded={(project) => {
          const machineIdToOpen = projectPicker.machine.machineId;
          setProjectPicker(null);
          startMachineSession(machineIdToOpen, project.projectId);
          onClose();
        }}
      />
    );
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        width="max-w-[520px]"
        showClose={false}
        className="max-h-[calc(100dvh-2rem)] gap-0 overflow-y-auto scrollbar-thin rounded-2xl p-6"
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
          <div className="flex flex-wrap items-center gap-2.5 sm:flex-nowrap">
            <input
              type="text"
              value={input}
              onChange={(event) => {
                const nextValue = event.target.value;
                setInput(nextValue);
                if (
                  connectState.phase === "failed" ||
                  connectState.phase === "hostKeyConfirm" ||
                  connectState.phase === "hostKeyChanged"
                ) {
                  setConnectState({ phase: "idle" });
                }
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
              disabled={!trimmedInput || busy}
              className="h-10 shrink-0 rounded-full px-5 font-semibold"
            >
              {busy ? (
                <>
                  <ProcessingMark size="icon" tone="current" decorative /> Connecting…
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
              disabled={busy}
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

        {(connectState.phase === "hostKeyConfirm" || connectState.phase === "hostKeyChanged") && (
          <SshHostKeyCard
            mode={connectState.phase === "hostKeyChanged" ? "changed" : "confirm"}
            inspection={connectState.inspection}
            onTrust={
              connectState.phase === "hostKeyConfirm"
                ? () =>
                    void executeConnectAndPair(
                      connectState.payload,
                      buildTrustHostKeyRequest(connectState.inspection),
                    )
                : undefined
            }
            onCancel={() => setConnectState({ phase: "idle" })}
          />
        )}

        {connectState.phase !== "idle" &&
          connectState.phase !== "hostKeyConfirm" &&
          connectState.phase !== "hostKeyChanged" && (
            <ConnectStatusBanner
              state={connectState}
              openingProjectPicker={openingProjectPicker}
              onRetry={lastPayload ? () => void connectPayload(lastPayload) : undefined}
              onRetryTunnel={
                lastPayload && connectState.phase === "done" && connectState.result
                  ? () => void openTunnelForResult(lastPayload, connectState.result!)
                  : undefined
              }
              onDisconnectTunnel={(tunnelId) => void stopActiveTunnel(tunnelId)}
              onOpenProjectPicker={
                connectState.phase === "done" && connectState.machine
                  ? () => void openProjectBrowserFor(connectState.machine!)
                  : undefined
              }
              onManualPair={() => {
                if (onManualPair) {
                  onManualPair();
                } else {
                  setManualPairExpanded(true);
                }
              }}
            />
          )}

        {manualPairExpanded && connectState.phase === "done" && connectState.fallbackToManualPair && (
          <InlineManualPairBox
            onPaired={(machine) => {
              setManualPairExpanded(false);
              void refreshPairedMachines().then(() => {
                onPaired?.(machine);
                void openProjectBrowserFor(machine);
              });
            }}
            onCancel={() => setManualPairExpanded(false)}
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
                <ProcessingMark tone="current" decorative className="size-3.5" />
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
                  const isConnectingThis = busy && selectedAlias === host.alias;
                  return (
                    <li key={host.alias}>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleSelectHost(host)}
                        data-testid="ssh-config-host-row"
                        data-host={host.alias}
                        className={cn(
                          "flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50",
                          isActive && "bg-selected",
                        )}
                      >
                        <SquareTerminal className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
                          {host.alias}
                        </span>
                        {isConnectingThis && (
                          <ProcessingMark decorative className="size-3.5 shrink-0 text-muted-foreground" />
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

/**
 * Inline SSH host-key verification card:
 * - `confirm`: first-time host showing SHA-256 fingerprint(s) + key type with `Trust & Connect` / `Cancel`.
 * - `changed`: red warning showing exact `ssh-keygen -R` remediation command and blocking connection.
 */
export function SshHostKeyCard({
  mode,
  inspection,
  onTrust,
  onCancel,
  className,
}: {
  mode: "confirm" | "changed";
  inspection: SshHostKeyInspection;
  onTrust?: () => void;
  onCancel: () => void;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  useEffect(() => () => void (copyTimer.current != null && window.clearTimeout(copyTimer.current)), []);

  const remediation = remediationCommandFor(inspection);

  const copyRemediation = async () => {
    try {
      await copyText(remediation);
    } catch {
      return;
    }
    setCopied(true);
    if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
  };

  if (mode === "changed") {
    return (
      <div
        role="alert"
        data-testid="ssh-host-key-changed"
        className={cn(
          "mt-3 grid gap-2 rounded-lg border border-pill-error-border bg-pill-error-bg px-3 py-2.5 text-xs",
          className,
        )}
      >
        <div className="flex items-start gap-2 text-destructive">
          <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="font-semibold">Remote host key has changed</div>
            <p className="mt-0.5 text-foreground">
              The host key for <span className="font-mono">{inspection.host}:{inspection.port}</span> does not match{" "}
              <span className="font-mono">~/.ssh/known_hosts</span>. Connection is blocked to prevent tampering.
            </p>
          </div>
        </div>
        {inspection.fingerprints.length > 0 && (
          <ul className="grid gap-1 rounded-md border border-hairline bg-well px-2.5 py-1.5 font-mono text-xs text-foreground">
            {inspection.fingerprints.map((fp) => (
              <li key={`${fp.keyType}:${fp.sha256}`} className="flex items-center gap-2">
                <span className="shrink-0 text-muted-foreground">{fp.keyType}</span>
                <span className="min-w-0 truncate" title={fp.sha256}>{fp.sha256}</span>
              </li>
            ))}
          </ul>
        )}
        <div className="grid gap-1">
          <span className="text-muted-foreground">
            If you reinstalled or rebuilt this server, remove the old key first:
          </span>
          <div className="flex items-center gap-1.5 rounded-md border border-hairline bg-well px-2.5 py-1.5 font-mono text-xs text-foreground">
            <code className="min-w-0 flex-1 truncate" title={remediation}>{remediation}</code>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => void copyRemediation()}
              aria-label={copied ? "Remediation command copied" : "Copy remediation command"}
              className="h-6 shrink-0 gap-1 px-2 text-xs"
            >
              {copied ? <Check className="size-3 text-add" /> : <Copy className="size-3" />}
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </div>
        <div className="flex justify-end">
          <Button type="button" variant="outline" size="xs" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      role="region"
      aria-label="Verify SSH host key"
      data-testid="ssh-host-key-confirm"
      className={cn(
        "mt-3 grid gap-2 rounded-lg border border-hairline-strong bg-raised/70 px-3 py-2.5 text-xs",
        className,
      )}
    >
      <div className="flex items-start gap-2">
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-info" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-foreground">Verify SSH host key</div>
          <p className="mt-0.5 text-muted-foreground">
            First time connecting to <span className="font-mono text-foreground">{inspection.host}:{inspection.port}</span>. Confirm this SHA-256 fingerprint matches your server.
          </p>
        </div>
      </div>
      {inspection.fingerprints.length > 0 && (
        <ul className="grid gap-1 rounded-md border border-hairline bg-well px-2.5 py-1.5 font-mono text-xs text-foreground">
          {inspection.fingerprints.map((fp) => (
            <li key={`${fp.keyType}:${fp.sha256}`} className="flex items-center gap-2">
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                {fp.keyType}
              </span>
              <span className="min-w-0 truncate" title={fp.sha256}>{fp.sha256}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" size="xs" onClick={onCancel}>
          Cancel
        </Button>
        {onTrust && (
          <Button type="button" variant="accent" size="xs" onClick={onTrust}>
            Trust & Connect
          </Button>
        )}
      </div>
    </div>
  );
}

function InlineManualPairBox({
  onPaired,
  onCancel,
}: {
  onPaired: (machine: PairedMachine) => void;
  onCancel: () => void;
}) {
  const pairing = useMachinePairing({ askOnRead: false, onPaired });
  const waiting = pairing.step.kind === "waiting";
  const inspecting = pairing.step.kind === "inspecting";
  const errorText =
    pairing.step.kind === "invalid"
      ? (pairing.step.detail ?? "This is not a valid machine pairing code.")
      : pairing.step.kind === "failed"
        ? `Pairing failed (${pairing.step.reason}).`
        : pairing.step.kind === "fault"
          ? pairing.step.message
          : pairing.routeError;
  return (
    <div
      data-testid="ssh-inline-manual-pair"
      className="mt-3 grid gap-2 rounded-lg border border-hairline bg-well/80 px-3 py-2.5 text-xs"
    >
      <div className="font-medium text-foreground">Paste pairing code from the remote server</div>
      <p className="text-muted-foreground">
        Run <code className="font-mono text-foreground">terminalx-serve pair</code> on the server and paste the{" "}
        <code className="font-mono text-foreground">{MACHINE_CODE_PREFIX}</code> code below.
      </p>
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={pairing.code}
          onChange={(event) => void pairing.changeCode(event.target.value)}
          placeholder={`${MACHINE_CODE_PREFIX}...`}
          aria-label="Pairing code"
          autoComplete="off"
          spellCheck={false}
          className="h-8 min-w-0 flex-1 rounded-md border border-hairline bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-faint outline-none focus-visible:border-ring"
        />
        <Button
          type="button"
          size="xs"
          variant="accent"
          disabled={!pairing.inspected || waiting}
          onClick={() => pairing.ask()}
        >
          {waiting ? <ProcessingMark tone="current" decorative className="size-3" /> : null} Pair
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => {
            pairing.cancel();
            onCancel();
          }}
        >
          Cancel
        </Button>
      </div>
      {inspecting && <div className="text-muted-foreground">Checking code…</div>}
      {pairing.inspected && (
        <div className="text-muted-foreground">
          {pairing.inspected.machine.name} · fingerprint{" "}
          <span className="font-mono text-foreground">{pairing.inspected.fingerprint}</span>
        </div>
      )}
      {errorText && (
        <p role="alert" className="text-destructive">
          {errorText}
        </p>
      )}
    </div>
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
  openingProjectPicker,
  onRetry,
  onRetryTunnel,
  onDisconnectTunnel,
  onOpenProjectPicker,
  onManualPair,
}: {
  state: Extract<ConnectState, { phase: "inspecting" | "connecting" | "done" | "failed" }>;
  openingProjectPicker?: boolean;
  onRetry?: () => void;
  onRetryTunnel?: () => void;
  onDisconnectTunnel?: (tunnelId: string) => void;
  onOpenProjectPicker?: () => void;
  onManualPair?: () => void;
}) {
  const [answeredFor, setAnsweredFor] = useState<string | null>(null);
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

  if (state.phase === "inspecting") {
    return (
      <div
        role="status"
        data-testid="open-ssh-connect-status"
        data-connect-status="inspecting"
        className="mt-3 flex items-center gap-2 rounded-lg border border-hairline bg-raised/60 px-3 py-2 text-xs text-muted-foreground"
      >
        <ProcessingMark tone="current" decorative className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">Checking host key for {state.label}…</span>
      </div>
    );
  }

  if (state.phase === "connecting") {
    return (
      <div
        role="status"
        data-testid="open-ssh-connect-status"
        data-connect-status="connecting"
        className="mt-3 flex items-center gap-2 rounded-lg border border-hairline bg-raised/60 px-3 py-2 text-xs text-muted-foreground"
      >
        <ProcessingMark tone="current" decorative className="size-3.5 shrink-0" />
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
  const { tunnel, tunnelError, machine, fallbackToManualPair, fallbackReason } = state;
  const asksOldCopy = !!machine && answeredFor !== machine.machineId && asksAtConnect(machine, isOldCopy(state.result));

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
          <span className="font-medium">{machine ? "Paired & connected" : STATUS_LABELS[status]}</span>
          {machine ? (
            <span className="text-foreground"> · {machine.name} added to Your machines</span>
          ) : state.result?.message ? (
            <span className="text-foreground"> · {deployMessage(state.result.message)}</span>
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
      {machine && asksOldCopy && (
        <div className="rounded-md border border-hairline bg-well px-2.5 py-2 text-foreground">
          <OldServerCopy
            key={machine.machineId}
            machine={machine}
            client={() => resolveMachineClient(machine.machineId)}
            fresh
            onNotNow={() => {
              setAnsweredFor(machine.machineId);
              onOpenProjectPicker?.();
            }}
          />
        </div>
      )}
      {machine && onOpenProjectPicker && (
        <div className="flex items-center justify-between gap-2 pt-0.5 text-foreground">
          <span className="text-muted-foreground">Browse a remote folder or clone a repo to start a session.</span>
          <Button
            type="button"
            variant="accent"
            size="xs"
            disabled={openingProjectPicker}
            onClick={onOpenProjectPicker}
            data-testid="open-ssh-add-project"
            className="shrink-0 gap-1"
          >
            {openingProjectPicker ? <ProcessingMark tone="current" decorative className="size-3" /> : <FolderPlus className="size-3" />}
            Open project
          </Button>
        </div>
      )}
      {fallbackToManualPair && (
        <div
          data-testid="open-ssh-manual-pair-fallback"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline bg-well px-2.5 py-1.5 text-xs text-foreground"
        >
          <span className="min-w-0 flex-1 text-muted-foreground">
            {fallbackReason?.trim() || "This server runs an older terminalx-serve without automatic SSH pairing."}
          </span>
          {onManualPair && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onManualPair}
              data-testid="ssh-manual-pair-button"
              className="h-6 shrink-0 gap-1 px-2 text-xs"
            >
              Paste pairing code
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
