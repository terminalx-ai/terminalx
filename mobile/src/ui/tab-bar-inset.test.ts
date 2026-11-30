import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
const { newSessionInBar, sheetModalInsets, tabBarHeight } = await import("./tab-bar-inset");

describe("the tab bar's room at a tab's foot", () => {
  it("leaves room on iOS, where the bar floats over the content", () => {
    expect(tabBarHeight(34, "ios")).toBe(96);
    expect(tabBarHeight(0, "ios")).toBe(74);
  });

  it("leaves none on Android, where each tab is laid out above its bar", () => {
    expect(tabBarHeight(48, "android")).toBe(0);
  });
});

describe("New session in the bar", () => {
  it("is in the bar on iOS, and on Android is on the Sessions page, the bar holding five at most", () => {
    expect(newSessionInBar("ios")).toBe(true);
    expect(newSessionInBar("android")).toBe(false);
  });
});

describe("a page-sheet modal's safe area", () => {
  it("keeps the status and navigation bars clear on Android, where it is full screen", () => {
    expect(sheetModalInsets({ top: 24, bottom: 48 }, "android")).toEqual({ top: 24, bottom: 48 });
  });

  it("needs none on iOS, where it is a sheet below the status bar", () => {
    expect(sheetModalInsets({ top: 59, bottom: 34 }, "ios")).toEqual({ top: 0, bottom: 0 });
  });
});
