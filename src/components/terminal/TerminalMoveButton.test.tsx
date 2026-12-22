import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const moveTerminal = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/terminal", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/terminal")>()), moveTerminal }));
vi.mock("@/lib/sessions", () => ({ selectSession: vi.fn(), setActiveTab: vi.fn(), useSessionStore: () => ({ sessions: [] }) }));
vi.mock("@/lib/workspaceSetup", () => ({
  dismissSetup: vi.fn(),
  revealSetup: vi.fn(),
  setupFixPrompt: vi.fn(),
  setupLog: vi.fn(),
  setupRunKey: vi.fn(),
  useWorkspaceSetups: () => ({ runs: [], dismissed: [] }),
}));

import { getPrefs, setPrefs } from "@/lib/prefs";
import { TerminalMoveButton } from "./TerminalMoveButton";
import { showSetupLog } from "./WorkspaceSetupNotice";

beforeEach(() => setPrefs({ panelOpen: false, panelTerminalOpen: false, terminalDrawerOpen: false }));
afterEach(cleanup);

describe("a local shell's way to its terminals", () => {
  it("Move to dock opens the dock of the right panel, where the shell's tab is", async () => {
    render(<TerminalMoveButton id="s1:shell-1" docked={false} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Move to dock" })));
    expect(moveTerminal).toHaveBeenCalledWith("s1:shell-1", true);
    expect(getPrefs()).toMatchObject({ panelOpen: true, panelTerminalDock: true, panelTerminalOpen: true, terminalDrawerOpen: false });
  });

  it("Show setup log opens the drawer, not an empty right panel", () => {
    showSetupLog("s1");
    expect(getPrefs()).toMatchObject({ terminalDrawerOpen: true, panelOpen: false, panelTerminalOpen: false });
  });
});
