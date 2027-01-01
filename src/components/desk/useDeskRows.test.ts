import { describe, expect, it } from "vitest";
import type { DeskThing } from "@/lib/desk";
import { CLOSES_IN_MS, nextRows, SETTLED_FOR_MS, type DeskRowEntry } from "./useDeskRows";

const thing = (id: string) => ({ id }) as DeskThing;
const FREE = { pointer: false, keyboard: false };
const POINTER = { pointer: true, keyboard: false };
const KEYBOARD = { pointer: false, keyboard: true };
const ids = (rows: readonly DeskRowEntry<DeskThing>[]) => rows.map((row) => (row.goneAt === null ? row.id : row.closingAt !== undefined ? `-${row.id}` : `(${row.id})`));

describe("the rows of the queue on screen", () => {
  const [a, b, c] = [thing("a"), thing("b"), thing("c")];
  const rows = nextRows<DeskThing>([], [a, b], FREE, 0);

  it("follow the queue while nobody is in it", () => {
    expect(ids(nextRows(rows, [c, b, a], FREE, 1))).toEqual(["c", "b", "a"]);
  });

  it("keep their order under the pointer and in the keyboard's hands, and take new ones at the end", () => {
    expect(ids(nextRows(rows, [c, b, a], POINTER, 1))).toEqual(["a", "b", "c"]);
    expect(ids(nextRows(rows, [c, b, a], KEYBOARD, 1))).toEqual(["a", "b", "c"]);
  });

  it("keep the place of one that was settled, so that the next never comes under the same press", () => {
    const settled = nextRows(rows, [b], FREE, 100);
    expect(ids(settled)).toEqual(["(a)", "b"]);
    expect(ids(nextRows(settled, [b], FREE, 100 + SETTLED_FOR_MS - 1))).toEqual(["(a)", "b"]);
    const closing = nextRows(settled, [b], FREE, 100 + SETTLED_FOR_MS);
    expect(ids(closing)).toEqual(["-a", "b"]);
    // Once it closes it goes, also when a pointer comes: it would open again under it.
    expect(ids(nextRows(closing, [b], POINTER, 100 + SETTLED_FOR_MS + CLOSES_IN_MS))).toEqual(["b"]);
    // With Reduce Motion it goes at once.
    expect(ids(nextRows(settled, [b], FREE, 100 + SETTLED_FOR_MS, 0))).toEqual(["b"]);
  });

  it("keep it for as long as the pointer is there, but not for the keyboard, which no row can slide under", () => {
    const settled = nextRows(rows, [b], POINTER, 100);
    expect(ids(nextRows(settled, [b], POINTER, 100_000))).toEqual(["(a)", "b"]);
    expect(ids(nextRows(settled, [b], KEYBOARD, 100_000, 0))).toEqual(["b"]);
  });

  it("go at once when they have nothing to say, but not from under the pointer", () => {
    expect(ids(nextRows(rows, [b], FREE, 100, CLOSES_IN_MS, () => false))).toEqual(["b"]);
    expect(ids(nextRows(rows, [b], POINTER, 100, CLOSES_IN_MS, () => false))).toEqual(["(a)", "b"]);
  });

  it("wait again when the same chat asks the next thing", () => {
    expect(ids(nextRows(nextRows(rows, [b], POINTER, 100), [a, b], POINTER, 200))).toEqual(["a", "b"]);
  });

  it("are the same rows while nothing changed", () => {
    expect(nextRows(rows, [a, b], FREE, 5)).toBe(rows);
  });
});
