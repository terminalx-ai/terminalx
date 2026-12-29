import { Buffer } from "buffer";
import type { NativeMedia } from "../../modules/tx-media";

// Paired hosts round binary reads down to whole base64 triplets. Keep the block size
// divisible by three in JS, Swift and Kotlin so a full block takes just one host request.
export const MEDIA_BLOCK_BYTES = 256 * 1024 - 1;
export interface MediaPart {
  data: string;
  offset: number;
  sizeBytes: number;
  mediaType: string;
  mediaVersion?: string;
}
export interface MediaStream {
  uri: string;
  fileUri: string;
  done: Promise<void>;
  close(remove?: boolean): Promise<void>;
}

/** One bounded RPC pump fills a sparse native cache; seeks move missing blocks ahead of read-ahead. */
export async function startMediaStream(
  native: NativeMedia,
  first: MediaPart,
  read: (offset: number, length: number) => Promise<MediaPart>,
  options: { signal?: AbortSignal; onProgress?: (loaded: number, total: number) => void } = {},
): Promise<MediaStream> {
  if (!Number.isSafeInteger(first.sizeBytes) || first.sizeBytes <= 0 || first.offset !== 0) {
    throw new Error("The computer sent invalid media metadata.");
  }
  const extensions: Record<string, string> = { "video/quicktime": "mov", "video/webm": "webm", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav", "audio/aac": "aac", "audio/ogg": "ogg", "audio/flac": "flac", "audio/aiff": "aiff", "audio/x-caf": "caf" };
  const extension = extensions[first.mediaType] ?? "mp4";
  const cache = await native.create(first.sizeBytes, first.mediaType, extension);
  const blocks = new Set<number>();
  const urgent = new Set<number>();
  let stopped = false;
  let finished = false;
  let loaded = 0;
  let sequential = 0;
  let closePromise: Promise<void> | undefined;
  const listener = native.addListener("range", ({ id, offset }) => {
    if (id === cache.id && Number.isSafeInteger(offset) && offset >= 0 && offset < first.sizeBytes) {
      urgent.add(Math.floor(offset / MEDIA_BLOCK_BYTES) * MEDIA_BLOCK_BYTES);
    }
  });
  const close = (remove = !finished) => {
    stopped = true;
    listener.remove();
    options.signal?.removeEventListener("abort", abort);
    return closePromise ??= native.close(cache.id, remove);
  };
  const abort = () => { void close().catch(() => undefined); };
  options.signal?.addEventListener("abort", abort, { once: true });
  const check = () => {
    if (stopped || options.signal?.aborted) throw new Error("Download cancelled.");
  };
  const done = (async () => {
    try {
      check();
      while (loaded < first.sizeBytes) {
        check();
        while (blocks.has(sequential)) sequential += MEDIA_BLOCK_BYTES;
        let offset = sequential;
        for (const wanted of urgent) {
          urgent.delete(wanted);
          if (!blocks.has(wanted)) { offset = wanted; break; }
        }
        const length = Math.min(MEDIA_BLOCK_BYTES, first.sizeBytes - offset);
        const block = new Uint8Array(length);
        let written = 0;
        while (written < length) {
          check();
          const remaining = length - written;
          // The last read can be rounded up because the host stops at the end of the file.
          const limit = offset + length === first.sizeBytes ? Math.ceil(remaining / 3) * 3 : remaining;
          const part = offset === 0 && written === 0 ? first : await read(offset + written, limit);
          check();
          const bytes = Buffer.from(part.data, "base64");
          if (part.offset !== offset + written || part.sizeBytes !== first.sizeBytes
            || part.mediaType !== first.mediaType || part.mediaVersion !== first.mediaVersion
            || bytes.length === 0 || bytes.length > length - written) {
            throw new Error("The media changed or the computer sent an incomplete range. Retry to reload it.");
          }
          block.set(bytes, written);
          written += bytes.length;
        }
        await native.write(cache.id, offset, Buffer.from(block).toString("base64"));
        check();
        blocks.add(offset);
        loaded += length;
        options.onProgress?.(loaded, first.sizeBytes);
      }
      await native.complete(cache.id);
      check();
      finished = true;
      // Keep the URL alive for the current player; replay can open fileUri without any RPC.
      listener.remove();
      options.signal?.removeEventListener("abort", abort);
    } catch (error) {
      await close(true);
      throw error;
    }
  })();
  // A consumer may install its error handler after presenting the player.
  void done.catch(() => undefined);
  return { uri: cache.uri, fileUri: cache.fileUri, done, close };
}

/** The OS can evict a completed cache file between views. */
export async function mediaCacheExists(uri: string): Promise<boolean> {
  if (!uri.startsWith("file:")) return true;
  try {
    const { File } = await import("expo-file-system");
    return new File(uri).exists;
  } catch { return false; }
}

export function removeMediaCache(uri: string | null | undefined): void {
  if (!uri?.startsWith("file:")) return;
  void import("expo-file-system").then(({ File }) => {
    const file = new File(uri);
    if (file.exists) file.delete();
  }).catch(() => undefined);
}
