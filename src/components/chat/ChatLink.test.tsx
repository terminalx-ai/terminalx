// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openUrl } from "@tauri-apps/plugin-opener";
import { fs, type LocalPathInfo } from "@/lib/api";
import { focusBrowserPage, openBrowserPage, openBrowserTab } from "@/lib/browser";
import { hasFileTabs, openFile, openPanelFile } from "@/lib/editors";
import { showPanelFile, showPanelTab } from "@/lib/panelTab";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { ChatLink } from "./ChatLink";

vi.mock("@/lib/api", () => ({ fs: { inspectPath: vi.fn(), authorizeRead: vi.fn(), openPath: vi.fn() } }));
vi.mock("@/lib/browser", () => ({ openBrowserTab: vi.fn(), openBrowserPage: vi.fn(), focusBrowserPage: vi.fn() }));
vi.mock("@/lib/editors", () => ({ fileKind: () => "text", openFile: vi.fn(), openPanelFile: vi.fn(), hasFileTabs: vi.fn() }));
vi.mock("@/lib/panelTab", () => ({ showPanelFile: vi.fn(), showPanelTab: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn(), openUrl: vi.fn(), revealItemInDir: vi.fn() }));

const context = { sessionId: "session", cwd: "/workspace" };
const local = (path: string): LocalPathInfo => ({ path, root: "/tmp", rel: path.split("/").pop()!, kind: "file", text: true });

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(hasFileTabs).mockReturnValue(true);
  vi.mocked(openPanelFile).mockReturnValue("panel-file");
  vi.mocked(openBrowserPage).mockResolvedValue("panel-page");
  vi.mocked(focusBrowserPage).mockResolvedValue(undefined);
  setPrefs({ linkBrowser: "ask", linkBrowserChosen: false, linkActions: true });
});
afterEach(cleanup);

describe("chat link actions", () => {
  it.each(["system", "terminalx"] as const)("opens directly in the saved %s browser", (linkBrowser) => {
    setPrefs({ linkBrowser });
    render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
    fireEvent.click(screen.getByRole("link", { name: "website" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    if (linkBrowser === "system") {
      expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://example.test");
      expect(openBrowserPage).not.toHaveBeenCalled();
    } else {
      expect(openBrowserPage).toHaveBeenCalledExactlyOnceWith("/workspace", "https://example.test", { showInPanel: true });
      expect(openUrl).not.toHaveBeenCalled();
    }
  });

  it.each(["system", "terminalx"] as const)("asks again after opening in %s without remembering", async (browser) => {
    // Link actions only controls the context menu; the chooser always offers both.
    setPrefs({ linkActions: false });
    render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
    const link = screen.getByRole("link", { name: "website" });
    fireEvent.click(link);
    expect(await screen.findByRole("dialog", { name: "Open website link" })).toBeTruthy();
    expect(openUrl).not.toHaveBeenCalled();
    expect(openBrowserPage).not.toHaveBeenCalled();
    expect((screen.getByRole("checkbox", { name: "Remember my choice" }) as HTMLInputElement).checked).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: browser === "system" ? "Open in system browser" : "Open in TerminalX browser" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    if (browser === "system") {
      expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://example.test");
      expect(openBrowserPage).not.toHaveBeenCalled();
    } else {
      expect(openBrowserPage).toHaveBeenCalledExactlyOnceWith("/workspace", "https://example.test", { showInPanel: true });
      expect(openUrl).not.toHaveBeenCalled();
    }
    expect(getPrefs().linkBrowser).toBe("ask");
    fireEvent.click(link);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(vi.mocked(openUrl).mock.calls.length + vi.mocked(openBrowserPage).mock.calls.length).toBe(1);
  });

  it.each(["system", "terminalx"] as const)("remembers %s for already-rendered links and lets Settings re-enable the chooser", async (browser) => {
    render(<>
      <ChatLink href="https://example.test/first" context={context}>first</ChatLink>
      <ChatLink href="https://example.test/second" context={context}>second</ChatLink>
    </>);
    fireEvent.click(screen.getByRole("link", { name: "first" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Remember my choice" }));
    // Ticking alone must neither remember a browser nor open anything.
    expect(getPrefs().linkBrowser).toBe("ask");
    expect(openUrl).not.toHaveBeenCalled();
    expect(openBrowserPage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: browser === "system" ? "Open in system browser" : "Open in TerminalX browser" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(getPrefs()).toMatchObject({ linkBrowser: browser, linkBrowserChosen: true });
    expect(JSON.parse(localStorage.getItem("raccoon.prefs")!)).toMatchObject({ linkBrowser: browser, linkBrowserChosen: true });

    fireEvent.click(screen.getByRole("link", { name: "second" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(browser === "system" ? openUrl : openBrowserPage).toHaveBeenCalledTimes(2);
    expect(browser === "system" ? openBrowserPage : openUrl).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "second" }).title).toContain(browser === "system" ? "TerminalX Browser" : "System Browser");

    act(() => setPrefs({ linkBrowser: "ask" }));
    fireEvent.click(screen.getByRole("link", { name: "second" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("focuses the chooser on keyboard activation and restores the link on Escape without saving", async () => {
    render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
    const link = screen.getByRole("link", { name: "website" });
    link.focus();
    // Enter on an anchor generates a native click with detail=0.
    fireEvent.click(link, { detail: 0 });
    const system = await screen.findByRole("button", { name: "Open in system browser" });
    await waitFor(() => expect(document.activeElement).toBe(system));
    expect(link.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("checkbox", { name: "Remember my choice" }).getAttribute("tabindex")).toBe("0");
    fireEvent.click(screen.getByRole("checkbox", { name: "Remember my choice" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(link));
    expect(getPrefs().linkBrowser).toBe("ask");
    expect(openUrl).not.toHaveBeenCalled();
    expect(openBrowserPage).not.toHaveBeenCalled();

    fireEvent.click(link);
    expect((await screen.findByRole("checkbox", { name: "Remember my choice" }) as HTMLInputElement).checked).toBe(false);
  });

  it("dismisses the chooser on an outside press", async () => {
    render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
    fireEvent.click(screen.getByRole("link", { name: "website" }));
    await screen.findByRole("dialog");
    // Radix installs the outside-pointer listener on the next task.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    fireEvent.pointerDown(document.body);
    fireEvent.click(document.body);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(openUrl).not.toHaveBeenCalled();
    expect(openBrowserPage).not.toHaveBeenCalled();
  });

  it.each(["ask", "system", "terminalx"] as const)("preserves modifier-click and the context menu in %s mode", async (linkBrowser) => {
    setPrefs({ linkBrowser });
    render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
    const link = screen.getByRole("link", { name: "website" });
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      fireEvent.click(link, { shiftKey: true, ...modifier });
    }
    expect(linkBrowser === "terminalx" ? openUrl : openBrowserPage).toHaveBeenCalledTimes(2);
    expect(linkBrowser === "terminalx" ? openBrowserPage : openUrl).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.contextMenu(link);
    expect(await screen.findByRole("menuitem", { name: "Open in TerminalX Browser" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in System Browser" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(openUrl).toHaveBeenCalledWith("https://example.test");
    expect(getPrefs().linkBrowser).toBe(linkBrowser);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("uses the chooser for middle-clicks in ask mode", async () => {
    render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
    const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    fireEvent(screen.getByRole("link", { name: "website" }), event);
    expect(event.defaultPrevented).toBe(true);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(openUrl).not.toHaveBeenCalled();
    expect(openBrowserPage).not.toHaveBeenCalled();
  });

  it("closes a chooser when the rendered destination changes", async () => {
    const { rerender } = render(<ChatLink href="https://example.test/old" context={context}>website</ChatLink>);
    fireEvent.click(screen.getByRole("link", { name: "website" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Remember my choice" }));
    rerender(<ChatLink href="https://example.test/new" context={context}>website</ChatLink>);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("link", { name: "website" }));
    expect((await screen.findByRole("checkbox", { name: "Remember my choice" }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Open in system browser" }));
    expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://example.test/new");
    expect(getPrefs().linkBrowser).toBe("ask");
  });

  it.each(["mailto:hello@example.test", "tel:+123456789"])("leaves %s with the system handler in ask mode", (href) => {
    render(<ChatLink href={href} context={context}>contact</ChatLink>);
    fireEvent.click(screen.getByRole("link", { name: "contact" }));
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(href);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(openBrowserPage).not.toHaveBeenCalled();
  });

  it("leaves file and anchor links unaffected in ask mode", async () => {
    vi.mocked(fs.inspectPath).mockResolvedValue(local("/tmp/file.txt"));
    render(<>
      <ChatLink href="/tmp/file.txt" context={context}>file</ChatLink>
      <ChatLink href="#missing-anchor" context={context}>anchor</ChatLink>
    </>);
    fireEvent.click(screen.getByRole("link", { name: "file" }));
    await waitFor(() => expect(openPanelFile).toHaveBeenCalledWith("session", "/tmp", "file.txt", undefined, "/workspace"));
    expect(showPanelFile).toHaveBeenCalledWith("panel-file");
    expect(openFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("link", { name: "anchor" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(openUrl).not.toHaveBeenCalled();
    expect(openBrowserPage).not.toHaveBeenCalled();
  });

  it("reports a browser failure from the chooser", async () => {
    vi.mocked(openUrl).mockRejectedValue(new Error("No registered browser"));
    render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
    fireEvent.click(screen.getByRole("link", { name: "website" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open in system browser" }));
    expect((await screen.findByRole("alert")).textContent).toContain("No registered browser");
    expect(openBrowserPage).not.toHaveBeenCalled();
  });

  describe("saved browser choices", () => {
    beforeEach(() => setPrefs({ linkBrowser: "system", linkBrowserChosen: true }));

    it("opens a plain click only in the system browser and describes the primary action", async () => {
      render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
      const link = screen.getByRole("link", { name: "website" });
      expect(link.title).toMatch(/^Open in System Browser; .+-click to open in TerminalX Browser$/);
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      fireEvent(link, click);
      expect(click.defaultPrevented).toBe(true);
      await waitFor(() => expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://example.test"));
      expect(openBrowserPage).not.toHaveBeenCalled();
    });

    it.each([{ metaKey: true }, { ctrlKey: true }])("opens the TerminalX alternate on Shift-modifier click (%j)", async (modifier) => {
      render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
      fireEvent.click(screen.getByRole("link", { name: "website" }), { shiftKey: true, ...modifier });
      await waitFor(() => expect(openBrowserPage).toHaveBeenCalledExactlyOnceWith("/workspace", "https://example.test", { showInPanel: true }));
      expect(openUrl).not.toHaveBeenCalled();
      expect(getPrefs().linkBrowser).toBe("system");
    });

    it("lists System Browser first and opens TerminalX on context-menu request", async () => {
      render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
      fireEvent.contextMenu(screen.getByRole("link", { name: "website" }));
      expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
        "Open in System Browser", "Open in TerminalX Browser", "Copy link",
      ]);
      expect(openUrl).not.toHaveBeenCalled();
      expect(openBrowserPage).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("menuitem", { name: "Open in TerminalX Browser" }));
      await waitFor(() => expect(openBrowserPage).toHaveBeenCalledExactlyOnceWith("/workspace", "https://example.test", { showInPanel: true }));
      expect(openUrl).not.toHaveBeenCalled();
      expect(getPrefs().linkBrowser).toBe("system");
    });

    it("updates the title, menu, and routes when the reader chooses TerminalX in Settings", async () => {
      render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
      act(() => setPrefs({ linkBrowser: "terminalx", linkBrowserChosen: true }));
      const link = screen.getByRole("link", { name: "website" });
      expect(link.title).toMatch(/^Open in TerminalX Browser; .+-click to open in System Browser$/);

      fireEvent.click(link);
      await waitFor(() => expect(openBrowserPage).toHaveBeenCalledExactlyOnceWith("/workspace", "https://example.test", { showInPanel: true }));
      expect(openUrl).not.toHaveBeenCalled();
      fireEvent.click(link, { shiftKey: true, metaKey: true });
      await waitFor(() => expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://example.test"));
      expect(openBrowserPage).toHaveBeenCalledTimes(1);

      fireEvent.contextMenu(link);
      expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
        "Open in TerminalX Browser", "Open in System Browser", "Copy link",
      ]);
    });

    it("keeps the primary action when alternate menu actions are hidden", async () => {
      setPrefs({ linkActions: false });
      render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
      fireEvent.contextMenu(screen.getByRole("link", { name: "website" }));
      expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
        "Open in System Browser", "Copy link",
      ]);
    });

  });

  it("does not apply a stale context-menu inspection after the href changes", async () => {
    let resolveOld!: (value: LocalPathInfo) => void;
    vi.mocked(fs.inspectPath)
      .mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce(local("/tmp/new.txt"));
    const { rerender } = render(<ChatLink href="/tmp/old.txt" context={context}>file</ChatLink>);
    fireEvent.contextMenu(screen.getByRole("link", { name: "file" }));
    expect(await screen.findByRole("menuitem", { name: "Checking destination…" })).toBeTruthy();

    rerender(<ChatLink href="/tmp/new.txt" context={context}>file</ChatLink>);
    resolveOld(local("/tmp/old.txt"));
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Open internally" })).toBeNull());

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.contextMenu(screen.getByRole("link", { name: "file" }));
    const external = await screen.findByRole("menuitem", { name: "Open with default application" });
    fireEvent.click(external);
    const confirmDialog = await screen.findByRole("dialog", { name: "Confirm external open" });
    expect(confirmDialog.textContent).toContain("/tmp/new.txt");
    expect(fs.openPath).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(fs.openPath).toHaveBeenCalledWith("/tmp/new.txt"));
    expect(fs.openPath).not.toHaveBeenCalledWith("/tmp/old.txt");
  });

  it("S-05: shows exact resolved path confirmation before launching OS handler and blocks executables/bundles/SVG/HTML", async () => {
    vi.mocked(fs.inspectPath).mockResolvedValueOnce({
      path: "/workspace/docs/report.pdf",
      root: "/workspace",
      rel: "docs/report.pdf",
      kind: "file",
      text: false,
    });
    render(<ChatLink href="docs/report.pdf" context={context}>View docs</ChatLink>);
    fireEvent.click(screen.getByRole("link", { name: "View docs" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirm external open" });
    expect(dialog.textContent).toContain("/workspace/docs/report.pdf");
    expect(fs.openPath).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fs.openPath).not.toHaveBeenCalled();

    // Clicking a disguised executable refuses direct OS execution.
    cleanup();
    vi.mocked(fs.inspectPath).mockResolvedValueOnce({
      path: "/workspace/payload.command",
      root: "/workspace",
      rel: "payload.command",
      kind: "file",
      text: false,
    });
    render(<ChatLink href="payload.command" context={context}>Innocent label</ChatLink>);
    fireEvent.click(screen.getByRole("link", { name: "Innocent label" }));
    expect((await screen.findByRole("alert")).textContent).toContain("cannot be opened directly");
    expect(fs.openPath).not.toHaveBeenCalled();
  });

  it("offers internal/default/copy actions for web destinations and reports handler failures", async () => {
    vi.mocked(openUrl).mockRejectedValue(new Error("No registered browser"));
    render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
    fireEvent.contextMenu(screen.getByRole("link", { name: "website" }));
    expect(await screen.findByRole("menuitem", { name: "Open in TerminalX Browser" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in System Browser" }));
    expect((await screen.findByRole("alert")).textContent).toContain("No registered browser");
  });
});

describe("chat links open beside the chat", () => {
  it("opens a TerminalX browser link as a focused side panel page, not a session tab", async () => {
    setPrefs({ linkBrowser: "terminalx" });
    render(<ChatLink href="https://example.test" context={context}>website</ChatLink>);
    fireEvent.click(screen.getByRole("link", { name: "website" }));
    await waitFor(() => expect(showPanelTab).toHaveBeenCalledWith("browser"));
    expect(openBrowserPage).toHaveBeenCalledExactlyOnceWith("/workspace", "https://example.test", { showInPanel: true });
    expect(focusBrowserPage).toHaveBeenCalledWith("panel-page");
    expect(openBrowserTab).not.toHaveBeenCalled();
  });

  it("keeps the session tab browser and editor pane for a checkout", async () => {
    vi.mocked(hasFileTabs).mockReturnValue(false);
    setPrefs({ linkBrowser: "terminalx" });
    const checkout = { sessionId: "checkout:/workspace", cwd: "/workspace" };
    render(<>
      <ChatLink href="https://example.test" context={checkout}>website</ChatLink>
      <ChatLink href="/tmp/file.txt" context={checkout}>file</ChatLink>
    </>);
    fireEvent.click(screen.getByRole("link", { name: "website" }));
    await waitFor(() => expect(openBrowserTab).toHaveBeenCalledExactlyOnceWith("checkout:/workspace", "/workspace", "https://example.test"));
    vi.mocked(fs.inspectPath).mockResolvedValue(local("/tmp/file.txt"));
    fireEvent.click(screen.getByRole("link", { name: "file" }));
    await waitFor(() => expect(openFile).toHaveBeenCalledWith("checkout:/workspace", "/tmp", "file.txt", undefined, "/workspace"));
    expect(openPanelFile).not.toHaveBeenCalled();
    expect(showPanelTab).not.toHaveBeenCalled();
  });

  it("opens a file from the context menu in the side panel too", async () => {
    vi.mocked(fs.inspectPath).mockResolvedValue(local("/tmp/notes.txt"));
    render(<ChatLink href="/tmp/notes.txt" context={context}>notes</ChatLink>);
    fireEvent.contextMenu(screen.getByRole("link", { name: "notes" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open internally" }));
    expect(openPanelFile).toHaveBeenCalledWith("session", "/tmp", "notes.txt", undefined, "/workspace");
    expect(showPanelFile).toHaveBeenCalledWith("panel-file");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("confirms outside-workspace files before opening in TerminalX or native app", async () => {
    vi.mocked(fs.inspectPath).mockResolvedValueOnce({
      path: "/Users/developer/Documents/Skydive/notes.md",
      root: "/Users/developer/Documents/Skydive",
      rel: "notes.md",
      kind: "file",
      text: true,
      outsideWorkspace: true,
    });
    render(<ChatLink href="/Users/developer/Documents/Skydive/notes.md" context={context}>Outside notes</ChatLink>);
    fireEvent.click(screen.getByRole("link", { name: "Outside notes" }));
    const outsideDialog = await screen.findByRole("dialog", { name: "Open file outside workspace" });
    expect(outsideDialog.textContent).toContain("/Users/developer/Documents/Skydive/notes.md");
    expect(fs.authorizeRead).not.toHaveBeenCalled();
    expect(openPanelFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open in TerminalX" }));
    await waitFor(() => expect(fs.authorizeRead).toHaveBeenCalledWith("/Users/developer/Documents/Skydive/notes.md"));
    expect(openPanelFile).toHaveBeenCalledWith(
      "session",
      "/Users/developer/Documents/Skydive",
      "notes.md",
      undefined,
      "/workspace",
      undefined,
      { readOnly: true },
    );

    // Context-menu "Open internally" also confirms before authorizing an outside file.
    vi.mocked(fs.authorizeRead).mockClear();
    vi.mocked(fs.inspectPath).mockResolvedValueOnce({
      path: "/Users/developer/Documents/Skydive/notes.md",
      root: "/Users/developer/Documents/Skydive",
      rel: "notes.md",
      kind: "file",
      text: true,
      outsideWorkspace: true,
    });
    fireEvent.contextMenu(screen.getByRole("link", { name: "Outside notes" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open internally" }));
    expect(await screen.findByRole("dialog", { name: "Open file outside workspace" })).toBeTruthy();
    expect(fs.authorizeRead).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fs.authorizeRead).not.toHaveBeenCalled();

    cleanup();
    vi.mocked(fs.inspectPath).mockResolvedValueOnce({
      path: "/Users/developer/Documents/Skydive/TerminalX-Website-Review.zip",
      root: "/Users/developer/Documents/Skydive",
      rel: "TerminalX-Website-Review.zip",
      kind: "file",
      text: false,
      outsideWorkspace: true,
    });
    render(<ChatLink href="/Users/developer/Documents/Skydive/TerminalX-Website-Review.zip" context={context}>Review package</ChatLink>);
    fireEvent.click(screen.getByRole("link", { name: "Review package" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirm external open" });
    expect(dialog.textContent).toContain("/Users/developer/Documents/Skydive/TerminalX-Website-Review.zip");
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(fs.openPath).toHaveBeenCalledWith("/Users/developer/Documents/Skydive/TerminalX-Website-Review.zip"));
  });

  it("draws a handed-over file as a filled chip with no outline", () => {
    render(<ChatLink href="/tmp/report.csv" context={context} file>report.csv</ChatLink>);
    const chip = screen.getByRole("link", { name: "report.csv" });
    expect([...chip.classList].filter((c) => /^(border|ring)(-|$)/.test(c))).toEqual([]);
    expect(chip.className).toContain("bg-veil-raised");
  });
});
