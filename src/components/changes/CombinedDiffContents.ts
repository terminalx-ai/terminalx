import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { api } from "@/lib/api";
import type { GitSource } from "@/lib/gitSource";
import type { ChangedFile } from "@/types/session";
import { TOO_LARGE } from "./FileDiff";

export const COMBINED_READ_CONCURRENCY = 4;
const CACHE_BYTES = 16 * 1024 * 1024;
const CACHE_ENTRIES = 256;

export interface CombinedContents {
  before: string;
  after: string;
  isTooLarge?: boolean;
  size?: number | null;
  error?: string;
}

interface CachedRead {
  promise: Promise<CombinedContents>;
  value?: CombinedContents;
}

/** A view owns this queue. Both queued and running immutable reads are shared
 * across equivalent refreshes; obsolete queued work never starts. */
export class CombinedContentsCache {
  private entries = new Map<string, CachedRead>();
  private queue: (() => void)[] = [];
  private queueIndex = 0;
  private active = 0;
  private bytes = 0;
  private resolved = 0;
  private wanted = new Set<string>();

  retain(keys: readonly string[]) { this.wanted = new Set(keys); }

  peek(key: string) { return this.entries.get(key)?.value; }

  read(key: string, load: () => Promise<CombinedContents>): Promise<CombinedContents> {
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.entries.set(key, existing);
      return existing.promise;
    }
    const entry: CachedRead = { promise: Promise.resolve({ before: "", after: "" }) };
    entry.promise = new Promise<CombinedContents>((resolve, reject) => {
      this.queue.push(() => {
        if (!this.wanted.has(key)) {
          this.entries.delete(key);
          reject(new Error("Comparison superseded"));
          return;
        }
        this.active++;
        void load().then((value) => {
          entry.value = value;
          this.bytes += 2 * (value.before.length + value.after.length);
          this.resolved++;
          resolve(value);
        }, (error: unknown) => {
          this.entries.delete(key); // Errors must be retryable.
          reject(error);
        }).finally(() => {
          this.active--;
          this.prune();
          this.drain();
        });
      });
    });
    this.entries.set(key, entry);
    this.drain();
    return entry.promise;
  }

  private drain() {
    while (this.active < COMBINED_READ_CONCURRENCY && this.queueIndex < this.queue.length) this.queue[this.queueIndex++]();
    if (this.queueIndex === this.queue.length) { this.queue = []; this.queueIndex = 0; }
  }

  private prune() {
    // Evict oldest resolved pairs only when a bound is exceeded; pending work
    // stays deduplicated without scanning the whole queue on every completion.
    if (this.resolved <= CACHE_ENTRIES && this.bytes <= CACHE_BYTES) return;
    for (const [key, entry] of this.entries) {
      if (!entry.value) continue;
      this.bytes -= 2 * (entry.value.before.length + entry.value.after.length);
      this.resolved--;
      this.entries.delete(key);
      if (this.resolved <= CACHE_ENTRIES && this.bytes <= CACHE_BYTES) break;
    }
  }
}

function immutable(tree: string | null | undefined): boolean {
  // Symbolic refs (including HEAD) and a null worktree head can change in place.
  return !!tree && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(tree);
}

/** How long the review guide waits with no new text arriving before it runs on what has been read. */
export const CONTENTS_STALL_MS = 10_000;

/**
 * True while text is still arriving. A read that never answers (a dropped connection, a hung disk) must not hold back
 * the rest, so this ends once nothing has arrived for `CONTENTS_STALL_MS`. A status poll then reads the same files
 * again: until they are back it is true again, so nobody works from less text than there was, but no longer than that.
 */
export function useContentsArriving(loading: boolean, read: number): boolean {
  const [stalled, setStalled] = useState(false);
  // The most files read so far in this load: a status poll starts reads over, and must not start the wait over too.
  const most = useRef(0);
  most.current = loading ? Math.max(most.current, read) : 0;
  const progress = most.current;
  useEffect(() => {
    if (!loading) {
      setStalled(false);
      return;
    }
    const timer = setTimeout(() => setStalled(true), CONTENTS_STALL_MS);
    return () => clearTimeout(timer);
  }, [loading, progress]);
  const [, settle] = useReducer((count: number) => count + 1, 0);
  const now = useRef(read);
  now.current = read;
  const catchingUp = loading && stalled && read < progress;
  useEffect(() => {
    if (!catchingUp) return;
    const timer = setTimeout(() => {
      // What does not come back is counted as unread from here on.
      most.current = now.current;
      settle();
    }, CONTENTS_STALL_MS);
    return () => clearTimeout(timer);
  }, [catchingUp]);
  return loading && (!stalled || catchingUp);
}

export function useCombinedDiffContents(source: GitSource | undefined, files: readonly ChangedFile[] | undefined, base: string | undefined, head: string | null, enabled: boolean) {
  const sourceRevision = useRef(0);
  const { cache, owner } = useMemo(() => ({ cache: new CombinedContentsCache(), owner: ++sourceRevision.current }), [source]);
  const revision = useRef(0);
  const requests = useMemo(() => {
    const generation = ++revision.current;
    return (enabled && source && base ? files ?? [] : []).map((file) => ({
      file,
      // A stable after-blob identity can survive a new tree caused by edits in
      // another file. The before side is still pinned by the immutable base.
      key: JSON.stringify([owner, source?.key, base, immutable(base) && immutable(head) && file.blobHash ? null : head, file.path, file.oldPath, file.status, file.blobHash,
        immutable(base) && immutable(head) ? null : generation]),
    }));
  }, [owner, source, files, base, head, enabled]);
  const [loaded, setLoaded] = useState<Map<string, CombinedContents>>(() => new Map());
  const currentContents = useRef(loaded);
  currentContents.current = loaded;

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    cache.retain(requests.map((request) => request.key));
    const next = new Map<string, CombinedContents>();
    for (const { key } of requests) {
      // The current comparison already owns these strings, independently of
      // the bounded history cache. Large current reviews must not thrash it.
      const known = currentContents.current.get(key) ?? cache.peek(key);
      if (known && !known.error) next.set(key, known);
    }
    const publish = () => {
      timer = undefined;
      if (!cancelled) setLoaded(new Map(next));
    };
    publish();
    for (const { file, key } of requests) {
      if (next.has(key) || !source || !base) continue;
      void cache.read(key, async () => {
        const read = (path: string) => typeof source.fileContentsAt === "function"
          ? source.fileContentsAt(path, base, head)
          : !source.cloud && source.key.startsWith("local:")
            ? api.fileContentsAt(source.key.slice(6), path, base, head)
            : Promise.resolve({ before: "", after: "", beforeSize: null, afterSize: null });
        const after = await read(file.path);
        const before = file.oldPath ? await read(file.oldPath) : after;
        if (before.before === TOO_LARGE || after.after === TOO_LARGE) {
          return { before: "", after: "", isTooLarge: true, size: after.after === TOO_LARGE ? after.afterSize : before.beforeSize };
        }
        return { before: before.before ?? "", after: after.after ?? "" };
      }).catch((error: unknown) => ({ before: "", after: "", error: source.errorMessage(error) })).then((value) => {
        if (cancelled) return;
        next.set(key, value);
        // Publish a batch, without blocking visible files on the slowest read.
        if (!timer) timer = setTimeout(publish, 16);
      });
    }
    return () => { cancelled = true; cache.retain([]); if (timer) clearTimeout(timer); };
  }, [cache, requests, source, base, head]);

  const contents = useMemo(() => Object.fromEntries(requests.flatMap(({ key, file }) => {
    // Do not expose a previous range or mutable generation while its effect starts.
    const value = loaded.get(key) ?? cache.peek(key);
    return value ? [[file.path, value]] : [];
  })), [requests, loaded, cache]);
  return { contents, loading: requests.some(({ file }) => !contents[file.path]) };
}
