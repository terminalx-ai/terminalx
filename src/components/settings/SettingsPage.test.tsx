import { AGENTS_SUBTITLE, AppearanceTab, AgentsTab } from "./SettingsSections";
import { resolveSetting, SETTINGS_SECTIONS } from "./settingsRegistry";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { openFold } from "@/test/settingsFold";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { DEFAULT_SETTINGS_TAB, SETTING_HIGHLIGHT_FADE_MS, SETTING_HIGHLIGHT_HOLD_MS, SettingsPage, type SettingsTab } from "./SettingsPage";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { bindingText, resetShortcut, saveShortcut } from "@/lib/shortcuts";
import { setTheme } from "@/lib/theme";
import { ShortcutsTab } from "./ShortcutsTab";
import { movePaletteSelection } from "@/lib/commandPalette";
import { groupSettingsByPage, searchSettings, SETTINGS_SEARCH_LIMIT, settingsSearchSummary } from "@/lib/settingsSearch";
import { isMac, useHotkey } from "@/lib/hotkeys";
import { api, experimental } from "@/lib/api";
import { refreshHarnesses } from "@/lib/sessions";
import { TooltipProvider } from "@/components/ui/tooltip";

const settingsFile = vi.hoisted(() => ({ error: null as string | null }));
vi.mock("@/lib/settingsFile", () => ({
  useSettingsFile: () => ({ error: settingsFile.error, file: null, revision: 0 }),
  createSettingsFile: vi.fn(async () => {}),
}));
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => children,
  WithTooltip: ({ children }: { children: React.ReactNode }) => children,
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: React.ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));

beforeEach(() => {
  settingsFile.error = null;
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("Settings search", () => {
  const search = () => {
    const existing = screen.queryByRole("combobox", { name: "Search settings" }) as HTMLInputElement | null;
    if (existing) return existing;
    fireEvent.keyDown(document.body, { key: "f", metaKey: isMac, ctrlKey: !isMac });
    return screen.getByRole("combobox", { name: "Search settings" }) as HTMLInputElement;
  };
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-setting-id="${id}"]`);

  it.each(["general", "appearance", "agents", "shortcuts"] as const)("shows a search input in the nav on the %s tab, with no shortcut needed", (tab) => {
    render(<SettingsPage initialTab={tab} onBack={vi.fn()} />);
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    const input = within(nav).getByRole("combobox", { name: "Search settings" }) as HTMLInputElement;
    expect(input.value).toBe("");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    fireEvent.change(input, { target: { value: "text size" } });
    expect(screen.getByRole("row", { name: /Text size/ })).toBeTruthy();
    expect(input.value).toBe("text size");
    expect(input.getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps one invalid-file diagnostic visible while searching rows", () => {
    settingsFile.error = "preferences.sounds, line 3: expected true or false";
    render(<SettingsPage initialTab="appearance" onBack={vi.fn()} />);
    const diagnostics = () => screen.getAllByRole("alert").filter((alert) => alert.textContent?.includes("preferences.sounds, line 3"));
    expect(diagnostics()).toHaveLength(1);
    fireEvent.change(search(), { target: { value: "text size" } });
    expect(screen.getByRole("row", { name: /Text size/ })).toBeTruthy();
    expect(diagnostics()).toHaveLength(1);
  });

  // PRO-374 (design 09.01): a result row carries the row's live control, which changes the setting in place.
  it("puts each row's live control on its result, and using it does not open the page", async () => {
    render(<SettingsPage initialTab="appearance" onBack={vi.fn()} />);
    fireEvent.change(search(), { target: { value: "link actions" } });
    const resultRow = screen.getByRole("row", { name: /Offer both browsers on every link/ });
    // U-42: result rows (and their live controls) must not be role="option".
    expect(within(screen.getByRole("grid", { name: "Settings search results" })).queryByRole("option")).toBeNull();
    const control = await within(resultRow).findByRole("switch");
    expect(control.closest('[role="option"]')).toBeNull();
    const before = control.getAttribute("aria-checked");
    fireEvent.click(control);
    await waitFor(() => expect(control.getAttribute("aria-checked")).not.toBe(before));
    // Search results render inside the wide main pane while keeping the left rail nav intact.
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Search results");
    expect(resultRow.closest("aside")).toBeNull();
    expect(resultRow.closest("section")).toBeTruthy();
    // The description is one line; the full text is its tooltip.
    expect(resultRow.querySelector("[title]")?.className).toContain("truncate");
  });

  // Review of PRO-374: typing a query must not start a page's disk or network work.
  it("does not mount Storage, with its leftover scan, to search it", async () => {
    const scan = vi.spyOn(api, "scanLeftovers").mockResolvedValue([] as never);
    render(<SettingsPage initialTab="general" onBack={vi.fn()} />);
    fireEvent.change(search(), { target: { value: "leftovers" } });
    expect(screen.getAllByRole("row").length).toBeGreaterThan(0);
    await act(async () => {});
    expect(scan).not.toHaveBeenCalled();
  });

  it("lends the open page's controls to its results instead of mounting it again", async () => {
    const settings = vi.spyOn(experimental, "settings").mockResolvedValue({ nativeCodex: false, showSessionCost: false } as never);
    render(<SettingsPage initialTab="experimental" onBack={vi.fn()} />);
    // The page has read its switches (the app's shared store reads them too).
    await waitFor(() => expect(screen.getByRole("switch", { name: "Session cost" }).hasAttribute("disabled")).toBe(false));
    await act(async () => {});
    const before = settings.mock.calls.length;
    fireEvent.change(search(), { target: { value: "session cost" } });
    await within(screen.getByRole("row", { name: /Session cost/ })).findByRole("switch");
    await act(async () => {});
    expect(settings.mock.calls.length).toBe(before);
  });

  it("says, above the results, when a change made from a result is refused", async () => {
    vi.spyOn(experimental, "settings").mockResolvedValue({ nativeCodex: false, showSessionCost: false } as never);
    vi.spyOn(experimental, "setSessionCost").mockRejectedValue(new Error("refused by the runtime"));
    render(<SettingsPage initialTab="appearance" onBack={vi.fn()} />);
    fireEvent.change(search(), { target: { value: "session cost" } });
    const control = await within(screen.getByRole("row", { name: /Session cost/ })).findByRole("switch");
    await waitFor(() => expect(control.hasAttribute("disabled")).toBe(false));
    fireEvent.click(control);
    // The page's own alert is hidden with the page; the results say it.
    await waitFor(() => expect(screen.getAllByRole("alert").map((element) => element.textContent)).toContain("Experimental: refused by the runtime"));
    expect(control.getAttribute("aria-checked")).toBe("false");
  });

  it("lists matching rows grouped by page under the query, a count and the keys (design 09.31)", () => {
    render(<SettingsPage initialTab="general" onBack={vi.fn()} />);
    fireEvent.change(search(), { target: { value: "text size" } });
    // Search results render inside the wide main right pane instead of the narrow 224px nav rail.
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Search results");
    const expected = groupSettingsByPage(searchSettings("text size"));
    expect(screen.getByText(`${settingsSearchSummary(searchSettings("text size"))} · ↑↓ to move · ↵ opens the setting · esc clears`)).toBeTruthy();
    const grid = screen.getByRole("grid", { name: "Settings search results" });
    expect(grid.closest("aside")).toBeNull();
    expect(grid.closest("section")).toBeTruthy();
    const pages = within(grid).getAllByRole("rowgroup");
    expect(pages.map((page) => document.getElementById(page.getAttribute("aria-labelledby")!)?.textContent)).toEqual(expected.map((page) => page.title));
    expect(pages[0].textContent).toContain("Appearance");
    pages.forEach((page, index) => expect(within(page).getAllByRole("row")).toHaveLength(expected[index].matches.length));
    const first = within(pages[0]).getByRole("row");
    expect(first.textContent).toContain("Text size");
    expect(first.textContent).toContain(resolveSetting("general.textSize").description);
    expect(first.querySelector("mark")?.textContent).toBe("Text");
    // Rows, not sections: the old section results are gone.
    expect(within(grid).queryByRole("row", { name: /^General/ })).toBeNull();
  });

  it("lists what 'font' finds by page with its count, marks the matched text, and Enter opens and highlights the first row", () => {
    render(<SettingsPage initialTab="general" onBack={vi.fn()} />);
    const input = search();
    fireEvent.change(input, { target: { value: "font" } });
    const found = searchSettings("font");
    const expected = groupSettingsByPage(found);
    expect(found.length).toBeGreaterThan(0);
    expect(found.length).toBeLessThanOrEqual(SETTINGS_SEARCH_LIMIT);
    // Search results render in the wide main pane while searching.
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Search results");
    expect(within(screen.getByRole("rowgroup", { name: "Appearance" })).getByRole("row", { name: /Text size/ })).toBeTruthy();
    expect(screen.getByText(/^\d+ settings? on \d+ pages? · /)).toBeTruthy();
    expect(screen.getByText(`${settingsSearchSummary(found)} · ↑↓ to move · ↵ opens the setting · esc clears`)).toBeTruthy();
    const grid = screen.getByRole("grid", { name: "Settings search results" });
    const pages = within(grid).getAllByRole("rowgroup");
    expect(pages.map((page) => page.getAttribute("aria-labelledby") && document.getElementById(page.getAttribute("aria-labelledby")!)?.textContent)).toEqual(expected.map((page) => page.title));
    // Each page lists its rows in ranked order, the matched characters marked.
    pages.forEach((page, index) => {
      const options = within(page).getAllByRole("row");
      expect(options.map((option) => option.id)).toEqual(expected[index].matches.map((match) => `settings-result-${match.id}`));
      options.forEach((option, row) => {
        const match = expected[index].matches[row];
        const ranges = [...match.titleRanges.map((range) => match.row.title.slice(range.start, range.end)), ...match.descriptionRanges.map((range) => match.row.description.slice(range.start, range.end))];
        expect([...option.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(ranges);
      });
    });
    // ↓ then ↑ comes back to the first; Enter opens it on its page and highlights it.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    const first = expected[0].matches[0];
    expect(input.getAttribute("aria-activedescendant")).toBe(`settings-result-${first.id}`);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.queryByRole("grid")).toBeNull();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(first.sectionTitle);
    const target = row(first.id)!;
    expect(document.activeElement).toBe(target);
    expect(target.dataset.settingHighlight).toBe("on");
  });

  it("focuses with the find shortcut and opens the row with Enter: its section, scrolled to, focused and highlighted briefly", () => {
    vi.useFakeTimers();
    try {
      render(<SettingsPage initialTab="general" onBack={vi.fn()} />);
      fireEvent.keyDown(document.body, { key: "f", metaKey: isMac, ctrlKey: !isMac });
      const input = screen.getByRole("combobox", { name: "Search settings" }) as HTMLInputElement;
      expect(document.activeElement).toBe(input);
      fireEvent.change(input, { target: { value: "text size" } });
      const result = screen.getByRole("row", { name: /Text size/ });
      expect(input.getAttribute("aria-activedescendant")).toBe(result.id);
      screen.getByRole("heading", { level: 2 }).closest("section")!.scrollTop = 400;
      const scrolled = vi.mocked(Element.prototype.scrollIntoView);
      scrolled.mockClear();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Appearance");
      expect(screen.queryByRole("grid")).toBeNull();
      expect((screen.getByRole("combobox", { name: "Search settings" }) as HTMLInputElement).value).toBe("");
      const target = row("general.textSize")!;
      expect(document.activeElement).toBe(target);
      expect(scrolled.mock.contexts).toContain(target);
      expect(scrolled).toHaveBeenCalledWith({ block: "start" });
      expect(target.closest("section")!.scrollTop).toBe(0);
      expect(target.dataset.settingHighlight).toBe("on");
      act(() => { vi.advanceTimersByTime(SETTING_HIGHLIGHT_HOLD_MS); });
      expect(target.dataset.settingHighlight).toBe("fading");
      act(() => { vi.advanceTimersByTime(SETTING_HIGHLIGHT_FADE_MS); });
      expect(target.dataset.settingHighlight).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("draws the highlight from design tokens and drops its transition under reduced motion", () => {
    render(<SettingsPage initialTab="general.textSize" onBack={vi.fn()} />);
    const section = row("general.textSize")!.closest("section")!;
    expect(row("general.textSize")!.dataset.settingHighlight).toBe("on");
    expect(section.className).toContain("[&_[data-setting-highlight=on]]:bg-selected");
    expect(section.className).toContain("motion-reduce:[&_[data-setting-highlight]]:transition-none");
  });

  it("highlights only the latest row: opening another moves the highlight, and a plain section clears it", () => {
    render(<SettingsPage initialTab="general.textSize" onBack={vi.fn()} />);
    const first = row("general.textSize")!;
    expect(first.dataset.settingHighlight).toBe("on");
    fireEvent.change(search(), { target: { value: "theme" } });
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(first.dataset.settingHighlight).toBeUndefined();
    const theme = row("appearance.theme")!;
    expect(theme.dataset.settingHighlight).toBe("on");
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    expect(theme.dataset.settingHighlight).toBeUndefined();
    expect(document.querySelector("[data-setting-highlight]")).toBeNull();
  });

  it("opens a repository row on the repositories page, which asks for a repository when none is added", () => {
    render(<SettingsPage initialTab="appearance" onBack={vi.fn()} />);
    fireEvent.change(search(), { target: { value: "worktreeinclude" } });
    fireEvent.click(screen.getByRole("row", { name: /Files to copy/ }));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Projects");
    expect(screen.getByRole("group", { name: "Projects" })).toBeTruthy();
    expect(screen.getByText("Choose a project to view its settings.")).toBeTruthy();
  });

  it("moves with ↑/↓ as the palette does, wrapping at both ends, resets when edited, and opens a clicked result", () => {
    render(<SettingsPage initialTab="general" onBack={vi.fn()} />);
    const input = search();
    fireEvent.change(input, { target: { value: "theme" } });
    const results = screen.getAllByRole("row");
    const active = () => input.getAttribute("aria-activedescendant");
    const selectedIds = () => results.filter((result) => result.getAttribute("aria-selected") === "true").map((result) => result.id);
    expect(active()).toBe(results[0].id);
    expect(selectedIds()).toEqual([results[0].id]);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(active()).toBe(results.at(-1)!.id);
    expect(selectedIds()).toEqual([results.at(-1)!.id]);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(active()).toBe(results[0].id);
    // ↓ walks the rows in the order shown, across page groups, and wraps from the last to the first.
    let index = 0;
    for (let step = 0; step < results.length; step++) {
      fireEvent.keyDown(input, { key: "ArrowDown" });
      index = movePaletteSelection(index, results.length, "ArrowDown");
      expect(active()).toBe(results[index].id);
      expect(selectedIds()).toEqual([results[index].id]);
    }
    expect(index).toBe(0);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.change(input, { target: { value: "text size" } });
    const result = screen.getAllByRole("row")[0];
    expect(result.textContent).toContain("Text size");
    expect(active()).toBe(result.id);
    fireEvent.click(result);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Appearance");
    expect(document.activeElement).toBe(row("general.textSize"));
  });

  it("opens a clicked result on its row", () => {
    render(<SettingsPage initialTab="general" onBack={vi.fn()} />);
    fireEvent.change(search(), { target: { value: "theme" } });
    const theme = screen.getAllByRole("row")[0];
    expect(theme.textContent).toContain("Theme");
    fireEvent.click(theme);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Appearance");
    expect(document.activeElement).toBe(row("appearance.theme"));
  });

  it("says so when nothing matches, and Escape clears the search before closing Settings (design 09.33)", () => {
    const onBack = vi.fn();
    render(<SettingsPage initialTab="appearance" onBack={onBack} />);
    const input = search();
    fireEvent.change(input, { target: { value: "zzqx" } });
    const empty = screen.getByRole("status");
    expect(within(empty).getByText("No settings match “zzqx”")).toBeTruthy();
    expect(empty.textContent).toContain("Try fewer letters, or search keyboard shortcuts.");
    expect(screen.queryByRole("row")).toBeNull();
    expect(screen.queryByText(/↑↓ to move/)).toBeNull();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect((screen.getByRole("combobox", { name: "Search settings" }) as HTMLInputElement).value).toBe("");
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape when the only other menus or dialogs in the page are hidden or closed (G32)", () => {
    const onBack = vi.fn();
    const leftovers = [
      Object.assign(document.createElement("div"), { hidden: true }),
      document.createElement("div"),
      document.createElement("div"),
    ];
    leftovers[0].setAttribute("role", "menu");
    leftovers[1].setAttribute("role", "listbox");
    leftovers[1].setAttribute("data-state", "closed");
    leftovers[2].setAttribute("role", "dialog");
    leftovers[2].style.display = "none";
    for (const node of leftovers) document.body.appendChild(node);
    try {
      render(<SettingsPage initialTab="appearance" onBack={onBack} />);
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      for (const node of leftovers) node.remove();
    }
    // An open one still holds Escape for itself.
    cleanup();
    const open = document.createElement("div");
    open.setAttribute("role", "menu");
    document.body.appendChild(open);
    try {
      const held = vi.fn();
      render(<SettingsPage initialTab="appearance" onBack={held} />);
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(held).not.toHaveBeenCalled();
    } finally {
      open.remove();
    }
  });

  it("clears a search with results on the first Escape, closes search on the second, and closes Settings on the third", () => {
    const onBack = vi.fn();
    render(<SettingsPage initialTab="appearance" onBack={onBack} />);
    fireEvent.change(search(), { target: { value: "theme" } });
    expect(screen.getAllByRole("row").length).toBeGreaterThan(0);
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(search().value).toBe("");
    expect(screen.queryByRole("grid")).toBeNull();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Appearance");
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(search().value).toBe("");
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("does not close Settings on Escape when focus is inside an inline editable field (U-05)", () => {
    const onBack = vi.fn();
    render(<SettingsPage initialTab="general.fixErrorsInstructions" onBack={onBack} />);
    const textarea = screen.getByRole("textbox", { name: "When fixing failed checks" });
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(onBack).not.toHaveBeenCalled();
  });

  it("opens Shortcuts from the empty state's keyboard shortcuts link", () => {
    render(<SettingsPage initialTab="appearance" onBack={vi.fn()} />);
    fireEvent.change(search(), { target: { value: "zzqx" } });
    fireEvent.click(screen.getByRole("button", { name: "search keyboard shortcuts" }));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Keyboard shortcuts");
    expect((screen.getByRole("combobox", { name: "Search settings" }) as HTMLInputElement).value).toBe("");
  });

  it("offers a Search trigger button in the <720px compact header that searches directly into the wide main pane", () => {
    render(<SettingsPage initialTab="appearance" onBack={vi.fn()} />);
    const narrowHeader = screen.getByTestId("settings-narrow-header");
    const trigger = within(narrowHeader).getByTestId("settings-narrow-search-trigger");
    expect(trigger.getAttribute("aria-label")).toBe("Search settings");

    fireEvent.click(trigger);
    const compactInput = within(narrowHeader).getByRole("combobox", { name: "Search settings" }) as HTMLInputElement;
    expect(document.activeElement).toBe(compactInput);

    fireEvent.change(compactInput, { target: { value: "text size" } });
    const grid = screen.getByRole("grid", { name: "Settings search results" });
    expect(grid.closest("aside")).toBeNull();
    expect(grid.closest("section")).toBeTruthy();
    expect(within(grid).getByRole("row", { name: /Text size/ })).toBeTruthy();

    fireEvent.keyDown(compactInput, { key: "Escape" });
    expect(compactInput.value).toBe("");
    fireEvent.keyDown(compactInput, { key: "Escape" });
    expect(within(narrowHeader).getByTestId("settings-narrow-search-trigger")).toBeTruthy();
  });

  it("lets overlays keep Escape and find while search is active", () => {
    const onBack = vi.fn();
    render(<SettingsPage initialTab="appearance" onBack={onBack} />);
    const input = search();
    fireEvent.change(input, { target: { value: "theme" } });
    for (const role of ["dialog", "alertdialog", "menu", "listbox"]) {
      const overlay = document.createElement("div");
      overlay.setAttribute("role", role);
      overlay.tabIndex = -1;
      document.body.append(overlay);
      overlay.focus();
      fireEvent.keyDown(overlay, { key: "Escape" });
      fireEvent.keyDown(overlay, { key: "Escape" });
      fireEvent.keyDown(overlay, { key: "f", metaKey: isMac, ctrlKey: !isMac });
      expect(input.value).toBe("theme");
      expect(document.activeElement).toBe(overlay);
      expect(onBack).not.toHaveBeenCalled();
      overlay.remove();
    }
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    expect(onBack).not.toHaveBeenCalled();
  });

  it("leaves Settings open on Escape while an overlay is open and nothing is searched", () => {
    const onBack = vi.fn();
    render(<SettingsPage initialTab="appearance" onBack={onBack} />);
    const overlay = document.createElement("div");
    overlay.setAttribute("role", "dialog");
    document.body.append(overlay);
    try {
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(onBack).not.toHaveBeenCalled();
    } finally {
      overlay.remove();
    }
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("does not navigate on an IME's Enter and clears search for an external open request", () => {
    const { rerender } = render(<SettingsPage initialTab="general" openRequest={1} onBack={vi.fn()} />);
    const input = search();
    fireEvent.change(input, { target: { value: "theme" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(screen.getAllByRole("row")[0].textContent).toContain("Theme");
    rerender(<SettingsPage initialTab="general" openRequest={2} onBack={vi.fn()} />);
    expect((screen.getByRole("combobox", { name: "Search settings" }) as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("General");
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
  });
});

describe("Website links", () => {
  it("offers all three browser modes and can turn the chooser back on", () => {
    setPrefs({ linkBrowser: "system", linkBrowserChosen: false });
    render(<SettingsPage initialTab="browser" onBack={vi.fn()} />);
    expect(getPrefs().linkBrowserChosen).toBe(false);
    const choices = within(screen.getByRole("radiogroup", { name: "Open website links in" })).getAllByRole("radio");
    expect(choices.map((choice) => choice.textContent)).toEqual(["Ask", "Your browser", "TerminalX"]);
    for (const [index, value] of [[2, "terminalx"], [1, "system"], [0, "ask"]] as const) {
      fireEvent.click(choices[index]);
      expect(getPrefs()).toMatchObject({ linkBrowser: value, linkBrowserChosen: true });
      expect(JSON.parse(localStorage.getItem("raccoon.prefs")!)).toMatchObject({ linkBrowser: value, linkBrowserChosen: true });
      expect(choices[index].getAttribute("aria-checked")).toBe("true");
    }
  });
});

describe("Writing group (#525 / P9)", () => {
  it("keeps spell check in Chats with the rest of writing, and the writing help beside it in Composer details", () => {
    setPrefs({ autocorrect: false, aiEditor: true, aiEditorModel: "claude:haiku", englishVariant: "system" });
    render(<SettingsPage initialTab="general.aiEditorModel" onBack={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Chats");
    expect(screen.getByText("Writing")).toBeTruthy();
    const toggle = screen.getByRole("switch", { name: "Spell check while typing" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(getPrefs().autocorrect).toBe(true);
    expect(JSON.parse(localStorage.getItem("raccoon.prefs")!).autocorrect).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(getPrefs().autocorrect).toBe(false);

    // A link to a row inside a fold opens the fold.
    expect(screen.getByRole("combobox", { name: "Model for writing help" })).toBeTruthy();
    const variants = within(screen.getByRole("radiogroup", { name: "English spelling" })).getAllByRole("radio");
    expect(variants.map((v) => v.textContent)).toEqual([expect.stringMatching(/^System \((US|UK)\)$/), "US", "UK"]);
    fireEvent.click(variants[2]);
    expect(getPrefs().englishVariant).toBe("en-GB");
    setPrefs({ englishVariant: "system" });
  });

  it("uses the same writing labels on the Conversations page", () => {
    render(<SettingsPage initialTab="conversations" onBack={vi.fn()} />);
    const tab = screen.getByTestId("conversations-settings-tab");
    expect(within(tab).getByRole("switch", { name: "Spell check while typing" })).toBeTruthy();
    expect(within(tab).queryByText("Autocorrect")).toBeNull();
    expect(within(tab).queryByText(/code editor views/)).toBeNull();
  });
});

describe("Settings dismissal", () => {
  it("leaves by one clean top-right close button without a noisy Back header", () => {
    const onBack = vi.fn();
    render(<SettingsPage initialTab="appearance" onBack={onBack} />);

    expect(screen.queryByRole("button", { name: "Back to app" })).toBeNull();
    const modal = screen.getByTestId("settings-modal");
    expect(modal.className).toContain("border-border-control");
    expect(modal.className).toContain("shadow-elevated");
    const accountButton = screen.getByRole("button", { name: "Account" });
    expect(accountButton.textContent).not.toContain("?");
    expect(accountButton.querySelector("svg")).toBeTruthy();
    const closeBtn = screen.getByRole("button", { name: "Close Settings" });
    fireEvent.click(closeBtn);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("renders a sticky sub-tab header aligned with the close button on multi-section tabs", () => {
    render(<SettingsPage initialTab="general" onBack={vi.fn()} />);
    const tablist = screen.getByRole("tablist", { name: "General sections" });
    expect(tablist.parentElement?.className).toContain("sticky");
    expect(tablist.parentElement?.className).toContain("top-0");
    // Rendered outside the scrolling <section> so scrolled setting rows never overlap sub-tab buttons.
    expect(tablist.closest("section")).toBeNull();
  });

  it("dismisses with Escape and unregisters when Settings unmounts", () => {
    const onBack = vi.fn();
    const { unmount } = render(<SettingsPage initialTab="appearance" onBack={onBack} />);

    fireEvent.keyDown(screen.getByRole("button", { name: "Appearance" }), { key: "Escape" });
    expect(onBack).toHaveBeenCalledTimes(1);
    unmount();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("lets an open dialog handle Escape before closing Settings", () => {
    const onBack = vi.fn();
    function SettingsWithDialog() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <SettingsPage initialTab="appearance" onBack={onBack} />
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Settings overlay</DialogTitle>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    render(<SettingsWithDialog />);

    fireEvent.keyDown(screen.getByRole("dialog", { name: "Settings overlay" }), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Settings overlay" })).toBeNull();
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe("the section Settings opens on", () => {
  // PRO-374: the general way into Settings shows General, first in the menu (it was Account, PRO-81).
  it("is General when no section is asked for", () => {
    render(<SettingsPage onBack={vi.fn()} />);
    expect(DEFAULT_SETTINGS_TAB).toBe("general");
    expect(screen.getByRole("button", { name: "General" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("General");
    expect(screen.getAllByRole("button").filter((button) => button.getAttribute("aria-current") === "page")).toHaveLength(1);
  });

  it("is the section asked for, with its owning primary tab selected", () => {
    render(<SettingsPage initialTab="agents" onBack={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Agents and models" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("tab", { name: "Agents" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: "Account" }).getAttribute("aria-current")).toBeNull();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Agents");
  });

  // Review of #269: with Settings open and another section picked by hand, the shortcut did nothing.
  it("goes back to the section asked for when Settings is asked for again while open", () => {
    const { rerender } = render(<SettingsPage openRequest={1} onBack={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Appearance");
    // Re-rendering alone keeps the reader's choice…
    rerender(<SettingsPage openRequest={1} onBack={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Appearance");
    // …asking for Settings again does not.
    rerender(<SettingsPage openRequest={2} onBack={vi.fn()} />);
    expect(screen.getByRole("button", { name: "General" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("General");
    // The same for a section asked for by name twice.
    rerender(<SettingsPage initialTab="agents" openRequest={3} onBack={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    rerender(<SettingsPage initialTab="agents" openRequest={4} onBack={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Agents");
  });

  it("is General, not a blank page, when it is handed something that names no section", () => {
    // What a click handler passes along: the click's event (O1 of the live check).
    const event = { type: "click" } as unknown as Parameters<typeof SettingsPage>[0]["initialTab"];
    render(<SettingsPage initialTab={event} onBack={vi.fn()} />);
    expect(screen.getByRole("button", { name: "General" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("General");
  });
});

describe("Usage auto-refresh interval", () => {
  it("offers Off and four intervals, starts at one minute, and saves the one chosen", async () => {
    const saved: unknown[] = [];
    const tauri = window as unknown as { __TAURI_INTERNALS__?: unknown };
    const previous = tauri.__TAURI_INTERNALS__;
    tauri.__TAURI_INTERNALS__ = {
      transformCallback: () => 0,
      invoke: async (command: string, args: { patch?: Record<string, unknown> }) => {
        if (command !== "set_status_bar_settings") throw new Error(`unexpected ${command}`);
        saved.push(args.patch);
        return { visible: true, usage: true, resources: true, percent: "used", usageMode: "detailed", usageRefreshMinutes: 1, ...args.patch };
      },
    };
    try {
      render(<SettingsPage initialTab="appearance" onBack={vi.fn()} />);
      const group = screen.getByRole("radiogroup", { name: "Refresh usage every" });
      const choices = within(group).getAllByRole("radio");
      expect(choices.map((choice) => choice.textContent)).toEqual(["Off", "1 min", "2 min", "5 min", "15 min"]);
      expect(choices[1].getAttribute("aria-checked")).toBe("true");
      for (const [index, minutes] of [[3, 5], [0, 0], [1, 1]] as const) {
        fireEvent.click(choices[index]);
        // Applied at once, before the save answers.
        expect(choices[index].getAttribute("aria-checked")).toBe("true");
        await screen.findByRole("radiogroup", { name: "Refresh usage every" });
        expect(saved.at(-1)).toEqual({ usageRefreshMinutes: minutes });
      }
    } finally {
      tauri.__TAURI_INTERNALS__ = previous;
    }
  });
});

describe("Centered Settings modal and row links", () => {
  it("renders a centered 24px-radius modal over a light dimmed scrim with grouped left nav and closes on backdrop click", () => {
    const onBack = vi.fn();
    render(<SettingsPage onBack={onBack} />);
    const scrim = screen.getByRole("main", { name: "Settings" });
    expect(scrim.className).toContain("bg-(--scrim)");
    const modal = screen.getByTestId("settings-modal");
    expect(modal.className).toContain("rounded-dialog");
    expect(modal.className).toContain("max-w-[1040px]");
    expect(modal.className).toContain("h-[min(740px,calc(100dvh-3.5rem))]");

    const nav = within(screen.getByRole("navigation", { name: "Settings sections" }));
    const rows = (group: string) => within(nav.getByRole("group", { name: group })).getAllByRole("button").map((button) => button.textContent);
    expect(rows("For you")).toEqual(["Appearance", "Notifications", "Shortcuts", "Voice"]);
    expect(rows("Agents")).toEqual(["Agents and models", "Chats", "MCP servers", "Limits and safety", "Secrets and variables", "Bots", "Usage"]);
    expect(rows("App")).toEqual(["General", "Browser and links", "Updates and devices"]);
    const projectsGroup = within(nav.getByRole("group", { name: "Projects" }));
    const emptyProjectsButton = projectsGroup.getByRole("button", { name: "Projects" });
    expect(emptyProjectsButton.getAttribute("aria-expanded")).toBeNull();
    const organizationsGroup = within(nav.getByRole("group", { name: "Organizations" }));
    const emptyOrganizationsButton = organizationsGroup.getByRole("button", { name: "Organizations" });
    expect(emptyOrganizationsButton.getAttribute("aria-expanded")).toBeNull();
    expect(nav.getByRole("button", { name: "Give feedback" })).toBeTruthy();
    expect(nav.getByRole("button", { name: "Account" })).toBeTruthy();
    // The search input lives in the nav rail and is always ready to type into.
    expect((nav.getByRole("combobox", { name: "Search settings" }) as HTMLInputElement).value).toBe("");

    // Switching to Notifications, Environment, Browser, Conversations, and Give feedback renders their dedicated panes.
    fireEvent.click(nav.getByRole("button", { name: "Notifications" }));
    expect(screen.getByRole("heading", { level: 2, name: "Notifications" })).toBeTruthy();
    expect(screen.getByTestId("notifications-settings-tab")).toBeTruthy();
    expect(screen.getByRole("switch", { name: /^Notifications on this / })).toBeTruthy();
    const soundsSwitch = screen.getByRole("switch", { name: "Sounds" });
    expect(soundsSwitch).toBeTruthy();
    expect(document.querySelectorAll('[data-setting-id="general.sounds"]')).toHaveLength(1);
    const volumeSlider = screen.getByRole("slider", { name: "Volume" }) as HTMLInputElement;
    expect(volumeSlider.value).toBe("100");
    expect(volumeSlider.disabled).toBe(false);
    fireEvent.change(volumeSlider, { target: { value: "65" } });
    expect(getPrefs().soundVolume).toBe(65);
    expect(screen.getByTestId("notification-volume-value").textContent).toBe("65%");
    fireEvent.click(soundsSwitch);
    expect(volumeSlider.disabled).toBe(true);
    fireEvent.click(soundsSwitch);
    expect(volumeSlider.disabled).toBe(false);

    fireEvent.click(nav.getByRole("button", { name: "Secrets and variables" }));
    expect(screen.getByRole("heading", { level: 2, name: "Secrets and variables" })).toBeTruthy();

    fireEvent.click(nav.getByRole("button", { name: "Browser and links" }));
    expect(screen.getByRole("heading", { level: 2, name: "Browser and links" })).toBeTruthy();
    expect(screen.getByTestId("browser-settings-tab")).toBeTruthy();

    fireEvent.click(nav.getByRole("button", { name: "Bots" }));
    expect(screen.getByRole("heading", { level: 2, name: "Bots" })).toBeTruthy();
    expect(screen.getByTestId("bots-settings-tab")).toBeTruthy();

    fireEvent.click(nav.getByRole("button", { name: "Chats" }));
    expect(screen.getByRole("heading", { level: 2, name: "Chats" })).toBeTruthy();
    expect(screen.getByTestId("conversations-settings-tab")).toBeTruthy();

    fireEvent.click(nav.getByRole("button", { name: "Give feedback" }));
    expect(screen.getByRole("heading", { level: 2, name: "Give feedback" })).toBeTruthy();
    expect(screen.getByTestId("give-feedback-settings-tab")).toBeTruthy();
    const feedbackGroup = within(screen.getByRole("radiogroup", { name: "Feedback type" }));
    expect(feedbackGroup.getByRole("radio", { name: "Bug report" })).toBeTruthy();
    expect(feedbackGroup.getByRole("radio", { name: "Feature request" })).toBeTruthy();
    expect(feedbackGroup.queryByRole("radio", { name: "Auth and Billing" })).toBeNull();
    expect(feedbackGroup.getByRole("radio", { name: "Remote control issue" })).toBeTruthy();
    expect(feedbackGroup.getByRole("radio", { name: "General feedback" })).toBeTruthy();
    expect(screen.getByLabelText("Description")).toBeTruthy();
    expect(screen.getByLabelText("Steps to reproduce")).toBeTruthy();

    // Appearance shows what most people change; the rest waits in folds that say what is in them.
    fireEvent.click(nav.getByRole("button", { name: "Appearance" }));
    expect(screen.getByRole("radiogroup", { name: "Mode" })).toBeTruthy();
    expect(screen.getByRole("radiogroup", { name: "Theme" })).toBeTruthy();
    expect(screen.getByRole("radiogroup", { name: "Text size" })).toBeTruthy();
    expect(screen.getByLabelText("App font")).toBeTruthy();
    for (const fold of ["Sidebar", "Easier to see and hear", "Code and terminals"]) expect(screen.getByRole("button", { name: fold }).getAttribute("aria-expanded")).toBe("false");

    // Clicking the outer dimmed scrim closes the modal.
    fireEvent.click(scrim);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("keeps Experimental (without duplicate Bots switch) and Terminal and folders under General, and Bots in its own section", () => {
    render(<SettingsPage initialTab="general" onBack={vi.fn()} />);
    fireEvent.click(screen.getByRole("tab", { name: "Experimental" }));
    expect(screen.getByRole("heading", { level: 2, name: "Experimental" })).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Bots" })).toBeNull();
    expect(screen.getByRole("switch", { name: "Native Codex" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Terminal and folders" }));
    expect(screen.getByRole("heading", { level: 2, name: "Terminal and folders" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Bots" }));
    expect(screen.getByRole("switch", { name: "Use bots" })).toBeTruthy();
  });

  it("opens and focuses a row, keeps manual navigation, and handles a repeated request", () => {
    const view = render(<SettingsPage initialTab="general.textSize" openRequest={1} onBack={vi.fn()} />);
    const row = () => view.container.querySelector('[data-setting-id="general.textSize"]');
    expect(document.activeElement).toBe(row());
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    view.rerender(<SettingsPage initialTab="general.textSize" openRequest={1} onBack={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("General");
    view.rerender(<SettingsPage initialTab="general.textSize" openRequest={2} onBack={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Appearance");
    expect(document.activeElement).toBe(row());
  });

  it("opens the agent an old link to its program was about", async () => {
    const caps = { images: true, steer: false, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: true, resume: true };
    const agent = (id: string, name: string) => ({ id, name, binary: id, available: true, installable: true, path: `/usr/local/bin/${id}`, installHint: "", installUrl: "https://example.com", caps });
    vi.spyOn(api, "listHarnesses").mockResolvedValue([agent("claude", "Claude Code"), agent("codex", "Codex")]);
    await refreshHarnesses();
    const view = render(<SettingsPage initialTab={"advanced.codexExecutable" as SettingsTab} openRequest={1} onBack={vi.fn()} />);
    const open = (id: string) => view.container.querySelector(`[data-harness-row="${id}"]`)?.getAttribute("aria-expanded");
    await waitFor(() => expect(open("codex")).toBe("true"));
    expect(open("claude")).toBe("false");
    view.rerender(<SettingsPage initialTab={"advanced.claudeExecutable" as SettingsTab} openRequest={2} onBack={vi.fn()} />);
    await waitFor(() => expect(open("claude")).toBe("true"));
    expect(open("codex")).toBe("false");
  });

  it("keeps row controls connected to the original preference keys", () => {
    setPrefs({ fontScale: "md", transcriptLayout: "wide" });
    render(<SettingsPage initialTab="general.textSize" onBack={vi.fn()} />);
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Text size" })).getByRole("radio", { name: "Large" }));
    expect(JSON.parse(localStorage.getItem("raccoon.prefs")!).fontScale).toBe("lg");
    fireEvent.click(screen.getByRole("button", { name: "Chats" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Chat layout" })).getByRole("radio", { name: "Chat" }));
    expect(getPrefs().transcriptLayout).toBe("chat");
  });

  it("clears an active search and focuses and highlights a repeated external row link", () => {
    const view = render(<SettingsPage initialTab="general.textSize" openRequest={1} onBack={vi.fn()} />);
    fireEvent.keyDown(document.body, { key: "f", metaKey: isMac, ctrlKey: !isMac });
    const input = screen.getByRole("combobox", { name: "Search settings" });
    input.focus();
    fireEvent.change(input, { target: { value: "theme" } });
    expect(screen.getAllByRole("row").length).toBeGreaterThan(0);
    expect(view.container.querySelector("[data-setting-highlight]")).toBeNull();

    view.rerender(<SettingsPage initialTab="general.textSize" openRequest={2} onBack={vi.fn()} />);

    expect((screen.getByRole("combobox", { name: "Search settings" }) as HTMLInputElement).value).toBe("");
    expect(screen.queryByRole("grid")).toBeNull();
    expect(document.activeElement).toBe(view.container.querySelector('[data-setting-id="general.textSize"]'));
    expect(view.container.querySelector<HTMLElement>('[data-setting-id="general.textSize"]')!.dataset.settingHighlight).toBe("on");
  });
});

it("does not move focus out of an open dialog when a row link arrives", () => {
  function WithDialog() {
    return <>
      <SettingsPage initialTab="general.textSize" onBack={vi.fn()} />
      <Dialog open><DialogContent aria-describedby={undefined}><DialogTitle>Confirm sign in</DialogTitle><button>Continue</button></DialogContent></Dialog>
    </>;
  }
  render(<WithDialog />);
  expect(screen.getByRole("dialog", { name: "Confirm sign in" }).contains(document.activeElement)).toBe(true);
});


describe("consolidated page introductions (#1152)", () => {
  it.each(["machines", "agents"] as const)("renders one %s description associated with its heading", async (section) => {
    render(<SettingsPage initialTab={section} onBack={vi.fn()} />);
    const expectedSubtitle = section === "agents" ? AGENTS_SUBTITLE : SETTINGS_SECTIONS[section].subtitle;
    const heading = screen.getByRole("heading", { level: 2, name: SETTINGS_SECTIONS[section].title });
    const description = document.getElementById(heading.getAttribute("aria-describedby")!);
    expect(description?.textContent).toContain(expectedSubtitle);
    expect(screen.getAllByText(expectedSubtitle, { exact: false })).toHaveLength(1);
    if (section === "machines") expect(within(description!).getByRole("button", { name: "Machines guide" })).toBeTruthy();
    await act(async () => {});
  });

  it("retains the concise introduction when Agents is rendered standalone", async () => {
    render(<AgentsTab />);
    expect(screen.getByText(AGENTS_SUBTITLE)).toBeTruthy();
    await act(async () => {});
  });

  it("names the page it is on, with how versions reach you folded", () => {
    render(<SettingsPage initialTab="about" onBack={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 2, name: "Updates and about" })).toBeTruthy();
    expect(screen.getByTestId("about-rollout-settings").dataset.settingsFold).toBe("closed");
  });
});

// #1131: hints follow the bound action: ⌥⌘T on macOS, Ctrl+Alt+Shift+L elsewhere, or what the reader saved.
describe("light/dark shortcut hints", () => {
  it("keeps Appearance and Shortcuts in sync through customization, removal and reset", () => {
    const shipped = isMac ? "mod+alt+t" : "mod+alt+shift+l";
    const other = isMac ? "mod+alt+shift+l" : "mod+alt+t";
    setTheme("den");
    setPrefs({ shortcuts: {} });
    render(<><AppearanceTab /><ShortcutsTab /></>);
    const assertHint = (binding: string) => {
      const text = bindingText(binding);
      expect(screen.getByText(`${text} switches light and dark`)).toBeTruthy();
      expect(document.querySelector(`button[aria-label="Switch light and dark: ${text}. Change"]`)).toBeTruthy();
    };
    assertHint(shipped);
    expect(screen.queryByText(`${bindingText(other)} switches light and dark`)).toBeNull();
    act(() => { expect(saveShortcut("app.toggleMode", ["mod+alt+shift+f6"])).toEqual({ ok: true }); });
    assertHint("mod+alt+shift+f6");
    expect(screen.queryByText(`${bindingText(shipped)} switches light and dark`)).toBeNull();
    act(() => { expect(saveShortcut("app.toggleMode", [])).toEqual({ ok: true }); });
    expect(screen.queryByText(/switches light and dark/)).toBeNull();
    expect([...document.querySelectorAll("button[aria-label]")].some((b) => /^Switch light and dark: .*Change$/.test(b.getAttribute("aria-label") ?? ""))).toBe(false);
    act(() => { expect(resetShortcut("app.toggleMode")).toEqual({ ok: true }); });
    assertHint(shipped);
  });
});

// PRO-463, design 09.44: Stats & usage is a page of Settings, in Personal after Machines.
describe("Settings · Stats & usage", () => {
  it("is a page of its own under Agents, draws its title and Refresh at the top, and is wider than the other pages", async () => {
    const state = { scope: "test", generation: 1, snapshot: null, refreshing: false, error: null };
    vi.spyOn(api, "statsUsageSnapshot").mockResolvedValue(state as never);
    vi.spyOn(api, "statsUsageRefresh").mockResolvedValue(state as never);
    render(<TooltipProvider><SettingsPage initialTab="stats" onBack={vi.fn()} /></TooltipProvider>);
    expect(screen.getByRole("button", { name: "Usage" }).getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByRole("heading", { level: 2, name: "Usage" })).toBeTruthy();
    expect(screen.getByText(SETTINGS_SECTIONS.stats.subtitle)).toBeTruthy();
    const refresh = await screen.findByRole("button", { name: "Refresh local analytics" });
    // Beside the title, not inside the page's content.
    expect(refresh.closest("[data-setting-id]")).toBeNull();
    expect(document.querySelector('[data-search-page="stats"]')!.className).toContain("max-w-[58rem]");
    for (const id of ["stats.activity", "stats.accountLimits", "stats.analytics"]) expect(document.querySelector(`[data-setting-id="${id}"]`)).toBeTruthy();
  });

  it("opens from a link to General's old Usage row", () => {
    vi.spyOn(api, "statsUsageSnapshot").mockReturnValue(new Promise(() => {}) as never);
    vi.spyOn(api, "statsUsageRefresh").mockReturnValue(new Promise(() => {}) as never);
    render(<TooltipProvider><SettingsPage initialTab={"general.openUsage" as SettingsTab} onBack={vi.fn()} /></TooltipProvider>);
    expect(screen.getByRole("heading", { level: 2, name: "Usage" })).toBeTruthy();
  });
});

describe("Settings Escape priority and scroll fade", () => {
  it("closes Settings on Escape without leaking to a background priority-1 handler and renders a bottom scroll fade", () => {
    const onBack = vi.fn();
    const backgroundDeny = vi.fn();

    function BackgroundApproval() {
      useHotkey("escape", () => { backgroundDeny(); }, { global: true, priority: 1 });
      return <textarea aria-label="Background composer" />;
    }

    render(
      <>
        <BackgroundApproval />
        <SettingsPage onBack={onBack} />
      </>,
    );

    expect(screen.getByTestId("settings-scroll-fade")).toBeTruthy();
    const modal = screen.getByTestId("settings-modal");
    expect(modal.contains(document.activeElement)).toBe(true);

    // Even if Escape originates while focus is outside Settings (e.g. a background composer),
    // Settings takes priority 25, closes cleanly, and never triggers the background approval deny handler.
    const bgComposer = screen.getByRole("textbox", { name: "Background composer" });
    bgComposer.focus();
    fireEvent.keyDown(bgComposer, { key: "Escape" });

    expect(onBack).toHaveBeenCalledTimes(1);
    expect(backgroundDeny).not.toHaveBeenCalled();
  });
});

describe("Settings modal dialog semantics, focus trap & visibility toggles", () => {
  it("exposes role=dialog, aria-modal=true, narrow nav toggle, and traps Tab focus inside the modal", () => {
    render(<TooltipProvider><SettingsPage initialTab="general" onBack={vi.fn()} /></TooltipProvider>);
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const toggle = screen.getByRole("button", { name: "Toggle settings navigation" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // Shift+Tab from the first focusable element wraps to the last focusable inside the modal.
    toggle.focus();
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(toggle);
  });

  it("exposes unified Status bar and Sidebar visibility switches in Appearance", async () => {
    const { statusBar } = await import("@/lib/api");
    const setSettingsSpy = vi.spyOn(statusBar, "setSettings").mockResolvedValue({
      visible: true,
      usage: true,
      resources: true,
      percent: "used",
      usageMode: "detailed",
      usageRefreshMinutes: 1,
    });
    const { getSidebarVisibilityOverrides, setSidebarVisibilityOverrides } = await import("@/components/layout/ProjectRail");
    setSidebarVisibilityOverrides(null);

    render(<TooltipProvider><SettingsPage initialTab="appearance" onBack={vi.fn()} /></TooltipProvider>);
    const statusSwitch = screen.getByRole("switch", { name: "Status bar" });
    const initiallyVisible = statusSwitch.getAttribute("aria-checked") === "true";
    fireEvent.click(statusSwitch);
    expect(setSettingsSpy).toHaveBeenCalledWith({ visible: !initiallyVisible });

    openFold("Sidebar");
    const accountSwitch = screen.getByRole("switch", { name: "Account in the sidebar" });
    expect(accountSwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(accountSwitch);
    expect(getSidebarVisibilityOverrides().showAccountFooter).toBe(true);

    const marksSwitch = screen.getByRole("switch", { name: "A status mark on every row" });
    fireEvent.click(marksSwitch);
    expect(getSidebarVisibilityOverrides().showStatusMarks).toBe(true);

    const extrasSwitch = screen.getByRole("switch", { name: "Changes, pull requests and ports on rows" });
    fireEvent.click(extrasSwitch);
    expect(getSidebarVisibilityOverrides().showRowExtras).toBe(true);

    setSidebarVisibilityOverrides(null);
  });

  it("groups Notifications search results under Notifications with live controls and opens deep links", () => {
    render(<TooltipProvider><SettingsPage initialTab="general" onBack={vi.fn()} /></TooltipProvider>);
    const input = screen.getByRole("combobox", { name: "Search settings" });
    fireEvent.change(input, { target: { value: "sounds" } });

    const notificationsGroup = screen.getByRole("rowgroup", { name: "Notifications" });
    const soundsRow = within(notificationsGroup).getByRole("row", { name: /Sounds/ });
    const liveSwitch = within(soundsRow).getByRole("switch", { name: "Sounds" });
    expect(liveSwitch).toBeTruthy();

    fireEvent.click(soundsRow);
    expect(screen.getByRole("heading", { level: 2, name: "Notifications" })).toBeTruthy();
    expect(document.querySelectorAll('[data-setting-id="general.sounds"]')).toHaveLength(1);
    expect(document.activeElement).toBe(document.querySelector('[data-setting-id="general.sounds"]'));
  });
});

describe("One home per setting, and links that find it", () => {
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-setting-id="${id}"]`);

  // Rows inside a fold: the link opens the fold, so the row can be seen and used.
  it.each([
    ["general.customOrder", "Appearance", "Sidebar"],
    ["appearance.colourVision", "Appearance", "Easier to see and hear"],
    ["appearance.terminalFont", "Appearance", "Code and terminals"],
    ["general.longPasteAsAttachment", "Chats", "Composer details"],
    ["general.secondOpinionButton", "Chats", "Under and around replies"],
    ["general.quickChatRetention", "Chats", "Quick chats"],
    ["general.layeredConfiguration", "General", "Settings file"],
  ] as const)("opens the fold around %s", (id, page, fold) => {
    render(<SettingsPage initialTab={id} onBack={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(page);
    expect(screen.getByRole("button", { name: fold }).getAttribute("aria-expanded")).toBe("true");
    expect(row(id)?.closest("[inert]")).toBeNull();
    expect(document.activeElement).toBe(row(id));
    expect(row(id)?.dataset.settingHighlight).toBe("on");
  });

  it("keeps a fold closed to the keyboard until it is opened", () => {
    render(<SettingsPage initialTab="appearance" onBack={vi.fn()} />);
    const fold = screen.getByRole("button", { name: "Code and terminals" });
    expect(row("appearance.terminalFont")?.closest("[inert]")).toBeTruthy();
    fireEvent.click(fold);
    expect(row("appearance.terminalFont")?.closest("[inert]")).toBeNull();
    fireEvent.click(fold);
    expect(row("appearance.terminalFont")?.closest("[inert]")).toBeTruthy();
  });

  it.each([
    ["agents.followUps", "general.followUps", "Chats"],
    ["account.github", "integrations.github", "Connections"],
    ["general.restartWhenIdle", "about.restartWhenIdle", "Updates and about"],
  ] as const)("follows an old link to %s to the setting’s one home", async (old, id, page) => {
    render(<TooltipProvider><SettingsPage initialTab={old as SettingsTab} onBack={vi.fn()} /></TooltipProvider>);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(page);
    expect(document.querySelectorAll(`[data-setting-id="${id}"]`)).toHaveLength(1);
    await act(async () => {});
  });

  it("shows no row twice on any page", async () => {
    for (const page of ["general", "conversations", "browser", "appearance", "notifications", "securitySandbox"] as const) {
      const view = render(<TooltipProvider><SettingsPage initialTab={page} onBack={vi.fn()} /></TooltipProvider>);
      const ids = [...document.querySelectorAll<HTMLElement>("[data-setting-id]")].map((element) => element.dataset.settingId);
      expect(ids.filter((id, index) => ids.indexOf(id) !== index), page).toEqual([]);
      await act(async () => {});
      view.unmount();
    }
  });
});

it("lands on the changelog when Diagnostics was open on the same page", async () => {
  const view = render(<SettingsPage initialTab="about.diagnostics" openRequest={1} onBack={vi.fn()} />);
  view.rerender(<SettingsPage initialTab="about.changelog" openRequest={2} onBack={vi.fn()} />);
  // The fold around it opens first; the row is focused once it has.
  await waitFor(() => expect(document.activeElement?.getAttribute("data-setting-id")).toBe("about.changelog"));
  expect(document.activeElement?.closest("[inert]")).toBeNull();
  await act(async () => {});
});

it("opens Create organization on the page that has it, not on the organization that is open", async () => {
  render(<SettingsPage initialTab="organizations.create" onBack={vi.fn()} />);
  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Organizations");
  await act(async () => {});
});
