import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { FS_PART_BYTES, isConflict, readRemoteFile, statRemote, writeRemoteFile } from "@terminalx/portable/workspaceFiles";
import {
  isMirrorManifestNotModified,
  MIRROR_FETCH_CONCURRENCY,
  MIRROR_MULTIPART_UPLOAD_CONCURRENCY,
  MIRROR_UPLOAD_CONCURRENCY,
  readMirrorManifest,
  RemoteParentCache,
  runBoundedConcurrency,
  type MirrorManifest,
} from "@terminalx/portable/workspaceMirror";
import {
  api,
  type CloudMirrorDivergence,
  type CloudMirrorManifestInput,
  type CloudMirrorRevision,
  type CloudSyncConflict,
  type CloudSyncConflictChoice,
  type CloudSyncLocalConflictFile,
  type CloudSyncOp,
  type CloudSyncQueueChangedEvent,
} from "@/lib/api";
import { connectedCloudClient, onCloudConnected, type CloudTarget } from "@/lib/cloudConnections";
import { getPrefs } from "@/lib/prefs";
import { cloudWorkspaceKey } from "@/types/target";

/**
 * The sync loop of a cloud workspace's local mirror / two-way synced folder
 * (PRO-25, PRO-139, PRO-143, docs/CLOUD-MIRROR.md).
 *
 * It never opens anything. It runs on a connection that is already open for
 * another reason (`onCloudConnected`) and stops polling when that connection
 * goes away. It takes no connection lease, so it neither wakes a stopped
 * workspace nor keeps a running one's connection open; a workspace that is
 * not connected is `paused`.
 *
 * When the signed-in user has write/manage rights (`authority === "manage"` and
 * manager role when sharing applies), local edits in the synced folder are
 * watched by Rust (`cloud_sync.rs`), persisted in an offline upload queue, and
 * flushed back to the cloud via `fs.writePart` / `fs.write` (with `expectedEtag`),
 * `fs.rename`, `fs.delete`, and `fs.mkdir`. Conflicts pause only the conflicted
 * files while all other files keep syncing. Viewers stay strictly one-way.
 */

export type CloudMirrorPhase =
  /** Not turned on for this workspace on this computer. */
  | "off"
  /** On, but the workspace is not connected: nothing is read until it is. */
  | "paused"
  /** On and connected; preparing initial sync. */
  | "queued"
  | "syncing"
  | "synced"
  /** One or more files changed in both places; paused per file while others stay in sync. */
  | "conflicts"
  | "failed"
  /** Local changes (one-way mode): nothing is written until the person resolves them. */
  | "diverged"
  /** The workspace's runtime is from before mirrors. */
  | "unsupported";

export type CloudMirrorMode = "two-way" | "one-way";

export interface CloudMirrorState {
  phase: CloudMirrorPhase;
  /** Whether this attachment can upload local edits back to the workspace. */
  mode: CloudMirrorMode;
  /** Where the files are on this computer, once known. */
  root: string | null;
  /** The last sync published in full. Kept through failures and divergence. */
  revision: CloudMirrorRevision | null;
  progress: { files: number; totalFiles: number; bytes: number; totalBytes: number } | null;
  diverged: CloudMirrorDivergence[];
  divergedTotal: number;
  /** Conflicted files paused individually while other files keep syncing (PRO-143). */
  conflicts: CloudSyncConflict[];
  /** Local edits queued for upload (including edits made while offline). */
  pendingUploads: number;
  error: string | null;
  /** Files the workspace has that the mirror leaves out, by reason. */
  skipped: Record<string, number> | null;
}

export interface CloudSyncConflictPreview {
  path: string;
  kind: CloudSyncConflict["kind"];
  local: CloudSyncLocalConflictFile;
  cloud: {
    exists: boolean;
    binary: boolean;
    text: string | null;
    size: number;
    etag: string | null;
    version: string | null;
  };
}

const OFF: CloudMirrorState = {
  phase: "off",
  mode: "one-way",
  root: null,
  revision: null,
  progress: null,
  diverged: [],
  divergedTotal: 0,
  conflicts: [],
  pendingUploads: 0,
  error: null,
  skipped: null,
};

/** A scan when the workspace connects, then one this often while it stays connected. */
export const MIRROR_SCAN_MS = 30_000;

interface Running {
  target: CloudTarget;
  client: WorkspaceRpcClient;
  writable: boolean;
  ready: Promise<void>;
  timer: ReturnType<typeof setInterval>;
  abort: AbortController;
  scanning: Promise<void> | null;
  flushing: Promise<void> | null;
  /** The manifest the last plan was made for, for `resolve`. */
  manifest: CloudMirrorManifestInput | null;
  /** Set when a scan fails mid-way so the next retry always fetches a full manifest. */
  lastSyncFailed: boolean;
  /** Set after a local divergence resolution so the next scan fetches a full manifest to re-plan. */
  forceFullManifest: boolean;
  /** Per-batch cache of ensured remote parent directories, cleared on batch end and stop. */
  remoteParents: RemoteParentCache;
  /** Serializes local `mirror.json` / `queue.json` mutations across concurrent upload workers. */
  localSyncLock: Promise<void> | null;
}

const states = new Map<string, CloudMirrorState>();
const running = new Map<string, Running>();
const listeners = new Set<() => void>();
/** Workspaces the user explicitly turned off during this session (never auto-re-enabled). */
const explicitlyDisabled = new Set<string>();
/** Last cloud etag observed while previewing a conflict, for optimistic concurrency on Keep local. */
const conflictPreviewEtags = new Map<string, string | null>();

function publish(key: string, patch: Partial<CloudMirrorState>) {
  states.set(key, { ...(states.get(key) ?? OFF), ...patch });
  for (const listener of listeners) listener();
}

export function cloudMirrorState(key: string): CloudMirrorState {
  return states.get(key) ?? OFF;
}

export function subscribeCloudMirrors(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCloudMirror(orgId: string, workspaceId: string): CloudMirrorState {
  const key = cloudWorkspaceKey(orgId, workspaceId);
  return useSyncExternalStore(subscribeCloudMirrors, () => cloudMirrorState(key), () => OFF);
}

/**
 * Only a connected `manage` attachment (and manager role on a shared workspace)
 * may upload local edits back to the workspace. Viewers stay strictly one-way.
 */
export function canWriteWorkspace(client: WorkspaceRpcClient): boolean {
  const connection = (client as { connection?: WorkspaceRpcClient["connection"] }).connection;
  if (!connection || connection.state !== "connected") return false;
  if (connection.authority !== "manage") return false;
  if (connection.you && connection.you.role !== "manager") return false;
  return true;
}

function messageOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error && typeof (error as { message: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return "The mirror could not be updated.";
}

function errorCodeOf(error: unknown): string | null {
  if (error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return null;
}

function isConflictError(error: unknown): boolean {
  return (typeof isConflict === "function" && isConflict(error)) || errorCodeOf(error) === "conflict";
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  return btoa(binary);
}

function decodeBase64(dataB64: string): Uint8Array {
  const binary = atob(dataB64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function inputOf(manifest: MirrorManifest): CloudMirrorManifestInput {
  return { manifestId: manifest.manifestId, repositories: manifest.repositories, entries: manifest.entries, truncated: manifest.truncated };
}

class AsyncSemaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

/** Serialize local queue/ownership file mutations so concurrent uploads never race on disk. */
function withLocalSyncLock<T>(run: Running, fn: () => Promise<T>): Promise<T> {
  const previous = run.localSyncLock;
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  run.localSyncLock = current;
  const finish = () => {
    if (run.localSyncLock === current) run.localSyncLock = null;
    release();
  };
  const promise = previous ? previous.then(fn) : fn();
  promise.then(finish, finish);
  return promise;
}

/** Write a file, gating only large multi-part uploads to stay under the runtime's per-device cap. */
function writeRemoteBounded(
  client: WorkspaceRpcClient,
  path: string,
  bytes: Uint8Array,
  expectedEtag: string | null,
  multipartLimit: AsyncSemaphore,
) {
  if (bytes.length > FS_PART_BYTES) {
    return multipartLimit.run(() => writeRemoteFile(client, path, bytes, expectedEtag));
  }
  return writeRemoteFile(client, path, bytes, expectedEtag);
}

/** Execute one queued upload operation over `fs/1`. On `expectedEtag` conflict, pauses only this path. */
async function pushOp(target: CloudTarget, run: Running, op: CloudSyncOp, multipartLimit: AsyncSemaphore): Promise<void> {
  const { orgId, workspaceId } = target;
  const key = cloudWorkspaceKey(orgId, workspaceId);
  if (op.kind === "mkdir") {
    await run.remoteParents.ensureDir(run.client, op.path);
    await withLocalSyncLock(run, async () => {
      const remaining = await api.cloudSyncAck(orgId, workspaceId, op);
      publish(key, { pendingUploads: remaining });
    });
    return;
  }
  if (op.kind === "rename") {
    await run.remoteParents.ensureParents(run.client, op.to);
    try {
      await run.client.mutate("fs.rename", { from: op.from, to: op.to });
    } catch (error) {
      if (isConflictError(error)) {
        await withLocalSyncLock(run, async () => {
          const conflicts = (await api.cloudSyncRecordConflict?.(orgId, workspaceId, op.to, "in-the-way", null, null)) ?? cloudMirrorState(key).conflicts;
          publish(key, { conflicts, phase: conflicts.length > 0 ? "conflicts" : cloudMirrorState(key).phase });
        });
        return;
      }
      throw error;
    }
    run.remoteParents.invalidate(op.from);
    run.remoteParents.invalidate(op.to);
    await withLocalSyncLock(run, async () => {
      const remaining = await api.cloudSyncAck(orgId, workspaceId, op);
      publish(key, { pendingUploads: remaining });
    });
    return;
  }
  if (op.kind === "delete") {
    try {
      await run.client.mutate("fs.delete", { path: op.path });
    } catch (error) {
      if (errorCodeOf(error) !== "not_found") throw error;
    }
    run.remoteParents.invalidate(op.path);
    await withLocalSyncLock(run, async () => {
      const remaining = await api.cloudSyncAck(orgId, workspaceId, op);
      publish(key, { pendingUploads: remaining });
    });
    return;
  }
  // `write`: read verified local bytes and upload with `expectedEtag`.
  let payload;
  try {
    payload = await api.cloudSyncReadUpload(orgId, workspaceId, op.path);
  } catch {
    // File was deleted or became ignored before upload; drop stale queue item.
    await withLocalSyncLock(run, async () => {
      const remaining = await api.cloudSyncAck(orgId, workspaceId, op);
      publish(key, { pendingUploads: remaining });
    });
    return;
  }
  const bytes = decodeBase64(payload.dataB64);
  if (payload.expectedEtag === null) {
    await run.remoteParents.ensureParents(run.client, payload.path);
  }
  let written;
  try {
    written = await writeRemoteBounded(run.client, payload.path, bytes, payload.expectedEtag, multipartLimit);
  } catch (error) {
    if (errorCodeOf(error) === "not_found") {
      run.remoteParents.invalidateParents(payload.path);
      await run.remoteParents.ensureParents(run.client, payload.path);
      written = await writeRemoteBounded(run.client, payload.path, bytes, payload.expectedEtag, multipartLimit);
    } else if (isConflictError(error)) {
      // Distinguish "Deleted in the cloud, edited here" from a dual modification.
      let kind: CloudSyncConflict["kind"] = payload.expectedEtag === null ? "in-the-way" : "modified-both";
      let cloudEtag: string | null = null;
      let cloudVersion: string | null = null;
      try {
        const stat = await statRemote(run.client, payload.path, { etag: true });
        cloudEtag = stat.etag ?? null;
        cloudVersion = stat.version ?? null;
      } catch (statError) {
        if (errorCodeOf(statError) === "not_found") {
          kind = "deleted-in-cloud-edited-here";
        }
      }
      await withLocalSyncLock(run, async () => {
        const conflicts = (await api.cloudSyncRecordConflict?.(orgId, workspaceId, payload.path, kind, cloudEtag, cloudVersion)) ?? [
          ...cloudMirrorState(key).conflicts.filter((item) => item.path !== payload.path),
          {
            path: payload.path,
            kind,
            baseEtag: payload.expectedEtag,
            localEtag: payload.etag,
            cloudEtag,
            cloudVersion,
            detectedAtMs: Date.now(),
          },
        ];
        const remaining = Math.max(0, cloudMirrorState(key).pendingUploads - 1);
        publish(key, { conflicts, pendingUploads: remaining, phase: conflicts.length > 0 ? "conflicts" : cloudMirrorState(key).phase });
      });
      return;
    } else {
      throw error;
    }
  }
  await withLocalSyncLock(run, async () => {
    const remaining = await api.cloudSyncAck(orgId, workspaceId, op, {
      etag: written.etag,
      version: written.version,
      size: written.size,
    });
    publish(key, { pendingUploads: remaining });
  });
}

function isSameOrAncestor(parent: string, child: string): boolean {
  return parent === child || child.startsWith(`${parent}/`);
}

/** Flush queued local-to-cloud operations for a writable workspace. Never runs for viewers. */
async function flushUploads(target: CloudTarget, run: Running, options: { scan?: boolean } = {}): Promise<void> {
  if (!run.writable) return;
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  const { signal } = run.abort;
  if (signal.aborted) return;

  const work = async () => {
    await run.ready;
    if (signal.aborted) return;
    const ops = options.scan
      ? await api.cloudSyncScan(target.orgId, target.workspaceId)
      : await api.cloudSyncQueue(target.orgId, target.workspaceId);
    if (signal.aborted || !Array.isArray(ops)) return;
    publish(key, { pendingUploads: ops.length });
    if (ops.length === 0) return;

    const multipartLimit = new AsyncSemaphore(MIRROR_MULTIPART_UPLOAD_CONCURRENCY);
    // Scope the remote parent directory cache to this upload batch (and clear on stop).
    run.remoteParents.clear();

    const runBatch = (batch: CloudSyncOp[]) => {
      if (batch.length === 1) return pushOp(target, run, batch[0], multipartLimit);
      return runBoundedConcurrency(batch, { concurrency: MIRROR_UPLOAD_CONCURRENCY, signal }, (op) =>
        pushOp(target, run, op, multipartLimit),
      );
    };

    try {
      let waveMkdirs: CloudSyncOp[] = [];
      let waveWrites: CloudSyncOp[] = [];
      const waveMkdirPaths = new Set<string>();
      const waveWritePaths = new Set<string>();

      const drainWave = async () => {
        const mkdirs = waveMkdirs;
        const writes = waveWrites;
        waveMkdirs = [];
        waveWrites = [];
        waveMkdirPaths.clear();
        waveWritePaths.clear();
        if (mkdirs.length > 0) await runBatch(mkdirs);
        if (!signal.aborted && writes.length > 0) await runBatch(writes);
      };

      for (const op of ops) {
        if (signal.aborted) return;
        if (op.kind === "mkdir") {
          const collides =
            waveMkdirPaths.has(op.path) ||
            [...waveWritePaths].some((writePath) => isSameOrAncestor(writePath, op.path));
          if (collides && (waveMkdirs.length > 0 || waveWrites.length > 0)) await drainWave();
          if (signal.aborted) return;
          waveMkdirs.push(op);
          waveMkdirPaths.add(op.path);
          continue;
        }
        if (op.kind === "write") {
          const collides =
            waveWritePaths.has(op.path) ||
            [...waveMkdirPaths].some((dirPath) => isSameOrAncestor(op.path, dirPath));
          if (collides && (waveMkdirs.length > 0 || waveWrites.length > 0)) await drainWave();
          if (signal.aborted) return;
          waveWrites.push(op);
          waveWritePaths.add(op.path);
          continue;
        }
        // `rename` and `delete` act as ordering barriers so structural changes preserve queue order.
        if (waveMkdirs.length > 0 || waveWrites.length > 0) await drainWave();
        if (signal.aborted) return;
        await pushOp(target, run, op, multipartLimit);
      }
      if (waveMkdirs.length > 0 || waveWrites.length > 0) await drainWave();
    } finally {
      run.remoteParents.clear();
    }
  };

  run.flushing ??= work().finally(() => {
    run.flushing = null;
  });
  await run.flushing;
}

/** One scan: flush queued local edits (if writable), then pull the remote manifest. */
async function scan(target: CloudTarget, run: Running): Promise<void> {
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  const { orgId, workspaceId } = target;
  const { signal } = run.abort;
  try {
    await run.ready;
    if (signal.aborted) return;
    if (!run.client.hasCapability("mirror/1")) {
      publish(key, { phase: "unsupported", progress: null, error: null });
      return;
    }
    // Two-way mode: push queued local edits (including offline edits) before reading manifest.
    if (run.writable && cloudMirrorState(key).revision) {
      await flushUploads(target, run, { scan: true });
      if (signal.aborted) return;
    }
    // Only send `knownManifestId` when we have a validated last-applied revision
    // and no prior failure or divergence resolution requires a full manifest.
    const knownManifestId =
      !run.lastSyncFailed && !run.forceFullManifest ? (cloudMirrorState(key).revision?.manifestId ?? undefined) : undefined;
    let manifestResult = await readMirrorManifest(run.client, knownManifestId ? { signal, knownManifestId } : { signal });
    if (signal.aborted) return;

    if (isMirrorManifestNotModified(manifestResult)) {
      if (cloudMirrorState(key).revision?.manifestId === manifestResult.manifestId) {
        const local = await api.cloudMirrorCheck(orgId, workspaceId);
        if (signal.aborted) return;
        if (local.divergedTotal > 0) {
          if (run.writable) {
            // Two-way mode: upload local edits and re-verify cleanly.
            await flushUploads(target, run, { scan: true });
            if (signal.aborted) return;
          } else {
            run.lastSyncFailed = false;
            publish(key, { phase: "diverged", progress: null, diverged: local.diverged, divergedTotal: local.divergedTotal, error: null });
            return;
          }
        }
        if (!local.discarded) {
          run.lastSyncFailed = false;
          run.forceFullManifest = false;
          const activeConflicts = cloudMirrorState(key).conflicts;
          publish(key, {
            phase: activeConflicts.length > 0 ? "conflicts" : "synced",
            progress: null,
            diverged: [],
            divergedTotal: 0,
            error: null,
          });
          return;
        }
      }
      // Discarded paths or a changed local revision require the full manifest to plan and fetch.
      manifestResult = await readMirrorManifest(run.client, { signal });
      if (signal.aborted) return;
    }

    const manifest = manifestResult;
    const input = inputOf(manifest);
    run.manifest = input;
    const skipped: Record<string, number> = { ...manifest.skipped };
    const sizes = new Map(manifest.entries.map((entry) => [entry.path, entry.size]));
    if (manifest.truncated) {
      run.lastSyncFailed = true;
      publish(key, {
        phase: "failed",
        progress: null,
        skipped,
        error: "The VM has more files than a mirror holds (50,000). Exclude folders in .terminalx-mirror-ignore.",
      });
      return;
    }
    // The workspace has not changed since the last published sync: only
    // local changes can matter, and those need no manifest.
    if (cloudMirrorState(key).revision?.manifestId === manifest.manifestId) {
      const local = await api.cloudMirrorCheck(orgId, workspaceId);
      if (signal.aborted) return;
      if (local.divergedTotal > 0) {
        if (run.writable) {
          // Two-way mode: upload local edits and re-verify cleanly.
          await flushUploads(target, run, { scan: true });
          if (signal.aborted) return;
        } else {
          run.lastSyncFailed = false;
          publish(key, { phase: "diverged", progress: null, diverged: local.diverged, divergedTotal: local.divergedTotal, skipped, error: null });
          return;
        }
      }
      // Discarded paths are no divergence, and what is on disk is still what was discarded:
      // the mirror is in sync only once the plan below has put the workspace's files back.
      if (!local.discarded) {
        run.lastSyncFailed = false;
        run.forceFullManifest = false;
        const activeConflicts = cloudMirrorState(key).conflicts;
        publish(key, {
          phase: activeConflicts.length > 0 ? "conflicts" : "synced",
          progress: null,
          diverged: [],
          divergedTotal: 0,
          skipped,
          error: null,
        });
        return;
      }
    }
    const plan = await api.cloudMirrorPlan(orgId, workspaceId, input);
    if (signal.aborted) return;
    // What this computer left out on top of what the workspace did.
    for (const [reason, count] of Object.entries(plan.refused)) skipped[reason] = (skipped[reason] ?? 0) + count;
    const planConflicts = plan.conflicts ?? cloudMirrorState(key).conflicts;
    if (plan.divergedTotal > 0) {
      run.lastSyncFailed = false;
      publish(key, { phase: "diverged", progress: null, diverged: plan.diverged, divergedTotal: plan.divergedTotal, conflicts: planConflicts, skipped, error: null });
      return;
    }
    if (plan.upToDate) {
      run.lastSyncFailed = false;
      run.forceFullManifest = false;
      publish(key, {
        phase: planConflicts.length > 0 ? "conflicts" : "synced",
        progress: null,
        diverged: [],
        divergedTotal: 0,
        conflicts: planConflicts,
        skipped,
        error: null,
      });
      return;
    }
    const etags: Record<string, string> = {};
    let completed = 0;
    let bytes = 0;
    publish(key, {
      phase: "syncing",
      diverged: [],
      divergedTotal: 0,
      conflicts: planConflicts,
      skipped,
      error: null,
      progress: { files: 0, totalFiles: plan.fetch.length, bytes: 0, totalBytes: plan.fetchBytes },
    });
    await runBoundedConcurrency(plan.fetch, { concurrency: MIRROR_FETCH_CONCURRENCY, signal }, async (path, _index, fetchSignal) => {
      const size = sizes.get(path) ?? 0;
      const file = await readRemoteFile(run.client, path, { signal: fetchSignal, maxBytes: size });
      if (fetchSignal.aborted || signal.aborted) return;
      await api.cloudMirrorStage(orgId, workspaceId, path, base64(file.bytes), size, file.etag);
      etags[path] = file.etag;
      completed += 1;
      bytes += file.bytes.length;
      publish(key, { progress: { files: completed, totalFiles: plan.fetch.length, bytes, totalBytes: plan.fetchBytes } });
    });
    if (signal.aborted) return;
    const published = await api.cloudMirrorPublish(orgId, workspaceId, input, etags);
    const nextConflicts = published.conflicts ?? published.status.conflicts ?? planConflicts;
    if (published.divergedTotal > 0) {
      run.lastSyncFailed = false;
      publish(key, {
        phase: "diverged",
        progress: null,
        diverged: published.diverged,
        divergedTotal: published.divergedTotal,
        conflicts: nextConflicts,
        revision: published.status.revision,
      });
      return;
    }
    run.lastSyncFailed = false;
    run.forceFullManifest = false;
    if (published.takenBack > 0) skipped.onDisk = (skipped.onDisk ?? 0) + published.takenBack;
    publish(key, {
      phase: nextConflicts.length > 0 ? "conflicts" : "synced",
      progress: null,
      diverged: [],
      divergedTotal: 0,
      conflicts: nextConflicts,
      revision: published.status.revision,
      root: published.status.root,
      error: null,
      skipped,
    });
  } catch (error) {
    if (signal.aborted) return;
    // Mark failed so the next retry requests a full manifest instead of trusting `knownManifestId`.
    run.lastSyncFailed = true;
    // The last successful revision stays: a failed sync changed nothing that was published.
    publish(key, { phase: "failed", progress: null, error: messageOf(error) });
  }
}

function scanNow(target: CloudTarget, run: Running): Promise<void> {
  // One scan at a time per workspace; a tick during a scan is dropped.
  run.scanning ??= scan(target, run).finally(() => {
    run.scanning = null;
  });
  return run.scanning;
}

function stop(key: string) {
  const run = running.get(key);
  if (!run) return;
  clearInterval(run.timer);
  run.abort.abort();
  run.remoteParents.clear();
  running.delete(key);
}

/** Start syncing on a connection that is already open. Never opens one. */
function start(target: CloudTarget, client: WorkspaceRpcClient) {
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  stop(key);
  const writable = canWriteWorkspace(client);
  const ready = (async () => {
    try {
      await api.cloudMirrorSetWritable?.(target.orgId, target.workspaceId, writable);
    } catch {
      /* Mirror writable flag setup failed; scan will report if mirror is unavailable. */
    }
    try {
      if (writable) {
        await api.cloudSyncWatchStart?.(target.orgId, target.workspaceId);
      } else {
        await api.cloudSyncWatchStop?.(target.orgId, target.workspaceId);
      }
    } catch {
      /* Local watcher unavailable outside desktop runtime. */
    }
  })();
  const run: Running = {
    target,
    client,
    writable,
    ready,
    abort: new AbortController(),
    scanning: null,
    flushing: null,
    manifest: null,
    lastSyncFailed: false,
    forceFullManifest: false,
    remoteParents: new RemoteParentCache(),
    localSyncLock: null,
    timer: setInterval(() => void scanNow(target, run), MIRROR_SCAN_MS),
  };
  running.set(key, run);
  publish(key, { phase: "queued", mode: writable ? "two-way" : "one-way", error: null });
  void scanNow(target, run);
}

/** Handle a watcher notification that the local upload queue changed. */
export function handleCloudSyncQueueChanged(event: CloudSyncQueueChangedEvent): void {
  const key = cloudWorkspaceKey(event.organizationId, event.workspaceId);
  publish(key, { pendingUploads: event.pending });
  const run = running.get(key);
  if (!run || !run.writable || event.pending === 0) return;
  void flushUploads(run.target, run, { scan: false })
    .then(() => {
      const current = cloudMirrorState(key);
      if (current.phase === "failed") {
        publish(key, { phase: current.conflicts.length > 0 ? "conflicts" : "synced", error: null });
      }
    })
    .catch((error) => {
      if (!run.abort.signal.aborted) {
        publish(key, { phase: "failed", error: messageOf(error) });
      }
    });
}

/** Workspaces connected now, by key: what a confirmed owner may start syncing. */
const connected = new Map<string, { target: CloudTarget; client: WorkspaceRpcClient }>();

/** Sync a connected workspace's mirror if it is on (or auto-sync setting is enabled) and the owner is confirmed. */
async function startIfAllowed(key: string): Promise<void> {
  const entry = connected.get(key);
  if (!entry) return;
  let status = await api.cloudMirrorStatus(entry.target.orgId, entry.target.workspaceId);
  if (connected.get(key) !== entry) return;
  const writable = canWriteWorkspace(entry.client);
  if (!status.enabled && writable && ownerConfirmed && claimedOwner && !explicitlyDisabled.has(key) && getPrefs().syncFilesInNewCloudWorkspaces) {
    status = await api.cloudMirrorEnable(entry.target.orgId, entry.target.workspaceId, claimedOwner);
    if (connected.get(key) !== entry) return;
  }
  const conflicts = status.conflicts ?? [];
  publish(key, {
    root: status.root,
    revision: status.revision,
    mode: writable ? "two-way" : "one-way",
    conflicts,
    phase: status.enabled ? (conflicts.length > 0 ? "conflicts" : "paused") : "off",
  });
  if (!status.enabled) return;
  // Not confirmed whose the mirrors are (the claim failed, or nobody is
  // known to be signed in): nothing is read from the workspace into them.
  if (!ownerConfirmed) {
    publish(key, { error: "Waiting to confirm that this mirror belongs to the signed-in account." });
    return;
  }
  if (!running.has(key)) start(entry.target, entry.client);
}

/** A workspace connected (for whatever reason someone opened it): sync if its mirror is on. */
function onConnected(target: CloudTarget, client: WorkspaceRpcClient): () => void {
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  const entry = { target, client };
  connected.set(key, entry);
  // From a microtask: a failure here must never reach the connection that is being announced.
  void Promise.resolve()
    .then(() => startIfAllowed(key))
    .catch(() => {
      /* No mirror to speak of: stays off. */
    });
  return () => {
    if (connected.get(key) === entry) connected.delete(key);
    if (running.has(key)) {
      stop(key);
      publish(key, { phase: "paused", progress: null });
    }
  };
}

let booted: (() => void) | null = null;
let queueUnlisten: (() => void) | null = null;

/** Follow every workspace connection for the life of the app. Idempotent. */
export function bootCloudMirrors(): void {
  if (!booted) {
    booted = onCloudConnected(onConnected);
    if (typeof window !== "undefined") {
      void Promise.resolve()
        .then(() => listen<CloudSyncQueueChangedEvent>("cloud_sync_queue_changed", (event) => handleCloudSyncQueueChanged(event.payload)))
        .then((unlisten) => {
          if (booted) queueUnlisten = unlisten;
          else unlisten();
        })
        .catch(() => {
          /* Outside Tauri webview */
        });
    }
  }
}

/** What the mirror of a workspace is, read from disk; starts nothing and connects to nothing. */
export async function loadCloudMirror(target: CloudTarget): Promise<CloudMirrorState> {
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  const status = await api.cloudMirrorStatus(target.orgId, target.workspaceId);
  const client = connectedCloudClient(key);
  const mode: CloudMirrorMode = client ? (canWriteWorkspace(client) ? "two-way" : "one-way") : cloudMirrorState(key).mode;
  const conflicts = status.conflicts ?? cloudMirrorState(key).conflicts;
  let pendingUploads = cloudMirrorState(key).pendingUploads;
  if (status.enabled && mode === "two-way") {
    try {
      const queued = await api.cloudSyncQueue?.(target.orgId, target.workspaceId);
      if (Array.isArray(queued)) pendingUploads = queued.length;
    } catch {
      /* Queue unavailable */
    }
  }
  if (!running.has(key)) {
    publish(key, {
      root: status.root,
      revision: status.revision,
      mode,
      conflicts,
      pendingUploads,
      phase: status.enabled ? (conflicts.length > 0 ? "conflicts" : "paused") : "off",
    });
  } else {
    publish(key, { root: status.root, revision: status.revision, mode, conflicts, pendingUploads });
  }
  return cloudMirrorState(key);
}

/**
 * Turn the mirror on or off. Turning it on syncs only if the workspace is
 * connected right now; otherwise it waits, paused, until someone opens it.
 */
export async function setCloudMirrorEnabled(target: CloudTarget, enabled: boolean, options: { removeFiles?: boolean } = {}): Promise<void> {
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  if (!enabled) {
    explicitlyDisabled.add(key);
    stop(key);
    void api.cloudSyncWatchStop?.(target.orgId, target.workspaceId)?.catch(() => undefined);
    const status = await api.cloudMirrorDisable(target.orgId, target.workspaceId, options.removeFiles === true);
    publish(key, { ...OFF, root: status.root, revision: status.revision });
    return;
  }
  explicitlyDisabled.delete(key);
  if (!claimedOwner || !ownerConfirmed) throw new Error("Sign in to turn on a local mirror.");
  const status = await api.cloudMirrorEnable(target.orgId, target.workspaceId, claimedOwner);
  const client = connectedCloudClient(key);
  const mode: CloudMirrorMode = client && canWriteWorkspace(client) ? "two-way" : "one-way";
  publish(key, { root: status.root, revision: status.revision, mode, conflicts: status.conflicts ?? [], phase: "paused", error: null });
  if (client) start(target, client);
}

/**
 * Ensure the synced folder is enabled and its initial copy has landed on this
 * computer before opening a local terminal in it (PRO-143).
 */
export async function ensureCloudSyncReady(target: CloudTarget): Promise<string> {
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  const current = await loadCloudMirror(target);
  if (current.phase !== "off" && current.root && current.revision) {
    return current.root;
  }
  if (current.phase === "off") {
    await setCloudMirrorEnabled(target, true);
  }
  const active = running.get(key);
  if (active) {
    if (active.scanning) await active.scanning;
    else await scanNow(target, active);
  }
  const after = cloudMirrorState(key);
  if (after.phase === "failed") {
    throw new Error(after.error ?? "Sync failed before the local folder was ready.");
  }
  if (after.phase === "unsupported") {
    throw new Error("This VM's runtime is too old for local file sync.");
  }
  if (!after.root || !after.revision) {
    throw new Error("Connect to the VM so its files can finish copying to this computer.");
  }
  return after.root;
}

/** Scan now, if the workspace is connected. Opens nothing. */
export async function syncCloudMirrorNow(target: CloudTarget): Promise<void> {
  const run = running.get(cloudWorkspaceKey(target.orgId, target.workspaceId));
  if (run) await scanNow(target, run);
}

/** Restart the local watcher and sync loop for a connected workspace. Opens nothing. */
export async function restartCloudMirrorSync(target: CloudTarget): Promise<void> {
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  const client = connectedCloudClient(key) ?? running.get(key)?.client ?? null;
  stop(key);
  void api.cloudSyncWatchStop?.(target.orgId, target.workspaceId)?.catch(() => undefined);
  if (!client) {
    publish(key, { phase: "paused", progress: null, error: null });
    return;
  }
  start(target, client);
  const active = running.get(key);
  if (active?.scanning) await active.scanning;
}

/** Load local and cloud file contents for the Conflict Resolution diff view (PRO-143). */
export async function loadCloudConflictPreview(target: CloudTarget, conflict: CloudSyncConflict): Promise<CloudSyncConflictPreview> {
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  const local = await api.cloudSyncReadConflictLocal(target.orgId, target.workspaceId, conflict.path);
  const client = connectedCloudClient(key) ?? running.get(key)?.client ?? null;
  let cloud: CloudSyncConflictPreview["cloud"] = { exists: false, binary: false, text: null, size: 0, etag: conflict.cloudEtag, version: conflict.cloudVersion };
  if (client && conflict.kind !== "deleted-in-cloud-edited-here") {
    try {
      const remote = await readRemoteFile(client, conflict.path);
      cloud = {
        exists: true,
        binary: remote.binary,
        text: remote.text,
        size: remote.size,
        etag: remote.etag,
        version: remote.version,
      };
    } catch (error) {
      if (errorCodeOf(error) !== "not_found") throw error;
    }
  }
  conflictPreviewEtags.set(`${key}\0${conflict.path}`, cloud.exists ? cloud.etag : null);
  return { path: conflict.path, kind: conflict.kind, local, cloud };
}

/**
 * Apply the user's conflict resolution choices (`keep-local`, `keep-cloud`, `keep-both`)
 * and resume syncing for resolved files while leaving any unchosen files paused (PRO-143).
 */
export async function applyCloudConflictChoices(
  target: CloudTarget,
  choices: Record<string, CloudSyncConflictChoice>,
): Promise<{ cloudCopies: string[]; remaining: CloudSyncConflict[] }> {
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  const run = running.get(key);
  const client = connectedCloudClient(key) ?? run?.client ?? null;
  if (!client) throw new Error("Connect to the VM to apply conflict choices.");
  const manifestEntries = new Map(run?.manifest?.entries.map((entry) => [entry.path, entry]) ?? []);
  const conflictsByPath = new Map(cloudMirrorState(key).conflicts.map((conflict) => [conflict.path, conflict]));
  const cloudCopies: string[] = [];
  let remaining = cloudMirrorState(key).conflicts;
  const remoteParents = new RemoteParentCache();

  for (const [path, choice] of Object.entries(choices)) {
    const conflict = conflictsByPath.get(path);
    const previewKey = `${key}\0${path}`;
    const executable = manifestEntries.get(path)?.executable === true;
    if (choice === "keep-local") {
      const local = await api.cloudSyncReadConflictLocal(target.orgId, target.workspaceId, path);
      if (!local.exists) {
        try {
          await client.mutate("fs.delete", { path });
        } catch (error) {
          if (errorCodeOf(error) !== "not_found") throw error;
        }
        const resolved = await api.cloudSyncResolveConflict(target.orgId, target.workspaceId, path, "keep-local", { deleted: true });
        remaining = resolved.conflicts;
      } else {
        const payload = await api.cloudSyncReadUpload(target.orgId, target.workspaceId, path);
        let expectedEtag: string | null;
        if (conflict?.kind === "deleted-in-cloud-edited-here") {
          expectedEtag = null;
        } else if (conflict?.cloudEtag) {
          expectedEtag = conflict.cloudEtag;
        } else if (conflictPreviewEtags.has(previewKey)) {
          expectedEtag = conflictPreviewEtags.get(previewKey) ?? null;
        } else {
          try {
            const stat = await statRemote(client, path, { etag: true });
            expectedEtag = stat.etag ?? null;
          } catch (error) {
            if (errorCodeOf(error) === "not_found") expectedEtag = null;
            else throw error;
          }
        }
        await remoteParents.ensureParents(client, path);
        const written = await writeRemoteFile(client, path, decodeBase64(payload.dataB64), expectedEtag);
        const resolved = await api.cloudSyncResolveConflict(target.orgId, target.workspaceId, path, "keep-local", {
          uploadedEtag: written.etag,
          uploadedVersion: written.version,
          size: written.size,
        });
        remaining = resolved.conflicts;
      }
      conflictPreviewEtags.delete(previewKey);
    } else if (choice === "keep-cloud") {
      let remote: Awaited<ReturnType<typeof readRemoteFile>> | null = null;
      try {
        remote = await readRemoteFile(client, path);
      } catch (error) {
        if (errorCodeOf(error) !== "not_found") throw error;
      }
      const resolved = await api.cloudSyncResolveConflict(target.orgId, target.workspaceId, path, "keep-cloud", {
        cloudDataB64: remote ? base64(remote.bytes) : null,
        cloudEtag: remote?.etag ?? null,
        cloudVersion: remote?.version ?? null,
        executable,
      });
      remaining = resolved.conflicts;
      conflictPreviewEtags.delete(previewKey);
    } else {
      // `keep-both`: save cloud copy next to local as `<path>.cloud`, and push local version to cloud.
      let remote: Awaited<ReturnType<typeof readRemoteFile>> | null = null;
      try {
        remote = await readRemoteFile(client, path);
      } catch (error) {
        if (errorCodeOf(error) !== "not_found") throw error;
      }
      const local = await api.cloudSyncReadConflictLocal(target.orgId, target.workspaceId, path);
      if (!remote || !local.exists) {
        throw new Error("Keep both requires both a local file and a cloud file; choose Keep local or Keep cloud instead.");
      }
      const payload = await api.cloudSyncReadUpload(target.orgId, target.workspaceId, path);
      await remoteParents.ensureParents(client, path);
      const written = await writeRemoteFile(client, path, decodeBase64(payload.dataB64), remote.etag ?? conflict?.cloudEtag ?? null);
      const resolved = await api.cloudSyncResolveConflict(target.orgId, target.workspaceId, path, "keep-both", {
        cloudDataB64: base64(remote.bytes),
        cloudEtag: remote.etag ?? null,
        cloudVersion: remote.version ?? null,
        uploadedEtag: written.etag,
        uploadedVersion: written.version,
        size: written.size,
        executable,
      });
      remaining = resolved.conflicts;
      if (resolved.cloudCopyPath) cloudCopies.push(resolved.cloudCopyPath);
      conflictPreviewEtags.delete(previewKey);
    }
  }

  publish(key, { conflicts: remaining, phase: remaining.length > 0 ? "conflicts" : "synced", error: null });
  if (run) await scanNow(target, run);
  return { cloudCopies, remaining };
}

/**
 * The person's answer to a one-way divergence: replace the divergent local paths
 * with the workspace's versions, keeping their local versions aside first
 * for `export`. Returns where they were kept.
 */
export async function resolveCloudMirror(target: CloudTarget, resolution: "discard" | "export"): Promise<string | null> {
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  const run = running.get(key);
  if (!run) throw new Error("Open the VM to resolve its mirror: the VM's current files are needed.");
  await run.scanning;
  let manifest = run.manifest;
  if (!manifest) {
    const full = await readMirrorManifest(run.client, { signal: run.abort.signal });
    manifest = inputOf(full);
    run.manifest = manifest;
  }
  const resolved = await api.cloudMirrorResolve(target.orgId, target.workspaceId, manifest, resolution);
  run.forceFullManifest = true;
  await scanNow(target, run);
  return resolved.exportedTo;
}

/**
 * Remove the mirrored copy of every workspace `keep` does not vouch for:
 * one the person lost access to, one that was deleted, or all of them at
 * sign-out. Only what the mirror wrote goes; files the person added to the
 * folder and the copies they kept when resolving stay. Connects to nothing.
 */
export async function purgeCloudMirrors(keep: (orgId: string, workspaceId: string) => boolean): Promise<void> {
  let mirrors: { organizationId: string; workspaceId: string }[];
  try {
    mirrors = await api.cloudMirrorList();
  } catch {
    return;
  }
  if (!Array.isArray(mirrors)) return;
  for (const { organizationId, workspaceId } of mirrors) {
    if (keep(organizationId, workspaceId)) continue;
    const key = cloudWorkspaceKey(organizationId, workspaceId);
    stop(key);
    void api.cloudSyncWatchStop?.(organizationId, workspaceId)?.catch(() => undefined);
    try {
      await api.cloudMirrorPurge(organizationId, workspaceId);
    } catch {
      continue;
    }
    states.delete(key);
    for (const listener of listeners) listener();
  }
}

let claimedOwner: string | null = null;
/** The native side confirmed the mirrors on this computer are `claimedOwner`'s. */
let ownerConfirmed = false;
let claiming = 0;
/** This run has already told the native side that the saved session could not be read. */
let unreadableNoted = false;

function stopAll() {
  for (const key of [...running.keys()]) {
    stop(key);
    publish(key, { phase: "paused", progress: null });
  }
}

/**
 * Say who is using the app now: the account's id, `null` for nobody, or
 * `undefined` when it is not known (the saved session could not be read).
 */
export async function claimCloudMirrorOwner(account: string | null | undefined, legacyEmail: string | null = null): Promise<void> {
  if (account === undefined) {
    claiming += 1;
    claimedOwner = null;
    ownerConfirmed = false;
    stopAll();
    if (!unreadableNoted) {
      unreadableNoted = true;
      try {
        if ((await api.cloudMirrorNoteUnreadable()) > 0) {
          states.clear();
          for (const listener of listeners) listener();
        }
      } catch {
        unreadableNoted = false;
      }
    }
    return;
  }
  const owner = account ?? "";
  if (claimedOwner === owner && (ownerConfirmed || account === null)) return;
  claimedOwner = owner;
  ownerConfirmed = false;
  const mine = ++claiming;
  stopAll();
  try {
    if (account === null) {
      await purgeCloudMirrors(() => false);
      return;
    }
    const removed = await api.cloudMirrorClaimOwner(account, legacyEmail);
    if (mine !== claiming) return;
    if (removed > 0) {
      states.clear();
      for (const listener of listeners) listener();
    }
    ownerConfirmed = true;
    for (const key of [...connected.keys()]) void startIfAllowed(key).catch(() => undefined);
  } catch {
    if (mine === claiming) claimedOwner = null;
  }
}

/** For tests. */
export function resetCloudMirrors(): void {
  claimedOwner = null;
  ownerConfirmed = false;
  unreadableNoted = false;
  claiming += 1;
  explicitlyDisabled.clear();
  conflictPreviewEtags.clear();
  connected.clear();
  for (const key of [...running.keys()]) stop(key);
  booted?.();
  booted = null;
  queueUnlisten?.();
  queueUnlisten = null;
  states.clear();
  for (const listener of listeners) listener();
}
