import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppearanceTab } from "./SettingsSections";
import { setPrefs } from "@/lib/prefs";
import { ACCENTS, THEME_DEFAULT_ACCENT, getTheme, setAccent, setMode, setTheme, toggleMode } from "@/lib/theme";

describe("PRO-301 Appearance accent, coloured sidebar diffs and light/dark toggle", () => {
  beforeEach(() => {
    localStorage.clear();
    setTheme("den");
    setMode("dark");
    setAccent("default");
    setPrefs({ colourLineCounts: false });
  });

  afterEach(() => {
    cleanup();
  });

  it("marks the active theme's default accent and updates data-accent across selections", () => {
    render(<AppearanceTab />);
    const group = screen.getByRole("radiogroup", { name: "Accent" });
    const radios = within(group).getAllByRole("radio");
    expect(radios).toHaveLength(ACCENTS.length + 1);

    // Den has no colour of its own: its default is ink, and it starts selected without a data-accent override attribute.
    const ink = within(group).getByRole("radio", { name: "Black and white (Theme default)" });
    expect(ink.getAttribute("aria-checked")).toBe("true");
    expect(document.documentElement.getAttribute("data-accent")).toBeNull();

    // Selecting Violet sets data-accent="violet" and persists it.
    const violet = within(group).getByRole("radio", { name: "Violet" });
    fireEvent.click(violet);
    expect(getTheme().accent).toBe("violet");
    expect(document.documentElement.getAttribute("data-accent")).toBe("violet");
    expect(localStorage.getItem("raccoon.accent")).toBe("violet");
    expect(violet.getAttribute("aria-checked")).toBe("true");

    // Switching themes moves the "(Theme default)" marker to the new theme's accent (Slate -> Blue).
    act(() => setTheme("slate"));
    expect(within(group).getByRole("radio", { name: "Blue (Theme default)" }).dataset.themeDefault).toBe("true");
    expect(THEME_DEFAULT_ACCENT.slate).toBe("blue");

    // Picking the theme default clears data-accent and stores "default".
    fireEvent.click(within(group).getByRole("radio", { name: "Blue (Theme default)" }));
    expect(getTheme().accent).toBe("default");
    expect(document.documentElement.getAttribute("data-accent")).toBeNull();
  });

  it("syncs accent changes from another window via storage events", () => {
    render(<AppearanceTab />);
    localStorage.setItem("raccoon.accent", "teal");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "raccoon.accent", newValue: "teal", storageArea: localStorage }));
    });
    expect(getTheme().accent).toBe("teal");
    expect(document.documentElement.getAttribute("data-accent")).toBe("teal");
  });

  it("flips light and dark when Mode is System to the opposite of what is showing", () => {
    setTheme("den");
    setMode("system");
    const showing = getTheme().resolvedMode;
    toggleMode();
    expect(getTheme().mode).toBe(showing === "dark" ? "light" : "dark");
    expect(getTheme().resolvedMode).toBe(showing === "dark" ? "light" : "dark");
  });
});
