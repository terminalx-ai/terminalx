import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "ios" }, StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: {} }, View: "View" }));
const { edgeFadeBlurs } = await import("./EdgeFade");

describe("the fade under a bar", () => {
  it("blurs on iOS, and on Android only fades to the page's colour", () => {
    expect(edgeFadeBlurs("ios")).toBe(true);
    expect(edgeFadeBlurs("android")).toBe(false);
  });
});
