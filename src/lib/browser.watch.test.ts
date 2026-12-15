import { afterEach, describe, expect, it, vi } from "vitest";

const screencast = vi.fn(async () => undefined);
const pagesApi = vi.fn(async () => []);
const invokeMock = vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
let mockChannelCtor: (new <T>() => { onmessage: ((msg: T) => void) | null }) | undefined = undefined;
const eventHandlers = new Map<string, (event: { payload: unknown }) => void>();
const listenMock = vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
  eventHandlers.set(eventName, handler);
  return () => {
    eventHandlers.delete(eventName);
  };
});

vi.mock("@/lib/api", () => ({
  browser: {
    screencast: (...args: unknown[]) => screencast(...(args as [])),
    pages: (...args: unknown[]) => pagesApi(...(args as [])),
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => listenMock(...(args as [string, (event: { payload: unknown }) => void])),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...(args as [])),
  get Channel() {
    return mockChannelCtor;
  },
}));
vi.mock("@/lib/terminal", () => ({ setSelectedBrowser: vi.fn(), clearSelectedBrowser: vi.fn() }));

import {
  MAX_CONSOLE_ENTRIES,
  ackBrowserFrame,
  bootBrowser,
  captureFullPageScreenshot,
  clearBrowserConsole,
  clearBrowserFind,
  clearBrowserSiteData,
  copyBrowserSelection,
  findInBrowserPage,
  getBrowserConsoleEntries,
  getBrowserDevtoolsUrl,
  getBrowserState,
  lastFrame,
  listBrowserProfiles,
  pasteBrowserText,
  setScreencast,
  subscribeFrames,
  watchScreencast,
  type Frame,
} from "./browser";
import {
  BINARY_FRAME_FORMAT_JPEG,
  BINARY_FRAME_HEADER_BYTES,
  BINARY_FRAME_MAGIC,
  BINARY_FRAME_VERSION,
} from "./browserFrameProtocol";

afterEach(() => {
  vi.useRealTimers();
  mockChannelCtor = undefined;
  screencast.mockClear();
  invokeMock.mockClear();
  clearBrowserConsole("p-console");
});

describe("a page's preview stream", () => {
  it("survives a view that unmounts and mounts again at once, and stops a moment after the last view", async () => {
    vi.useFakeTimers();
    const first = watchScreencast("p1");
    expect(screencast).toHaveBeenCalledWith("p1", true);
    first();
    const second = watchScreencast("p1");
    await vi.advanceTimersByTimeAsync(1000);
    // Still one start, and no stop: the remount kept the stream.
    expect(screencast.mock.calls).toEqual([["p1", true]]);
    second();
    await vi.advanceTimersByTimeAsync(1000);
    expect(screencast.mock.calls).toEqual([["p1", true], ["p1", false]]);
  });

  it("keeps streaming while a second view still shows the page", async () => {
    vi.useFakeTimers();
    const tab = watchScreencast("p2");
    const panel = watchScreencast("p2");
    tab();
    await vi.advanceTimersByTimeAsync(1000);
    expect(screencast.mock.calls).toEqual([["p2", true]]);
    panel();
    await vi.advanceTimersByTimeAsync(1000);
    expect(screencast.mock.calls).toEqual([["p2", true], ["p2", false]]);
  });

  it("applies updated options when a view remounts within the grace window", async () => {
    vi.useFakeTimers();
    const first = watchScreencast("p-grace", { format: "png" });
    expect(invokeMock).toHaveBeenCalledWith("browser_screencast", {
      pageId: "p-grace",
      live: true,
      viewport: null,
      format: "png",
      quality: null,
    });
    invokeMock.mockClear();
    first();
    const second = watchScreencast("p-grace", { format: "jpeg", quality: 94 });
    expect(invokeMock).toHaveBeenCalledWith("browser_screencast", {
      pageId: "p-grace",
      live: true,
      viewport: null,
      format: "jpeg",
      quality: 94,
    });
    second();
    await vi.advanceTimersByTimeAsync(1000);
  });
});

describe("browser console subscription & developer Tauri helpers", () => {
  it("subscribes to browser_console_entry, bounds the ring buffer at 100 entries, and clears per page", async () => {
    await bootBrowser();
    const onConsole = eventHandlers.get("browser_console_entry");
    expect(onConsole).toBeTypeOf("function");

    for (let i = 0; i < MAX_CONSOLE_ENTRIES + 12; i += 1) {
      onConsole!({
        payload: {
          pageId: "p-console",
          kind: "console",
          level: i % 2 === 0 ? "error" : "warning",
          text: `msg-${i}`,
          timestamp: 1000 + i,
        },
      });
    }

    const entries = getBrowserConsoleEntries("p-console");
    expect(entries).toHaveLength(MAX_CONSOLE_ENTRIES);
    expect(entries[0]?.text).toBe("msg-12");
    expect(entries[0]?.id).toBeTypeOf("number");
    expect(entries[1]!.id!).toBeGreaterThan(entries[0]!.id!);
    expect(entries.at(-1)?.text).toBe(`msg-${MAX_CONSOLE_ENTRIES + 11}`);

    clearBrowserConsole("p-console");
    expect(getBrowserConsoleEntries("p-console")).toEqual([]);
  });

  it("invokes browser_full_screenshot, browser_clear_site_data, and browser_devtools_url", async () => {
    invokeMock.mockResolvedValueOnce("iVBORw0KGgo=");
    const shot = await captureFullPageScreenshot("page-7");
    expect(shot).toBe("iVBORw0KGgo=");
    expect(invokeMock).toHaveBeenCalledWith("browser_full_screenshot", { pageId: "page-7" });

    invokeMock.mockResolvedValueOnce(undefined);
    await clearBrowserSiteData("page-7");
    expect(invokeMock).toHaveBeenCalledWith("browser_clear_site_data", { pageId: "page-7" });

    invokeMock.mockResolvedValueOnce("http://127.0.0.1:9222/devtools/inspector.html?ws=127.0.0.1:9222/devtools/page/1");
    const url = await getBrowserDevtoolsUrl("page-7");
    expect(url).toContain("devtools/inspector.html");
    expect(invokeMock).toHaveBeenCalledWith("browser_devtools_url", { pageId: "page-7" });
  });

  it("invokes browser_copy_selection and browser_paste_text", async () => {
    invokeMock.mockResolvedValueOnce("Selected text");
    const copied = await copyBrowserSelection("page-clip", false);
    expect(copied).toBe("Selected text");
    expect(invokeMock).toHaveBeenCalledWith("browser_copy_selection", { pageId: "page-clip", cut: false });

    invokeMock.mockResolvedValueOnce("Cut text");
    const cut = await copyBrowserSelection("page-clip", true);
    expect(cut).toBe("Cut text");
    expect(invokeMock).toHaveBeenCalledWith("browser_copy_selection", { pageId: "page-clip", cut: true });

    invokeMock.mockResolvedValueOnce(undefined);
    await pasteBrowserText("page-clip", "hello\n世界");
    expect(invokeMock).toHaveBeenCalledWith("browser_paste_text", { pageId: "page-clip", text: "hello\n世界" });
  });

  it("keeps screencast state live when reconfiguring format on an already-live page", async () => {
    await bootBrowser();
    const stateListener = eventHandlers.get("browser_screencast_state");
    expect(stateListener).toBeDefined();

    stateListener!({ payload: { pageId: "page-reconf", state: "live" } });
    expect(getBrowserState().screencast["page-reconf"]?.state).toBe("live");

    invokeMock.mockResolvedValueOnce(undefined);
    await setScreencast("page-reconf", true, { format: "jpeg", quality: 94 });
    expect(getBrowserState().screencast["page-reconf"]?.state).toBe("live");
    expect(invokeMock).toHaveBeenCalledWith("browser_screencast", {
      pageId: "page-reconf",
      live: true,
      viewport: null,
      format: "jpeg",
      quality: 94,
    });
  });

  it("invokes browser_find_in_page, browser_clear_find, and browser_list_profiles with safe fallback", async () => {
    invokeMock.mockResolvedValueOnce({ total: 5, current: 2 });
    const found = await findInBrowserPage("page-find", "React", { forward: true, findNext: true, matchCase: true });
    expect(found).toEqual({ total: 5, current: 2 });
    expect(invokeMock).toHaveBeenCalledWith("browser_find_in_page", {
      pageId: "page-find",
      query: "React",
      forward: true,
      findNext: true,
      matchCase: true,
    });

    invokeMock.mockResolvedValueOnce(undefined);
    await clearBrowserFind("page-find");
    expect(invokeMock).toHaveBeenCalledWith("browser_clear_find", { pageId: "page-find" });

    invokeMock.mockResolvedValueOnce(["default", "work"]);
    expect(await listBrowserProfiles()).toEqual(["default", "work"]);
    expect(invokeMock).toHaveBeenCalledWith("browser_list_profiles");

    invokeMock.mockRejectedValueOnce(new Error("not in tauri"));
    expect(await listBrowserProfiles()).toEqual(["default"]);
  });

  it("attaches a binary Channel, decodes frames zero-copy, ACKs painted frames, and detaches + evicts cached frame on stop", async () => {
    vi.useFakeTimers();
    const channels: Array<{ onmessage: ((msg: ArrayBuffer) => void) | null }> = [];
    class FakeChannel<T> {
      onmessage: ((msg: T) => void) | null = null;
      constructor() {
        channels.push(this as unknown as { onmessage: ((msg: ArrayBuffer) => void) | null });
      }
    }
    mockChannelCtor = FakeChannel;

    const received: Frame[] = [];
    const unsubFrames = subscribeFrames("p-bin", (frame) => received.push(frame));
    const unwatch = watchScreencast("p-bin");

    const attachCall = invokeMock.mock.calls.find(([cmd]) => cmd === "browser_screencast_attach");
    expect(attachCall).toBeDefined();
    const attachArgs = attachCall![1] as { pageId: string; token: string; channel: FakeChannel<ArrayBuffer> };
    expect(attachArgs.pageId).toBe("p-bin");
    expect(attachArgs.token).toBeTruthy();
    expect(channels).toHaveLength(1);

    // Build a valid 16-byte header + JSON metadata + raw JPEG payload packet.
    const metaBytes = new TextEncoder().encode(JSON.stringify({ width: 1280, height: 800, pageScaleFactor: 1 }));
    const jpegPayload = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
    const packet = new ArrayBuffer(BINARY_FRAME_HEADER_BYTES + metaBytes.byteLength + jpegPayload.byteLength);
    const view = new DataView(packet);
    view.setUint8(0, BINARY_FRAME_MAGIC);
    view.setUint8(1, BINARY_FRAME_VERSION);
    view.setUint8(2, BINARY_FRAME_FORMAT_JPEG);
    view.setUint8(3, 0);
    view.setUint32(4, 17, true);
    view.setUint32(8, metaBytes.byteLength, true);
    view.setUint32(12, 0, true);
    new Uint8Array(packet, BINARY_FRAME_HEADER_BYTES, metaBytes.byteLength).set(metaBytes);
    new Uint8Array(packet, BINARY_FRAME_HEADER_BYTES + metaBytes.byteLength).set(jpegPayload);

    channels[0]!.onmessage?.(packet);

    expect(received).toHaveLength(1);
    expect(received[0]!.seq).toBe(17);
    expect(received[0]!.format).toBe("jpeg");
    expect(received[0]!.bytes?.buffer).toBe(packet);
    expect(lastFrame("p-bin")).toBe(received[0]);

    ackBrowserFrame("p-bin", 17);
    expect(invokeMock).toHaveBeenCalledWith("browser_screencast_ack", {
      pageId: "p-bin",
      token: attachArgs.token,
      seq: 17,
    });

    unsubFrames();
    unwatch();
    await vi.advanceTimersByTimeAsync(1000);

    expect(invokeMock).toHaveBeenCalledWith("browser_screencast_detach", {
      pageId: "p-bin",
      token: attachArgs.token,
    });
    expect(lastFrame("p-bin")).toBeUndefined();
  });
});
