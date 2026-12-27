import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { openFolds } from "@/test/settingsFold";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionStatus } from "@terminalx/portable/sessionStatus";
import { AppearanceTab } from "./SettingsSections";
import { StatusBadge, StatusMarkIcon } from "@/components/ui/SessionStatus";
import { Working } from "@/components/ui/StatusMark";
import { noteExperimentalSettings, resetExperimentalSettingsForTests } from "@/lib/experimentalSettings";
import { applyFileTheme, getTheme, legacyThemePreferences, setColourVision, setContrast, setLowContrast, setMode, setTheme } from "@/lib/theme";

describe("PRO-172 colour vision, low contrast and experimental matrix working indicator", () => {
  beforeEach(() => {
    localStorage.clear();
    setTheme("den");
    setMode("dark");
    setColourVision("default");
    setContrast("default");
    resetExperimentalSettingsForTests();
  });

  afterEach(() => {
    cleanup();
    resetExperimentalSettingsForTests();
  });

  it("toggles low contrast and colour vision modes and updates root attributes", () => {
    render(<AppearanceTab />);
    openFolds();

    const level = within(screen.getByRole("radiogroup", { name: "Contrast" }));
    expect(level.getByRole("radio", { name: "Default" }).getAttribute("aria-checked")).toBe("true");
    expect(document.documentElement.getAttribute("data-low-contrast")).toBeNull();

    fireEvent.click(level.getByRole("radio", { name: "Low" }));
    expect(getTheme().lowContrast).toBe(true);
    expect(document.documentElement.getAttribute("data-low-contrast")).toBe("true");

    const vision = screen.getByLabelText("Colour vision") as HTMLSelectElement;
    expect(vision.value).toBe("default");
    expect(document.documentElement.getAttribute("data-colour-vision")).toBeNull();

    fireEvent.change(vision, { target: { value: "red-green" } });
    expect(getTheme().colourVision).toBe("red-green");
    expect(document.documentElement.getAttribute("data-colour-vision")).toBe("red-green");

    fireEvent.change(vision, { target: { value: "blue-yellow" } });
    expect(getTheme().colourVision).toBe("blue-yellow");
    expect(document.documentElement.getAttribute("data-colour-vision")).toBe("blue-yellow");

    fireEvent.change(vision, { target: { value: "default" } });
    expect(document.documentElement.getAttribute("data-colour-vision")).toBeNull();
  });

  it("models Default, Low and Strong contrast as one setting that round-trips from either control", () => {
    render(<AppearanceTab />);
    openFolds();
    const pills = screen.getByRole("radiogroup", { name: "Contrast" });
    const pill = (name: string) => within(pills).getByRole("radio", { name });
    const root = document.documentElement;

    fireEvent.click(pill("Low"));
    expect(root.getAttribute("data-low-contrast")).toBe("true");
    expect(root.getAttribute("data-contrast")).toBeNull();
    expect(pill("Low").getAttribute("aria-checked")).toBe("true");

    // Strong replaces Low (never both), and the other control follows.
    fireEvent.click(pill("Strong"));
    expect(getTheme().contrast).toBe("strong");
    expect(root.getAttribute("data-contrast")).toBe("strong");
    expect(root.getAttribute("data-low-contrast")).toBeNull();
    expect(pill("Strong").getAttribute("aria-checked")).toBe("true");

    // Default turns both off; going back to Low from there restores Low.
    fireEvent.click(pill("Default"));
    expect(root.getAttribute("data-contrast")).toBeNull();
    expect(root.getAttribute("data-low-contrast")).toBeNull();
    fireEvent.click(pill("Low"));
    expect(pill("Low").getAttribute("aria-checked")).toBe("true");
    expect(root.getAttribute("data-low-contrast")).toBe("true");

    // The older switch API: off from Low is Default, and off never clears Strong.
    act(() => setLowContrast(false));
    expect(getTheme().contrast).toBe("default");
    act(() => setContrast("strong"));
    act(() => setLowContrast(false));
    expect(getTheme().contrast).toBe("strong");
  });

  it("persists the level and reapplies it at launch, migrating the older lowContrast key", () => {
    setContrast("strong");
    expect(localStorage.getItem("raccoon.contrast")).toBe("strong");
    expect(localStorage.getItem("raccoon.lowContrast")).toBe("false");

    // A settings file read at launch: the level it names is put back on the window.
    act(() => applyFileTheme({ contrast: "strong", lowContrast: false }, false));
    expect(document.documentElement.getAttribute("data-contrast")).toBe("strong");
    // A file from before `contrast` only says lowContrast.
    act(() => applyFileTheme({ lowContrast: true }, false));
    expect(getTheme().contrast).toBe("low");
    expect(document.documentElement.getAttribute("data-low-contrast")).toBe("true");
    expect(document.documentElement.getAttribute("data-contrast")).toBeNull();
    // An older build turned Low off after this one chose Low: its choice stands.
    act(() => applyFileTheme({ contrast: "low", lowContrast: false }, false));
    expect(getTheme().contrast).toBe("default");
    act(() => applyFileTheme({}, false));
    expect(getTheme().contrast).toBe("default");

    // Choices stored before the settings file move into it as one level.
    localStorage.clear();
    localStorage.setItem("raccoon.contrast", "strong");
    expect(legacyThemePreferences()).toEqual({ contrast: "strong", lowContrast: false });
    localStorage.clear();
    localStorage.setItem("raccoon.lowContrast", "true");
    expect(legacyThemePreferences()).toEqual({ contrast: "low", lowContrast: true });
  });

  it("renders MatrixWorkingIndicator in sidebar and Overview status marks when enabled", () => {
    const working = sessionStatus({ tabs: [{ status: "in_progress" }] });
    render(
      <>
        <StatusMarkIcon status={working} />
        <StatusBadge status={working} />
        <Working />
      </>,
    );
    expect(screen.queryAllByTestId("matrix-working-indicator")).toHaveLength(0);

    act(() => noteExperimentalSettings({ nativeCodex: false, matrixWorkingIndicator: true }));
    expect(screen.getAllByTestId("matrix-working-indicator")).toHaveLength(3);
  });
});
