import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserPage } from "@/lib/api";

const state = { loaded: true, pages: [] as BrowserPage[], screencast: {}, focusedPanelPageId: null as string | null, focusedPanelSeq: 0 };
const openBrowserPage = vi.fn(async () => "p2");
const focusBrowserPage = vi.fn(async () => undefined);
const portCheck = vi.fn<(port: number) => Promise<boolean>>(async () => false);
const listProxies = vi.fn(async () => [] as Array<{ id: string; sessionId: string; remoteHost: string; remotePort: number; localPort: number; protocol: "http"; label?: string; state: { kind: "active"; localAddr: string } }>);

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      portForwardingCheckLocalPort: (port: number) => portCheck(port),
    },
  };
});
vi.mock("@/lib/remoteDevProxy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/remoteDevProxy")>();
  return {
    ...actual,
    listRemoteDevProxies: (...args: unknown[]) => listProxies(...(args as [])),
  };
});
vi.mock("@/lib/browser", () => ({
  useBrowser: () => state,
  useBrowserSelector: <T,>(selector: (s: typeof state) => T) => selector(state),
  bootBrowser: vi.fn(async () => undefined),
  pagesFor: (pages: BrowserPage[], cwd: string) => pages.filter((p) => p.workspacePath === cwd),
  openBrowserPage: (...args: unknown[]) => openBrowserPage(...(args as [])),
  closeBrowserPage: vi.fn(async () => undefined),
  focusBrowserPage: (...args: unknown[]) => focusBrowserPage(...(args as [])),
}));
vi.mock("./BrowserView", () => ({ BrowserView: ({ page }: { page: BrowserPage }) => <div data-testid="browser-view">{page.url}</div> }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { BrowserPanel, extractLocalhostPort } from "./BrowserPanel";

afterEach(() => {
  cleanup();
  state.focusedPanelPageId = null;
  state.focusedPanelSeq = 0;
  openBrowserPage.mockClear();
  focusBrowserPage.mockClear();
  portCheck.mockReset().mockResolvedValue(false);
  listProxies.mockReset().mockResolvedValue([]);
});
const page = (id: string, url: string, workspacePath = "/repo"): BrowserPage => ({ id, browserPageId: id, profileId: "default", tabId: id, url, title: "", workspacePath, created: "", active: false, index: 0 });
const draw = () => render(<TooltipProvider><BrowserPanel sessionId="s" cwd="/repo" active /></TooltipProvider>);

describe("the side panel's browser", () => {
  it("extracts loopback ports from localhost and 127.0.0.1 URLs only", () => {
    expect(extractLocalhostPort("http://localhost:5173/app")).toBe(5173);
    expect(extractLocalhostPort("http://127.0.0.1:3000")).toBe(3000);
    expect(extractLocalhostPort("https://example.com:8443")).toBeNull();
    expect(extractLocalhostPort("not a url")).toBeNull();
  });

  it("offers an address when the workspace has no page, and opens it in this workspace", async () => {
    state.pages = [page("other", "http://elsewhere", "/other")];
    draw();
    expect(screen.queryByTestId("browser-view")).toBeNull();
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "localhost:5173" } });
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(openBrowserPage).toHaveBeenCalledWith("/repo", "localhost:5173"));
  });

  it("surfaces live localhost dev-server ports and forwarded proxies as 1-click StartPage chips", async () => {
    state.pages = [];
    portCheck.mockImplementation(async (port) => port === 5173);
    listProxies.mockResolvedValue([
      { id: "px-1", sessionId: "s", remoteHost: "devbox", remotePort: 4000, localPort: 49123, protocol: "http", label: "Storybook", state: { kind: "active", localAddr: "127.0.0.1:49123" } },
    ]);
    draw();

    const liveGroup = await screen.findByTestId("browser-live-ports");
    expect(liveGroup.textContent).toContain("Active localhost servers");
    const viteChip = await screen.findByTestId("browser-port-chip-5173");
    expect(viteChip.getAttribute("data-live")).toBe("true");
    expect(viteChip.textContent).toContain("localhost:5173");
    expect(viteChip.textContent).toContain("Vite");

    const proxyChip = await screen.findByTestId("browser-port-chip-49123");
    expect(proxyChip.textContent).toContain("Storybook");

    fireEvent.click(viteChip);
    await waitFor(() => expect(openBrowserPage).toHaveBeenCalledWith("/repo", "http://localhost:5173"));
  });

  it("shows the workspace's pages as tabs over the page, and the one picked", () => {
    state.pages = [page("p1", "http://localhost:3000/"), page("p2", "https://example.com/docs")];
    draw();
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["localhost:3000", "example.com"]);
    fireEvent.click(tabs[0]);
    expect(screen.getByTestId("browser-view").textContent).toBe("http://localhost:3000/");
    // The agent's current page follows the pick.
    expect(focusBrowserPage).toHaveBeenCalledWith("p1");
  });

  it("shows the page a chat link just opened over the page picked earlier", () => {
    state.pages = [page("pa", "http://localhost:3000/"), page("pb", "https://example.com/docs")];
    const view = draw();
    fireEvent.click(screen.getAllByRole("tab")[0]);
    expect(screen.getByTestId("browser-view").textContent).toBe("http://localhost:3000/");
    // A link opens page B for the panel.
    state.focusedPanelPageId = "pb";
    state.focusedPanelSeq = 1;
    view.rerender(<TooltipProvider><BrowserPanel sessionId="s" cwd="/repo" active /></TooltipProvider>);
    expect(screen.getByTestId("browser-view").textContent).toBe("https://example.com/docs");
  });

  it("keeps the reader's own later pick when more pages arrive", () => {
    state.pages = [page("pa", "http://localhost:3000/"), page("pb", "https://example.com/docs")];
    state.focusedPanelPageId = "pb";
    state.focusedPanelSeq = 1;
    const view = draw();
    expect(screen.getByTestId("browser-view").textContent).toBe("https://example.com/docs");
    fireEvent.click(screen.getAllByRole("tab")[0]);
    expect(screen.getByTestId("browser-view").textContent).toBe("http://localhost:3000/");
    // An agent opens another page without asking the panel to show it.
    state.pages = [...state.pages, page("pc", "https://other.example/")];
    view.rerender(<TooltipProvider><BrowserPanel sessionId="s" cwd="/repo" active /></TooltipProvider>);
    expect(screen.getByTestId("browser-view").textContent).toBe("http://localhost:3000/");
  });
});
