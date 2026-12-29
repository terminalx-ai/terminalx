import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { openFolds } from "@/test/settingsFold";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppearanceTab } from "./SettingsSections";
import { resetAppZoom, getAppZoom } from "@/lib/appZoom";
import { setFontAvailabilityProbeForTests } from "@/lib/fonts";
import { getPrefs, setPrefs } from "@/lib/prefs";

describe("PRO-165 Appearance zoom, code font, ligatures, terminal font and size", () => {
  beforeEach(() => {
    localStorage.clear();
    resetAppZoom();
    setFontAvailabilityProbeForTests(null);
    setPrefs({
      appZoom: 100,
      codeFont: "geist-mono",
      codeFontCustom: "",
      codeLigatures: false,
      terminalFont: "",
      terminalFontSize: 13,
    });
  });

  afterEach(() => {
    cleanup();
    setFontAvailabilityProbeForTests(null);
    resetAppZoom();
  });

  it("changes app zoom between 50% and 300% and resets to 100%", () => {
    render(<AppearanceTab />);
    openFolds();
    const zoomSelect = screen.getByLabelText("App zoom") as HTMLSelectElement;
    expect(zoomSelect.value).toBe("100");
    expect(zoomSelect.options[0].value).toBe("50");
    expect(zoomSelect.options[zoomSelect.options.length - 1].value).toBe("300");

    fireEvent.change(zoomSelect, { target: { value: "200" } });
    expect(getAppZoom()).toBe(2);
    expect(getPrefs().appZoom).toBe(200);
    expect(document.documentElement.style.getPropertyValue("--app-zoom")).toBe("2");

    const resetBtn = screen.getByRole("button", { name: "Reset" });
    fireEvent.click(resetBtn);
    expect(getAppZoom()).toBe(1);
    expect(getPrefs().appZoom).toBe(100);
  });

  it("switches code font presets, toggles ligatures and reports missing custom fonts with fallback", () => {
    setFontAvailabilityProbeForTests((name) => name === "JetBrains Mono");
    render(<AppearanceTab />);
    openFolds();

    const select = screen.getByLabelText("Code font") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "ia-writer-mono" } });
    expect(getPrefs().codeFont).toBe("ia-writer-mono");
    expect(screen.getByTestId("code-font-preview").style.fontFamily).toContain("iA Writer Mono");

    const ligatures = screen.getByRole("switch", { name: "Code ligatures" });
    fireEvent.click(ligatures);
    expect(getPrefs().codeLigatures).toBe(true);
    expect(screen.getByTestId("code-font-preview").style.fontFeatureSettings).toContain("liga");

    fireEvent.change(select, { target: { value: "custom" } });
    const input = screen.getByLabelText("Custom code font name");
    fireEvent.change(input, { target: { value: "Berkeley Mono" } });
    const applyButtons = screen.getAllByRole("button", { name: "Apply" });
    fireEvent.click(applyButtons[0]);

    const error = screen.getByTestId("code-font-error");
    expect(error.textContent).toContain("Berkeley Mono");
    expect(error.textContent).toContain("Geist Mono");
    expect(screen.getByTestId("code-font-preview").style.fontFamily).toContain("Geist Mono");
  });

  it("updates terminal font, missing-font notice and terminal font size preview", () => {
    setFontAvailabilityProbeForTests((name) => name === "FiraCode Nerd Font");
    render(<AppearanceTab />);
    openFolds();

    const termInput = screen.getByLabelText("Terminal font");
    fireEvent.change(termInput, { target: { value: "Nonexistent Mono" } });
    fireEvent.keyDown(termInput, { key: "Enter" });

    const error = screen.getByTestId("terminal-font-error");
    expect(error.textContent).toContain("Nonexistent Mono");
    expect(error.textContent).toContain("Geist Mono");

    fireEvent.change(termInput, { target: { value: "FiraCode Nerd Font" } });
    fireEvent.keyDown(termInput, { key: "Enter" });
    expect(screen.queryByTestId("terminal-font-error")).toBeNull();
    expect(screen.getByTestId("terminal-font-preview").style.fontFamily).toContain("FiraCode Nerd Font");
    expect(screen.getByTestId("terminal-font-preview").style.fontFamily).toContain("Symbols Nerd Font Mono");

    const slider = screen.getByLabelText("Terminal font size") as HTMLInputElement;
    fireEvent.change(slider, { target: { value: "18" } });
    expect(getPrefs().terminalFontSize).toBe(18);
    expect(screen.getByTestId("terminal-font-size-value").textContent).toBe("18 px");
    expect(screen.getByTestId("terminal-font-preview").style.fontSize).toBe("18px");
  });
});
