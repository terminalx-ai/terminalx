import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

const {
  PRESENCE_THRESHOLD_MS,
  WAKE_GRACE_MS,
  DISMISSAL_STORAGE_KEY,
  computeNotificationPlan,
  isWithinWakeGrace,
  createWakeGraceTracker,
  emitCrossDeviceDismissal,
  subscribeCrossDeviceDismissal,
  parseCrossDeviceDismissal,
  clearDismissalListenersForTest,
} = await import("./attentionPolicy");

beforeEach(() => {
  localStorage.clear();
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  clearDismissalListenersForTest();
});

afterEach(() => {
  clearDismissalListenersForTest();
  vi.restoreAllMocks();
});

describe("attentionPolicy presence router (180s threshold)", () => {
  const now = 1_000_000;

  it("suppresses desktop banners and mobile push when a present visible client is focused on the target pane", () => {
    const plan = computeNotificationPlan({
      allStates: [
        {
          clientId: "main",
          appVisible: true,
          lastActivityAtMs: now - 10_000,
          focusedSessionId: "s1",
          focusedTabId: "t1",
          focusedPaneId: "p1",
        },
      ],
      focusTarget: { sessionId: "s1", tabId: "t1", paneId: "p1" },
      pushEligible: true,
      nowMs: now,
    });

    expect(plan).toEqual({
      inAppRecipientIndex: null,
      desktopRecipientClientId: null,
      shouldPush: false,
      suppressed: true,
      suppressReason: "focused",
    });
  });

  it("does not suppress when the visible client is focused on a different pane or tab", () => {
    const plan = computeNotificationPlan({
      allStates: [
        {
          clientId: "main",
          appVisible: true,
          lastActivityAtMs: now - 5_000,
          focusedSessionId: "s1",
          focusedTabId: "t1",
          focusedPaneId: "p2",
        },
      ],
      focusTarget: { sessionId: "s1", tabId: "t1", paneId: "p1" },
      pushEligible: true,
      nowMs: now,
    });

    expect(plan).toEqual({
      inAppRecipientIndex: 0,
      desktopRecipientClientId: "main",
      shouldPush: false,
      suppressed: false,
      suppressReason: null,
    });
  });

  it("routes only to the most recently active desktop client within 180s and suppresses mobile push", () => {
    const plan = computeNotificationPlan({
      allStates: [
        {
          clientId: "older-desktop",
          appVisible: false,
          lastActivityAtMs: now - 120_000,
          focusedSessionId: "s2",
        },
        {
          clientId: "newest-desktop",
          appVisible: false,
          lastActivityAtMs: now - 15_000,
          focusedSessionId: "s3",
        },
        {
          clientId: "idle-desktop",
          appVisible: false,
          lastActivityAtMs: now - PRESENCE_THRESHOLD_MS - 1,
          focusedSessionId: "s1",
        },
      ],
      focusTarget: { sessionId: "s1" },
      pushEligible: true,
      nowMs: now,
    });

    expect(plan).toEqual({
      inAppRecipientIndex: 1,
      desktopRecipientClientId: "newest-desktop",
      shouldPush: false,
      suppressed: false,
      suppressReason: null,
    });
  });

  it("enforces the exact 180_000ms presence boundary and routes to mobile push when idle > 180s", () => {
    const atBoundary = computeNotificationPlan({
      allStates: [
        {
          clientId: "main",
          appVisible: false,
          lastActivityAtMs: now - PRESENCE_THRESHOLD_MS,
          focusedSessionId: "s2",
        },
      ],
      focusTarget: { sessionId: "s1" },
      pushEligible: true,
      nowMs: now,
    });
    expect(atBoundary.desktopRecipientClientId).toBe("main");
    expect(atBoundary.shouldPush).toBe(false);

    const pastBoundary = computeNotificationPlan({
      allStates: [
        {
          clientId: "main",
          appVisible: true,
          lastActivityAtMs: now - PRESENCE_THRESHOLD_MS - 1,
          focusedSessionId: "s1",
        },
      ],
      focusTarget: { sessionId: "s1" },
      pushEligible: true,
      nowMs: now,
    });
    expect(pastBoundary).toEqual({
      inAppRecipientIndex: null,
      desktopRecipientClientId: null,
      shouldPush: true,
      suppressed: false,
      suppressReason: null,
    });
  });

  it("respects pushEligible=false when all desktop clients are idle", () => {
    const plan = computeNotificationPlan({
      allStates: [],
      focusTarget: { sessionId: "s1" },
      pushEligible: false,
      nowMs: now,
    });
    expect(plan.shouldPush).toBe(false);
    expect(plan.desktopRecipientClientId).toBeNull();
  });

  it("suppresses desktop banners while OS Do Not Disturb is active", () => {
    const plan = computeNotificationPlan({
      allStates: [
        {
          clientId: "main",
          appVisible: false,
          lastActivityAtMs: now - 5_000,
          focusedSessionId: "s2",
        },
      ],
      focusTarget: { sessionId: "s1" },
      pushEligible: true,
      nowMs: now,
      doNotDisturb: true,
    });
    expect(plan).toEqual({
      inAppRecipientIndex: null,
      desktopRecipientClientId: null,
      shouldPush: false,
      suppressed: true,
      suppressReason: "dnd",
    });
  });
});

describe("5s system-wake grace window", () => {
  it("suppresses notification bursts for 5000ms after wake and resumes at 5000ms", () => {
    const wakeAt = 500_000;
    expect(WAKE_GRACE_MS).toBe(5_000);
    expect(isWithinWakeGrace(wakeAt, wakeAt)).toBe(true);
    expect(isWithinWakeGrace(wakeAt + 4_999, wakeAt)).toBe(true);
    expect(isWithinWakeGrace(wakeAt + 5_000, wakeAt)).toBe(false);

    const suppressed = computeNotificationPlan({
      allStates: [],
      focusTarget: { sessionId: "s1" },
      pushEligible: true,
      nowMs: wakeAt + 2_500,
      lastWakeAtMs: wakeAt,
    });
    expect(suppressed).toEqual({
      inAppRecipientIndex: null,
      desktopRecipientClientId: null,
      shouldPush: false,
      suppressed: true,
      suppressReason: "wake_grace",
    });

    const resumed = computeNotificationPlan({
      allStates: [],
      focusTarget: { sessionId: "s1" },
      pushEligible: true,
      nowMs: wakeAt + 5_000,
      lastWakeAtMs: wakeAt,
    });
    expect(resumed.suppressed).toBe(false);
    expect(resumed.shouldPush).toBe(true);
  });

  it("detects sleep/wake clock jumps via observeTick and enforces 5s grace", () => {
    const tracker = createWakeGraceTracker();
    expect(tracker.isSuppressed(10_000)).toBe(false);
    expect(tracker.observeTick(10_000)).toBe(false);
    expect(tracker.observeTick(12_000)).toBe(false);
    // Simulate a 60-second system sleep jump
    expect(tracker.observeTick(72_000)).toBe(true);
    expect(tracker.lastWakeAt()).toBe(72_000);
    expect(tracker.isSuppressed(74_500)).toBe(true);
    expect(tracker.isSuppressed(77_000)).toBe(false);
  });
});

describe("cross-device dismissal events", () => {
  it("notifies listeners, persists dismissal to storage, and clears native OS banners", () => {
    const received: unknown[] = [];
    const unsubscribe = subscribeCrossDeviceDismissal((event) => received.push(event));

    const event = emitCrossDeviceDismissal({
      sessionId: "s-42",
      tabId: "t-7",
      paneId: "p-3",
      sourceDevice: "desktop",
      dismissedAtMs: 123_456,
    });

    expect(event).toEqual({
      type: "dismiss",
      sessionId: "s-42",
      tabId: "t-7",
      paneId: "p-3",
      sourceDevice: "desktop",
      dismissedAtMs: 123_456,
    });
    expect(received).toEqual([event]);
    expect(mocks.invoke).toHaveBeenCalledWith("dismiss_session_notifications", { sessionId: "s-42" });

    const stored = parseCrossDeviceDismissal(localStorage.getItem(DISMISSAL_STORAGE_KEY));
    expect(stored).toEqual(event);

    unsubscribe();
    expect(parseCrossDeviceDismissal("not json")).toBeNull();
    expect(parseCrossDeviceDismissal(JSON.stringify({ type: "other" }))).toBeNull();
  });
});
