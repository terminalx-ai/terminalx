import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Dialog, DialogContent, DialogDescription, DialogScrollArea, DialogTitle } from "./dialog";

afterEach(cleanup);

const open = (layout: "page" | "pinned") =>
  render(
    <Dialog open>
      <DialogContent layout={layout}>
        <DialogTitle>Tasks</DialogTitle>
        <DialogDescription>What runs</DialogDescription>
        <DialogScrollArea aria-label="List" className="flex-1">Content</DialogScrollArea>
      </DialogContent>
    </Dialog>,
  );

describe("a pinned dialog", () => {
  // Nothing here lays out, and the WebKit of our layout checks is newer than the one in macOS 26.5: there the 0% of
  // `flex-1` was taken for zero in a box as tall as its content, and 32 pixels of a whole form were left.
  it("lets its parts start from their content, which Safari needs in a box as tall as its content", () => {
    open("pinned");
    expect(screen.getByRole("dialog").className.split(" ")).toEqual(expect.arrayContaining(["flex", "flex-col", "h-fit", "*:basis-auto"]));
  });

  it("leaves a dialog that scrolls as a whole alone", () => {
    open("page");
    expect(screen.getByRole("dialog").className).not.toContain("basis-auto");
  });
});
