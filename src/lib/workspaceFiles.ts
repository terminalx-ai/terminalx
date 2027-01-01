import { useSyncExternalStore } from "react";
import { WorkspaceRpcError, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { listRepositories, type RemoteRepository } from "@terminalx/portable/workspaceGit";
import {
  FS_MAX_FILE_BYTES,
  listRemoteDir,
  readRemoteFile,
  remoteFilePath,
  RemotePathError,
  remotePath,
  searchRemote,
  statRemote,
  writeRemoteFile,
} from "@terminalx/portable/workspaceFiles";
import { files, fs, type DirEntry, type FileCount, type FileHit, type FileList, type ReplaceReport, type ReplaceTarget, type TextHit, type TextSearch } from "@/lib/api";
import type { ChangeStatus } from "@/types/session";

/**
 * Where the file tree and editor read and write (PRO-24): the local checkout
 * through the Tauri commands, or a cloud workspace through its runtime's
 * `fs/1` (docs/CLOUD-FILES.md). A cloud source only ever sends
 * workspace-relative paths over its own connection (or, on a machine, its
 * project's own worktree outside the project's folder by absolute path, which
 * the runtime checks against that project's worktrees), so nothing it does can
 * reach a file on this computer or in another workspace.
 */
export interface FileSource {
  /** `local:<root>`, or the cloud workspace's target key. */
  readonly key: string;
  readonly kind: "local" | "cloud";
  /** A participant may browse and read a cloud workspace, not change it. */
  readonly readOnly: boolean;
  listDir(rel: string): Promise<SourceEntry[]>;
  /** `toEdit`: for an editor, which needs the whole of a large local file, and its encoding. */
  readText(rel: string, options?: { toEdit?: boolean }): Promise<SourceText>;
  /**
   * Replace a file's text. `base` is the file the buffer was based on
   * (`saveBase`): the save is refused with a conflict if it changed since.
   * Null: the file must not exist. Undefined overwrites. `encoding` is what
   * the file was read in, where that is not UTF-8.
   */
  writeText(rel: string, text: string, base: string | null | undefined, encoding?: string): Promise<FileState>;
  /**
   * The file's current state, or null when it is gone. `etag` asks for the
   * content hash even of a large file (a cloud save needs it).
   */
  stat(rel: string, options?: { etag?: boolean }): Promise<FileState | null>;
  /** Changed paths as they happen; null means "re-read everything" (after a reconnect). */
  watch?(listener: (paths: string[] | null) => void): () => void;
  /** Git status of changed files, for the tree's badges. */
  changes?(): Promise<{ path: string; status: ChangeStatus }[]>;
  /**
   * Grep the files. `replacement` asks each hit to carry what its matches
   * would become (a preview; nothing is written). `limit` caps the hits.
   */
  search?(query: SearchQuery, signal: AbortSignal): Promise<TextSearch>;
  /** Fuzzy file-name search, best first (Quick Open). `includeIgnored` needs `findsIgnored`. */
  findFiles?(query: string, limit: number, options?: { includeIgnored?: boolean }): Promise<FileHit[]>;
  /** `findFiles` can search the files Git ignores too. */
  readonly findsIgnored?: boolean;
  /** How many files `findFiles` looks through. */
  countFiles?(options?: { includeIgnored?: boolean }): Promise<FileCount>;
  /** Every file the tree can show, by the tree's own rules, for the All files filter. */
  listFiles?(limit?: number): Promise<FileList>;
  /**
   * Rewrite matches in files. Null `targets` walks every searchable file,
   * skipping the paths in `skip`. Local only for now.
   */
  replaceText?(input: ReplaceInput): Promise<ReplaceReport>;
  /** A media file as an object URL; release it when done. */
  readMedia?(rel: string): Promise<{ url: string; state: FileState; release(): void }>;
  /** Raw bytes of a file (up to 32 MB on cloud), used for downloading large text or media files. */
  readBytes?(rel: string, options?: { maxBytes?: number }): Promise<{ bytes: Uint8Array; mediaType?: string | null; version: string; etag?: string }>;
  /** Delete a file or folder. */
  delete?(rel: string): Promise<void>;
  /** Rename or move a file or folder. */
  rename?(from: string, to: string): Promise<void>;
  /** Create a directory. */
  mkdir?(rel: string): Promise<void>;
}

export interface SearchQuery {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  /** Only matches that stand as whole words. */
  wholeWord?: boolean;
  replacement?: string;
  limit?: number;
}

export interface ReplaceInput {
  query: string;
  replacement: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord?: boolean;
  targets: ReplaceTarget[] | null;
  skip: string[];
}

export interface SourceEntry extends DirEntry {
  /** A symlink that leaves the workspace: shown, never followed. */
  escapes?: boolean;
  symlink?: boolean;
}

/** Enough to tell whether a file changed since it was read. */
export interface FileState {
  /** Cheap identity (mtime locally; size, mtime and inode remotely). */
  version: string;
  /** Content hash, where known; a save is conditional on it. */
  etag?: string;
}

export interface SourceText extends FileState {
  content: string;
  size: number;
  binary: boolean;
  truncated: boolean;
  /** Not UTF-8: the content lost characters. Only a local file is read this way. */
  lossy?: boolean;
  /** Not UTF-8, but read whole: a save hands this back, so the file keeps its encoding. */
  encoding?: string;
}

/** Text files larger than this are not opened for editing remotely. */
export const CLOUD_TEXT_LIMIT = 4 * 1024 * 1024;
export const CLOUD_MEDIA_LIMIT = FS_MAX_FILE_BYTES;

/** A different file state; a matching content hash means nothing that matters changed. */
export function changedSince(before: FileState, now: FileState | null): boolean {
  if (!now) return true;
  if (now.version === before.version) return false;
  return !(before.etag && now.etag && before.etag === now.etag);
}

/** What a save is conditional on: the content hash in the cloud, the version of a local file, which has no hash. */
export function saveBase(source: FileSource, state: FileState): string | undefined {
  return state.etag ?? (source.kind === "local" ? state.version : undefined);
}

/** How the backend refuses a save over a version nobody read: `CHANGED_SINCE_READ` in `src-tauri/src/files.rs`. */
const CHANGED_SINCE_READ = "changed on disk since it was read";
/** How it refuses a character the file's encoding has no place for: `CANNOT_HOLD` in `src-tauri/src/text_encoding.rs`. */
const CANNOT_HOLD = "cannot be written in this file's encoding";

/** A save that only failed because of the file's encoding; as UTF-8 it would work. */
export const isEncodingRefusal = (error: unknown): boolean => String(error instanceof Error ? error.message : error).includes(CANNOT_HOLD);

/** The local checkout, exactly as the editor used it before cloud workspaces. */
export function localFileSource(root: string): FileSource {
  const abs = (rel: string) => (rel ? `${root}/${rel}` : root);
  return {
    key: `local:${root}`,
    kind: "local",
    readOnly: false,
    listDir: (rel) => fs.listDir(root, rel),
    readText: async (rel, options) => {
      const file = await (options ? fs.readText(abs(rel), options) : fs.readText(abs(rel)));
      return { ...file, version: String(file.mtimeMs) };
    },
    // A null base means the file must not exist: an exclusive create, so a file made in the meantime is never emptied.
    writeText: async (rel, text, base, encoding) => {
      if (base === null) {
        try {
          return { version: String(await (encoding ? fs.createText(abs(rel), text, encoding) : fs.createText(abs(rel), text))) };
        } catch (error) {
          if (String(error).includes("already exists")) throw Object.assign(new Error(String(error)), { code: "conflict" });
          throw error;
        }
      }
      if (base === undefined) return { version: String(await (encoding ? fs.writeText(abs(rel), text, undefined, encoding) : fs.writeText(abs(rel), text))) };
      try {
        return { version: String(await (encoding ? fs.writeText(abs(rel), text, Number(base), encoding) : fs.writeText(abs(rel), text, Number(base)))) };
      } catch (error) {
        if (String(error).includes(CHANGED_SINCE_READ)) throw Object.assign(new Error(String(error)), { code: "conflict" });
        throw error;
      }
    },
    stat: async (rel) => {
      const mtime = await fs.mtime(abs(rel));
      return mtime == null ? null : { version: String(mtime) };
    },
    search: ({ query, regex, caseSensitive, wholeWord, limit, replacement }) => fs.searchText(root, query, regex, caseSensitive, limit, replacement, !!wholeWord),
    findFiles: (query, limit, options) => files.search(root, query, limit, !!options?.includeIgnored),
    findsIgnored: true,
    countFiles: (options) => files.count(root, !!options?.includeIgnored),
    listFiles: (limit) => files.list(root, limit),
    replaceText: ({ query, replacement, regex, caseSensitive, wholeWord, targets, skip }) => fs.replaceText(root, query, replacement, regex, caseSensitive, targets, skip, !!wholeWord),
  };
}

const WORD = /[\p{L}\p{N}_]/u;
const isWord = (c: string | undefined) => !!c && WORD.test(c);

/**
 * The cloud runtime's search speaks literal and regex only, so a whole-word
 * literal goes as a regex with `\b` on each edge that is a word character,
 * the pattern the local backend builds. A whole-word regex goes as typed and
 * its hits are filtered by `keepWholeWords`.
 */
export function wholeWordRemoteQuery(query: SearchQuery): { query: string; regex: boolean } {
  if (query.regex || !query.query) return { query: query.query, regex: query.regex };
  const chars = [...query.query];
  const edge = (c: string | undefined) => (isWord(c) ? "\\b" : "");
  const escaped = query.query.replace(/[\\.+*?()|[\]{}^$]/g, "\\$&");
  return { query: `${edge(chars[0])}${escaped}${edge(chars[chars.length - 1])}`, regex: true };
}

/**
 * Drop the matches that start or end inside a word, and the lines left with
 * none. Offsets are characters, as hits carry them.
 */
export function keepWholeWords(hits: TextHit[]): TextHit[] {
  const out: TextHit[] = [];
  for (const h of hits) {
    const chars = [...h.text];
    const cuts = (at: number) => isWord(chars[at - 1]) && isWord(chars[at]);
    const keep = h.matches.map(([s, e]) => e > s && !cuts(s) && !cuts(e));
    const matches = h.matches.filter((_, i) => keep[i]);
    if (!matches.length) continue;
    out.push({ ...h, col: matches[0][0], matches, replacements: h.replacements?.filter((_, i) => keep[i]) });
  }
  return out;
}

/** A request whose workspace was closed or switched away from; its answer is dropped. */
export class StaleRequestError extends Error {
  constructor() {
    super("The workspace was closed");
    this.name = "StaleRequestError";
  }
}

export interface CloudFileSource extends FileSource {
  readonly kind: "cloud";
  /** Stop watching, cancel searches and drop every answer still on its way. */
  dispose(): void;
}

const PORCELAIN: Record<string, ChangeStatus> = { "?": "added", A: "added", M: "modified", D: "deleted", R: "renamed", C: "added" };

/**
 * A cloud workspace's files over one connection. `base` roots it at a
 * folder of the workspace (a machine session's worktree inside its project,
 * PRO-347), or at a machine project's worktree outside its folder by the
 * absolute path `git.repositories` lists (PRO-405): every path it takes and
 * gives is relative to that folder, as a local session's are to its `cwd`.
 * Empty for the workspace's own root. `machine`: a machine project's files,
 * whose paths have `/` as their only separator, so a backslash in a Unix
 * checkout or file name stays literal (`remotePath`).
 */
/** The path beneath a file root, in project-relative or absolute coordinates. */
export function pathInFileRoot(root: string, path: string): string | null {
  if (root.startsWith("/") !== path.startsWith("/")) return null;
  if (!root) return path;
  if (path === root) return "";
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null;
}

export function cloudFileSource(
  key: string,
  client: WorkspaceRpcClient,
  readOnly: boolean,
  base = "",
  discoverRepositories: () => Promise<readonly RemoteRepository[]> = () => listRepositories(client),
  machine = false,
): CloudFileSource {
  const absolute = base.startsWith("/");
  const root = base ? remoteFilePath(base, absolute, machine) : "";
  /** Only a source rooted at an outside worktree names absolute paths, and only under its root. */
  const scope = { absolute, machine };
  /** The runtime's path for one of ours. */
  const inside = (rel: string) => {
    if (!root || !rel) return root || rel;
    if (!absolute) return `${root}/${remotePath(rel, machine)}`;
    if (rel.startsWith("/")) throw new RemotePathError(`${rel} is not a checkout-relative path`);
    const suffix = rel.split("/").filter((part) => part !== ".").join("/");
    return remoteFilePath(`${root}/${suffix}`, true);
  };
  /** The runtime's validated path for mutations (`fs.delete`, `fs.rename`, `fs.mkdir`). */
  const validatedInside = (rel: string) => (root ? inside(rel) : remotePath(rel, machine));
  const mutateFs = <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const fn = typeof client.mutate === "function" ? client.mutate.bind(client) : client.call.bind(client);
    return live(fn<T>(method, params)).then((result) => {
      cachedFileList = null;
      return result;
    });
  };
  /** Ours for one of the runtime's; one outside the base is not ours (null). */
  const outside = (path: string) => root ? pathInFileRoot(root, path) : path;
  let disposed = false;
  let epoch = 0;
  const controllers = new Set<AbortController>();
  const PERMANENT_WATCH_REFUSALS = new Set([
    "permission_denied",
    "forbidden",
    "not_found",
    "capability_not_granted",
    "invalid_params",
    "method_not_found",
  ]);
  const listeners = new Set<(paths: string[] | null) => void>();
  let stopWatch: (() => void) | null = null;
  let watching: Promise<void> | null = null;
  let watchRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let watchAttempt = 0;

  const clearWatchRetry = () => {
    if (watchRetryTimer !== null) {
      clearTimeout(watchRetryTimer);
      watchRetryTimer = null;
    }
  };

  const live = <T>(request: Promise<T>): Promise<T> => {
    const requestEpoch = epoch;
    return request.then(
      (value) => {
        if (disposed || epoch !== requestEpoch) throw new StaleRequestError();
        return value;
      },
      (error) => {
        throw disposed || epoch !== requestEpoch ? new StaleRequestError() : error;
      },
    );
  };

  const ensureWatch = () => {
    if (watching || stopWatch || disposed || listeners.size === 0) return;
    clearWatchRetry();
    const watchEpoch = epoch;
    const pending = client
      .watchFiles(root, (paths) => {
        if (disposed || epoch !== watchEpoch) return;
        cachedFileList = null;
        const ours = paths === null ? null : paths.flatMap((path) => outside(path) ?? []);
        for (const listener of listeners) listener(ours);
      })
      .then((stop) => {
        watchAttempt = 0;
        if (disposed || epoch !== watchEpoch) stop();
        else stopWatch = stop;
      })
      .catch((error: unknown) => {
        if (watching === pending) watching = null;
        if (disposed || epoch !== watchEpoch || listeners.size === 0) return;
        const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : null;
        if (code && PERMANENT_WATCH_REFUSALS.has(code)) return;
        const connState = (client as { connection?: { state?: string } }).connection?.state;
        if (connState && connState !== "connected") return;
        const delay = Math.min(10_000, 250 * 2 ** watchAttempt++);
        watchRetryTimer = setTimeout(() => {
          watchRetryTimer = null;
          if (!disposed && epoch === watchEpoch && listeners.size > 0) ensureWatch();
        }, delay);
      });
    watching = pending;
  };

  const CLOUD_SKIP_DIRS = new Set([".git", ".DS_Store", "node_modules", "target", "dist", "build", ".next", ".venv", "__pycache__"]);
  let cachedFileList: { at: number; list: FileList } | null = null;
  const CLOUD_LIST_TTL_MS = 10_000;
  const listCloudFiles = async (limit = 2_000): Promise<FileList> => {
    const now = Date.now();
    if (cachedFileList && now - cachedFileList.at < CLOUD_LIST_TTL_MS && (!cachedFileList.list.truncated || cachedFileList.list.paths.length >= limit)) {
      return cachedFileList.list;
    }
    const paths: string[] = [];
    let truncated = false;
    const queue: string[] = [""];
    const seenDirs = new Set<string>([""]);
    const maxDirs = 200;
    let visited = 0;
    while (queue.length > 0 && visited < maxDirs) {
      const batch = queue.splice(0, 6);
      visited += batch.length;
      const results = await Promise.all(
        batch.map(async (dir) => {
          try {
            const listing = await live(listRemoteDir(client, inside(dir), scope));
            return { dir, entries: listing.entries };
          } catch {
            return { dir, entries: [] };
          }
        }),
      );
      for (const { dir, entries } of results) {
        for (const entry of entries) {
          if (CLOUD_SKIP_DIRS.has(entry.name)) continue;
          if (entry.escapes) continue;
          const rel = outside(entry.path) ?? (dir ? `${dir}/${entry.name}` : entry.name);
          if (entry.kind === "directory") {
            if (entry.symlink || seenDirs.has(rel)) continue;
            seenDirs.add(rel);
            queue.push(rel);
          } else {
            paths.push(rel);
            if (paths.length >= limit) {
              truncated = true;
              break;
            }
          }
        }
        if (truncated) break;
      }
      if (truncated) break;
    }
    if (queue.length > 0) truncated = true;
    const list: FileList = { paths, truncated };
    cachedFileList = { at: Date.now(), list };
    return list;
  };

  const source: CloudFileSource = {
    key,
    kind: "cloud",
    readOnly,
    listDir: (rel) =>
      live(listRemoteDir(client, inside(rel), scope)).then((listing) =>
        listing.entries
          .filter((entry) => entry.name !== ".git" && entry.name !== ".DS_Store")
          .map((entry) => ({
            name: entry.name,
            path: outside(entry.path) ?? entry.name,
            isDir: entry.kind === "directory",
            symlink: entry.symlink,
            escapes: entry.escapes,
          }))
          .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase())),
      ),
    listFiles: (limit) => listCloudFiles(limit),
    countFiles: async () => {
      const list = await listCloudFiles();
      return { files: list.paths.length, truncated: list.truncated };
    },
    findFiles: async (query, limit = 40) => {
      const list = await listCloudFiles();
      const needle = query.trim().toLowerCase();
      if (!needle) {
        return list.paths.slice(0, limit).map((path) => ({
          path,
          name: path.split("/").pop() ?? path,
          score: 0,
        }));
      }
      const hits: FileHit[] = [];
      for (const path of list.paths) {
        const name = path.split("/").pop() ?? path;
        const lowerName = name.toLowerCase();
        const lowerPath = path.toLowerCase();
        let score = -1;
        if (lowerName === needle) score = 1000;
        else if (lowerName.startsWith(needle)) score = 800 - name.length;
        else if (lowerName.includes(needle)) score = 600 - name.length;
        else if (lowerPath.includes(needle)) score = 400 - path.length;
        else {
          let qi = 0;
          for (let i = 0; i < lowerPath.length && qi < needle.length; i += 1) {
            if (lowerPath[i] === needle[qi]) qi += 1;
          }
          if (qi === needle.length) score = 200 - path.length;
        }
        if (score >= 0) hits.push({ path, name, score });
      }
      hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
      return hits.slice(0, limit);
    },
    readText: async (rel) => {
      const file = await live(readRemoteFile(client, inside(rel), { maxBytes: CLOUD_TEXT_LIMIT, ...scope }));
      return {
        content: file.text ?? "",
        size: file.size,
        binary: file.binary || file.text === null,
        truncated: false,
        version: file.version,
        etag: file.etag,
      };
    },
    writeText: async (rel, text, baseEtag) => {
      const written = await live(writeRemoteFile(client, inside(rel), text, baseEtag, scope));
      cachedFileList = null;
      return { version: written.version ?? "", etag: written.etag };
    },
    stat: async (rel, options) => {
      try {
        const stat = await live(statRemote(client, inside(rel), { ...options, ...scope }));
        return { version: stat.version ?? String(stat.modifiedMs), etag: stat.etag };
      } catch (error) {
        if (error instanceof Error && "code" in error && (error as { code: string }).code === "not_found") return null;
        throw error;
      }
    },
    watch: (listener) => {
      listeners.add(listener);
      ensureWatch();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) clearWatchRetry();
      };
    },
    changes: async () => {
      type Status = { repository: boolean; repo?: string; files?: { path: string; index: string; worktree: string }[] };
      const repoRoot = (repo: string | undefined) => (repo && repo !== "." ? repo : "");
      const badges = (status: Status, repo: string | undefined) => {
        const base = repoRoot(repo);
        const prefix = base ? `${base}/` : "";
        return (status.repository ? status.files ?? [] : []).flatMap((file) => {
          const path = outside(prefix + file.path);
          const code = file.index === "?" ? "?" : file.worktree !== " " ? file.worktree : file.index;
          const change = PORCELAIN[code];
          return path && change ? [{ path, status: change }] : [];
        });
      };
      const badgesFor = async (repositories: readonly RemoteRepository[]) => {
        const each = await Promise.all(repositories.map(({ repo }) =>
          live(client.call<Status>("git.status", { repo }))
            .then((status) => badges(status, repo))
            .catch(() => []),
        ));
        return each.flat();
      };
      // Include the closest containing repository and every repository visible beneath the Files root.
      if (root) {
        const repositories = await live(discoverRepositories());
        const containing = repositories
          .filter(({ repo }) => pathInFileRoot(repoRoot(repo), root) !== null)
          .sort((a, b) => repoRoot(b.repo).length - repoRoot(a.repo).length)[0];
        const nested = repositories.filter(({ repo }) => pathInFileRoot(root, repoRoot(repo)));
        return badgesFor(containing ? [containing, ...nested] : nested);
      }
      try {
        const status = await live(client.call<Status>("git.status"));
        // Paths are the repository's; a lone clone below the root is prefixed too.
        return badges(status, status.repo);
      } catch (error) {
        if (!(error instanceof WorkspaceRpcError) || error.code !== "ambiguous_repository") throw error;
      }
      // Several repositories (PRO-27): each one's badges, under its directory.
      return badgesFor(await live(listRepositories(client)));
    },
    search: async (query, signal) => {
      const controller = new AbortController();
      controllers.add(controller);
      const forward = () => controller.abort();
      signal.addEventListener("abort", forward, { once: true });
      try {
        const remote = query.wholeWord ? wholeWordRemoteQuery(query) : query;
        const result = await live(searchRemote(client, { query: remote.query, regex: remote.regex, caseSensitive: query.caseSensitive, maxResults: query.limit ?? 500, ...(root ? { path: root, ...scope } : {}) }, controller.signal));
        const found = root ? result.hits.flatMap((hit) => { const path = outside(hit.path); return path === null ? [] : [{ ...hit, path }]; }) : result.hits;
        const hits = query.wholeWord && query.regex ? keepWholeWords(found) : found;
        const fileCount = hits === result.hits ? result.files : new Set(hits.map((h) => h.path)).size;
        return { hits, files: fileCount, capped: result.capped || result.cancelled };
      } finally {
        signal.removeEventListener("abort", forward);
        controllers.delete(controller);
      }
    },
    readMedia: async (rel) => {
      const file = await live(readRemoteFile(client, inside(rel), { maxBytes: CLOUD_MEDIA_LIMIT, ...scope }));
      const blob = new Blob([file.bytes as BlobPart], { type: file.mediaType ?? "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      return { url, state: { version: file.version, etag: file.etag }, release: () => URL.revokeObjectURL(url) };
    },
    readBytes: async (rel, options) => {
      const file = await live(readRemoteFile(client, inside(rel), { maxBytes: options?.maxBytes ?? CLOUD_MEDIA_LIMIT, ...scope }));
      return { bytes: file.bytes, mediaType: file.mediaType, version: file.version, etag: file.etag };
    },
    delete: async (rel) => {
      await mutateFs("fs.delete", { path: validatedInside(rel) });
    },
    rename: async (from, to) => {
      await mutateFs("fs.rename", { from: validatedInside(from), to: validatedInside(to) });
    },
    mkdir: async (rel) => {
      await mutateFs("fs.mkdir", { path: validatedInside(rel) });
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      cachedFileList = null;
      epoch++;
      for (const controller of controllers) controller.abort();
      controllers.clear();
      clearWatchRetry();
      watchAttempt = 0;
      listeners.clear();
      stopWatch?.();
      stopWatch = null;
      watching = null;
    },
  };
  sourceReactivators.set(source, () => {
    if (!disposed) return;
    disposed = false;
    if (listeners.size > 0) {
      ensureWatch();
      for (const listener of listeners) listener(null);
    }
  });
  return source;
}

// ---- the sources editors and trees resolve by key

const sources = new Map<string, FileSource>();
const sourceListeners = new Set<() => void>();
const sourceReactivators = new WeakMap<FileSource, () => void>();

/** Make a cloud workspace's files reachable by editors opened on it. */
export function registerFileSource(source: FileSource): () => void {
  // React StrictMode runs effect cleanup (`dispose()`) and re-runs the effect
  // on the same memoized source; reactivating keeps pre-dispose requests stale
  // while letting the remounted tree and editors read live data.
  sourceReactivators.get(source)?.();
  sources.set(source.key, source);
  for (const listener of sourceListeners) listener();
  return () => {
    if (sources.get(source.key) !== source) return;
    sources.delete(source.key);
    for (const listener of sourceListeners) listener();
  };
}

export function fileSourceFor(sourceKey: string | undefined, root: string): FileSource | null {
  if (!sourceKey) return localFileSource(root);
  return sources.get(sourceKey) ?? null;
}

export function onFileSourcesChanged(listener: () => void): () => void {
  sourceListeners.add(listener);
  return () => sourceListeners.delete(listener);
}

// ---- unsaved cloud buffers, kept while their view is away

/** What a file holds besides its lines, which the editor keeps apart from the text to write it back unchanged. */
export interface FileForm {
  eol: string;
  /** It starts with a byte order mark. */
  bom: boolean;
  /** Its lines did not all end the same way; a save gives them all `eol`. */
  mixed: boolean;
  /** What it is encoded in, when that is not UTF-8. */
  encoding?: string;
}

/** An editor's unsaved text and the file state it was based on. */
export interface StashedBuffer {
  text: string;
  saved: string;
  state: FileState;
  /** `text` and `saved` are without it: lines joined by plain `\n`, no byte order mark. */
  form: FileForm;
}

const stashed = new Map<string, StashedBuffer>();

/**
 * Keep a cloud or review editor's unsaved text when its view unmounts
 * (another session opened, or the connection went away), to restore it when the editor
 * shows again. Nothing is written anywhere; the text lives in memory only.
 */
export function stashBuffer(editorId: string, buffer: StashedBuffer): void {
  stashed.set(editorId, buffer);
}

export function takeStashedBuffer(editorId: string): StashedBuffer | undefined {
  const buffer = stashed.get(editorId);
  stashed.delete(editorId);
  return buffer;
}

/** The editor closed: whatever it had unsaved is gone with it. */
export function discardStashedBuffers(editorIds: string[]): void {
  for (const id of editorIds) stashed.delete(id);
}

/** The user left an organization (CS-18): its workspaces' file sources go; unsaved text goes with their editors. */
export function resetCloudFilesIn(orgId: string): void {
  const prefix = `cloud:${orgId}:`;
  let changed = false;
  for (const [key, source] of sources) {
    if (source.kind === "cloud" && key.startsWith(prefix)) {
      (source as CloudFileSource).dispose();
      sources.delete(key);
      changed = true;
    }
  }
  if (changed) for (const listener of sourceListeners) listener();
}

/** On an account or organization change: nothing of the old identity's workspaces stays. */
export function resetCloudFiles(): void {
  stashed.clear();
  for (const [key, source] of sources) {
    if (source.kind === "cloud") {
      (source as CloudFileSource).dispose();
      sources.delete(key);
    }
  }
  for (const listener of sourceListeners) listener();
}

export { remotePath };

/** The runtime refused a save because the file changed since it was read. */
export function isConflict(error: unknown): boolean {
  return typeof error === "object" && !!error && "code" in error && (error as { code: unknown }).code === "conflict";
}

/** Short text for an error from either source. */
export function fileErrorText(error: unknown): string {
  const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : null;
  switch (code) {
    case "path_forbidden":
      return "This path is outside the workspace and cannot be opened.";
    case "too_large":
      return "This file is too large to open from the cloud VM.";
    case "not_found":
      return "This file no longer exists in the workspace.";
    case "forbidden":
      return "This attachment can read the workspace but not change it.";
    case "conflict":
      return "The file changed in the workspace.";
    case "capability_not_granted":
    case "method_not_found":
      return "The workspace runtime does not serve this; update it to use files.";
    default:
      return error instanceof Error ? error.message : String(error);
  }
}

const MAX_LOCAL_SOURCES = 32;
const localSources = new Map<string, FileSource>();

/**
 * The source an editor entry reads and writes through; null while its cloud
 * workspace is not open. Re-resolves when a workspace opens or closes.
 */
export function useFileSource(sourceKey: string | undefined, root: string): FileSource | null {
  return useSyncExternalStore(onFileSourcesChanged, () => {
    if (sourceKey) return sources.get(sourceKey) ?? null;
    let local = localSources.get(root);
    if (local) {
      localSources.delete(root);
      localSources.set(root, local);
    } else {
      local = localFileSource(root);
      localSources.set(root, local);
      while (localSources.size > MAX_LOCAL_SOURCES) {
        const oldest = localSources.keys().next().value;
        if (oldest === undefined) break;
        localSources.delete(oldest);
      }
    }
    return local;
  });
}
