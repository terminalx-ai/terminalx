import { expect, it } from "vitest";
import { menuPlace } from "./menuPlace";

it("opens a menu under its button where it fits", () => {
  expect(menuPlace({ top: 100, bottom: 130 }, 800, 320)).toEqual({ top: 136, maxHeight: 652 });
});

it("opens upwards when there is no room below, and stays inside the window", () => {
  const place = menuPlace({ top: 600, bottom: 630 }, 700, 320);
  expect(place).toEqual({ bottom: 106, maxHeight: 582 });
  // Its lower edge is above the button, its upper edge inside the window.
  expect(700 - place.bottom!).toBeLessThan(600);
  expect(700 - place.bottom! - place.maxHeight).toBe(12);
});

it("takes the side with more room in a window too small for either", () => {
  expect(menuPlace({ top: 120, bottom: 150 }, 400, 320)).toEqual({ top: 156, maxHeight: 232 });
  expect(menuPlace({ top: 220, bottom: 250 }, 400, 320)).toEqual({ bottom: 186, maxHeight: 202 });
});
