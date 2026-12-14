import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  setNativeCodex: vi.fn(),
  setSessionCost: vi.fn(),
  setOrchestratorRuns: vi.fn(),
  setOpenCode: vi.fn(),
  setBots: vi.fn(),
  setMatrixWorkingIndicator: vi.fn(),
  setGraphiteStacks: vi.fn(),
  setExperimentalChatTerminalHandoff: vi.fn(),
  setExperimentalLegacyPtyAgent: vi.fn(),
  setComputerUseOwnApp: vi.fn(),
  setWorktreeFromRemoteMain: vi.fn(),
  setAntigravityClaudeGptLimits: vi.fn(),
  setAgentSessionToolsMcp: vi.fn(),
  setCursor: vi.fn(),
  setCustomAgents: vi.fn(),
  setJira: vi.fn(),
  setGitlab: vi.fn(),
  unsupported: vi.fn(),
  refreshHarnesses: vi.fn(async () => {}),
  refreshModels: vi.fn(async () => {}),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@/lib/api", () => ({
  experimental: { settings: mocks.settings, setNativeCodex: mocks.setNativeCodex, setSessionCost: mocks.setSessionCost, setOrchestratorRuns: mocks.setOrchestratorRuns, setOpenCode: mocks.setOpenCode, setBots: mocks.setBots, setMatrixWorkingIndicator: mocks.setMatrixWorkingIndicator, setGraphiteStacks: mocks.setGraphiteStacks, setExperimentalChatTerminalHandoff: mocks.setExperimentalChatTerminalHandoff, setExperimentalLegacyPtyAgent: mocks.setExperimentalLegacyPtyAgent, setComputerUseOwnApp: mocks.setComputerUseOwnApp, setWorktreeFromRemoteMain: mocks.setWorktreeFromRemoteMain, setAntigravityClaudeGptLimits: mocks.setAntigravityClaudeGptLimits, setAgentSessionToolsMcp: mocks.setAgentSessionToolsMcp, setCursor: mocks.setCursor, setCustomAgents: mocks.setCustomAgents, setJira: mocks.setJira, setGitlab: mocks.setGitlab, unsupported: mocks.unsupported },
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

vi.mock("@/lib/sessions", () => ({ refreshHarnesses: mocks.refreshHarnesses }));
vi.mock("@/lib/models", () => ({ refreshModels: mocks.refreshModels }));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(event, handler);
    return () => mocks.listeners.delete(event);
  }),
}));

const { ExperimentalTab } = await import("./ExperimentalSettings");

beforeEach(() => {
  mocks.settings.mockReset().mockResolvedValue({ nativeCodex: false });
  mocks.setNativeCodex.mockReset();
  mocks.setSessionCost.mockReset();
  mocks.setOrchestratorRuns.mockReset();
  mocks.setOpenCode.mockReset();
  mocks.setBots.mockReset();
  mocks.setMatrixWorkingIndicator.mockReset();
  mocks.setGraphiteStacks.mockReset();
  mocks.setExperimentalChatTerminalHandoff.mockReset();
  mocks.setExperimentalLegacyPtyAgent.mockReset();
  mocks.setComputerUseOwnApp.mockReset();
  mocks.setWorktreeFromRemoteMain.mockReset();
  mocks.setAntigravityClaudeGptLimits.mockReset();
  mocks.setAgentSessionToolsMcp.mockReset();
  mocks.setCursor.mockReset();
  mocks.setCustomAgents.mockReset();
  mocks.setJira.mockReset();
  mocks.setGitlab.mockReset();
  mocks.unsupported.mockReset().mockResolvedValue({});
  mocks.refreshHarnesses.mockClear();
  mocks.refreshModels.mockClear();
});
afterEach(cleanup);

const toggle = () => screen.getByRole("switch", { name: "Native Codex" });

describe("Settings → Experimental: session cost (PRO-273)", () => {
  const cost = () => screen.getByRole("switch", { name: "Session cost" });

  it("is off by default, says the figure is not a bill, and saves only its own switch", async () => {
    mocks.setSessionCost.mockResolvedValue({ nativeCodex: false, sessionCost: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(cost().hasAttribute("disabled")).toBe(false));
    expect(cost().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("experimental-settings").textContent).toContain("not what you are billed");
    fireEvent.click(cost());
    await waitFor(() => expect(mocks.setSessionCost).toHaveBeenCalledWith(true));
    await waitFor(() => expect(cost().getAttribute("aria-checked")).toBe("true"));
    expect(mocks.setNativeCodex).not.toHaveBeenCalled();
  });
});

describe("Settings → Experimental: no Machines switch (PRO-360)", () => {
  it("offers no Machines switch: Machines is on for everyone, in Settings → Machines", async () => {
    render(<ExperimentalTab />);
    await waitFor(() => expect(toggle().hasAttribute("disabled")).toBe(false));
    expect(screen.queryByRole("switch", { name: "Machines" })).toBeNull();
    expect(screen.getByTestId("experimental-settings").textContent).not.toContain("Settings → Machines");
  });
});

describe("Settings → Experimental (#644)", () => {
  it("offers Native Codex off by default and says what it changes in plain words", async () => {
    render(<ExperimentalTab />);
    await waitFor(() => expect(toggle().hasAttribute("disabled")).toBe(false));
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    const text = screen.getByTestId("experimental-settings").textContent ?? "";
    for (const said of ["connect to Codex directly", "shows when it compacts", "Codex 0.164.0 or newer", "Codex’s own terminal"]) {
      expect(text).toContain(said);
    }
  });

  it("turns it on for the next new session and shows what the Mac saved", async () => {
    mocks.setNativeCodex.mockResolvedValue({ nativeCodex: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(toggle().hasAttribute("disabled")).toBe(false));
    fireEvent.click(toggle());
    await waitFor(() => expect(mocks.setNativeCodex).toHaveBeenCalledWith(true));
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
  });

  it("puts the switch back and says why when saving fails", async () => {
    mocks.settings.mockResolvedValue({ nativeCodex: true });
    mocks.setNativeCodex.mockRejectedValue(new Error("settings.json is not writable"));
    render(<ExperimentalTab />);
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(toggle());
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("settings.json is not writable"));
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });

  it("follows a change made from a paired phone while it is open", async () => {
    render(<ExperimentalTab />);
    await waitFor(() => expect(toggle().hasAttribute("disabled")).toBe(false));
    await waitFor(() => expect(mocks.listeners.has("experimental_settings_changed")).toBe(true));
    mocks.listeners.get("experimental_settings_changed")!({ payload: { nativeCodex: true } });
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
    cleanup();
    await waitFor(() => expect(mocks.listeners.has("experimental_settings_changed")).toBe(false));
  });
});

describe("Settings → Experimental: orchestration runs hidden", () => {
  it("hides the Orchestration runs switch while orchestration is disabled", async () => {
    mocks.settings.mockResolvedValue({ nativeCodex: false, orchestratorRuns: false });
    render(<ExperimentalTab />);
    await waitFor(() => expect(toggle().hasAttribute("disabled")).toBe(false));
    expect(screen.queryByRole("switch", { name: "Orchestration runs" })).toBeNull();
    expect(screen.getByTestId("experimental-settings").textContent).not.toContain("Settings → Orchestrator");
  });
});

describe("Settings → Experimental: Bots (PRO-466)", () => {
  const bots = () => screen.getByRole("switch", { name: "Bots" });

  it("is off by default and says what it turns on", async () => {
    render(<ExperimentalTab />);
    await waitFor(() => expect(bots().hasAttribute("disabled")).toBe(false));
    expect(bots().getAttribute("aria-checked")).toBe("false");
    const text = screen.getByTestId("experimental-settings").textContent ?? "";
    for (const said of ["AI employees with standing roles", "the terminalx bots commands"]) expect(text).toContain(said);
  });

  it("saves only its own switch and tells the rest of the app at once", async () => {
    mocks.settings.mockResolvedValue({ nativeCodex: true, bots: false });
    mocks.setBots.mockResolvedValue({ nativeCodex: true, bots: true });
    const { useExperimentalSettings, resetExperimentalSettingsForTests } = await import("@/lib/experimentalSettings");
    resetExperimentalSettingsForTests();
    const Shown = () => <output data-testid="bots-on">{String(useExperimentalSettings()?.bots === true)}</output>;
    render(<><ExperimentalTab /><Shown /></>);
    await waitFor(() => expect(bots().hasAttribute("disabled")).toBe(false));
    expect(screen.getByTestId("bots-on").textContent).toBe("false");
    fireEvent.click(bots());
    await waitFor(() => expect(mocks.setBots).toHaveBeenCalledWith(true));
    await waitFor(() => expect(bots().getAttribute("aria-checked")).toBe("true"));
    expect(mocks.setNativeCodex).not.toHaveBeenCalled();
    expect(mocks.setOrchestratorRuns).not.toHaveBeenCalled();
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await waitFor(() => expect(screen.getByTestId("bots-on").textContent).toBe("true"));
    resetExperimentalSettingsForTests();
  });

  it("follows a change made elsewhere, and goes back with the reason when saving fails", async () => {
    mocks.setBots.mockRejectedValue(new Error("settings.json is not writable"));
    render(<ExperimentalTab />);
    await waitFor(() => expect(bots().hasAttribute("disabled")).toBe(false));
    await waitFor(() => expect(mocks.listeners.has("experimental_settings_changed")).toBe(true));
    mocks.listeners.get("experimental_settings_changed")!({ payload: { nativeCodex: false, bots: true } });
    await waitFor(() => expect(bots().getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(bots());
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("settings.json is not writable"));
    expect(bots().getAttribute("aria-checked")).toBe("true");
  });
});

describe("Settings → Experimental: OpenCode (PRO-157)", () => {
  const openCode = () => screen.getByRole("switch", { name: "OpenCode" });

  it("is off until turned on, then offers OpenCode in the agent and model pickers at once", async () => {
    mocks.setOpenCode.mockResolvedValue({ nativeCodex: false, opencode: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(openCode().hasAttribute("disabled")).toBe(false));
    expect(openCode().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("experimental-settings").textContent).toContain("Tabs already on OpenCode run either way.");
    fireEvent.click(openCode());
    await waitFor(() => expect(openCode().getAttribute("aria-checked")).toBe("true"));
    expect(mocks.setOpenCode).toHaveBeenCalledWith(true);
    expect(mocks.setNativeCodex).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.refreshHarnesses).toHaveBeenCalledTimes(1));
    expect(mocks.refreshModels).toHaveBeenCalledTimes(1);
  });

  it("puts the switch back and says why when saving fails", async () => {
    mocks.setOpenCode.mockRejectedValue(new Error("The settings file has a problem."));
    render(<ExperimentalTab />);
    await waitFor(() => expect(openCode().hasAttribute("disabled")).toBe(false));
    fireEvent.click(openCode());
    expect((await screen.findByRole("alert")).textContent).toBe("The settings file has a problem.");
    expect(openCode().getAttribute("aria-checked")).toBe("false");
    expect(mocks.refreshHarnesses).not.toHaveBeenCalled();
  });
});

describe("Settings → Experimental: switches this computer cannot run", () => {
  it("keeps a switch the runtime says cannot run here off and disabled, and says why", async () => {
    mocks.settings.mockResolvedValue({ nativeCodex: false, localVmTasks: true, bots: true });
    mocks.unsupported.mockResolvedValue({ localVmTasks: "Local VM tasks need a Mac with Apple silicon, or Linux." });
    render(<ExperimentalTab />);
    const vm = () => screen.getByRole("switch", { name: "Local VM tasks" });
    await waitFor(() => expect(screen.getByTestId("experimental-unsupported-note").textContent).toBe("Local VM tasks need a Mac with Apple silicon, or Linux."));
    expect(vm().hasAttribute("disabled")).toBe(true);
    expect(vm().getAttribute("aria-checked")).toBe("false");
    await waitFor(() => expect(screen.getByRole("switch", { name: "Bots" }).hasAttribute("disabled")).toBe(false));
  });

  it("says nothing where every switch can run", async () => {
    render(<ExperimentalTab />);
    await waitFor(() => expect(toggle().hasAttribute("disabled")).toBe(false));
    expect(screen.queryByTestId("experimental-unsupported-note")).toBeNull();
  });
});

describe("Settings → Experimental: Graphite stacks (PRO-259)", () => {
  const gtSwitch = () => screen.getByRole("switch", { name: "Graphite stacks" });

  it("is off by default and saves its toggle without touching other switches", async () => {
    mocks.setGraphiteStacks.mockResolvedValue({ nativeCodex: false, graphiteStacks: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(gtSwitch().hasAttribute("disabled")).toBe(false));
    expect(gtSwitch().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("experimental-settings").textContent).toContain("When off, TerminalX never runs gt.");
    fireEvent.click(gtSwitch());
    await waitFor(() => expect(mocks.setGraphiteStacks).toHaveBeenCalledWith(true));
    await waitFor(() => expect(gtSwitch().getAttribute("aria-checked")).toBe("true"));
    expect(mocks.setNativeCodex).not.toHaveBeenCalled();
  });
});

describe("Settings → Experimental: Chat↔Terminal handoff & Legacy PTY agent mode (PRO-606)", () => {
  const handoffSwitch = () => screen.getByRole("switch", { name: "Chat↔Terminal handoff" });
  const legacyPtySwitch = () => screen.getByRole("switch", { name: "Legacy PTY agent mode" });

  it("defaults both switches OFF and persists toggling each independently", async () => {
    mocks.setExperimentalChatTerminalHandoff.mockResolvedValue({ nativeCodex: false, experimentalChatTerminalHandoff: true });
    mocks.setExperimentalLegacyPtyAgent.mockResolvedValue({ nativeCodex: false, experimentalLegacyPtyAgent: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(handoffSwitch().hasAttribute("disabled")).toBe(false));
    expect(handoffSwitch().getAttribute("aria-checked")).toBe("false");
    expect(legacyPtySwitch().getAttribute("aria-checked")).toBe("false");

    fireEvent.click(handoffSwitch());
    await waitFor(() => expect(mocks.setExperimentalChatTerminalHandoff).toHaveBeenCalledWith(true));
    await waitFor(() => expect(handoffSwitch().getAttribute("aria-checked")).toBe("true"));

    fireEvent.click(legacyPtySwitch());
    await waitFor(() => expect(mocks.setExperimentalLegacyPtyAgent).toHaveBeenCalledWith(true));
    await waitFor(() => expect(legacyPtySwitch().getAttribute("aria-checked")).toBe("true"));
  });
});

describe("Settings → Experimental: Computer Use on TerminalX", () => {
  const ownAppSwitch = () => screen.getByRole("switch", { name: "Computer Use on TerminalX" });

  it("defaults ON and persists toggling off and back on", async () => {
    mocks.setComputerUseOwnApp.mockResolvedValueOnce({ nativeCodex: false, computerUseOwnApp: false });
    mocks.setComputerUseOwnApp.mockResolvedValueOnce({ nativeCodex: false, computerUseOwnApp: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(ownAppSwitch().hasAttribute("disabled")).toBe(false));
    expect(ownAppSwitch().getAttribute("aria-checked")).toBe("true");

    fireEvent.click(ownAppSwitch());
    await waitFor(() => expect(mocks.setComputerUseOwnApp).toHaveBeenCalledWith(false));
    await waitFor(() => expect(ownAppSwitch().getAttribute("aria-checked")).toBe("false"));

    fireEvent.click(ownAppSwitch());
    await waitFor(() => expect(mocks.setComputerUseOwnApp).toHaveBeenCalledWith(true));
    await waitFor(() => expect(ownAppSwitch().getAttribute("aria-checked")).toBe("true"));
  });
});

describe("Settings → Experimental: New worktrees from remote main", () => {
  const remoteMainSwitch = () => screen.getByRole("switch", { name: "New worktrees from remote main" });

  it("defaults ON, describes fallback behavior, and persists toggling off and back on", async () => {
    mocks.setWorktreeFromRemoteMain.mockResolvedValueOnce({ nativeCodex: false, worktreeFromRemoteMain: false });
    mocks.setWorktreeFromRemoteMain.mockResolvedValueOnce({ nativeCodex: false, worktreeFromRemoteMain: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(remoteMainSwitch().hasAttribute("disabled")).toBe(false));
    expect(remoteMainSwitch().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("experimental-settings").textContent).toContain(
      "Fetch and branch new worktrees from the latest remote default branch (such as origin/main) to reduce merge conflicts. Falls back to the local branch when offline.",
    );

    fireEvent.click(remoteMainSwitch());
    await waitFor(() => expect(mocks.setWorktreeFromRemoteMain).toHaveBeenCalledWith(false));
    await waitFor(() => expect(remoteMainSwitch().getAttribute("aria-checked")).toBe("false"));

    fireEvent.click(remoteMainSwitch());
    await waitFor(() => expect(mocks.setWorktreeFromRemoteMain).toHaveBeenCalledWith(true));
    await waitFor(() => expect(remoteMainSwitch().getAttribute("aria-checked")).toBe("true"));
  });

  it("reverts and shows an alert when saving fails, and follows experimental_settings_changed", async () => {
    mocks.setWorktreeFromRemoteMain.mockRejectedValue(new Error("settings.json is read only"));
    render(<ExperimentalTab />);
    await waitFor(() => expect(remoteMainSwitch().hasAttribute("disabled")).toBe(false));
    fireEvent.click(remoteMainSwitch());
    await screen.findByText("settings.json is read only");
    expect(remoteMainSwitch().getAttribute("aria-checked")).toBe("true");

    mocks.listeners.get("experimental_settings_changed")?.({ payload: { worktreeFromRemoteMain: false } });
    await waitFor(() => expect(remoteMainSwitch().getAttribute("aria-checked")).toBe("false"));
  });
});

describe("Settings → Experimental: Antigravity Claude & GPT limits", () => {
  const agyLimitsSwitch = () => screen.getByRole("switch", { name: "Antigravity Claude & GPT limits" });

  it("defaults OFF and persists toggling on and back off", async () => {
    mocks.setAntigravityClaudeGptLimits.mockResolvedValueOnce({ nativeCodex: false, antigravityClaudeGptLimits: true });
    mocks.setAntigravityClaudeGptLimits.mockResolvedValueOnce({ nativeCodex: false, antigravityClaudeGptLimits: false });
    render(<ExperimentalTab />);
    await waitFor(() => expect(agyLimitsSwitch().hasAttribute("disabled")).toBe(false));
    expect(agyLimitsSwitch().getAttribute("aria-checked")).toBe("false");

    fireEvent.click(agyLimitsSwitch());
    await waitFor(() => expect(mocks.setAntigravityClaudeGptLimits).toHaveBeenCalledWith(true));
    await waitFor(() => expect(agyLimitsSwitch().getAttribute("aria-checked")).toBe("true"));

    fireEvent.click(agyLimitsSwitch());
    await waitFor(() => expect(mocks.setAntigravityClaudeGptLimits).toHaveBeenCalledWith(false));
    await waitFor(() => expect(agyLimitsSwitch().getAttribute("aria-checked")).toBe("false"));
  });
});

describe("Settings → Experimental: agents start and prompt sessions", () => {
  const sessionTools = () => screen.getByRole("switch", { name: "Let agents start and prompt sessions" });

  it("is off by default and saves only its own switch", async () => {
    mocks.setAgentSessionToolsMcp.mockResolvedValue({ nativeCodex: false, agentToolsMcp: true, agentSessionToolsMcp: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(sessionTools().hasAttribute("disabled")).toBe(false));
    expect(sessionTools().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("experimental-settings").textContent).toContain("plan, manual or accept-edits mode still cannot use them");
    fireEvent.click(sessionTools());
    await waitFor(() => expect(mocks.setAgentSessionToolsMcp).toHaveBeenCalledWith(true));
    await waitFor(() => expect(sessionTools().getAttribute("aria-checked")).toBe("true"));
    expect(mocks.setNativeCodex).not.toHaveBeenCalled();
  });

  it("cannot be turned on while the built-in MCP tools are off, and reads as off then", async () => {
    mocks.settings.mockResolvedValue({ nativeCodex: false, agentToolsMcp: false, agentSessionToolsMcp: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(screen.getByRole("switch", { name: "Agent tools over MCP" }).hasAttribute("disabled")).toBe(false));
    expect(sessionTools().hasAttribute("disabled")).toBe(true);
    expect(sessionTools().getAttribute("aria-checked")).toBe("false");
  });
});

describe("Settings → Experimental: Cursor", () => {
  const cursor = () => screen.getByRole("switch", { name: "Cursor" });

  it("is off by default, says the agent is installed outside TerminalX, and refreshes the agent and model lists", async () => {
    mocks.setCursor.mockResolvedValue({ nativeCodex: false, cursor: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(cursor().hasAttribute("disabled")).toBe(false));
    expect(cursor().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("experimental-settings").textContent).toContain("Install cursor-agent and sign in to it yourself");
    fireEvent.click(cursor());
    await waitFor(() => expect(mocks.setCursor).toHaveBeenCalledWith(true));
    await waitFor(() => expect(cursor().getAttribute("aria-checked")).toBe("true"));
    expect(mocks.refreshHarnesses).toHaveBeenCalled();
    expect(mocks.refreshModels).toHaveBeenCalled();
    expect(mocks.setOpenCode).not.toHaveBeenCalled();
  });
});

describe("Settings → Experimental: custom ACP agents", () => {
  const custom = () => screen.getByRole("switch", { name: "Custom ACP agents" });

  it("is off by default, says each agent is approved, and refreshes the agent list", async () => {
    mocks.setCustomAgents.mockResolvedValue({ nativeCodex: false, customAgents: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(custom().hasAttribute("disabled")).toBe(false));
    expect(custom().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("experimental-settings").textContent).toContain("asks you to approve it when you add or change it");
    fireEvent.click(custom());
    await waitFor(() => expect(mocks.setCustomAgents).toHaveBeenCalledWith(true));
    await waitFor(() => expect(custom().getAttribute("aria-checked")).toBe("true"));
    expect(mocks.refreshHarnesses).toHaveBeenCalled();
    expect(mocks.setCursor).not.toHaveBeenCalled();
  });

  it("goes back to off when the change is refused", async () => {
    mocks.setCustomAgents.mockRejectedValue(new Error("settings are read-only"));
    render(<ExperimentalTab />);
    await waitFor(() => expect(custom().hasAttribute("disabled")).toBe(false));
    fireEvent.click(custom());
    await waitFor(() => expect(screen.getByText("settings are read-only")).toBeTruthy());
    expect(custom().getAttribute("aria-checked")).toBe("false");
  });
});

describe("Settings → Experimental: Jira", () => {
  const jira = () => screen.getByRole("switch", { name: "Jira" });

  it("is off by default, says Jira is read only, and turns on without touching another switch", async () => {
    mocks.setJira.mockResolvedValue({ nativeCodex: false, jira: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(jira().hasAttribute("disabled")).toBe(false));
    expect(jira().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("experimental-settings").textContent).toContain("TerminalX reads issues only and never changes them.");
    fireEvent.click(jira());
    await waitFor(() => expect(mocks.setJira).toHaveBeenCalledWith(true));
    await waitFor(() => expect(jira().getAttribute("aria-checked")).toBe("true"));
    expect(mocks.setCursor).not.toHaveBeenCalled();
    expect(mocks.setCustomAgents).not.toHaveBeenCalled();
  });

  it("goes back when the change fails, and follows a change made elsewhere", async () => {
    mocks.setJira.mockRejectedValue(new Error("settings.json is read only"));
    render(<ExperimentalTab />);
    await waitFor(() => expect(jira().hasAttribute("disabled")).toBe(false));
    fireEvent.click(jira());
    await screen.findByText("settings.json is read only");
    expect(jira().getAttribute("aria-checked")).toBe("false");
    mocks.listeners.get("experimental_settings_changed")?.({ payload: { jira: true } });
    await waitFor(() => expect(jira().getAttribute("aria-checked")).toBe("true"));
  });
});

describe("Settings → Experimental: GitLab", () => {
  const gitlab = () => screen.getByRole("switch", { name: "GitLab" });

  it("is off by default, says what it shows, and turns on without touching another switch", async () => {
    mocks.setGitlab.mockResolvedValue({ nativeCodex: false, gitlab: true });
    render(<ExperimentalTab />);
    await waitFor(() => expect(gitlab().hasAttribute("disabled")).toBe(false));
    expect(gitlab().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("experimental-settings").textContent).toContain("Show a GitLab project's merge requests in the side panel: TerminalX reads them, creates them and merges them through the GitLab CLI (glab), which you install and sign in to yourself.");
    fireEvent.click(gitlab());
    await waitFor(() => expect(mocks.setGitlab).toHaveBeenCalledWith(true));
    await waitFor(() => expect(gitlab().getAttribute("aria-checked")).toBe("true"));
    expect(mocks.setJira).not.toHaveBeenCalled();
  });

  it("goes back when the change fails", async () => {
    mocks.setGitlab.mockRejectedValue(new Error("settings.json is read only"));
    render(<ExperimentalTab />);
    await waitFor(() => expect(gitlab().hasAttribute("disabled")).toBe(false));
    fireEvent.click(gitlab());
    await screen.findByText("settings.json is read only");
    expect(gitlab().getAttribute("aria-checked")).toBe("false");
  });
});
