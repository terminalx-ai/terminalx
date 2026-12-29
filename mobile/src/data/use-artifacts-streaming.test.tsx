// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { useArtifacts, type ArtifactsApi } from "./use-artifacts-customizations";
import type { ArtifactContent } from "./host-api";

const cache = vi.hoisted(() => ({ exists: vi.fn(async () => true), remove: vi.fn() }));
vi.mock("./media-stream", () => ({ mediaCacheExists: cache.exists, removeMediaCache: cache.remove }));
let root: Root;
let state: ReturnType<typeof useArtifacts>;
function content(slug: string, version = 1): ArtifactContent {
  return { sessionId: "s1", id: slug, slug, title: slug, version, latestVersion: version,
    kind: "video", contentType: "video/mp4", filename: `${slug}.mp4`, relativePath: `${slug}.mp4`,
    sizeBytes: 600_000, createdAt: "", truncated: false, inlineLimitBytes: 524288,
    text: null, dataBase64: null, sandboxCsp: null, localUri: `file:///cache/${slug}-${version}.mp4` };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function mount(get: ArtifactsApi["artifactsGet"]) {
  const api: ArtifactsApi = { hasArtifacts: vi.fn(async () => true), artifactsList: vi.fn(async () => ({ sessionId: "s1", artifacts: [] })), artifactsGet: get,
    teamArtifactsList: vi.fn(), teamArtifactsGet: vi.fn() };
  function Harness() { state = useArtifacts({ api, sessionId: "s1", autoLoad: false }); return null; }
  await act(async () => root.render(<Harness />));
  return api;
}
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement("div"));
  cache.exists.mockReset().mockResolvedValue(true);
  cache.remove.mockClear();
});
afterEach(async () => { await act(async () => root.unmount()); });

it("invalidates an older load even when the next selection is a cache hit", async () => {
  const old = deferred<ArtifactContent>();
  const get = vi.fn<ArtifactsApi["artifactsGet"]>(async ({ slug }) => slug === "old" ? old.promise : content(slug));
  await mount(get);
  await act(async () => { await state.selectLocalArtifact("cached", 1); });
  let pending!: Promise<ArtifactContent | null>;
  await act(async () => { pending = state.selectLocalArtifact("old"); });
  await act(async () => { await state.selectLocalArtifact("cached", 1); });
  await act(async () => { old.resolve(content("old")); await pending; });
  expect(state.selectedLocal?.slug).toBe("cached");
  expect(get).toHaveBeenCalledTimes(2);
  expect(cache.remove).toHaveBeenCalledWith("file:///cache/old-1.mp4");
});

it("clears and cancels selection without accepting late streams, progress, or completion", async () => {
  const pending = deferred<ArtifactContent>();
  let options!: Parameters<ArtifactsApi["artifactsGet"]>[1];
  const get = vi.fn<ArtifactsApi["artifactsGet"]>(async (_params, received) => { options = received; return pending.promise; });
  await mount(get);
  let task!: Promise<ArtifactContent | null>;
  await act(async () => { task = state.selectLocalArtifact("old"); });
  await act(async () => { state.clearSelection(); });
  expect(options?.signal?.aborted).toBe(true);
  const close = vi.fn(async () => {});
  const stale = { ...content("old"), downloading: true, stream: { uri: "http://127.0.0.1:1234/old", fileUri: "file:///cache/old.mp4", done: Promise.resolve(), close } };
  await act(async () => {
    options?.onStream?.(stale); options?.onProgress?.(123, 600_000);
    pending.resolve({ ...stale, downloading: false }); await task;
  });
  expect(state.selectedLocal).toBeNull();
  expect(state.loadingContent).toBe(false);
  expect(state.error).toBeNull();
  expect(close).toHaveBeenCalled();
});

it("does not revive a selection after cancellation during its cache existence check", async () => {
  await mount(vi.fn(async ({ slug }) => content(slug)));
  await act(async () => { await state.selectLocalArtifact("cached", 1); });
  const exists = deferred<boolean>();
  cache.exists.mockReturnValueOnce(exists.promise);
  let task!: Promise<ArtifactContent | null>;
  await act(async () => { task = state.selectLocalArtifact("cached", 1); state.clearSelection(); });
  await act(async () => { exists.resolve(true); await task; });
  expect(state.selectedLocal).toBeNull();
});

it("revalidates latest on each request, caches immutable versions, and retries failures only on request", async () => {
  const get = vi.fn<ArtifactsApi["artifactsGet"]>()
    .mockResolvedValueOnce(content("clip", 1))
    .mockResolvedValueOnce(content("clip", 2))
    .mockRejectedValueOnce(new Error("Disconnected"))
    .mockResolvedValueOnce(content("clip", 3));
  await mount(get);
  await act(async () => { await state.selectLocalArtifact("clip"); await state.selectLocalArtifact("clip"); });
  expect(state.selectedLocal?.version).toBe(2);
  await act(async () => { await state.selectLocalArtifact("clip", 1); });
  expect(state.selectedLocal?.version).toBe(1);
  expect(get).toHaveBeenCalledTimes(2);
  await act(async () => { await state.selectLocalArtifact("clip"); });
  expect(state.error).toBe("Disconnected");
  await act(async () => { await Promise.resolve(); });
  expect(get).toHaveBeenCalledTimes(3);
  await act(async () => { await state.selectLocalArtifact("clip"); });
  expect(state.selectedLocal?.version).toBe(3);
  expect(state.error).toBeNull();
});

it("ignores a stale rejection after a newer selection succeeds", async () => {
  const old = deferred<ArtifactContent>();
  await mount(vi.fn(async ({ slug }) => slug === "old" ? old.promise : content(slug)));
  let task!: Promise<ArtifactContent | null>;
  await act(async () => { task = state.selectLocalArtifact("old"); });
  await act(async () => { await state.selectLocalArtifact("new"); });
  await act(async () => { old.reject(new Error("Old failure")); await task; });
  expect(state.selectedLocal?.slug).toBe("new");
  expect(state.error).toBeNull();
});


it("refreshes latest metadata but reuses an unchanged completed version without another transfer", async () => {
  const get = vi.fn<ArtifactsApi["artifactsGet"]>(async ({ slug, version }) => content(slug, version));
  const api = await mount(get);
  let currentVersion = 1;
  vi.mocked(api.artifactsList).mockImplementation(async () => ({ sessionId: "s1", artifacts: [{ ...content("clip", currentVersion), updatedAt: "", versions: [] }] }));
  await act(async () => { await state.selectLocalArtifact("clip"); await state.selectLocalArtifact("clip"); });
  expect(api.artifactsList).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenCalledTimes(1);
  currentVersion = 2;
  await act(async () => { await state.selectLocalArtifact("clip"); });
  expect(get).toHaveBeenCalledTimes(2);
  expect(state.selectedLocal?.version).toBe(2);
});

it("clears the previous session selection and releases its cached file", async () => {
  const api = await mount(vi.fn(async ({ slug }) => content(slug)));
  function SessionView({ sessionId }: { sessionId: string }) { state = useArtifacts({ api, sessionId, autoLoad: false }); return null; }
  await act(async () => root.render(<SessionView sessionId="s1" />));
  await act(async () => { await state.selectLocalArtifact("clip", 1); });
  await act(async () => root.render(<SessionView sessionId="s2" />));
  expect(state.selectedLocal).toBeNull();
  expect(cache.remove).toHaveBeenCalledWith("file:///cache/clip-1.mp4");
});
