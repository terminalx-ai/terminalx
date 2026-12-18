import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauriMocks.invoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: tauriMocks.listen,
}));

import {
  COMPUTER_OVERLAY_UPDATE_EVENT,
  DesktopOverlay,
  type OverlayFrame,
  pruneExpiredOverlayFrame,
  resolveCalloutPosition,
} from "./DesktopOverlay";

function makeFrame(now: number, overrides: Partial<OverlayFrame> = {}): OverlayFrame {
  return {
    seq: 1,
    timestampMs: now,
    viewportWidth: 1512,
    viewportHeight: 982,
    safeAreaInsets: { top: 37, left: 0, bottom: 0, right: 0 },
    captureExcluded: true,
    cursorTrail: [
      { x: 100, y: 120, timestampMs: now - 100, action: "move", ttlMs: 1_500 },
      { x: 240, y: 260, timestampMs: now, action: "click", ttlMs: 1_500 },
    ],
    highlights: [
      {
        id: "submit-btn",
        x: 200,
        y: 240,
        width: 120,
        height: 40,
        label: "Submit",
        tone: "guide",
        createdAtMs: now,
        ttlMs: 2_000,
      },
    ],
    somBadges: [
      {
        index: 7,
        x: 200,
        y: 240,
        width: 120,
        height: 40,
        role: "AXButton",
        label: "Submit",
        createdAtMs: now,
        ttlMs: 3_000,
      },
    ],
    callouts: [
      {
        id: "step-1",
        targetX: 260,
        targetY: 260,
        targetWidth: 120,
        targetHeight: 40,
        title: "Click Submit",
        instruction: "Press this button to save your project settings.",
        stepNumber: 1,
        anchor: "auto",
        createdAtMs: now,
        ttlMs: 4_000,
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-18T15:00:00.000Z"));
  vi.clearAllMocks();
  tauriMocks.listeners.clear();
  tauriMocks.invoke.mockResolvedValue(null);
  tauriMocks.listen.mockImplementation(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    tauriMocks.listeners.set(eventName, handler);
    return () => {
      tauriMocks.listeners.delete(eventName);
    };
  });
  document.documentElement.removeAttribute("data-reduce-transparency");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("DesktopOverlay", () => {
  it("renders cursor trail, click ripple, target highlight, SoM badge, and Guide callout", () => {
    const now = Date.now();
    render(<DesktopOverlay initialFrame={makeFrame(now)} />);

    const root = screen.getByTestId("desktop-overlay-root");
    expect(root.getAttribute("data-capture-excluded")).toBe("true");
    expect(screen.getByTestId("overlay-cursor-trail")).toBeTruthy();
    expect(screen.getByTestId("overlay-agent-cursor").getAttribute("data-action")).toBe("click");
    expect(screen.getAllByTestId("overlay-click-ripple")).toHaveLength(1);
    expect(screen.getByTestId("overlay-highlight-submit-btn").textContent).toContain("Submit");
    expect(screen.getByTestId("overlay-som-badge-7").textContent).toBe("7");
    expect(screen.getByTestId("overlay-callout-step-1").textContent).toContain("Click Submit");
    expect(screen.getByTestId("overlay-callout-step-1").textContent).toContain("Press this button");
    expect(screen.getByTestId("overlay-callout-arrow-step-1")).toBeTruthy();
  });

  it("automatically expires items as their TTLs elapse", async () => {
    const now = Date.now();
    render(<DesktopOverlay initialFrame={makeFrame(now)} />);

    expect(screen.getByTestId("overlay-agent-cursor")).toBeTruthy();
    expect(screen.getByTestId("overlay-highlight-submit-btn")).toBeTruthy();
    expect(screen.getByTestId("overlay-som-badge-7")).toBeTruthy();
    expect(screen.getByTestId("overlay-callout-step-1")).toBeTruthy();

    // After 1.6s, cursor trail (1500ms) is expired while highlight/badge/callout remain.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(screen.queryByTestId("overlay-agent-cursor")).toBeNull();
    expect(screen.getByTestId("overlay-highlight-submit-btn")).toBeTruthy();

    // After another 1.0s (2.6s total), highlight (2000ms) is gone, SoM badge & callout stay.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.queryByTestId("overlay-highlight-submit-btn")).toBeNull();
    expect(screen.getByTestId("overlay-som-badge-7")).toBeTruthy();
    expect(screen.getByTestId("overlay-callout-step-1")).toBeTruthy();

    // After another 2.0s (4.6s total), everything is expired and cleared.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.queryByTestId("overlay-som-badge-7")).toBeNull();
    expect(screen.queryByTestId("overlay-callout-step-1")).toBeNull();
  });

  it("updates live when computer_overlay_update events arrive", async () => {
    const now = Date.now();
    render(<DesktopOverlay />);
    await act(async () => {});

    const handler = tauriMocks.listeners.get(COMPUTER_OVERLAY_UPDATE_EVENT);
    expect(handler).toBeDefined();

    act(() => {
      handler?.({
        payload: makeFrame(now, {
          highlights: [
            {
              id: "live-box",
              x: 50,
              y: 80,
              width: 90,
              height: 30,
              label: "Finder",
              tone: "action",
              createdAtMs: now,
              ttlMs: 3_000,
            },
          ],
          somBadges: [],
          callouts: [],
          cursorTrail: [],
        }),
      });
    });

    expect(screen.getByTestId("overlay-highlight-live-box").textContent).toContain("Finder");
  });

  it("respects data-reduce-transparency and keeps Guide callouts below the notch safe area", () => {
    document.documentElement.setAttribute("data-reduce-transparency", "");
    const now = Date.now();
    render(<DesktopOverlay initialFrame={makeFrame(now)} />);

    expect(screen.getByTestId("desktop-overlay-root").getAttribute("data-reduce-transparency")).toBe("true");
    expect(screen.getByTestId("overlay-callout-step-1").className).not.toContain("backdrop-blur");

    const geom = resolveCalloutPosition(
      {
        id: "near-notch",
        targetX: 756,
        targetY: 20,
        title: "Menu bar",
        instruction: "Near top notch",
        anchor: "auto",
        createdAtMs: now,
        ttlMs: 3_000,
      },
      1512,
      982,
      38,
    );
    expect(geom.cardY).toBeGreaterThanOrEqual(50);

    const pruned = pruneExpiredOverlayFrame(makeFrame(now), now + 10_000);
    expect(pruned.cursorTrail).toHaveLength(0);
    expect(pruned.highlights).toHaveLength(0);
    expect(pruned.somBadges).toHaveLength(0);
    expect(pruned.callouts).toHaveLength(0);
  });
});
