// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { HostConnection } from "../transport/connection";
import { HostApi } from "./host-api";
import { MEDIA_BLOCK_BYTES as B } from "./media-stream";
import { useCloudMediaPreviewLoader, useMediaPreviewLoader, type MediaPreviewEntry, type MediaPreviewLoader } from "./use-transcript-tools";

const native = vi.hoisted(() => ({
  create: vi.fn(async () => ({ id: "video", uri: "http://127.0.0.1:1234/video", fileUri: "file:///cache/video.mp4" })),
  write: vi.fn(async () => {}), complete: vi.fn(async () => {}), close: vi.fn(async () => {}),
  addListener: vi.fn(() => ({ remove: vi.fn() })),
}));
const disk = vi.hoisted(() => ({ write: vi.fn(async (_bytes: Uint8Array) => {}), remove: vi.fn(), names: [] as string[] }));
vi.mock("../../modules/tx-media", () => ({ nativeMedia: () => native }));
vi.mock("expo-file-system", () => ({ Paths: { cache: "file:///cache" }, File: class {
  exists = true;
  uri: string;
  constructor(dir: string, name?: string) { this.uri = name ? `${dir}/${name}` : dir; if (name) disk.names.push(name); }
  create() {}
  open() { return { writeBytes: disk.write, close() {} }; }
  delete() { disk.remove(this.uri); }
} }));
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  disk.names = [];
  disk.write.mockImplementation(async () => {});
  root = createRoot(document.createElement("div"));
});
afterEach(async () => { await act(async () => root.unmount()); });

it.each(["paired", "cloud"])("keeps a selected %s video alive through pending and completed image pressure, then bounds inactive entries", async (transport) => {
  const videoGate = gate();
  const imageGate = gate();
  const readingVideo = gate();
  const read = async (path: string, offset: number) => {
    if (path === "clip.mp4") {
      if (offset) { readingVideo.release(); await videoGate.promise; }
      return { path, offset, size: B * 2, version: "v1", mediaType: "video/mp4", dataB64: Buffer.alloc(B).toString("base64"), eof: offset > 0 };
    }
    await imageGate.promise;
    return { path, offset: 0, size: 3, version: "v1", mediaType: "image/png", dataB64: "QUJD", eof: true };
  };
  const client = { call: async (_method: string, params: { path: string; offset?: number }) => read(params.path, params.offset ?? 0) } as unknown as WorkspaceRpcClient;
  const api = new HostApi({ onEvent: () => () => {}, request: async (method: string, params: { path: string; offset?: number }) => {
    if (method === "sync.capabilities") return { ok: true, value: { transcriptTools: 1 } };
    const part = await read(params.path, params.offset ?? 0);
    return { ok: true, value: { ...part, data: part.dataB64, sizeBytes: part.size, mediaVersion: part.version, nextOffset: part.eof ? part.size : part.offset + B, hasMore: !part.eof } };
  } } as unknown as HostConnection);
  let latest!: MediaPreviewLoader;
  function Paired() { latest = useMediaPreviewLoader(api, "session"); return null; }
  function Cloud() { latest = useCloudMediaPreviewLoader(null, client); return null; }
  await act(async () => root.render(transport === "paired" ? <Paired /> : <Cloud />));
  let playback!: Promise<MediaPreviewEntry>;
  let release: (() => void) | undefined;
  await act(async () => {
    release = latest.retain?.("clip.mp4");
    playback = latest.load("clip.mp4");
    await readingVideo.promise;
  });
  expect(latest.get("clip.mp4")).toMatchObject({ status: "loaded", downloading: true });
  let images!: Promise<MediaPreviewEntry>[];
  await act(async () => { images = Array.from({ length: 12 }, (_, i) => latest.load(`image-${i}.png`)); });
  await act(async () => { videoGate.release(); await playback; });
  expect(latest.get("clip.mp4")).toMatchObject({ status: "loaded", downloading: false, uri: "file:///cache/video.mp4" });
  expect(native.close).not.toHaveBeenCalled();
  await act(async () => { imageGate.release(); await Promise.all(images); });
  expect(latest.get("clip.mp4")).toMatchObject({ status: "loaded", downloading: false });
  expect(native.close).not.toHaveBeenCalled();
  expect(Array.from({ length: 12 }, (_, i) => latest.get(`image-${i}.png`).status)).toEqual(Array(12).fill("loaded"));
  await act(async () => { release?.(); });
  expect(latest.get("clip.mp4").status).toBe("idle");
  expect(native.close).toHaveBeenCalledExactlyOnceWith("video", true);
  await act(async () => { latest.clear(); });
  expect(latest.get("image-11.png").status).toBe("idle");
  expect(native.close).toHaveBeenCalledTimes(1);
});

it.each(["report.pdf", "/workspace/report.pdf", "/project/report.pdf"])("stops a cancelled three-part cloud document at its first read for %s", async (path) => {
  const first = gate();
  const entered = gate();
  const call = vi.fn(async (_method: string, params: { path: string; offset?: number }) => {
    entered.release();
    await first.promise;
    const offset = params.offset ?? 0;
    return { path: params.path, offset, size: 9, version: "v1", mediaType: "application/pdf", dataB64: "QUJD", eof: offset === 6 };
  });
  const client = { call } as unknown as WorkspaceRpcClient;
  let latest!: MediaPreviewLoader;
  function Harness() { latest = useCloudMediaPreviewLoader(null, client); return null; }
  await act(async () => root.render(<Harness />));
  let pending!: Promise<MediaPreviewEntry>;
  await act(async () => { pending = latest.load(path); await entered.promise; });
  await act(async () => { latest.cancel?.(path); first.release(); expect(await pending).toEqual({ status: "idle" }); });
  expect(call).toHaveBeenCalledTimes(1);
  expect(latest.get(path).status).toBe("idle");
  expect(disk.write).not.toHaveBeenCalled();
});

it.each(["pdf", "mp4"])("does not retry the absolute workspace %s fallback after cancellation", async (ext) => {
  const first = gate();
  const entered = gate();
  const call = vi.fn(async () => { entered.release(); await first.promise; throw new Error("Read interrupted"); });
  const client = { call } as unknown as WorkspaceRpcClient;
  let latest!: MediaPreviewLoader;
  function Harness() { latest = useCloudMediaPreviewLoader(null, client); return null; }
  await act(async () => root.render(<Harness />));
  const path = `/workspace/file.${ext}`;
  let pending!: Promise<MediaPreviewEntry>;
  await act(async () => { pending = latest.load(path); await entered.promise; });
  await act(async () => { latest.cancel?.(path); first.release(); await pending; });
  expect(call).toHaveBeenCalledTimes(1);
  expect(latest.get(path).status).toBe("idle");
  expect(native.create).not.toHaveBeenCalled();
});

it.each([undefined, "Application/RTF; charset=utf-8", "text/rtf"])("writes large cloud RTFs with MIME %s using their native suffix and removes late cancelled files", async (mediaType) => {
  const writing = gate();
  const finish = gate();
  disk.write.mockImplementation(async () => { writing.release(); await finish.promise; });
  const client = { call: async () => ({ path: "report.rtf", mediaType, size: 600_000, version: "v1", offset: 0, eof: true, dataB64: Buffer.alloc(600_000).toString("base64") }) } as unknown as WorkspaceRpcClient;
  let latest!: MediaPreviewLoader;
  function Harness() { latest = useCloudMediaPreviewLoader(null, client); return null; }
  await act(async () => root.render(<Harness />));
  let pending!: Promise<MediaPreviewEntry>;
  await act(async () => { pending = latest.load("report.rtf"); await writing.promise; });
  expect(disk.names[0]).toMatch(/\.rtf$/);
  await act(async () => { latest.cancel?.("report.rtf"); finish.release(); expect(await pending).toEqual({ status: "idle" }); });
  expect(latest.get("report.rtf").status).toBe("idle");
  expect(disk.remove).toHaveBeenCalledOnce();
});

it.each(["paired", "cloud"])("releases a retained %s transfer on session change and ignores its late completion", async (transport) => {
  const blocked = gate();
  const entered = gate();
  const read = async (offset: number) => {
    if (offset) { entered.release(); await blocked.promise; }
    return { path: "clip.mp4", offset, size: B * 2, version: "v1", mediaType: "video/mp4", dataB64: Buffer.alloc(B).toString("base64"), eof: offset > 0 };
  };
  const call = async (_method: string, params: { offset?: number }) => read(params.offset ?? 0);
  let client = { call } as unknown as WorkspaceRpcClient;
  const api = new HostApi({ onEvent: () => () => {}, request: async (method: string, params: { offset?: number }) => {
    if (method === "sync.capabilities") return { ok: true, value: { transcriptTools: 1 } };
    const part = await read(params.offset ?? 0);
    return { ok: true, value: { ...part, sizeBytes: part.size, data: part.dataB64, hasMore: !part.eof } };
  } } as unknown as HostConnection);
  let sessionId = "first";
  let latest!: MediaPreviewLoader;
  function Paired() { latest = useMediaPreviewLoader(api, sessionId); return null; }
  function Cloud() { latest = useCloudMediaPreviewLoader(null, client); return null; }
  const Harness = transport === "paired" ? Paired : Cloud;
  await act(async () => root.render(<Harness />));
  let pending!: Promise<MediaPreviewEntry>;
  let release: (() => void) | undefined;
  await act(async () => { release = latest.retain?.("clip.mp4"); pending = latest.load("clip.mp4"); await entered.promise; });
  await act(async () => { sessionId = "second"; client = { call } as unknown as WorkspaceRpcClient; root.render(<Harness />); });
  expect(native.close).toHaveBeenCalledExactlyOnceWith("video", true);
  await act(async () => { blocked.release(); expect(await pending).toEqual({ status: "idle" }); release?.(); });
  expect(native.complete).not.toHaveBeenCalled();
  expect(latest.get("clip.mp4").status).toBe("idle");
  expect(native.close).toHaveBeenCalledTimes(1);
});

it("keeps a cloud selection retained by two viewers until both release it and cleans up on unmount", async () => {
  const call = vi.fn(async (_method: string, params: { path: string }) => ({ path: params.path, size: 3, offset: 0, version: "v1", mediaType: "video/mp4", dataB64: "QUJD", eof: true }));
  const client = { call } as unknown as WorkspaceRpcClient;
  let latest!: MediaPreviewLoader;
  function Harness() { latest = useCloudMediaPreviewLoader(null, client, { maxEntries: 1 }); return null; }
  await act(async () => root.render(<Harness />));
  const one = latest.retain?.("clip.mp4");
  const two = latest.retain?.("clip.mp4");
  await act(async () => { await latest.load("clip.mp4"); await latest.load("other.mp4"); });
  await act(async () => { one?.(); one?.(); });
  expect(latest.get("clip.mp4").status).toBe("loaded");
  expect(native.close).not.toHaveBeenCalled();
  await act(async () => { two?.(); });
  expect(latest.get("clip.mp4").status).toBe("idle");
  expect(latest.get("other.mp4").status).toBe("loaded");
  expect(native.close).toHaveBeenCalledTimes(1);
  latest.retain?.("other.mp4");
  await act(async () => root.render(null));
  expect(native.close).toHaveBeenCalledTimes(2);
});

it.each(["pdf", "mp4"])("keeps the workspace-to-absolute %s fallback for an uncancelled read", async (ext) => {
  const call = vi.fn(async (_method: string, params: { path: string }) => {
    if (!params.path.startsWith("/")) throw new Error("Use the absolute workspace path");
    return { path: params.path, offset: 0, size: 3, version: "v1", mediaType: ext === "pdf" ? "application/pdf" : "video/mp4", dataB64: "QUJD", eof: true };
  });
  const client = { call } as unknown as WorkspaceRpcClient;
  let latest!: MediaPreviewLoader;
  function Harness() { latest = useCloudMediaPreviewLoader(null, client); return null; }
  await act(async () => root.render(<Harness />));
  await act(async () => { expect(await latest.load(`/workspace/file.${ext}`)).toMatchObject({ status: "loaded" }); });
  expect(call.mock.calls.map(([, params]) => params.path)).toEqual([`file.${ext}`, `/workspace/file.${ext}`]);
});
