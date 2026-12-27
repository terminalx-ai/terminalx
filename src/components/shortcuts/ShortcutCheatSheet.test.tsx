import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setPrefs } from "@/lib/prefs";
import { ShortcutCheatSheet } from "./ShortcutCheatSheet";

vi.mock("@/icons", () =>
  new Proxy(
    {},
    {
      has: () => true,
      get: (_, prop) =>
        prop === "then" || typeof prop === "symbol"
          ? undefined
          : prop === "__esModule"
            ? true
            : (props: Record<string, unknown>) => <svg {...props} />,
    },
  ),
);

beforeEach(() => {
  localStorage.clear();
  setPrefs({ shortcuts: {} });
});

afterEach(cleanup);

describe("PRO-138 ShortcutCheatSheet", () => {
  it("shows grouped current bindings, filters by query, shows empty state, and closes on Esc", () => {
    setPrefs({ shortcuts: { "app.toggleSidebar": ["mod+shift+q"] } });
    const onOpenChange = vi.fn();
    const onOpenSettings = vi.fn();

    render(<ShortcutCheatSheet open onOpenChange={onOpenChange} onOpenSettings={onOpenSettings} />);

    const dialog = screen.getByTestId("shortcut-cheat-sheet");
    expect(within(dialog).getByRole("heading", { name: "Keyboard shortcuts" })).toBeTruthy();
    expect(within(dialog).getByTestId("cheatsheet-customized").textContent).toContain("1 changed by you");
    // Shows user's custom keys for Toggle sidebar.
    const toggleRow = dialog.querySelector('[data-cheatsheet-shortcut="app.toggleSidebar"]')!;
    expect(toggleRow.textContent).toContain("Ctrl+Shift+Q");

    // Filter for "tab".
    const input = within(dialog).getByLabelText("Filter shortcuts");
    fireEvent.change(input, { target: { value: "tab" } });
    expect(dialog.querySelector('[data-cheatsheet-shortcut="session.newTab"]')).not.toBeNull();
    expect(dialog.querySelector('[data-cheatsheet-shortcut="app.settings"]')).toBeNull();

    // First Escape clears the active filter instead of closing.
    fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
    expect((input as HTMLInputElement).value).toBe("");
    expect(onOpenChange).not.toHaveBeenCalled();

    // No-match state offers Clear filter.
    fireEvent.change(input, { target: { value: "zzzz-no-match" } });
    const empty = within(dialog).getByTestId("cheatsheet-empty");
    expect(empty).toBeTruthy();
    fireEvent.click(within(empty).getByRole("button", { name: "Clear filter" }));
    expect((input as HTMLInputElement).value).toBe("");

    // Escape with empty filter closes the dialog.
    fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Footer link opens Settings → Keyboard shortcuts.
    fireEvent.click(within(dialog).getByRole("button", { name: /Change any of these in Settings/ }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("lists what has keys, and what has none only when asked or searched for", () => {
    setPrefs({ shortcuts: { "app.toggleSidebar": [] } });
    render(<ShortcutCheatSheet open onOpenChange={vi.fn()} onOpenSettings={vi.fn()} />);
    const row = () => screen.getByTestId("shortcut-cheat-sheet").querySelector('[data-cheatsheet-shortcut="app.toggleSidebar"]');
    expect(row()).toBeNull();
    fireEvent.change(screen.getByLabelText("Filter shortcuts"), { target: { value: "toggle sidebar" } });
    expect(row()!.textContent).toContain("Not set");
    fireEvent.change(screen.getByLabelText("Filter shortcuts"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /^Show \d+ without a shortcut$/ }));
    expect(row()).not.toBeNull();
  });
});
