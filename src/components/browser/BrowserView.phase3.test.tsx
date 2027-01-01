import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserPage } from "@/lib/api";
import type { ElementAnnotationTarget } from "@/lib/reactFiberAnnotator";

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
}));

const watchScreencast = vi.fn(() => () => {});
const sendPageInput = vi.fn(async () => undefined);
const navigateBrowserPage = vi.fn(async () => undefined);
const setScreencast = vi.fn(async () => undefined);
const clearBrowserConsole = vi.fn();
const captureFullPageScreenshot = vi.fn(async () => "iVBORw0KGgo=");
const clearBrowserSiteData = vi.fn(async () => undefined);
const getBrowserDevtoolsUrl = vi.fn(async () => "http://127.0.0.1:9222/devtools/inspector.html?ws=127.0.0.1:9222/devtools/page/1");
const copyBrowserSelection = vi.fn(async () => "Selected page text");
const pasteBrowserText = vi.fn(async () => undefined);
const findInBrowserPage = vi.fn(async () => ({ total: 5, current: 1 }));
const clearBrowserFind = vi.fn(async () => undefined);
const listBrowserProfiles = vi.fn(async () => ["default", "work"]);
const openBrowserPage = vi.fn(async () => "page-new");
const createProfile = vi.fn(async (label: string) => ({ id: label.toLowerCase().replace(/ /g, "-"), label, created: "" }));
const openBrowserTab = vi.fn(async () => "page-new");
const openExternalWebUrl = vi.fn(async () => undefined);
const inspectBrowserSnapshot = vi.fn(async () => ({
  url: "https://example.test/app",
  title: "Example App",
  localStorageCount: 1,
  sessionStorageCount: 1,
  storageItems: [
    { store: "localStorage", key: "theme", value: "dark" },
    { store: "sessionStorage", key: "token", value: "abc" },
  ],
  metaTags: [{ name: "description", content: "Test page" }],
}));
const readBrowserComputedStyles = vi.fn(async () => ({ selector: "button.primary", styles: { padding: "8px" } }));
const previewBrowserStyleTweak = vi.fn(async () => undefined);
const inspectElementAtPagePoint = vi.fn<
  (pageId: string, x: number, y: number, options?: { stripPathPrefix?: string | null }) => Promise<ElementAnnotationTarget | null>
>(async () => null);
const elementInfoAtPagePoint = vi.fn(async () => ({
  selector: "button.primary",
  tag: "button",
  text: "Submit",
  html: "<button>Submit</button>",
  rect: { x: 10, y: 20, width: 100, height: 32 },
}));
const elementAtPagePoint = vi.fn(async () => "button.primary");

const mockLastFrame = vi.hoisted(() => ({ value: null as { data: string; format: "png"; width: number; height: number } | null }));
const browserStoreState = vi.hoisted(() => ({
  loaded: true,
  pages: [] as BrowserPage[],
  screencast: {} as Record<string, { state: "starting" | "live" | "ended" | "error"; message?: string }>,
  pageState: {} as Record<string, { loading: boolean; canGoBack: boolean; canGoForward: boolean; error?: string | null }>,
  consoleEntries: {} as Record<
    string,
    Array<{
      pageId: string;
      kind: "console" | "exception" | "network";
      level: "error" | "warning" | "info";
      text: string;
      url?: string | null;
      line?: number | null;
      status?: number | null;
      method?: string | null;
      durationMs?: number | null;
      startOffsetMs?: number | null;
      resourceType?: string | null;
      requestHeaders?: Record<string, string> | null;
      responseHeaders?: Record<string, string> | null;
      timestamp: number;
    }>
  >,
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const api = await importOriginal<typeof import("@/lib/api")>();
  return { ...api, browser: { ...api.browser, createProfile: (label: string) => createProfile(label) } };
});

vi.mock("@/lib/browser", async (importOriginal) => {
  const { useBrowser, setPreviewSettings } = await importOriginal<typeof import("@/lib/browser")>();
  return {
    useBrowser: () => ({ ...useBrowser(), ...browserStoreState }),
    useBrowserSelector: <T,>(selector: (state: ReturnType<typeof useBrowser>) => T) =>
      selector({ ...useBrowser(), ...browserStoreState }),
    ackBrowserFrame: vi.fn(),
    setPreviewSettings,
    watchScreencast: (...args: unknown[]) => watchScreencast(...(args as [])),
    subscribeFrames: () => () => {},
    sendPageInput: (...args: unknown[]) => sendPageInput(...(args as [])),
    navigateBrowserPage: (...args: unknown[]) => navigateBrowserPage(...(args as [])),
    setScreencast: (...args: unknown[]) => setScreencast(...(args as [])),
    clearBrowserConsole: (...args: unknown[]) => clearBrowserConsole(...(args as [])),
    captureFullPageScreenshot: (...args: unknown[]) => captureFullPageScreenshot(...(args as [])),
    clearBrowserSiteData: (...args: unknown[]) => clearBrowserSiteData(...(args as [])),
    getBrowserDevtoolsUrl: (...args: unknown[]) => getBrowserDevtoolsUrl(...(args as [])),
    copyBrowserSelection: (...args: unknown[]) => copyBrowserSelection(...(args as [])),
    pasteBrowserText: (...args: unknown[]) => pasteBrowserText(...(args as [])),
    findInBrowserPage: (...args: unknown[]) => findInBrowserPage(...(args as [])),
    clearBrowserFind: (...args: unknown[]) => clearBrowserFind(...(args as [])),
    listBrowserProfiles: (...args: unknown[]) => listBrowserProfiles(...(args as [])),
    openBrowserPage: (...args: unknown[]) => openBrowserPage(...(args as [])),
    openBrowserTab: (...args: unknown[]) => openBrowserTab(...(args as [])),
    inspectBrowserSnapshot: (...args: unknown[]) => inspectBrowserSnapshot(...(args as [])),
    readBrowserComputedStyles: (...args: unknown[]) => readBrowserComputedStyles(...(args as [])),
    previewBrowserStyleTweak: (...args: unknown[]) => previewBrowserStyleTweak(...(args as [])),
    isPanelBrowserPage: () => true,
    lastFrame: () => mockLastFrame.value,
    inspectElementAtPagePoint: (...args: unknown[]) =>
      inspectElementAtPagePoint(...(args as [string, number, number, { stripPathPrefix?: string | null }?])),
    elementAtPagePoint: (...args: unknown[]) => elementAtPagePoint(...(args as [])),
    elementInfoAtPagePoint: (...args: unknown[]) => elementInfoAtPagePoint(...(args as [])),
  };
});

vi.mock("@/lib/externalUrl", () => ({
  openExternalWebUrl: (...args: unknown[]) => openExternalWebUrl(...(args as [])),
}));

const sessionStoreState = vi.hoisted(() => ({
  sessions: [
    {
      id: "sess-browser",
      activeTab: "tab-agent-1",
      tabs: [{ id: "tab-agent-1" }],
    },
  ],
}));
vi.mock("@/lib/sessions", () => ({
  getSessionStore: () => sessionStoreState,
}));
vi.mock("@/lib/terminal", () => ({
  selectSessionTab: vi.fn(),
}));

import { clearDrafts, getDraft, onDraftInjected } from "@/lib/drafts";
import { setPreviewSettings } from "@/lib/browser";
import { BrowserView } from "./BrowserView";

const makePage = (url: string): BrowserPage => ({
  id: "page-1",
  browserPageId: "bp-1",
  profileId: "default",
  tabId: "t-1",
  url,
  title: "Preview App",
  workspacePath: "/repo",
  created: "2026-12-04T00:00:00Z",
  active: true,
  index: 0,
});

beforeEach(() => {
  setPreviewSettings("page-1", { format: "png", colorScheme: "auto", networkPreset: "online" });
  watchScreencast.mockClear();
  sendPageInput.mockClear();
  navigateBrowserPage.mockClear();
  setScreencast.mockClear();
  clearBrowserConsole.mockClear();
  captureFullPageScreenshot.mockClear();
  clearBrowserSiteData.mockClear();
  getBrowserDevtoolsUrl.mockClear();
  findInBrowserPage.mockClear();
  clearBrowserFind.mockClear();
  listBrowserProfiles.mockClear();
  openBrowserPage.mockClear();
  createProfile.mockClear();
  openBrowserTab.mockClear();
  openExternalWebUrl.mockClear();
  inspectElementAtPagePoint.mockReset();
  inspectElementAtPagePoint.mockResolvedValue(null);
  elementInfoAtPagePoint.mockClear();
  elementAtPagePoint.mockClear();
  mockLastFrame.value = null;
  browserStoreState.screencast = {};
  browserStoreState.pageState = {};
  browserStoreState.consoleEntries = {};
  clearDrafts(() => true);
});

afterEach(() => {
  cleanup();
  clearDrafts(() => true);
});

/** What is used now and then waits in the browser's one menu. */
const fromMore = (testId: string) => {
  fireEvent.pointerDown(screen.getByTestId("browser-toolbar-overflow"), { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(screen.getByTestId(testId));
};

describe("BrowserView Phase 3 wiring (artifact:// preview & VisualAnnotatorOverlay)", () => {
  it("renders sandboxed iframe for artifact:// URLs without starting Chromium screencast", () => {
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("artifact://demo-app/index.html")}
        active
      />,
    );

    const iframe = screen.getByTestId("artifact-preview-frame") as HTMLIFrameElement;
    expect(iframe.getAttribute("src")).toBe("artifact://demo-app/index.html");
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(screen.getByTestId("browser-artifact-frame")).toBeTruthy();
    expect(screen.getByTestId("browser-address-bar").className).toContain("rounded-lg");
    expect(screen.getByTestId("browser-address-bar").className).toContain("shadow-hairline");
    expect(watchScreencast).not.toHaveBeenCalled();
  });

  it("toggles VisualAnnotatorOverlay and injects React-Fiber annotations into composer via notifyDraftInjected", async () => {
    const injectedSpy = vi.fn();
    const unsub = onDraftInjected("tab-agent-1", injectedSpy);

    const mockTarget: ElementAnnotationTarget = {
      componentName: "CheckoutButton",
      source: {
        fileName: "src/components/CheckoutButton.tsx",
        lineNumber: 42,
        columnNumber: 8,
      },
      ownerStack: [{ name: "App", source: null }, { name: "CheckoutButton", source: null }],
      tagName: "button",
      selector: "button.checkout-cta",
      ariaRole: "button",
      ariaName: "Pay now",
      textPreview: "Pay now",
      rect: { x: 20, y: 30, width: 120, height: 40 },
    };

    try {
      render(
        <BrowserView
          session={{ id: "sess-browser" }}
          page={makePage("artifact://demo-app/index.html")}
          active
          inspectPoint={() => mockTarget}
        />,
      );

      // Toggle Inspect mode on
      fromMore("browser-overflow-inspect");
      expect(screen.getByTestId("visual-annotator-overlay")).toBeTruthy();

      // Click stage to pick the inspected React component
      fireEvent.click(screen.getByTestId("visual-annotator-stage"), { clientX: 50, clientY: 50 });
      const noteInput = await screen.findByTestId("visual-annotator-note-input");
      fireEvent.change(noteInput, { target: { value: "Increase contrast and add loading spinner" } });
      fireEvent.click(screen.getByTestId("visual-annotator-save"));

      // Emit to active composer
      fireEvent.click(screen.getByTestId("visual-annotator-emit"));

      await waitFor(() => expect(injectedSpy).toHaveBeenCalledTimes(1));
      const draft = getDraft("tab-agent-1");
      expect(draft).toContain("CheckoutButton (src/components/CheckoutButton.tsx:42)");
      expect(draft).toContain("Increase contrast and add loading spinner");
      // Overlay closes after emitting
      expect(screen.queryByTestId("visual-annotator-overlay")).toBeNull();
    } finally {
      unsub();
    }
  });

  it("keeps a usable minimum width on browser-address-bar and progressively collapses secondary actions into overflow on narrow panels", () => {
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/app")}
        active
        compact
      />,
    );

    const addressBar = screen.getByTestId("browser-address-bar");
    expect(addressBar.className).toContain("min-w-[140px]");
    const form = addressBar.closest("form")!;
    expect(form.className).toContain("@container/browser-toolbar");

    // The address keeps the room: only what is used all the time, or is switched on now, stands beside it.
    expect(screen.getByRole("button", { name: "Forward" }).className).toContain("@max-[460px]/browser-toolbar:hidden");
    expect(screen.getByTestId("browser-notes-button").className).toContain("@max-[460px]/browser-toolbar:hidden");
    for (const id of ["browser-viewport-button", "browser-inspect-button", "browser-console-button"]) expect(screen.queryByTestId(id)).toBeNull();
    for (const name of ["Resume preview", "Copy URL", "Open in browser", "Send screenshot to chat"]) expect(screen.queryByRole("button", { name })).toBeNull();

    // Overflow & developer action menu stays available and exposes collapsed & developer actions.
    const overflow = screen.getByTestId("browser-toolbar-overflow");
    expect(overflow).toBeTruthy();
    fireEvent.pointerDown(overflow, { button: 0, ctrlKey: false, pointerType: "mouse" });
    const menu = screen.getByTestId("browser-toolbar-overflow-menu");
    expect(menu.textContent).toContain("Forward");
    expect(menu.textContent).toContain("Hard reload");
    expect(menu.textContent).toContain("Viewport & zoom");
    expect(menu.textContent).toContain("Inspect elements");
    expect(menu.textContent).toContain("Notes");
    expect(menu.textContent).toContain("Console & network");
    expect(menu.textContent).toContain("Send screenshot to chat");
    expect(menu.textContent).toContain("Full-page screenshot to chat");
    expect(menu.textContent).toContain("Clear site data & reload");
    expect(menu.textContent).toContain("Open DevTools");
    expect(menu.textContent).toContain("Copy URL");
    expect(menu.textContent).toContain("Pause preview");
    expect(menu.textContent).toContain("Open in browser");
  });

  it("normalizes localhost URLs on submit and reverts draft on Escape", () => {
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/app")}
        active
      />,
    );

    const input = screen.getByLabelText("Address") as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "localhost:5173" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("https://example.test/app");

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "localhost:5173" } });
    fireEvent.submit(input.closest("form")!);
    expect(navigateBrowserPage).toHaveBeenCalledWith("page-1", "goto", "http://localhost:5173");
  });

  it("reflects browser_page_state loading bar, Stop button, and disabled-aware Back/Forward", () => {
    browserStoreState.pageState = {
      "page-1": { loading: true, canGoBack: false, canGoForward: false, error: null },
    };
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/app")}
        active
      />,
    );

    expect(screen.getByTestId("browser-loading-bar")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Back" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Forward" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId("browser-stop-button"));
    expect(navigateBrowserPage).toHaveBeenCalledWith("page-1", "stop");
  });

  it("renders Retry on ended screencast and inline Resume on paused overlay (zero dead-end states)", () => {
    browserStoreState.screencast = { "page-1": { state: "ended" } };
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/app")}
        active
      />,
    );

    const retry = screen.getByTestId("browser-retry-button");
    fireEvent.click(retry);
    expect(setScreencast).toHaveBeenCalledWith("page-1", true, expect.objectContaining({ format: "png" }));

    // Pausing reveals an inline Resume button directly inside the overlay.
    fromMore("browser-overflow-pause");
    const resume = screen.getByTestId("browser-resume-button");
    fireEvent.click(resume);
    expect(screen.queryByTestId("browser-resume-button")).toBeNull();
  });

  it("applies viewport presets, rotation, zoom, and stream format switches via the Viewport popover", async () => {
    browserStoreState.screencast = { "page-1": { state: "live" } };
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/app")}
        active
      />,
    );

    fromMore("browser-overflow-viewport");
    fireEvent.click(screen.getByTestId("browser-viewport-mobile"));

    await waitFor(() =>
      expect(sendPageInput).toHaveBeenCalledWith(
        "page-1",
        expect.arrayContaining([
          expect.objectContaining({
            method: "Emulation.setDeviceMetricsOverride",
            params: expect.objectContaining({ width: 390, height: 844, mobile: true }),
          }),
          expect.objectContaining({
            method: "Emulation.setTouchEmulationEnabled",
            params: { enabled: true },
          }),
        ]),
      ),
    );

    fireEvent.click(screen.getByTestId("browser-viewport-rotate"));
    await waitFor(() =>
      expect(sendPageInput).toHaveBeenCalledWith(
        "page-1",
        expect.arrayContaining([
          expect.objectContaining({
            method: "Emulation.setDeviceMetricsOverride",
            params: expect.objectContaining({ width: 844, height: 390, mobile: true }),
          }),
        ]),
      ),
    );

    fireEvent.click(screen.getByTestId("browser-format-jpeg"));
    await waitFor(() =>
      expect(setScreencast).toHaveBeenCalledWith(
        "page-1",
        true,
        expect.objectContaining({ format: "jpeg", quality: 94 }),
      ),
    );
  });

  it("emulates theme (prefers-color-scheme) and network throttling from the Viewport popover", async () => {
    browserStoreState.screencast = { "page-1": { state: "live" } };
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/app")}
        active
      />,
    );

    fromMore("browser-overflow-viewport");
    fireEvent.click(screen.getByTestId("browser-emulate-theme-dark"));

    await waitFor(() =>
      expect(sendPageInput).toHaveBeenCalledWith("page-1", [
        {
          method: "Emulation.setEmulatedMedia",
          params: { features: [{ name: "prefers-color-scheme", value: "dark" }] },
        },
      ]),
    );

    fireEvent.click(screen.getByTestId("browser-emulate-network-slow3g"));
    await waitFor(() =>
      expect(sendPageInput).toHaveBeenCalledWith("page-1", [
        expect.objectContaining({
          method: "Network.emulateNetworkConditions",
          params: expect.objectContaining({ offline: false, latency: 400 }),
        }),
      ]),
    );
  });

  it("shows live console badge, toggles collapsible Console & Network drawer, filters, clears, and sends errors to chat", async () => {
    const injectedSpy = vi.fn();
    const unsub = onDraftInjected("tab-agent-1", injectedSpy);

    browserStoreState.consoleEntries = {
      "page-1": [
        {
          pageId: "page-1",
          kind: "console",
          level: "error",
          text: "Uncaught ReferenceError: foo is not defined",
          url: "https://example.test/app.js",
          line: 18,
          timestamp: 1700000000000,
        },
        {
          pageId: "page-1",
          kind: "network",
          level: "error",
          text: "Not Found",
          method: "GET",
          status: 404,
          url: "https://example.test/api/items",
          timestamp: 1700000001000,
        },
        {
          pageId: "page-1",
          kind: "console",
          level: "info",
          text: "App mounted",
          timestamp: 1700000002000,
        },
      ],
    };

    try {
      render(
        <BrowserView
          session={{ id: "sess-browser" }}
          page={makePage("https://example.test/app")}
          active
        />,
      );

      // Badge displays error count (2 errors).
      expect(screen.getByTestId("browser-console-badge").textContent).toBe("2");

      // Open drawer
      fireEvent.click(screen.getByTestId("browser-console-button"));
      expect(screen.getByTestId("browser-console-drawer")).toBeTruthy();
      expect(screen.getAllByTestId("browser-console-entry")).toHaveLength(3);

      // Filter by Errors
      fireEvent.click(screen.getByTestId("browser-console-filter-errors"));
      expect(screen.getAllByTestId("browser-console-entry")).toHaveLength(2);

      // Filter by Network
      fireEvent.click(screen.getByTestId("browser-console-filter-network"));
      expect(screen.getAllByTestId("browser-console-entry")).toHaveLength(1);
      expect(screen.getByTestId("browser-console-list").textContent).toContain("GET 404");

      // Send errors to chat
      fireEvent.click(screen.getByTestId("browser-console-filter-all"));
      fireEvent.click(screen.getByTestId("browser-console-send-chat"));
      await waitFor(() => expect(injectedSpy).toHaveBeenCalledTimes(1));
      const draft = getDraft("tab-agent-1");
      expect(draft).toContain("Browser console & network issues from https://example.test/app:");
      expect(draft).toContain("Uncaught ReferenceError: foo is not defined");
      expect(draft).toContain("GET https://example.test/api/items (404)");
      expect(draft).not.toContain("App mounted");

      // Clear button
      fireEvent.click(screen.getByTestId("browser-console-clear"));
      expect(clearBrowserConsole).toHaveBeenCalledWith("page-1");

      // Close drawer
      fireEvent.click(screen.getByTestId("browser-console-close"));
      expect(screen.queryByTestId("browser-console-drawer")).toBeNull();
    } finally {
      unsub();
    }
  });

  it("triggers Full-page screenshot, Clear site data & reload, and Open DevTools from the overflow menu", async () => {
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/app")}
        active
      />,
    );

    const openMenu = () => {
      fireEvent.pointerDown(screen.getByTestId("browser-toolbar-overflow"), {
        button: 0,
        ctrlKey: false,
        pointerType: "mouse",
      });
    };

    // 1. Full-page screenshot to chat
    openMenu();
    fireEvent.click(screen.getByTestId("browser-action-full-screenshot"));
    await waitFor(() => expect(captureFullPageScreenshot).toHaveBeenCalledWith("page-1"));
    await waitFor(() => expect(getDraft("tab-agent-1")).toContain("Browser screenshot of https://example.test/app"));

    // 2. Clear site data & reload
    openMenu();
    fireEvent.click(screen.getByTestId("browser-action-clear-site-data"));
    await waitFor(() => expect(clearBrowserSiteData).toHaveBeenCalledWith("page-1"));
    await waitFor(() => expect(navigateBrowserPage).toHaveBeenCalledWith("page-1", "hardReload"));

    // 3. Open DevTools
    openMenu();
    fireEvent.click(screen.getByTestId("browser-action-open-devtools"));
    await waitFor(() => expect(getBrowserDevtoolsUrl).toHaveBeenCalledWith("page-1"));
    await waitFor(() =>
      expect(openExternalWebUrl).toHaveBeenCalledWith(
        "http://127.0.0.1:9222/devtools/inspector.html?ws=127.0.0.1:9222/devtools/page/1",
        { allowHttp: true },
      ),
    );
  });

  it("renders zoomed 150% preview with max-w-none + mx-auto and scrollable surface without left-clip justify-center", () => {
    mockLastFrame.value = { data: "iVBORw0KGgo=", format: "png", width: 600, height: 400 };
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/zoom")}
        active
      />,
    );

    fromMore("browser-overflow-viewport");
    fireEvent.click(screen.getByTestId("browser-zoom-150"));

    const surface = screen.getByTestId("browser-surface");
    const img = surface.querySelector("img");
    expect(surface.className).toContain("overflow-auto");
    expect(surface.className).not.toContain("justify-center");
    expect(img?.getAttribute("decoding")).toBe("async");
    expect(img?.className).toContain("max-w-none");
    expect(img?.className).toContain("mx-auto");
    mockLastFrame.value = null;
  });

  it("suppresses Starting preview overlay while reconnecting when a cached frame is already displayed", () => {
    mockLastFrame.value = { data: "iVBORw0KGgo=", format: "png", width: 600, height: 400 };
    browserStoreState.screencast = { "page-1": { state: "starting" } };
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/cached")}
        active
      />,
    );
    expect(screen.queryByText("Starting preview…")).toBeNull();
    mockLastFrame.value = null;
  });

  it("syncs Ctrl/Cmd+C, Ctrl/Cmd+X, and Ctrl/Cmd+V with the OS clipboard and browser CDP helpers", async () => {
    mockLastFrame.value = { data: "iVBORw0KGgo=", format: "png", width: 800, height: 600 };
    browserStoreState.screencast = { "page-1": { state: "live" } };
    const writeText = vi.fn(async () => undefined);
    const readText = vi.fn(async () => "line1\r\nline2 🚀");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText, readText },
    });

    copyBrowserSelection.mockClear();
    pasteBrowserText.mockClear();

    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/clipboard")}
        active
      />,
    );

    const surface = screen.getByTestId("browser-surface");
    fireEvent.keyDown(surface, { key: "c", ctrlKey: true });
    await waitFor(() => expect(copyBrowserSelection).toHaveBeenCalledWith("page-1", false));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Selected page text"));

    fireEvent.keyDown(surface, { key: "x", ctrlKey: true });
    await waitFor(() => expect(copyBrowserSelection).toHaveBeenCalledWith("page-1", true));

    fireEvent.keyDown(surface, { key: "v", ctrlKey: true });
    await waitFor(() => expect(readText).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(pasteBrowserText).toHaveBeenCalledWith("page-1", "line1\nline2 🚀"));
    mockLastFrame.value = null;
  });

  it("mounts VisualAnnotatorOverlay and BrowserAnnotationOverlay as siblings of the scrollable surface", () => {
    mockLastFrame.value = { data: "iVBORw0KGgo=", format: "png", width: 800, height: 600 };
    browserStoreState.screencast = { "page-1": { state: "live" } };
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/zoom-overlay")}
        active
      />,
    );

    fromMore("browser-overflow-inspect");
    const surface = screen.getByTestId("browser-surface");
    const inspectOverlay = screen.getByTestId("visual-annotator-overlay");
    expect(surface.contains(inspectOverlay)).toBe(false);
    expect(screen.getByTestId("browser-viewport-frame").contains(inspectOverlay)).toBe(true);

    fireEvent.click(screen.getByTestId("browser-notes-button"));
    const notesOverlay = screen.getByTestId("browser-annotation-overlay");
    expect(surface.contains(notesOverlay)).toBe(false);
    expect(screen.getByTestId("browser-viewport-frame").contains(notesOverlay)).toBe(true);
    mockLastFrame.value = null;
  });

  it("anchors Viewport popover to the overflow anchor when opened from overflow and exposes compact profile pill", () => {
    const onOpenImport = vi.fn();
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/narrow")}
        active
        compact
        onOpenImport={onOpenImport}
      />,
    );

    // Compact mode still shows profile pill, opens profile switcher popover, and triggers import callback
    fireEvent.click(screen.getByTestId("browser-profile-pill"));
    expect(screen.getByTestId("browser-profile-popover")).toBeTruthy();
    fireEvent.click(screen.getByTestId("browser-profile-import"));
    expect(onOpenImport).toHaveBeenCalledTimes(1);

    // Opening Viewport & zoom from overflow menu anchors cleanly to overflow
    fireEvent.pointerDown(screen.getByTestId("browser-toolbar-overflow"), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(screen.getByTestId("browser-overflow-viewport"));
    expect(screen.getByTestId("browser-viewport-overflow-anchor")).toBeTruthy();
    expect(screen.getByTestId("browser-viewport-popover")).toBeTruthy();
  });

  it("supports per-entry copy, long stack trace expand, and Export JSON/HAR menu in Console drawer", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    browserStoreState.consoleEntries = {
      "page-1": [
        {
          pageId: "page-1",
          kind: "exception",
          level: "error",
          text: "Error: Boom\n  at a.ts:1\n  at b.ts:2\n  at c.ts:3\n  at d.ts:4",
          url: "https://example.test/a.ts",
          line: 1,
          timestamp: 1700000000000,
        },
        {
          pageId: "page-1",
          kind: "network",
          level: "error",
          text: "Server Error",
          method: "POST",
          status: 500,
          url: "https://example.test/api/submit",
          timestamp: 1700000001000,
        },
      ],
    };

    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/console")}
        active
      />,
    );

    fromMore("browser-overflow-console");

    // Long stack trace has Show more / Show less toggle
    const expandBtn = screen.getByTestId("browser-console-expand-entry");
    expect(expandBtn.textContent).toContain("Show more");
    fireEvent.click(expandBtn);
    expect(expandBtn.textContent).toContain("Show less");

    // Per-entry copy
    const copyButtons = screen.getAllByTestId("browser-console-copy-entry");
    fireEvent.click(copyButtons[1]);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "[NETWORK ERROR] POST https://example.test/api/submit (500) — Server Error",
      ),
    );

    // Export dropdown opens and offers Copy debug bundle, Export JSON, Export HAR
    fireEvent.pointerDown(screen.getByTestId("browser-console-export"), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    expect(screen.getByTestId("browser-console-export-json")).toBeTruthy();
    expect(screen.getByTestId("browser-console-export-har")).toBeTruthy();
    fireEvent.click(screen.getByTestId("browser-console-copy-bundle"));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining("Browser console & network issues from https://example.test/console:"),
      ),
    );
  });

  it("supports in-page Find bar via Cmd/Ctrl+F, Enter/Shift+Enter, Aa, Escape, and page switch cleanup", async () => {
    findInBrowserPage.mockResolvedValue({ total: 3, current: 1 });
    const { rerender } = render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/find")}
        active
      />,
    );

    const surface = screen.getByTestId("browser-surface");
    fireEvent.keyDown(surface, { key: "f", ctrlKey: true });

    const findBar = await screen.findByTestId("browser-find-bar");
    expect(surface.contains(findBar)).toBe(false);
    expect(screen.getByTestId("browser-viewport-frame").contains(findBar)).toBe(true);

    const input = screen.getByTestId("browser-find-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "hello" } });
    await waitFor(() =>
      expect(findInBrowserPage).toHaveBeenCalledWith("page-1", "hello", {
        forward: true,
        findNext: false,
        matchCase: false,
      }),
    );
    expect(await screen.findByTestId("browser-find-count").then((el) => el.textContent)).toBe("1 / 3");

    // Enter -> next match
    findInBrowserPage.mockResolvedValueOnce({ total: 3, current: 2 });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(findInBrowserPage).toHaveBeenCalledWith("page-1", "hello", {
        forward: true,
        findNext: true,
        matchCase: false,
      }),
    );

    // Shift+Enter -> previous match
    findInBrowserPage.mockResolvedValueOnce({ total: 3, current: 1 });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    await waitFor(() =>
      expect(findInBrowserPage).toHaveBeenCalledWith("page-1", "hello", {
        forward: false,
        findNext: true,
        matchCase: false,
      }),
    );

    // Toggle Aa (matchCase)
    const matchCaseBtn = screen.getByTestId("browser-find-match-case");
    expect(matchCaseBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(matchCaseBtn);
    expect(matchCaseBtn.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() =>
      expect(findInBrowserPage).toHaveBeenCalledWith("page-1", "hello", {
        forward: true,
        findNext: false,
        matchCase: true,
      }),
    );

    // Escape closes and clears highlights
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("browser-find-bar")).toBeNull();
    expect(clearBrowserFind).toHaveBeenCalledWith("page-1");

    // Re-open and switch page.id -> clears find highlights and closes bar
    clearBrowserFind.mockClear();
    fireEvent.keyDown(surface, { key: "f", ctrlKey: true });
    const input2 = await screen.findByTestId("browser-find-input");
    fireEvent.change(input2, { target: { value: "world" } });
    rerender(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={{ ...makePage("https://example.test/other"), id: "page-2" }}
        active
      />,
    );
    expect(screen.queryByTestId("browser-find-bar")).toBeNull();
    expect(clearBrowserFind).toHaveBeenCalledWith("page-1");
  });

  it("steps zoom on Ctrl+Wheel without forwarding wheel events to CDP", () => {
    mockLastFrame.value = { data: "AAAA", format: "png", width: 1200, height: 800 };
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/zoom")}
        active
      />,
    );

    const surface = screen.getByTestId("browser-surface");
    const wheelEvent = new WheelEvent("wheel", { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true });
    surface.dispatchEvent(wheelEvent);

    expect(wheelEvent.defaultPrevented).toBe(true);
    expect(sendPageInput).not.toHaveBeenCalled();

    // Open viewport popover to verify zoom stepped from "fit" (1) to 125%
    fromMore("browser-overflow-viewport");
    expect(screen.getByTestId("browser-zoom-125").getAttribute("aria-pressed")).toBe("true");
    mockLastFrame.value = null;
  });

  it("switches to an existing profile or opens a new named profile from the Profile Switcher popover", async () => {
    listBrowserProfiles.mockResolvedValueOnce(["default", "work"]);
    browserStoreState.pages = [
      { ...makePage("https://example.test/p"), id: "page-other", profileId: "staging" },
    ];

    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/profile")}
        active
        compact
      />,
    );

    fireEvent.click(screen.getByTestId("browser-profile-pill"));
    expect(await screen.findByTestId("browser-profile-option-work")).toBeTruthy();
    expect(screen.getByTestId("browser-profile-option-staging")).toBeTruthy();

    fireEvent.click(screen.getByTestId("browser-profile-option-work"));
    await waitFor(() =>
      expect(openBrowserPage).toHaveBeenCalledWith("/repo", "https://example.test/profile", {
        showInPanel: true,
        profile: "work",
      }),
    );

    // A new name is made into a profile first, and the page opens in the profile that was made.
    fireEvent.click(screen.getByTestId("browser-profile-pill"));
    const newInput = await screen.findByTestId("browser-new-profile-input");
    fireEvent.change(newInput, { target: { value: " QA Profile " } });
    fireEvent.click(screen.getByTestId("browser-new-profile-submit"));
    await waitFor(() =>
      expect(openBrowserPage).toHaveBeenCalledWith("/repo", "https://example.test/profile", {
        showInPanel: true,
        profile: "qa-profile",
      }),
    );
    expect(createProfile).toHaveBeenCalledExactlyOnceWith("QA Profile");
    expect(createProfile.mock.invocationCallOrder[0]).toBeLessThan(openBrowserPage.mock.invocationCallOrder.at(-1)!);
  });

  it("opens a profile that is there already instead of making it again", async () => {
    listBrowserProfiles.mockResolvedValueOnce(["default", "work"]);
    render(<BrowserView session={{ id: "sess-browser" }} page={makePage("https://example.test/profile")} active compact />);
    fireEvent.click(screen.getByTestId("browser-profile-pill"));
    await screen.findByTestId("browser-profile-option-work");
    fireEvent.change(screen.getByTestId("browser-new-profile-input"), { target: { value: "Work" } });
    fireEvent.click(screen.getByTestId("browser-new-profile-submit"));
    await waitFor(() => expect(openBrowserPage).toHaveBeenCalledWith("/repo", "https://example.test/profile", { showInPanel: true, profile: "work" }));
    expect(createProfile).not.toHaveBeenCalled();
  });

  it("says in words why a profile was not made, and keeps the name that was typed", async () => {
    createProfile.mockRejectedValueOnce("invalid_arguments: A browser profile qa-profile already exists.");
    render(<BrowserView session={{ id: "sess-browser" }} page={makePage("https://example.test/profile")} active compact />);
    fireEvent.click(screen.getByTestId("browser-profile-pill"));
    const field = await screen.findByTestId<HTMLInputElement>("browser-new-profile-input");
    fireEvent.change(field, { target: { value: "qa profile" } });
    fireEvent.click(screen.getByTestId("browser-new-profile-submit"));
    const said = await screen.findByTestId("browser-new-profile-error");
    expect(said.textContent).toBe("A browser profile qa-profile already exists.");
    expect(field.value).toBe("qa profile");
    expect(openBrowserPage).not.toHaveBeenCalled();
  });

  it("shows a page's error without the code in front of it", async () => {
    browserStoreState.pageState = { "page-1": { loading: false, canGoBack: false, canGoForward: false, error: "browser_error: The page did not answer." } };
    render(<BrowserView session={{ id: "sess-browser" }} page={makePage("https://example.test/app")} active compact />);
    expect(screen.getByRole("alert").textContent).toBe("The page did not answer.");
  });

  it("dispatches CPU throttling presets (1x, 4x, 6x) from the Viewport popover", async () => {
    browserStoreState.screencast = { "page-1": { state: "live" } };
    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/app")}
        active
      />,
    );

    fromMore("browser-overflow-viewport");
    fireEvent.click(screen.getByTestId("browser-emulate-cpu-4"));

    await waitFor(() =>
      expect(sendPageInput).toHaveBeenCalledWith("page-1", [
        { method: "Emulation.setCPUThrottlingRate", params: { rate: 4 } },
      ]),
    );

    fireEvent.click(screen.getByTestId("browser-emulate-cpu-6"));
    await waitFor(() =>
      expect(sendPageInput).toHaveBeenCalledWith("page-1", [
        { method: "Emulation.setCPUThrottlingRate", params: { rate: 6 } },
      ]),
    );
  });

  it("renders Network Waterfall, resource-type filters, expandable headers, and Inspector tab in BrowserConsoleDrawer", async () => {
    browserStoreState.consoleEntries = {
      "page-1": [
        {
          pageId: "page-1",
          kind: "network",
          level: "info",
          text: "https://example.test/api/data",
          url: "https://example.test/api/data",
          method: "POST",
          status: 200,
          resourceType: "Fetch",
          startOffsetMs: 10,
          durationMs: 120,
          requestHeaders: { "content-type": "application/json" },
          responseHeaders: { "x-cache": "HIT" },
          timestamp: 1700000000000,
        },
        {
          pageId: "page-1",
          kind: "network",
          level: "info",
          text: "https://example.test/app.js",
          url: "https://example.test/app.js",
          method: "GET",
          status: 200,
          resourceType: "Script",
          startOffsetMs: 30,
          durationMs: 50,
          timestamp: 1700000000050,
        },
      ],
    };

    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/app")}
        active
      />,
    );

    fromMore("browser-overflow-console");
    fireEvent.click(screen.getByTestId("browser-console-filter-network"));

    expect(screen.getByTestId("browser-network-type-filters")).toBeTruthy();
    expect(screen.getAllByTestId("browser-network-waterfall-bar").length).toBe(2);

    // Filter to Fetch/XHR only
    fireEvent.click(screen.getByTestId("browser-network-filter-xhr"));
    expect(screen.getAllByTestId("browser-console-entry").length).toBe(1);

    // Click row to expand request/response headers
    fireEvent.click(screen.getByTestId("browser-console-status-badge"));
    const details = screen.getByTestId("browser-network-details");
    expect(details.textContent).toContain("application/json");
    expect(details.textContent).toContain("HIT");

    // Switch to Inspector tab
    fireEvent.click(screen.getByTestId("browser-console-filter-inspector"));
    const panel = await screen.findByTestId("browser-inspector-panel");
    await waitFor(() => expect(inspectBrowserSnapshot).toHaveBeenCalledWith("page-1"));
    expect(panel.textContent).toContain("Example App");
    expect(panel.textContent).toContain("theme");
    expect(panel.textContent).toContain("description");

    // Refresh button re-invokes inspectBrowserSnapshot
    fireEvent.click(screen.getByTestId("browser-inspector-refresh"));
    await waitFor(() => expect(inspectBrowserSnapshot).toHaveBeenCalledTimes(2));
  });

  it("copies DevTools URL to clipboard and shows a hint when openExternalWebUrl fails", async () => {
    openExternalWebUrl.mockRejectedValueOnce(new Error("blocked"));
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    render(
      <BrowserView
        session={{ id: "sess-browser" }}
        page={makePage("https://example.test/app")}
        active
      />,
    );

    fireEvent.pointerDown(screen.getByTestId("browser-toolbar-overflow"), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(screen.getByTestId("browser-action-open-devtools"));

    await waitFor(() => expect(writeText).toHaveBeenCalled());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("URL copied to clipboard");
  });

  it("resolves live screencast React-Fiber component, source file:line, owner stack, and ARIA via defaultScreencastInspect and injects into composer", async () => {
    const injectedSpy = vi.fn();
    const unsub = onDraftInjected("tab-agent-1", injectedSpy);

    mockLastFrame.value = { data: "iVBORw0KGgo=", format: "png", width: 800, height: 600 };
    browserStoreState.screencast["page-1"] = { state: "live" };

    inspectElementAtPagePoint.mockResolvedValueOnce({
      componentName: "CheckoutButton",
      source: {
        fileName: "src/components/CheckoutButton.tsx",
        lineNumber: 42,
        columnNumber: 8,
      },
      ownerStack: [
        { name: "CheckoutButton", source: { fileName: "src/components/CheckoutButton.tsx", lineNumber: 42 } },
        { name: "CheckoutPage", source: { fileName: "src/pages/CheckoutPage.tsx", lineNumber: 19 } },
        { name: "App", source: { fileName: "src/App.tsx", lineNumber: 7 } },
      ],
      tagName: "button",
      selector: '[data-testid="checkout-cta"]',
      ariaRole: "button",
      ariaName: "Pay now",
      textPreview: "Pay now",
      rect: { x: 100, y: 120, width: 160, height: 44 },
    });

    try {
      const { container } = render(
        <BrowserView
          session={{ id: "sess-browser" }}
          page={makePage("https://example.test/checkout")}
          active
        />,
      );

      // Give the screencast frame container real dimensions (400x300 = 0.5x scale of 800x600 page)
      const frameImg = container.querySelector("img");
      const frameBox = frameImg?.parentElement as HTMLElement;
      expect(frameBox).toBeTruthy();
      vi.spyOn(frameBox, "getBoundingClientRect").mockReturnValue({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 400,
        bottom: 300,
        width: 400,
        height: 300,
        toJSON: () => ({}),
      });

      // Enable Inspect mode on the live screencast (using defaultScreencastInspect, no custom inspectPoint prop)
      fromMore("browser-overflow-inspect");
      expect(screen.getByTestId("visual-annotator-overlay")).toBeTruthy();

      // Click at (100, 75) in 400x300 client box -> maps to (200, 150) in 800x600 page CSS pixels
      fireEvent.click(screen.getByTestId("visual-annotator-stage"), { clientX: 100, clientY: 75 });

      await waitFor(() =>
        expect(inspectElementAtPagePoint).toHaveBeenCalledWith("page-1", 200, 150, {
          stripPathPrefix: "/repo",
        }),
      );

      const heading = await screen.findByTestId("visual-annotator-editor-heading");
      expect(heading.textContent).toBe("CheckoutButton (src/components/CheckoutButton.tsx:42)");
      expect(screen.getByTestId("visual-annotator-owner-stack").textContent).toBe(
        "App > CheckoutPage > CheckoutButton",
      );
      expect(screen.getByTestId("visual-annotator-editor").textContent).toContain('button "Pay now"');

      // Add annotation note and emit to chat composer
      const noteInput = screen.getByTestId("visual-annotator-note-input");
      fireEvent.change(noteInput, { target: { value: "Add disabled state while submitting" } });
      fireEvent.click(screen.getByTestId("visual-annotator-save"));
      fireEvent.click(screen.getByTestId("visual-annotator-emit"));

      await waitFor(() => expect(injectedSpy).toHaveBeenCalledTimes(1));
      const draft = getDraft("tab-agent-1");
      expect(draft).toContain("CheckoutButton (src/components/CheckoutButton.tsx:42)");
      expect(draft).toContain('aria: button "Pay now"');
      expect(draft).toContain("owners: App > CheckoutPage > CheckoutButton");
      expect(draft).toContain("Note: Add disabled state while submitting");
      expect(elementInfoAtPagePoint).not.toHaveBeenCalled();
    } finally {
      unsub();
    }
  });

  it("falls back gracefully to elementInfoAtPagePoint when React-Fiber inspection returns null", async () => {
    const injectedSpy = vi.fn();
    const unsub = onDraftInjected("tab-agent-1", injectedSpy);

    mockLastFrame.value = { data: "iVBORw0KGgo=", format: "png", width: 800, height: 600 };
    browserStoreState.screencast["page-1"] = { state: "live" };
    inspectElementAtPagePoint.mockResolvedValueOnce(null);

    try {
      const { container } = render(
        <BrowserView
          session={{ id: "sess-browser" }}
          page={makePage("https://plain-html.test/")}
          active
        />,
      );

      const frameBox = container.querySelector("img")?.parentElement as HTMLElement;
      vi.spyOn(frameBox, "getBoundingClientRect").mockReturnValue({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 800,
        bottom: 600,
        width: 800,
        height: 600,
        toJSON: () => ({}),
      });

      fromMore("browser-overflow-inspect");
      fireEvent.click(screen.getByTestId("visual-annotator-stage"), { clientX: 50, clientY: 40 });

      await waitFor(() => expect(elementInfoAtPagePoint).toHaveBeenCalledWith("page-1", 50, 40, false));
      const heading = await screen.findByTestId("visual-annotator-editor-heading");
      expect(heading.textContent).toBe("button.primary");

      fireEvent.change(screen.getByTestId("visual-annotator-note-input"), {
        target: { value: "Increase horizontal padding" },
      });
      fireEvent.click(screen.getByTestId("visual-annotator-save"));
      fireEvent.click(screen.getByTestId("visual-annotator-emit"));

      await waitFor(() => expect(injectedSpy).toHaveBeenCalledTimes(1));
      const draft = getDraft("tab-agent-1");
      expect(draft).toContain("button.primary");
      expect(draft).toContain("Note: Increase horizontal padding");
    } finally {
      unsub();
    }
  });
});
