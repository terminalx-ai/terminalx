import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as NotificationsType from "expo-notifications";
import {
  DISMISSAL_TTL_MS,
  dismissAnsweredNotice,
  dismissDeliveredNotificationsForSession,
  handleCrossDeviceAcknowledgement,
  rememberDismissals,
  resetDismissalLedgerCache,
  wasDismissed,
} from "./dismissal";
import {
  foregroundNotificationBehavior,
  getActiveNotificationTarget,
  setActiveNotificationTarget,
} from "./local";

const fake = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  presented: [] as NotificationsType.Notification[],
  dismissed: [] as string[],
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => fake.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => { fake.storage.set(key, value); },
    removeItem: async (key: string) => { fake.storage.delete(key); },
    getAllKeys: async () => [...fake.storage.keys()],
  },
}));

vi.mock("react-native", () => ({
  Linking: { openSettings: vi.fn(async () => undefined) },
  Platform: { OS: "ios" },
}));

vi.mock("expo-notifications", () => ({
  IosAuthorizationStatus: { PROVISIONAL: 3 },
  setNotificationHandler: vi.fn(),
  getPermissionsAsync: async () => ({ granted: true, status: "granted" }),
  requestPermissionsAsync: async () => ({ granted: true, status: "granted" }),
  scheduleNotificationAsync: vi.fn(async () => "notif-id"),
  getPresentedNotificationsAsync: vi.fn(async () => fake.presented),
  dismissNotificationAsync: vi.fn(async (id: string) => { fake.dismissed.push(id); }),
  AndroidImportance: { DEFAULT: 3, HIGH: 4 },
  setNotificationChannelAsync: vi.fn(async () => null),
}));

function makeNotification(
  identifier: string,
  options: {
    data?: Record<string, unknown>;
    threadIdentifier?: string;
    pushPayload?: Record<string, unknown>;
  } = {},
): NotificationsType.Notification {
  return {
    date: Date.now(),
    request: {
      identifier,
      content: {
        title: "Agent update",
        subtitle: null,
        body: "Finished task",
        data: options.data ?? {},
        sound: "default",
        ...(options.threadIdentifier ? { threadIdentifier: options.threadIdentifier } : {}),
      } as NotificationsType.NotificationContent,
      trigger: options.pushPayload
        ? ({ type: "push", payload: options.pushPayload } as unknown as NotificationsType.NotificationTrigger)
        : null,
    },
  };
}

beforeEach(() => {
  fake.storage.clear();
  fake.presented = [];
  fake.dismissed = [];
  resetDismissalLedgerCache();
  setActiveNotificationTarget(null);
});

describe("foregroundNotificationBehavior", () => {
  it("suppresses banner, list, and sound ONLY for the exact active session on screen", () => {
    const incoming = makeNotification("n-1", {
      data: { hostId: "mac-1", sessionId: "sess-a", tabId: "tab-1" },
      threadIdentifier: "mac-1:sess-a",
    });
    const behavior = foregroundNotificationBehavior(incoming, {
      hostId: "mac-1",
      sessionId: "sess-a",
      tabId: "tab-1",
    });
    expect(behavior).toEqual({
      shouldShowBanner: false,
      shouldShowList: false,
      shouldPlaySound: false,
      shouldSetBadge: false,
    });
  });

  it("does NOT suppress notifications for OTHER sessions while the app is foregrounded", () => {
    const incoming = makeNotification("n-2", {
      data: { hostId: "mac-1", sessionId: "sess-b", tabId: "tab-1" },
      threadIdentifier: "mac-1:sess-b",
    });
    const behavior = foregroundNotificationBehavior(incoming, {
      hostId: "mac-1",
      sessionId: "sess-a",
      tabId: "tab-1",
    });
    expect(behavior).toEqual({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    });
  });

  it("does NOT suppress when hostId or tabId differs from the active screen", () => {
    const differentHost = makeNotification("n-3", {
      data: { hostId: "mac-2", sessionId: "sess-a", tabId: "tab-1" },
    });
    expect(
      foregroundNotificationBehavior(differentHost, { hostId: "mac-1", sessionId: "sess-a", tabId: "tab-1" }).shouldShowBanner,
    ).toBe(true);

    const differentTab = makeNotification("n-4", {
      data: { hostId: "mac-1", sessionId: "sess-a", tabId: "tab-2" },
    });
    expect(
      foregroundNotificationBehavior(differentTab, { hostId: "mac-1", sessionId: "sess-a", tabId: "tab-1" }).shouldShowBanner,
    ).toBe(true);
  });

  it("suppresses matching remote iOS push payloads and respects silent flag on non-suppressed alerts", () => {
    const remotePush = makeNotification("n-5", {
      pushPayload: { hostId: "mac-1", sessionId: "sess-a" },
    });
    expect(
      foregroundNotificationBehavior(remotePush, { hostId: "mac-1", sessionId: "sess-a" }).shouldShowBanner,
    ).toBe(false);

    const silentOther = makeNotification("n-6", {
      data: { hostId: "mac-1", sessionId: "sess-other", silent: true },
    });
    expect(
      foregroundNotificationBehavior(silentOther, { hostId: "mac-1", sessionId: "sess-a" }),
    ).toEqual({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
    });
  });

  it("updates active target and clears already-delivered notifications for that session", async () => {
    fake.presented = [
      makeNotification("n-a1", { data: { hostId: "mac-1", sessionId: "sess-a" }, threadIdentifier: "mac-1:sess-a" }),
      makeNotification("n-b1", { data: { hostId: "mac-1", sessionId: "sess-b" }, threadIdentifier: "mac-1:sess-b" }),
    ];
    setActiveNotificationTarget({ hostId: "mac-1", sessionId: "sess-a" });
    expect(getActiveNotificationTarget()).toEqual({ hostId: "mac-1", sessionId: "sess-a" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.dismissed).toEqual(["n-a1"]);
  });
});

describe("cross-device notification dismissal", () => {
  it("records monotonic sequence fences, persists across cache reloads, and expires after TTL", async () => {
    const t0 = 1_700_000_000_000;
    await rememberDismissals(
      [
        { hostId: "mac-1", notificationId: "sess-a", epoch: "ep-1", seq: 10 },
        { hostId: "mac-1", notificationId: "sess-a", epoch: "ep-1", seq: 4 },
      ],
      t0,
    );

    resetDismissalLedgerCache();
    expect(await wasDismissed({ hostId: "mac-1", notificationId: "sess-a", epoch: "ep-1", seq: 8 }, t0 + 1000)).toBe(true);
    expect(await wasDismissed({ hostId: "mac-1", notificationId: "sess-a", epoch: "ep-1", seq: 10 }, t0 + 1000)).toBe(true);
    expect(await wasDismissed({ hostId: "mac-1", notificationId: "sess-a", epoch: "ep-1", seq: 11 }, t0 + 1000)).toBe(false);
    expect(await wasDismissed({ hostId: "mac-1", notificationId: "sess-a", epoch: "ep-2", seq: 1 }, t0 + 1000)).toBe(false);
    // Expired past 24h TTL
    expect(
      await wasDismissed({ hostId: "mac-1", notificationId: "sess-a", epoch: "ep-1", seq: 8 }, t0 + DISMISSAL_TTL_MS + 1),
    ).toBe(false);
  });

  it("clears only matching OS tray notifications when a session is acknowledged on another device", async () => {
    fake.presented = [
      makeNotification("id-1", { data: { hostId: "mac-1", sessionId: "sess-a", tabId: "t-1" } }),
      makeNotification("id-2", { data: { hostId: "mac-1", sessionId: "sess-a", tabId: "t-2" } }),
      makeNotification("id-3", { data: { hostId: "mac-1", sessionId: "sess-b", tabId: "t-1" } }),
      makeNotification("id-4", { pushPayload: { hostId: "mac-1", sessionId: "sess-a" } }),
    ];

    const result = await handleCrossDeviceAcknowledgement({
      hostId: "mac-1",
      sessionId: "sess-a",
      epoch: "ep-1",
      seq: 42,
    });

    expect(result.recordedCount).toBe(1);
    expect(result.dismissedIds).toEqual(["id-1", "id-2", "id-4"]);
    expect(fake.dismissed).toEqual(["id-1", "id-2", "id-4"]);
    expect(await wasDismissed({ hostId: "mac-1", notificationId: "sess-a", epoch: "ep-1", seq: 42 })).toBe(true);
  });

  it("matches by threadIdentifier even when payload data is minimal", async () => {
    fake.presented = [
      makeNotification("id-thread", { threadIdentifier: "mac-1:sess-z" }),
      makeNotification("id-other", { threadIdentifier: "mac-1:sess-y" }),
    ];
    const dismissed = await dismissDeliveredNotificationsForSession({ sessionId: "sess-z" });
    expect(dismissed).toEqual(["id-thread"]);
  });
});

it("takes only the answered request's notice away, not the others of its session", async () => {
  fake.presented = ["r1", "r2"].map((requestId) => makeNotification(`id-${requestId}`, { data: { hostId: "mac-1", sessionId: "sess-a", tabId: "t", requestId } }));
  fake.presented.push(makeNotification("other-tab", { data: { hostId: "mac-1", sessionId: "sess-a", tabId: "u", requestId: "r1" } }));
  fake.dismissed = [];
  await dismissAnsweredNotice({ hostId: "mac-1", tabId: "t", sessionId: "sess-a", requestId: "r1" });
  expect(fake.dismissed).toEqual(["id-r1"]);
});

it("dismisses answered session and bot notices created under stricter lock-screen privacy modes", async () => {
  const { present } = await import("./filter");
  const { defaultSettings } = await import("./model");
  for (const show of ["sessionName", "nothing"] as const) {
    const settings = { ...defaultSettings(), allow: true, lockScreen: { show, sound: true } };
    const approval = present(settings, "mac-1", "Studio", {
      seq: 1, epoch: "e", kind: "approval", title: "Needs approval", body: "Run: rm -rf /tmp/x",
      sessionId: "sess-a", tabId: "t-1", approval: { requestId: "req-42" },
    });
    const bot = present(settings, "mac-1", "Studio", {
      seq: 2, epoch: "e", kind: "bot_question", title: "Bot asks", body: "Deploy?",
      sessionId: "home", tabId: "t", botQuestion: { botId: "ada", number: 7, question: "q-9", answers: ["Yes", "No"], recommended: 0 },
    });
    fake.presented = [
      makeNotification(`approval-${show}`, { data: approval.data as Record<string, unknown> }),
      makeNotification(`bot-${show}`, { data: bot.data as Record<string, unknown> }),
    ];
    fake.dismissed = [];
    await dismissAnsweredNotice({ hostId: "mac-1", sessionId: "sess-a", tabId: "t-1", requestId: "req-42" });
    await dismissAnsweredNotice({ hostId: "mac-1", sessionId: "", tabId: "ada", requestId: JSON.stringify([7, "q-9"]) });
    expect(fake.dismissed).toEqual([`approval-${show}`, `bot-${show}`]);
  }
});
