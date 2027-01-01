import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { MARK_BOX, MARK_STROKES, markAt } from "./terminalx-mark";

// PRO-578: the phone draws the mark from the in-app own source, not by eye.
const source = readFileSync(new URL("../../../resources/icon-source/logo.svg", import.meta.url), "utf8");
const attribute = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

it("draws the paths of the in-app source drawing", () => {
  const root = /<svg[^>]*>/.exec(source)![0];
  expect(attribute(root, "viewBox")).toBe(MARK_BOX.join(" "));
  expect(attribute(root, "fill")).toBe("none");
  const paths = [...source.split("<defs>")[0].matchAll(/<path[^>]*>/g)].map(([tag]) => ({
    d: attribute(tag, "d"),
    width: Number(attribute(tag, "stroke-width")),
    opacity: Number(attribute(tag, "opacity") ?? 1),
    cap: attribute(root, "stroke-linecap"),
  }));
  expect(paths.map(({ cap }) => cap)).toEqual(["square", "square", "square"]);
  expect(paths.map(({ d, width, opacity }) => ({ d, width, opacity }))).toEqual(MARK_STROKES.map((stroke) => ({ ...stroke })));
});

it("uses opaque crosses and whole underline rows in small tiles", () => {
  for (const size of [16, 24]) {
    const { box, strokes } = markAt(size);
    expect(box).toBe(`0 0 ${size} ${size}`);
    expect(strokes[2].opacity).toBe(1);
    const line = strokes[1];
    const y = Number(line.d.split(" ")[1].split("H")[0]);
    expect(Number.isInteger(y - line.width / 2)).toBe(true);
    expect(Number.isInteger(y + line.width / 2)).toBe(true);
  }
  expect(markAt(32).strokes[2].opacity).toBe(0.8);
});
