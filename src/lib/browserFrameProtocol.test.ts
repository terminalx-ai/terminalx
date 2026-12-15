import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BINARY_FRAME_FLAG_HIDPI_STILL,
  BINARY_FRAME_FORMAT_JPEG,
  BINARY_FRAME_FORMAT_PNG,
  BINARY_FRAME_HEADER_BYTES,
  BINARY_FRAME_MAGIC,
  BINARY_FRAME_VERSION,
  createBrowserFramePainter,
  decodeBinaryBrowserFrame,
  frameToDataUrl,
  type FrameLike,
} from "./browserFrameProtocol";

function encodePacket(opts: {
  magic?: number;
  version?: number;
  format?: number;
  flags?: number;
  seq?: number;
  reserved?: number;
  meta?: Record<string, unknown> | string;
  metaLenOverride?: number;
  payload?: Uint8Array;
}): ArrayBuffer {
  const encoder = new TextEncoder();
  const metaBytes =
    typeof opts.meta === "string"
      ? encoder.encode(opts.meta)
      : encoder.encode(JSON.stringify(opts.meta ?? { width: 1280, height: 800, pageScaleFactor: 1, offsetTop: 0, scrollOffsetX: 0, scrollOffsetY: 0 }));
  const payload = opts.payload ?? new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const total = BINARY_FRAME_HEADER_BYTES + metaBytes.byteLength + payload.byteLength;
  const buf = new ArrayBuffer(total);
  const view = new DataView(buf);
  view.setUint8(0, opts.magic ?? BINARY_FRAME_MAGIC);
  view.setUint8(1, opts.version ?? BINARY_FRAME_VERSION);
  view.setUint8(2, opts.format ?? BINARY_FRAME_FORMAT_JPEG);
  view.setUint8(3, opts.flags ?? 0);
  view.setUint32(4, opts.seq ?? 1, true);
  view.setUint32(8, opts.metaLenOverride ?? metaBytes.byteLength, true);
  view.setUint32(12, opts.reserved ?? 0, true);
  new Uint8Array(buf, BINARY_FRAME_HEADER_BYTES, metaBytes.byteLength).set(metaBytes);
  new Uint8Array(buf, BINARY_FRAME_HEADER_BYTES + metaBytes.byteLength).set(payload);
  return buf;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("decodeBinaryBrowserFrame", () => {
  it("decodes a valid JPEG live frame with zero-copy payload subarray", () => {
    const payload = new Uint8Array([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9]);
    const buf = encodePacket({
      format: BINARY_FRAME_FORMAT_JPEG,
      flags: 0,
      seq: 42,
      meta: {
        width: 1280,
        height: 800,
        pageScaleFactor: 1,
        offsetTop: 12,
        scrollOffsetX: 4,
        scrollOffsetY: 220,
      },
      payload,
    });

    const frame = decodeBinaryBrowserFrame(buf);
    expect(frame).not.toBeNull();
    expect(frame!.seq).toBe(42);
    expect(frame!.format).toBe("jpeg");
    expect(frame!.isHiDpiStill).toBe(false);
    expect(frame!.width).toBe(1280);
    expect(frame!.height).toBe(800);
    expect(frame!.pageScaleFactor).toBe(1);
    expect(frame!.offsetTop).toBe(12);
    expect(frame!.scrollOffsetX).toBe(4);
    expect(frame!.scrollOffsetY).toBe(220);
    expect(Array.from(frame!.bytes)).toEqual(Array.from(payload));
    // Zero-copy check: bytes must be a subarray view on the exact same ArrayBuffer.
    expect(frame!.bytes.buffer).toBe(buf);
    expect(frame!.bytes.byteOffset).toBe(buf.byteLength - payload.byteLength);
    expect(frame!.bytes.byteLength).toBe(payload.byteLength);
  });

  it("decodes a valid PNG HiDPI settle still frame", () => {
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const buf = encodePacket({
      format: BINARY_FRAME_FORMAT_PNG,
      flags: BINARY_FRAME_FLAG_HIDPI_STILL,
      seq: 99,
      meta: { width: 1440, height: 900 },
      payload,
    });

    const frame = decodeBinaryBrowserFrame(buf);
    expect(frame).not.toBeNull();
    expect(frame!.seq).toBe(99);
    expect(frame!.format).toBe("png");
    expect(frame!.isHiDpiStill).toBe(true);
    expect(frame!.width).toBe(1440);
    expect(frame!.height).toBe(900);
    expect(frame!.bytes.buffer).toBe(buf);
  });

  it("rejects malformed headers, bad magic/version/format/reserved, truncated metaLen, and invalid JSON", () => {
    expect(decodeBinaryBrowserFrame(new ArrayBuffer(15))).toBeNull();
    expect(decodeBinaryBrowserFrame(encodePacket({ magic: 0x00 }))).toBeNull();
    expect(decodeBinaryBrowserFrame(encodePacket({ version: 2 }))).toBeNull();
    expect(decodeBinaryBrowserFrame(encodePacket({ format: 3 }))).toBeNull();
    expect(decodeBinaryBrowserFrame(encodePacket({ reserved: 1 }))).toBeNull();
    expect(decodeBinaryBrowserFrame(encodePacket({ metaLenOverride: 99999 }))).toBeNull();
    expect(decodeBinaryBrowserFrame(encodePacket({ meta: "{not-json" }))).toBeNull();
    expect(decodeBinaryBrowserFrame(encodePacket({ meta: { width: "bad", height: 100 } }))).toBeNull();
  });
});

describe("frameToDataUrl", () => {
  it("lazily encodes binary Uint8Array bytes to base64 data URLs", () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    expect(frameToDataUrl({ bytes, format: "png" })).toBe("data:image/png;base64,iVBORw==");
    expect(frameToDataUrl({ bytes, format: "jpeg" })).toBe("data:image/jpeg;base64,iVBORw==");
  });

  it("supports legacy base64 string payloads", () => {
    expect(frameToDataUrl({ data: "iVBORw==", format: "png" })).toBe("data:image/png;base64,iVBORw==");
    expect(frameToDataUrl({ data: "data:image/png;base64,iVBORw==", format: "png" })).toBe("data:image/png;base64,iVBORw==");
    expect(frameToDataUrl({ data: "", format: "jpeg" })).toBe("");
  });
});

describe("createBrowserFramePainter", () => {
  it("uses Blob Object URLs + reused offscreen probe.decode(), implements single-slot latest-wins queue, ACKs dropped & painted frames, and revokes cleanly without leaks", async () => {
    let urlCounter = 0;
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const createObjectURL = vi.fn(() => {
      const url = `blob:frame-${++urlCounter}`;
      createdUrls.push(url);
      return url;
    });
    const revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });
    vi.spyOn(URL, "createObjectURL").mockImplementation(createObjectURL);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(revokeObjectURL);

    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      }),
    );
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const decodeResolvers: Array<{ resolve: () => void; reject: (err: Error) => void; src: string }> = [];
    let probeCount = 0;
    const probeInstances: Array<{ decoding: string; src: string }> = [];
    class FakeImage {
      decoding = "";
      src = "";
      constructor() {
        probeCount += 1;
        probeInstances.push(this);
      }
      decode() {
        return new Promise<void>((resolve, reject) => {
          decodeResolvers.push({ resolve, reject, src: this.src });
        });
      }
    }
    vi.stubGlobal("Image", FakeImage);

    const assignedSrcs: string[] = [];
    let currentSrc = "";
    const img = {
      get src() {
        return currentSrc;
      },
      set src(v: string) {
        currentSrc = v;
        assignedSrcs.push(v);
      },
    } as unknown as HTMLImageElement;

    const acked: number[] = [];
    const painted: number[] = [];
    const painter = createBrowserFramePainter(img, {
      onAck: (seq) => acked.push(seq),
      onPainted: (frame) => {
        if (frame.seq != null) painted.push(frame.seq);
      },
    });

    // Single reused offscreen probe configured for async decode.
    expect(probeCount).toBe(1);
    expect(probeInstances[0]!.decoding).toBe("async");

    const mkFrame = (seq: number): FrameLike => ({
      seq,
      format: "jpeg",
      width: 1280,
      height: 800,
      bytes: new Uint8Array([seq]),
    });

    // Enqueue 4 frames while frame 1 is still decoding:
    // - frame 1 starts decoding via probe
    // - frame 2 fills single waiting slot
    // - frame 3 supersedes frame 2 -> frame 2 ACKed immediately
    // - frame 4 supersedes frame 3 -> frame 3 ACKed immediately
    painter.enqueue(mkFrame(1));
    painter.enqueue(mkFrame(2));
    painter.enqueue(mkFrame(3));
    painter.enqueue(mkFrame(4));

    expect(acked).toEqual([2, 3]);
    expect(painted).toEqual([]);
    expect(assignedSrcs).toEqual([]);
    expect(decodeResolvers).toHaveLength(1);
    expect(decodeResolvers[0]!.src).toBe("blob:frame-1");

    // Resolve frame 1 decode -> live img.src updates, frame 4 starts decoding next.
    decodeResolvers[0]!.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(assignedSrcs).toEqual(["blob:frame-1"]);
    expect(acked).toEqual([2, 3, 1]);
    expect(painted).toEqual([1]);
    expect(revokedUrls).toEqual([]);
    expect(decodeResolvers).toHaveLength(2);
    expect(decodeResolvers[1]!.src).toBe("blob:frame-2");

    // Resolve frame 4 decode -> live img.src updates to blob:frame-2, old blob:frame-1 queued for rAF revoke.
    decodeResolvers[1]!.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(assignedSrcs).toEqual(["blob:frame-1", "blob:frame-2"]);
    expect(acked).toEqual([2, 3, 1, 4]);
    expect(painted).toEqual([1, 4]);
    expect(revokedUrls).toEqual([]);
    expect(rafCallbacks).toHaveLength(1);

    // Running rAF revokes blob:frame-1 after CoreAnimation composites blob:frame-2.
    rafCallbacks[0]!(16);
    expect(revokedUrls).toEqual(["blob:frame-1"]);

    // Verify zero leaks on dispose() — active blob URL (and any in-flight decode) is revoked.
    painter.enqueue(mkFrame(5));
    expect(decodeResolvers).toHaveLength(3);
    expect(decodeResolvers[2]!.src).toBe("blob:frame-3");
    painter.dispose();
    expect(revokedUrls).toEqual(["blob:frame-1", "blob:frame-2"]);

    // In-flight decode completing after dispose revokes its newly created URL and never touches img.src.
    decodeResolvers[2]!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(revokedUrls).toEqual(["blob:frame-1", "blob:frame-2", "blob:frame-3"]);
    expect(assignedSrcs).toEqual(["blob:frame-1", "blob:frame-2"]);
    expect(createdUrls).toEqual(["blob:frame-1", "blob:frame-2", "blob:frame-3"]);
  });

  it("revokes Blob URL on decode failure without stalling subsequent frames", async () => {
    let urlCounter = 0;
    const revokedUrls: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:err-${++urlCounter}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(url);
    });

    const decodeCalls: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
    class FakeImage {
      decoding = "";
      src = "";
      decode() {
        return new Promise<void>((resolve, reject) => {
          decodeCalls.push({ resolve, reject });
        });
      }
    }
    vi.stubGlobal("Image", FakeImage);

    const img = { src: "" } as HTMLImageElement;
    const acked: number[] = [];
    const painter = createBrowserFramePainter(img, {
      onAck: (seq) => acked.push(seq),
    });

    painter.enqueue({ seq: 10, format: "jpeg", width: 100, height: 100, bytes: new Uint8Array([1]) });
    painter.enqueue({ seq: 11, format: "jpeg", width: 100, height: 100, bytes: new Uint8Array([2]) });

    decodeCalls[0]!.reject(new Error("corrupt jpeg"));
    await Promise.resolve();
    await Promise.resolve();

    expect(revokedUrls).toEqual(["blob:err-1"]);
    expect(acked).toEqual([10]);
    expect(decodeCalls).toHaveLength(2);

    decodeCalls[1]!.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(img.src).toBe("blob:err-2");
    expect(acked).toEqual([10, 11]);

    painter.dispose();
    expect(revokedUrls).toEqual(["blob:err-1", "blob:err-2"]);
  });

  it("handles environments without createObjectURL or Image.decode gracefully while still firing onAck and onPainted", async () => {
    const origCreate = URL.createObjectURL;
    Object.defineProperty(URL, "createObjectURL", { value: undefined, configurable: true, writable: true });
    class NoDecodeImage {
      decoding = "";
      src = "";
    }
    vi.stubGlobal("Image", NoDecodeImage);

    try {
      const img = { src: "" } as HTMLImageElement;
      const acked: number[] = [];
      const painted: FrameLike[] = [];
      const painter = createBrowserFramePainter(img, {
        onAck: (seq) => acked.push(seq),
        onPainted: (frame) => painted.push(frame),
      });

      const frame: FrameLike = {
        seq: 7,
        format: "png",
        width: 600,
        height: 400,
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      };
      painter.enqueue(frame);
      await Promise.resolve();

      expect(img.src).toBe("data:image/png;base64,iVBORw==");
      expect(acked).toEqual([7]);
      expect(painted).toEqual([frame]);
      painter.dispose();
    } finally {
      Object.defineProperty(URL, "createObjectURL", { value: origCreate, configurable: true, writable: true });
    }
  });

  it("double-buffers [imgA, imgB] via hidden back-buffer decode + atomic opacity/zIndex flip without mutating front, and revokes overwritten & disposed Blob URLs", async () => {
    let urlCounter = 0;
    const revokedUrls: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:db-${++urlCounter}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(url);
    });

    type DecodeEntry = { slot: "A" | "B"; src: string; resolve: () => void; reject: (err: Error) => void };
    const decodes: DecodeEntry[] = [];
    const makeBuf = (slot: "A" | "B") => {
      let currentSrc = "";
      const srcHistory: string[] = [];
      const style = { opacity: "", zIndex: "" };
      const el = {
        decoding: "",
        style,
        get src() {
          return currentSrc;
        },
        set src(v: string) {
          currentSrc = v;
          srcHistory.push(v);
        },
        decode() {
          return new Promise<void>((resolve, reject) => {
            decodes.push({ slot, src: currentSrc, resolve, reject });
          });
        },
      } as unknown as HTMLImageElement;
      return { el, style, srcHistory };
    };

    const bufA = makeBuf("A");
    const bufB = makeBuf("B");
    const acked: number[] = [];
    const painted: number[] = [];
    const painter = createBrowserFramePainter([bufA.el, bufB.el], {
      onAck: (seq) => acked.push(seq),
      onPainted: (frame) => {
        if (frame.seq != null) painted.push(frame.seq);
      },
    });

    // Initial state: A is front (opacity 1, zIndex 2), B is unpainted back (opacity 0, zIndex 1).
    expect(bufA.style).toEqual({ opacity: "1", zIndex: "2" });
    expect(bufB.style).toEqual({ opacity: "0", zIndex: "1" });

    const mkFrame = (seq: number): FrameLike => ({
      seq,
      format: "jpeg",
      width: 1280,
      height: 800,
      bytes: new Uint8Array([seq]),
    });

    // Frame 1 decodes into hidden back buffer B while front A is completely untouched.
    painter.enqueue(mkFrame(1));
    expect(bufA.srcHistory).toEqual([]);
    expect(bufB.srcHistory).toEqual(["blob:db-1"]);
    expect(bufB.style.opacity).toBe("0");
    expect(decodes).toHaveLength(1);
    expect(decodes[0]!.slot).toBe("B");

    // Resolve frame 1 -> atomic flip: B becomes front (zIndex 2, opacity 1), unpainted A stays hidden behind (zIndex 1, opacity 0).
    decodes[0]!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(bufB.style).toEqual({ opacity: "1", zIndex: "2" });
    expect(bufA.style).toEqual({ opacity: "0", zIndex: "1" });
    expect(revokedUrls).toEqual([]);
    expect(acked).toEqual([1]);
    expect(painted).toEqual([1]);

    // Frame 2 decodes into hidden back buffer A while visible front B is never mutated.
    painter.enqueue(mkFrame(2));
    expect(bufB.srcHistory).toEqual(["blob:db-1"]);
    expect(bufA.srcHistory).toEqual(["blob:db-2"]);
    expect(decodes[1]!.slot).toBe("A");

    // Resolve frame 2 -> atomic flip: A becomes front (zIndex 2, opacity 1), painted B stays opaque behind (zIndex 1, opacity 1) so WebKit keeps its GPU layer warm.
    decodes[1]!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(bufA.style).toEqual({ opacity: "1", zIndex: "2" });
    expect(bufB.style).toEqual({ opacity: "1", zIndex: "1" });
    expect(revokedUrls).toEqual([]);

    // Frame 3 overwrites back buffer B -> upon flip, old blob:db-1 (2 frames ago) is deferred-revoked on next rAF.
    const rafCallbacks: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    try {
      painter.enqueue(mkFrame(3));
      expect(bufA.srcHistory).toEqual(["blob:db-2"]);
      expect(bufB.srcHistory).toEqual(["blob:db-1", "blob:db-3"]);
      decodes[2]!.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(bufB.style).toEqual({ opacity: "1", zIndex: "2" });
      expect(bufA.style).toEqual({ opacity: "1", zIndex: "1" });
      expect(revokedUrls).toEqual([]);
      expect(rafCallbacks).toHaveLength(1);
      rafCallbacks.shift()!(16);
      expect(revokedUrls).toEqual(["blob:db-1"]);

      // Dispose revokes both remaining slot Blob URLs (blob:db-2 and blob:db-3) with zero leaks.
      painter.dispose();
      expect(revokedUrls).toEqual(["blob:db-1", "blob:db-2", "blob:db-3"]);
    } finally {
      vi.stubGlobal("requestAnimationFrame", origRaf);
      vi.stubGlobal("cancelAnimationFrame", origCancelRaf);
    }
  });

  it("waits for the image load event before calling decode() on reused EventTarget buffers (prevents WebKit early-decode backward jumps)", async () => {
    let urlCounter = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:wk-${++urlCounter}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    const makeEventBuf = () => {
      const listeners = new Map<string, Set<() => void>>();
      let currentSrc = "";
      let decodeCalls = 0;
      const style = { opacity: "", zIndex: "" };
      const el = {
        decoding: "",
        style,
        get src() {
          return currentSrc;
        },
        set src(v: string) {
          currentSrc = v;
        },
        addEventListener(type: string, fn: () => void) {
          let set = listeners.get(type);
          if (!set) listeners.set(type, (set = new Set()));
          set.add(fn);
        },
        removeEventListener(type: string, fn: () => void) {
          listeners.get(type)?.delete(fn);
        },
        decode() {
          decodeCalls += 1;
          return Promise.resolve();
        },
      } as unknown as HTMLImageElement;
      const fireLoad = () => {
        for (const fn of [...(listeners.get("load") ?? [])]) fn();
      };
      return { el, style, fireLoad, getDecodeCalls: () => decodeCalls };
    };

    const bufA = makeEventBuf();
    const bufB = makeEventBuf();
    const painter = createBrowserFramePainter([bufA.el, bufB.el]);

    painter.enqueue({ seq: 1, format: "jpeg", width: 800, height: 600, bytes: new Uint8Array([1]) });
    await Promise.resolve();
    // Before `load` fires for blob:wk-1, decode() must NOT have been called and buffers must NOT have flipped!
    expect(bufB.getDecodeCalls()).toBe(0);
    expect(bufB.style.zIndex).toBe("1");

    bufB.fireLoad();
    await Promise.resolve();
    await Promise.resolve();
    expect(bufB.getDecodeCalls()).toBe(1);
    expect(bufB.style.zIndex).toBe("2");
    painter.dispose();
  });

  it("enforces strictly monotonic seq ordering (dropping & ACKing stale seqs) while allowing stream-restart seq === 1", async () => {
    let urlCounter = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:seq-${++urlCounter}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    const makeSimpleBuf = () =>
      ({
        decoding: "",
        src: "",
        style: { opacity: "", zIndex: "" },
        decode: () => Promise.resolve(),
      }) as unknown as HTMLImageElement;

    const acked: number[] = [];
    const painted: number[] = [];
    const painter = createBrowserFramePainter([makeSimpleBuf(), makeSimpleBuf()], {
      onAck: (seq) => acked.push(seq),
      onPainted: (frame) => {
        if (frame.seq != null) painted.push(frame.seq);
      },
    });

    const mkFrame = (seq: number): FrameLike => ({
      seq,
      format: "jpeg",
      width: 800,
      height: 600,
      bytes: new Uint8Array([seq]),
    });

    painter.enqueue(mkFrame(5));
    await Promise.resolve();
    await Promise.resolve();
    expect(painted).toEqual([5]);
    expect(acked).toEqual([5]);

    // Stale/duplicate seq <= 5 must be dropped immediately (never painted) and still ACKed.
    painter.enqueue(mkFrame(4));
    painter.enqueue(mkFrame(5));
    await Promise.resolve();
    await Promise.resolve();
    expect(painted).toEqual([5]);
    expect(acked).toEqual([5, 4, 5]);

    // Higher seq advances normally.
    painter.enqueue(mkFrame(6));
    await Promise.resolve();
    await Promise.resolve();
    expect(painted).toEqual([5, 6]);
    expect(acked).toEqual([5, 4, 5, 6]);

    // Stream restart resets watermark when seq === 1 arrives after highestSeq > 1.
    painter.enqueue(mkFrame(1));
    await Promise.resolve();
    await Promise.resolve();
    expect(painted).toEqual([5, 6, 1]);
    expect(acked).toEqual([5, 4, 5, 6, 1]);

    // Subsequent duplicate seq === 1 is dropped, while seq === 2 is accepted.
    painter.enqueue(mkFrame(1));
    painter.enqueue(mkFrame(2));
    await Promise.resolve();
    await Promise.resolve();
    expect(painted).toEqual([5, 6, 1, 2]);
    expect(acked).toEqual([5, 4, 5, 6, 1, 1, 2]);

    painter.dispose();
  });
});
