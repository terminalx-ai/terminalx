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
