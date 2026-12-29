import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { openFolds } from "@/test/settingsFold";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppearanceTab } from "./SettingsSections";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { syncTufteSidenotes } from "@/lib/tufteSidenotes";

describe("PRO-168 Appearance code themes and Tufte markdown style", () => {
  beforeEach(() => {
    localStorage.clear();
    setPrefs({ codeTheme: "den", markdownStyle: "default" });
  });

  afterEach(() => {
    cleanup();
  });

  it("offers all 9 code themes grouped into Dark and Light and updates the live preview", () => {
    render(<AppearanceTab />);
    openFolds();
    const select = screen.getByLabelText("Code theme") as HTMLSelectElement;
    const options = [...select.querySelectorAll("option")].map((opt) => opt.value);
    expect(options).toEqual([
      "den",
      "catppuccin-mocha",
      "dracula",
      "nord",
      "tokyo-night",
      "gruvbox-dark",
      "solarized-dark",
      "catppuccin-latte",
      "github-light",
    ]);

    fireEvent.change(select, { target: { value: "dracula" } });
    expect(getPrefs().codeTheme).toBe("dracula");
    expect(screen.getByTestId("code-theme-preview").getAttribute("data-code-theme-id")).toBe("dracula");
    expect(document.documentElement.getAttribute("data-code-theme")).toBe("dracula");
  });

  it("switches Markdown style between Default and Tufte with a live preview", () => {
    render(<AppearanceTab />);
    openFolds();
    const group = screen.getByRole("radiogroup", { name: "Markdown files" });
    const defaultRadio = within(group).getByRole("radio", { name: /Default/ });
    const tufteRadio = within(group).getByRole("radio", { name: /Tufte/ });

    expect(defaultRadio.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("markdown-style-preview").getAttribute("data-markdown-style")).toBe("default");
    expect(screen.queryByTestId("markdown-preview-sidenote")).toBeNull();

    fireEvent.click(tufteRadio);
    expect(getPrefs().markdownStyle).toBe("tufte");
    expect(tufteRadio.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("markdown-style-preview").getAttribute("data-markdown-style")).toBe("tufte");
    expect(screen.getByTestId("markdown-preview-sidenote")).toBeTruthy();
  });

  it("promotes GFM footnotes into Tufte sidenotes and cleans up when disabled", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <div class="prose-chat">
        <p>Main text<sup><a data-footnote-ref href="#user-content-fn-1">1</a></sup> continues.</p>
        <section data-footnotes>
          <ol><li id="user-content-fn-1">A helpful marginal note.<a data-footnote-backref href="#ref">↩</a></li></ol>
        </section>
      </div>
    `;
    syncTufteSidenotes(container, true);
    expect(container.getAttribute("data-sidenotes-ready")).toBe("true");
    const note = container.querySelector("[data-tufte-sidenote]");
    expect(note?.textContent).toBe("1A helpful marginal note.");

    syncTufteSidenotes(container, false);
    expect(container.getAttribute("data-sidenotes-ready")).toBeNull();
    expect(container.querySelector("[data-tufte-sidenote]")).toBeNull();
  });
});
