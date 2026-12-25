import { expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ ScrollView: () => null, View: () => null, StyleSheet: { create: (styles: unknown) => styles } }));

import { namesFit } from "./ChipStrip";

it("gives the same answer with the name drawn and without, so that it does not come and go", () => {
  // 150 pt of chips and 24 after them, and 70 for the last with its name.
  for (const room of [180, 239, 242, 300]) {
    const drawn = namesFit({ room, chips: 150 + 24 + 12 + 70, last: 70, named: true });
    const marked = namesFit({ room, chips: 150 + 24, last: 70, named: false });
    expect([room, drawn, marked]).toEqual([room, room >= 240, room >= 240]);
  }
  // Between the two it stays as it is, whichever that is.
  expect([true, false].map((named) => namesFit({ room: 241, chips: 150 + 24 + (named ? 12 + 70 : 0), last: 70, named }))).toEqual([true, false]);
});
