import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserPage } from "@/lib/api";
import type { ElementAnnotationTarget } from "@/lib/reactFiberAnnotator";

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
}));

const watchScreencast = vi.fn(() => () => {});
vi.mock("@/lib/browser", () => ({
  useBrowser: () => ({ loaded: true, pages: [], screencast: {} }),
  watchScreencast: (...args: unknown[]) => watchScreencast(...(args as [])),
  subscribeFrames: () => () => {},
  sendPageInput: vi.fn(async () => undefined),
  navigateBrowserPage: vi.fn(async () => undefined),
  setScreencast: vi.fn(async () => undefined),
  lastFrame: () => null,
  elementAtPagePoint: vi.fn(async () => "button.primary"),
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
  watchScreencast.mockClear();
  clearDrafts(() => true);
});

afterEach(() => {
  cleanup();
  clearDrafts(() => true);
});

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
    expect(screen.getByTestId("browser-address-bar").className).toContain("rounded-full");
    expect(screen.getByTestId("browser-address-bar").className).toContain("shadow-hairline");
    expect(screen.getByTestId("browser-inspect-button").className).toContain("rounded-full");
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
      fireEvent.click(screen.getByTestId("browser-inspect-button"));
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

  it("keeps a usable minimum width on browser-address-bar and collapses secondary toolbar actions into overflow on narrow panels", () => {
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

    // Secondary buttons hide below 420px so the address bar never collapses at 300px Right Panel width.
    expect(screen.getByRole("button", { name: "Forward" }).className).toContain("@max-[420px]/browser-toolbar:hidden");
    expect(screen.getByTestId("browser-inspect-button").className).toContain("@max-[420px]/browser-toolbar:hidden");
    expect(screen.getByTestId("browser-notes-button").className).toContain("@max-[420px]/browser-toolbar:hidden");
    expect(screen.getByRole("button", { name: "Pause preview" }).className).toContain("@max-[420px]/browser-toolbar:hidden");
    expect(screen.getByRole("button", { name: "Open in browser" }).className).toContain("@max-[420px]/browser-toolbar:hidden");

    // Overflow trigger reveals below 420px and exposes collapsed actions.
    const overflow = screen.getByTestId("browser-toolbar-overflow");
    expect(overflow.className).toContain("@max-[420px]/browser-toolbar:inline-flex");
    fireEvent.pointerDown(overflow, { button: 0, ctrlKey: false, pointerType: "mouse" });
    const menu = screen.getByTestId("browser-toolbar-overflow-menu");
    expect(menu.textContent).toContain("Forward");
    expect(menu.textContent).toContain("Inspect elements");
    expect(menu.textContent).toContain("Notes");
    expect(menu.textContent).toContain("Pause preview");
    expect(menu.textContent).toContain("Open in browser");
  });
});
