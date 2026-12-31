// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useCallback, useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { placePill } from "@/components/ui/AddToChatPill";
import { quoteSelection } from "@/lib/selectionQuote";
import { documentSelection, SelectionToChat } from "./SelectionToChat";

const add = vi.fn();
function Pane({ enabled = true }: { enabled?: boolean }) {
  const frame = useRef<HTMLDivElement>(null);
  const read = useCallback(() => documentSelection(frame.current, "[data-turn-reply]", quoteSelection), []);
  return (
    <div ref={frame} data-testid="frame">
      <p>My own question</p>
      <div data-turn-reply><p>The first reason.</p><p>The second reason.</p></div>
      <SelectionToChat frame={frame} read={read} onAdd={add} enabled={enabled} />
    </div>
  );
}
const select = (from: string, to = from) => act(() => {
  const range = document.createRange();
  range.setStart(screen.getByText(from).firstChild!, 0);
  const end = screen.getByText(to).firstChild!;
  range.setEnd(end, end.textContent!.length);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
});
const pill = () => screen.queryByRole("button", { name: "Add to chat" });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });

beforeEach(() => {
  add.mockReset();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 400, 500));
  Range.prototype.getClientRects = function () { return [new DOMRect(10, 100, 80, 16)] as unknown as DOMRectList; };
});
afterEach(() => { cleanup(); window.getSelection()?.removeAllRanges(); vi.restoreAllMocks(); });

it("offers to add what is selected in a reply, and adds it as a quote", async () => {
  render(<Pane />);
  await settle();
  expect(pill()).toBeNull();
  select("The first reason.");
  await waitFor(() => expect(pill()).not.toBeNull());
  // The press keeps the selection and the focus where they are.
  expect(fireEvent.mouseDown(pill()!)).toBe(false);
  fireEvent.click(pill()!);
  expect(add).toHaveBeenCalledExactlyOnceWith("> The first reason.");
  await settle();
  expect(pill()).toBeNull();
});

it("adds it with its keys too", async () => {
  render(<Pane />);
  select("The second reason.");
  await waitFor(() => expect(pill()).not.toBeNull());
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "L", code: "KeyL", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true })); });
  expect(add).toHaveBeenCalledExactlyOnceWith("> The second reason.");
});

it("offers nothing for the reader's own words, while the pointer still selects, or without a message box", async () => {
  const view = render(<Pane />);
  select("My own question");
  await settle();
  expect(pill()).toBeNull();
  fireEvent.pointerDown(screen.getByText("The first reason."));
  select("The first reason.");
  await settle();
  expect(pill()).toBeNull();
  fireEvent.pointerUp(window);
  await waitFor(() => expect(pill()).not.toBeNull());
  view.rerender(<Pane enabled={false} />);
  expect(pill()).toBeNull();
});

it("keeps the pill inside its frame: under the last line, above the first when there is no room, never under the footer", () => {
  const frame = { left: 100, top: 50, width: 300, height: 400 };
  const size = { width: 140, height: 28 };
  expect(placePill({ top: 90 }, { bottom: 110, right: 350 }, frame, size)).toEqual({ left: 110, top: 66 });
  expect(placePill({ top: 90 }, { bottom: 110, right: 120 }, frame, size)).toEqual({ left: 8, top: 66 });
  expect(placePill({ top: 400 }, { bottom: 440, right: 350 }, frame, size)).toEqual({ left: 110, top: 316 });
  expect(placePill({ top: 300 }, { bottom: 320, right: 350 }, frame, size, 150)).toEqual({ left: 110, top: 214 });
});
