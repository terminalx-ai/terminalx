import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { FileChip } from "./FileChip";

afterEach(cleanup);

const outline = (el: Element) => [...el.classList].filter((c) => /^(border|ring)(-|$)/.test(c));

it("draws a composer file chip with a fill and no outline, refused or not", () => {
  render(<>
    <FileChip name="notes.md" />
    <FileChip name="setup.exe" refused="Not allowed" />
  </>);
  const [plain, refused] = screen.getAllByTestId("file-chip");
  expect(outline(plain)).toEqual([]);
  expect(plain.className).toContain("bg-veil-strong");
  expect(outline(refused)).toEqual([]);
  expect(refused.className).toContain("bg-destructive/12");
});
