import { afterEach, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./menu";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { TooltipProvider, WithTooltip } from "./tooltip";

afterEach(cleanup);

// Radix moves focus on close a task later.
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

// G7: a picker closed with the pointer must not send focus back to its tooltip-wrapped trigger
// (the tooltip would open there and stay); closed from the keyboard, focus goes back as usual.
function Menu() {
  return (
    <TooltipProvider>
      <DropdownMenu>
        <WithTooltip label="Model">
          <DropdownMenuTrigger asChild><button type="button">Pick model</button></DropdownMenuTrigger>
        </WithTooltip>
        <DropdownMenuContent><DropdownMenuItem>Opus</DropdownMenuItem></DropdownMenuContent>
      </DropdownMenu>
      <Popover>
        <WithTooltip label="Context">
          <PopoverTrigger asChild><button type="button">Context</button></PopoverTrigger>
        </WithTooltip>
        <PopoverContent label="Context window">Details</PopoverContent>
      </Popover>
    </TooltipProvider>
  );
}

it("returns focus to a menu's trigger after a keyboard close only", async () => {
  render(<Menu />);
  const trigger = screen.getByRole("button", { name: "Pick model" });
  // Keyboard: open and close with keys, focus returns.
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
  const item = await screen.findByRole("menuitem", { name: "Opus" });
  fireEvent.keyDown(item, { key: "Escape" });
  await settle();
  expect(document.activeElement).toBe(trigger);

  // Pointer: open, choose with the pointer; focus does not go back to the trigger.
  fireEvent.keyDown(trigger, { key: "Enter" });
  const again = await screen.findByRole("menuitem", { name: "Opus" });
  fireEvent.pointerDown(again);
  await act(async () => { fireEvent.click(again); });
  await settle();
  expect(screen.queryByRole("menuitem")).toBeNull();
  expect(document.activeElement).not.toBe(trigger);
});

it("returns focus to a popover's trigger after a keyboard close only", async () => {
  render(<Menu />);
  const trigger = screen.getByRole("button", { name: "Context" });
  fireEvent.click(trigger);
  const close = await screen.findByRole("button", { name: "Close Context window" });
  fireEvent.pointerDown(close);
  await act(async () => { fireEvent.click(close); });
  await settle();
  expect(screen.queryByText("Details")).toBeNull();
  expect(document.activeElement).not.toBe(trigger);

  trigger.focus();
  fireEvent.click(trigger);
  const content = await screen.findByText("Details");
  fireEvent.keyDown(content, { key: "Escape" });
  await settle();
  expect(document.activeElement).toBe(trigger);
});
