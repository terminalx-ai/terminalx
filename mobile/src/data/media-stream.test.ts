import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { MEDIA_BLOCK_BYTES as B, startMediaStream, type MediaPart } from "./media-stream";
import type { NativeMedia } from "../../modules/tx-media";

function bridge() {
  let range: (event: { id: string; offset: number }) => void = () => {};
  const writes = new Map<number, Buffer>();
  const native: NativeMedia = {
    create: vi.fn(async () => ({ id: "fixture", uri: "http://127.0.0.1:1234/fixture", fileUri: "file:///cache/fixture.mp4" })),
    write: vi.fn(async (_id, offset, data) => { writes.set(offset, Buffer.from(data, "base64")); }),
    complete: vi.fn(async () => {}), close: vi.fn(async () => {}), preview: vi.fn(async () => true), share: vi.fn(async () => {}),
    addListener: (_event, listener) => { range = listener; return { remove: vi.fn() }; },
  };
  return { native, writes, seek: (offset: number) => range({ id: "fixture", offset }) };
}
const source = Buffer.alloc(B * 5 + 19);
// Distinct block contents make misplaced or repeated blocks fail the byte comparison.
for (let offset = 0; offset < source.length; offset += B) {
  source.fill(37 + offset / B, offset, Math.min(offset + B, source.length));
}
function part(offset: number, length: number): MediaPart {
  return { data: source.subarray(offset, offset + length).toString("base64"), offset, sizeBytes: source.length, mediaType: "video/mp4", mediaVersion: "v1" };
}

describe("the native range cache pump", () => {
  it("returns a playable source before EOF, prioritizes seeks and writes each block once", async () => {
    const { native, writes, seek } = bridge();
    const calls: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.fn(async (offset, length) => {
      calls.push(offset);
      await gate;
      return part(offset, Math.min(length, 64 * 1024));
    });
    const progress = vi.fn();
    const stream = await startMediaStream(native, part(0, 64 * 1024), read, { onProgress: progress });
    expect(stream.uri).toMatch(/^http:/);
    expect(native.complete).not.toHaveBeenCalled();
    seek(B * 4 + 123);
    release();
    await stream.done;
    const seekIndex = calls.indexOf(B * 4);
    const sequentialIndex = calls.indexOf(B);
    expect(seekIndex).toBeGreaterThanOrEqual(0);
    expect(sequentialIndex).toBeGreaterThanOrEqual(0);
    expect(seekIndex).toBeLessThan(sequentialIndex);
    expect(writes.size).toBe(6);
    expect(native.write).toHaveBeenCalledTimes(6);
    const written = Buffer.concat([...writes].sort(([a], [b]) => a - b).map(([, bytes]) => bytes));
    // Compare every byte natively without deep equality enumerating over a million properties.
    expect(written.equals(source)).toBe(true);
    expect(progress).toHaveBeenLastCalledWith(source.length, source.length);
    expect(native.complete).toHaveBeenCalledOnce();
    expect(stream.fileUri).toMatch(/^file:/);
    await stream.close(false);
    expect(native.close).toHaveBeenCalledWith("fixture", false);
  });

  it.each(["version", "offset", "empty", "size", "oversized"])("removes incomplete cache on a %s mismatch and allows a new attempt", async (fault) => {
    const { native } = bridge();
    const stream = await startMediaStream(native, part(0, B), async (offset, length) => {
      const next = part(offset, length);
      if (fault === "version") next.mediaVersion = "changed";
      if (fault === "offset") next.offset++;
      if (fault === "empty") next.data = "";
      if (fault === "size") next.sizeBytes++;
      if (fault === "oversized") next.data = Buffer.alloc(length + 1).toString("base64");
      return next;
    });
    await expect(stream.done).rejects.toThrow("changed");
    expect(native.complete).not.toHaveBeenCalled();
    expect(native.close).toHaveBeenCalledWith("fixture", true);
    const retry = await startMediaStream(native, part(0, B), async (offset, length) => part(offset, length));
    await retry.done;
    expect(native.complete).toHaveBeenCalledOnce();
    await retry.close(true);
  });

  it("cancels a blocked transfer without writing a late response or marking it complete", async () => {
    const { native } = bridge();
    const controller = new AbortController();
    let release!: (part: MediaPart) => void;
    const read = vi.fn(() => new Promise<MediaPart>((resolve) => { release = resolve; }));
    const stream = await startMediaStream(native, part(0, 64), read, { signal: controller.signal });
    controller.abort();
    release(part(64, B - 64));
    await expect(stream.done).rejects.toThrow("cancelled");
    expect(native.write).not.toHaveBeenCalled();
    expect(native.close).toHaveBeenCalledTimes(1);
    expect(native.complete).not.toHaveBeenCalled();
  });

  it("removes a cache when native storage fails", async () => {
    const { native } = bridge();
    vi.mocked(native.write).mockRejectedValueOnce(new Error("Disk full"));
    const stream = await startMediaStream(native, part(0, B), async (offset, length) => part(offset, length));
    await expect(stream.done).rejects.toThrow("Disk full");
    expect(native.close).toHaveBeenCalledWith("fixture", true);
  });
});

it.each([
  ["Audio/MPEG; codecs=mp3", "audio/mpeg", "mp3"],
  ["audio/mp4", "audio/mp4", "m4a"],
  ["audio/aac", "audio/aac", "aac"],
  ["audio/wav", "audio/wav", "wav"],
  ["audio/ogg", "audio/ogg", "ogg"],
  ["audio/flac", "audio/flac", "flac"],
  ["audio/aiff", "audio/aiff", "aiff"],
  ["audio/x-caf", "audio/x-caf", "caf"],
  [" Video/QuickTime ; codecs=h264", "video/quicktime", "mov"],
  ["video/mp4; codecs=h264", "video/mp4", "mp4"],
])("passes a bare MIME type and the matching extension to the native cache for %s", async (mediaType, expected, extension) => {
  const { native } = bridge();
  const first = { ...part(0, 3), sizeBytes: 3, mediaType };
  const stream = await startMediaStream(native, first, vi.fn());
  await stream.done;
  expect(native.create).toHaveBeenCalledWith(3, expected, extension);
  await stream.close();
});

it("offers a retry when the computer sends invalid media metadata", async () => {
  const { native } = bridge();
  await expect(startMediaStream(native, { ...part(0, 3), sizeBytes: 0 }, vi.fn())).rejects.toThrow("Retry");
  expect(native.create).not.toHaveBeenCalled();
});

it.each([false, true])("preserves raw host MIME metadata while checking subsequent ranges (changed: %s)", async (changed) => {
  const { native } = bridge();
  const mediaType = " Audio/MPEG; codecs=mp3";
  const first = { ...part(0, 3), sizeBytes: 6, mediaType };
  const stream = await startMediaStream(native, first, async () => ({ ...part(3, 3), sizeBytes: 6,
    mediaType: changed ? "audio/mpeg; codecs=aac" : mediaType }));
  if (changed) await expect(stream.done).rejects.toThrow("changed");
  else await stream.done;
  expect(native.create).toHaveBeenCalledWith(6, "audio/mpeg", "mp3");
  expect(first.mediaType).toBe(mediaType);
  await stream.close(true);
});
