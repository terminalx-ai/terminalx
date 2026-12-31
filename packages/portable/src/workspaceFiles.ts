// `fs/1` from a client (PRO-24, docs/CLOUD-FILES.md): what the desktop needs
// to browse, edit and search a cloud workspace's files over the relay.
// - Paths are workspace-relative; the runtime resolves and contains them.
//   A path that could only mean "outside" is refused here before sending.
// - Files move in parts the relay frame can carry, a read under one
//   `version` so it never mixes two states of a file, a write staged whole
//   before it replaces the file.
// - Saves carry the content hash they were based on; a file changed
//   meanwhile is a `conflict` the caller resolves, never overwritten.
// - A search can be cancelled, and is when the caller stops waiting.
import { randomUuid } from "./randomId";
import { WorkspaceRpcError, type WorkspaceRpcClient } from "./workspace";

/** Raw bytes per part; matches the runtime's `fsPartBytes`. */
export const FS_PART_BYTES = 384 * 1024;
/** Maximum concurrent `fs.read` chunk requests in flight for a multi-part file read. */
export const MAX_CONCURRENT_READ_PARTS = 8;
/** Largest file read or written remotely; matches `fsMaxFileBytes`. */
export const FS_MAX_FILE_BYTES = 32 * 1024 * 1024;

export type RemoteEntryKind = "file" | "directory" | "symlink" | "other";

export interface RemoteDirEntry {
  name: string;
  /** Workspace-relative, `/`-separated. */
  path: string;
  kind: RemoteEntryKind;
  size: number;
  modifiedMs: number | null;
  /** A symbolic link; `kind` is what it points at when that is inside the workspace. */
  symlink?: boolean;
  /** A link that leaves the workspace (or dangles); it is never followed. */
  escapes?: boolean;
  /** A previewable media format, by extension. */
  mediaType?: string | null;
}

export interface RemoteListing {
  path: string;
  entries: RemoteDirEntry[];
  truncated: boolean;
}

export interface RemoteStat {
  name: string;
  kind: RemoteEntryKind;
  size: number;
  modifiedMs: number | null;
  version?: string;
  etag?: string;
  mediaType?: string | null;
}

export interface RemoteFile {
  path: string;
  size: number;
  /** Content hash; a save names it as `expectedEtag`. */
  etag: string;
  /** Cheap identity of the file's state, to tell changes apart. */
  version: string;
  /** NUL bytes near the start. */
  binary: boolean;
  mediaType: string | null;
  bytes: Uint8Array;
  /** The content as text: set unless binary or not UTF-8. */
  text: string | null;
}

export interface RemoteWriteResult {
  path: string;
  etag: string;
  size: number;
  version: string | null;
}

export interface RemoteTextHit {
  path: string;
  line: number;
  col: number;
  text: string;
  matches: [number, number][];
}

export interface RemoteSearchResult {
  searchId?: string;
  hits: RemoteTextHit[];
  files: number;
  /** More matched than came back (result count or size). */
  capped: boolean;
  /** Stopped early by `fs.cancel`. */
  cancelled: boolean;
}

export interface RemoteCancelSearchResult {
  cancelled: boolean;
}

export interface RemoteSearchQuery {
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  /** A directory to search under; the whole workspace by default. */
  path?: string;
  maxResults?: number;
  /** `path` may be a machine project's worktree outside its folder, by absolute path (`remoteFilePath`). */
  absolute?: boolean;
  /** `path` is a machine project's: `/` is its only separator (`remoteFilePath`). */
  machine?: boolean;
}

/**
 * Whether a call may name a machine project's worktree outside its folder by
 * absolute path, and whether its paths are a machine project's, where `/` is
 * the only separator (`remoteFilePath`).
 */
export interface PathScope {
  absolute?: boolean;
  machine?: boolean;
}

export class RemotePathError extends Error {
  readonly code = "path_forbidden";
}

/**
 * A workspace-relative path as the runtime expects it, or a refusal for one
 * that is absolute or climbs out. The runtime checks again (and resolves
 * symlinks); this only keeps an obviously wrong path from being sent.
 *
 * `machine`: a machine project's path. Its runtime names every relative path
 * with `/`, so `/` is the only separator and a backslash is kept as a literal
 * character of a Unix checkout or file name. A part a Windows runtime would
 * read as `..` between backslashes is still refused.
 */
export function remotePath(path: string, machine = false): string {
  const parts: string[] = [];
  if (path.startsWith("/") || path.startsWith("\\") || /^[a-zA-Z]:/.test(path) || path.includes("\0")) {
    throw new RemotePathError(`${path} is not a workspace-relative path`);
  }
  for (const part of path.split(machine ? /\/+/ : /[\\/]+/)) {
    if (!part || part === ".") continue;
    if (part.split("\\").includes("..")) throw new RemotePathError(`${path} leaves the workspace`);
    parts.push(part);
  }
  return parts.join("/");
}

/**
 * A path a file call may name: workspace-relative (`remotePath`), or, only
 * when the caller says so (`absolute`, a file source rooted at a machine
 * project's worktree outside its folder, PRO-405), the absolute path
 * `git.repositories` lists that worktree by, with no `.` or `..` part. The
 * runtime takes an absolute path only inside one of the project's own
 * worktrees and refuses every other (`path_forbidden`); this only keeps a
 * malformed one, or any absolute one nobody asked for, from being sent.
 */
export function remoteFilePath(path: string, absolute = false, machine = false): string {
  if (!absolute || !path.startsWith("/")) return remotePath(path, machine);
  // An absolute machine path uses Unix separators. A backslash is a
  // literal character in a checkout or file name.
  if (path.includes("\0")) throw new RemotePathError(`${path} is not a path on the machine`);
  const parts = path.split("/").filter(Boolean);
  if (!parts.length) throw new RemotePathError(`${path} is not a worktree`);
  if (parts.some((part) => part === "." || part === "..")) throw new RemotePathError(`${path} leaves the worktree`);
  return `/${parts.join("/")}`;
}

export function isConflict(error: unknown): boolean {
  return error instanceof WorkspaceRpcError && error.code === "conflict";
}

export async function listRemoteDir(client: WorkspaceRpcClient, path: string, scope: PathScope = {}): Promise<RemoteListing> {
  return client.call<RemoteListing>("fs.list", { path: remoteFilePath(path, scope.absolute, scope.machine) });
}

/** `etag`: hash files up to the remote limit too, not only small ones. */
export async function statRemote(client: WorkspaceRpcClient, path: string, options: { etag?: boolean } & PathScope = {}): Promise<RemoteStat> {
  return client.call<RemoteStat>("fs.stat", { path: remoteFilePath(path, options.absolute, options.machine), ...(options.etag ? { etag: true } : {}) });
}

interface ReadPart {
  path: string;
  size: number;
  version: string;
  offset: number;
  eof: boolean;
  etag?: string;
  binary?: boolean;
  mediaType?: string | null;
  text?: string;
  dataB64?: string;
}

export interface ReadOptions extends PathScope {
  signal?: AbortSignal;
  /** Refuse files larger than this (`too_large`) after the first part. */
  maxBytes?: number;
}

/**
 * A whole file, read part by part under the version of its first part. If
 * the file changes midway the read starts over once, then gives up with
 * `conflict`.
 */
export async function readRemoteFile(client: WorkspaceRpcClient, path: string, options: ReadOptions = {}): Promise<RemoteFile> {
  const rel = remoteFilePath(path, options.absolute, options.machine);
  for (let attempt = 0; ; attempt++) {
    abortIfNeeded(options.signal);
    try {
      return await readOnce(client, rel, options);
    } catch (error) {
      abortIfNeeded(options.signal);
      if (!isConflict(error) || attempt >= 1) throw error;
    }
  }
}

async function readOnce(client: WorkspaceRpcClient, path: string, { signal, maxBytes }: ReadOptions): Promise<RemoteFile> {
  const first = await callWithAbort(client.call<ReadPart>("fs.read", { path }), signal);
  abortIfNeeded(signal);
  if (maxBytes !== undefined && first.size > maxBytes) throw new WorkspaceRpcError("too_large", `${path} is larger than ${maxBytes} bytes`, "fs.read");
  if (first.text !== undefined) {
    return {
      path: first.path,
      size: first.size,
      etag: first.etag ?? "",
      version: first.version,
      binary: false,
      mediaType: first.mediaType ?? null,
      bytes: new TextEncoder().encode(first.text),
      text: first.text,
    };
  }
  const bytes = new Uint8Array(first.size);
  const firstReceived = decodeInto(bytes, 0, first.dataB64 ?? "");
  if (!first.eof) {
    if (firstReceived === 0) throw new WorkspaceRpcError("internal", "the runtime returned an empty part", "fs.read");
    await readRemainingParts(client, path, first.version, bytes, firstReceived, signal);
  }
  const binary = first.binary ?? false;
  let text: string | null = null;
  if (!binary) {
    try {
      // Keep a byte order mark, as a single-part read does: saving must not drop it.
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      text = null;
    }
  }
  return { path: first.path, size: first.size, etag: first.etag ?? "", version: first.version, binary, mediaType: first.mediaType ?? null, bytes, text };
}

/**
 * Fetch all parts after the initial chunk using a bounded sliding window so
 * multi-part reads do not pay one full network RTT per 384 KiB part.
 *
 * If a runtime ever returns a shorter non-EOF chunk than `chunkSize`, stop
 * dispatching new pipelined offsets and fill the remainder sequentially from
 * the first gap so `bytes` never contains zero-filled holes.
 */
async function readRemainingParts(
  client: WorkspaceRpcClient,
  path: string,
  version: string,
  bytes: Uint8Array,
  chunkSize: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const offsets: number[] = [];
  for (let offset = chunkSize; offset < bytes.length; offset += chunkSize) {
    offsets.push(offset);
  }
  if (offsets.length === 0) return;

  const writtenByIndex = new Int32Array(offsets.length).fill(-1);
  const workerCount = Math.min(MAX_CONCURRENT_READ_PARTS, offsets.length);
  let nextIndex = 0;
  let failed = false;
  let stopDispatch = false;
  let shortRead = false;

  await new Promise<void>((resolve, reject) => {
    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      stopDispatch = true;
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    };
    const onAbort = () => fail(abortError());
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      fail(abortError());
      return;
    }

    const runWorker = async () => {
      while (!stopDispatch && nextIndex < offsets.length) {
        if (signal?.aborted) {
          fail(abortError());
          return;
        }
        const index = nextIndex++;
        const offset = offsets[index]!;
        const expected = Math.min(chunkSize, bytes.length - offset);
        let part: ReadPart;
        try {
          part = await client.call<ReadPart>("fs.read", { path, offset, version });
        } catch (error) {
          fail(signal?.aborted ? abortError() : error);
          return;
        }
        if (failed) return;
        if (signal?.aborted) {
          fail(abortError());
          return;
        }
        let written: number;
        try {
          written = decodeInto(bytes, offset, part.dataB64 ?? "");
        } catch (error) {
          fail(error);
          return;
        }
        if (!part.eof && written === 0) {
          fail(new WorkspaceRpcError("internal", "the runtime returned an empty part", "fs.read"));
          return;
        }
        writtenByIndex[index] = written;
        if (written < expected) {
          if (part.eof) {
            fail(new WorkspaceRpcError("conflict", "the file changed while it was being read", "fs.read"));
            return;
          }
          shortRead = true;
          stopDispatch = true;
          return;
        }
      }
    };

    const workers = Array.from({ length: workerCount }, () => runWorker());
    void Promise.all(workers).then(() => {
      signal?.removeEventListener("abort", onAbort);
      if (!failed) resolve();
    });
  });

  if (!shortRead) return;

  let cursor = chunkSize;
  for (let i = 0; i < offsets.length; i++) {
    const written = writtenByIndex[i]!;
    if (written < 0) break;
    const expected = Math.min(chunkSize, bytes.length - offsets[i]!);
    cursor = offsets[i]! + written;
    if (written < expected) break;
  }

  let eof = cursor >= bytes.length;
  while (!eof) {
    abortIfNeeded(signal);
    const part = await callWithAbort(client.call<ReadPart>("fs.read", { path, offset: cursor, version }), signal);
    abortIfNeeded(signal);
    const written = decodeInto(bytes, cursor, part.dataB64 ?? "");
    cursor += written;
    eof = part.eof;
    if (!eof && written === 0) throw new WorkspaceRpcError("internal", "the runtime returned an empty part", "fs.read");
  }
  if (cursor < bytes.length) {
    throw new WorkspaceRpcError("conflict", "the file changed while it was being read", "fs.read");
  }
}

/**
 * Replace a file. `expectedEtag` is the content hash the edit was based on
 * (null: the file must not exist yet; undefined: unconditional, only for an
 * explicit "overwrite"). Content larger than one part is staged with
 * `fs.writePart` and committed at once, so the workspace never sees half a file.
 */
export async function writeRemoteFile(
  client: WorkspaceRpcClient,
  path: string,
  content: string | Uint8Array,
  expectedEtag: string | null | undefined,
  scope: PathScope = {},
): Promise<RemoteWriteResult> {
  const rel = remoteFilePath(path, scope.absolute, scope.machine);
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  if (bytes.length > FS_MAX_FILE_BYTES) throw new WorkspaceRpcError("too_large", `${rel} is larger than ${FS_MAX_FILE_BYTES} bytes`, "fs.write");
  const condition = expectedEtag === undefined ? {} : { expectedEtag };
  if (bytes.length <= FS_PART_BYTES) {
    const body = typeof content === "string" ? { text: content } : { dataB64: encodeBase64(bytes) };
    return client.mutate<RemoteWriteResult>("fs.write", { path: rel, ...body, ...condition });
  }
  const uploadId = `upload-${randomUuid().replace(/-/g, "")}`;
  for (let offset = 0; offset < bytes.length; offset += FS_PART_BYTES) {
    const part = bytes.subarray(offset, Math.min(bytes.length, offset + FS_PART_BYTES));
    await client.mutate("fs.writePart", { uploadId, offset, dataB64: encodeBase64(part) });
  }
  return client.mutate<RemoteWriteResult>("fs.write", { path: rel, uploadId, size: bytes.length, ...condition });
}

/**
 * Search file contents. Aborting `signal` cancels the search on the
 * runtime (`fs.cancel`) and rejects with an `AbortError`; results of a
 * search nobody waits for are never delivered.
 */
export async function searchRemote(client: WorkspaceRpcClient, query: RemoteSearchQuery, signal?: AbortSignal): Promise<RemoteSearchResult> {
  abortIfNeeded(signal);
  const searchId = `search-${randomUuid().replace(/-/g, "")}`;
  const params: Record<string, unknown> = { searchId, query: query.query, regex: !!query.regex, caseSensitive: !!query.caseSensitive };
  if (query.wholeWord) params.wholeWord = true;
  if (query.path) params.path = remoteFilePath(query.path, query.absolute, query.machine);
  if (query.maxResults) params.maxResults = query.maxResults;
  const request = client.call<RemoteSearchResult & { searchId: string }>("fs.search", params);
  if (!signal) return request;
  return new Promise<RemoteSearchResult>((resolve, reject) => {
    const abort = () => {
      void client.call("fs.cancel", { searchId }).catch(() => undefined);
      reject(abortError());
    };
    signal.addEventListener("abort", abort, { once: true });
    request.then(
      (result) => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) reject(abortError());
        else resolve(result);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(signal.aborted ? abortError() : error);
      },
    );
  });
}

/** Cancel an in-flight `fs.search` by its `searchId`. */
export async function cancelRemoteSearch(client: WorkspaceRpcClient, searchId: string): Promise<RemoteCancelSearchResult> {
  return client.call<RemoteCancelSearchResult>("fs.cancel", { searchId });
}

function abortError(): Error {
  const error = new Error("The request was cancelled");
  error.name = "AbortError";
  return error;
}

function abortIfNeeded(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}

function callWithAbort<T>(request: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return request;
  if (signal.aborted) {
    void request.catch(() => undefined);
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    request.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(abortError());
        else resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(signal.aborted ? abortError() : error);
      },
    );
  });
}

function decodeInto(target: Uint8Array, offset: number, base64: string): number {
  const binary = atob(base64);
  if (offset < 0 || offset + binary.length > target.length) {
    throw new WorkspaceRpcError("conflict", "the file grew while it was being read", "fs.read");
  }
  for (let index = 0; index < binary.length; index++) target[offset + index] = binary.charCodeAt(index);
  return binary.length;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}
