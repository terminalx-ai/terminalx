// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import VideoPreview from "./VideoPreview";
import VideoThumbnail from "./VideoThumbnail";

const files = vi.hoisted(() => ({ write: vi.fn(async () => undefined), remove: vi.fn(), play: vi.fn(), pause: vi.fn() }));
vi.mock("react-native", () => vi.importActual("react-native-web"));
vi.mock("expo", () => ({ useEvent: () => ({ status: "readyToPlay" }) }));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "cache" },
  File: class {
    exists = true;
    uri: string;
    constructor(dir: string, name: string) { this.uri = dir + "/" + name; }
    write = files.write;
    delete = files.remove;
  },
}));
vi.mock("expo-video", () => ({
  VideoView: ({ player, nativeControls }: { player: { source: string }; nativeControls?: boolean }) => (
    <video data-controls={String(nativeControls)} src={player.source} />
  ),
  useVideoPlayer: (source: string, setup: (player: Record<string, unknown>) => void) => {
    const player = { source, muted: false, loop: false, currentTime: 0, play: files.play, pause: files.pause, status: "readyToPlay" };
    setup(player);
    return player;
  },
}));

it("opens a seekable copy in the app cache and removes it on dismissal", async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<VideoPreview uri="data:video/mp4;base64,AAAA" mediaType="video/mp4" />));
  expect(files.write).toHaveBeenCalledWith("AAAA", { encoding: "base64" });
  expect(container.querySelector("video")?.getAttribute("src")).toMatch(/^cache\/preview-[\w-]+\.mp4$/);
  expect(files.play).toHaveBeenCalled();
  expect(files.remove).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  expect(files.remove).toHaveBeenCalledTimes(1);
});

it("plays an already-cached local file URI directly without duplicating or deleting it", async () => {
  files.write.mockClear();
  files.remove.mockClear();
  files.play.mockClear();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<VideoPreview uri="file:///cache/media-123.mp4" mediaType="video/mp4" />));
  expect(files.write).not.toHaveBeenCalled();
  expect(container.querySelector("video")?.getAttribute("src")).toBe("file:///cache/media-123.mp4");
  expect(files.play).toHaveBeenCalled();
  await act(async () => root.unmount());
  expect(files.remove).not.toHaveBeenCalled();
});

it("renders a paused muted VideoThumbnail for local file URIs and falls back cleanly for data URIs", async () => {
  files.pause.mockClear();
  files.play.mockClear();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);

  await act(async () => root.render(<VideoThumbnail uri="file:///cache/demo.mp4" mediaType="video/mp4" />));
  const video = container.querySelector("video");
  expect(video?.getAttribute("src")).toBe("file:///cache/demo.mp4");
  expect(video?.getAttribute("data-controls")).toBe("false");
  expect(files.pause).toHaveBeenCalled();
  expect(files.play).not.toHaveBeenCalled();

  await act(async () => root.render(<VideoThumbnail uri="data:video/mp4;base64,AAAA" mediaType="video/mp4" />));
  expect(container.querySelector("video")).toBeNull();
  await act(async () => root.unmount());
});

it("keeps the active stream on cache completion and changes source when a different file opens", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const stream = { uri: "http://127.0.0.1:1234/clip", fileUri: "file:///cache/clip.mp4" };
  await act(async () => root.render(<VideoPreview uri={stream.uri} mediaType="video/mp4" stream={stream} />));
  await act(async () => root.render(<VideoPreview uri={stream.fileUri} mediaType="video/mp4" stream={stream} />));
  expect(container.querySelector("video")?.getAttribute("src")).toBe(stream.uri);
  await act(async () => root.render(<VideoPreview uri="file:///cache/other.mp4" mediaType="video/mp4" />));
  expect(container.querySelector("video")?.getAttribute("src")).toBe("file:///cache/other.mp4");
  await act(async () => root.unmount());
});

it("uses explicit stream identity across cache completion and later selections", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const first = { uri: "content://player/first", fileUri: "file:///cache/first.mp4" };
  const second = { uri: "content://player/second", fileUri: "file:///cache/second.mp4" };
  const open = (uri: string, stream: typeof first) => act(async () => {
    root.render(<VideoPreview uri={uri} mediaType="video/mp4" stream={stream} />);
  });
  try {
    await open(first.uri, first);
    const currentVideo = container.querySelector("video");
    await open(first.fileUri, first);
    expect(container.querySelector("video")).toBe(currentVideo);
    expect(currentVideo?.getAttribute("src")).toBe(first.uri);
    await open(second.fileUri, second);
    expect(container.querySelector("video")?.getAttribute("src")).toBe(second.fileUri);
    await open(first.fileUri, first);
    expect(container.querySelector("video")?.getAttribute("src")).toBe(first.fileUri);
  } finally {
    await act(async () => root.unmount());
  }
});

it("uses an audio extension and provides native playback controls for inline audio", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<VideoPreview uri="data:audio/mpeg;base64,QUJD" mediaType="audio/mpeg" />));
  expect(container.querySelector("video")?.getAttribute("src")).toMatch(/\.mp3$/);
  expect(container.querySelector("video")?.getAttribute("data-controls")).toBe("true");
  await act(async () => root.unmount());
});

it("does not retain a loopback URL when a different file arrives with stale cache metadata", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const stream = { uri: "http://127.0.0.1:1234/old", fileUri: "file:///cache/old.mp4" };
  await act(async () => root.render(<VideoPreview uri={stream.uri} mediaType="video/mp4" stream={stream} />));
  await act(async () => root.render(<VideoPreview uri="file:///cache/new.mp4" mediaType="video/mp4" stream={stream} />));
  expect(container.querySelector("video")?.getAttribute("src")).toBe("file:///cache/new.mp4");
  await act(async () => root.unmount());
});

it("switches to an unrelated source even when stale cache metadata is supplied", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const stream = { uri: "content://player/previous", fileUri: "file:///cache/previous.mp4" };
  try {
    await act(async () => root.render(<VideoPreview uri="content://player/previous" mediaType="video/mp4" stream={stream} />));
    await act(async () => root.render(<VideoPreview uri="https://media.example/next.mp4" mediaType="video/mp4" stream={stream} />));
    expect(container.querySelector("video")?.getAttribute("src")).toBe("https://media.example/next.mp4");
  } finally {
    await act(async () => root.unmount());
  }
});


it("does not retain playback from another stream even when cache paths match", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const previous = { uri: "content://player/previous", fileUri: "file:///cache/clip.mp4" };
  try {
    await act(async () => root.render(<VideoPreview uri={previous.uri} mediaType="video/mp4" stream={previous} />));
    const next = { ...previous };
    await act(async () => root.render(<VideoPreview uri={next.fileUri} mediaType="video/mp4" stream={next} />));
    expect(container.querySelector("video")?.getAttribute("src")).toBe(next.fileUri);
  } finally {
    await act(async () => root.unmount());
  }
});

it("only preserves the source supplied by a known stream on completion", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const stream = { uri: "content://player/expected", fileUri: "file:///cache/clip.mp4" };
  try {
    await act(async () => root.render(<VideoPreview uri="content://player/unrelated" mediaType="video/mp4" stream={stream} />));
    await act(async () => root.render(<VideoPreview uri={stream.fileUri} mediaType="video/mp4" stream={stream} />));
    expect(container.querySelector("video")?.getAttribute("src")).toBe(stream.fileUri);
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  [" Audio/MPEG; codecs=mp3", "mp3"], ["audio/mp4", "m4a"], ["audio/aac", "aac"],
  ["audio/wav", "wav"], ["audio/ogg", "ogg"], ["audio/flac", "flac"],
  ["audio/aiff", "aiff"], ["audio/x-caf", "caf"], ["Video/QuickTime; codecs=h264", "mov"],
])("uses the playback suffix for inline %s", async (mediaType, extension) => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<VideoPreview uri={`data:${mediaType};base64,QUJD`} mediaType={mediaType} />));
    expect(container.querySelector("video")?.getAttribute("src")).toMatch(new RegExp(`\\.${extension}$`));
  } finally { await act(async () => root.unmount()); }
});
