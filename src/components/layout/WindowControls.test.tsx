import { act, cleanup, fireEvent, render as renderBare, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The window's own buttons where the app draws its title bar (Windows, Linux): only the strip at the top right shows
// them, they call the window, and macOS keeps its traffic lights.
const mocks = vi.hoisted(() => ({
  minimize: vi.fn(async () => undefined),
  toggleMaximize: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  isMaximized: vi.fn(async () => false),
  hide: vi.fn(async () => undefined),
  floating: false,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ minimize: mocks.minimize, toggleMaximize: mocks.toggleMaximize, close: mocks.close, isMaximized: mocks.isMaximized, onResized: async () => () => undefined }),
}));
vi.mock("@/lib/api", () => ({ floatingWindow: { hide: mocks.hide } }));
vi.mock("@/lib/appWindow", () => ({ inAppWindow: () => true, isFloatingWindow: () => mocks.floating }));

const { WindowControls } = await import("./WindowControls");
const { TooltipProvider } = await import("@/components/ui/tooltip");
// The app draws every strip inside one tooltip provider.
const render = (ui: React.ReactElement) => renderBare(ui, { wrapper: TooltipProvider });

/** A top strip at `right` px of a 1000 px wide window. */
function strip(right: number, top = 0) {
  const view = render(<header style={{ paddingRight: "8px" }}><WindowControls mac={false} /></header>);
  const header = view.container.querySelector("header")!;
  header.getBoundingClientRect = () => ({ top, right, width: right, left: 0, bottom: 40, height: 40, x: 0, y: top, toJSON: () => ({}) });
  return view;
}

/**
 * A top strip inside the main area's inset card: the card sits `gap` px in from the window's edges (the frame's
 * `--card-gap`), so its top right corner is not the window's. `gap: null` leaves the frame without the property.
 */
function sheetStrip(right: number, top: number, gap: string | null = "8px") {
  const view = render(
    <div data-inset-sheet-frame style={gap ? ({ "--card-gap": gap } as React.CSSProperties) : undefined}>
      <div data-inset-sheet>
        <header style={{ paddingRight: "8px" }}><WindowControls mac={false} /></header>
      </div>
    </div>,
  );
  const header = view.container.querySelector("header")!;
  header.getBoundingClientRect = () => ({ top, right, width: right, left: 0, bottom: top + 40, height: 40, x: 0, y: top, toJSON: () => ({}) });
  return view;
}

beforeEach(() => {
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 1000 });
  mocks.floating = false;
  vi.clearAllMocks();
});
afterEach(cleanup);

describe("WindowControls", () => {
  it("shows Minimize, Maximize and Close in the strip at the window's top right, and they work the window", async () => {
    const view = strip(1000);
    // The strip is measured when it mounts; a resize measures it again.
    await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
    expect(view.getByTestId("window-controls").style.marginRight).toBe("-8px");
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(mocks.minimize).toHaveBeenCalledOnce();
    expect(mocks.toggleMaximize).toHaveBeenCalledOnce();
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it("shows nothing in a strip that does not reach the top right corner, and takes no room in it", async () => {
    strip(640);
    await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    expect(screen.getByTestId("window-controls").className).toContain("hidden");
  });

  it("gives the floating panel Close only, which hides it", async () => {
    mocks.floating = true;
    strip(1000);
    await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
    expect(screen.queryByRole("button", { name: "Minimize" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(mocks.hide).toHaveBeenCalledOnce();
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it("shows the controls in the strip at the top right of the inset card, inside its rounded corner", async () => {
    const view = sheetStrip(992, 8);
    await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
    const controls = view.getByTestId("window-controls");
    expect(controls.dataset.corner).toBe("true");
    // The buttons stay inside the card's padding rather than being pulled to its rounded edge.
    expect(controls.style.marginRight).toBe("");
    expect(screen.getByRole("button", { name: "Minimize" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Maximize" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it("reads the card's gap from the frame, and falls back to 8px when the frame has none", async () => {
    sheetStrip(988, 12, "12px");
    await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
    cleanup();
    sheetStrip(992, 8, null);
    await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });

  it("shows nothing in an inset card's strip that is not at the card's top right", async () => {
    // Left of a right panel: the panel's own strip has the corner.
    sheetStrip(640, 8);
    await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    cleanup();
    // Lower down the card, under the header.
    sheetStrip(992, 48);
    await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("does not stretch the window corner's tolerance outside an inset card", async () => {
    strip(992, 8);
    await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  it("still shows them when zen mode drops the card's gap and the strip meets the window corner", async () => {
    const view = sheetStrip(1000, 0);
    await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
    expect(view.getByTestId("window-controls").dataset.corner).toBe("true");
    expect(screen.getByRole("button", { name: "Minimize" })).toBeTruthy();
  });

  it("draws compact rounded buttons after a divider, Close turning to the destructive colour on hover", async () => {
    const view = sheetStrip(992, 8);
    await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
    const controls = view.getByTestId("window-controls");
    const divider = controls.firstElementChild as HTMLElement;
    expect(divider.getAttribute("aria-hidden")).toBe("true");
    expect(divider.className).toContain("bg-hairline");
    const close = screen.getByRole("button", { name: "Close" });
    expect(close.className).toContain("hover:bg-destructive");
    expect(close.className).toContain("hover:text-destructive-foreground");
    expect(close.className).not.toMatch(/#[0-9a-f]{3,6}/i);
    for (const name of ["Minimize", "Maximize", "Close"]) {
      const button = screen.getByRole("button", { name });
      expect(button.className).toContain("h-7");
      expect(button.className).toContain("rounded-md");
      expect(button.className).toContain("focus-visible:ring-2");
    }
    expect(screen.getByRole("button", { name: "Minimize" }).className).toContain("hover:bg-surface-hover");
  });

  it("names each button in the app's tooltip, never the system's, with the header buttons' radius", async () => {
    const view = sheetStrip(992, 8);
    await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
    view.getByTestId("window-controls");
    for (const name of ["Minimize", "Maximize", "Close"]) {
      const button = screen.getByRole("button", { name });
      expect(button.hasAttribute("title")).toBe(false);
      expect(button.className).toContain("rounded-md");
    }
    fireEvent.focus(screen.getByRole("button", { name: "Minimize" }));
    expect((await screen.findByRole("tooltip")).textContent).toContain("Minimize");
  });

  /**
   * The right panel's header as the app draws it: a drag-region strip (padded) whose controls sit in a button group at
   * its end, so the group itself stops short of the strip's right edge by the strip's padding. `inFrame` puts the panel
   * inside the main area's inset frame; otherwise it is its own card beside it.
   */
  function panelStrip(right: number, top: number, inFrame: boolean) {
    const panel = (
      <aside data-right-panel="">
        <div data-tauri-drag-region="deep" data-testid="panel-strip" style={{ paddingRight: "6px" }}>
          <div data-testid="panel-group">
            <button type="button">Close panel</button>
            <WindowControls mac={false} />
          </div>
        </div>
      </aside>
    );
    const view = render(inFrame ? <div data-inset-sheet-frame style={{ "--card-gap": "8px" } as React.CSSProperties}><div data-inset-sheet>{panel}</div></div> : panel);
    const rect = (r: number) => () => ({ top, right: r, width: 360, left: r - 360, bottom: top + 40, height: 40, x: r - 360, y: top, toJSON: () => ({}) });
    view.getByTestId("panel-strip").getBoundingClientRect = rect(right);
    view.getByTestId("panel-group").getBoundingClientRect = rect(right - 6);
    return view;
  }

  it("gives the corner to the right panel's header when the panel is the top right card, measured by its whole strip", async () => {
    for (const inFrame of [true, false]) {
      const view = panelStrip(992, 8, inFrame);
      await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
      expect(view.getByTestId("window-controls").dataset.corner, inFrame ? "in the frame" : "its own card").toBe("true");
      expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(1);
      cleanup();
    }
  });

  it("keeps the right panel's controls hidden when its header is not at the top right", async () => {
    for (const [right, top] of [[700, 8], [992, 48]] as const) {
      const view = panelStrip(right, top, false);
      await act(async () => { globalThis.dispatchEvent(new Event("resize")); });
      expect(view.queryByRole("button", { name: "Close" })).toBeNull();
      cleanup();
    }
  });

  it("draws nothing on a Mac", () => {
    render(<header><WindowControls mac /></header>);
    expect(screen.queryByTestId("window-controls")).toBeNull();
  });
});
