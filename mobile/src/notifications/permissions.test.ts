import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  os: "android",
  calls: [] as string[],
  permission: { granted: false, status: "undetermined" } as { granted: boolean; status: string },
}));

vi.mock("react-native", () => ({ Linking: { openSettings: async () => undefined }, Platform: { get OS() { return fake.os; } } }));
vi.mock("expo-notifications", () => ({
  AndroidImportance: { DEFAULT: 3, HIGH: 4 },
  getPermissionsAsync: async () => fake.permission,
  requestPermissionsAsync: async () => { fake.calls.push("request"); fake.permission = { granted: true, status: "granted" }; return fake.permission; },
  setNotificationChannelAsync: async (id: string) => { fake.calls.push(`channel:${id}`); return null; },
}));

const { requestNotificationPermission } = await import("./permissions");

beforeEach(() => {
  fake.calls = [];
  fake.permission = { granted: false, status: "undetermined" };
});

describe("asking to notify", () => {
  it("on Android, makes the channels before asking: Android 13 shows the prompt only once a channel exists", async () => {
    fake.os = "android";
    await expect(requestNotificationPermission()).resolves.toBe("granted");
    const asked = fake.calls.indexOf("request");
    expect(asked).toBeGreaterThan(0);
    expect(fake.calls.slice(0, asked)).toEqual(expect.arrayContaining(["channel:alerts", "channel:quiet", "channel:terminalx_session_alerts"]));
  });

  it("on iOS, asks without making channels", async () => {
    fake.os = "ios";
    await expect(requestNotificationPermission()).resolves.toBe("granted");
    expect(fake.calls).toEqual(["request"]);
  });

  it("does not ask again once answered", async () => {
    fake.os = "android";
    fake.permission = { granted: false, status: "denied" };
    await expect(requestNotificationPermission()).resolves.toBe("denied");
    expect(fake.calls).not.toContain("request");
  });
});
