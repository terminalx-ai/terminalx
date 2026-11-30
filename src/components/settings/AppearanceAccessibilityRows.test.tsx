import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionStatus } from "@terminalx/portable/sessionStatus";
import { AppearanceTab } from "./SettingsSections";
import { StatusBadge, StatusMarkIcon } from "@/components/ui/SessionStatus";
import { Working } from "@/components/ui/StatusMark";
import { noteExperimentalSettings, resetExperimentalSettingsForTests } from "@/lib/experimentalSettings";
import { getTheme, setColourVision, setLowContrast, setMode, setTheme } from "@/lib/theme";

describe("PRO-172 colour vision, low contrast and experimental matrix working indicator", () => {
  beforeEach(() => {
    localStorage.clear();
    setTheme("den");
    setMode("dark");
    setColourVision("default");
    setLowContrast(false);
    resetExperimentalSettingsForTests();
  });

  afterEach(() => {
    cleanup();
    resetExperimentalSettingsForTests();
  });

  it("toggles low contrast and colour vision modes and updates root attributes", () => {
    render(<AppearanceTab />);

    const lowContrast = screen.getByRole("switch", { name: "Low contrast" });
    expect(lowContrast.getAttribute("aria-checked")).toBe("false");
    expect(document.documentElement.getAttribute("data-low-contrast")).toBeNull();

    fireEvent.click(lowContrast);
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
