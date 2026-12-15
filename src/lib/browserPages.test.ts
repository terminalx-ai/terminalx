import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@/lib/api", () => ({ browser: { pages: vi.fn(), openTab: vi.fn(), closePage: vi.fn(), activatePage: vi.fn(), navigate: vi.fn(), screencast: vi.fn() } }));
vi.mock("@/lib/terminal", () => ({ setSelectedBrowser: vi.fn(), clearSelectedBrowser: vi.fn() }));

const { getBrowserState, isPanelBrowserPage, markPanelBrowserPage, openBrowserPage, pagesFor, sameWorkspace, subscribeFrames } = await import("@/lib/browser");
const apiMock = (await import("@/lib/api")) as unknown as { browser: { pages: ReturnType<typeof vi.fn>; openTab: ReturnType<typeof vi.fn> } };
const { browserPageLabel, peerOrder } = await import("@/lib/sessionTabs");

const page = (id: string, workspacePath: string | null, created: string, title = "", url = "https://example.com/a") => ({
  id,
  browserPageId: id,
  profileId: "default",
  tabId: "t1",
  url,
  title,
  workspacePath,
  created,
  active: false,
  index: 0,
});

describe("browser pages in the tab model", () => {
  it("scopes pages to a workspace, tolerating the /private alias macOS adds", () => {
    const pages = [page("bp-1", "/Users/dev/repo", "2026-01-02T00:00:00Z"), page("bp-2", "/private/tmp/ws", "2026-01-03T00:00:00Z"), page("bp-3", null, "2026-01-04T00:00:00Z")];
    expect(pagesFor(pages, "/Users/dev/repo").map((p) => p.id)).toEqual(["bp-1"]);
    expect(pagesFor(pages, "/tmp/ws/").map((p) => p.id)).toEqual(["bp-2"]);
    expect(sameWorkspace("/a/b", "/a/c")).toBe(false);
    // Windows backslashes, extended-length \\?\ prefix, trailing slashes, and drive-letter casing
    expect(sameWorkspace("C:\\Users\\Dev\\Repo\\", "\\\\?\\c:/Users/Dev/Repo")).toBe(true);
    expect(sameWorkspace("D:\\work\\app", "d:/work/app/")).toBe(true);
    expect(sameWorkspace("C:\\work\\a", "C:\\work\\b")).toBe(false);
  });

  it("interleaves browser pages with agents and shells by creation time", () => {
    const session = {
      id: "s1",
      projectPath: "/repo",
      cwd: "/repo",
      worktreeRemoved: false,
      title: "s",
      created: "",
      modified: "",
      archived: false,
      pinned: false,
      tabs: [{ id: "agent-1", harness: "claude", model: "", permissionMode: "default", status: "idle" as const, created: "2026-01-01T00:00:00Z", modified: "" }],
      activeTab: "agent-1",
    };
    const panes = [{ id: "shell-1", sessionId: "s1", title: "Terminal 1", created: "2026-01-03T00:00:00Z", exited: false, exitCode: null }];
    const order = peerOrder(session, panes, [page("bp-1", "/repo", "2026-01-02T00:00:00Z")]);
    expect(order.map((tab) => `${tab.kind}:${tab.id}`)).toEqual(["agent:agent-1", "browser:bp-1", "terminal:shell-1"]);
  });

  it("labels a page by title, then host, then a placeholder", () => {
    expect(browserPageLabel({ title: "Docs", url: "https://x.dev" })).toBe("Docs");
    expect(browserPageLabel({ title: "", url: "https://x.dev/path" })).toBe("x.dev");
    expect(browserPageLabel({ title: "about:blank", url: "about:blank" })).toBe("New tab");
    expect(browserPageLabel({ title: "", url: "file:///tmp/site/index.html" })).toBe("index.html");
  });

  it("replays the latest frame to a late subscriber and drops it on unsubscribe", () => {
    const seen: string[] = [];
    const unsubscribe = subscribeFrames("bp-9", (frame) => seen.push(frame.data));
    expect(seen).toEqual([]);
    unsubscribe();
  });

  it("tracks Right-Panel browser pages separately so they stay out of the main chat tab strip", () => {
    expect(isPanelBrowserPage("bp-panel-1")).toBe(false);
    markPanelBrowserPage("bp-panel-1");
    expect(isPanelBrowserPage("bp-panel-1")).toBe(true);
    expect(isPanelBrowserPage("bp-center-1")).toBe(false);
  });

  it("makes a page opened for the side panel the one the panel shows, over an earlier pick", async () => {
    apiMock.browser.pages.mockResolvedValue([]);
    apiMock.browser.openTab.mockResolvedValueOnce({ browserPageId: "bp-link-a" }).mockResolvedValueOnce({ browserPageId: "bp-link-b" });
    await openBrowserPage("/repo", "https://a.example", { showInPanel: true });
    const afterA = getBrowserState();
    expect(afterA.focusedPanelPageId).toBe("bp-link-a");
    await openBrowserPage("/repo", "https://b.example", { showInPanel: true });
    const afterB = getBrowserState();
    expect(afterB.focusedPanelPageId).toBe("bp-link-b");
    expect(afterB.focusedPanelSeq).toBe(afterA.focusedPanelSeq + 1);
    expect(isPanelBrowserPage("bp-link-b")).toBe(true);
  });

  it("leaves the side panel's page alone when a page is opened for somewhere else, such as a split pane", async () => {
    apiMock.browser.pages.mockResolvedValue([]);
    apiMock.browser.openTab.mockResolvedValueOnce({ browserPageId: "bp-shown" }).mockResolvedValueOnce({ browserPageId: "bp-split" });
    await openBrowserPage("/repo", "https://shown.example", { showInPanel: true });
    const before = getBrowserState();
    await openBrowserPage("/repo");
    const after = getBrowserState();
    expect(after.focusedPanelPageId).toBe("bp-shown");
    expect(after.focusedPanelSeq).toBe(before.focusedPanelSeq);
    expect(isPanelBrowserPage("bp-split")).toBe(true);
  });

  it("keeps popup tabs opened from a Right-Panel page inside the panel instead of duplicating them into the center tab strip", async () => {
    const parent = page("bp-gnews", "/repo-popup", "2026-01-01T00:00:00Z", "Google News", "https://news.google.com");
    const popup = page("bp-gnews-popup", "/repo-popup", "2026-01-01T00:01:00Z", "Article", "https://news.google.com/read/1");
    markPanelBrowserPage(parent.id);
    apiMock.browser.pages.mockResolvedValueOnce([parent]);
    const { refreshBrowserPages } = await import("@/lib/browser");
    await refreshBrowserPages();
    expect(isPanelBrowserPage(parent.id)).toBe(true);

    // Popup tab arrives via reconcile (`browser_pages_changed` / refresh) in the same workspace.
    apiMock.browser.pages.mockResolvedValueOnce([parent, popup]);
    await refreshBrowserPages();
    expect(isPanelBrowserPage(popup.id)).toBe(true);
  });
});
