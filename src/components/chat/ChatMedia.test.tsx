import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const { revealItemInDir } = vi.hoisted(() => ({ revealItemInDir: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir }));
const { openFile, openPanelImage } = vi.hoisted(() => ({ openFile: vi.fn(), openPanelImage: vi.fn() }));
vi.mock("@/lib/editors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/editors")>()),
  openFile,
  openPanelImage,
}));

const { ChatMedia } = await import("./ChatMedia");

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const context = { sessionId: "s1", cwd: "/repo" };

describe("media in the chat", () => {
  it("draws a picture, a video and a drawing it can read, and nothing for one it cannot", async () => {
    invoke.mockImplementation(async (command: string, args: Record<string, string>) => {
      if (command === "inspect_local_path") {
        if (args.path.includes("missing")) throw new Error("not found");
        const path = args.path.startsWith("/") ? args.path : `/repo/${args.path}`;
        const at = path.lastIndexOf("/");
        return { path, root: path.slice(0, at), rel: path.slice(at + 1), kind: "file", text: false };
      }
      if (command === "open_media_file") return { token: `t-${args.rel}`, url: `http://127.0.0.1:9/t-${args.rel}`, mtimeMs: 1 };
      if (command === "read_text_file") return { content: "<svg/>", mtimeMs: 1, size: 6, binary: false, truncated: false };
      if (command === "close_media_file") return undefined;
      throw new Error(`Unexpected command: ${command}`);
    });
    const { unmount } = render(<ChatMedia paths={["/repo/gen/shot.png", "clip.mp4", "chart.svg", "missing.png", "/outside/secret.png", "../escape.png"]} context={context} />);
    const picture = await screen.findByRole("img", { name: "shot.png" });
    expect(picture.getAttribute("src")).toBe("http://127.0.0.1:9/t-shot.png");
    expect((await screen.findByRole("img", { name: "chart.svg" })).getAttribute("src")).toBe("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E");
    await vi.waitFor(() => expect(document.querySelector("video")?.getAttribute("src")).toBe("http://127.0.0.1:9/t-clip.mp4"));
    expect(screen.getAllByTestId("chat-media-item")).toHaveLength(3);

    // S-25: out-of-workspace absolute and `..` traversal paths are never even inspected.
    expect(invoke).not.toHaveBeenCalledWith("inspect_local_path", { base: "/repo", path: "/outside/secret.png" });
    expect(invoke).not.toHaveBeenCalledWith("inspect_local_path", { base: "/repo", path: "../escape.png" });

    // Clicking a raster image opens it in the Right Panel (consistent with code files); SVG opens as a safe inline panel image.
    fireEvent.click(screen.getByRole("button", { name: "View shot.png" }));
    expect(openFile).toHaveBeenCalledWith("s1", "/repo/gen", "shot.png", undefined, "/repo", undefined);
    fireEvent.click(screen.getByRole("button", { name: "View chart.svg" }));
    expect(openPanelImage).toHaveBeenCalledWith("s1", expect.objectContaining({ name: "chart.svg", src: "data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E" }));
    // Clicking a video caption opens the video in the Right Sidebar too.
    fireEvent.click(screen.getByRole("button", { name: "Open clip.mp4 in Right Sidebar" }));
    expect(openFile).toHaveBeenLastCalledWith("s1", "/repo", "clip.mp4", undefined, "/repo", undefined);

    // Right-clicking inline media offers Open in Right Sidebar, external apps, Reveal in Finder, and Copy path.
    fireEvent.contextMenu(screen.getByRole("button", { name: "View shot.png" }));
    expect(await screen.findByRole("menuitem", { name: "Open in Right Sidebar" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Open with default application" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Copy path" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /Reveal in / }));
    expect(revealItemInDir).toHaveBeenCalledWith("/repo/gen/shot.png");

    // The files it opened are let go with the message.
    unmount();
    expect(invoke).toHaveBeenCalledWith("close_media_file", { token: "t-shot.png" });
    expect(invoke).toHaveBeenCalledWith("close_media_file", { token: "t-clip.mp4" });
  });

  it("renders inline PNG and XSS-safe SVG previews on Cloud VMs via remote FileSource and releases object URLs on unmount", async () => {
    const { registerFileSource } = await import("@/lib/workspaceFiles");
    const release = vi.fn();
    const readMedia = vi.fn(async (rel: string) => ({
      url: `blob:cloud/${rel}`,
      state: { version: "1" },
      release,
    }));
    const readText = vi.fn(async () => ({
      content: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      size: 68,
      binary: false,
      truncated: false,
      version: "1",
    }));
    const unregister = registerFileSource({
      key: "cloud:org-1:ws-1:repo",
      kind: "cloud",
      readOnly: false,
      listDir: vi.fn(async () => []),
      readText,
      writeText: vi.fn(async () => ({ version: "1" })),
      stat: vi.fn(async () => null),
      readMedia,
    });
    try {
      const cloudContext = {
        sessionId: "cloud:org-1:ws-1:sess-1",
        cwd: "/var/lib/terminalx/workspace",
        fileSourceKey: "cloud:org-1:ws-1:repo",
        fileRoot: "cloud:org-1:ws-1",
      };
      const { unmount } = render(
        <ChatMedia
          paths={[
            "/var/lib/terminalx/workspace/assets/shot.png",
            "diagram.svg",
            "../../etc/secret.png",
            "/etc/passwd.png",
          ]}
          context={cloudContext}
        />,
      );
      const png = await screen.findByRole("img", { name: "shot.png" });
      expect(png.getAttribute("src")).toBe("blob:cloud/assets/shot.png");
      const svg = await screen.findByRole("img", { name: "diagram.svg" });
      // Rendered inside <img> as encoded data URL so embedded <script> never executes in the DOM.
      expect(svg.tagName).toBe("IMG");
      expect(svg.getAttribute("src")).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
      expect(document.querySelector("script")).toBeNull();
      expect(screen.getAllByTestId("chat-media-item")).toHaveLength(2);
      // Local Tauri fs commands are never touched for Cloud VM media.
      expect(invoke).not.toHaveBeenCalled();

      unmount();
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });
});
