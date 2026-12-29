import { Buffer } from "buffer";
import { beforeEach, expect, it, vi } from "vitest";
import { HostApi } from "./host-api";
import type { HostConnection } from "../transport/connection";
import { MEDIA_BLOCK_BYTES as B } from "./media-stream";

const native = vi.hoisted(() => ({
  create: vi.fn(async () => ({ id: "test", uri: "http://127.0.0.1:1234/test", fileUri: "file:///cache/video.mp4" })),
  write: vi.fn(async () => {}), complete: vi.fn(async () => {}), close: vi.fn(async () => {}),
  addListener: vi.fn(() => ({ remove: vi.fn() })),
}));
vi.mock("../../modules/tx-media", () => ({ nativeMedia: () => native }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "fixture-id" }));
vi.mock("expo-secure-store", () => ({ WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5, getItemAsync: async () => null }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn() } }));
beforeEach(() => vi.clearAllMocks());

it("presents a paired host video before the remaining authenticated ranges finish", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const request = vi.fn(async (_method: string, params: { offset?: number; maxBytes?: number }) => {
    const offset = params.offset ?? 0;
    if (offset > 0) await gate;
    const length = Math.min(params.maxBytes ?? B, B * 3 - offset, 64 * 1024);
    return { ok: true, value: { path: "chat-media:tab:1:0", mediaType: "video/mp4", sizeBytes: B * 3,
      offset, nextOffset: offset + length, hasMore: offset + length < B * 3, mediaVersion: "v1", data: Buffer.alloc(length, 42).toString("base64") } };
  });
  const api = new HostApi({ request, onEvent: () => () => {} } as unknown as HostConnection);
  const onStream = vi.fn();
  const pending = api.mediaPreview("session", "chat-media:tab:1:0", { allowDocuments: true, onStream });
  try {
    await vi.waitFor(() => expect(onStream).toHaveBeenCalledOnce());
    expect(onStream.mock.calls[0]![0].uri).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(native.complete).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith("session.mediaPreview", expect.objectContaining({ sessionId: "session", path: "chat-media:tab:1:0", maxBytes: B, offset: 0 }));
  } finally { release(); }
  await expect(pending).resolves.toMatchObject({ ok: true, uri: "file:///cache/video.mp4", data: "" });
  expect(native.complete).toHaveBeenCalledOnce();
  expect(native.write).toHaveBeenCalledTimes(3);
  expect(request.mock.calls.every(([method]) => method === "session.mediaPreview")).toBe(true);
});

it("streams artifacts through pinned version ranges instead of fetching the payload twice", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const request = vi.fn(async (_method: string, params: { offset?: number; maxBytes?: number; version?: number }) => {
    const offset = params.offset ?? 0;
    if (offset > 0) await gate;
    const length = Math.min(params.maxBytes ?? B, B * 2 - offset);
    return { ok: true, value: { sessionId: "session", slug: "clip", filename: "clip.mp4", kind: "video", contentType: "video/mp4", version: 7,
      sizeBytes: B * 2, offset, nextOffset: offset + length, hasMore: offset + length < B * 2,
      dataBase64: Buffer.alloc(length).toString("base64"), text: null, truncated: false } };
  });
  const api = new HostApi({ request, onEvent: () => () => {} } as unknown as HostConnection);
  const onStream = vi.fn();
  const pending = api.artifactsGet({ sessionId: "session", slug: "clip" }, { onStream });
  try { await vi.waitFor(() => expect(onStream).toHaveBeenCalledOnce()); expect(native.complete).not.toHaveBeenCalled(); }
  finally { release(); }
  await expect(pending).resolves.toMatchObject({ localUri: "file:///cache/video.mp4", dataBase64: null });
  expect(request).toHaveBeenLastCalledWith("artifacts.get", expect.objectContaining({ version: 7, offset: B, maxBytes: B }));
  expect(request).toHaveBeenCalledTimes(2);
});

it.each(["complete", "cancel", "incomplete"])("downloads a PDF to native storage and handles %s without exposing partial files", async (outcome) => {
  const writes: Uint8Array[] = [];
  const remove = vi.fn();
  vi.doMock("expo-file-system", () => ({ Paths: { cache: "file:///cache" }, File: class {
    exists = true;
    uri: string;
    constructor(_dir: string, name: string) { this.uri = `file:///cache/${name}`; }
    create() {}
    open() { return { writeBytes: (bytes: Uint8Array) => { writes.push(bytes); }, close: vi.fn() }; }
    delete = remove;
  } }));
  const controller = new AbortController();
  const request = vi.fn(async (_method: string, params: { offset?: number; version?: number }) => {
    const offset = params.offset ?? 0;
    if (offset > 0) {
      expect(params.version).toBe(2);
      if (outcome === "cancel") controller.abort();
    }
    return { ok: true, value: { sessionId: "session", slug: "document", filename: "document.pdf", kind: "pdf", contentType: "application/pdf", version: 2,
      sizeBytes: 6, offset, nextOffset: offset + 3, hasMore: offset === 0,
      dataBase64: outcome === "incomplete" && offset > 0 ? "RA==" : offset === 0 ? "QUJD" : "REVG", text: null, truncated: false } };
  });
  const api = new HostApi({ request, onEvent: () => () => {} } as unknown as HostConnection);
  const onStream = vi.fn();
  try {
    const result = api.artifactsGet({ sessionId: "session", slug: "document" }, { signal: controller.signal, onStream });
    if (outcome === "complete") {
      await expect(result).resolves.toMatchObject({ localUri: "file:///cache/media-fixture-id.pdf", truncated: false });
      expect(Buffer.concat(writes).toString()).toBe("ABCDEF");
      expect(remove).not.toHaveBeenCalled();
    } else {
      await expect(result).rejects.toThrow(outcome === "cancel" ? "cancelled" : "incomplete");
      expect(remove).toHaveBeenCalledOnce();
    }
    expect(onStream).not.toHaveBeenCalled();
  } finally { vi.doUnmock("expo-file-system"); }
});

it("fills each full cache block with one paired read when the wire budget permits", async () => {
  // The paired host rounds binary responses down to whole base64 triplets.
  const sizeBytes = B * 4 + 17;
  const request = vi.fn(async (_method: string, { offset = 0, maxBytes = B }: { offset?: number; maxBytes?: number }) => {
    const capacity = maxBytes >= 3 ? maxBytes - maxBytes % 3 : maxBytes;
    const length = Math.min(capacity, sizeBytes - offset);
    return { ok: true, value: { path: "movie.mp4", mediaType: "video/mp4", sizeBytes,
      data: Buffer.alloc(length).toString("base64"), offset, nextOffset: offset + length, hasMore: offset + length < sizeBytes } };
  });
  const api = new HostApi({ request, onEvent: () => () => {} } as unknown as HostConnection);
  const result = await api.mediaPreview("session", "movie.mp4", { onStream: vi.fn() });
  expect(result.ok).toBe(true);
  expect(request.mock.calls.map(([, params]) => params.offset)).toEqual([0, B, 2 * B, 3 * B, 4 * B]);
  expect(native.write).toHaveBeenCalledTimes(5);
});

it("offers a retry and removes the incomplete cache when an artifact range is invalid", async () => {
  const request = vi.fn(async (_method: string, params: { offset?: number }) => ({ ok: true, value: params.offset
    ? { dataBase64: "QUJD" }
    : { sessionId: "session", slug: "clip", version: 1, kind: "video", contentType: "video/mp4", sizeBytes: B * 2,
      offset: 0, nextOffset: B, hasMore: true, dataBase64: Buffer.alloc(B).toString("base64") } }));
  const api = new HostApi({ request, onEvent: () => () => {} } as unknown as HostConnection);
  await expect(api.artifactsGet({ sessionId: "session", slug: "clip" }, { onStream: vi.fn() })).rejects.toThrow("Retry");
  expect(native.close).toHaveBeenCalledWith("test", true);
});

it.each(["paired", "artifact"])("streams %s audio with mixed-case parameterized MIME metadata", async (source) => {
  const mediaType = " Audio/MPEG; codecs=mp3";
  const request = vi.fn(async (_method: string, params: { offset?: number }) => {
    const offset = params.offset ?? 0;
    const data = Buffer.alloc(B).toString("base64");
    return { ok: true, value: { path: "song.mp3", sessionId: "session", slug: "song", version: 1, kind: "document",
      mediaType, contentType: mediaType, sizeBytes: B * 2, offset, nextOffset: offset + B, hasMore: offset === 0, data, dataBase64: data } };
  });
  const api = new HostApi({ request, onEvent: () => () => {} } as unknown as HostConnection);
  const onStream = vi.fn();
  if (source === "paired") await api.mediaPreview("session", "song.mp3", { onStream, allowDocuments: true });
  else await api.artifactsGet({ sessionId: "session", slug: "song" }, { onStream });
  expect(onStream).toHaveBeenCalledOnce();
  expect(native.create).toHaveBeenCalledWith(B * 2, "audio/mpeg", "mp3");
});
