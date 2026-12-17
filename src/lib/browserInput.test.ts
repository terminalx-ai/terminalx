import { describe, expect, it } from "vitest";
import {
  buildConsoleJsonExport,
  buildNetworkHarExport,
  colorSchemeEvent,
  editingCommand,
  focusEmulationEvent,
  formatConsoleEntriesForChat,
  formatConsoleEntryForCopy,
  isFocusEscapeKey,
  keyEvents,
  keyForPage,
  modifiersOf,
  mouseEvent,
  networkThrottleEvent,
  nextClickCount,
  normalizeBrowserUrl,
  normalizeClipboardTextForPaste,
  pageRectToViewportRect,
  stepBrowserZoom,
  toPagePoint,
  touchEmulationEvent,
  viewportEvent,
  wheelPixels,
} from "./browserInput";

const none = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
const key = (k: string, code: string, keyCode: number, mods: Partial<typeof none> = {}) => ({ ...none, ...mods, key: k, code, keyCode });

describe("the reader's input on a page preview", () => {
  it("maps a point on the scaled preview to the page's own pixels, ignoring letterbox margins unless clamped", () => {
    const rect = { left: 100, top: 50, width: 640, height: 400 };
    expect(toPagePoint(420, 250, rect, { width: 1280, height: 800 })).toEqual({ x: 640, y: 400 });
    expect(toPagePoint(0, 0, rect, { width: 1280, height: 800 })).toBeNull();
    expect(toPagePoint(0, 0, rect, { width: 1280, height: 800 }, { clamp: true })).toEqual({ x: 0, y: 0 });
  });

  it("sends a click as its button and count, a drag's moves with the button held", () => {
    const at = { x: 10, y: 20 };
    expect(mouseEvent("mousePressed", at, { ...none, button: 0, buttons: 1, detail: 2 }).params).toMatchObject({ type: "mousePressed", button: "left", clickCount: 2 });
    expect(mouseEvent("mousePressed", at, { ...none, button: 2, buttons: 2 }).params).toMatchObject({ button: "right", clickCount: 1 });
    expect(mouseEvent("mouseMoved", at, { ...none, button: 0, buttons: 1 }).params).toMatchObject({ button: "left", clickCount: 0 });
    expect(mouseEvent("mouseMoved", at, { ...none, button: 0, buttons: 0 }).params).toMatchObject({ button: "none" });
  });

  it("encodes modifiers as DevTools does and wheel lines as pixels", () => {
    expect(modifiersOf({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true })).toBe(15);
    expect(modifiersOf({ ...none, shiftKey: true })).toBe(8);
    expect(wheelPixels(3, 1, 800)).toBe(48);
    expect(wheelPixels(1, 2, 800)).toBe(800);
  });

  it("types text with a printable key, and a named key without", () => {
    expect(keyEvents("down", key("a", "KeyA", 65), true).params).toMatchObject({ type: "keyDown", text: "a" });
    expect(keyEvents("down", key("Enter", "Enter", 13), true).params).toMatchObject({ type: "keyDown", text: "\r" });
    expect(keyEvents("down", key("Backspace", "Backspace", 8), true).params).toMatchObject({ type: "rawKeyDown", windowsVirtualKeyCode: 8 });
    expect(keyEvents("down", key("Backspace", "Backspace", 8), true).params).not.toHaveProperty("text");
    expect(keyEvents("up", key("a", "KeyA", 65), true).params).toMatchObject({ type: "keyUp" });
  });

  it("gives editing shortcuts to the page as commands, and leaves the app its own", () => {
    expect(editingCommand(key("a", "KeyA", 65, { metaKey: true }), true)).toBe("selectAll");
    expect(editingCommand(key("z", "KeyZ", 90, { metaKey: true, shiftKey: true }), true)).toBe("redo");
    expect(editingCommand(key("y", "KeyY", 89, { ctrlKey: true }), false)).toBe("redo");
    expect(editingCommand(key("y", "KeyY", 89, { metaKey: true }), true)).toBeNull();
    expect(editingCommand(key("c", "KeyC", 67, { ctrlKey: true }), false)).toBe("copy");
    expect(keyEvents("down", key("c", "KeyC", 67, { metaKey: true }), true).params).toMatchObject({ commands: ["copy"] });
    // ⌘T, ⌘K and the like stay the app's; ⌘V is the paste event's.
    expect(keyForPage(key("t", "KeyT", 84, { metaKey: true }), true)).toBe(false);
    expect(keyForPage(key("v", "KeyV", 86, { metaKey: true }), true)).toBe(false);
    expect(keyForPage(key("a", "KeyA", 65), true)).toBe(true);
    // U-02: Tab leaves the browser surface unless capture is engaged, and Shift+Esc / Ctrl+Esc always escapes.
    expect(keyForPage(key("Tab", "Tab", 9), true)).toBe(false);
    expect(keyForPage(key("Tab", "Tab", 9), true, { captureTab: true })).toBe(true);
    expect(isFocusEscapeKey(key("Escape", "Escape", 27, { shiftKey: true }))).toBe(true);
    expect(isFocusEscapeKey(key("Escape", "Escape", 27, { ctrlKey: true }))).toBe(true);
    expect(isFocusEscapeKey(key("Escape", "Escape", 27))).toBe(false);
    expect(keyForPage(key("Escape", "Escape", 27, { shiftKey: true }), true, { captureTab: true })).toBe(false);
  });
});

describe("the page's viewport", () => {
  it("is the view's size at the screen's ratio, lowered to keep the frame within bounds", () => {
    expect(viewportEvent(520, 900, 2).params).toEqual({
      width: 520,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
      screenWidth: 520,
      screenHeight: 900,
    });
    expect(viewportEvent(390, 844, 2, { mobile: true }).params).toEqual({
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
      screenWidth: 390,
      screenHeight: 844,
    });
    expect(viewportEvent(1400, 900, 2).params).toMatchObject({ width: 1400, deviceScaleFactor: 2 });
    expect(viewportEvent(2600, 900, 2).params).toMatchObject({ width: 2600, deviceScaleFactor: 1.48 });
    expect(viewportEvent(50, 50, 1).params).toMatchObject({ width: 200, height: 200, deviceScaleFactor: 1 });
    expect(touchEmulationEvent(true)).toEqual({ method: "Emulation.setTouchEmulationEnabled", params: { enabled: true } });
    expect(focusEmulationEvent(false)).toEqual({ method: "Emulation.setFocusEmulationEnabled", params: { enabled: false } });
  });
});

describe("URL normalization & viewport rect mapping", () => {
  it("normalizes loopback hosts and bare ports to http:// and external hosts to https://", () => {
    expect(normalizeBrowserUrl("localhost:5173")).toBe("http://localhost:5173");
    expect(normalizeBrowserUrl(":3000")).toBe("http://localhost:3000");
    expect(normalizeBrowserUrl("127.0.0.1:8080/app")).toBe("http://127.0.0.1:8080/app");
    expect(normalizeBrowserUrl("0.0.0.0:8000")).toBe("http://0.0.0.0:8000");
    expect(normalizeBrowserUrl("web.localhost:4000")).toBe("http://web.localhost:4000");
    expect(normalizeBrowserUrl("example.com/docs")).toBe("https://example.com/docs");
    expect(normalizeBrowserUrl("https://already.set")).toBe("https://already.set");
    expect(normalizeBrowserUrl("artifact://demo/index.html")).toBe("artifact://demo/index.html");
  });

  it("maps a page-space rect back into client viewport coordinates through drawnArea", () => {
    const box = { left: 100, top: 50, width: 1000, height: 800 };
    // 400x800 page drawn centered in 1000x800 box -> drawnArea.left = 400, scale = 1.
    expect(pageRectToViewportRect({ x: 10, y: 20, width: 80, height: 30 }, box, { width: 400, height: 800 })).toEqual({
      x: 410,
      y: 70,
      width: 80,
      height: 30,
    });
  });
});

describe("where a click lands", () => {
  it("goes through the frame as drawn, not the image box, when their shapes differ", () => {
    // A 400×800 page drawn in a 1000×800 box: 400 wide, centred (left=300..700).
    const box = { left: 0, top: 0, width: 1000, height: 800 };
    expect(toPagePoint(299, 0, box, { width: 400, height: 800 })).toBeNull();
    expect(toPagePoint(300, 0, box, { width: 400, height: 800 })).toEqual({ x: 0, y: 0 });
    expect(toPagePoint(500, 400, box, { width: 400, height: 800 })).toEqual({ x: 200, y: 400 });
    expect(toPagePoint(701, 400, box, { width: 400, height: 800 })).toBeNull();
  });

  it("counts presses close in time and place into a double and a triple click", () => {
    const one = { at: 0, x: 10, y: 10, button: 0 };
    expect(nextClickCount(null, one)).toBe(1);
    expect(nextClickCount({ ...one, count: 1 }, { ...one, at: 200 })).toBe(2);
    expect(nextClickCount({ ...one, count: 2 }, { ...one, at: 350 })).toBe(3);
    expect(nextClickCount({ ...one, count: 1 }, { ...one, at: 900 })).toBe(1);
    expect(nextClickCount({ ...one, count: 1 }, { ...one, at: 200, x: 30 })).toBe(1);
    expect(nextClickCount({ ...one, count: 1 }, { ...one, at: 200, button: 2 })).toBe(1);
  });
});

describe("emulation helpers & console formatting", () => {
  it("builds Emulation.setEmulatedMedia events for auto, light, and dark color schemes", () => {
    expect(colorSchemeEvent("auto")).toEqual({
      method: "Emulation.setEmulatedMedia",
      params: { features: [{ name: "prefers-color-scheme", value: "" }] },
    });
    expect(colorSchemeEvent("dark")).toEqual({
      method: "Emulation.setEmulatedMedia",
      params: { features: [{ name: "prefers-color-scheme", value: "dark" }] },
    });
    expect(colorSchemeEvent("light")).toEqual({
      method: "Emulation.setEmulatedMedia",
      params: { features: [{ name: "prefers-color-scheme", value: "light" }] },
    });
  });

  it("builds Network.emulateNetworkConditions events for online, fast3g, slow3g, and offline", () => {
    expect(networkThrottleEvent("online")).toEqual({
      method: "Network.emulateNetworkConditions",
      params: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
    });
    expect(networkThrottleEvent("offline")).toEqual({
      method: "Network.emulateNetworkConditions",
      params: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
    });
    expect(networkThrottleEvent("fast3g").params).toMatchObject({ offline: false, latency: 150 });
    expect(networkThrottleEvent("slow3g").params).toMatchObject({ offline: false, latency: 400 });
  });

  it("formats console, exception, and network entries as concise markdown for chat", () => {
    expect(formatConsoleEntriesForChat([], "http://localhost:5173")).toBe("");
    const md = formatConsoleEntriesForChat(
      [
        { kind: "console", level: "error", text: "Failed to render chart", url: "http://localhost:5173/App.tsx", line: 42 },
        { kind: "exception", level: "error", text: "TypeError: Cannot read properties of undefined", url: "http://localhost:5173/main.js", line: 10 },
        { kind: "network", level: "error", text: "Internal Server Error", method: "POST", status: 500, url: "http://localhost:5173/api/save" },
      ],
      "http://localhost:5173/dashboard",
    );
    expect(md).toContain("Browser console & network issues from http://localhost:5173/dashboard:");
    expect(md).toContain("- [ERROR] Failed to render chart (http://localhost:5173/App.tsx:42)");
    expect(md).toContain("- [EXCEPTION] TypeError: Cannot read properties of undefined (http://localhost:5173/main.js:10)");
    expect(md).toContain("- [NETWORK ERROR] POST http://localhost:5173/api/save (500) — Internal Server Error");
  });

  it("normalizes CRLF/CR clipboard text to LF while preserving non-ASCII characters", () => {
    expect(normalizeClipboardTextForPaste("line1\r\nline2\rline3\n🚀 日本語")).toBe("line1\nline2\nline3\n🚀 日本語");
  });

  it("formats single console/network entries and builds valid JSON and HAR 1.2 exports", () => {
    const entries = [
      {
        kind: "console" as const,
        level: "error" as const,
        text: "Boom",
        url: "https://app.test/a.js",
        line: 7,
        timestamp: 1700000000000,
      },
      {
        kind: "network" as const,
        level: "error" as const,
        text: "Bad Gateway",
        method: "POST",
        status: 502,
        durationMs: 124.6,
        resourceType: "fetch",
        errorText: "Bad Gateway",
        url: "https://app.test/api/run",
        timestamp: 1700000001000,
      },
    ];

    expect(formatConsoleEntryForCopy(entries[1])).toBe(
      "[NETWORK ERROR] POST https://app.test/api/run (502) [125ms] — Bad Gateway",
    );

    const json = JSON.parse(buildConsoleJsonExport(entries, "https://app.test"));
    expect(json.pageUrl).toBe("https://app.test");
    expect(json.count).toBe(2);
    expect(json.entries[1]).toMatchObject({ method: "POST", status: 502, durationMs: 124.6, resourceType: "fetch" });

    const har = JSON.parse(buildNetworkHarExport(entries, "https://app.test"));
    expect(har.log.version).toBe("1.2");
    expect(har.log.entries).toHaveLength(1);
    expect(har.log.entries[0].request).toMatchObject({ method: "POST", url: "https://app.test/api/run" });
    expect(har.log.entries[0].response.status).toBe(502);
    expect(har.log.entries[0].time).toBe(124.6);
  });

  it("steps zoom cleanly through ZOOM_LEVELS on wheel/pinch deltas", () => {
    expect(stepBrowserZoom("fit", 0)).toBe("fit");
    expect(stepBrowserZoom("fit", -100)).toBe(1.25);
    expect(stepBrowserZoom("fit", 100)).toBe(0.75);
    expect(stepBrowserZoom(1.25, -50)).toBe(1.5);
    expect(stepBrowserZoom(1.5, -50)).toBe(1.5);
    expect(stepBrowserZoom(0.75, 50)).toBe(0.5);
    expect(stepBrowserZoom(0.5, 50)).toBe(0.5);
  });

  it("builds Emulation.setCPUThrottlingRate events for 1x, 4x, and 6x", async () => {
    const { cpuThrottleEvent } = await import("./browserInput");
    expect(cpuThrottleEvent(1)).toEqual({ method: "Emulation.setCPUThrottlingRate", params: { rate: 1 } });
    expect(cpuThrottleEvent(4)).toEqual({ method: "Emulation.setCPUThrottlingRate", params: { rate: 4 } });
    expect(cpuThrottleEvent(6)).toEqual({ method: "Emulation.setCPUThrottlingRate", params: { rate: 6 } });
  });
});
