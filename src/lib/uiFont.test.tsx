import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fontSans = () => document.documentElement.style.getPropertyValue("--font-sans");

describe("Appearance › Interface font", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.style.removeProperty("--font-sans");
    vi.resetModules();
  });
  afterEach(cleanup);

  it("puts the stored font on the window at startup, before Settings is ever opened", async () => {
    localStorage.setItem("raccoon.uiFont", "geist");
    const { followUiFont, getUiFont } = await import("./uiFont");
    followUiFont();
    expect(getUiFont()).toBe("geist");
    expect(fontSans()).toContain('"Geist Variable"');
  });

  it("leaves the stylesheet's stack for the default and ignores an unknown stored value", async () => {
    localStorage.setItem("raccoon.uiFont", "comic-sans");
    const { followUiFont, getUiFont } = await import("./uiFont");
    followUiFont();
    expect(getUiFont()).toBe("schibsted");
    expect(fontSans()).toBe("");
  });

  it("keeps the Settings dropdown in step with the applied font, and stores a change", async () => {
    localStorage.setItem("raccoon.uiFont", "system");
    const { followUiFont, setUiFont } = await import("./uiFont");
    followUiFont();
    const { AppearanceTab } = await import("@/components/settings/SettingsSections");
    render(<AppearanceTab />);
    const select = screen.getByLabelText("App font") as HTMLSelectElement;
    expect(select.value).toBe("system");

    fireEvent.change(select, { target: { value: "geist" } });
    expect(localStorage.getItem("raccoon.uiFont")).toBe("geist");
    expect(fontSans()).toContain('"Geist Variable"');

    // A change made elsewhere (another window, or code) shows in the dropdown.
    act(() => setUiFont("schibsted"));
    expect(select.value).toBe("schibsted");
    expect(fontSans()).toBe("");
    // A cold import of the whole Settings module takes longer than the default limit.
  }, 60_000);

  it("takes a change made in another window", async () => {
    const { followUiFont, getUiFont } = await import("./uiFont");
    followUiFont();
    localStorage.setItem("raccoon.uiFont", "system");
    window.dispatchEvent(new StorageEvent("storage", { key: "raccoon.uiFont", storageArea: localStorage }));
    expect(getUiFont()).toBe("system");
    expect(fontSans()).toContain("system-ui");
  });
});
