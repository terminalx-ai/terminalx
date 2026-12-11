import { describe, expect, it, vi } from "vitest";
import {
  SimulatorWheelController,
  WHEEL_FLUSH_DEBOUNCE_MS,
  WHEEL_INERTIA_GAP_MS,
  WHEEL_MAX_COLLECT_MS,
  type SimulatorWheelSwipe,
} from "./simulatorWheel";

function createTestClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();

  const setTimer = (fn: () => void, ms: number) => {
    const id = nextId++;
    timers.set(id, { due: now + Math.max(0, ms), fn });
    return id;
  };
  const clearTimer = (id: number) => {
    timers.delete(id);
  };
  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestDue = Infinity;
      for (const [id, entry] of timers) {
        if (entry.due <= target && entry.due < earliestDue) {
          earliestDue = entry.due;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      now = entry.due;
      entry.fn();
    }
    now = target;
  };

  return {
    now: () => now,
    setTimer,
    clearTimer,
    advance,
  };
}

describe("SimulatorWheelController", () => {
  it("fires exactly one swipe for a macOS trackpad flick with a long momentum tail", () => {
    const clock = createTestClock();
    const swipes: SimulatorWheelSwipe[] = [];
    const controller = new SimulatorWheelController({
      onSwipe: (swipe) => {
        swipes.push(swipe);
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    // Active finger push followed by ~700ms of decaying macOS momentum events.
    const frames = [
      12, 26, 44, 52, 48, 40, 34, 29, 25, 21, 18, 15, 13, 11, 9, 8, 7, 6, 5, 4, 3, 2, 2, 1, 1, 1,
    ];
    for (const dy of frames) {
      controller.onWheel({ deltaX: 0, deltaY: dy, anchorX: 0.5, anchorY: 0.5 });
      clock.advance(16);
    }
    clock.advance(WHEEL_INERTIA_GAP_MS + 50);

    expect(swipes).toHaveLength(1);
    expect(swipes[0].y2).toBeLessThan(swipes[0].y1);
    expect(swipes[0].x1).toBe(swipes[0].x2);
  });

  it("never dispatches overlapping swipes while a previous swipe is still in flight", async () => {
    const clock = createTestClock();
    const resolvers: Array<() => void> = [];
    const swipes: SimulatorWheelSwipe[] = [];
    const controller = new SimulatorWheelController({
      onSwipe: (swipe) => {
        swipes.push(swipe);
        return new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    // First flick down.
    controller.onWheel({ deltaX: 0, deltaY: 80, anchorX: 0.5, anchorY: 0.5 });
    clock.advance(WHEEL_FLUSH_DEBOUNCE_MS);
    expect(swipes).toHaveLength(1);

    // User immediately reverses direction while the first HID swipe is still running.
    clock.advance(30);
    controller.onWheel({ deltaX: 0, deltaY: -90, anchorX: 0.5, anchorY: 0.5 });
    clock.advance(WHEEL_FLUSH_DEBOUNCE_MS);
    // Must wait until the first swipe settles instead of interleaving HID touches.
    expect(swipes).toHaveLength(1);

    resolvers[0]();
    await Promise.resolve();
    await Promise.resolve();

    expect(swipes).toHaveLength(2);
    expect(swipes[0].y2).toBeLessThan(swipes[0].y1);
    expect(swipes[1].y2).toBeGreaterThan(swipes[1].y1);
  });

  it("allows a deliberate second flick in the same direction after momentum decays", () => {
    const clock = createTestClock();
    const swipes: SimulatorWheelSwipe[] = [];
    const controller = new SimulatorWheelController({
      onSwipe: (swipe) => {
        swipes.push(swipe);
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    // Flick #1 + decay down to 3px/frame.
    for (const dy of [20, 45, 50, 40, 32, 25, 19, 14, 10, 7, 5, 4, 3]) {
      controller.onWheel({ deltaX: 0, deltaY: dy, anchorX: 0.5, anchorY: 0.5 });
      clock.advance(16);
    }
    expect(swipes).toHaveLength(1);

    // Ensure enough time passed since flick #1 fired, then user flicks down again sharply.
    clock.advance(80);
    controller.onWheel({ deltaX: 0, deltaY: 32, anchorX: 0.5, anchorY: 0.5 });
    clock.advance(16);
    controller.onWheel({ deltaX: 0, deltaY: 48, anchorX: 0.5, anchorY: 0.5 });
    clock.advance(WHEEL_MAX_COLLECT_MS);

    expect(swipes).toHaveLength(2);
  });

  it("continues scrolling smoothly during sustained constant-speed two-finger dragging, then stops cleanly on release", () => {
    const clock = createTestClock();
    const swipes: SimulatorWheelSwipe[] = [];
    const controller = new SimulatorWheelController({
      onSwipe: (swipe) => {
        swipes.push(swipe);
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    // User holds two fingers down and drags steadily (~600ms at ~12px/frame).
    for (let i = 0; i < 38; i++) {
      const dy = i % 2 === 0 ? 12 : 13;
      controller.onWheel({ deltaX: 0, deltaY: dy, anchorX: 0.5, anchorY: 0.5 });
      clock.advance(16);
    }
    const countBeforeRelease = swipes.length;
    expect(countBeforeRelease).toBeGreaterThanOrEqual(2);

    // User lifts fingers: decaying inertia tail must NOT trigger an extra repeat swipe.
    for (const dy of [9, 7, 5, 4, 3, 2, 1, 1]) {
      controller.onWheel({ deltaX: 0, deltaY: dy, anchorX: 0.5, anchorY: 0.5 });
      clock.advance(16);
    }
    clock.advance(WHEEL_INERTIA_GAP_MS + 50);

    expect(swipes.length).toBe(countBeforeRelease);
  });

  it("locks vertical two-finger scrolls to the Y axis and keeps swipes inside safe edges", () => {
    const clock = createTestClock();
    const swipes: SimulatorWheelSwipe[] = [];
    const controller = new SimulatorWheelController({
      onSwipe: (swipe) => {
        swipes.push(swipe);
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    // Pointer near top edge, scrolling down with small incidental horizontal drift.
    controller.onWheel({ deltaX: 14, deltaY: 160, anchorX: 0.05, anchorY: 0.1 });
    clock.advance(WHEEL_FLUSH_DEBOUNCE_MS);

    expect(swipes).toHaveLength(1);
    const [swipe] = swipes;
    // Axis-locked: no horizontal drift.
    expect(swipe.x1).toBe(swipe.x2);
    // Kept safely away from system edge gestures while preserving full vertical travel.
    expect(swipe.x1).toBeGreaterThanOrEqual(0.14);
    expect(swipe.y1).toBeLessThanOrEqual(0.86);
    expect(swipe.y2).toBeGreaterThanOrEqual(0.14);
    expect(swipe.y1 - swipe.y2).toBeGreaterThan(0.2);
  });

  it("cancels pending timers on dispose", () => {
    const clock = createTestClock();
    const onSwipe = vi.fn();
    const controller = new SimulatorWheelController({
      onSwipe,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    controller.onWheel({ deltaX: 0, deltaY: 100, anchorX: 0.5, anchorY: 0.5 });
    controller.dispose();
    clock.advance(WHEEL_MAX_COLLECT_MS + 100);

    expect(onSwipe).not.toHaveBeenCalled();
  });
});
