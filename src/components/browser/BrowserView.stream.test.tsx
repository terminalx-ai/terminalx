import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { bootBrowser } from "@/lib/browser";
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

describe("BrowserView with shared page streams", () => {
  it("keeps the toolbar and emulation in sync when returning during the stop grace period", () => {
    const { rerender } = render(view("a"));
    goLive("a");
    fireEvent.click(screen.getByTestId("browser-viewport-button"));
    fireEvent.click(screen.getByTestId("browser-emulate-network-offline"));
    fireEvent.click(screen.getByTestId("browser-emulate-theme-dark"));

    rerender(view("b"));
    goLive("b");
    fireEvent.click(screen.getByTestId("browser-viewport-button"));
    expect(screen.getByTestId("browser-emulate-network-online").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("browser-emulate-theme-auto").getAttribute("aria-pressed")).toBe("true");

    act(() => {
      vi.advanceTimersByTime(300);
    });
    rerender(view("a"));
    fireEvent.click(screen.getByTestId("browser-viewport-button"));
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
    fireEvent.click(screen.getByTestId("browser-viewport-button"));
    fireEvent.click(screen.getByTestId("browser-format-jpeg"));
    expect(screen.getByTestId("browser-format-jpeg").getAttribute("aria-pressed")).toBe("true");
    const casts = () => invoke.mock.calls.filter(([cmd]) => cmd === "browser_screencast");
    expect(casts()).toEqual([["browser_screencast", expect.objectContaining({ format: "png" })]]);
    goLive("starting");
    goLive("starting");
    expect(casts()).toHaveLength(2);
    expect(casts()[1][1]).toMatchObject({ pageId: "starting", live: true, format: "jpeg", quality: 94 });
  });
});
