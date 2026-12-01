import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, setPrefs } from "@/lib/prefs";

vi.mock("./AgentExecutable", () => ({ AgentExecutableRow: () => <div data-testid="agent-executable-stub" /> }));
vi.mock("./AdvancedTerminalSettings", () => ({ AdvancedTerminalSettings: () => <div data-testid="advanced-terminal-stub" /> }));
vi.mock("./WorktreeFolderRow", () => ({ WorktreeFolderRow: () => <div data-testid="worktree-folder-stub" /> }));

const { AdvancedTab } = await import("./AdvancedSettings");

beforeEach(() => {
  setPrefs({ syncFilesInNewCloudWorkspaces: false });
});

afterEach(cleanup);

describe("Settings › Advanced › Sync files in new cloud workspaces (PRO-143)", () => {
  it("defaults off and toggles the preference", () => {
    render(<AdvancedTab />);
    const toggle = screen.getByRole("switch", { name: "Sync files in new cloud workspaces" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(getPrefs().syncFilesInNewCloudWorkspaces).toBe(false);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(getPrefs().syncFilesInNewCloudWorkspaces).toBe(true);
  });
});
