import { describe, expect, it } from "vitest";
import { currentSubview, popSubview, pushSubview, type PaletteSubview } from "./commandPaletteStack";

describe("command palette sub-view stack (PRO-197)", () => {
  it("starts empty and peeks null", () => {
    expect(currentSubview([])).toBeNull();
    expect(popSubview([])).toEqual({ stack: [], popped: null });
  });

  it("pushes and pops multiple levels in LIFO order", () => {
    const move: PaletteSubview = { kind: "move", sessionIds: ["s1"], returnScope: "actions", returnQuery: "" };
    const confirm: PaletteSubview = { kind: "confirm-remove", sessionId: "s1", returnScope: "sessions", returnQuery: "api" };

    const s1 = pushSubview([], move);
    expect(currentSubview(s1)).toEqual(move);

    const s2 = pushSubview(s1, confirm);
    expect(s2).toHaveLength(2);
    expect(currentSubview(s2)).toEqual(confirm);

    const p1 = popSubview(s2);
    expect(p1.popped).toEqual(confirm);
    expect(currentSubview(p1.stack)).toEqual(move);

    const p2 = popSubview(p1.stack);
    expect(p2.popped).toEqual(move);
    expect(currentSubview(p2.stack)).toBeNull();
  });
});
