import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { TooltipProvider, WithTooltip } from "./tooltip";

afterEach(cleanup);

function Viewer() {
  const [open, setOpen] = useState(true);
  return (
    <TooltipProvider>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Table</DialogTitle>
          <WithTooltip label="Copy table"><button type="button">Copy</button></WithTooltip>
          <WithTooltip label="Download table"><button type="button">Download</button></WithTooltip>
        </DialogContent>
      </Dialog>
    </TooltipProvider>
  );
}

it("closes a dialog with one Escape when it opened with its focus on a button that has a tooltip", () => {
  render(<Viewer />);
  screen.getByRole("dialog", { name: "Table" });
  fireEvent.focus(screen.getByRole("button", { name: "Copy" }), { relatedTarget: document.body });
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("still names a button of the dialog that the reader moves to with the keyboard", () => {
  render(<Viewer />);
  fireEvent.focus(screen.getByRole("button", { name: "Download" }), { relatedTarget: screen.getByRole("button", { name: "Copy" }) });
  expect(screen.getByRole("tooltip").textContent).toContain("Download table");
});

it("still names a button outside any dialog when it is focused", () => {
  render(<TooltipProvider><WithTooltip label="Show panel"><button type="button">Panel</button></WithTooltip></TooltipProvider>);
  fireEvent.focus(screen.getByRole("button", { name: "Panel" }));
  expect(screen.getByRole("tooltip").textContent).toContain("Show panel");
});
