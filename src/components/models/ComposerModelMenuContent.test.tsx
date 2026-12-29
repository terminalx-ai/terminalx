import { describe, expect, it } from "vitest";
import { placeModelMenu } from "./ComposerModelMenuContent";

const button = (top: number) => ({ top, bottom: top + 28 });

describe("placeModelMenu", () => {
  it("opens above the button wherever the composer stands, also with more room below", () => {
    // A running chat's composer, the new-session box in two windows, and one with a long prompt.
    for (const [top, height] of [[840, 900], [364, 711], [510, 841], [300, 900]]) {
      expect(placeModelMenu(button(top), height).side).toBe("top");
    }
  });

  it("is never taller than the room on its side, so it has no reason to flip", () => {
    expect(placeModelMenu(button(364), 711)).toEqual({ side: "top", maxHeight: 348 });
  });

  it("opens below only when there is no usable room above and more below", () => {
    expect(placeModelMenu(button(80), 700)).toEqual({ side: "bottom", maxHeight: 576 });
    // Neither side is usable: it stays above when that is the larger one.
    expect(placeModelMenu(button(150), 250).side).toBe("top");
  });

  it("keeps the side it opened on while the window is resized", () => {
    expect(placeModelMenu(button(80), 700, "top")).toEqual({ side: "top", maxHeight: 64 });
  });
});
