import { useEffect, useRef, useState, type FormEvent } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { Check, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogScrollArea, DialogTitle } from "@/components/ui/dialog";
import { Section, StateWord } from "@/components/ui/page";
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
import { RootClaudeNotice } from "./RootClaudeNotice";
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

  const added = connectState.phase === "done" && !!connectState.machine;
  const keyName = identityFile.split("/").pop();
  const matchedInputHost = hosts.find((host) => host.alias === trimmedInput) ?? null;
  const parsedInputHost = matchedInputHost ? null : parseSshHostTarget(trimmedInput);
  const rootTargetHost =
    matchedInputHost?.user === "root"
      ? matchedInputHost.hostName || matchedInputHost.alias
      : parsedInputHost?.user === "root"
        ? parsedInputHost.host
        : null;
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent width="max-w-[520px]" layout="pinned" data-testid="open-ssh-host-dialog">
        <DialogHeader>
          <DialogTitle className="pe-8 text-heading font-semibold">Open SSH host</DialogTitle>
          <DialogDescription className="text-support text-muted-foreground">Any computer you can reach over SSH. TerminalX sets itself up there, then you pick a project on it.</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void handleSubmit(event)} className="flex shrink-0 items-center gap-2">
          <input
            type="text"
            value={input}
            onChange={(event) => {
              const nextValue = event.target.value;
              setInput(nextValue);
              if (connectState.phase === "failed" || connectState.phase === "hostKeyConfirm" || connectState.phase === "hostKeyChanged") {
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
            className="tx-field h-8 min-w-0 flex-1 rounded-[10px] bg-transparent px-3 text-body text-foreground outline-none placeholder:text-faint"
          />
          <Button type="submit" variant={added || connectState.phase === "hostKeyConfirm" ? "secondary" : "default"} busy={busy} disabled={!trimmedInput}>Connect</Button>
        </form>

        {rootTargetHost && (connectState.phase === "idle" || connectState.phase === "hostKeyConfirm") && (
          <RootClaudeNotice
            host={rootTargetHost}
            compact
            className="mt-3 shrink-0"
            testId="open-ssh-root-notice"
          />
        )}

        {(connectState.phase === "hostKeyConfirm" || connectState.phase === "hostKeyChanged") && (
          <SshHostKeyCard
            mode={connectState.phase === "hostKeyChanged" ? "changed" : "confirm"}
            inspection={connectState.inspection}
            onTrust={connectState.phase === "hostKeyConfirm" ? () => void executeConnectAndPair(connectState.payload, buildTrustHostKeyRequest(connectState.inspection)) : undefined}
            onCancel={() => setConnectState({ phase: "idle" })}
          />
        )}
        {connectState.phase !== "idle" && connectState.phase !== "hostKeyConfirm" && connectState.phase !== "hostKeyChanged" && (
          <ConnectStatusBanner
            state={connectState}
            openingProjectPicker={openingProjectPicker}
            onRetry={lastPayload ? () => void connectPayload(lastPayload) : undefined}
            onRetryTunnel={lastPayload && connectState.phase === "done" && connectState.result ? () => void openTunnelForResult(lastPayload, connectState.result!) : undefined}
            onDisconnectTunnel={(tunnelId) => void stopActiveTunnel(tunnelId)}
            onOpenProjectPicker={connectState.phase === "done" && connectState.machine ? () => void openProjectBrowserFor(connectState.machine!) : undefined}
            onManualPair={() => {
              if (onManualPair) onManualPair();
              else setManualPairExpanded(true);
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

        <h3 className="mt-5 shrink-0 text-body font-medium text-muted-foreground">From your SSH config</h3>
        <DialogScrollArea aria-label="SSH config" data-testid="open-ssh-host-list-scroll" className="-ms-2 mt-1 max-h-[280px]">
          {error && <p role="alert" className="px-2 py-2 text-body text-destructive">{error}</p>}
          {loading && hosts.length === 0 && !error && (
            <p role="status" className="flex items-center gap-2 px-2 py-2 text-support text-muted-foreground"><ProcessingMark tone="current" decorative className="size-3.5" />Reading your SSH config…</p>
          )}
          {!loading && hosts.length === 0 && !error && (
            <p className="px-2 py-2 text-support text-muted-foreground" data-testid="open-ssh-host-empty">No hosts are saved in {configPath ? shortSshConfigPath(configPath) : "~/.ssh/config"}. Type one above.</p>
          )}
          {hosts.length > 0 && (
            <ul aria-label="SSH config hosts">
              {hosts.map((host) => {
                const isActive = selectedAlias === host.alias || trimmedInput === host.alias;
                const isConnectingThis = busy && selectedAlias === host.alias;
                const address = host.hostName && host.hostName !== host.alias ? `${host.user ? `${host.user}@` : ""}${host.hostName}` : null;
                return (
                  <li key={host.alias}>
                    <button type="button" disabled={busy} onClick={() => void handleSelectHost(host)} data-testid="ssh-config-host-row" data-host={host.alias}
                      className={cn("flex h-9 w-full min-w-0 items-center gap-3 rounded-lg px-2 text-start outline-none enabled:hover:bg-(--control) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45 disabled:opacity-50", isActive && "bg-(--control)")}>
                      <span className="min-w-0 flex-1 truncate text-body text-foreground" data-testid="ssh-config-host-name">{host.alias}</span>
                      {isConnectingThis ? <ProcessingMark decorative className="size-3.5 shrink-0 text-muted-foreground" /> : address && <span className="min-w-0 truncate font-mono text-code text-faint">{address}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </DialogScrollArea>

        {/* Most hosts need neither: a key and another config file are for the few that do. */}
        <Section fold title="Key and config file" note={identityFile ? `Uses ${keyName}` : undefined} className="mt-3 shrink-0" defaultOpen={!!configPath}>
          <div className="grid gap-3 text-body">
            <div>
              <label htmlFor="ssh-identity-file" className="font-medium text-foreground">Identity file</label>
              <div className="mt-1.5 flex items-center gap-2">
                <span className="tx-field flex h-8 min-w-0 flex-1 items-center gap-1 rounded-[10px] ps-3 pe-1">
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
                    placeholder="~/.ssh/id_ed25519"
                    aria-label="Identity file"
                    data-testid="ssh-identity-file-input"
                    autoComplete="off"
                    spellCheck={false}
                    className="min-w-0 flex-1 bg-transparent font-mono text-code text-foreground outline-none placeholder:text-faint"
                  />
                  {identityFile && <Button size="icon-xs" variant="ghost" aria-label="Clear identity file" onClick={() => { setIdentityFile(""); setIdentityFileEdited(false); }}><X /></Button>}
                </span>
                <Button size="default" variant="secondary" disabled={busy} onClick={() => void chooseIdentityFile()} aria-label="Browse...">Browse…</Button>
              </div>
            </div>
            <div className="flex min-w-0 items-center gap-2">
              <span className="font-medium text-foreground">SSH config</span>
              <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground" data-testid="ssh-config-path" title={configPath ?? "~/.ssh/config"}>{shortSshConfigPath(configPath)}</span>
              {configPath && <Button size="xs" variant="ghost" onClick={resetDefaultConfig}>Use default</Button>}
              <Button size="xs" variant="ghost" onClick={() => void chooseConfigFile()} aria-label="Choose file…">Choose another…</Button>
            </div>
          </div>
        </Section>
        {filePickerError && <p role="alert" className="mt-2 text-body text-destructive">{filePickerError}</p>}
      </DialogContent>
    </Dialog>
  );
}

/** A command to run in a terminal, copied where it stands. */
function CommandLine({ command, label, copiedLabel }: { command: string; label: string; copiedLabel: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current != null) window.clearTimeout(timer.current); }, []);
  const copy = async () => {
    try { await copyText(command); } catch { return; }
    setCopied(true);
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="mt-2 flex items-center gap-1 rounded-[10px] bg-(--control) py-1 ps-3 pe-1">
      <code className="min-w-0 flex-1 truncate font-mono text-code text-foreground" title={command}>{command}</code>
      <Button size="xs" variant="ghost" onClick={() => void copy()} aria-label={copied ? copiedLabel : label}>{copied ? <><Check className="tx-tick" />Copied</> : "Copy"}</Button>
    </div>
  );
}

function Fingerprints({ inspection }: { inspection: SshHostKeyInspection }) {
  if (!inspection.fingerprints.length) return null;
  return (
    <ul className="mt-2 grid gap-1 text-body">
      {inspection.fingerprints.map((fp) => (
        <li key={`${fp.keyType}:${fp.sha256}`} className="min-w-0">
          <span className="text-muted-foreground">{fp.keyType}</span>
          <span className="block font-mono break-all text-foreground">{fp.sha256}</span>
        </li>
      ))}
    </ul>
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
  const place = <span className="font-mono text-foreground">{inspection.host}:{inspection.port}</span>;
  if (mode === "changed") {
    return (
      <div role="alert" data-testid="ssh-host-key-changed" data-tone="failed" className={cn("tx-notice tx-unfold mt-3 shrink-0 rounded-xl px-4 py-3 text-support text-muted-foreground", className)}>
        <p className="text-body font-medium text-destructive">Remote host key has changed</p>
        <p className="mt-0.5">{place} no longer answers with the key saved in <span className="font-mono">~/.ssh/known_hosts</span>. It may have been reinstalled, or something is answering in its place. TerminalX did not connect.</p>
        <Fingerprints inspection={inspection} />
        <p className="mt-3">If you reinstalled it, remove the old key in a terminal, then connect again:</p>
        <CommandLine command={remediationCommandFor(inspection)} label="Copy remediation command" copiedLabel="Remediation command copied" />
        <div className="mt-3 flex justify-end"><Button size="sm" variant="secondary" onClick={onCancel}>Cancel</Button></div>
      </div>
    );
  }
  return (
    <div role="region" aria-label="Verify SSH host key" data-testid="ssh-host-key-confirm" className={cn("tx-notice tx-unfold mt-3 shrink-0 rounded-xl px-4 py-3 text-support text-muted-foreground", className)}>
      <p className="text-body font-medium text-foreground">Is this your server?</p>
      <p className="mt-0.5">It is the first time this computer connects to {place}. Check that the server shows the same fingerprint.</p>
      <Fingerprints inspection={inspection} />
      <div className="mt-3 flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
        {onTrust && <Button size="sm" onClick={onTrust}>Trust and connect</Button>}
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
    <div data-testid="ssh-inline-manual-pair" className="tx-unfold mt-3 shrink-0 text-support text-muted-foreground">
      <p>On the server, run <code className="font-mono text-foreground">terminalx-serve pair</code>. Paste the code it prints here.</p>
      <div className="mt-2 flex items-center gap-2">
        <input
          type="text"
          value={pairing.code}
          onChange={(event) => void pairing.changeCode(event.target.value)}
          placeholder={`${MACHINE_CODE_PREFIX}...`}
          aria-label="Pairing code"
          autoComplete="off"
          spellCheck={false}
          className="tx-field h-8 min-w-0 flex-1 rounded-[10px] bg-transparent px-3 font-mono text-code text-foreground outline-none placeholder:text-faint"
        />
        <Button variant="ghost" onClick={() => { pairing.cancel(); onCancel(); }}>Cancel</Button>
        <Button busy={waiting} disabled={!pairing.inspected} onClick={() => pairing.ask()}>Pair</Button>
      </div>
      {inspecting && <p role="status" className="mt-1.5">Checking the code…</p>}
      {pairing.inspected && <p className="mt-1.5">{pairing.inspected.machine.name}, fingerprint <span className="font-mono text-foreground">{pairing.inspected.fingerprint}</span></p>}
      {errorText && <p role="alert" className="mt-1.5 text-destructive">{errorText}</p>}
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
  const statusProps = { "data-testid": "open-ssh-connect-status", className: "tx-unfold mt-3 shrink-0 text-support text-muted-foreground" } as const;
  if (state.phase === "inspecting" || state.phase === "connecting") {
    return (
      <div role="status" data-connect-status={state.phase} {...statusProps}>
        <StateWord tone="working" live>{state.phase === "inspecting" ? `Checking that ${state.label} is who it says…` : state.detail ?? `Connecting to ${state.label}…`}</StateWord>
      </div>
    );
  }
  if (state.phase === "failed") {
    return <div role="alert" data-connect-status="error" {...statusProps}><p className="break-words text-destructive">{state.message}</p></div>;
  }

  const status = state.result?.status ?? "ready";
  const isOk = status === "ready" || status === "adopted";
  const isError = status === "error";
  const { tunnel, tunnelError, machine, fallbackToManualPair, fallbackReason } = state;
  const asksOldCopy = !!machine && answeredFor !== machine.machineId && asksAtConnect(machine, isOldCopy(state.result));

  if (status === "needUpload") {
    return (
      <div role="status" data-connect-status="needUpload" {...statusProps}>
        <StateWord tone="attention">{STATUS_LABELS.needUpload}</StateWord>
        <p className="mt-0.5 ps-3">{needUploadDetail(state.result?.message)}</p>
        <CommandLine command={INSTALL_COMMAND} label="Copy install command" copiedLabel="Install command copied" />
        {onRetry && <div className="mt-2 flex justify-end"><Button size="sm" variant="secondary" onClick={onRetry}>Retry</Button></div>}
      </div>
    );
  }
  return (
    <div role={isError || tunnelError ? "alert" : "status"} data-connect-status={status} {...statusProps}>
      <div className="flex min-h-7 items-center gap-3">
        <div className="min-w-0 flex-1">
          <StateWord tone={isError || tunnelError ? "failed" : isOk ? "done" : "neutral"}>{machine ? `${machine.name} is connected` : STATUS_LABELS[status]}</StateWord>
          <p className="ps-3 break-words">{machine ? "It is in the sidebar, under Machines. Next, pick a project on it." : state.result?.message ? deployMessage(state.result.message) : state.label}</p>
        </div>
        {isError && onRetry && <Button size="sm" variant="secondary" onClick={onRetry}>Retry</Button>}
        {machine && onOpenProjectPicker && <Button size="sm" variant={asksOldCopy ? "secondary" : "default"} busy={!!openingProjectPicker} onClick={onOpenProjectPicker} data-testid="open-ssh-add-project">Open project</Button>}
      </div>
      {tunnel && (
        <div data-testid="open-ssh-tunnel-status" className="mt-1 flex items-center gap-2 ps-3">
          <span className="min-w-0 flex-1 truncate" title={tunnel.endpoint}>
            Tunnel <span className="font-mono">127.0.0.1:{tunnel.localPort} → :{tunnel.remotePort}</span>{tunnel.health.ok ? `, answers in ${tunnel.health.latencyMs} ms` : ""}
          </span>
          {onDisconnectTunnel && <Button size="xs" variant="ghost" onClick={() => onDisconnectTunnel(tunnel.tunnelId)} aria-label={`Disconnect ${tunnel.target}`}>Disconnect</Button>}
        </div>
      )}
      {machine && asksOldCopy && (
        <div className="mt-3 text-foreground">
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
      {fallbackToManualPair && (
        <div data-testid="open-ssh-manual-pair-fallback" className="mt-1 flex items-center gap-3 ps-3">
          <span className="min-w-0 flex-1">{fallbackReason?.trim() || "This server has an older TerminalX that cannot pair over SSH by itself."}</span>
          {onManualPair && <Button size="sm" variant="secondary" onClick={onManualPair} data-testid="ssh-manual-pair-button">Paste pairing code</Button>}
        </div>
      )}
      {tunnelError && (
        <div className="mt-1 flex items-center gap-3 ps-3">
          <span className="min-w-0 flex-1 break-words text-destructive">SSH tunnel failed: {tunnelError}</span>
          {onRetryTunnel && <Button size="sm" variant="secondary" onClick={onRetryTunnel}>Retry tunnel</Button>}
        </div>
      )}
      {isOk && (state.result?.remoteIsRoot || machine?.runsAs?.root) && (
        <RootClaudeNotice
          fallback={machine?.runsAs?.claudeRootFallback}
          host={parseSshHostTarget(state.result?.target ?? "")?.host ?? machine?.name}
          compact
          className="mt-2.5"
          testId="open-ssh-connected-root-notice"
        />
      )}
    </div>
  );
}
