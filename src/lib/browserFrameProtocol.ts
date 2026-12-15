/**
 * Binary screencast frame protocol and off-main-thread native `<img>` painter.
 *
 * Wire format (must match the Rust backend byte-for-byte):
 * - byte 0: magic = `0x54` ('T')
 * - byte 1: version = `1`
 * - byte 2: format = `1` (jpeg) | `2` (png)
 * - byte 3: flags = bit 0 (`0x01`) set for a crisp HiDPI settle still, `0x00` for a live motion frame
 * - bytes 4..8: `seq` (u32 LE, monotonically increasing per stream)
 * - bytes 8..12: `meta_len` (u32 LE, UTF-8 byte length of JSON metadata)
 * - bytes 12..16: reserved = `0u32` LE
 * - bytes 16..(16 + meta_len): UTF-8 JSON metadata with camelCase keys:
 *   `{"width":f64,"height":f64,"pageScaleFactor":f64,"offsetTop":f64,"scrollOffsetX":f64,"scrollOffsetY":f64}`
 * - bytes (16 + meta_len)..: raw JPEG or PNG bytes (zero-copy subarray)
 */

export const BINARY_FRAME_HEADER_BYTES = 16;
export const BINARY_FRAME_MAGIC = 0x54;
export const BINARY_FRAME_VERSION = 1;
export const BINARY_FRAME_FORMAT_JPEG = 1;
export const BINARY_FRAME_FORMAT_PNG = 2;
export const BINARY_FRAME_FLAG_HIDPI_STILL = 0x01;

export type BinaryBrowserFrameFormat = "jpeg" | "png";

export interface BinaryBrowserFrame {
  seq: number;
  format: BinaryBrowserFrameFormat;
  isHiDpiStill: boolean;
  width: number;
  height: number;
  pageScaleFactor?: number;
  offsetTop?: number;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
  bytes: Uint8Array;
}

export interface FrameLike {
  bytes?: Uint8Array;
  data?: string;
  seq?: number;
  isHiDpiStill?: boolean;
  format?: BinaryBrowserFrameFormat;
  width: number;
  height: number;
  pageScaleFactor?: number;
  offsetTop?: number;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
}

export interface BrowserFramePainterCallbacks {
  onPainted?: (frame: FrameLike) => void;
  onAck?: (seq: number) => void;
}

export interface BrowserFramePainter {
  enqueue(frame: FrameLike): void;
  dispose(): void;
}

const textDecoder = new TextDecoder("utf-8");

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Decode a binary screencast packet into metadata + a zero-copy `Uint8Array`
 * view into `buffer`. Returns `null` for malformed or unsupported packets.
 */
export function decodeBinaryBrowserFrame(buffer: ArrayBuffer): BinaryBrowserFrame | null {
  if (!buffer || typeof buffer.byteLength !== "number" || buffer.byteLength < BINARY_FRAME_HEADER_BYTES) {
    return null;
  }

  const view = new DataView(buffer);
  const magic = view.getUint8(0);
  if (magic !== BINARY_FRAME_MAGIC) return null;

  const version = view.getUint8(1);
  if (version !== BINARY_FRAME_VERSION) return null;

  const formatCode = view.getUint8(2);
  let format: BinaryBrowserFrameFormat;
  if (formatCode === BINARY_FRAME_FORMAT_JPEG) {
    format = "jpeg";
  } else if (formatCode === BINARY_FRAME_FORMAT_PNG) {
    format = "png";
  } else {
    return null;
  }

  const flags = view.getUint8(3);
  const isHiDpiStill = (flags & BINARY_FRAME_FLAG_HIDPI_STILL) !== 0;

  const seq = view.getUint32(4, true);
  const metaLen = view.getUint32(8, true);
  const reserved = view.getUint32(12, true);
  if (reserved !== 0) return null;

  const imageOffset = BINARY_FRAME_HEADER_BYTES + metaLen;
  if (imageOffset > buffer.byteLength) return null;

  let meta: Record<string, unknown>;
  try {
    const metaBytes = new Uint8Array(buffer, BINARY_FRAME_HEADER_BYTES, metaLen);
    const parsed: unknown = JSON.parse(textDecoder.decode(metaBytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    meta = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const width = finiteNumber(meta.width);
  const height = finiteNumber(meta.height);
  if (width === undefined || height === undefined || width < 0 || height < 0) return null;

  const pageScaleFactor = finiteNumber(meta.pageScaleFactor);
  const offsetTop = finiteNumber(meta.offsetTop);
  const scrollOffsetX = finiteNumber(meta.scrollOffsetX);
  const scrollOffsetY = finiteNumber(meta.scrollOffsetY);

  // Zero-copy view over the remaining image payload bytes in `buffer`.
  const bytes = new Uint8Array(buffer, imageOffset);

  return {
    seq,
    format,
    isHiDpiStill,
    width,
    height,
    ...(pageScaleFactor !== undefined ? { pageScaleFactor } : {}),
    ...(offsetTop !== undefined ? { offsetTop } : {}),
    ...(scrollOffsetX !== undefined ? { scrollOffsetX } : {}),
    ...(scrollOffsetY !== undefined ? { scrollOffsetY } : {}),
    bytes,
  };
}

const BASE64_CHUNK_SIZE = 0x8000;

function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const chunks: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + BASE64_CHUNK_SIZE, bytes.byteLength));
    chunks.push(String.fromCharCode.apply(null, slice as unknown as number[]));
  }
  return btoa(chunks.join(""));
}

function base64ToUint8Array(base64: string): Uint8Array {
  const commaIdx = base64.startsWith("data:") ? base64.indexOf(",") : -1;
  const raw = commaIdx >= 0 ? base64.slice(commaIdx + 1) : base64;
  const binary = atob(raw);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Lazily convert a frame (binary `bytes` or legacy base64 `data`) to a `data:` URL.
 * Only call on explicit user actions (Screenshot-to-chat, Notes/Annotate) — never on live frames.
 */
export function frameToDataUrl(frame: Pick<FrameLike, "bytes" | "data" | "format">): string {
  const mime = frame.format === "png" ? "image/png" : "image/jpeg";
  if (frame.bytes && frame.bytes.byteLength > 0) {
    return `data:${mime};base64,${uint8ArrayToBase64(frame.bytes)}`;
  }
  if (frame.data) {
    return frame.data.startsWith("data:") ? frame.data : `data:${mime};base64,${frame.data}`;
  }
  return "";
}

function createFrameUrl(frame: FrameLike): { url: string; isBlob: boolean } {
  const mime = frame.format === "png" ? "image/png" : "image/jpeg";
  const canCreateObjectUrl = typeof URL !== "undefined" && typeof URL.createObjectURL === "function" && typeof Blob !== "undefined";

  if (frame.bytes && frame.bytes.byteLength > 0) {
    if (canCreateObjectUrl) {
      const blob = new Blob([frame.bytes as BlobPart], { type: mime });
      return { url: URL.createObjectURL(blob), isBlob: true };
    }
    return { url: frameToDataUrl(frame), isBlob: false };
  }

  if (frame.data && frame.data.length > 0) {
    if (canCreateObjectUrl) {
      try {
        const decodedBytes = base64ToUint8Array(frame.data);
        const blob = new Blob([decodedBytes as BlobPart], { type: mime });
        return { url: URL.createObjectURL(blob), isBlob: true };
      } catch {
        return { url: frameToDataUrl(frame), isBlob: false };
      }
    }
    return { url: frameToDataUrl(frame), isBlob: false };
  }

  return { url: "", isBlob: false };
}

function loadAndDecodeImage(el: HTMLImageElement, url: string): Promise<void> {
  if (typeof el.decode !== "function") {
    el.src = url;
    return Promise.resolve();
  }
  if (typeof el.addEventListener !== "function") {
    el.src = url;
    return el.decode();
  }
  // In WebKit (macOS WKWebView), calling `el.src = url; await el.decode()` on a reused
  // `<img>` that already has `complete === true` from an earlier frame can resolve early
  // against the previous bitmap, causing a backward-jump to frame N-2 when buffers flip.
  // Waiting for `load` for the newly assigned URL before `decode()` eliminates that race.
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      el.removeEventListener("load", onLoad);
      el.removeEventListener("error", onError);
    };
    const onLoad = () => {
      cleanup();
      void el.decode().then(resolve, reject);
    };
    const onError = () => {
      cleanup();
      reject(new Error("Image load failed"));
    };
    el.addEventListener("load", onLoad, { once: true });
    el.addEventListener("error", onError, { once: true });
    el.src = url;
  });
}

/**
 * Create an imperative single-slot latest-wins async painter for a native `<img>` surface
 * (either a single `HTMLImageElement` or a double-buffered `[front, back]` ping-pong pair).
 *
 * - In double-buffer mode (`[imgA, imgB]`): decodes off the main thread directly into the
 *   hidden in-DOM back buffer (`opacity: 0; z-index: 0`), then atomically flips `zIndex` &
 *   `opacity` without ever mutating the visible front buffer's `src` (zero WebKit 120Hz
 *   reload flicker, zero white flash, native CoreAnimation sRGB rendering).
 * - Enforces strictly monotonic `seq` ordering (dropping & ACKing stale out-of-order frames
 *   while allowing `seq === 1` stream restarts).
 * - If a newer frame arrives while decoding, overwrites the single waiting slot and immediately
 *   ACKs the superseded frame so backend backpressure never stalls.
 * - Revokes replaced Blob URLs safely with zero leaks on overwrite, decode error, and `dispose()`.
 */
export function createBrowserFramePainter(
  target: HTMLImageElement | [HTMLImageElement, HTMLImageElement],
  callbacks: BrowserFramePainterCallbacks = {},
): BrowserFramePainter {
  const pair: [HTMLImageElement, HTMLImageElement] | null = Array.isArray(target) ? target : null;
  const singleImg: HTMLImageElement | null = Array.isArray(target) ? null : target;
  const probe = !pair && typeof Image === "function" ? new Image() : null;
  if (probe) {
    probe.decoding = "async";
  }

  let activeIdx: 0 | 1 = pair && pair[1].style?.zIndex === "2" && pair[0].style?.zIndex === "1" ? 1 : 0;
  const slotPainted: [boolean, boolean] = [false, false];
  if (pair) {
    pair[0].decoding = "async";
    pair[1].decoding = "async";
    const front = pair[activeIdx];
    const back = pair[1 - activeIdx];
    if (front.style) {
      front.style.opacity = "1";
      front.style.zIndex = "2";
    }
    if (back.style) {
      back.style.opacity = "0";
      back.style.zIndex = "1";
    }
  }

  let decoding = false;
  let waiting: FrameLike | null = null;
  let disposed = false;
  let highestSeq = 0;

  // Double-buffer per-slot Blob URL tracking.
  const slotBlobUrls: [string | null, string | null] = [null, null];

  // Single-img deferred Blob URL tracking.
  let activeBlobUrl: string | null = null;
  let pendingRevokeUrl: string | null = null;
  let revokeRafId: number | null = null;

  const safeRevoke = (url: string | null) => {
    if (url && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(url);
    }
  };

  const cancelPendingRevokeTimer = () => {
    if (revokeRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(revokeRafId);
    }
    revokeRafId = null;
  };

  const flushPendingRevoke = () => {
    cancelPendingRevokeTimer();
    if (pendingRevokeUrl) {
      const toRevoke = pendingRevokeUrl;
      pendingRevokeUrl = null;
      safeRevoke(toRevoke);
    }
  };

  const scheduleDeferredRevoke = (oldUrl: string) => {
    flushPendingRevoke();
    pendingRevokeUrl = oldUrl;
    const doRevoke = () => {
      revokeRafId = null;
      if (pendingRevokeUrl === oldUrl) {
        pendingRevokeUrl = null;
        safeRevoke(oldUrl);
      }
    };
    if (typeof requestAnimationFrame === "function") {
      revokeRafId = requestAnimationFrame(doRevoke);
    } else if (typeof queueMicrotask === "function") {
      queueMicrotask(doRevoke);
    } else {
      doRevoke();
    }
  };

  const ack = (frame: FrameLike) => {
    if (frame.seq != null) callbacks.onAck?.(frame.seq);
  };

  const paint = async (frame: FrameLike): Promise<void> => {
    decoding = true;
    let nextUrl = "";
    let isBlob = false;
    let promoted = false;
    try {
      const created = createFrameUrl(frame);
      nextUrl = created.url;
      isBlob = created.isBlob;

      if (nextUrl) {
        if (pair) {
          const backIdx: 0 | 1 = activeIdx === 0 ? 1 : 0;
          const front = pair[activeIdx];
          const back = pair[backIdx];
          // Load & decode off the main thread directly into the in-DOM back buffer without touching `front`.
          await loadAndDecodeImage(back, nextUrl);
          if (disposed) {
            if (isBlob) safeRevoke(nextUrl);
            return;
          }
          // Atomically flip z-index while keeping both painted layers opaque so WebKit/CoreAnimation
          // never culls/re-uploads the GPU texture on flip and front stays behind as a tear-free backing.
          slotPainted[backIdx] = true;
          if (back.style) {
            back.style.opacity = "1";
            back.style.zIndex = "2";
          }
          if (front.style) {
            front.style.zIndex = "1";
            front.style.opacity = slotPainted[activeIdx] ? "1" : "0";
          }
          activeIdx = backIdx;
          const staleSlotUrl = slotBlobUrls[backIdx];
          slotBlobUrls[backIdx] = isBlob ? nextUrl : null;
          promoted = true;
          if (staleSlotUrl && staleSlotUrl !== nextUrl) {
            scheduleDeferredRevoke(staleSlotUrl);
          }
        } else if (singleImg) {
          if (probe) {
            await loadAndDecodeImage(probe, nextUrl);
          }
          if (disposed) {
            if (isBlob) safeRevoke(nextUrl);
            return;
          }
          singleImg.src = nextUrl;
          const previousBlobUrl = activeBlobUrl;
          activeBlobUrl = isBlob ? nextUrl : null;
          promoted = true;
          if (previousBlobUrl && previousBlobUrl !== nextUrl) {
            scheduleDeferredRevoke(previousBlobUrl);
          }
        }
      }
    } catch {
      if (isBlob && !promoted && nextUrl) {
        safeRevoke(nextUrl);
      }
      // Swallow decode errors for a corrupt/aborted frame so the queue never stalls.
    } finally {
      if (!disposed) {
        ack(frame);
        callbacks.onPainted?.(frame);
      }
      decoding = false;
      if (!disposed && waiting) {
        const next = waiting;
        waiting = null;
        void paint(next);
      }
    }
  };

  return {
    enqueue(frame: FrameLike) {
      if (disposed) return;
      if (frame.seq != null) {
        if (frame.seq === 1 && highestSeq > 1) {
          // Backend stream restarted with a fresh FramePacer; reset monotonic watermark.
          highestSeq = 1;
        } else if (frame.seq <= highestSeq) {
          ack(frame);
          return;
        } else {
          highestSeq = frame.seq;
        }
      }
      if (decoding) {
        const superseded = waiting;
        waiting = frame;
        if (superseded) ack(superseded);
        return;
      }
      void paint(frame);
    },
    dispose() {
      disposed = true;
      waiting = null;
      if (slotBlobUrls[0]) {
        const url = slotBlobUrls[0];
        slotBlobUrls[0] = null;
        safeRevoke(url);
      }
      if (slotBlobUrls[1]) {
        const url = slotBlobUrls[1];
        slotBlobUrls[1] = null;
        safeRevoke(url);
      }
      flushPendingRevoke();
      if (activeBlobUrl) {
        const toRevoke = activeBlobUrl;
        activeBlobUrl = null;
        safeRevoke(toRevoke);
      }
    },
  };
}
