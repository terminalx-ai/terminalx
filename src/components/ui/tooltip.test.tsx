import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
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

it("closes a dialog with one Escape while the pointer rests on one of its buttons", () => {
  vi.useFakeTimers();
  try {
    render(<Viewer />);
    fireEvent.pointerMove(screen.getByRole("button", { name: "Download" }));
    act(() => void vi.advanceTimersByTime(600));
    expect(screen.getByRole("tooltip").textContent).toContain("Download table");
    const heard = vi.fn();
    window.addEventListener("keydown", heard);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    window.removeEventListener("keydown", heard);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    // The one key the reader pressed, not a second made for the dialog.
    expect(heard).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])("does not open once the pointer has left, also when it leaves just as the tooltip is due (over controls: %s)", (overControls) => {
  vi.useFakeTimers();
  try {
    render(<TooltipProvider><WithTooltip label="New tab" overControls={overControls}><button type="button">Add</button></WithTooltip></TooltipProvider>);
    const button = screen.getByRole("button", { name: "Add" });
    fireEvent.pointerMove(button);
    // Due and left in one go: nothing is drawn between the two.
    act(() => {
      vi.advanceTimersByTime(700);
      button.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    // It opens as ever for a pointer that stays.
    fireEvent.pointerMove(button);
    act(() => { vi.advanceTimersByTime(700); });
    expect(screen.getByRole("tooltip").textContent).toBe("New tab");
  } finally {
    vi.useRealTimers();
  }
});

it("closes only the tooltip with an Escape outside any dialog", () => {
  render(<TooltipProvider><WithTooltip label="Show panel"><button type="button">Panel</button></WithTooltip></TooltipProvider>);
  const button = screen.getByRole("button", { name: "Panel" });
  fireEvent.focus(button);
  expect(fireEvent.keyDown(button, { key: "Escape" })).toBe(false);
  expect(screen.queryByRole("tooltip")).toBeNull();
});
