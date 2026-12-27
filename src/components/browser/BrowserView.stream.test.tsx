import { Profiler } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { bootBrowser, recordConsoleEntry } from "@/lib/browser";
import { colorSchemeEvent, networkThrottleEvent, type PageInputEvent } from "@/lib/browserInput";
import { BrowserView } from "./BrowserView";

const invoke = vi.hoisted(() => vi.fn(async (command: string, _args?: { pageId?: string; events?: PageInputEvent[] }) =>
  command === "browser_pages" ? [] : undefined,
));

const handlers = new Map<string, (event: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handle: (event: { payload: unknown }) => void) => {
    handlers.set(name, handle);
    return () => handlers.delete(name);
  },
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));

function view(id: string) {
  const page = {
    id, browserPageId: id, profileId: "default", tabId: id, url: "https://example.test/",
    title: id, workspacePath: "/repo", created: "", active: true, index: 0,
  };
  return (
    <TooltipProvider>
      <BrowserView key={id} session={{ id: "session" }} page={page} active compact />
    </TooltipProvider>
  );
}

function goLive(pageId: string) {
  act(() => handlers.get("browser_screencast_state")!({ payload: { pageId, state: "live" } }));
}

beforeEach(async () => {
  vi.useFakeTimers();
  await bootBrowser();
  invoke.mockClear();
});

afterEach(async () => {
  cleanup();
  await vi.advanceTimersByTimeAsync(500);
  vi.useRealTimers();
});

/** At Fit the viewport settings wait in the browser's menu. */
const openViewport = () => {
  fireEvent.pointerDown(screen.getByTestId("browser-toolbar-overflow"), { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(screen.getByTestId("browser-overflow-viewport"));
};

describe("BrowserView with shared page streams", () => {
  it("keeps the toolbar and emulation in sync when returning during the stop grace period", () => {
    const { rerender } = render(view("a"));
    goLive("a");
    openViewport();
    fireEvent.click(screen.getByTestId("browser-emulate-network-offline"));
    fireEvent.click(screen.getByTestId("browser-emulate-theme-dark"));

    rerender(view("b"));
    goLive("b");
    openViewport();
    expect(screen.getByTestId("browser-emulate-network-online").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("browser-emulate-theme-auto").getAttribute("aria-pressed")).toBe("true");

    act(() => {
      vi.advanceTimersByTime(300);
    });
    rerender(view("a"));
    openViewport();
    expect(screen.getByTestId("browser-emulate-network-offline").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("browser-emulate-theme-dark").getAttribute("aria-pressed")).toBe("true");
    const calls = invoke.mock.calls.filter(([, args]) => args?.pageId === "a");
    expect(calls.filter(([cmd]) => cmd === "browser_screencast")).toHaveLength(1);
    const lastInput = (method: PageInputEvent["method"]) => invoke.mock.calls
      .filter(([, args]) => args?.pageId === "a")
      .flatMap(([, args]) => args?.events ?? [])
      .filter((event) => event.method === method)
      .at(-1);
    expect(lastInput("Network.emulateNetworkConditions")).toEqual(networkThrottleEvent("offline"));
    expect(lastInput("Emulation.setEmulatedMedia")).toEqual(colorSchemeEvent("dark"));

    fireEvent.click(screen.getByTestId("browser-emulate-network-online"));
    fireEvent.click(screen.getByTestId("browser-emulate-theme-auto"));
    expect(lastInput("Network.emulateNetworkConditions")).toEqual(networkThrottleEvent("online"));
    expect(lastInput("Emulation.setEmulatedMedia")).toEqual(colorSchemeEvent("auto"));
  });

  it("applies JPEG once when the initial PNG stream becomes live", () => {
    render(view("starting"));
    openViewport();
    fireEvent.click(screen.getByTestId("browser-format-jpeg"));
    expect(screen.getByTestId("browser-format-jpeg").getAttribute("aria-pressed")).toBe("true");
    const casts = () => invoke.mock.calls.filter(([cmd]) => cmd === "browser_screencast");
    expect(casts()).toEqual([["browser_screencast", expect.objectContaining({ format: "png" })]]);
    goLive("starting");
    goLive("starting");
    expect(casts()).toHaveLength(2);
    expect(casts()[1][1]).toMatchObject({ pageId: "starting", live: true, format: "jpeg", quality: 94 });
  });

  it("isolates store subscriptions so console and pageState updates on another page cause 0 re-renders", () => {
    let renders = 0;
    const pageA = {
      id: "iso-a", browserPageId: "iso-a", profileId: "default", tabId: "iso-a", url: "https://example.test/",
      title: "iso-a", workspacePath: "/repo", created: "", active: true, index: 0,
    };
    render(
      <TooltipProvider>
        <Profiler id="browser-view-iso" onRender={() => { renders += 1; }}>
          <BrowserView session={{ id: "session" }} page={pageA} active compact />
        </Profiler>
      </TooltipProvider>,
    );
    goLive("iso-a");
    const baseline = renders;

    act(() => {
      recordConsoleEntry({
        pageId: "iso-other",
        kind: "console",
        level: "error",
        text: "unrelated error",
        timestamp: Date.now(),
      });
      handlers.get("browser_page_state")!({
        payload: { pageId: "iso-other", loading: true, canGoBack: false, canGoForward: false },
      });
      handlers.get("browser_screencast_state")!({
        payload: { pageId: "iso-other", state: "live" },
      });
    });

    expect(renders).toBe(baseline);
  });

  it("triggers 0 React re-renders on steady-state frames of unchanged dimensions", async () => {
    let renders = 0;
    const page = {
      id: "steady", browserPageId: "steady", profileId: "default", tabId: "steady", url: "https://example.test/",
      title: "steady", workspacePath: "/repo", created: "", active: true, index: 0,
    };
    render(
      <TooltipProvider>
        <Profiler id="browser-view-steady" onRender={() => { renders += 1; }}>
          <BrowserView session={{ id: "session" }} page={page} active compact />
        </Profiler>
      </TooltipProvider>,
    );
    goLive("steady");

    // First frame sets hasFrame + frameDims once.
    await act(async () => {
      handlers.get("browser_frame")!({
        payload: { pageId: "steady", data: "iVBORw0KGgo=", format: "png", width: 800, height: 600 },
      });
      await Promise.resolve();
    });
    const afterFirstFrame = renders;

    // Subsequent frames with identical dimensions must cause zero React re-renders.
    await act(async () => {
      for (let i = 0; i < 10; i += 1) {
        handlers.get("browser_frame")!({
          payload: { pageId: "steady", data: "iVBORw0KGgo=", format: "png", width: 800, height: 600 },
        });
        await Promise.resolve();
      }
    });

    expect(renders).toBe(afterFirstFrame);
  });

  it("dispatches discrete clicks and keystrokes immediately without rAF delay and caches preview rect on pointermove/wheel", async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    try {
      render(view("input-fast"));
      goLive("input-fast");
      await act(async () => {
        handlers.get("browser_frame")!({
          payload: { pageId: "input-fast", data: "iVBORw0KGgo=", format: "png", width: 800, height: 600 },
        });
        await Promise.resolve();
      });

      const surface = screen.getByTestId("browser-surface");
      const img = surface.querySelector("img")!;
      expect(img).toBeTruthy();
      expect(img.getAttribute("decoding")).toBe("async");

      const rectSpy = vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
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
      // Stub pointer capture for jsdom.
      surface.setPointerCapture = vi.fn();

      // First pointermove populates cache once; subsequent moves and wheel read the cached rect (0 extra reflows).
      fireEvent.pointerMove(surface, { clientX: 100, clientY: 120 });
      const rectCallsAfterFirstMove = rectSpy.mock.calls.length;
      fireEvent.pointerMove(surface, { clientX: 150, clientY: 160 });
      fireEvent.pointerMove(surface, { clientX: 200, clientY: 220 });
      fireEvent.wheel(surface, { clientX: 200, clientY: 220, deltaX: 0, deltaY: 40 });
      expect(rectSpy.mock.calls.length).toBe(rectCallsAfterFirstMove);

      // Continuous motion should still be waiting in rAF (not yet dispatched).
      const userInputBatches = () =>
        invoke.mock.calls
          .filter(([cmd, args]) => cmd === "browser_input" && args?.pageId === "input-fast")
          .map(([, args]) => (args?.events ?? []).filter((ev) => ev.method.startsWith("Input.")))
          .filter((events) => events.length > 0);
      expect(userInputBatches()).toHaveLength(0);

      // Discrete pointerDown must flush pending move/wheel + mousePressed synchronously (0ms rAF delay).
      fireEvent.pointerDown(surface, { clientX: 200, clientY: 220, button: 0, buttons: 1, pointerId: 1 });
      expect(userInputBatches()).toHaveLength(1);
      expect(userInputBatches()[0]!.map((e) => e.params.type)).toEqual(["mouseMoved", "mouseWheel", "mousePressed"]);

      // Discrete keyDown must dispatch synchronously without advancing rAF.
      fireEvent.keyDown(surface, { key: "a", code: "KeyA", keyCode: 65 });
      expect(userInputBatches()).toHaveLength(2);
      expect(userInputBatches()[1]![0]?.params.type).toBe("keyDown");
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });
});
