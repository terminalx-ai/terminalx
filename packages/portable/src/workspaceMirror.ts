import { WorkspaceRpcClient, WorkspaceRpcError } from "./workspace";
import { remotePath } from "./workspaceFiles";

/**
 * `mirror/1` (PRO-25): the files a desktop may copy into its local mirror of
 * a cloud workspace. The runtime lists; the desktop reads each file with
 * `fs.read` and writes it into a directory of its own. Nothing sent here
 * names a place on this machine: the request carries only the id and cursor
 * of the listing being paged.
 */

/** One file of the mirror's file set. */
export interface MirrorEntry {
  /** Workspace-relative. */
  path: string;
  size: number;
  /** `fs.stat`'s `version`: changes whenever the file is rewritten. */
  version: string;
  executable: boolean;
}

export interface MirrorRepository {
  repo: string;
  branch: string | null;
  head: string | null;
}

/** Files left out of the set, by reason. */
export interface MirrorSkipped {
  secret: number;
  /** Tool configuration that runs commands by itself (agent settings, MCP servers, editor tasks, Git hooks). */
  toolConfig: number;
  /** Files inside a folder Git would take for a repository's own directory. */
  gitDirectory: number;
  excluded: number;
  symlink: number;
  unsupported: number;
  tooLarge: number;
}

export interface MirrorManifest {
  /** Identifies this exact file set: the same files at the same versions give the same id. */
  manifestId: string;
  notModified?: false;
  repositories: MirrorRepository[];
  entries: MirrorEntry[];
  totalBytes: number;
  skipped: MirrorSkipped;
  /** More files than a mirror holds: this listing must not be published. */
  truncated: boolean;
}

/** O(1) short-circuit answer when `knownManifestId` matches the runtime's current non-truncated listing. */
export interface MirrorManifestNotModified {
  manifestId: string;
  notModified: true;
}

export type MirrorManifestResult = MirrorManifest | MirrorManifestNotModified;

export function isMirrorManifestNotModified(result: MirrorManifestResult): result is MirrorManifestNotModified {
  return result.notModified === true;
}

export interface ReadMirrorManifestOptions {
  signal?: AbortSignal;
  /**
   * Last fully-applied manifest id for this mirror session. Newer runtimes
   * respond with `{ manifestId, notModified: true }` when unchanged; older
   * runtimes either ignore it or reject it with `invalid_params` (handled by
   * falling back to `{}`).
   */
  knownManifestId?: string;
}

interface ManifestPage extends Omit<MirrorManifest, "entries" | "notModified"> {
  notModified?: false;
  entries: MirrorEntry[];
  next: number | null;
  total: number;
}

interface ManifestNotModifiedPage {
  manifestId: string;
  notModified: true;
}

/** A listing that keeps changing is asked for again at most this often. */
const MAX_RESTARTS = 3;
/**
 * This side's own bounds. The workspace is not trusted to stop: its
 * `truncated` flag and its 50,000 limit are only its word.
 */
export const MIRROR_MAX_ENTRIES = 50_000;
export const MIRROR_MAX_PAGES = 1_000;
/** Maximum concurrent `fs.read` + stage downloads during a mirror pull. */
export const MIRROR_FETCH_CONCURRENCY = 8;
/** Maximum concurrent file uploads during a two-way mirror flush. */
export const MIRROR_UPLOAD_CONCURRENCY = 8;
/**
 * Maximum concurrent multi-part (`> FS_PART_BYTES`) uploads so we stay under
 * the runtime's `MAX_UPLOADS_PER_DEVICE` (4) cap with headroom for interactive saves.
 */
export const MIRROR_MULTIPART_UPLOAD_CONCURRENCY = 3;

/**
 * Remember per-client runtime epochs whose `mirror.manifest` rejected
 * `knownManifestId` with `invalid_params` (pre-upgrade `deny_unknown_fields`),
 * so later polls skip the wasted round-trip until the runtime upgrades.
 */
const legacyKnownManifestEpoch = new WeakMap<WorkspaceRpcClient, string>();

export class MirrorManifestError extends Error {
  constructor(readonly code: "aborted" | "unstable" | "invalid" | "too_many", message: string) {
    super(message);
  }
}

/**
 * The whole manifest, page by page. If the workspace's files change between
 * pages the listing starts over, a few times, then gives up as `unstable`.
 * A path that is not a plain workspace-relative one (a backslash, a drive
 * letter, a `..`) is left out and counted as unsupported: one odd name must
 * not stop the whole mirror, and it is never asked for or written.
 */
/** The runtime's counts, with zero for a reason an older runtime does not report, plus the names left out here. */
function countsOf(reported: Partial<MirrorSkipped> | undefined, odd: number): MirrorSkipped {
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  return {
    secret: count(reported?.secret),
    toolConfig: count(reported?.toolConfig),
    gitDirectory: count(reported?.gitDirectory),
    excluded: count(reported?.excluded),
    symlink: count(reported?.symlink),
    unsupported: count(reported?.unsupported) + odd,
    tooLarge: count(reported?.tooLarge),
  };
}

/** Exactly what `remotePath` would send: relative, no `..`, no backslash, no drive. */
function plainPath(path: string): boolean {
  try {
    return path.length > 0 && remotePath(path) === path;
  } catch {
    return false;
  }
}

function runtimeEpochOf(client: WorkspaceRpcClient): string {
  const connection = (client as { connection?: { runtimeEpoch?: string } }).connection;
  return typeof connection?.runtimeEpoch === "string" ? connection.runtimeEpoch : "";
}

export async function readMirrorManifest(client: WorkspaceRpcClient, options?: { signal?: AbortSignal; knownManifestId?: undefined }): Promise<MirrorManifest>;
export async function readMirrorManifest(client: WorkspaceRpcClient, options: ReadMirrorManifestOptions): Promise<MirrorManifestResult>;
export async function readMirrorManifest(client: WorkspaceRpcClient, options: ReadMirrorManifestOptions = {}): Promise<MirrorManifestResult> {
  const knownManifestId = typeof options.knownManifestId === "string" && options.knownManifestId.length > 0 ? options.knownManifestId : undefined;
  const epoch = runtimeEpochOf(client);
  let sendKnown = knownManifestId !== undefined && legacyKnownManifestEpoch.get(client) !== epoch;

  for (let attempt = 0; attempt <= MAX_RESTARTS; attempt++) {
    if (options.signal?.aborted) throw new MirrorManifestError("aborted", "the mirror scan was stopped");
    let first: ManifestPage | ManifestNotModifiedPage;
    try {
      first = await client.call<ManifestPage | ManifestNotModifiedPage>("mirror.manifest", sendKnown ? { knownManifestId } : {});
    } catch (error) {
      // Older runtimes enforce `deny_unknown_fields` on `mirror.manifest` and
      // reject `knownManifestId` with `invalid_params`. Fall back cleanly to
      // `{}` and remember for this runtime epoch.
      if (sendKnown && error instanceof WorkspaceRpcError && error.code === "invalid_params") {
        legacyKnownManifestEpoch.set(client, epoch);
        sendKnown = false;
        first = await client.call<ManifestPage>("mirror.manifest", {});
      } else {
        throw error;
      }
    }
    if (first.notModified === true) {
      if (!sendKnown || typeof first.manifestId !== "string" || first.manifestId !== knownManifestId) {
        throw new MirrorManifestError("invalid", "the runtime reported notModified for a different manifest");
      }
      return { manifestId: first.manifestId, notModified: true };
    }
    if (!Array.isArray(first.entries)) {
      throw new MirrorManifestError("invalid", "the manifest is missing its entries");
    }
    const entries = [...first.entries];
    let next = first.next;
    let restarted = false;
    let pages = 1;
    const tooMany = () => new MirrorManifestError("too_many", "the workspace lists more files than a mirror holds");
    if (entries.length > MIRROR_MAX_ENTRIES) throw tooMany();
    while (next !== null) {
      if (options.signal?.aborted) throw new MirrorManifestError("aborted", "the mirror scan was stopped");
      // A cursor that does not move forward would never end.
      if (++pages > MIRROR_MAX_PAGES || !Number.isInteger(next) || next !== entries.length) {
        throw pages > MIRROR_MAX_PAGES ? tooMany() : new MirrorManifestError("invalid", "the manifest's pages do not follow one another");
      }
      try {
        const page = await client.call<ManifestPage>("mirror.manifest", { manifestId: first.manifestId, cursor: next });
        if (page.manifestId !== first.manifestId || !Array.isArray(page.entries) || page.entries.length === 0) {
          throw new MirrorManifestError("invalid", "the manifest's pages do not follow one another");
        }
        entries.push(...page.entries);
        if (entries.length > MIRROR_MAX_ENTRIES) throw tooMany();
        next = page.next;
      } catch (error) {
        if (!(error instanceof WorkspaceRpcError) || error.code !== "cursor_expired") throw error;
        restarted = true;
        break;
      }
    }
    if (restarted) continue;
    if (entries.length !== first.total) throw new MirrorManifestError("invalid", "the manifest is incomplete");
    const seen = new Set<string>();
    const kept: MirrorEntry[] = [];
    let odd = 0;
    for (const entry of entries) {
      if (typeof entry?.path !== "string" || !Number.isFinite(entry.size) || entry.size < 0 || typeof entry.version !== "string") {
        throw new MirrorManifestError("invalid", "the manifest has an entry that is not a file");
      }
      if (seen.has(entry.path)) throw new MirrorManifestError("invalid", `the manifest names a path twice: ${entry.path}`);
      seen.add(entry.path);
      if (!plainPath(entry.path)) odd += 1;
      else kept.push(entry);
    }
    return {
      manifestId: first.manifestId,
      repositories: first.repositories,
      entries: kept,
      totalBytes: kept.reduce((sum, entry) => sum + entry.size, 0),
      skipped: countsOf(first.skipped, odd),
      truncated: first.truncated === true,
    };
  }
  throw new MirrorManifestError("unstable", "the workspace's files kept changing while they were listed");
}

export interface BoundedConcurrencyOptions {
  concurrency: number;
  signal?: AbortSignal;
}

function isAbortLikeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return true;
  return (error as { code?: unknown }).code === "aborted";
}

/**
 * Run `worker` across `items` with at most `concurrency` invocations in flight.
 *
 * Honors `options.signal` and cancels remaining items on first worker failure,
 * waiting for active workers to settle before rethrowing the lowest-index
 * non-abort error deterministically.
 */
export async function runBoundedConcurrency<T>(
  items: readonly T[],
  options: BoundedConcurrencyOptions,
  worker: (item: T, index: number, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (items.length === 0 || options.signal?.aborted) return;
  const limit = Math.max(1, Math.floor(options.concurrency));
  const batchAbort = new AbortController();
  const onParentAbort = () => batchAbort.abort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });

  let nextIndex = 0;
  let firstErrorIndex = Number.POSITIVE_INFINITY;
  let firstError: unknown = null;
  let hasError = false;
  let hasNonAbortError = false;

  const runner = async () => {
    while (true) {
      if (batchAbort.signal.aborted || options.signal?.aborted) return;
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        await worker(items[index], index, batchAbort.signal);
      } catch (error) {
        if (options.signal?.aborted) return;
        const abortLike = isAbortLikeError(error);
        if (!abortLike) {
          if (!hasNonAbortError || index < firstErrorIndex) {
            firstErrorIndex = index;
            firstError = error;
            hasError = true;
            hasNonAbortError = true;
          }
        } else if (!hasError) {
          firstErrorIndex = index;
          firstError = error;
          hasError = true;
        }
        batchAbort.abort();
        return;
      }
    }
  };

  try {
    const workerCount = Math.min(limit, items.length);
    await Promise.all(Array.from({ length: workerCount }, () => runner()));
  } finally {
    options.signal?.removeEventListener("abort", onParentAbort);
  }

  if (options.signal?.aborted) return;
  if (hasError) throw firstError;
}

/**
 * Per-batch cache of remote directories ensured via `fs.mkdir`.
 *
 * Deduplicates both completed and in-flight `fs.mkdir` RPCs so uploading many
 * files into shared nested directories issues at most one `fs.mkdir` per unique
 * directory prefix while allowing sibling directories at the same depth to run
 * concurrently.
 */
export class RemoteParentCache {
  private readonly ensured = new Map<string, Promise<unknown> | true>();

  /** Ensure every ancestor directory of `relativePath` exists on the remote workspace. */
  async ensureParents(client: WorkspaceRpcClient, relativePath: string): Promise<void> {
    const parts = relativePath.split("/").filter(Boolean);
    if (parts.length <= 1) return;
    await this.ensureSegments(client, parts.slice(0, -1));
  }

  /** Ensure `relativeDir` and all of its ancestor directories exist on the remote workspace. */
  async ensureDir(client: WorkspaceRpcClient, relativeDir: string): Promise<void> {
    const parts = relativeDir.split("/").filter(Boolean);
    if (parts.length === 0) return;
    await this.ensureSegments(client, parts);
  }

  /** Evict `relativePath` and any cached descendants (for example after delete or rename). */
  invalidate(relativePath: string): void {
    const normalized = relativePath.split("/").filter(Boolean).join("/");
    if (!normalized) {
      this.ensured.clear();
      return;
    }
    const prefix = `${normalized}/`;
    for (const key of this.ensured.keys()) {
      if (key === normalized || key.startsWith(prefix)) this.ensured.delete(key);
    }
  }

  /** Evict ancestor directories of `relativePath` (for example before retrying after `not_found`). */
  invalidateParents(relativePath: string): void {
    const parts = relativePath.split("/").filter(Boolean);
    if (parts.length <= 1) return;
    let prefix = "";
    for (let index = 0; index < parts.length - 1; index++) {
      prefix = prefix ? `${prefix}/${parts[index]}` : parts[index];
      this.ensured.delete(prefix);
    }
  }

  /** Drop all cached directory promises (on batch completion, disconnect, or reset). */
  clear(): void {
    this.ensured.clear();
  }

  private async ensureSegments(client: WorkspaceRpcClient, segments: string[]): Promise<void> {
    let prefix = "";
    for (const segment of segments) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      const cached = this.ensured.get(prefix);
      if (cached === true) continue;
      if (cached) {
        await cached;
        continue;
      }
      const dir = prefix;
      const rpc = client.mutate("fs.mkdir", { path: dir });
      this.ensured.set(dir, rpc);
      try {
        await rpc;
        if (this.ensured.get(dir) === rpc) this.ensured.set(dir, true);
      } catch (error) {
        if (this.ensured.get(dir) === rpc) this.ensured.delete(dir);
        throw error;
      }
    }
  }
}
