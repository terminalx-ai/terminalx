// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import VideoPreview from "./VideoPreview";

const files = vi.hoisted(() => ({ write: vi.fn(async () => undefined), remove: vi.fn(), play: vi.fn() }));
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
  VideoView: ({ player }: { player: { source: string } }) => <video src={player.source} />,
  useVideoPlayer: (source: string, setup: (player: unknown) => void) => {
    const player = { source, play: files.play, status: "readyToPlay" };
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
