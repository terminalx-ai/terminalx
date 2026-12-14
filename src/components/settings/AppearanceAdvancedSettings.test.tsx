import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { AppearanceTab } from "./SettingsSections";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => new Promise(() => {})) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setTheme: vi.fn() }) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));

beforeEach(() => {
  localStorage.clear();
  setPrefs({
    fontScale: "md",
    transcriptLayout: "chat",
    conversationWidth: "default",
    contextQuotaIndicator: "menu",
    screenReaderMode: false,
  });
});

afterEach(cleanup);

describe("Appearance font size and Advanced Settings controls", () => {
  it("applies data-font-scale and --fs-base when Font size changes in Appearance", () => {
    render(<AppearanceTab />);
    const fontSizeSelect = screen.getByLabelText("Font size") as HTMLSelectElement;

    fireEvent.change(fontSizeSelect, { target: { value: "lg" } });
    expect(getPrefs().fontScale).toBe("lg");
    expect(document.documentElement.dataset.fontScale).toBe("lg");
    expect(document.documentElement.style.getPropertyValue("--fs-base")).toBe("16px");

    fireEvent.change(fontSizeSelect, { target: { value: "sm" } });
    expect(getPrefs().fontScale).toBe("sm");
    expect(document.documentElement.dataset.fontScale).toBe("sm");
    expect(document.documentElement.style.getPropertyValue("--fs-base")).toBe("12px");

    fireEvent.change(fontSizeSelect, { target: { value: "md" } });
    expect(getPrefs().fontScale).toBe("md");
    expect(document.documentElement.dataset.fontScale).toBe("md");
    expect(document.documentElement.style.getPropertyValue("--fs-base")).toBe("14px");
  });

  it("renders Chat layout, Conversation width, Context and quota indicator, and Accessibility Screen reader mode under Advanced Settings", () => {
    render(<AppearanceTab />);
    const details = screen.getByTestId("appearance-advanced-settings") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    fireEvent.click(details.querySelector("summary")!);

    // 1. Chat layout section
    const chatLayoutSection = screen.getByTestId("appearance-chat-layout-section");
    expect(within(chatLayoutSection).getByRole("heading", { name: "Chat layout" })).toBeTruthy();

    const chatLayoutGroup = within(chatLayoutSection).getByRole("radiogroup", { name: "Chat layout" });
    fireEvent.click(within(chatLayoutGroup).getByRole("radio", { name: "Wide" }));
    expect(getPrefs().transcriptLayout).toBe("wide");

    const widthGroup = within(chatLayoutSection).getByRole("radiogroup", { name: "Conversation width" });
    fireEvent.click(within(widthGroup).getByRole("radio", { name: "Wide" }));
    expect(getPrefs().conversationWidth).toBe("wide");
    expect(document.documentElement.dataset.conversationWidth).toBe("wide");
    expect(document.documentElement.style.getPropertyValue("--conversation-max-width")).toBe("960px");
    expect(document.documentElement.style.getPropertyValue("--prose-measure")).toBe("90ch");

    fireEvent.click(within(widthGroup).getByRole("radio", { name: "Full" }));
    expect(getPrefs().conversationWidth).toBe("full");
    expect(document.documentElement.style.getPropertyValue("--conversation-max-width")).toBe("100%");
    expect(document.documentElement.style.getPropertyValue("--prose-measure")).toBe("none");

    // 2. Context and quota indicator section
    const contextQuotaSection = screen.getByTestId("appearance-context-quota-section");
    expect(within(contextQuotaSection).getByRole("heading", { name: "Context and quota indicator" })).toBeTruthy();

    const indicatorGroup = within(contextQuotaSection).getByRole("radiogroup", { name: "Context and quota indicator" });
    fireEvent.click(within(indicatorGroup).getByRole("radio", { name: "Inline" }));
    expect(getPrefs().contextQuotaIndicator).toBe("inline");

    fireEvent.click(within(indicatorGroup).getByRole("radio", { name: "Off" }));
    expect(getPrefs().contextQuotaIndicator).toBe("off");

    // 3. Accessibility section with Screen reader mode
    const a11ySection = screen.getByTestId("appearance-accessibility-section");
    expect(within(a11ySection).getByRole("heading", { name: "Accessibility" })).toBeTruthy();

    const srSwitch = within(a11ySection).getByRole("switch", { name: "Screen reader mode" });
    expect(srSwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(srSwitch);
    expect(getPrefs().screenReaderMode).toBe(true);
    expect(document.documentElement.dataset.screenReaderMode).toBe("true");

    fireEvent.click(srSwitch);
    expect(getPrefs().screenReaderMode).toBe(false);
    expect(document.documentElement.dataset.screenReaderMode).toBeUndefined();
  });

  it("uses zero transition duration, a still status mark, and scoped action reveal in Screen reader mode CSS", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles/accessibility.css"), "utf8");
    const srSection = css.slice(css.indexOf("/* ---------- Screen reader mode"));
    expect(srSection).toContain("transition-duration: 0s !important;");
    expect(srSection).not.toContain("transition-duration: 0.01ms !important;");
    expect(srSection).toContain('[data-screen-reader-mode="true"] .status-pinwheel .status-pinwheel-dot');
    expect(srSection).toMatch(/\[data-screen-reader-mode="true"\] \.status-pinwheel \.status-pinwheel-dot \{\s*animation: none !important;/);
    expect(srSection).toContain('[data-screen-reader-mode="true"] [data-turn] button.opacity-0');
    expect(srSection).toContain('[data-screen-reader-mode="true"] [data-testid="conversation-list"] button.opacity-0');
    expect(srSection).toContain('[data-screen-reader-mode="true"] [data-right-panel] [role="tablist"] button.opacity-0');
  });
});
