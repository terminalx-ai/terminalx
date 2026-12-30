import type { ContinuationContext } from "@terminalx/portable/continuation";
import type {
  MachineProject,
  TransferApplyResult,
  TransferBeginApplyParams,
  TransferChunk,
  TransferKind,
  TransferPackResult,
  WorkspaceRpcClient,
} from "@terminalx/portable/workspace";
import { openMachineDraft } from "@/components/session/MachineNewSession";
import { agent, api, invoke } from "@/lib/api";
import { findCloudWorkspace, getCloudCatalog } from "@/lib/cloudCatalog";
import { cloudConnectionInfo, connectedCloudClient } from "@/lib/cloudConnections";
import { isArchived, machineRunning } from "@/lib/cloudLifecycle";
import { cloudProviderLabel } from "@/lib/cloudProviders";
import { setDraft } from "@/lib/drafts";
import { getMachineCatalog } from "@/lib/machineCatalog";
import { getMachineConnections, refreshPairedMachines } from "@/lib/machineConnections";
import { ThisComputer } from "@/lib/platform";
import {
  addProject,
  getSessionStore,
  openCloudWorkspace,
  startCloudSessionIn,
  startMachineSessionIn,
  startSessionIn,
} from "@/lib/sessions";
import type { MachineConnectionState, PairedMachine } from "@/types/machines";
import { cloudProjectKey, cloudWorkspaceKey } from "@/types/target";

export type {
  TransferApplyResult,
  TransferBeginApplyParams,
  TransferChunk,
  TransferKind,
  TransferPackResult,
};

/** Deterministic cryptographic snapshot of a workspace working tree. */
export interface WorkingTreeFingerprint {
  headCommit?: string | null;
  branch?: string | null;
  dirty: boolean;
  trackedDirtyCount: number;
  untrackedCount: number;
  dirtyPaths: string[];
  treeDigest: string;
}

/** Structured fail-closed error returned when applying a transfer would clobber dirty target work. */
export interface AntiClobberConflict {
  code: "anti_clobber_conflict";
  targetPath: string;
  expectedFingerprint?: string | null;
  actualFingerprint: string;
  conflictingPaths: string[];
  reason: string;
}

export type SessionArtifactKind = "claudeTranscript" | "codexRollout" | "hiddenCheckpoint";

export interface SessionArtifactEntry {
  kind: SessionArtifactKind;
  relativePath: string;
  entryDigest: string;
  byteLen: number;
  scrubbedSecretCount: number;
}

export interface SessionArtifactsManifest {
  version: number;
  sourceTreeFingerprint?: WorkingTreeFingerprint | null;
  entries: SessionArtifactEntry[];
}

export interface FingerprintedTransferPackResult extends TransferPackResult {
  sourceTreeFingerprint?: WorkingTreeFingerprint | null;
  sessionArtifacts?: SessionArtifactsManifest | null;
  sessionArtifactsArchiveB64?: string | null;
}

export interface FingerprintedTransferBeginApplyParams extends TransferBeginApplyParams {
  targetProjectPath?: string;
  sourceTreeFingerprint?: WorkingTreeFingerprint | null;
  expectedTargetFingerprint?: string | null;
  forceOverwrite?: boolean;
  includeSessionArtifacts?: boolean;
  sessionArtifacts?: SessionArtifactsManifest | null;
  sessionArtifactsArchiveB64?: string | null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function asAntiClobberConflict(candidate: unknown): AntiClobberConflict | null {
  if (!candidate || typeof candidate !== "object") return null;
  const obj = candidate as Record<string, unknown>;
  if (
    obj.code === "anti_clobber_conflict" &&
    typeof obj.targetPath === "string" &&
    typeof obj.actualFingerprint === "string" &&
    isStringArray(obj.conflictingPaths) &&
    typeof obj.reason === "string"
  ) {
    return {
      code: "anti_clobber_conflict",
      targetPath: obj.targetPath,
      expectedFingerprint:
        typeof obj.expectedFingerprint === "string" || obj.expectedFingerprint === null
          ? obj.expectedFingerprint
          : undefined,
      actualFingerprint: obj.actualFingerprint,
      conflictingPaths: obj.conflictingPaths,
      reason: obj.reason,
    };
  }
  return null;
}

/** Type guard checking whether an error or RPC data payload is a structured AntiClobberConflict. */
export function isAntiClobberConflict(err: unknown): err is AntiClobberConflict {
  return asAntiClobberConflict(err) !== null;
}

function parseAntiClobberFromString(raw: string): AntiClobberConflict | null {
  if (!raw.includes("anti_clobber_conflict")) return null;
  const trimmed = raw.trim();
  const candidates: string[] = [];
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    candidates.push(trimmed);
  }
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const slice = raw.slice(start, end + 1);
    if (!candidates.includes(slice)) candidates.push(slice);
  }
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      const direct = asAntiClobberConflict(parsed);
      if (direct) return direct;
      if (parsed && typeof parsed === "object") {
        const fromData = asAntiClobberConflict((parsed as Record<string, unknown>).data);
        if (fromData) return fromData;
      }
    } catch {
      // Ignore malformed JSON slices and continue checking candidates.
    }
  }
  return null;
}

/**
 * Extracts a structured `AntiClobberConflict` from an error thrown by local Tauri IPC
 * (including serialized `{ code, message, data }` JSON strings) or remote
 * `WorkspaceRpcClient` (`err`, `err.data`, `err.cause`, or `err.message`).
 */
export function parseAntiClobberConflict(err: unknown): AntiClobberConflict | null {
  if (typeof err === "string") {
    return parseAntiClobberFromString(err);
  }
  const direct = asAntiClobberConflict(err);
  if (direct) return direct;
  if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    const fromData = asAntiClobberConflict(obj.data);
    if (fromData) return fromData;
    const fromCause = parseAntiClobberConflict(obj.cause);
    if (fromCause) return fromCause;
    if (typeof obj.message === "string") {
      const fromMessage = parseAntiClobberFromString(obj.message);
      if (fromMessage) return fromMessage;
    }
  }
  return null;
}

export const DEFAULT_TRANSFER_CHUNK_SIZE = 262_144;

export interface TransferProgress {
  phase: "packing" | "streaming" | "applying" | "handoff" | "done";
  message: string;
  transferredBytes?: number;
  totalBytes?: number;
  percent?: number;
}

export type TransferSource =
  | {
      kind: "local";
      path: string;
      projectName: string;
      branch?: string | null;
      sessionId?: string;
      tabId?: string;
    }
  | {
      kind: "machine";
      machineId: string;
      machineName: string;
      projectId?: string;
      projectName: string;
      branch?: string | null;
      sessionId?: string;
      tabId?: string;
      client: WorkspaceRpcClient;
    }
  | {
      kind: "cloud";
      orgId: string;
      workspaceId: string;
      workspaceName: string;
      projectName: string;
      branch?: string | null;
      sessionId?: string;
      tabId?: string;
      client: WorkspaceRpcClient;
    };

export type TransferDestination =
  | {
      kind: "local";
      destinationParent?: string;
      targetProjectPath?: string;
      createWorktree?: boolean;
      expectedTargetFingerprint?: string | null;
      forceOverwrite?: boolean;
    }
  | {
      kind: "machine";
      machineId: string;
      machineName: string;
      destinationParent?: string;
      targetProjectId?: string;
      createWorktree?: boolean;
      expectedTargetFingerprint?: string | null;
      forceOverwrite?: boolean;
      client: WorkspaceRpcClient;
    }
  | {
      kind: "cloud";
      orgId: string;
      workspaceId: string;
      workspaceName: string;
      destinationParent?: string;
      createWorktree?: boolean;
      expectedTargetFingerprint?: string | null;
      forceOverwrite?: boolean;
      client: WorkspaceRpcClient;
    };

export interface TransferProjectOptions {
  source: TransferSource;
  destination: TransferDestination;
  includeConversation?: boolean;
  includeSessionArtifacts?: boolean;
  /** When true, skips staging drafts and navigating to New Session (used by live cross-device handoff). */
  skipHandoffNavigation?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: TransferProgress) => void;
}

export interface TransferOutcome {
  projectName: string;
  worktreePath: string;
  branch: string | null;
  hasUncommitted: boolean;
  destinationKind: "local" | "machine" | "cloud";
  localProjectPath?: string;
  machineProject?: MachineProject;
  conversationCarried: boolean;
  continuationPrompt?: string;
  sourceTreeFingerprint?: WorkingTreeFingerprint | null;
  sessionArtifacts?: SessionArtifactsManifest | null;
}

export interface TransferTargetExistingProject {
  name: string;
  path?: string;
  projectId?: string;
}

export interface TransferTarget {
  /** Stable unique identifier: `"local"`, `"machine:<machineId>"`, or `"cloud:<orgId>:<workspaceId>"`. */
  id: string;
  kind: "local" | "machine" | "cloud";
  /** Display name (`This Mac`, paired machine name, or cloud workspace name). */
  name: string;
  /** Route or provider badge (`Local`, `SSH tunnel`, `Tailscale`, `Direct`, `Relay`, or provider label). */
  routeLabel: string;
  /** Cloud provider id (for icon/descriptor lookup) when `kind === "cloud"`. */
  provider?: string;
  /** True when the target is connected and supports `transfer/1` (always true for `local`). */
  available: boolean;
  /** Clear 1-line explanation when `available === false`. */
  reason?: string;
  /** Existing project with a matching name already on the target, if any. */
  existingProject?: TransferTargetExistingProject;
  /** Ready destination object when `available === true`, otherwise `null`. */
  destination: TransferDestination | null;
}

function abortError(): Error {
  const err = new Error("Transfer cancelled.");
  err.name = "AbortError";
  return err;
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function decodedBase64Length(b64: string): number {
  const trimmed = b64.trim();
  if (!trimmed) return 0;
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatStreamingMessage(transferredBytes: number, totalBytes: number, percent: number): string {
  return `Transferring ${formatBytes(transferredBytes)} / ${formatBytes(totalBytes)} (${percent}%)…`;
}

function sourceDisplayName(source: TransferSource): string {
  if (source.kind === "local") return ThisComputer;
  if (source.kind === "machine") return source.machineName;
  return source.workspaceName;
}

function destinationDisplayName(destination: TransferDestination): string {
  if (destination.kind === "local") return ThisComputer;
  if (destination.kind === "machine") return destination.machineName;
  return destination.workspaceName;
}

export function formatTransferredContinuationPrompt(
  context: ContinuationContext,
  sourceName: string,
  options: { hasUncommitted?: boolean } = {},
): string | null {
  const capture = context.partialCapture?.trim() ?? "";
  const lastPrompt = context.lastPrompt?.trim() ?? "";
  const lastUpdate = context.lastUpdate?.trim() ?? "";
  if (!capture && !lastPrompt && !lastUpdate) return null;

  const summary = options.hasUncommitted === false
    ? `This project and conversation were transferred from ${sourceName} with unpushed commits. Continue where it left off.`
    : `This project and conversation were transferred from ${sourceName} with unpushed commits and uncommitted changes. Continue where it left off.`;

  const sections: string[] = [summary];
  if (context.title?.trim()) {
    sections.push(`Prior conversation: ${context.title.trim()}`);
  }
  if (capture) {
    sections.push(`Recent conversation context:\n${capture}`);
  } else {
    if (lastPrompt) sections.push(`Last user prompt:\n${lastPrompt}`);
    if (lastUpdate) sections.push(`Last assistant update:\n${lastUpdate}`);
  }
  return sections.join("\n\n");
}

async function prepareTransferredContinuation(
  source: TransferSource,
  hasUncommitted: boolean,
): Promise<string | null> {
  if (!source.sessionId || !source.tabId) return null;
  try {
    let context: ContinuationContext;
    if (source.kind === "local") {
      context = await agent.prepareContinuation(source.sessionId, source.tabId, true);
    } else {
      context = await source.client.prepareContinuation(source.sessionId, source.tabId);
    }
    return formatTransferredContinuationPrompt(context, sourceDisplayName(source), { hasUncommitted });
  } catch {
    // Conversation handoff is best-effort: never fail the workspace file transfer when unavailable.
    return null;
  }
}

async function cancelOnSource(source: TransferSource, transferId: string): Promise<void> {
  try {
    if (source.kind === "local") {
      await api.transferCancelLocal(transferId);
    } else {
      await source.client.transferCancel(transferId);
    }
  } catch {
    /* ignore cleanup errors */
  }
}

async function cancelOnDestination(destination: TransferDestination, transferId: string): Promise<void> {
  try {
    if (destination.kind === "local") {
      await api.transferCancelLocal(transferId);
    } else {
      await destination.client.transferCancel(transferId);
    }
  } catch {
    /* ignore cleanup errors */
  }
}

/**
 * Orchestrates a bidirectional project & workspace transfer between any pair of
 * Local, Paired Machine (SSH / Tailscale / LAN / Relay), and Cloud / Dynamic Adapter
 * workspaces, streaming chunks in bounded pieces with guaranteed temp-file cleanup.
 */
export async function transferProject(opts: TransferProjectOptions): Promise<TransferOutcome> {
  const {
    source,
    destination,
    includeConversation = false,
    includeSessionArtifacts = false,
    skipHandoffNavigation = false,
    signal,
    onProgress,
  } = opts;
  const emit = (progress: TransferProgress) => {
    onProgress?.(progress);
  };

  let transferId: string | null = null;
  let destinationBegun = false;
  let destinationCommitted = false;

  try {
    checkAborted(signal);

    // Step 1: Pack on source
    emit({ phase: "packing", message: "Packing workspace…" });
    const pack: FingerprintedTransferPackResult = source.kind === "local"
      ? includeSessionArtifacts && typeof invoke === "function"
        ? await invoke<FingerprintedTransferPackResult>("transfer_pack_local", {
            path: source.path,
            includeSessionArtifacts: true,
            ...(source.sessionId !== undefined ? { sessionId: source.sessionId } : {}),
          })
        : await api.transferPackLocal(source.path)
      : source.kind === "machine"
        ? await source.client.transferPack({
            ...(source.projectId !== undefined ? { projectId: source.projectId } : {}),
            ...(source.sessionId !== undefined ? { sessionId: source.sessionId } : {}),
            ...(includeSessionArtifacts ? { includeSessionArtifacts: true } : {}),
          })
        : await source.client.transferPack({
            ...(source.sessionId !== undefined ? { sessionId: source.sessionId } : {}),
            ...(includeSessionArtifacts ? { includeSessionArtifacts: true } : {}),
          });

    transferId = pack.transferId;
    checkAborted(signal);

    const projectName = pack.projectName || source.projectName;
    const chunkSize = pack.chunkSize > 0 ? pack.chunkSize : DEFAULT_TRANSFER_CHUNK_SIZE;

    // Step 2: Begin apply on destination and stream chunks
    emit({
      phase: "streaming",
      message: formatStreamingMessage(0, pack.totalBytes, 0),
      transferredBytes: 0,
      totalBytes: pack.totalBytes,
      percent: 0,
    });

    const fingerprintFields = {
      ...(pack.sourceTreeFingerprint !== undefined
        ? { sourceTreeFingerprint: pack.sourceTreeFingerprint }
        : {}),
      ...(includeSessionArtifacts ? { includeSessionArtifacts: true } : {}),
      ...(includeSessionArtifacts && pack.sessionArtifacts !== undefined
        ? { sessionArtifacts: pack.sessionArtifacts }
        : {}),
      ...(includeSessionArtifacts && pack.sessionArtifactsArchiveB64 !== undefined
        ? { sessionArtifactsArchiveB64: pack.sessionArtifactsArchiveB64 }
        : {}),
      ...(destination.expectedTargetFingerprint !== undefined
        ? { expectedTargetFingerprint: destination.expectedTargetFingerprint }
        : {}),
      ...(destination.forceOverwrite !== undefined
        ? { forceOverwrite: destination.forceOverwrite }
        : {}),
    };

    if (destination.kind === "local") {
      const localReq: FingerprintedTransferBeginApplyParams = {
        transferId: pack.transferId,
        kind: pack.kind,
        projectName,
        ...(destination.destinationParent !== undefined ? { destinationParent: destination.destinationParent } : {}),
        ...(destination.targetProjectPath !== undefined ? { targetProjectPath: destination.targetProjectPath } : {}),
        branch: pack.branch,
        tip: pack.tip,
        snapshot: pack.snapshot,
        remoteUrl: pack.remoteUrl,
        totalBytes: pack.totalBytes,
        sha256: pack.sha256,
        ...fingerprintFields,
      };
      await api.transferBeginApplyLocal(localReq);
    } else {
      const remoteReq: FingerprintedTransferBeginApplyParams = {
        transferId: pack.transferId,
        kind: pack.kind,
        projectName,
        ...(destination.destinationParent !== undefined ? { destinationParent: destination.destinationParent } : {}),
        ...(destination.kind === "machine" && destination.targetProjectId !== undefined
          ? { targetProjectId: destination.targetProjectId }
          : {}),
        branch: pack.branch,
        tip: pack.tip,
        snapshot: pack.snapshot,
        remoteUrl: pack.remoteUrl,
        totalBytes: pack.totalBytes,
        sha256: pack.sha256,
        ...fingerprintFields,
      };
      await destination.client.transferBeginApply(remoteReq);
    }
    destinationBegun = true;

    let offset = 0;
    let eof = false;
    while (!eof) {
      checkAborted(signal);
      const chunk = source.kind === "local"
        ? await api.transferReadLocalChunk(pack.transferId, offset, chunkSize)
        : await source.client.transferReadChunk(pack.transferId, offset, chunkSize);
      checkAborted(signal);

      if (chunk.offset !== offset) {
        throw new Error(`Transfer chunk offset mismatch: expected ${offset}, received ${chunk.offset}.`);
      }

      const decodedLen = decodedBase64Length(chunk.dataB64);
      if (decodedLen > 0) {
        const written = destination.kind === "local"
          ? await api.transferWriteLocalChunk(pack.transferId, offset, chunk.dataB64)
          : await destination.client.transferWriteChunk(pack.transferId, offset, chunk.dataB64);
        const nextOffset = typeof written.receivedBytes === "number" ? written.receivedBytes : offset + decodedLen;
        if (nextOffset <= offset) {
          throw new Error("Transfer write did not advance byte offset.");
        }
        offset = nextOffset;
      } else if (!chunk.eof && offset < pack.totalBytes) {
        throw new Error("Transfer read returned an empty chunk before reaching end of payload.");
      }

      const percent = Math.min(100, Math.round((offset / Math.max(1, pack.totalBytes)) * 100));
      emit({
        phase: "streaming",
        message: formatStreamingMessage(offset, pack.totalBytes, percent),
        transferredBytes: offset,
        totalBytes: pack.totalBytes,
        percent,
      });

      eof = chunk.eof || (pack.totalBytes > 0 && offset >= pack.totalBytes);
    }

    checkAborted(signal);

    // Step 3: Commit apply on destination
    emit({
      phase: "applying",
      message: "Applying worktree & registering project…",
      transferredBytes: pack.totalBytes,
      totalBytes: pack.totalBytes,
      percent: 100,
    });

    let outcome: TransferOutcome;
    if (destination.kind === "local") {
      const applied = await api.transferCommitApplyLocal(pack.transferId, destination.createWorktree);
      destinationCommitted = true;
      outcome = {
        projectName: applied.projectName || projectName,
        worktreePath: applied.worktreePath,
        branch: applied.branch ?? pack.branch,
        hasUncommitted: pack.hasUncommitted,
        destinationKind: "local",
        localProjectPath: applied.projectPath,
        conversationCarried: false,
        ...(pack.sourceTreeFingerprint !== undefined ? { sourceTreeFingerprint: pack.sourceTreeFingerprint } : {}),
        ...(includeSessionArtifacts && pack.sessionArtifacts !== undefined ? { sessionArtifacts: pack.sessionArtifacts } : {}),
      };
    } else {
      const applied = await destination.client.transferCommitApply(pack.transferId, destination.createWorktree);
      destinationCommitted = true;
      outcome = {
        projectName: applied.project.name || projectName,
        worktreePath: applied.worktreePath,
        branch: applied.branch ?? pack.branch,
        hasUncommitted: pack.hasUncommitted,
        destinationKind: destination.kind,
        machineProject: applied.project,
        conversationCarried: false,
        ...(pack.sourceTreeFingerprint !== undefined ? { sourceTreeFingerprint: pack.sourceTreeFingerprint } : {}),
        ...(includeSessionArtifacts && pack.sessionArtifacts !== undefined ? { sessionArtifacts: pack.sessionArtifacts } : {}),
      };
    }

    // Step 4: Handoff — refresh destination catalog, carry optional conversation context, open in NewSessionView
    emit({
      phase: "handoff",
      message: "Opening transferred project…",
      transferredBytes: pack.totalBytes,
      totalBytes: pack.totalBytes,
      percent: 100,
    });

    if (destination.kind === "local" && outcome.localProjectPath) {
      await addProject(outcome.localProjectPath).catch(() => api.listProjects().catch(() => undefined));
    } else if (destination.kind === "machine") {
      await refreshPairedMachines().catch(() => undefined);
    }

    let continuationPrompt: string | null = null;
    if (includeConversation && source.sessionId && source.tabId) {
      continuationPrompt = await prepareTransferredContinuation(source, pack.hasUncommitted);
      if (continuationPrompt) {
        outcome.conversationCarried = true;
        outcome.continuationPrompt = continuationPrompt;
      }
    }

    if (!skipHandoffNavigation) {
      if (destination.kind === "local" && outcome.localProjectPath) {
        if (continuationPrompt) {
          setDraft(`transfer:${outcome.localProjectPath}`, continuationPrompt);
        }
        startSessionIn(outcome.localProjectPath, outcome.worktreePath);
      } else if (destination.kind === "machine" && outcome.machineProject) {
        if (continuationPrompt) {
          openMachineDraft(destination.machineId, { prompt: continuationPrompt });
        }
        startMachineSessionIn(destination.machineId, outcome.machineProject.projectId, {
          useWorktree: !outcome.hasUncommitted,
        });
      } else if (destination.kind === "cloud") {
        const item = findCloudWorkspace(getCloudCatalog(), destination.orgId, destination.workspaceId);
        const repoIdentity = item?.workspace.repositories?.[0]?.identity ?? null;
        if (repoIdentity) {
          startCloudSessionIn(cloudProjectKey(destination.orgId, repoIdentity));
        } else {
          openCloudWorkspace(cloudWorkspaceKey(destination.orgId, destination.workspaceId));
        }
      }
    }

    emit({
      phase: "done",
      message: `Transferred ${outcome.projectName} to ${destinationDisplayName(destination)}`,
      transferredBytes: pack.totalBytes,
      totalBytes: pack.totalBytes,
      percent: 100,
    });

    return outcome;
  } finally {
    if (transferId) {
      const cleanup: Promise<void>[] = [cancelOnSource(source, transferId)];
      if (destinationBegun && !destinationCommitted) {
        cleanup.push(cancelOnDestination(destination, transferId));
      }
      await Promise.allSettled(cleanup);
    }
  }
}

function machineRouteLabel(machine: PairedMachine, connState: MachineConnectionState | undefined): string {
  if (connState?.state === "direct") {
    if (connState.route.kind === "ssh-tunnel") return "SSH tunnel";
    if (connState.route.kind === "tailscale") return "Tailscale";
    if (machine.ssh && (!connState.route.endpoint || connState.route.endpoint.includes("127.0.0.1"))) {
      return "SSH tunnel";
    }
    return "Direct";
  }
  if (connState?.state === "relay") return "Relay";
  if (machine.ssh) return "SSH tunnel";
  if (machine.lastRoute?.kind === "ssh-tunnel") return "SSH tunnel";
  if (machine.lastRoute?.kind === "tailscale") return "Tailscale";
  if (machine.lastRoute?.kind === "lan" || machine.lastRoute?.kind === "direct" || machine.lastRoute?.kind === "local") return "Direct";
  if (machine.lastRoute?.kind === "relay") return "Relay";
  return "Paired machine";
}

function machineUnavailableReason(connState: MachineConnectionState | undefined, connectedWithoutTransfer: boolean): string {
  if (connectedWithoutTransfer) return "Update terminalx-serve on this machine to enable transfers";
  switch (connState?.state) {
    case "connecting":
    case "reconnecting":
      return "Connecting…";
    case "updating":
      return "Updating…";
    case "needsUpdate":
      return "Update terminalx-serve on this machine to enable transfers";
    case "accessRemoved":
      return "Access removed — pair again in Settings → Updates and devices → Machines and SSH";
    case "disconnected":
      return "Disconnected";
    default:
      return "Offline";
  }
}

/**
 * Discovers all possible transfer destinations across This Mac, paired machines
 * (SSH / Tailscale / LAN / Relay), and cloud / BYOC / dynamic adapter workspaces,
 * excluding the transfer source itself.
 */
export function listTransferTargets(exclude?: TransferSource | null): TransferTarget[] {
  const targets: TransferTarget[] = [];
  const wantedName = exclude?.projectName?.toLowerCase() ?? null;

  // 1. Local computer ("This Mac") — unless source is already local
  if (exclude?.kind !== "local") {
    const localProjects = getSessionStore().projects;
    const localMatch = wantedName
      ? localProjects.find((p) => !p.archived && p.name.toLowerCase() === wantedName)
      : undefined;
    targets.push({
      id: "local",
      kind: "local",
      name: ThisComputer,
      routeLabel: "Local",
      available: true,
      ...(localMatch ? { existingProject: { name: localMatch.name, path: localMatch.path } } : {}),
      destination: {
        kind: "local",
        ...(localMatch ? { targetProjectPath: localMatch.path } : {}),
      },
    });
  }

  // 2. Paired machines (SSH tunnel, Tailscale, LAN Direct, Relay)
  const machineStore = getMachineConnections();
  const machineCatalog = getMachineCatalog();
  const availableMachines: TransferTarget[] = [];
  const unavailableMachines: TransferTarget[] = [];

  for (const machine of machineStore.machines) {
    if (exclude?.kind === "machine" && exclude.machineId === machine.machineId) continue;
    const connState = machineStore.states[machine.machineId];
    const connection = machineStore.connections[machine.machineId] ?? null;
    const client = connection?.client ?? null;
    const isConnected = !!client && client.connection.state === "connected";
    const supportsTransfer = isConnected && client.hasCapability("transfer/1");
    const routeLabel = machineRouteLabel(machine, connState);

    const projects = machineCatalog.machines[machine.machineId]?.projects ?? [];
    const match = wantedName
      ? projects.find((p) => !p.archived && p.name.toLowerCase() === wantedName)
      : undefined;

    const target: TransferTarget = {
      id: `machine:${machine.machineId}`,
      kind: "machine",
      name: machine.name,
      routeLabel,
      available: supportsTransfer,
      ...(supportsTransfer ? {} : { reason: machineUnavailableReason(connState, isConnected && !supportsTransfer) }),
      ...(match ? { existingProject: { name: match.name, path: match.path, projectId: match.projectId } } : {}),
      destination: supportsTransfer && client
        ? {
            kind: "machine",
            machineId: machine.machineId,
            machineName: machine.name,
            ...(match ? { targetProjectId: match.projectId } : {}),
            client,
          }
        : null,
    };

    if (supportsTransfer) availableMachines.push(target);
    else unavailableMachines.push(target);
  }

  // 3. Cloud / BYOC / Dynamic Adapter workspaces
  const cloudCatalog = getCloudCatalog();
  const availableCloud: TransferTarget[] = [];
  const unavailableCloud: TransferTarget[] = [];

  for (const org of Object.values(cloudCatalog.orgs)) {
    for (const item of org.workspaces) {
      const ws = item.workspace;
      if (isArchived(ws) || ws.state === "destroyed") continue;
      if (exclude?.kind === "cloud" && exclude.orgId === ws.orgId && exclude.workspaceId === ws.id) continue;

      const key = cloudWorkspaceKey(ws.orgId, ws.id);
      const client = connectedCloudClient(key);
      const info = cloudConnectionInfo(key);
      const isConnected = !!client && client.connection.state === "connected";
      const supportsTransfer = isConnected && client.hasCapability("transfer/1");
      const routeLabel = cloudProviderLabel(ws.provider);

      let reason: string | undefined;
      if (!supportsTransfer) {
        if (isConnected) {
          reason = "Update workspace runtime to enable transfers";
        } else if (ws.state === "suspended") {
          reason = "Stopped";
        } else if (ws.state === "provisioning") {
          reason = "Starting…";
        } else if (ws.state === "attention-required") {
          reason = "Needs attention";
        } else if (info.state === "connecting" || info.state === "reconnecting" || info.state === "opening" || info.waking) {
          reason = "Connecting…";
        } else if (machineRunning(item)) {
          reason = "Open workspace to connect";
        } else {
          reason = "Offline";
        }
      }

      const repoMatch = wantedName
        ? ws.repositories?.find((repo) => {
            const candidate = (repo.fullName ?? repo.identity ?? "").split("/").pop();
            return candidate?.toLowerCase() === wantedName;
          })
        : undefined;

      const target: TransferTarget = {
        id: `cloud:${ws.orgId}:${ws.id}`,
        kind: "cloud",
        name: ws.name,
        routeLabel,
        provider: ws.provider,
        available: supportsTransfer,
        ...(reason ? { reason } : {}),
        ...(repoMatch ? { existingProject: { name: repoMatch.fullName ?? repoMatch.identity ?? ws.name } } : {}),
        destination: supportsTransfer && client
          ? {
              kind: "cloud",
              orgId: ws.orgId,
              workspaceId: ws.id,
              workspaceName: ws.name,
              client,
            }
          : null,
      };

      if (supportsTransfer) availableCloud.push(target);
      else unavailableCloud.push(target);
    }
  }

  return [...targets, ...availableMachines, ...availableCloud, ...unavailableMachines, ...unavailableCloud];
}
