import { beforeEach, describe, expect, it, vi } from "vitest";
import { fs, type LocalPathInfo } from "@/lib/api";
import { focusBrowserPage, openBrowserPage, openBrowserTab } from "@/lib/browser";
import { editorLinkContext, getEditors, openFile, openPanelFile } from "@/lib/editors";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { resetPanelTabs, takePanelFile, takePanelTab } from "@/lib/panelTab";
import { getSessionStore, selectSession } from "@/lib/sessions";
import { scrollToInOwnScroller } from "@/lib/shellScroll";
import { getActiveSwarmId, setActiveSwarmId } from "@/lib/swarmCommand";
import { inspectChatFile, openChatLink, openChatLinkExternally, parseChatLink, revealChatLink } from "./chatLinks";

vi.mock("@/lib/api", () => ({ fs: { inspectPath: vi.fn(), authorizeRead: vi.fn(), openPath: vi.fn() } }));
vi.mock("@/lib/browser", () => ({ openBrowserTab: vi.fn(), openBrowserPage: vi.fn(async () => "panel-page"), focusBrowserPage: vi.fn(async () => undefined) }));
vi.mock("@/lib/shellScroll", () => ({ scrollToInOwnScroller: vi.fn() }));
vi.mock("@/lib/editors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/editors")>();
  return {
    ...actual,
    fileKind: (path: string) => /\.(?:png|mp3|mp4)$/i.test(path) ? (path.endsWith(".png") ? "image" : path.endsWith(".mp3") ? "audio" : "video") : "text",
    openFile: vi.fn(actual.openFile),
    openPanelFile: vi.fn(actual.openPanelFile),
  };
});
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn(), openUrl: vi.fn(), revealItemInDir: vi.fn() }));

const context = { sessionId: "origin-session", cwd: "/workspace" };
/** A checkout with no session keeps its files in the editor pane, not the side panel. */
const checkoutContext = { sessionId: "checkout:/workspace", cwd: "/workspace" };
const info = (patch: Partial<LocalPathInfo> = {}): LocalPathInfo => ({
  path: "/workspace/src/index.ts",
  root: "/workspace",
  rel: "src/index.ts",
  kind: "file",
  text: true,
  ...patch,
});

const initialPrefs = getPrefs();
beforeEach(() => {
  vi.clearAllMocks();
  setPrefs({ ...initialPrefs, linkBrowser: "system" });
  resetPanelTabs();
  setActiveSwarmId(null);
  if (getSessionStore().selectedSessionId !== null) selectSession(null);
});

describe("chat link parsing", () => {
  it.each([
    ["src/index.ts:12:3", { path: "src/index.ts", line: 12, col: 3 }],
    ["C:\\repo\\src\\index.ts:12:3", { path: "C:\\repo\\src\\index.ts", line: 12, col: 3 }],
    ["\\\\server\\share\\source.ts:9:4", { path: "\\\\server\\share\\source.ts", line: 9, col: 4 }],
    ["src/index.ts:12", { path: "src/index.ts", line: 12 }],
    ["README.md:12", { path: "README.md", line: 12 }],
    ["main.rs:12:3", { path: "main.rs", line: 12, col: 3 }],
    ["src/report%3A12", { path: "src/report:12" }],
    ["src/report%23L12", { path: "src/report#L12" }],
  ])("parses %s without treating encoded delimiters as references", (href, expected) => {
    expect(parseChatLink(href)).toMatchObject({ kind: "local", ...expected });
  });

  it("keeps file URL fragments distinct from encoded filename characters", () => {
    expect(parseChatLink("file:///tmp/note.md#L12C3")).toMatchObject({ kind: "local", path: "/tmp/note.md", line: 12, col: 3 });
    expect(parseChatLink("file:///tmp/report%23L12")).toMatchObject({ kind: "local", path: "/tmp/report#L12", line: undefined });
    expect(parseChatLink("file:///tmp/report%3A12")).toMatchObject({ kind: "local", path: "/tmp/report:12", line: undefined });
  });

  it("preserves web ports, queries, and fragments and rejects executable schemes", () => {
    const url = "http://localhost:4173/path?q=a%20b#result";
    expect(parseChatLink(url)).toEqual({ kind: "web", href: url });
    expect(parseChatLink("javascript:alert(1)")).toMatchObject({ kind: "rejected" });
    expect(parseChatLink("data:text/html,boom")).toMatchObject({ kind: "rejected" });
    expect(parseChatLink("ftp://example.test:21")).toMatchObject({ kind: "rejected" });
  });
});

describe("chat link routing", () => {
  it("opens nothing before a browser is chosen in ask mode", async () => {
    setPrefs({ linkBrowser: "ask" });
    await openChatLink(parseChatLink("https://example.test"), context);
    expect(openUrl).not.toHaveBeenCalled();
    expect(openBrowserTab).not.toHaveBeenCalled();
    expect(openBrowserPage).not.toHaveBeenCalled();
  });

  it("opens web URLs only in the selected system browser", async () => {
    const href = "https://example.test/a?q=1#x";
    await openChatLink(parseChatLink(href), context);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(href);
    expect(openBrowserTab).not.toHaveBeenCalled();
  });

  it("opens web URLs in the captured session workspace when TerminalX is selected", async () => {
    setPrefs({ linkBrowser: "terminalx" });
    const destination = parseChatLink("https://example.test/a?q=1#x");
    await openChatLink(destination, context);
    expect(openBrowserPage).toHaveBeenCalledWith("/workspace", "https://example.test/a?q=1#x", { showInPanel: true });
    expect(focusBrowserPage).toHaveBeenCalledWith("panel-page");
    expect(takePanelTab()).toBe("browser");
    expect(openBrowserTab).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("leaves the side panel alone when another session is chosen while the page opens", async () => {
    setPrefs({ linkBrowser: "terminalx" });
    selectSession("origin-session");
    let finish!: (id: string) => void;
    vi.mocked(openBrowserPage).mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    const opening = openChatLink(parseChatLink("https://example.test/switch"), context);
    await Promise.resolve();
    selectSession("another-session");
    finish("panel-page");
    await opening;
    expect(takePanelTab()).toBeNull();
  });

  it("opens the side panel's Browser tab even while bringing the page to the front has not answered", async () => {
    setPrefs({ linkBrowser: "terminalx" });
    vi.mocked(focusBrowserPage).mockImplementationOnce(() => new Promise<void>(() => {}));
    await openChatLink(parseChatLink("https://example.test/slow"), context);
    expect(takePanelTab()).toBe("browser");
  });

  it("opens a local session's text and media in the side panel with line references", async () => {
    vi.mocked(fs.inspectPath).mockResolvedValue(info());
    await openChatLink(parseChatLink("src/index.ts:12:3"), context);
    expect(fs.inspectPath).toHaveBeenCalledWith("/workspace", "src/index.ts");
    expect(openPanelFile).toHaveBeenCalledWith("origin-session", "/workspace", "src/index.ts", { line: 12, col: 3 }, "/workspace");
    expect(takePanelFile()).toBe(vi.mocked(openPanelFile).mock.results.at(-1)?.value);
    expect(openFile).not.toHaveBeenCalled();

    vi.mocked(fs.inspectPath).mockResolvedValue(info({ path: "/tmp/图 像.png", root: "/tmp", rel: "图 像.png", text: false }));
    await openChatLink(parseChatLink("file:///tmp/%E5%9B%BE%20%E5%83%8F.png"), context);
    expect(openPanelFile).toHaveBeenLastCalledWith("origin-session", "/tmp", "图 像.png", undefined, "/workspace");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("opens a checkout's files in its editor pane", async () => {
    vi.mocked(fs.inspectPath).mockResolvedValue(info());
    await openChatLink(parseChatLink("src/index.ts:12:3"), checkoutContext);
    expect(openFile).toHaveBeenCalledWith("checkout:/workspace", "/workspace", "src/index.ts", { line: 12, col: 3 }, "/workspace");
    expect(openPanelFile).not.toHaveBeenCalled();
  });

  it("keeps the originating workspace when an outside Markdown preview opens web and nested file links", async () => {
    setPrefs({ linkBrowser: "terminalx" });
    vi.mocked(fs.inspectPath).mockResolvedValueOnce(info({ path: "/tmp/Outside.md", root: "/tmp", rel: "Outside.md" }));
    await openChatLink(parseChatLink("/tmp/Outside.md"), context);
    const entry = getEditors().editors.find((candidate) => candidate.rel === "Outside.md")!;
    const previewContext = editorLinkContext(entry);

    expect(previewContext).toEqual({ sessionId: "origin-session", cwd: "/workspace", basePath: "/tmp" });
    await openChatLink(parseChatLink("https://example.test/from-preview"), previewContext);
    expect(openBrowserPage).toHaveBeenLastCalledWith("/workspace", "https://example.test/from-preview", { showInPanel: true });

    vi.mocked(fs.inspectPath).mockResolvedValueOnce(info({ path: "/tmp/nested/Next.md", root: "/tmp/nested", rel: "Next.md" }));
    await openChatLink(parseChatLink("nested/Next.md"), previewContext);
    expect(fs.inspectPath).toHaveBeenLastCalledWith("/tmp", "nested/Next.md");
    expect(openPanelFile).toHaveBeenLastCalledWith("origin-session", "/tmp/nested", "Next.md", undefined, "/workspace");
  });

  it.each(["report.pdf", "proposal.docx", "archive.zip"])('sends unsupported document "%s" to the native opener', async (rel) => {
    vi.mocked(fs.inspectPath).mockResolvedValue(info({ path: `/tmp/${rel}`, root: "/tmp", rel, text: true }));
    await openChatLink(parseChatLink(`/tmp/${rel}`), context);
    expect(fs.openPath).toHaveBeenCalledWith(`/tmp/${rel}`);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("opens folders with the native file manager and surfaces missing targets", async () => {
    vi.mocked(fs.inspectPath).mockResolvedValue(info({ path: "/tmp/output", root: "/tmp", rel: "output", kind: "directory", text: false }));
    await openChatLink(parseChatLink("/tmp/output"), context);
    expect(fs.openPath).toHaveBeenCalledWith("/tmp/output");

    vi.mocked(fs.inspectPath).mockRejectedValue(new Error("Destination is unavailable"));
    await expect(openChatLink(parseChatLink("missing.txt"), context)).rejects.toThrow("unavailable");
  });

  it.each(["mailto:hello@example.test", "tel:+15551234567"])("uses the registered system handler for %s", async (href) => {
    await openChatLink(parseChatLink(href), context);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(href);
    expect(openBrowserTab).not.toHaveBeenCalled();
  });

  it("scrolls anchors without opening a browser", async () => {
    const target = document.createElement("h2");
    target.id = "section";
    document.body.append(target);
    try {
      await openChatLink(parseChatLink("#section"), context);
      expect(scrollToInOwnScroller).toHaveBeenCalledWith(target);
      expect(openUrl).not.toHaveBeenCalled();
      expect(openBrowserTab).not.toHaveBeenCalled();
    } finally {
      target.remove();
    }
  });

  it("rejects executable schemes", async () => {
    await expect(openChatLink(parseChatLink("javascript:alert(1)"), context)).rejects.toThrow("not allowed");
  });

  it("S-05: blocks direct external opening of executables, scripts, bundles, HTML, and SVG files", async () => {
    for (const rel of ["payload.command", "run.sh", "evil.app", "Evil.app/Contents/MacOS/bin", "drop.exe", "page.html", "vector.svg"]) {
      vi.mocked(fs.inspectPath).mockResolvedValueOnce(info({ path: `/workspace/${rel}`, root: "/workspace", rel, text: false }));
      await expect(openChatLink(parseChatLink(rel), context)).rejects.toThrow("cannot be opened directly");
      expect(fs.openPath).not.toHaveBeenCalled();
    }
  });

  it("opens terminalx://swarm/<id> links directly in the Swarm right-panel tab", async () => {
    const dest = parseChatLink("terminalx://swarm/swarm-123_abc");
    expect(dest).toEqual({
      kind: "swarm",
      href: "terminalx://swarm/swarm-123_abc",
      swarmId: "swarm-123_abc",
    });

    await openChatLink(dest, context);
    expect(getActiveSwarmId()).toBe("swarm-123_abc");
    expect(takePanelTab()).toBe("swarm");
    expect(getPrefs().panelOpen).toBe(true);
    expect(openUrl).not.toHaveBeenCalled();
    expect(openBrowserTab).not.toHaveBeenCalled();

    // Unrecognized terminalx:// sub-paths remain rejected
    expect(parseChatLink("terminalx://unknown/foo")).toMatchObject({ kind: "rejected" });
  });

  it("authorizes read-only internal opening for files outside the active workspace", async () => {
    vi.mocked(fs.inspectPath).mockResolvedValueOnce(info({
      path: "/Users/developer/Documents/Skydive/TerminalX-Multiplayer.mp4",
      root: "/Users/developer/Documents/Skydive",
      rel: "TerminalX-Multiplayer.mp4",
      text: false,
      outsideWorkspace: true,
    }));
    await openChatLink(parseChatLink("/Users/developer/Documents/Skydive/TerminalX-Multiplayer.mp4"), context);
    expect(fs.authorizeRead).toHaveBeenCalledExactlyOnceWith("/Users/developer/Documents/Skydive/TerminalX-Multiplayer.mp4");
    expect(openPanelFile).toHaveBeenCalledWith(
      "origin-session",
      "/Users/developer/Documents/Skydive",
      "TerminalX-Multiplayer.mp4",
      undefined,
      "/workspace",
      undefined,
      { readOnly: true },
    );

    vi.mocked(fs.inspectPath).mockResolvedValueOnce(info({
      path: "/Users/developer/Documents/Skydive/TerminalX-Website-Review.zip",
      root: "/Users/developer/Documents/Skydive",
      rel: "TerminalX-Website-Review.zip",
      text: false,
      outsideWorkspace: true,
    }));
    await openChatLink(parseChatLink("/Users/developer/Documents/Skydive/TerminalX-Website-Review.zip"), context);
    expect(fs.openPath).toHaveBeenCalledWith("/Users/developer/Documents/Skydive/TerminalX-Website-Review.zip");
  });

  it("finds the file of a cloud chat's link at once, however many slashes the link has", async () => {
    const cloudContext = { sessionId: "cloud:org-1:ws-1:sess-1", cwd: "/var/lib/terminalx/workspace", fileSourceKey: "cloud:org-1:ws-1:repo" };
    const at = async (path: string) => (await inspectChatFile({ kind: "local", href: path, path }, cloudContext));
    expect(await at("src/lib///")).toMatchObject({ rel: "src/lib", kind: "directory" });
    expect(await at("src///lib/app.ts")).toMatchObject({ rel: "src/lib/app.ts", kind: "file" });

    const started = performance.now();
    expect(await at(`src${"/".repeat(150_000)}app.ts`)).toMatchObject({ rel: "src/app.ts", kind: "file" });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("opens Cloud VM chat file links directly in the Right Sidebar without touching local fs", async () => {
    const cloudContext = {
      sessionId: "cloud:org-1:ws-1:sess-1",
      cwd: "/var/lib/terminalx/workspace",
      fileSourceKey: "cloud:org-1:ws-1:repo",
      fileRoot: "cloud:org-1:ws-1",
      gitSourceKey: "cloud:org-1:ws-1:git",
    };

    await openChatLink(parseChatLink("/var/lib/terminalx/workspace/src/App.tsx:42:5"), cloudContext);
    expect(fs.inspectPath).not.toHaveBeenCalled();
    expect(openPanelFile).toHaveBeenCalledWith(
      "cloud:org-1:ws-1:sess-1",
      "cloud:org-1:ws-1",
      "src/App.tsx",
      { line: 42, col: 5 },
      "cloud:org-1:ws-1",
      "cloud:org-1:ws-1:repo",
    );
    expect(takePanelFile()).toBe(vi.mocked(openPanelFile).mock.results.at(-1)?.value);

    // Path traversal, Windows absolute, UNC, and null-byte paths are rejected safely on Cloud VMs
    await expect(openChatLink(parseChatLink("../../etc/passwd"), cloudContext)).rejects.toThrow("outside the workspace");
    await expect(openChatLink(parseChatLink("src/../../etc/shadow"), cloudContext)).rejects.toThrow("outside the workspace");
    await expect(openChatLink(parseChatLink("C:\\Windows\\System32\\cmd.exe"), cloudContext)).rejects.toThrow("outside the workspace");
    await expect(openChatLink(parseChatLink("\\\\fileserver\\share\\secret.txt"), cloudContext)).rejects.toThrow("outside the workspace");

    // External open and Reveal on Cloud VM route to the Right Sidebar and NEVER touch local OS handlers
    await openChatLinkExternally(parseChatLink("src/App.tsx"), cloudContext);
    expect(fs.openPath).not.toHaveBeenCalled();
    await revealChatLink(parseChatLink("src/App.tsx"), cloudContext);
    expect(revealItemInDir).not.toHaveBeenCalled();
    expect(takePanelTab()).toBe("files");

    // In-app web links on Cloud VMs open the Right Sidebar Desktop & Browser pane
    setPrefs({ linkBrowser: "terminalx" });
    await openChatLink(parseChatLink("https://example.test/cloud"), cloudContext);
    expect(takePanelTab()).toBe("computer");
    expect(openBrowserTab).not.toHaveBeenCalled();
  });
});
