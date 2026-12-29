// @vitest-environment jsdom
import { act, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaPreviewEntry, MediaPreviewLoader } from "@mobile/data/use-transcript-tools";
import { MediaLinkContext } from "../mediaLink";
import { ArtifactPublishedCard, TranscriptRow, TranscriptToolsContext } from "../transcript";
import { MediaPreviewProvider, MediaPreviewRow } from "./MediaPreviewRow";

const mocks = vi.hoisted(() => ({
  preview: vi.fn(async () => true),
  clipboardSet: vi.fn(async () => true),
  share: vi.fn(async () => ({ action: "sharedAction" })),
  pause: vi.fn(),
  play: vi.fn(),
  playbackStatus: "readyToPlay",
  scheme: "dark",
}));

vi.mock("react-native", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-native-web");
  return {
    ...actual,
    Share: { share: mocks.share },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../../../modules/tx-media", () => ({ nativeMedia: () => ({ preview: mocks.preview, share: mocks.share }) }));
vi.mock("expo-clipboard", () => ({ setStringAsync: mocks.clipboardSet }));
vi.mock("expo-file-system", () => ({ File: vi.fn(), Paths: { cache: "cache" } }));
vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(async () => undefined),
  ImpactFeedbackStyle: { Light: "light" },
}));
vi.mock("expo", () => ({ useEvent: () => ({ status: mocks.playbackStatus }) }));
vi.mock("expo-video", () => ({
  VideoView: ({ player, nativeControls }: { player: { source: string }; nativeControls?: boolean }) => (
    <video data-testid="expo-video-view" data-controls={String(nativeControls)} src={player.source} />
  ),
  useVideoPlayer: (source: string, setup?: (player: Record<string, unknown>) => void) => {
    const player = { source, muted: false, loop: false, currentTime: 0, status: "readyToPlay", pause: mocks.pause, play: mocks.play };
    setup?.(player);
    return player;
  },
}));
vi.mock("@mobile/ui/theme", async (actual) => {
  const real = await actual<typeof import("@mobile/ui/theme")>();
  return {
    ...real,
    useTheme: () => ({ name: "Den", palette: real.themePalette("Den", mocks.scheme), setName: vi.fn() }),
  };
});

function makeStaticLoader(entries: Record<string, MediaPreviewEntry>): MediaPreviewLoader {
  const load = vi.fn(async (path: string) => entries[path] ?? { status: "idle" as const });
  return {
    supported: true,
    load,
    get: (path: string) => entries[path] ?? { status: "idle" as const },
    clear: vi.fn(),
  };
}

function backgroundBehind(element: Element): string | null {
  for (let node: Element | null = element; node; node = node.parentElement) {
    const background = getComputedStyle(node).backgroundColor;
    if (background !== "transparent" && background !== "rgba(0, 0, 0, 0)") return background;
  }
  return null;
}

describe("MediaPreviewRow, Document lightbox, and ArtifactPublishedCard", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.playbackStatus = "readyToPlay";
    mocks.scheme = "dark";
    await import("./VideoPreview");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("labels audio for playback and waits for a tap to open it", async () => {
    const loader = makeStaticLoader({});
    const open = vi.fn();
    await act(async () => {
      root.render(
        <MediaLinkContext.Provider value={open}>
          <MediaPreviewRow paths={["out/recap.MP3", "out/report.pdf"]} loader={loader} />
        </MediaLinkContext.Provider>,
      );
    });
    expect(loader.load).not.toHaveBeenCalled();
    const song = container.querySelector<HTMLElement>('[aria-label="Play audio recap.MP3"]');
    expect(song?.textContent).toContain("Tap to play");
    expect(container.querySelector('[aria-label="Preview document report.pdf"]')).not.toBeNull();
    await act(async () => song!.click());
    expect(open).toHaveBeenCalledExactlyOnceWith("out/recap.MP3");
  });

  it.each([
    ["mp3", " Audio/MPEG; codecs=mp3 "], ["m4a", "audio/mp4"], ["aac", "audio/aac"],
    ["wav", "audio/wav"], ["ogg", "audio/ogg"], ["flac", "audio/flac"],
    ["aiff", "audio/aiff"], ["caf", "audio/x-caf"], ["mp4", " Video/MP4; codecs=h264 "],
  ])("keeps %s playback errors readable on black in light mode", async (extension, mediaType) => {
    mocks.scheme = "light";
    mocks.playbackStatus = "error";
    const path = `clip.${extension}`;
    const loader = makeStaticLoader({
      [path]: { status: "loaded", path, mediaType, sizeBytes: 512, uri: `file:///cache/${path}` },
    });
    await act(async () => root.render(
      <MediaPreviewProvider loader={loader}>
        <MediaPreviewRow paths={[path]} loader={loader} />
      </MediaPreviewProvider>,
    ));
    const card = container.querySelector<HTMLElement>('[role="button"]')!;
    expect(getComputedStyle(card).backgroundColor).toBe("rgb(255, 255, 255)");
    await act(async () => card.click());
    await vi.waitFor(() => expect(document.querySelector('[aria-label="Retry playback"]')).not.toBeNull());
    const retry = document.querySelector('[aria-label="Retry playback"]')!;
    expect(getComputedStyle(retry.firstElementChild!).color).toBe("rgb(255, 255, 255)");
    expect(backgroundBehind(retry)).toBe("rgb(0, 0, 0)");
  });

  it("keeps PDF reading on the light page surface with dark text and native preview", async () => {
    mocks.scheme = "light";
    const loader = makeStaticLoader({
      "report.pdf": { status: "loaded", path: "report.pdf", mediaType: "application/pdf", sizeBytes: 512, uri: "file:///cache/report.pdf" },
    });
    await act(async () => root.render(
      <MediaPreviewProvider loader={loader}>
        <MediaPreviewRow paths={["report.pdf"]} loader={loader} />
      </MediaPreviewProvider>,
    ));
    const card = container.querySelector<HTMLElement>('[aria-label="Preview document report.pdf (512 B)"]')!;
    await act(async () => card.click());
    const summary = document.querySelector('[data-testid="document-lightbox-summary"]')!;
    expect(summary).not.toBeNull();
    expect(backgroundBehind(summary)).toBe("rgb(255, 255, 255)");
    const title = [...summary.querySelectorAll("div")].find((node) => node.textContent === "report.pdf")!;
    expect(getComputedStyle(title).color).toBe("rgb(10, 10, 10)");
    expect(mocks.preview).toHaveBeenCalledWith("file:///cache/report.pdf", "application/pdf");
    expect(document.querySelector('[aria-label="Retry playback"]')).toBeNull();
  });

  it("shows the retry instruction once when the error already explains how to recover", async () => {
    const message = "The computer sent invalid media metadata. Retry to reload it.";
    const loader = makeStaticLoader({ "track.aac": { status: "error", message } });
    await act(async () => root.render(<MediaPreviewRow paths={["track.aac"]} loader={loader} />));
    const card = container.querySelector<HTMLElement>('[aria-label="Retry preview for track.aac"]');
    expect(card?.textContent).toContain(message);
    expect(card?.textContent).not.toContain("Tap to retry");
    await act(async () => card!.click());
    expect(loader.load).toHaveBeenCalledWith("track.aac", { force: true });
  });

  it("renders image, video thumbnail, and document cards and opens markdown & PDF previews in the lightbox", async () => {
    const mdBase64 = Buffer.from("# Release Notes\n\nAll checks passed.", "utf8").toString("base64");
    const loader = makeStaticLoader({
      "out/shot.png": {
        status: "loaded",
        path: "out/shot.png",
        mediaType: "image/png",
        sizeBytes: 2048,
        uri: "data:image/png;base64,iVBORw0KGgo=",
      },
      "out/e2e.mp4": {
        status: "loaded",
        path: "out/e2e.mp4",
        mediaType: "video/mp4",
        sizeBytes: 2 * 1024 * 1024,
        uri: "file:///cache/e2e.mp4",
      },
      "docs/notes.md": {
        status: "loaded",
        path: "docs/notes.md",
        mediaType: "text/markdown",
        sizeBytes: 512,
        uri: `data:text/markdown;base64,${mdBase64}`,
      },
      "docs/report.pdf": {
        status: "loaded",
        path: "docs/report.pdf",
        mediaType: "application/pdf",
        sizeBytes: 4096,
        uri: "file:///cache/report.pdf",
      },
    });

    await act(async () => {
      root.render(
        <MediaPreviewProvider loader={loader}>
          <MediaPreviewRow paths={["out/shot.png", "out/e2e.mp4", "docs/notes.md", "docs/report.pdf"]} loader={loader} />
        </MediaPreviewProvider>,
      );
    });
    // Allow lazy VideoThumbnail import to resolve.
    await vi.waitFor(() => {
      expect(mocks.pause).toHaveBeenCalled();
    });

    expect(container.querySelector('[data-testid="media-image-card-shot.png"]')).not.toBeNull();
    const videoCard = container.querySelector('[data-testid="media-video-card-e2e.mp4"]') as HTMLElement | null;
    expect(videoCard).not.toBeNull();
    expect(videoCard?.textContent).toContain("MP4");
    expect(videoCard?.textContent).toContain("e2e.mp4");

    // Open Markdown document in lightbox.
    const mdCard = container.querySelector('[data-testid="media-doc-card-notes.md"]') as HTMLElement;
    expect(mdCard).not.toBeNull();
    await act(async () => {
      mdCard.click();
    });
    expect(document.body.textContent).toContain("Release Notes");
    expect(document.body.textContent).toContain("All checks passed.");

    // Opening a PDF invokes the native preview directly and retains explicit Share or save.
    await act(async () => {
      (document.querySelector('[aria-label="Close media preview"]') as HTMLElement).click();
    });
    const pdfCard = container.querySelector('[data-testid="media-doc-card-report.pdf"]') as HTMLElement;
    await act(async () => {
      pdfCard.click();
    });
    expect(mocks.preview).toHaveBeenCalledWith("file:///cache/report.pdf", "application/pdf");
    const shareBtn = document.querySelector('[data-testid="document-share-button"]') as HTMLElement | null;
    expect(shareBtn).not.toBeNull();
    await act(async () => {
      shareBtn!.click();
    });
    expect(mocks.share).toHaveBeenCalled();
  });

  it("renders ArtifactPublishedCard without raw PC paths and highlights jumped rows", async () => {
    const onOpenArtifact = vi.fn();
    const call = {
      callId: "pub-1",
      name: "terminalx.artifact.publish",
      toolType: "tool",
      seq: 7,
      input: {
        slug: "e2e-video",
        title: "Google E2E recording",
        version: 2,
        kind: "video",
        sizeBytes: 3_500_000,
        path: "C:\\Users\\secret\\private\\recording.mp4",
      },
    };

    await act(async () => {
      root.render(
        <TranscriptToolsContext.Provider value={{ onOpenArtifact, highlightedRowKey: "artifact:pub-1" }}>
          <TranscriptRow row={{ key: "artifact:pub-1", kind: "artifact_published", call, startsTurn: false }} />
        </TranscriptToolsContext.Provider>,
      );
    });

    expect(container.querySelector('[data-testid="transcript-highlighted-row"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="artifact-published-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="artifact-card-title"]')?.textContent).toBe("Google E2E recording");
    expect(container.querySelector('[data-testid="artifact-card-version"]')?.textContent).toBe("v2");
    expect(container.textContent).toContain("Video");
    // Must never leak raw PC path into the card UI.
    expect(container.textContent).not.toContain("C:\\Users\\secret");

    const openBtn = container.querySelector('[data-testid="artifact-card-open"]') as HTMLElement;
    await act(async () => {
      openBtn.click();
    });
    expect(onOpenArtifact).toHaveBeenCalledWith({ slug: "e2e-video", title: "Google E2E recording", version: 2 });
  });

  it("renders ArtifactPublishedCard safely even without an onOpenArtifact callback", async () => {
    await act(async () => {
      root.render(
        <ArtifactPublishedCard
          call={{
            callId: "pub-2",
            name: "terminalx.artifact.publish",
            toolType: "tool",
            seq: 8,
            input: { slug: "plan", title: "Migration plan", version: 1, kind: "markdown" },
          }}
        />,
      );
    });
    expect(container.querySelector('[data-testid="artifact-card-title"]')?.textContent).toBe("Migration plan");
    expect(container.querySelector('[data-testid="artifact-card-open"]')).toBeNull();
  });

  it("hides confirmed not_found media cards while keeping transient retry cards and retrying stale errors on tap", async () => {
    const entries: Record<string, MediaPreviewEntry> = {
      "missing.png": { status: "error", message: "Media file not found.", code: "not_found" },
      "missing-video.mp4": { status: "idle" },
      "transient.png": { status: "error", message: "Connection timed out.", code: "timeout" },
      "ok.png": {
        status: "loaded",
        path: "ok.png",
        mediaType: "image/png",
        sizeBytes: 512,
        uri: "data:image/png;base64,iVBORw0KGgo=",
      },
    };
    const thumbs: Record<string, MediaPreviewEntry> = {
      "missing-video.mp4": { status: "error", message: "Media file not found.", code: "not_found" },
    };
    const load = vi.fn(async (path: string) => entries[path] ?? { status: "idle" as const });
    const loadThumbnail = vi.fn(async (path: string) => thumbs[path] ?? { status: "idle" as const });
    const loader: MediaPreviewLoader = {
      supported: true,
      load,
      get: (path: string) => entries[path] ?? { status: "idle" as const },
      loadThumbnail,
      getThumbnail: (path: string) => thumbs[path] ?? { status: "idle" as const },
      clear: vi.fn(),
    };

    await act(async () => {
      root.render(
        <MediaPreviewProvider loader={loader}>
          <MediaPreviewRow paths={["missing.png", "missing-video.mp4", "transient.png", "ok.png"]} loader={loader} />
        </MediaPreviewProvider>,
      );
    });

    // Confirmed not_found image and video cards are suppressed cleanly.
    expect(container.textContent).not.toContain("missing.png");
    expect(container.textContent).not.toContain("missing-video.mp4");
    expect(container.textContent).not.toContain("Media file not found.");
    // Valid card and transient-error retry card remain visible.
    expect(container.querySelector('[data-testid="media-image-card-ok.png"]')).not.toBeNull();
    expect(container.textContent).toContain("transient.png");
    expect(container.textContent).toContain("Tap to retry");

    // Tapping a link to a stale-errored path via MediaLinkContext calls loader.load ONCE
    // with `{ priority: true, force: true }`.
    load.mockClear();
    let openViaLink: ((path: string) => void) | null = null;
    function LinkConsumer() {
      const open = useContext(MediaLinkContext);
      openViaLink = open;
      return null;
    }
    await act(async () => {
      root.render(
        <MediaPreviewProvider loader={loader}>
          <LinkConsumer />
        </MediaPreviewProvider>,
      );
    });
    await act(async () => {
      openViaLink?.("transient.png");
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith("transient.png", { priority: true, force: true });

    // Opening a non-errored path calls loader.load ONCE without forcing.
    load.mockClear();
    await act(async () => {
      (document.querySelector('[aria-label="Close media preview"]') as HTMLElement).click();
    });
    await act(async () => {
      openViaLink?.("ok.png");
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith("ok.png");

    // When all paths are confirmed not_found, MediaPreviewRow renders nothing at all.
    await act(async () => {
      root.render(
        <MediaPreviewProvider loader={loader}>
          <MediaPreviewRow paths={["missing.png", "missing-video.mp4"]} loader={loader} />
        </MediaPreviewProvider>,
      );
    });
    expect(container.querySelector('[data-testid="media-preview-row"]')).toBeNull();
  });
});

it("retains the selected path across completion and releases it when switching, closing or unmounting the viewer", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const entry: MediaPreviewEntry = { status: "loaded", path: "clip.mp4", mediaType: "video/mp4", sizeBytes: 3, uri: "http://127.0.0.1:1234/clip" };
  const loader = makeStaticLoader({ "clip.mp4": entry, "other.mp4": { ...entry, path: "other.mp4" } });
  const releases: ReturnType<typeof vi.fn>[] = [];
  loader.retain = vi.fn(() => { const release = vi.fn(); releases.push(release); return release; });
  loader.cancel = vi.fn();
  let open!: (path: string) => void;
  function Open() { open = useContext(MediaLinkContext)!; return null; }
  const view = () => <MediaPreviewProvider loader={loader}><Open /></MediaPreviewProvider>;
  try {
    await act(async () => root.render(view()));
    await act(async () => open("clip.mp4"));
    expect(loader.retain).toHaveBeenCalledExactlyOnceWith("clip.mp4");
    entry.uri = "file:///cache/clip.mp4";
    await act(async () => root.render(view()));
    expect(releases[0]).not.toHaveBeenCalled();
    expect(loader.retain).toHaveBeenCalledTimes(1);
    await act(async () => open("other.mp4"));
    expect(releases[0]).toHaveBeenCalledOnce();
    expect(loader.cancel).toHaveBeenCalledWith("clip.mp4");
    const close = document.querySelector('[aria-label="Close media preview"]') as HTMLElement;
    await act(async () => close.click());
    expect(releases[1]).toHaveBeenCalledOnce();
    await act(async () => open("clip.mp4"));
  } finally {
    await act(async () => root.unmount());
  }
  expect(releases[2]).toHaveBeenCalledOnce();
});
