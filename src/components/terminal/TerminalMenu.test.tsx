import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clipboard = vi.hoisted(() => ({ copyTerminalSelection: vi.fn(), pasteClipboardIntoTerminal: vi.fn() }));
const term = vi.hoisted(() => ({ modes: { mouseTrackingMode: "none" }, options: { disableStdin: false }, hasSelection: vi.fn(() => false), selectAll: vi.fn(), focus: vi.fn() }));
vi.mock("@/lib/terminalClipboard", () => clipboard);
vi.mock("@/lib/api", () => ({ pty: {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@/lib/terminal", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/terminal")>()), peekInstance: () => ({ term }) }));

import { TerminalMenu } from "./TerminalMenu";

const open = (init = {}, onClear?: () => void) => {
  render(<TerminalMenu id="p1" onClear={onClear}><div data-testid="screen" /></TerminalMenu>);
  fireEvent.contextMenu(screen.getByTestId("screen"), init);
};
const item = (name: RegExp) => screen.getByRole("menuitem", { name });
const names = () => screen.getAllByRole("menuitem").map((node) => node.textContent?.replace(/(Ctrl|⌘).*$/, "").trim());

beforeEach(() => {
  vi.clearAllMocks();
  term.modes.mouseTrackingMode = "none";
  term.options.disableStdin = false;
  term.hasSelection.mockReturnValue(false);
});
afterEach(cleanup);

describe("a terminal's right-click menu", () => {
  it("copies the selection, pastes, selects all and clears", () => {
    term.hasSelection.mockReturnValue(true);
    const clear = vi.fn();
    open({}, clear);
    expect(names()).toEqual(["Copy", "Paste", "Select all", "Clear"]);
    fireEvent.click(item(/^Copy/));
    expect(clipboard.copyTerminalSelection).toHaveBeenCalledWith(term);
    for (const [name, called] of [[/^Paste/, clipboard.pasteClipboardIntoTerminal], [/^Select all/, term.selectAll], [/^Clear/, clear]] as const) {
      fireEvent.contextMenu(screen.getByTestId("screen"));
      fireEvent.click(item(name));
      expect(called).toHaveBeenCalledTimes(1);
    }
  });

  it("offers no Copy without a selection, no Clear for a live screen and no Paste where nothing can be typed", () => {
    term.options.disableStdin = true;
    open();
    expect(names()).toEqual(["Copy", "Select all"]);
    expect(item(/^Copy/).getAttribute("aria-disabled")).toBe("true");
  });

  it("leaves the right click to a program that reads the mouse, unless Shift is held", () => {
    term.modes.mouseTrackingMode = "vt200";
    open();
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.contextMenu(screen.getByTestId("screen"), { shiftKey: true });
    expect(screen.getByRole("menu")).toBeTruthy();
  });
});
