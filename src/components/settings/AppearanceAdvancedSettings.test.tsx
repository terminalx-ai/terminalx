import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { openFolds } from "@/test/settingsFold";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { ConversationsSettingsTab } from "./ConversationsSettingsTab";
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

describe("Text size, chat width and the screen reader mode", () => {
  it("applies data-font-scale and --fs-base when the text size changes", () => {
    render(<AppearanceTab />);
    const sizes = within(screen.getByRole("radiogroup", { name: "Text size" }));
    for (const [name, scale, px] of [["Large", "lg", "16px"], ["Small", "sm", "12px"], ["Default", "md", "14px"]] as const) {
      fireEvent.click(sizes.getByRole("radio", { name }));
      expect(getPrefs().fontScale).toBe(scale);
      expect(document.documentElement.dataset.fontScale).toBe(scale);
      expect(document.documentElement.style.getPropertyValue("--fs-base")).toBe(px);
    }
  });

  it("keeps how chats are laid out on the Chats page, and nowhere on Appearance", () => {
    const appearance = render(<AppearanceTab />);
    for (const name of ["Chat layout", "Chat width", "How full the chat is"]) expect(screen.queryByRole("radiogroup", { name })).toBeNull();
    appearance.unmount();
    render(<ConversationsSettingsTab />);

    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Chat layout" })).getByRole("radio", { name: "Wide" }));
    expect(getPrefs().transcriptLayout).toBe("wide");

    const width = within(screen.getByRole("radiogroup", { name: "Chat width" }));
    fireEvent.click(width.getByRole("radio", { name: "Wide" }));
    expect(getPrefs().conversationWidth).toBe("wide");
    expect(document.documentElement.dataset.conversationWidth).toBe("wide");
    expect(document.documentElement.style.getPropertyValue("--conversation-max-width")).toBe("960px");
    expect(document.documentElement.style.getPropertyValue("--prose-measure")).toBe("90ch");
    fireEvent.click(width.getByRole("radio", { name: "Full" }));
    expect(getPrefs().conversationWidth).toBe("full");
    expect(document.documentElement.style.getPropertyValue("--conversation-max-width")).toBe("100%");
    expect(document.documentElement.style.getPropertyValue("--prose-measure")).toBe("none");

    openFolds();
    const indicator = within(screen.getByRole("radiogroup", { name: "How full the chat is" }));
    fireEvent.click(indicator.getAllByRole("radio")[1]);
    fireEvent.click(indicator.getByRole("radio", { name: "Off" }));
    expect(getPrefs().contextQuotaIndicator).toBe("off");
  });

  it("turns the screen reader mode on and off from its fold", () => {
    render(<AppearanceTab />);
    fireEvent.click(screen.getByRole("button", { name: "Easier to see and hear" }));
    const mode = screen.getByRole("switch", { name: "Screen reader mode" });
    expect(mode.closest("[inert]")).toBeNull();
    expect(mode.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(mode);
    expect(getPrefs().screenReaderMode).toBe(true);
    expect(document.documentElement.dataset.screenReaderMode).toBe("true");
    fireEvent.click(mode);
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
